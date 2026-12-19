import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  extractTurnOutcome,
  extractUserRequestText,
  findTurnStartStep,
  parseTranscriptJsonl,
} from '../src/antigravity.mjs';
import {
  Bridge,
  combineParts,
  composeBody,
  formatOutboundSyncMessage,
  parseCommand,
  pickAnswer,
  PUSH_SYNC_MAX_CHARS,
  TASK_ANSWER_MAX,
  taskAnswer,
} from '../src/bridge.mjs';
import { FeishuChannel, normalizeEvent } from '../src/feishu.mjs';
import { looksLikeMarkdown, parseContent, postRows, splitText, stripMarkdown } from '../src/feishu-format.mjs';
import { stageParagraph } from '../src/feishu-stream.mjs';
import { parseEnvFile } from '../src/hermes-import.mjs';
import { housekeep, LOG_MAX_BYTES } from '../src/housekeeping.mjs';
import { acquireLock } from '../src/lock.mjs';
import { detectProjectId, HOOK_SCRIPT } from '../src/paths.mjs';
import { preInvocationStopOutput, preToolUseStopOutput, steerOutput } from '../src/steer.mjs';
import { Store } from '../src/store.mjs';

const PROJECT = '/tmp/agy-im-project';
const PROJECT_ID = '00000000-0000-4000-8000-000000000001';

class FakeGateway {
  constructor() {
    this.threads = new Map();
    this.sent = [];
    this.notices = [];
    this.turns = new Map();
    this.projects = [
      { id: 'proj-demo', name: '示例工具箱', folderPath: '/tmp/demo-tools' },
      { id: PROJECT_ID, name: 'agy-im-bridge', folderPath: PROJECT },
    ];
    this.count = 0;
    this.failSend = 0;
  }

  async createThread({ projectId = PROJECT_ID, title, model, prompt = null }) {
    const id = `00000000-0000-0000-0000-${String(++this.count).padStart(12, '0')}`;
    this.threads.set(id, { id, projectId, title, model, archived: false, step: prompt ? 0 : -1 });
    this.turns.set(id, []);
    if (prompt) {
      this.sent.push({ threadId: id, text: prompt, model, initial: true });
      this.turns.get(id).push({
        baseStep: -1,
        turnId: 'step:0',
        body: prompt,
        started: true,
        ended: false,
        status: 'running',
        answer: null,
        partialAnswer: null,
        error: null,
      });
    }
    return { id, projectId, title, runState: prompt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' };
  }

  async readThread(id) {
    const t = this.threads.get(id);
    if (!t) throw new Error('not found');
    return t;
  }

  async sendMessage({ threadId, text, model }) {
    if (this.failSend > 0) {
      this.failSend -= 1;
      throw new Error('Language Server 暂不可用');
    }
    const t = this.threads.get(threadId);
    const baseStep = t.step;
    this.sent.push({ threadId, text, model });
    this.turns.get(threadId).push({
      baseStep,
      turnId: null,
      body: text,
      started: false,
      ended: false,
      status: 'queued',
      answer: null,
      partialAnswer: null,
      error: null,
    });
    return { baseStep, usedAsUser: true };
  }

  async sendSystemNotice({ threadId, title, text }) {
    this.notices.push({ threadId, title, text });
    return { delivered: true };
  }

  startTurn(threadId, idx = 0) {
    const t = this.threads.get(threadId);
    const rec = this.turns.get(threadId)[idx];
    t.step += 2;
    rec.started = true;
    rec.turnId = `step:${t.step - 1}`;
    rec.status = 'running';
    return rec.turnId;
  }

  completeTurn(threadId, turnId, answer, status = 'completed', error = null) {
    const rec = this.turns.get(threadId).find((r) => r.turnId === turnId);
    rec.ended = true;
    rec.status = status;
    rec.answer = answer;
    rec.error = error;
  }

  setPartial(threadId, turnId, partial) {
    const rec = this.turns.get(threadId).find((r) => r.turnId === turnId);
    rec.partialAnswer = partial;
  }

  async inspectTurn({ threadId, baseStep, turnId }) {
    const list = this.turns.get(threadId) || [];
    const rec = turnId
      ? list.find((r) => r.turnId === turnId)
      : list.find((r) => r.baseStep === baseStep);
    if (!rec) return { started: false, turnId: null, ended: false, status: 'queued', answer: null, partialAnswer: null, error: null };
    return { ...rec };
  }

  findProject(q) {
    return this.projects.find((p) => p.id === q || p.name === q) || null;
  }

  createProject({ name, slug }) {
    const p = { id: `proj-${slug}`, name, folderPath: `/tmp/projects/${slug}` };
    this.projects.push(p);
    return p;
  }
}

class FakeChannel {
  constructor({ progressEvery = null, progressMaxNotices = 5 } = {}) {
    this.replies = [];
    this.removed = [];
    this.failedMarks = [];
    this.failNext = 0;
    this.removeWorks = true;
    this.prepared = null;
    this.progressEvery = progressEvery;
    this.progressMaxNotices = progressMaxNotices;
    this.previews = [];
  }

