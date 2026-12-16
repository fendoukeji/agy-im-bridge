import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat_key TEXT NOT NULL,
  sender TEXT NOT NULL,
  chat_id TEXT,
  text TEXT,
  label TEXT,
  status TEXT NOT NULL,
  thread_id TEXT,
  client_id TEXT,
  turn_id TEXT,
  base_step INTEGER,
  answer TEXT,
  reaction_id TEXT,
  wake_count INTEGER NOT NULL DEFAULT 0,
  last_wake_at INTEGER,
  notice_sent INTEGER NOT NULL DEFAULT 0,
  progress_count INTEGER NOT NULL DEFAULT 0,
  progress_stopped INTEGER NOT NULL DEFAULT 0,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  error TEXT,
  meta TEXT,
  body TEXT,
  images TEXT,
  outcome TEXT,
  deliver_attempts INTEGER NOT NULL DEFAULT 0,
  merged_into INTEGER,
  steer_via TEXT,
  steer_prior TEXT,
  reply_to TEXT,
  task_title TEXT,
  created_at INTEGER NOT NULL,
  queued_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel, message_id)
);
CREATE INDEX IF NOT EXISTS inbox_status ON inbox (status);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_key TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  channel TEXT,
  model TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bindings (
  chat_key TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  previous_thread_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_ops_status ON pending_ops (status);
`;

export const ACTIVE_STATUSES = ['queued', 'running', 'replying'];

const EXTRA_INBOX_COLUMNS = {
  base_step: 'INTEGER',
  progress_count: 'INTEGER NOT NULL DEFAULT 0',
  progress_stopped: 'INTEGER NOT NULL DEFAULT 0',
  meta: 'TEXT',
  body: 'TEXT',
  images: 'TEXT',
  outcome: 'TEXT',
  deliver_attempts: 'INTEGER NOT NULL DEFAULT 0',
  merged_into: 'INTEGER',
  steer_via: 'TEXT',
  steer_prior: 'TEXT',
  reply_to: 'TEXT',
  task_title: 'TEXT',
};

export class Store {
  constructor(file, now = Date.now) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.now = now;
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const existing = new Set(this.db.prepare('PRAGMA table_info(inbox)').all().map((c) => c.name));
    for (const [name, type] of Object.entries(EXTRA_INBOX_COLUMNS)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE inbox ADD COLUMN ${name} ${type}`);
    }
    if (file !== ':memory:') {
      try { fs.chmodSync(file, 0o600); } catch {}
    }
  }

  close() {
    this.db.close();
  }

  insertInbound({ channel, messageId, chatKey, sender, chatId, text, meta }) {
    const time = this.now();
    const result = this.db.prepare(`INSERT OR IGNORE INTO inbox
      (channel, message_id, chat_key, sender, chat_id, text, meta, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`)
      .run(channel, messageId, chatKey, sender, chatId ?? null, text ?? null, meta ?? null, time, time);
    if (result.changes === 0) return null;
    return this.getInbox(Number(result.lastInsertRowid));
  }

  getInbox(id) {
    return this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) ?? null;
  }

  updateInbox(id, fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((key) => `${key} = ?`).join(', ');
    this.db.prepare(`UPDATE inbox SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((key) => fields[key]), this.now(), id);
  }

  activeInbox() {
    return this.db.prepare(`SELECT * FROM inbox WHERE status IN ('queued', 'running', 'replying') ORDER BY id`).all();
  }

  heldRows(chatKey) {
    return this.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status = 'held' ORDER BY id`).all(chatKey);
  }

  heldChats() {
    return this.db.prepare(`SELECT DISTINCT chat_key FROM inbox WHERE status = 'held'`).all().map((row) => row.chat_key);
  }

  retryRepliesNow(chatKey) {
    const result = this.db.prepare(`UPDATE inbox SET next_attempt_at = 0, updated_at = ? WHERE chat_key = ? AND status = 'replying' AND reply_attempts > 0`)
      .run(this.now(), chatKey);
    return Number(result.changes);
  }

  markSaid(chatKey) {
    this.setKv(`said:${chatKey}`, String(this.now()));
  }

  lastSaidAt(chatKey) {
    return Number(this.getKv(`said:${chatKey}`) ?? 0);
  }

  pendingCount(chatKey) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE chat_key = ? AND task_title IS NULL AND status IN ('received', 'held', 'delivering', 'steer', 'queued', 'running', 'replying')`)
      .get(chatKey).n;
  }

  insertTask({ origin, threadId, clientId, title, text, baseStep = -1, status = 'running', meta = null }) {
    const time = this.now();
    const result = this.db.prepare(`INSERT INTO inbox
      (channel, message_id, chat_key, sender, chat_id, text, body, meta, status, thread_id, client_id, base_step, reply_to, task_title,
       created_at, queued_at, last_wake_at, wake_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(
        origin.channel,
        `task:${clientId}`,
        origin.chat_key,
        origin.sender,
        origin.chat_id ?? null,
        text,
        text,
        meta,
        status,
        threadId,
        clientId,
        baseStep,
        origin.message_id,
        title,
        time,
        time,
        time,
        time,
      );
    return this.getInbox(Number(result.lastInsertRowid));
  }

  tasks(chatKey, { active = false, limit = 10 } = {}) {
    const filter = active ? `AND status IN ('delivering', 'queued', 'running', 'replying')` : '';
    return this.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND task_title IS NOT NULL ${filter} ORDER BY id DESC LIMIT ?`)
      .all(chatKey, limit);
  }

  prune(cutoff) {
    const result = this.db.prepare(`DELETE FROM inbox WHERE status IN ('done', 'failed', 'expired', 'ignored', 'command', 'merged', 'cancelled') AND updated_at < ?`)
      .run(cutoff);
    this.db.exec(`DELETE FROM kv WHERE (key LIKE 'stream:%' OR key LIKE 'paragraph:%')
      AND CAST(substr(key, instr(key, ':') + 1) AS INTEGER) NOT IN (SELECT id FROM inbox)`);
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'stopped:%' AND CAST(value AS INTEGER) < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'weixin:sent:%' AND json_valid(value) AND json_extract(value, '$.at') < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'said:%' AND CAST(value AS INTEGER) < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM pending_ops WHERE status IN ('done', 'failed') AND updated_at < ?`).run(cutoff);
    return Number(result.changes);
  }

  // ---- 插话与停止 ----

  steerRows(threadId = null) {
    if (threadId) return this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' AND thread_id = ? ORDER BY id`).all(threadId);
    return this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' ORDER BY id`).all();
  }

  runningInThread(threadId) {
    return this.db.prepare(`SELECT * FROM inbox WHERE status = 'running' AND thread_id = ? ORDER BY id`).all(threadId);
  }

  claimSteer({ threadId, turnId = null, via, prior = null }) {
    const time = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = turnId
        ? this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' AND thread_id = ? AND (turn_id = ? OR turn_id IS NULL) ORDER BY id`).all(threadId, turnId)
        : this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' AND thread_id = ? ORDER BY id`).all(threadId);
      rows.forEach((row, index) => {
        this.db.prepare(`UPDATE inbox SET status = 'running', turn_id = COALESCE(turn_id, ?), steer_via = ?, steer_prior = ?, updated_at = ? WHERE id = ?`)
          .run(turnId, via, via === 'stop' && index === 0 ? (prior ?? '') : null, time, row.id);
      });
      this.db.exec('COMMIT');
      return rows;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseSteer(id) {
    const result = this.db.prepare(`UPDATE inbox SET status = 'delivering', turn_id = NULL, updated_at = ? WHERE id = ? AND status = 'steer'`)
      .run(this.now(), id);
    return result.changes > 0;
  }

  // ---- Sidecar 代理操作队列（供沙箱内 CLI 委托沙箱外 Sidecar 执行新项目注册与 --as-user 投递）----

  enqueueOp(opType, payload) {
    const time = this.now();
    const res = this.db.prepare(`INSERT INTO pending_ops (op_type, payload, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`)
      .run(opType, JSON.stringify(payload), time, time);
    return Number(res.lastInsertRowid);
  }

  getOp(id) {
    return this.db.prepare('SELECT * FROM pending_ops WHERE id = ?').get(id) ?? null;
  }

  pendingOps(limit = 20) {
    return this.db.prepare(`SELECT * FROM pending_ops WHERE status = 'pending' ORDER BY id LIMIT ?`).all(limit);
  }

  completeOp(id, { status, result = null, error = null }) {
    this.db.prepare(`UPDATE pending_ops SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ?`)
      .run(status, result != null ? JSON.stringify(result) : null, error ?? null, this.now(), id);
  }

  // ---- KV 与会话 ----

  nextLabel(prefix) {
    const key = `seq:${prefix}`;
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    const next = (row ? Number(row.value) : 0) + 1;
    this.setKv(key, String(next));
    return `${prefix}-${next}`;
  }

  getKv(key) {
    return this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
  }

  setKv(key, value) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteKv(key) {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  addSession({ chatKey, threadId, title, channel = null, model = null }) {
    const time = this.now();
    const inferredChannel = channel || (chatKey ? chatKey.split(':')[0] : null);
    this.db.prepare(`INSERT INTO sessions (chat_key, thread_id, title, channel, model, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET title = excluded.title, model = COALESCE(excluded.model, sessions.model)`)
      .run(chatKey, threadId, title, inferredChannel, model, time, time);
  }

  sessions(chatKey) {
    return this.db.prepare('SELECT * FROM sessions WHERE chat_key = ? ORDER BY id').all(chatKey);
  }

  sessionByThread(threadId) {
    return this.db.prepare('SELECT * FROM sessions WHERE thread_id = ?').get(threadId) ?? null;
  }

  touchSession(threadId) {
    this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE thread_id = ?').run(this.now(), threadId);
  }

  binding(chatKey) {
    return this.db.prepare('SELECT * FROM bindings WHERE chat_key = ?').get(chatKey) ?? null;
  }

  bind(chatKey, threadId) {
    const current = this.binding(chatKey);
    if (current?.thread_id === threadId) return;
    this.db.prepare(`INSERT INTO bindings (chat_key, thread_id, previous_thread_id, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET previous_thread_id = bindings.thread_id, thread_id = excluded.thread_id, updated_at = excluded.updated_at`)
      .run(chatKey, threadId, null, this.now());
  }

  replaceSessionThread(oldThreadId, newThreadId) {
    const time = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE sessions SET thread_id = ?, last_used_at = ? WHERE thread_id = ?').run(newThreadId, time, oldThreadId);
      this.db.prepare('UPDATE bindings SET thread_id = ?, updated_at = ? WHERE thread_id = ?').run(newThreadId, time, oldThreadId);
      this.db.prepare('UPDATE bindings SET previous_thread_id = ? WHERE previous_thread_id = ?').run(newThreadId, oldThreadId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
