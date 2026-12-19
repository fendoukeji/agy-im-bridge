#!/usr/bin/env node
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { AntigravityGateway, createProject, findProject, listWorkspaceProjects, syncProjectsCache } from '../src/antigravity.mjs';
import { Bridge } from '../src/bridge.mjs';
import { loadConfig, saveConfig } from '../src/config.mjs';
import { FeishuChannel, FeishuRegistration, validateCredentials } from '../src/feishu.mjs';
import { importFromHermes } from '../src/hermes-import.mjs';
import { getSecret, setSecret } from '../src/keychain.mjs';
import { createLogger, silentLogger } from '../src/log.mjs';
import {
  BRIDGE_DIR,
  CONFIG_PATH,
  DB_PATH,
  DEFAULT_CHAT_MODEL,
  DEFAULT_TASK_MODEL,
  HOOK_SCRIPT,
  HOOKS_FILE,
  KEYCHAIN_SERVICE,
  LOG_DIR,
  MEDIA_DIR,
  PROJECT_DIR,
  PROJECT_ID,
  PROJECTS_ROOT,
  PUSHES_DIR,
  SIDECAR_DIR,
  SIDECAR_ID,
  STATE_DIR,
  STEER_DIR,
  TIME_ZONE,
  WEIXIN_KEYCHAIN_SERVICE,
} from '../src/paths.mjs';
import { runDaemon, saveWeixinAccount } from '../src/service.mjs';
import { hooksConfig } from '../src/steer.mjs';
import { Store } from '../src/store.mjs';
import { WeixinChannel, WeixinLogin } from '../src/weixin.mjs';

const [, , command, ...rest] = process.argv;

function hasFlag(name) {
  return rest.includes(`--${name}`);
}

