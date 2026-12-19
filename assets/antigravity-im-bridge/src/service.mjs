import path from 'node:path';
import { AntigravityGateway, syncProjectsCache } from './antigravity.mjs';
import { Bridge } from './bridge.mjs';
import { configMtime, loadConfig, saveConfig } from './config.mjs';
import { FeishuChannel } from './feishu.mjs';
import { housekeep } from './housekeeping.mjs';
import { getSecret, setSecret } from './keychain.mjs';
import { acquireLock } from './lock.mjs';
import { createLogger } from './log.mjs';
import { PhoneWeixinLogin } from './phone-login.mjs';
import {
  CONFIG_PATH,
  DB_PATH,
  LOCK_DIR,
  LOG_DIR,
  MEDIA_DIR,
  PROJECT_DIR,
  PROJECT_ID,
  PUSHES_DIR,
  STATE_DIR,
  STEER_DIR,
  WEIXIN_KEYCHAIN_SERVICE,
} from './paths.mjs';
import { Store } from './store.mjs';
import { WeixinChannel, WeixinLogin } from './weixin.mjs';

const MINUTE = 60 * 1000;
const REBUILD_AFTER = 3 * MINUTE;
const HOUSEKEEP_EVERY = 24 * 60 * MINUTE;

export function addOwnerToConfig(channel, openId, file = CONFIG_PATH) {
  const config = loadConfig(file);
  config[channel] = config[channel] || {};
  const owners = new Set(config[channel].owners || []);
  owners.add(openId);
  config[channel].owners = [...owners];
  saveConfig(config, file);
  return config;
}

export async function saveWeixinAccount({ accountId, token, baseUrl, userId }, file = CONFIG_PATH) {
  await setSecret(accountId, token, WEIXIN_KEYCHAIN_SERVICE);
  const config = loadConfig(file);
  const previous = config.weixin?.accountId === accountId ? config.weixin.owners || [] : [];
  config.projectDir = config.projectDir || PROJECT_DIR;
  config.projectId = config.projectId || PROJECT_ID;
  config.weixin = {
    accountId,
    baseUrl,
    owners: [...new Set([...previous, ...(userId ? [userId] : [])])],
    loginAt: Date.now(),
  };
  saveConfig(config, file);
  return config;
}

