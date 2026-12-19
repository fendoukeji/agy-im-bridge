import fs from 'node:fs';
import path from 'node:path';

export const RETENTION_DAYS = 30;
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

export function pruneFiles(dir, cutoff) {
  let removed = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        removed += pruneFiles(file, cutoff);
        if (!fs.readdirSync(file).length) fs.rmdirSync(file);
      } else if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file);
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

export function rotateLog(file, maxBytes = LOG_MAX_BYTES) {
  let size;
  try { size = fs.statSync(file).size; } catch { return false; }
  try { fs.chmodSync(file, 0o600); } catch {}
  if (size <= maxBytes) return false;
  fs.copyFileSync(file, `${file}.1`);
  fs.chmodSync(`${file}.1`, 0o600);
  fs.truncateSync(file, 0);
  return true;
}

export function pruneStopMarkers(dir, cutoff) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of entries.filter((n) => n.endsWith('.stop'))) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) { fs.unlinkSync(file); removed += 1; }
    } catch {}
  }
  return removed;
}

export function housekeep({ store, mediaDir, pushesDir = null, steerDir, logDir, now = Date.now(), log }) {
  const cutoff = now - RETENTION_DAYS * DAY;
  const result = {
    records: store.prune(cutoff),
    media: pruneFiles(mediaDir, cutoff),
    pushes: pushesDir ? pruneFiles(pushesDir, cutoff) : 0,
    stopMarkers: pruneStopMarkers(steerDir, now - DAY),
    rotated: [],
  };
  try { fs.chmodSync(logDir, 0o700); } catch {}
  for (const name of ['daemon.log', 'hook.log', 'feishu-login.log']) {
    try {
      if (rotateLog(path.join(logDir, name))) result.rotated.push(name);
    } catch (error) {
      log?.warn('轮转日志失败', { file: name, error: error.message });
    }
  }
  if (result.records || result.media || result.pushes || result.stopMarkers || result.rotated.length) log?.info('已整理本机数据', result);
  return result;
}