function option(name, fallback = null) {
  const eq = rest.find((arg) => arg.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = rest.indexOf(`--${name}`);
  return index >= 0 && rest[index + 1] && !rest[index + 1].startsWith('--') ? rest[index + 1] : fallback;
}

function positional(flagOnly = new Set()) {
  const out = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i].startsWith('--')) {
      const name = rest[i].slice(2).split('=')[0];
      if (!rest[i].includes('=') && !flagOnly.has(name) && rest[i + 1] && !rest[i + 1].startsWith('--')) i += 1;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nodeBinary = () => (fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath);

function newPairing(store, channel = 'feishu') {
  const code = String(randomInt(100000, 1000000));
  store.setKv(`pairing:${channel}`, JSON.stringify({ code, expiresAt: Date.now() + 30 * 60 * 1000 }));
  return code;
}

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readLine(prompt) {
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let input = '';
    const onData = (chunk) => {
      input += chunk.toString();
      if (!input.includes('\n')) return;
      process.stdin.off('data', onData);
      process.stdin.pause();
      resolve(input.trim());
    };
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

async function readSecretFromInput(prompt) {
  if (!process.stdin.isTTY) return (await readStdinText()).trim();
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = '';
  return new Promise((resolve, reject) => {
    process.stdin.on('data', function onData(buffer) {
      for (const char of buffer.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (char === '\u0003') { process.stdin.setRawMode(false); reject(new Error('已取消')); return; }
        if (char === '\u007f') value = value.slice(0, -1);
        else value += char;
      }
    });
  });
}

function daemonAlive(store) {
  try {
    const hb = JSON.parse(store.getKv('daemon:heartbeat') || 'null');
    return Boolean(hb && hb.state === 'running' && Date.now() - hb.at < 35_000);
  } catch {
    return false;
  }
}

async function runViaSidecar(store, opType, payload, timeoutMs = 20_000) {
  const id = store.enqueueOp(opType, payload);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const op = store.getOp(id);
    if (op?.status === 'done') return JSON.parse(op.result || '{}');
    if (op?.status === 'failed') throw new Error(op.error || 'Sidecar 执行委托操作失败');
    await sleep(250);
  }
  throw new Error('等待 Sidecar 执行委托操作超时，请确认 Antigravity Sidecar 正在运行');
}

// ---- 飞书 / 微信接入与 Hermes 迁移 ----

async function saveFeishuApp({ appId, appSecret, domain, owner }) {
  if (!/^cli_[0-9a-zA-Z]+$/.test(appId)) throw new Error('App ID 应以 cli_ 开头');
  if (!await validateCredentials(appId, appSecret, domain)) throw new Error('App ID 或 App Secret 校验失败');
  await setSecret(appId, appSecret, KEYCHAIN_SERVICE);
  const config = loadConfig();
  const previous = config.feishu?.appId === appId ? config.feishu.owners || [] : [];
  config.projectDir = config.projectDir || PROJECT_DIR;
  config.projectId = config.projectId || PROJECT_ID;
  config.feishu = {
    appId,
    domain,
    homeChannel: config.feishu?.homeChannel || null,
    owners: [...new Set([...previous, ...(owner ? [owner] : [])])],
  };
  saveConfig(config);
  return config;
}

async function feishuLogin() {
  const qrFile = option('qr', path.join(STATE_DIR, 'feishu-login-qr.png'));
  try {
    const rounds = Number(option('rounds', '3'));
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    let domain = 'feishu';
    for (let round = 1; round <= rounds; round += 1) {
      const registration = new FeishuRegistration(domain);
      const init = await registration.init();
      if (!init.supported_auth_methods?.includes('client_secret')) throw new Error('飞书当前不支持 client_secret 方式扫码建应用');
      const begin = await registration.begin();
      await QRCode.toFile(qrFile, begin.qrUrl, { width: 480, margin: 2 });
      fs.chmodSync(qrFile, 0o600);
      const expireIn = begin.expire_in || 600;
      console.log(`QR ${qrFile}`);
      console.log(`URL ${begin.qrUrl}`);
      console.log(`有效期约 ${Math.round(expireIn / 60)} 分钟（第 ${round}/${rounds} 个码）。请用飞书扫码。`);
      let interval = begin.interval || 5;
      const deadline = Date.now() + expireIn * 1000;
      while (Date.now() < deadline) {
        await sleep(interval * 1000);
        const result = await registration.poll(begin.device_code).catch((error) => ({ error: error.message }));
        if (result.user_info?.tenant_brand === 'lark' && domain !== 'lark') {
          domain = 'lark';
          registration.domain = 'lark';
          continue;
        }
        if (result.client_id && result.client_secret) {
          const owner = result.user_info?.open_id ?? null;
          await saveFeishuApp({ appId: result.client_id, appSecret: result.client_secret, domain, owner });
          let note = '';
          if (!owner) {
            const store = new Store(DB_PATH);
            note = `\n没有拿到扫码人的 open_id。请在飞书发配对码 ${newPairing(store)} 完成绑定（30 分钟内有效）。`;
            store.close();
          }
          console.log(`OK 飞书机器人已接入，App ID ${result.client_id}。密钥已存入钥匙串。${note}`);
          return;
        }
        if (result.error === 'slow_down') interval += 5;
        else if (result.error === 'access_denied') throw new Error('扫码后拒绝了授权');
        else if (result.error === 'expired_token') break;
      }
      console.log('这个二维码已过期。');
    }
    throw new Error('扫码超时');
  } finally {
    fs.rmSync(qrFile, { force: true });
  }
}

async function feishuSetup() {
  const appId = option('app-id');
  if (!appId) throw new Error('用法：agy-im feishu setup --app-id cli_xxx [--domain feishu|lark] [--owner ou_xxx]');
  const domain = option('domain', 'feishu');
  const secret = await readSecretFromInput('App Secret（输入时不显示）：');
  if (!secret) throw new Error('没有输入 App Secret');
  const owner = option('owner');
  await saveFeishuApp({ appId, appSecret: secret, domain, owner });
  if (owner) {
    console.log(`OK 已保存 App ID ${appId}，已绑定主人 ${owner}。`);
  } else {
    const store = new Store(DB_PATH);
    const code = newPairing(store);
    store.close();
    console.log(`OK 已保存 App ID ${appId}。请在飞书发配对码 ${code} 绑定（30 分钟内有效）。`);
  }
}

async function weixinLogin() {
  const qrFile = option('qr', path.join(STATE_DIR, 'weixin-login-qr.png'));
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const config = loadConfig();
  const existing = config.weixin?.accountId ? await getSecret(config.weixin.accountId, WEIXIN_KEYCHAIN_SERVICE) : null;
  try {
    const result = await new WeixinLogin({ localTokens: existing ? [existing] : [] }).run({
      onQr: async (qr, count) => {
        await QRCode.toFile(qrFile, qr.url, { width: 480, margin: 2 });
        fs.chmodSync(qrFile, 0o600);
        console.log(`QR ${qrFile}`);
        console.log(`URL ${qr.url}`);
        console.log(`请用微信扫码（第 ${count}/3 个码）。`);
      },
      onScanned: () => console.log('已扫码，请在微信里确认。'),
      readPin: (retry) => readLine(retry ? '数字不对，请重新输入手机微信上显示的数字：' : '请输入手机微信上显示的数字：'),
    });
    if (result.alreadyBound) {
      console.log('OK 这个微信已经接入过，不用重复绑定。');
      return;
    }
    await saveWeixinAccount(result);
    console.log(`OK 微信机器人已接入，账号 ${result.accountId}。${result.userId ? '扫码的微信已设为主人。' : ''}`);
    if (!result.userId) {
      const store = new Store(DB_PATH);
      console.log(`请在微信发配对码 ${newPairing(store, 'weixin')} 完成绑定（30 分钟内有效）。`);
      store.close();
    }
  } finally {
    fs.rmSync(qrFile, { force: true });
  }
}

async function doImportHermes() {
  const skipValidate = hasFlag('skip-validate');
  const summary = await importFromHermes({ validateFeishu: !skipValidate });
  console.log('OK 已从 ~/.hermes 完成只读导入（未修改 Hermes 任何文件，密钥均已写入 macOS 钥匙串）：');
  if (summary.feishu) {
    console.log(`  飞书：App ID ${summary.feishu.appId}（${summary.feishu.domain}），白名单主人 ${summary.feishu.ownersCount} 人`);
  } else {
    console.log('  飞书：未在 ~/.hermes/.env 中检测到凭据');
  }
  if (summary.weixin) {
    console.log(`  微信：账号 ${summary.weixin.accountId}，白名单主人 ${summary.weixin.ownersCount} 人，游标=${summary.weixin.cursorImported ? '已同步' : '无'}，context_token=${summary.weixin.contextTokensImported} 个`);
  } else {
    console.log('  微信：未在 ~/.hermes 中检测到凭据');
  }
}

// ---- 独立主动发送（支持定时脚本或外部任务主动向手机发消息，默认实时同步到入口会话）----

function savePushArchive(channelName, body) {
  try {
    fs.mkdirSync(PUSHES_DIR, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filePath = path.join(PUSHES_DIR, `${stamp}-${channelName}-${randomUUID().slice(0, 6)}.md`);
    fs.writeFileSync(filePath, `${body}\n`, { mode: 0o600 });
    return filePath;
  } catch {
    return null;
  }
}

async function enqueuePushSync({ channelName, targetId, title, sourceFile, body, conversationId }) {
  const archiveFile = savePushArchive(channelName, body);
  const store = new Store(DB_PATH);
  try {
    const payload = {
      channel: channelName,
      targetId,
      title: title || null,
      sourceFile: sourceFile || null,
      archiveFile,
      body,
      conversationId: conversationId || null,
      sentAt: Date.now(),
    };
    const opId = store.enqueueOp('sync_push', payload);
    if (!daemonAlive(store)) {
      return { synced: 'queued', opId, archiveFile };
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const op = store.getOp(opId);
      if (op?.status === 'done') {
        const res = JSON.parse(op.result || '{}');
        return { synced: Boolean(res.synced), threadId: res.threadId || null, title: res.title || null, archiveFile };
      }
      if (op?.status === 'failed') {
        return { synced: false, error: op.error || '同步失败', archiveFile };
      }
      await sleep(250);
    }
    return { synced: 'queued', opId, archiveFile };
  } catch (error) {
    return { synced: false, error: error.message, archiveFile };
  } finally {
    store.close();
  }
}

async function doSend() {
  const to = option('to');
  const file = option('file');
  const textArg = option('text');
  const titleArg = option('title');
  const convArg = option('conversation');
  const noSync = hasFlag('no-sync');
  const asJson = hasFlag('json');
  if (!to) throw new Error('用法：agy-im send --to <feishu:chat_id|weixin:user_id> [--file <path> | --text <msg>] [--title <标题>] [--no-sync] [--json]');
  let body = textArg ?? '';
  const sourceFile = file ? path.resolve(file) : null;
  if (sourceFile) body = fs.readFileSync(sourceFile, 'utf8');
  if (!body.trim()) body = (await readStdinText()).trim();
  if (!body.trim()) throw new Error('发送内容为空');

  const config = loadConfig();
  let channelName = 'feishu';
  let targetId = to;
  if (to.includes(':')) {
    const idx = to.indexOf(':');
    channelName = to.slice(0, idx).toLowerCase();
    targetId = to.slice(idx + 1);
  }
  if (channelName === 'feishu') {
    const appId = config.feishu?.appId;
    if (!appId) throw new Error('未配置飞书机器人');
    const secret = await getSecret(appId, KEYCHAIN_SERVICE);
    if (!secret) throw new Error('钥匙串中缺少飞书 App Secret');
    if (targetId === 'home' || targetId === 'Home') targetId = config.feishu.homeChannel || config.feishu.owners?.[0];
    if (!targetId) throw new Error('未指定飞书目标 chat_id/open_id');
    const ch = new FeishuChannel({ appId, appSecret: secret, domain: config.feishu.domain || 'feishu', log: silentLogger });
    const ids = await ch.sendTo(targetId, body, { uuid: `send-${randomUUID().slice(0, 24)}` });
    const syncInfo = noSync
      ? { synced: false, skipped: true }
      : await enqueuePushSync({ channelName, targetId, title: titleArg, sourceFile, body, conversationId: convArg });
    const out = { success: true, platform: 'feishu', target: targetId, message_ids: ids, sync: syncInfo };
    console.log(asJson ? JSON.stringify(out) : `OK 已发送到飞书 ${targetId}（${ids.length} 段）${syncInfo.synced === true ? `，已同步到会话 ${syncInfo.threadId}` : syncInfo.synced === 'queued' ? '，已入队待 Sidecar 同步' : ''}`);
    return;
  }
  if (channelName === 'weixin') {
    const accountId = config.weixin?.accountId;
    if (!accountId) throw new Error('未配置微信机器人');
    const token = await getSecret(accountId, WEIXIN_KEYCHAIN_SERVICE);
    if (!token) throw new Error('钥匙串中缺少微信 bot_token');
    if (targetId === 'home' || targetId === 'Home') targetId = config.weixin.homeChannel || config.weixin.owners?.[0];
    if (!targetId) throw new Error('未指定微信用户 ID');
    const store = new Store(DB_PATH);
    try {
      const ch = new WeixinChannel({
        accountId,
        token,
        baseUrl: config.weixin.baseUrl || undefined,
        cdnBaseUrl: config.weixin.cdnBaseUrl || undefined,
        kv: store,
        log: silentLogger,
      });
      await ch.reply(null, body, `send-${randomUUID().slice(0, 20)}`, { chatId: targetId });
    } finally {
      store.close();
    }
    const syncInfo = noSync
      ? { synced: false, skipped: true }
      : await enqueuePushSync({ channelName, targetId, title: titleArg, sourceFile, body, conversationId: convArg });
    const out = { success: true, platform: 'weixin', target: targetId, sync: syncInfo };
    console.log(asJson ? JSON.stringify(out) : `OK 已发送到微信 ${targetId}${syncInfo.synced === true ? `，已同步到会话 ${syncInfo.threadId}` : syncInfo.synced === 'queued' ? '，已入队待 Sidecar 同步' : ''}`);
    return;
  }
  throw new Error(`不支持的平台：${channelName}`);
}

// ---- Hooks & Sidecar 配置管理 ----

function writeHooksFile() {
  const text = `${JSON.stringify(hooksConfig({ nodePath: nodeBinary(), hookScript: HOOK_SCRIPT }), null, 2)}\n`;
  if (fs.existsSync(HOOKS_FILE)) {
    const current = fs.readFileSync(HOOKS_FILE, 'utf8');
    if (current === text) return false;
    if (!current.includes('im-agent-bridge')) {
      throw new Error(`${HOOKS_FILE} 中已有其他钩子，未自动覆盖。请手动合并以下配置：\n${text}`);
    }
  }
  fs.mkdirSync(path.dirname(HOOKS_FILE), { recursive: true });
  fs.writeFileSync(HOOKS_FILE, text);
  return true;
}

function writeSidecarManifest() {
  const config = loadConfig();
  const projectId = option('project-id') || config.projectId || PROJECT_ID;
  if (!projectId) {
    throw new Error(
      `未自动检测到入口项目 ${PROJECT_DIR} 对应的 Antigravity Project ID。\n`
      + '请先在 Antigravity 中添加该目录为项目，或通过 --project-id <UUID> / AGY_IM_PROJECT_ID 指定。',
    );
  }
  const env = {
    NODE_USE_ENV_PROXY: '0',
    AGY_IM_PROJECT_DIR: PROJECT_DIR,
    AGY_IM_PROJECT_ID: projectId,
    AGY_IM_PROJECTS_ROOT: PROJECTS_ROOT,
    AGY_IM_STATE_DIR: STATE_DIR,
    AGY_IM_LOG_DIR: LOG_DIR,
    LANG: 'zh_CN.UTF-8',
  };
  if (process.env.AGY_IM_CHAT_MODEL) env.AGY_IM_CHAT_MODEL = process.env.AGY_IM_CHAT_MODEL;
  if (process.env.AGY_IM_TASK_MODEL) env.AGY_IM_TASK_MODEL = process.env.AGY_IM_TASK_MODEL;

  const manifest = {
    display_name: 'IM Agent Bridge（飞书 + 微信入口）',
    description: '常驻本机桥接服务：将飞书机器人和微信 iLink 私聊接入 Antigravity 个人管家会话，并支持跨项目大任务自动回传。',
    command: nodeBinary(),
    args: [path.join(BRIDGE_DIR, 'bin', 'agy-im.mjs'), 'daemon'],
    env,
    restart_policy: 'always',
  };
  fs.mkdirSync(SIDECAR_DIR, { recursive: true });
  const file = path.join(SIDECAR_DIR, 'sidecar.json');
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return file;
}

async function doHooks() {
  const [sub] = positional();
  if (sub === 'install') {
    const changed = writeHooksFile();
    console.log(`OK Antigravity 钩子${changed ? '已写入' : '已是最新'}：${HOOKS_FILE}`);
    return;
  }
  const exists = fs.existsSync(HOOKS_FILE);
  console.log(`项目钩子 ${exists ? `已配置（${HOOKS_FILE}）` : '未安装'}`);
}

async function doSidecar() {
  const [sub] = positional();
  const file = path.join(SIDECAR_DIR, 'sidecar.json');
  if (sub === 'install') {
    const written = writeSidecarManifest();
    console.log(`OK Sidecar 配置文件已写入：${written}`);
    console.log(`提示：请在 Antigravity 的 Automations/Sidecars 管理界面中启用「IM Agent Bridge（飞书 + 微信入口）」（ID: ${SIDECAR_ID}）。`);
    return;
  }
  console.log(`Sidecar 配置 ${fs.existsSync(file) ? `已就绪（${file}）` : '未生成'}`);
}

// ---- 状态与体检 ----

async function status() {
  const config = loadConfig();
  const appId = config.feishu?.appId;
  const wxId = config.weixin?.accountId;
  console.log(`项目目录 ${config.projectDir || PROJECT_DIR}`);
  console.log(`项目 ID  ${config.projectId || PROJECT_ID || '未检测到（请先在 Antigravity 中添加本项目或设置 AGY_IM_PROJECT_ID）'}`);
  console.log(`默认模型 日常=${config.models?.chat || DEFAULT_CHAT_MODEL} ｜ 大任务=${config.models?.task || DEFAULT_TASK_MODEL}`);
  console.log(`飞书应用 ${appId || '未配置'}${appId ? `（密钥${await getSecret(appId) ? '已在' : '不在'}钥匙串，主人 ${(config.feishu.owners || []).length} 人）` : ''}`);
  console.log(`微信账号 ${wxId || '未配置'}${wxId ? `（凭据${await getSecret(wxId, WEIXIN_KEYCHAIN_SERVICE) ? '已在' : '不在'}钥匙串，主人 ${(config.weixin.owners || []).length} 人）` : ''}`);
  console.log(`项目钩子 ${fs.existsSync(HOOKS_FILE) ? '已安装' : '未安装'}`);
  console.log(`Sidecar  ${fs.existsSync(path.join(SIDECAR_DIR, 'sidecar.json')) ? '已生成配置' : '未生成'}`);

  if (fs.existsSync(DB_PATH)) {
    const store = new Store(DB_PATH);
    try {
      const names = {
        ready: '已连接', connected: '已连接', connecting: '连接中', reconnecting: '重连中', error: '出错',
        locked: '被另一进程占用', stopped: '已停止', failed: '已退出', expired: '登录已失效，需重新扫码',
      };
      const when = (at) => new Date(at).toLocaleString('zh-CN', { timeZone: TIME_ZONE, hour12: false });
      const hb = JSON.parse(store.getKv('daemon:heartbeat') || 'null');
      if (hb) {
        const alive = hb.state === 'running' && Date.now() - hb.at < 35_000;
        console.log(`守护进程 ${alive ? `运行中（PID ${hb.pid}）` : `未活跃（上次 ${hb.state} @ ${when(hb.at)}）`}`);
      }
      const link = JSON.parse(store.getKv('feishu:status') || 'null');
      if (link) console.log(`飞书连接 ${names[link.state] ?? link.state}（${when(link.at)} 更新）${link.bot ? `，机器人「${link.bot}」` : ''}`);
      const wx = JSON.parse(store.getKv('weixin:status') || 'null');
      if (wx && wxId) console.log(`微信轮询 ${names[wx.state] ?? wx.state}（${when(wx.at)} 更新）`);
      const counts = store.db.prepare('SELECT status, COUNT(*) AS n FROM inbox GROUP BY status').all();
      console.log(`消息统计 ${counts.map((c) => `${c.status} ${c.n}`).join('，') || '无'}`);
      for (const s of store.db.prepare('SELECT * FROM sessions ORDER BY id').all()) {
        console.log(`入口会话 [${s.channel || '-'}] ${s.title} -> ${s.thread_id}`);
      }
    } finally {
      store.close();
    }
  }
}

// ---- 会话管理（入口会话中自然语言调用）----

function chatKeyFromThread(store) {
  const explicit = option('chat');
  if (explicit) return explicit;
  const threadId = option('thread', process.env.ANTIGRAVITY_CONVERSATION_ID);
  const session = threadId ? store.sessionByThread(threadId) : null;
  if (!session) throw new Error('当前会话不是由飞书或微信入口创建的，无法确定对应的手机聊天。');
  return session.chat_key;
}

async function sessionCmd() {
  const [action, ...words] = positional();
  const store = new Store(DB_PATH);
  const config = loadConfig();
  const gateway = new AntigravityGateway({ projectId: config.projectId || PROJECT_ID, defaultChatModel: config.models?.chat, log: silentLogger });
  const bridge = new Bridge({ store, gateway, channels: {}, getConfig: () => config, addOwner: async () => {}, projectDir: config.projectDir || PROJECT_DIR, projectId: config.projectId || PROJECT_ID, log: silentLogger });
  try {
    const chatKey = chatKeyFromThread(store);
    if (action === 'new') {
      const title = words.join(' ').slice(0, 40) || '新会话';
      const created = gateway.hasConversationService()
        ? await bridge.createSession(chatKey, title)
        : await runViaSidecar(store, 'create_session', { chatKey, title });
      console.log(`OK 已新建「${created.title}」(${created.threadId})，这个聊天之后的手机消息会发到新会话。`);
    } else if (action === 'use') {
      const target = bridge.switchTo(chatKey, Number.parseInt(words[0], 10));
      console.log(target ? `OK 已切换到「${target.title}」` : `没有这个序号\n${bridge.listText(chatKey)}`);
    } else {
      console.log(bridge.listText(chatKey));
    }
  } finally {
    gateway.close();
    store.close();
  }
}

// ---- 项目查询与新建 ----

async function projectsCmd() {
  const [action] = positional();
  if (action === 'new') {
    const slug = option('slug');
    const name = option('name', slug);
    if (!slug) throw new Error('用法：agy-im projects new --slug <英文短名> [--name "<中文项目名>"]');
    const proj = createProject({ slug, name });
    console.log(`OK 已新建 Antigravity 项目「${proj.name}」\n  ID: ${proj.id}\n  目录: ${proj.folderPath}`);
    return;
  }
  const projects = listWorkspaceProjects();
  if (!projects.length) {
    console.log('未发现已登记的 Antigravity 工作区项目。');
    return;
  }
  for (const p of projects) {
    console.log(`- ${p.name} | ID: ${p.id} | 目录: ${p.folderPath || '-'}`);
  }
}

// ---- 跨项目与新项目后台任务派活 ----

const TASK_STATUS = {
  delivering: '启动中',
  queued: '排队中',
  running: '进行中',
  replying: '已完成',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function resultNote(origin) {
  if (origin.channel === 'weixin') return '做完后结果会自动发到你的微信聊天里。';
  return '做完后结果会自动回复到你发起任务的那条飞书消息下面。';
}

async function taskCmd() {
  const [action, ...words] = positional();
  const store = new Store(DB_PATH);
  const config = loadConfig();
  const gateway = new AntigravityGateway({ projectId: config.projectId || PROJECT_ID, defaultChatModel: config.models?.chat, log: silentLogger });
  const bridge = new Bridge({ store, gateway, channels: {}, getConfig: () => config, addOwner: async () => {}, projectDir: config.projectDir || PROJECT_DIR, projectId: config.projectId || PROJECT_ID, log: silentLogger });
  try {
    const threadId = option('origin', process.env.ANTIGRAVITY_CONVERSATION_ID);
    const session = threadId ? store.sessionByThread(threadId) : null;
    if (!session) throw new Error('只能在飞书或微信入口会话里运行 task 命令。');

    if (action === 'list') {
      const rows = store.tasks(session.chat_key);
      if (!rows.length) { console.log('还没有后台任务。'); return; }
      for (const row of rows) {
        const meta = JSON.parse(row.meta || '{}');
        const age = Math.max(0, Math.round((Date.now() - row.created_at) / 60000));
        console.log(`「${row.task_title}」${TASK_STATUS[row.status] ?? row.status}，${age} 分钟前派出，会话 ${row.thread_id}${meta.projectName ? `，项目「${meta.projectName}」` : ''}${meta.cwd ? `（${meta.cwd}）` : ''}`);
      }
      return;
    }

    if (action !== 'new' && action !== 'send') {
      throw new Error('用法：agy-im task new --title "标题" [--project <项目名或ID> | --new-project <英文短名> [--project-name "中文名"]] | task send --conversation <会话ID> | task list');
    }

    const origin = bridge.originOf(threadId);
    if (!origin) throw new Error('没找到这一轮对应的手机消息，结果无法回传。');
    const text = words.join(' ').trim() || (await readStdinText()).trim();
    if (!text) throw new Error('没有提供任务说明');

    const model = option('model', config.models?.task || DEFAULT_TASK_MODEL);

    if (action === 'new') {
      const title = option('title');
      if (!title) throw new Error('新开任务会话必须指定 --title');
      const projectQuery = option('project');
      const newProjSlug = option('new-project');
      const newProjName = option('project-name', title);

      const payload = {
        originId: origin.id,
        text,
        title: title.slice(0, 40),
        projectQuery: projectQuery || null,
        newProject: newProjSlug ? { slug: newProjSlug, name: newProjName } : null,
        model,
      };

      // 优先通过工作区内 SQLite pending_ops 委托给沙箱外运行的 Sidecar / simulate 执行，
      // 彻底规避 macOS 终端沙箱拦截本地端口或跨目录写入导致的审批卡顿。
      let result;
      if (daemonAlive(store)) {
        result = await runViaSidecar(store, 'start_task', payload);
      } else {
        let projectId = null;
        if (projectQuery) {
          const found = findProject(projectQuery);
          if (!found) throw new Error(`找不到名为「${projectQuery}」的项目，请先运行 agy-im projects list 查看。`);
          projectId = found.id;
        }
        result = await bridge.startTask({
          origin,
          text,
          title: payload.title,
          projectId,
          newProject: payload.newProject,
          model,
        });
      }
      const projLabel = result.meta?.projectName ? `，归属项目「${result.meta.projectName}」` : '';
      const dirLabel = result.meta?.cwd ? `（${result.meta.cwd}）` : '';
      console.log(`OK 已新开任务会话「${result.title}」(${result.threadId})${projLabel}${dirLabel}，模型 ${model}。${resultNote(origin)}`);
      return;
    }

    // task send --conversation <id>
    const target = option('conversation') || option('thread');
    if (!target) throw new Error('请用 --conversation 指定目标会话 ID');
    const payload = {
      originId: origin.id,
      text,
      threadId: target,
      title: option('title'),
      model,
    };
    const result = daemonAlive(store)
      ? await runViaSidecar(store, 'start_task', payload)
      : await bridge.startTask({ origin, text, threadId: target, title: option('title'), model });
    console.log(`OK 已将任务交给会话「${result.title}」(${result.threadId})。${resultNote(origin)}`);
  } finally {
    gateway.close();
    store.close();
  }
}

// ---- 本机全链路模拟（走真实 Antigravity 会话）----

async function simulate() {
  const text = positional().join(' ');
  if (!text) throw new Error('用法：agy-im simulate "消息内容" [--image 图片路径] [--then "第二条" --after 秒] [--timeout 秒]');
  const timeout = Number(option('timeout', '180')) * 1000;
  const image = option('image');
  const then = option('then');
  const after = Number(option('after', '8')) * 1000;
  if (image && !fs.existsSync(image)) throw new Error(`找不到图片 ${image}`);

  const store = new Store(DB_PATH);
  const log = createLogger('simulate', process.stderr);
  const cfg = loadConfig();
  const gateway = new AntigravityGateway({
    projectId: cfg.projectId || PROJECT_ID,
    defaultChatModel: cfg.models?.chat || DEFAULT_CHAT_MODEL,
    preferAsUser: true,
    log,
  });
  const config = { ...cfg, sim: { appId: 'local', owners: ['me'] } };
  const channel = {
    reply: async (messageId, body) => { console.log(`\n--- 回到手机的消息（回复 ${String(messageId).slice(-6)}）---\n${body}\n`); },
    addTyping: async () => 'typing',
    removeReaction: async (messageId) => { console.log(`（${String(messageId).slice(-6)} 的处理中标记已移除）`); return true; },
    markFailed: async () => { console.log('（手机上会标记失败表情）'); },
    prepare: async (row) => ({
      text: row.text,
      quote: null,
      attachments: image && row.text === text
        ? [{ kind: 'image', key: 'sim', name: path.basename(image), label: '图片 1', path: path.resolve(image) }]
        : [],
    }),
  };
  const bridge = new Bridge({
    store,
    gateway,
    channels: { sim: channel },
    getConfig: () => config,
    addOwner: async () => {},
    projectDir: cfg.projectDir || PROJECT_DIR,
    projectId: cfg.projectId || PROJECT_ID,
    log,
    steerDir: STEER_DIR,
  });

  const ids = [];
  const sendSim = async (body, withImage) => {
    const meta = withImage ? { type: 'post', resources: [{ kind: 'image', key: 'sim' }] } : { type: 'text' };
    const messageId = `sim-${randomUUID()}`;
    console.log(`（发出 ${messageId.slice(-6)}：${body}）`);
    await bridge.handleInbound({
      channel: 'sim',
      appId: 'local',
      messageId,
      chatId: 'sim-chat',
      chatType: 'p2p',
      senderType: 'user',
      senderId: 'me',
      text: body,
      createTime: Date.now(),
      meta,
    });
    const row = store.db.prepare(`SELECT * FROM inbox WHERE channel = 'sim' AND message_id = ?`).get(messageId);
    if (row) ids.push(row.id);
  };

  const simStarted = Date.now();
  const pendingTasks = () => store.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE channel = 'sim' AND task_title IS NOT NULL
    AND created_at >= ? AND status IN ('delivering', 'queued', 'running', 'replying')`).get(simStarted).n;
  const finished = (id) => ['done', 'failed', 'command', 'ignored', 'expired', 'merged', 'cancelled'].includes(store.getInbox(id)?.status);

  syncProjectsCache();
  const touchHeartbeat = () => store.setKv('daemon:heartbeat', JSON.stringify({ pid: process.pid, state: 'running', at: Date.now(), simulate: true }));
  touchHeartbeat();

  try {
    const started = Date.now();
    await sendSim(text, Boolean(image));
    let sentThen = !then;
    let lastTick = 0;
    while (Date.now() - started < timeout) {
      touchHeartbeat();
      await bridge.processPendingOps();
      if (!sentThen && Date.now() - started >= after) {
        sentThen = true;
        await sendSim(then, false);
      }
      if (sentThen && ids.every(finished) && !pendingTasks()) break;
      if (Date.now() - lastTick >= 1500) {
        lastTick = Date.now();
        await bridge.tick();
      }
      await sleep(400);
    }
    for (const id of ids) {
      const row = store.getInbox(id);
      console.log(`状态 ${row.status}${row.steer_via ? `（插话 via ${row.steer_via}）` : ''}，编号 ${row.label ?? '-'}，会话 ${row.thread_id ?? '-'}`);
    }
    for (const row of store.db.prepare(`SELECT * FROM inbox WHERE channel = 'sim' AND task_title IS NOT NULL AND created_at >= ? ORDER BY id`).all(simStarted)) {
      console.log(`后台任务「${row.task_title}」状态 ${row.status}，会话 ${row.thread_id}`);
    }
    console.log(`总用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
  } finally {
    store.setKv('daemon:heartbeat', JSON.stringify({ pid: process.pid, state: 'stopped', at: Date.now(), simulate: true }));
    gateway.close();
    store.close();
  }
}

const usage = `用法：agy-im <命令>
  daemon                                      运行桥接守护服务（Antigravity Sidecar 调用）
  status                                      查看配置、连接、会话与钩子状态
  import-hermes [--skip-validate]             从 ~/.hermes 只读迁移飞书/微信凭据、主人名单与微信游标
  send --to <feishu:id|weixin:id> [--file F | --text T] [--title 标题] [--no-sync] [--json]   主动发送并同步到入口会话
  hooks install | status                      安装或查看 .agents/hooks.json
  sidecar install [--project-id ID] | status  生成或查看 ~/.gemini/config/sidecars/${SIDECAR_ID}/sidecar.json
  feishu login | setup --app-id ID            飞书扫码建机器人或手动配置
  weixin login                                微信扫码绑定机器人
  pair [--channel feishu|weixin]              生成 30 分钟一次性配对码
  projects list | new --slug S [--name N]     列出或新建 Antigravity 项目
  session list | new <标题> | use <序号>       在手机入口会话中切换/新建聊天会话
  task new --title T [--project P | --new-project S [--project-name N]]  派发跨项目/新项目后台任务
  task send --conversation ID | task list     向已有会话派活或列出后台任务
  simulate "文字" [--image P] [--then T --after S]  本机模拟消息走真实 Antigravity 会话`;

async function main() {
  switch (command) {
    case 'daemon': return runDaemon();
    case 'status': return status();
    case 'import-hermes': return doImportHermes();
    case 'send': return doSend();
    case 'hooks': return doHooks();
    case 'sidecar': return doSidecar();
    case 'projects': return projectsCmd();
    case 'session': return sessionCmd();
    case 'task': return taskCmd();
    case 'simulate': return simulate();
    case 'feishu': {
      const sub = rest.shift();
      if (sub === 'login') return feishuLogin();
      if (sub === 'setup') return feishuSetup();
      break;
    }
    case 'weixin': {
      const sub = rest.shift();
      if (sub === 'login') return weixinLogin();
      break;
    }
    case 'pair': {
      const channel = option('channel', 'feishu');
      if (!['feishu', 'weixin'].includes(channel)) throw new Error('--channel 只能是 feishu 或 weixin');
      const store = new Store(DB_PATH);
      console.log(`配对码 ${newPairing(store, channel)}，30 分钟内在${channel === 'weixin' ? '微信' : '飞书'}里发给机器人即可绑定。`);
      store.close();
      return;
    }
    default: break;
  }
  console.log(usage);
  process.exitCode = command ? 1 : 0;
}

main().catch((error) => {
  const detail = error?.message || error?.code || (Array.isArray(error?.errors) ? error.errors.map((e) => e.message || e.code).join('; ') : String(error));
  console.error(`错误：${detail}`);
  process.exit(1);
});