export async function runDaemon({ log = createLogger('daemon') } = {}) {
  const store = new Store(DB_PATH);
  let config = loadConfig();
  let mtime = configMtime();
  const gateway = new AntigravityGateway({
    projectId: config.projectId || PROJECT_ID,
    defaultChatModel: config.models?.chat,
    preferAsUser: true,
    log,
  });

  let feishu = null;
  let feishuAppId = null;
  let lock = null;
  let lastHealthy = Date.now();
  let lockWarned = false;
  let stopping = false;

  let weixin = null;
  let weixinAccount = null;
  let weixinLoginAt = null;
  let weixinLock = null;
  let weixinLockWarned = false;

  const channels = {};
  const bridge = new Bridge({
    store,
    gateway,
    channels,
    getConfig: () => config,
    addOwner: async (channel, openId) => { config = addOwnerToConfig(channel, openId); mtime = configMtime(); },
    projectDir: config.projectDir || PROJECT_DIR,
    projectId: config.projectId || PROJECT_ID,
    log,
    steerDir: STEER_DIR,
    actions: {
      weixinLogin: (row, say) => phoneLogin.start(row, channels[row.channel], say),
      intercept: (row) => phoneLogin.intercept(row),
    },
  });

  const recordState = (state, extra = {}) => {
    store.setKv('feishu:status', JSON.stringify({ state, at: Date.now(), bot: feishu?.botName ?? null, ...extra }));
  };

  function disconnectFeishu(reason) {
    if (!feishu) return;
    feishu.stop();
    feishu = null;
    delete channels.feishu;
    log.info('已断开飞书长连接', { reason });
  }

  async function connectFeishu() {
    const appId = config.feishu?.appId ?? null;
    if (!appId) return;
    if (!lock) {
      const result = acquireLock(LOCK_DIR, `feishu-${appId}`);
      if (!result.ok) {
        if (!lockWarned) log.error('这个飞书应用已被另一个桥接进程占用，本进程暂不连接', { holder: result.holder });
        lockWarned = true;
        return;
      }
      lock = result;
      lockWarned = false;
    }
    const secret = await getSecret(appId);
    if (!secret) {
      log.error('钥匙串里没有这个飞书应用的密钥', { appId });
      return;
    }
    feishu = new FeishuChannel({
      appId,
      appSecret: secret,
      domain: config.feishu.domain || 'feishu',
      log,
      mediaDir: MEDIA_DIR,
      onMessage: (event) => bridge.handleInbound(event),
      onState: (state, error) => {
        log.info(`飞书长连接：${state}`, error ? { error: String(error.message || error) } : undefined);
        recordState(state);
      },
    });
    channels.feishu = feishu;
    lastHealthy = Date.now();
    await feishu.start();
    log.info('飞书长连接已启动', { appId, bot: feishu.botName, owners: (config.feishu.owners || []).length });
  }

  async function syncFeishu() {
    const appId = config.feishu?.appId ?? null;
    if (appId === feishuAppId && (feishu || !appId)) return;
    if (appId !== feishuAppId) {
      disconnectFeishu('应用变更');
      lock?.release();
      lock = null;
      feishuAppId = appId;
    }
    await connectFeishu();
  }

  const recordWeixin = (state) => {
    store.setKv('weixin:status', JSON.stringify({ state, at: Date.now(), account: weixinAccount }));
  };

  function disconnectWeixin(reason) {
    if (!weixin) return;
    weixin.stop();
    weixin = null;
    delete channels.weixin;
    log.info('已停止微信轮询', { reason });
  }

  async function connectWeixin() {
    const accountId = config.weixin?.accountId ?? null;
    if (!accountId || weixin) return;
    if (!weixinLock) {
      const result = acquireLock(LOCK_DIR, `weixin-${accountId}`);
      if (!result.ok) {
        if (!weixinLockWarned) log.error('这个微信机器人已被另一个桥接进程占用，本进程暂不连接', { holder: result.holder });
        weixinLockWarned = true;
        return;
      }
      weixinLock = result;
      weixinLockWarned = false;
    }
    const token = await getSecret(accountId, WEIXIN_KEYCHAIN_SERVICE);
    if (!token) {
      log.error('钥匙串里没有这个微信机器人的凭据', { accountId });
      return;
    }
    weixin = new WeixinChannel({
      accountId,
      token,
      baseUrl: config.weixin.baseUrl || undefined,
      cdnBaseUrl: config.weixin.cdnBaseUrl || undefined,
      kv: store,
      log,
      mediaDir: MEDIA_DIR,
      onMessage: (event) => bridge.handleInbound(event),
      onState: (state, error) => {
        log.info(`微信：${state}`, error ? { error: String(error.message || error) } : undefined);
        recordWeixin(state);
      },
    });
    channels.weixin = weixin;
    weixin.start();
    log.info('微信轮询已启动', { accountId, owners: (config.weixin.owners || []).length });
  }

  async function syncWeixin() {
    const accountId = config.weixin?.accountId ?? null;
    const loginAt = config.weixin?.loginAt ?? null;
    if (accountId === weixinAccount && loginAt === weixinLoginAt && (weixin || !accountId)) return;
    if (accountId !== weixinAccount) {
      disconnectWeixin('机器人变更');
      weixinLock?.release();
      weixinLock = null;
      weixinAccount = accountId;
    } else if (loginAt !== weixinLoginAt) {
      disconnectWeixin('重新登录');
    }
    weixinLoginAt = loginAt;
    await connectWeixin();
  }

  async function superviseWeixin() {
    if (!config.weixin?.accountId) return;
    if (!weixin) {
      await connectWeixin();
      return;
    }
    if (weixin.connectionState() === 'failed') {
      log.warn('微信轮询已退出，重新启动');
      disconnectWeixin('轮询退出');
      await connectWeixin();
    }
  }

  const phoneLogin = new PhoneWeixinLogin({
    qrFile: path.join(STATE_DIR, 'weixin-login-qr.png'),
    log,
    createLogin: async () => {
      const existing = config.weixin?.accountId ? await getSecret(config.weixin.accountId, WEIXIN_KEYCHAIN_SERVICE) : null;
      return new WeixinLogin({ localTokens: existing ? [existing] : [] });
    },
    onConfirmed: async (result) => {
      config = await saveWeixinAccount(result);
      mtime = configMtime();
      await syncWeixin();
    },
  });

  async function superviseFeishu() {
    if (!config.feishu?.appId) return;
    if (!feishu) {
      await connectFeishu();
      return;
    }
    const state = feishu.connectionState();
    if (state === 'connected') {
      lastHealthy = Date.now();
      return;
    }
    if (state === 'failed' || Date.now() - lastHealthy > REBUILD_AFTER) {
      log.warn('飞书长连接长时间不可用，重建连接', { state });
      disconnectFeishu(`状态 ${state}`);
      await connectFeishu();
    }
  }

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log.info('正在退出桥接服务');
    feishu?.stop();
    if (lock) recordState('stopped');
    lock?.release();
    weixin?.stop();
    if (weixinLock) recordWeixin('stopped');
    weixinLock?.release();
    gateway.close();
    store.setKv('daemon:heartbeat', JSON.stringify({ pid: process.pid, state: 'stopped', at: Date.now() }));
    setTimeout(() => { store.close(); process.exit(0); }, 300);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  log.info('Antigravity IM 桥接服务启动', {
    pid: process.pid,
    project: config.projectDir || PROJECT_DIR,
    projectId: config.projectId || PROJECT_ID,
    hasConversationService: gateway.hasConversationService(),
    models: config.models,
  });

  syncProjectsCache();
  store.setKv('daemon:heartbeat', JSON.stringify({
    pid: process.pid,
    state: 'running',
    at: Date.now(),
    hasConversationService: gateway.hasConversationService(),
  }));

  await syncFeishu().catch((error) => log.error('启动飞书失败', { error: error.message }));
  await syncWeixin().catch((error) => log.error('启动微信失败', { error: error.message }));
  await bridge.recover().catch((error) => log.warn('恢复未完成消息失败', { error: error.message }));

  let lastConfigCheck = 0;
  let lastSupervise = Date.now();
  let lastHousekeep = 0;
  let lastHeartbeat = Date.now();
  let lastTick = 0;

  while (!stopping) {
    await bridge.processPendingOps().catch((error) => log.warn('处理委托操作出错', { error: error.message }));
    const now = Date.now();
    if (now - lastTick >= 1500) {
      lastTick = now;
      await bridge.tick().catch((error) => log.warn('轮询出错', { error: error.message }));
    }
    if (now - lastHeartbeat > 5_000) {
      lastHeartbeat = now;
      store.setKv('daemon:heartbeat', JSON.stringify({
        pid: process.pid,
        state: 'running',
        at: now,
        hasConversationService: gateway.hasConversationService(),
      }));
    }
    if (now - lastHousekeep > HOUSEKEEP_EVERY) {
      lastHousekeep = now;
      try {
        housekeep({ store, mediaDir: MEDIA_DIR, pushesDir: PUSHES_DIR, steerDir: STEER_DIR, logDir: LOG_DIR, log });
      } catch (error) {
        log.warn('整理本机数据出错', { error: error.message });
      }
    }
    if (now - lastConfigCheck > 5000) {
      lastConfigCheck = now;
      const next = configMtime();
      if (next !== mtime) {
        mtime = next;
        config = loadConfig();
        log.info('配置已重新加载');
        await syncFeishu().catch((error) => log.error('切换飞书应用失败', { error: error.message }));
        await syncWeixin().catch((error) => log.error('切换微信机器人失败', { error: error.message }));
      }
    }
    if (now - lastSupervise > 30 * 1000) {
      lastSupervise = now;
      syncProjectsCache();
      await superviseFeishu().catch((error) => log.warn('检查飞书长连接出错', { error: error.message }));
      await superviseWeixin().catch((error) => log.warn('检查微信轮询出错', { error: error.message }));
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}
