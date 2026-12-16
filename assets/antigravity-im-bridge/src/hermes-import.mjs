import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from './config.mjs';
import { validateCredentials } from './feishu.mjs';
import { setSecret } from './keychain.mjs';
import { CONFIG_PATH, DB_PATH, KEYCHAIN_SERVICE, WEIXIN_KEYCHAIN_SERVICE } from './paths.mjs';
import { Store } from './store.mjs';

export function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// 从本机 ~/.hermes 只读迁移飞书和微信凭据、主人白名单、微信游标与最新 context_token。
// 绝不打印密钥明文，也不修改 ~/.hermes 任何文件。
export async function importFromHermes({
  hermesDir = path.join(os.homedir(), '.hermes'),
  configPath = CONFIG_PATH,
  dbPath = DB_PATH,
  validateFeishu = true,
  setSecretFn = setSecret,
} = {}) {
  const env = parseEnvFile(path.join(hermesDir, '.env'));
  const config = loadConfig(configPath);
  const summary = { feishu: null, weixin: null };

  // 1. 飞书机器人
  const feishuAppId = env.FEISHU_APP_ID?.trim();
  const feishuSecret = env.FEISHU_APP_SECRET?.trim();
  if (feishuAppId && feishuSecret) {
    const domain = (env.FEISHU_DOMAIN || 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu';
    if (validateFeishu) {
      const ok = await validateCredentials(feishuAppId, feishuSecret, domain);
      if (!ok) throw new Error(`Hermes 飞书凭据校验失败（App ID: ${feishuAppId}）`);
    }
    await setSecretFn(feishuAppId, feishuSecret, KEYCHAIN_SERVICE);
    const approved = readJsonSafe(path.join(hermesDir, 'platforms', 'pairing', 'feishu-approved.json')) || {};
    const owners = new Set([
      ...(config.feishu?.appId === feishuAppId ? config.feishu.owners || [] : []),
      ...Object.keys(approved).filter((id) => /^ou_/.test(id)),
    ]);
    config.feishu = {
      appId: feishuAppId,
      domain,
      homeChannel: env.FEISHU_HOME_CHANNEL?.trim() || null,
      owners: [...owners],
    };
    summary.feishu = {
      appId: feishuAppId,
      domain,
      ownersCount: config.feishu.owners.length,
      homeChannel: config.feishu.homeChannel,
    };
  }

  // 2. 微信 iLink 机器人
  const wxAccountId = env.WEIXIN_ACCOUNT_ID?.trim();
  const wxAccountFile = wxAccountId ? readJsonSafe(path.join(hermesDir, 'weixin', 'accounts', `${wxAccountId}.json`)) : null;
  const wxToken = env.WEIXIN_TOKEN?.trim() || wxAccountFile?.token?.trim();
  if (wxAccountId && wxToken) {
    await setSecretFn(wxAccountId, wxToken, WEIXIN_KEYCHAIN_SERVICE);
    const allowed = String(env.WEIXIN_ALLOWED_USERS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const owners = new Set([
      ...(config.weixin?.accountId === wxAccountId ? config.weixin.owners || [] : []),
      ...allowed,
      ...(wxAccountFile?.user_id ? [wxAccountFile.user_id] : []),
      ...(env.WEIXIN_HOME_CHANNEL ? [env.WEIXIN_HOME_CHANNEL.trim()] : []),
    ]);
    const baseUrl = env.WEIXIN_BASE_URL?.trim() || wxAccountFile?.base_url?.trim() || 'https://ilinkai.weixin.qq.com';
    const cdnBaseUrl = env.WEIXIN_CDN_BASE_URL?.trim() || 'https://novac2c.cdn.weixin.qq.com/c2c';
    config.weixin = {
      accountId: wxAccountId,
      baseUrl,
      cdnBaseUrl,
      homeChannel: env.WEIXIN_HOME_CHANNEL?.trim() || wxAccountFile?.user_id || null,
      owners: [...owners],
      loginAt: Date.now(),
    };

    // 同步游标与最新 context_token，确保接管瞬间不重拉历史消息且立即可发回复
    const syncData = readJsonSafe(path.join(hermesDir, 'weixin', 'accounts', `${wxAccountId}.sync.json`));
    const ctxData = readJsonSafe(path.join(hermesDir, 'weixin', 'accounts', `${wxAccountId}.context-tokens.json`));
    const store = new Store(dbPath);
    try {
      if (syncData?.get_updates_buf) {
        store.setKv(`weixin:cursor:${wxAccountId}`, syncData.get_updates_buf);
      }
      if (ctxData && typeof ctxData === 'object') {
        for (const [userId, token] of Object.entries(ctxData)) {
          if (typeof token === 'string' && token) {
            store.setKv(`weixin:ctx:${wxAccountId}:${userId}`, JSON.stringify({ token, at: Date.now() }));
          }
        }
      }
    } finally {
      store.close();
    }
    summary.weixin = {
      accountId: wxAccountId,
      baseUrl,
      ownersCount: config.weixin.owners.length,
      cursorImported: Boolean(syncData?.get_updates_buf),
      contextTokensImported: ctxData ? Object.keys(ctxData).length : 0,
    };
  }

  saveConfig(config, configPath);
  return summary;
}