  async reply(messageId, text, uuid, { chatId } = {}) {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('network error');
    }
    this.replies.push({ messageId, text, uuid, chatId });
  }

  async addTyping(messageId) {
    return `reaction-${messageId}`;
  }

  async removeReaction(messageId, reactionId) {
    this.removed.push(reactionId);
    return this.removeWorks;
  }

  async markFailed(messageId) {
    this.failedMarks.push(messageId);
  }

  async startPreview(messageId, chatId, text, uuid) {
    this.previews.push({ kind: 'start', messageId, text, uuid });
    return `preview-${this.previews.length}`;
  }

  async editReply(id, text, final) {
    this.previews.push({ kind: 'edit', id, text, final });
  }

  async prepare(row, meta) {
    return this.prepared ? this.prepared(row, meta) : { text: row.text, quote: null, attachments: [] };
  }
}

function setup({ channelName = 'feishu', owners = ['ou_me'], steerDir = null, channelOpts = {} } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const store = new Store(':memory:', now);
  const gateway = new FakeGateway();
  const channel = new FakeChannel(channelOpts);
  const config = {
    projectDir: PROJECT,
    projectId: PROJECT_ID,
    models: { chat: 'gemini-4-hydrogen-high', task: 'gemini-4-neon-high' },
    [channelName]: channelName === 'feishu'
      ? { appId: 'cli_test', owners: [...owners] }
      : { accountId: 'wx_bot', owners: [...owners] },
  };
  const bridge = new Bridge({
    store,
    gateway,
    channels: { [channelName]: channel },
    getConfig: () => config,
    addOwner: async (ch, id) => { config[ch].owners.push(id); },
    projectDir: PROJECT,
    projectId: PROJECT_ID,
    now,
    steerDir,
  });
  let seq = 0;
  const send = (text, extra = {}) => bridge.handleInbound({
    channel: channelName,
    appId: channelName === 'feishu' ? 'cli_test' : 'wx_bot',
    messageId: extra.messageId ?? `om_${++seq}`,
    chatId: 'oc_1',
    chatType: 'p2p',
    senderType: 'user',
    senderId: 'ou_me',
    text,
    createTime: clock,
    meta: { type: 'text', resources: [] },
    ...extra,
  });
  return { store, gateway, channel, config, bridge, send, advance: (ms) => { clock += ms; } };
}

test('未授权发件人被忽略，不回复也不保存原文', async () => {
  const t = setup();
  await t.send('秘密内容', { senderId: 'ou_stranger' });
  assert.equal(t.channel.replies.length, 0);
  const row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'ignored');
  assert.equal(row.text, null);
});

