import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH, DEFAULT_CHAT_MODEL, DEFAULT_TASK_MODEL, PROJECT_DIR, PROJECT_ID } from './paths.mjs';

export function defaultConfig() {
  return {
    projectDir: PROJECT_DIR,
    projectId: PROJECT_ID,
    models: {
      chat: DEFAULT_CHAT_MODEL,
      task: DEFAULT_TASK_MODEL,
    },
    feishu: null,
    weixin: null,
  };
}

export function loadConfig(file = CONFIG_PATH) {
  const base = defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ...base,
      ...parsed,
      models: {
        ...base.models,
        ...(parsed?.models || {}),
      },
    };
  } catch (error) {
    if (error.code === 'ENOENT') return base;
    throw error;
  }
}

export function saveConfig(config, file = CONFIG_PATH) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function configMtime(file = CONFIG_PATH) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}
