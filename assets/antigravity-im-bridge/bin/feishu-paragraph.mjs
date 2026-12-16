#!/usr/bin/env node
// 给飞书入口会话用：把刚写好的一段定稿正文提交给桥接服务，实时更新到同一条飞书回复中。
import { stageParagraph } from '../src/feishu-stream.mjs';
import { DB_PATH, STEER_DIR } from '../src/paths.mjs';
import { Store } from '../src/store.mjs';

const thread = process.env.ANTIGRAVITY_CONVERSATION_ID;
if (!thread) process.exit(0);

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const text = Buffer.concat(chunks).toString('utf8');
if (!text.trim()) process.exit(0);

const store = new Store(DB_PATH);
try {
  stageParagraph(store, thread, text, STEER_DIR);
} finally {
  store.close();
}