test('配对码在有效期内绑定发件人，过期无效', async () => {
  const t = setup({ owners: [] });
  t.store.setKv('pairing:feishu', JSON.stringify({ code: '123456', expiresAt: 1 }));
  await t.send('123456', { senderId: 'ou_expired' });
  assert.deepEqual(t.config.feishu.owners, []);

  t.store.setKv('pairing:feishu', JSON.stringify({ code: '654321', expiresAt: 1_800_000_060_000 }));
  await t.send('654321', { senderId: 'ou_new' });
  assert.deepEqual(t.config.feishu.owners, ['ou_new']);
  assert.match(t.channel.replies[0].text, /已绑定/);
});

test('群聊、错误应用和重复消息被过滤', async () => {
  const t = setup();
  await t.send('群消息', { chatType: 'group' });
  await t.send('别的应用', { appId: 'cli_other' });
  await t.send('第一次', { messageId: 'om_dup' });
  await t.send('第一次', { messageId: 'om_dup' });
  assert.equal(t.gateway.sent.length, 1);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM inbox').get().n, 1);
});

test('首条消息自动建入口会话（hydrogen-high），完成后发回最终答复并清表情', async () => {
  const t = setup();
  await t.send('今天天气怎么样');
  assert.equal(t.gateway.threads.size, 1);
  const [thread] = t.gateway.threads.values();
  assert.equal(thread.title, '飞书 · 入口');
  assert.equal(thread.model, 'gemini-4-hydrogen-high');
  assert.equal(t.gateway.sent[0].model, 'gemini-4-hydrogen-high');

  const turnId = t.gateway.startTurn(thread.id, 0);
  await t.bridge.tick();
  t.gateway.completeTurn(thread.id, turnId, '今日多云，18-24°C。');
  await t.bridge.tick();

  assert.equal(t.channel.replies.length, 1);
  assert.equal(t.channel.replies[0].text, '今日多云，18-24°C。');
  assert.equal(t.channel.removed.length, 1);
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'done');
});

test('微信单轮进度提醒严格遵循 5 次上限保护', async () => {
  const t = setup({
    channelName: 'weixin',
    channelOpts: { progressEvery: 3 * 60 * 1000, progressMaxNotices: 5 },
  });
  await t.send('帮我做一份季度复盘报告');
  const [thread] = t.gateway.threads.values();
  const turnId = t.gateway.startTurn(thread.id, 0);
  await t.bridge.tick();

  // 推进 7 个 3 分钟窗口（21 分钟），应只发出 5 条进度提醒
  for (let i = 0; i < 7; i += 1) {
    t.advance(3 * 60 * 1000 + 1000);
    await t.bridge.tick();
  }
  assert.equal(t.channel.replies.length, 5);
  assert.match(t.channel.replies[0].text, /还在处理/);
  assert.match(t.channel.replies[4].text, /后续不再发送进度提醒/);

  // 最终答复照常发出
  t.gateway.completeTurn(thread.id, turnId, '这是完整复盘结果。');
  await t.bridge.tick();
  assert.equal(t.channel.replies.length, 6);
  assert.equal(t.channel.replies[5].text, '这是完整复盘结果。');
});

test('微信进度提醒发送失败时立刻停止本轮后续提醒', async () => {
  const t = setup({
    channelName: 'weixin',
    channelOpts: { progressEvery: 3 * 60 * 1000, progressMaxNotices: 5 },
  });
  await t.send('长任务');
  const [thread] = t.gateway.threads.values();
  t.gateway.startTurn(thread.id, 0);
  await t.bridge.tick();

  t.channel.failNext = 1;
  t.advance(3 * 60 * 1000 + 1000);
  await t.bridge.tick();
  assert.equal(t.channel.replies.length, 0);
  assert.equal(t.store.db.prepare('SELECT progress_stopped FROM inbox').get().progress_stopped, 1);

  t.advance(10 * 60 * 1000);
  await t.bridge.tick();
  assert.equal(t.channel.replies.length, 0);
});

