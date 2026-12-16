import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR } from './paths.mjs';

export function createLogger(name = 'daemon', stream = null) {
  let filePath = null;
  if (!stream) {
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
      filePath = path.join(LOG_DIR, `${name}.log`);
    } catch {}
  }

  const write = (level, message, fields) => {
    const extra = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    const line = `${new Date().toISOString()} [${level}] [${name}] ${message}${extra}\n`;
    if (stream) {
      stream.write(line);
      return;
    }
    try {
      if (filePath) fs.appendFileSync(filePath, line, { mode: 0o600 });
    } catch {}
    // Sidecar 的 stdout/stderr 会被 Antigravity 记录到 sidecar_data/logs/
    process.stderr.write(line);
  };

  return {
    info: (message, fields) => write('INFO', message, fields),
    warn: (message, fields) => write('WARN', message, fields),
    error: (message, fields) => write('ERROR', message, fields),
  };
}

export const silentLogger = {
  info() {},
  warn() {},
  error() {},
};
