import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const BRIDGE_DIR = path.resolve(HERE, '..');
export const PROJECT_DIR = path.resolve(process.env.AGY_IM_PROJECT_DIR || path.resolve(BRIDGE_DIR, '..'));

export const AGY_APP_DATA_DIR = path.resolve(
  process.env.ANTIGRAVITY_APP_DATA_DIR
  || process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR
  || path.join(HOME, '.gemini', 'antigravity'),
);
export const AGY_CONFIG_DIR = path.resolve(process.env.AGY_CONFIG_DIR || path.join(HOME, '.gemini', 'config'));
export const AGY_PROJECTS_DIR = path.join(AGY_CONFIG_DIR, 'projects');

// 自动从 ~/.gemini/config/projects/*.json 匹配当前入口项目目录对应的 Antigravity Project ID。
export function detectProjectId(projectDir = PROJECT_DIR, projectsDir = AGY_PROJECTS_DIR) {
  try {
    const target = path.resolve(projectDir);
    const files = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(projectsDir, file), 'utf8'));
        if (data.sidecar) continue;
        const uri = data.projectResources?.resources?.[0]?.folderUri;
        if (!uri || !uri.startsWith('file://')) continue;
        let folderPath = null;
        try { folderPath = fileURLToPath(uri); } catch { folderPath = decodeURIComponent(uri.slice(7)); }
        if (folderPath && path.resolve(folderPath) === target) {
          return data.id || path.basename(file, '.json');
        }
      } catch {}
    }
  } catch {}
  return '';
}

export const PROJECT_ID = process.env.AGY_IM_PROJECT_ID
  || process.env.ANTIGRAVITY_PROJECT_ID
  || detectProjectId(PROJECT_DIR, AGY_PROJECTS_DIR);

// 运行态数据放在工作区 .runtime/（0700 且 .gitignore 忽略），确保 Antigravity 沙箱内 CLI、钩子、Sidecar 与 read_file 零审批弹窗直连。
export const STATE_DIR = path.resolve(process.env.AGY_IM_STATE_DIR || path.join(PROJECT_DIR, '.runtime'));
export const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
export const DB_PATH = path.join(STATE_DIR, 'bridge.sqlite');
export const PROJECTS_CACHE_PATH = path.join(STATE_DIR, 'projects-cache.json');
export const MEDIA_DIR = path.join(STATE_DIR, 'media');
export const PUSHES_DIR = path.join(STATE_DIR, 'pushes');
export const LOCK_DIR = path.join(STATE_DIR, 'locks');
export const STEER_DIR = path.join(STATE_DIR, 'steer');
export const LOG_DIR = path.resolve(process.env.AGY_IM_LOG_DIR || path.join(STATE_DIR, 'logs'));
export const EXCHANGE_DIR = path.join(PROJECT_DIR, 'exchange');
export const BUTLER_DIR = path.join(PROJECT_DIR, '.agents', 'butler');

export const HOOK_SCRIPT = path.join(BRIDGE_DIR, 'bin', 'agy-im-hook.mjs');
export const HOOKS_FILE = path.join(PROJECT_DIR, '.agents', 'hooks.json');

// 新建独立项目的默认父目录：默认取入口项目的同级目录，也可通过 AGY_IM_PROJECTS_ROOT 显式指定。
export const PROJECTS_ROOT = path.resolve(process.env.AGY_IM_PROJECTS_ROOT || path.dirname(PROJECT_DIR));
export const SIDECAR_ID = process.env.AGY_IM_SIDECAR_ID || 'agy-im-bridge';
export const SIDECAR_DIR = path.join(AGY_CONFIG_DIR, 'sidecars', SIDECAR_ID);

export const KEYCHAIN_SERVICE = process.env.AGY_IM_FEISHU_KEYCHAIN_SERVICE || 'agy-im-bridge.feishu';
export const WEIXIN_KEYCHAIN_SERVICE = process.env.AGY_IM_WEIXIN_KEYCHAIN_SERVICE || 'agy-im-bridge.weixin';

export const DEFAULT_CHAT_MODEL = process.env.AGY_IM_CHAT_MODEL || 'gemini-4-hydrogen-high';
export const DEFAULT_TASK_MODEL = process.env.AGY_IM_TASK_MODEL || 'gemini-4-neon-high';

export const TIME_ZONE = process.env.AGY_IM_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