test('只有图片时等待 10 秒，期间来了文字合并投递', async () => {
  const t = setup();
  t.channel.prepared = async (row) => ({
    text: row.text || '',
    quote: null,
    attachments: row.text ? [] : [{ kind: 'image', label: '图片 1', path: '/tmp/a.png' }],
  });
  await t.send('', { meta: { type: 'image', resources: [{ kind: 'image', key: 'img1' }] } });
  assert.equal(t.gateway.sent.length, 0);
  t.advance(5000);
  await t.send('帮我看看这张表');
  assert.equal(t.gateway.sent.length, 1);
  assert.match(t.gateway.sent[0].text, /帮我看看这张表/);
  assert.match(t.gateway.sent[0].text, /\/tmp\/a\.png/);
});

test('会话斜杠命令（/新会话 /会话 /切换 /返回 /状态 /帮助）正常工作', async () => {
  const t = setup();
  await t.send('/帮助');
  assert.match(t.channel.replies.at(-1).text, /Antigravity/);

  await t.send('/新会话 读书笔记');
  assert.match(t.channel.replies.at(-1).text, /飞书 · 读书笔记/);

  await t.send('/新会话 旅行规划');
  await t.send('/会话');
  assert.match(t.channel.replies.at(-1).text, /1\. 飞书 · 读书笔记/);
  assert.match(t.channel.replies.at(-1).text, /2\. 飞书 · 旅行规划（当前）/);

  await t.send('/切换 1');
  assert.match(t.channel.replies.at(-1).text, /已切换到「飞书 · 读书笔记」/);

  await t.send('/返回');
  assert.match(t.channel.replies.at(-1).text, /已回到「飞书 · 旅行规划」/);

  await t.send('/状态');
  assert.match(t.channel.replies.at(-1).text, /gemini-4-hydrogen-high/);
  assert.match(t.channel.replies.at(-1).text, /gemini-4-neon-high/);
});

test('后台大任务支持已有项目与新建项目（neon-high），结果自动回传原手机消息', async () => {
  const t = setup();
  await t.send('帮我建个新项目写数据整理脚本');
  const [entryThread] = t.gateway.threads.values();
  const entryTurn = t.gateway.startTurn(entryThread.id, 0);
  await t.bridge.tick();

  const origin = t.bridge.originOf(entryThread.id);
  const opId = t.store.enqueueOp('start_task', {
    originId: origin.id,
    title: '数据脚本MVP',
    text: '构建最小原型并附单测',
    newProject: { slug: 'data-helper-mvp', name: '数据整理助手MVP' },
  });
  await t.bridge.tick();

  const op = t.store.getOp(opId);
  assert.equal(op.status, 'done');
  const opRes = JSON.parse(op.result);
  assert.equal(opRes.meta.projectName, '数据整理助手MVP');
  assert.equal(t.gateway.threads.get(opRes.threadId).model, 'gemini-4-neon-high');

  // 入口先结束
  t.gateway.completeTurn(entryThread.id, entryTurn, '已为你新建项目并派出后台任务。');
  await t.bridge.tick();

  // 后台任务完成，结果回到原消息
  t.gateway.completeTurn(opRes.threadId, 'step:0', 'MVP 代码和测试已完成。');
  await t.bridge.tick();

  const taskReply = t.channel.replies.find((r) => r.text.includes('「数据脚本MVP」做完了'));
  assert.ok(taskReply);
  assert.equal(taskReply.messageId, origin.message_id);
});

test('自动推送 sync_push：按 chat_id 反查入口会话、对话进行中先暂缓、空闲后实时同步且不回发飞书', async () => {
  const t = setup();
  await t.send('先建入口会话');
  const [entryThread] = t.gateway.threads.values();
  const turnId = t.gateway.startTurn(entryThread.id, 0);
  await t.bridge.tick();

  // 会话正在跑用户轮次时，sync_push 先暂缓不干扰
  const opId = t.store.enqueueOp('sync_push', {
    channel: 'feishu',
    targetId: 'oc_1',
    title: '每日资讯简报',
    body: '1）示例机构公布 2027 年度更新公告。',
    archiveFile: '/tmp/push-1.md',
  });
  await t.bridge.processPendingOps();
  assert.equal(t.gateway.notices.length, 0);
  assert.equal(t.store.getOp(opId).status, 'pending');

  // 用户轮次结束后，sync_push 自动同步到入口会话，且绝不触发回发飞书
  t.gateway.completeTurn(entryThread.id, turnId, '已收到。');
  await t.bridge.tick();
  const repliesBefore = t.channel.replies.length;
  await t.bridge.processPendingOps();

  const op = t.store.getOp(opId);
  assert.equal(op.status, 'done');
  assert.equal(t.gateway.notices.length, 1);
  assert.equal(t.gateway.notices[0].threadId, entryThread.id);
  assert.match(t.gateway.notices[0].title, /每日资讯简报/);
  assert.match(t.gateway.notices[0].text, /示例机构公布 2027/);
  assert.equal(t.channel.replies.length, repliesBefore);

  // 超长推送自动截断并保留原文留档路径
  const clipped = formatOutboundSyncMessage({
    channel: 'feishu',
    title: '长简报',
    body: '甲'.repeat(PUSH_SYNC_MAX_CHARS + 300),
    archiveFile: '/tmp/full.md',
  });
  assert.match(clipped, /\/tmp\/full\.md/);
  assert.ok(clipped.length < PUSH_SYNC_MAX_CHARS + 500);
});

test('Transcript 解析精确提取最终 PLANNER_RESPONSE，忽略 thinking 和中间 tool_calls', () => {
  const jsonl = [
    JSON.stringify({ step_index: '0', source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n查一下周末博物馆展览\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>' }),
    JSON.stringify({ step_index: '1', source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'internal thoughts', tool_calls: "[{'name':'search_web'}]", content: '正在为你查询...' }),
    JSON.stringify({ step_index: '2', source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'tool result raw text' }),
    JSON.stringify({ step_index: '3', source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'more thinking', content: '市立博物馆本周末有三个免费特展。' }),
  ].join('\n');

  const steps = parseTranscriptJsonl(jsonl);
  assert.equal(extractUserRequestText(steps[0].content), '查一下周末博物馆展览');
  const start = findTurnStartStep(steps, { baseStep: -1, body: '查一下周末博物馆展览' });
  assert.equal(start, 0);

  const outcome = extractTurnOutcome(steps, { turnStartStep: start, runState: 'RUN_STATE_IDLE' });
  assert.equal(outcome.ended, true);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.answer, '市立博物馆本周末有三个免费特展。');
});

test('飞书流式分段提交与编辑收尾', async () => {
  const t = setup();
  await t.send('写一段长分析');
  const [thread] = t.gateway.threads.values();
  const turnId = t.gateway.startTurn(thread.id, 0);
  await t.bridge.tick();

  assert.equal(stageParagraph(t.store, thread.id, '第一段结论。', null), true);
  await t.bridge.tick();
  assert.equal(t.channel.previews[0].kind, 'start');
  assert.equal(t.channel.previews[0].text, '第一段结论。');

  t.gateway.completeTurn(thread.id, turnId, '第一段结论。\n\n第二段详情。');
  await t.bridge.tick();
  assert.equal(t.channel.previews.at(-1).kind, 'edit');
  assert.equal(t.channel.previews.at(-1).final, true);
});

test('真实运行 agy-im-hook.mjs：仅对入口会话注入轻量锚点、抗压缩重锚、插话与 /停止', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-test-'));
  try {
    const dbFile = path.join(tmp, 'bridge.sqlite');
    const steerDir = path.join(tmp, 'steer');
    const store = new Store(dbFile);
    const entryCid = '11111111-1111-1111-1111-111111111111';
    const devCid = '22222222-2222-2222-2222-222222222222';
    store.addSession({ chatKey: 'feishu:cli:ou_me', threadId: entryCid, title: '飞书 · 入口', channel: 'feishu' });
    const row1 = store.insertInbound({ channel: 'feishu', messageId: 'm1', chatKey: 'feishu:cli:ou_me', sender: 'ou_me', text: '任务1' });
    store.updateInbox(row1.id, { status: 'running', thread_id: entryCid, turn_id: 'step:0' });
    const row2 = store.insertInbound({ channel: 'feishu', messageId: 'm2', chatKey: 'feishu:cli:ou_me', sender: 'ou_me', text: '补充一下要简短版本' });
    store.updateInbox(row2.id, { status: 'steer', thread_id: entryCid, turn_id: 'step:0', body: '补充一下要简短版本' });
    store.close();

    const runHook = (payload) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK_SCRIPT], {
        env: { ...process.env, AGY_IM_STATE_DIR: tmp, AGY_IM_LOG_DIR: path.join(tmp, 'logs') },
      });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', reject);
      child.on('close', () => resolve(JSON.parse(out || '{}')));
      child.stdin.end(JSON.stringify(payload));
    });

    // 普通开发会话不注入入口锚点
    const devStart = await runHook({ hookEventName: 'SessionStart', conversationId: devCid });
    assert.deepEqual(devStart, {});

    // 手机入口会话仅注入 1 行轻量锚点（不铺大段静态文本）
    const entryStart = await runHook({ hookEventName: 'SessionStart', conversationId: entryCid });
    const anchorText = entryStart.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(anchorText, /^\[IM 入口会话\]/);
    assert.ok(anchorText.length < 160, `预期轻量 1 行锚点，实际长度 ${anchorText.length}`);

    // 普通后续轮次不重复注入；满 40 步触发抗压缩重锚
    const normalTurn = await runHook({ hookEventName: 'PreInvocation', conversationId: entryCid, invocationNum: 0, initialNumSteps: 6 });
    assert.deepEqual(normalTurn, {});
    const reanchorTurn = await runHook({ hookEventName: 'PreInvocation', conversationId: entryCid, invocationNum: 0, initialNumSteps: 45 });
    assert.match(reanchorTurn.injectSteps?.[0]?.systemMessage?.systemMessage || '', /^\[IM 入口会话\]/);

    // PreInvocation 插话
    fs.mkdirSync(steerDir, { recursive: true });
    fs.writeFileSync(path.join(steerDir, entryCid), String(Date.now()));
    const steerRes = await runHook({ hookEventName: 'PreInvocation', conversationId: entryCid, invocationNum: 1 });
    assert.ok(steerRes.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('补充一下要简短版本'));

    // /停止 拦截 PreToolUse 与 PreInvocation
    fs.writeFileSync(path.join(steerDir, `${entryCid}.stop`), 'step:0');
    const denyRes = await runHook({ hookEventName: 'PreToolUse', conversationId: entryCid, toolCall: { name: 'run_command' } });
    assert.equal(denyRes.decision, 'deny');

    const stopGraceful = await runHook({ hookEventName: 'PreInvocation', conversationId: entryCid, invocationNum: 2 });
    assert.equal(stopGraceful.terminationBehavior, '');
    const stopHard = await runHook({ hookEventName: 'PreInvocation', conversationId: entryCid, invocationNum: 3 });
    assert.equal(stopHard.terminationBehavior, 'terminate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectProjectId 自动从 Antigravity projects 目录匹配工作区 Project ID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-detect-'));
  try {
    const workspaceDir = path.join(tmp, 'my-bridge');
    const projectsDir = path.join(tmp, 'projects');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });

    const sidecarId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const realId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    fs.writeFileSync(path.join(projectsDir, `${sidecarId}.json`), JSON.stringify({
      id: sidecarId,
      sidecar: true,
      projectResources: { resources: [{ folderUri: pathToFileURL(workspaceDir).href }] },
    }));
    fs.writeFileSync(path.join(projectsDir, `${realId}.json`), JSON.stringify({
      id: realId,
      name: 'my-bridge',
      projectResources: { resources: [{ folderUri: pathToFileURL(workspaceDir).href }] },
    }));

    assert.equal(detectProjectId(workspaceDir, projectsDir), realId);
    assert.equal(detectProjectId(path.join(tmp, 'nonexistent'), projectsDir), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('基础工具函数：命令解析、飞书 Markdown 分片、锁、数据清理与 env 解析', () => {
  assert.deepEqual(parseCommand('/新会话 周报'), { name: 'new', arg: '周报' });
  assert.deepEqual(parseCommand('／停止'), { name: 'stop', arg: '' });
  assert.equal(parseCommand('普通消息'), null);

  assert.equal(looksLikeMarkdown('**重点**'), true);
  assert.equal(looksLikeMarkdown('纯文本'), false);
  assert.equal(stripMarkdown('**加粗** [链接](https://a.com)'), '加粗 链接 (https://a.com)');

  const fenced = '```js\n' + 'const a = 1;\n'.repeat(120) + '```';
  const chunks = splitText(fenced, 500);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].endsWith('```'));
  assert.ok(chunks[1].startsWith('```js\n'));
  assert.ok(postRows('前文\n```py\nprint(1)\n```\n后文').length === 3);

  const longTask = taskAnswer('长报告', 'a'.repeat(TASK_ANSWER_MAX + 500), false);
  assert.ok(longTask.length <= TASK_ANSWER_MAX + 80);
  assert.match(longTask, /Antigravity 会话「长报告」/);

  assert.equal(pickAnswer({ status: 'failed', error: { message: 'timeout' } }), '这一轮执行失败：timeout');
  assert.equal(preToolUseStopOutput().decision, 'deny');
  assert.equal(preInvocationStopOutput(true).terminationBehavior, 'terminate');
  assert.equal(steerOutput('Stop', [{ body: '追问' }], '前文').decision, 'continue');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-util-'));
  try {
    const lock = acquireLock(tmp, 'feishu-test');
    assert.equal(lock.ok, true);
    lock.release();

    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(envFile, 'A=1\n# comment\nB="hello"\n');
    assert.deepEqual(parseEnvFile(envFile), { A: '1', B: 'hello' });

    const logFile = path.join(tmp, 'daemon.log');
    fs.writeFileSync(logFile, 'x'.repeat(LOG_MAX_BYTES + 10));
    const store = new Store(':memory:');
    const hk = housekeep({ store, mediaDir: path.join(tmp, 'media'), steerDir: path.join(tmp, 'steer'), logDir: tmp });
    assert.deepEqual(hk.rotated, ['daemon.log']);
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('飞书事件归一化与消息合并格式', () => {
  const ev = normalizeEvent({
    app_id: 'cli_1',
    message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', create_time: '1700000000000', content: JSON.stringify({ text: '你好' }) },
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
  });
  assert.equal(ev.channel, 'feishu');
  assert.equal(ev.text, '你好');
  assert.equal(ev.senderId, 'ou_1');

  const parsed = parseContent('post', JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '/状态' }]] } }));
  assert.equal(parsed.text, '/状态');

  const combined = combineParts([
    { text: '[图片 1]', attachments: [{ kind: 'image', label: '图片 1', path: '/p/1.jpg' }] },
    { text: '看这张', attachments: [] },
  ]);
  const body = composeBody(combined);
  assert.match(body, /看这张/);
  assert.match(body, /\/p\/1\.jpg/);
  assert.ok(typeof FeishuChannel === 'function');
});
