import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { FeishuStream } from './feishu-stream.mjs';
import { DEFAULT_CHAT_MODEL, DEFAULT_TASK_MODEL, TIME_ZONE } from './paths.mjs';
import { clearSteer, clearStop, markSteer, markStop, stopTarget } from './steer.mjs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const TIMING = {
  noticeAfter: 90 * SECOND,
  lostAfter: 15 * MINUTE,
  staleAfter: 6 * 60 * MINUTE,
  expireAfter: 30 * MINUTE,
  holdForText: 10 * SECOND,
  holdMax: 1 * MINUTE,
  replyRetries: 8,
};

const CHANNEL_NAMES = { feishu: '飞书', weixin: '微信', sim: '本机模拟' };
const LABEL_PREFIX = { feishu: 'F', weixin: 'W', sim: 'S' };

const HELP_LINES = [
  '直接发消息就会转给本机 Antigravity 个人管家，答复会回到这里。文字、图片、文件、语音、合并转发都可以发。',
  '引用一条消息再回复，管家会看到被引用的内容。',
  '',
  '会话命令：',
  '/新会话 标题　在本项目里新开一个会话并切换过去',
  '/会话　列出你的会话',
  '/切换 序号　切换到列表里的会话',
  '/返回　回到上一个会话',
  '/状态　查看当前会话、模型和排队情况',
  '/停止　让管家立即停下手头这一轮，并取消还没开始处理的消息',
];
const HELP = [...HELP_LINES, '/微信登录　把微信绑定二维码发到这里，扫码后接入微信'].join('\n');

export function helpText(channel) {
  if (channel !== 'weixin') return HELP;
  return [
    '直接发消息就会转给本机 Antigravity 个人管家，答复会发回这里。文字、图片、文件、语音都可以发。',
    '引用一条消息再发，管家会看到被引用的内容。',
    '要处理一阵的事，每过 3 分钟会说一声还在处理（单轮最多 5 次提醒），做完直接发完整答复。',
    ...HELP_LINES.slice(2),
  ].join('\n');
}

export function parseCommand(text) {
  const match = /^[/／](\S+)\s*([\s\S]*)$/.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const arg = match[2].trim();
  const table = {
    help: 'help', '帮助': 'help', '?': 'help', '？': 'help',
    new: 'new', '新会话': 'new', '新建': 'new',
    list: 'list', sessions: 'list', '会话': 'list', '列表': 'list',
    use: 'use', '切换': 'use',
    back: 'back', '返回': 'back',
    status: 'status', '状态': 'status',
    stop: 'stop', '停止': 'stop', '停': 'stop',
    '微信登录': 'weixin-login', '接入微信': 'weixin-login',
  };
  return table[name] ? { name: table[name], arg } : { name: 'unknown', arg: match[1] };
}

function formatTime(ms) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TIME_ZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function parseMeta(row) {
  try { return JSON.parse(row.meta || '{}') || {}; } catch { return {}; }
}

const PLACEHOLDER = /\[(图片|视频|文件|语音) (\d+)\]/g;

export function userText(row) {
  return String(row?.text || '').replace(PLACEHOLDER, '').trim();
}

export function combineParts(parts) {
  const counts = {};
  const texts = [];
  const quotes = [];
  const attachments = [];
  for (const part of parts) {
    const renamed = new Map();
    for (const item of part.attachments || []) {
      const kind = item.label?.replace(/ \d+$/, '') || item.kind;
      counts[kind] = (counts[kind] || 0) + 1;
      const label = `${kind} ${counts[kind]}`;
      if (item.label) renamed.set(item.label, label);
      attachments.push({ ...item, label });
    }
    const text = String(part.text || '').replace(PLACEHOLDER, (all, kind, n) => `[${renamed.get(`${kind} ${n}`) ?? `${kind} ${n}`}]`).trim();
    if (text) texts.push(text);
    for (const quote of part.quotes ?? (part.quote ? [part.quote] : [])) quotes.push(quote);
  }
  return { text: texts.join('\n'), quotes, attachments };
}

export function composeBody(prepared) {
  const parts = [];
  if (prepared.text?.trim()) parts.push(prepared.text.trim());
  const quotes = prepared.quotes ?? (prepared.quote ? [prepared.quote] : []);
  for (const quote of quotes) {
    const from = { bot: '管家之前的一条答复', user: '你之前发的一条消息' }[quote.from] ?? '一条消息';
    const quoted = String(quote.text || '').split('\n').map((line) => `> ${line}`).join('\n');
    parts.push(`（引用了${from}）\n${quoted}`);
  }
  if (prepared.attachments?.length) {
    const lines = prepared.attachments.map((item) => {
      const name = item.name ? `「${item.name}」` : '';
      return item.path ? `- ${item.label}${name}：${item.path}` : `- ${item.label}${name}下载失败：${item.error}`;
    });
    parts.push(`（附件，已存到工作区本机目录，可直接用 read_file 查看）\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

export function pickAnswer(outcome) {
  if (outcome.status === 'failed') {
    return `这一轮执行失败${outcome.error?.message ? `：${outcome.error.message}` : '。'}`;
  }
  if (outcome.status === 'interrupted') {
    return outcome.answer
      ? `这一轮已停止。停止前的最后说明：\n\n${outcome.answer}`
      : '这一轮已停止。';
  }
  return outcome.answer || '（这一轮已完成，但没有文字答复）';
}

export function stoppedAnswer(outcome, fired) {
  const answer = pickAnswer(outcome);
  if (fired || outcome.status !== 'completed') return answer;
  return `这一轮在停下之前已经做完了。\n\n${answer}`;
}

function minutesSince(time, now) {
  const minutes = Math.floor((now - time) / 60000);
  return minutes < 1 ? '不到 1 分钟' : `${minutes} 分钟`;
}

function replyTarget(row) {
  return row.reply_to || row.message_id;
}

export const TASK_ANSWER_MAX = 4000;

export function taskAnswer(title, answer, failed) {
  let body = String(answer);
  if (body.length > TASK_ANSWER_MAX) {
    const limit = TASK_ANSWER_MAX - 200;
    const cut = body.lastIndexOf('\n\n', limit);
    body = `${body.slice(0, cut > limit / 2 ? cut : limit)}\n\n……后面还有，完整内容在 Antigravity 会话「${title}」里。`;
  }
  return `「${title}」${failed ? '没有做完' : '做完了'}。\n\n${body}`;
}

function answerFailed(outcome) {
  return outcome.status === 'failed' || outcome.status === 'interrupted';
}

export const PUSH_SYNC_MAX_CHARS = 6000;

export function formatOutboundSyncMessage({ channel = 'feishu', title = null, body = '', sourceFile = null, archiveFile = null, sentAt = Date.now() }) {
  const chLabel = CHANNEL_NAMES[channel] ?? channel;
  const header = [
    `[自动推送同步｜以下内容已由外部定时任务直发至${chLabel}，仅同步留档以便主人后续追问。请不要调用任何工具，也不要向${chLabel}重复发消息，仅简短回复「已记录」即可。]`,
    `时间：${formatTime(sentAt)}`,
  ];
  if (title) header.push(`标题：${title}`);
  if (sourceFile) header.push(`来源：${sourceFile}`);
  if (archiveFile) header.push(`留档：${archiveFile}`);
  const text = String(body || '').trim();
  const clipped = text.length > PUSH_SYNC_MAX_CHARS
    ? `${text.slice(0, PUSH_SYNC_MAX_CHARS)}\n\n（正文共 ${text.length} 字，以上为前 ${PUSH_SYNC_MAX_CHARS} 字；完整原文已保存在：${archiveFile || sourceFile || '源文件路径'}，追问细节时可用 read_file 查看）`
    : text;
  return `${header.join('\n')}\n\n---\n${clipped}`;
}

export class Bridge {
  constructor({
    store,
    gateway,
    channels,
    getConfig,
    addOwner,
    projectDir,
    projectId,
    log,
    now = Date.now,
    timing = TIMING,
    steerDir = null,
    actions = {},
  }) {
    this.store = store;
    this.stream = new FeishuStream(store, now, log);
    this.gateway = gateway;
    this.channels = channels;
    this.getConfig = getConfig;
    this.addOwner = addOwner;
    this.projectDir = path.resolve(projectDir);
    this.projectId = projectId;
    this.log = log;
    this.now = now;
    this.timing = timing;
    this.steerDir = steerDir;
    this.chains = new Map();
    this.ticking = false;
    this.actions = actions;
  }

  owners(channel) {
    return this.getConfig()?.[channel]?.owners ?? [];
  }

  chatModel() {
    return this.getConfig()?.models?.chat || DEFAULT_CHAT_MODEL;
  }

  taskModel() {
    return this.getConfig()?.models?.task || DEFAULT_TASK_MODEL;
  }

  // 同步入口：只校验并落库，立即返回（满足飞书 3 秒确认要求）
  handleInbound(event) {
    const config = this.getConfig()?.[event.channel] ?? {};
    if (!event.messageId || !event.senderId) return null;
    const account = config.appId ?? config.accountId ?? null;
    if (event.appId && account && event.appId !== account) return null;
    if (event.chatType && event.chatType !== 'p2p') {
      this.log?.info('忽略非私聊消息', { chatType: event.chatType });
      return null;
    }
    if (event.senderType && event.senderType !== 'user') return null;
    const botOpenId = this.channels[event.channel]?.botOpenId;
    if (botOpenId && event.senderId === botOpenId) return null;
    const chatKey = `${event.channel}:${account ?? 'local'}:${event.senderId}`;
    const meta = { ...(event.meta || {}), sentAt: event.createTime ?? null };
    const row = this.store.insertInbound({
      channel: event.channel,
      messageId: event.messageId,
      chatKey,
      sender: event.senderId,
      chatId: event.chatId,
      text: event.text,
      meta: JSON.stringify(meta),
    });
    if (!row) return null;
    if (this.owners(event.channel).includes(event.senderId) && this.store.retryRepliesNow(chatKey)) {
      this.log?.info('用户发来新消息，马上重试未发出的答复', { chat: event.channel });
    }
    return this.#serial(chatKey, () => this.#process(row));
  }

  #serial(key, task) {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(task).catch((error) => {
      this.log?.error('处理消息失败', { error: error.message });
    });
    this.chains.set(key, next);
    next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    return next;
  }

  async #say(row, text, suffix = 'r') {
    const channel = this.channels[row.channel];
    try {
      await channel.reply(replyTarget(row), text, `agyim-${row.id}-${suffix}`, { chatId: row.chat_id });
      this.store.markSaid(row.chat_key);
      return true;
    } catch (error) {
      this.log?.warn('发送提示失败', { id: row.id, error: error.message });
      return false;
    }
  }

  async #process(row) {
    if (!this.owners(row.channel).includes(row.sender)) {
      await this.#tryPair(row);
      return;
    }
    const meta = parseMeta(row);
    if (meta.sentAt && this.now() - meta.sentAt > this.timing.expireAfter) {
      this.store.updateInbox(row.id, { status: 'expired' });
      this.log?.info('消息发出超过 30 分钟才收到，不执行', { id: row.id, sentAt: meta.sentAt });
      await this.#say(row, `这条消息是 ${formatTime(meta.sentAt)} 发的，那时桥接服务没连上，超过 30 分钟才收到，为免误操作没有执行。还需要的话请重发一次。`);
      return;
    }
    const hasContent = Boolean(row.text?.trim()) || meta.resources?.length || meta.merged || meta.parentId;
    if (!hasContent) {
      this.store.updateInbox(row.id, { status: 'ignored' });
      return;
    }
    if (this.actions.intercept && await this.actions.intercept(row)) {
      this.store.updateInbox(row.id, { status: 'command' });
      return;
    }
    const plain = !meta.type || meta.type === 'text' || (meta.type === 'post' && !meta.resources?.length && !meta.merged);
    const command = plain && row.text ? parseCommand(row.text) : null;
    if (command) {
      if (command.name !== 'stop') await this.#flushHeld(row.chat_key, true);
      this.store.updateInbox(row.id, { status: 'command' });
      const answer = await this.#command(row, command);
      if (answer) await this.#say(row, answer);
      return;
    }
    const imageOnly = !userText(row) && !meta.merged && meta.resources?.length > 0
      && meta.resources.every((resource) => resource.kind === 'image');
    const holding = this.store.heldRows(row.chat_key).length > 0;
    if (imageOnly || holding) {
      const reactionId = await this.channels[row.channel].addTyping?.(row.message_id, { chatId: row.chat_id });
      this.store.updateInbox(row.id, { status: 'held', reaction_id: reactionId ?? null });
      if (imageOnly) {
        this.log?.info('收到图片，等 10 秒看有没有文字', { id: row.id });
        return;
      }
      await this.#flushHeld(row.chat_key, true);
      return;
    }
    await this.#tryDeliver(row);
  }

  #heldDue(rows, time) {
    if (!rows.length) return false;
    return time - rows.at(-1).created_at >= this.timing.holdForText || time - rows[0].created_at >= this.timing.holdMax;
  }

  async #flushHeld(chatKey, force = false) {
    const rows = this.store.heldRows(chatKey);
    if (!rows.length || (!force && !this.#heldDue(rows, this.now()))) return;
    const leader = rows.at(-1);
    if (rows.length > 1) {
      const parts = [];
      for (const row of rows) parts.push(await this.#prepareParts(row));
      const combined = combineParts(parts);
      const images = combined.attachments.filter((item) => item.kind === 'image' && item.path).map((item) => item.path);
      this.store.updateInbox(leader.id, { body: composeBody(combined), images: JSON.stringify(images) });
      const channel = this.channels[leader.channel];
      for (const row of rows.slice(0, -1)) {
        this.store.updateInbox(row.id, { status: 'merged', merged_into: leader.id });
        await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
      }
      this.log?.info('合并先后发来的消息', { ids: rows.map((row) => row.id), leader: leader.id });
    }
    await this.#tryDeliver(this.store.getInbox(leader.id));
  }

  async #tryDeliver(row) {
    try {
      await this.#deliver(row);
    } catch (error) {
      const current = this.store.getInbox(row.id);
      const attempts = (current.deliver_attempts ?? 0) + 1;
      this.log?.warn('转给 Antigravity 失败', { id: row.id, attempts, error: error.message });
      if (attempts >= 3) {
        this.store.updateInbox(row.id, { status: 'failed', deliver_attempts: attempts, error: error.message });
        await this.#say(row, `没能把这条消息转给 Antigravity（${error.message}）。请稍后重发。`, 'e');
        const channel = this.channels[row.channel];
        const cleared = await channel.removeReaction?.(row.message_id, current.reaction_id, { chatId: row.chat_id });
        if (cleared !== false) await channel.markFailed?.(row.message_id, { chatId: row.chat_id });
        return;
      }
      this.store.updateInbox(row.id, {
        status: 'delivering',
        deliver_attempts: attempts,
        error: error.message,
        next_attempt_at: this.now() + 20 * SECOND * attempts,
      });
    }
  }

  async #tryPair(row) {
    const pairing = JSON.parse(this.store.getKv(`pairing:${row.channel}`) || 'null');
    if (pairing && this.now() < pairing.expiresAt && row.text?.trim() === pairing.code) {
      await this.addOwner(row.channel, row.sender);
      this.store.deleteKv(`pairing:${row.channel}`);
      this.store.updateInbox(row.id, { status: 'command' });
      this.log?.info('已绑定新的主人', { channel: row.channel });
      await this.#say(row, `已绑定。现在发来的消息会转给这台 Mac 上的 Antigravity 个人管家。\n\n${helpText(row.channel)}`);
      return;
    }
    this.store.updateInbox(row.id, { status: 'ignored', text: null, meta: null });
    this.log?.warn('忽略未授权发件人', { channel: row.channel, sender: row.sender });
  }

  // ---- 会话管理 ----

  titleFor(channel, title) {
    return `${CHANNEL_NAMES[channel] ?? channel} · ${title}`;
  }

  async createSession(chatKey, title) {
    const channel = chatKey.split(':')[0];
    const fullTitle = this.titleFor(channel, title);
    const model = this.chatModel();
    // 先创建延迟物化占位会话，待首条用户消息到达时通过 CreateConversation(prompt) 原子创建并立即唤醒，
    // 彻底避免空会话不唤醒与 SessionStart 竞态问题。
    const placeholderId = `pending:${randomUUID()}`;
    this.store.addSession({ chatKey, threadId: placeholderId, title: fullTitle, channel, model });
    this.store.bind(chatKey, placeholderId);
    this.log?.info('已登记新手机入口会话（首条消息到达时创建）', { thread: placeholderId, title: fullTitle, model });
    return { threadId: placeholderId, title: fullTitle, model };
  }

  async #usableThread(threadId) {
    if (!threadId || threadId.startsWith('pending:')) return false;
    try {
      const thread = await this.gateway.readThread(threadId);
      if (thread.archived) return false;
      if (this.projectId && thread.projectId && thread.projectId !== this.projectId) return false;
      return true;
    } catch (error) {
      this.log?.warn('读取绑定会话失败', { thread: threadId, error: error.message });
      return false;
    }
  }

  async ensureThread(chatKey) {
    const binding = this.store.binding(chatKey);
    if (binding && await this.#usableThread(binding.thread_id)) return binding.thread_id;
    if (binding && binding.thread_id?.startsWith('pending:')) return binding.thread_id;
    const session = await this.createSession(chatKey, '入口');
    return session.threadId;
  }

  switchTo(chatKey, index) {
    const sessions = this.store.sessions(chatKey);
    const target = sessions[index - 1];
    if (!target) return null;
    this.store.bind(chatKey, target.thread_id);
    this.store.touchSession(target.thread_id);
    return target;
  }

  listText(chatKey) {
    const current = this.store.binding(chatKey)?.thread_id;
    const sessions = this.store.sessions(chatKey);
    if (!sessions.length) return '还没有会话。直接发消息会自动建一个入口会话。';
    return sessions.map((s, index) => `${index + 1}. ${s.title}${s.thread_id === current ? '（当前）' : ''}`).join('\n');
  }

  // ---- 跨项目与新项目后台任务 ----

  originOf(threadId) {
    return this.store.runningInThread(threadId).filter((row) => !row.task_title).at(-1)
      ?? this.store.db.prepare(`SELECT * FROM inbox WHERE thread_id = ? AND task_title IS NULL AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1`).get(threadId)
      ?? null;
  }

  async startTask({ origin, text, title = null, threadId = null, projectId = null, newProject = null, model = null }) {
    if (!String(text || '').trim()) throw new Error('没有任务说明');
    const chosenModel = model || this.taskModel();
    let target = threadId;
    let name = title;
    let baseStep = -1;
    let metaObj = { model: chosenModel };

    if (target) {
      if (target === origin.thread_id || this.store.sessionByThread(target)) {
        throw new Error('这是手机入口会话，不能当后台任务的会话。要换手机会话请用 /切换。');
      }
      const existing = await this.gateway.readThread(target);
      name = name || existing.title || '后台任务';
      const sent = await this.gateway.sendMessage({ threadId: target, text: text.trim(), model: chosenModel });
      baseStep = sent.baseStep;
      metaObj = { ...metaObj, projectId: existing.projectId, reusedConversation: true };
    } else {
      if (!name) throw new Error('新开任务会话要有标题');
      let targetProjectId = projectId || this.projectId;
      let projectInfo = null;
      if (newProject) {
        projectInfo = this.gateway.createProject({ name: newProject.name || name, slug: newProject.slug });
        targetProjectId = projectInfo.id;
        metaObj = { ...metaObj, projectId: projectInfo.id, projectName: projectInfo.name, cwd: projectInfo.folderPath, createdProject: true };
      } else if (projectId) {
        const found = this.gateway.findProject(projectId);
        if (found) {
          targetProjectId = found.id;
          metaObj = { ...metaObj, projectId: found.id, projectName: found.name, cwd: found.folderPath };
        } else {
          metaObj = { ...metaObj, projectId: targetProjectId };
        }
      }
      const created = await this.gateway.createThread({
        projectId: targetProjectId,
        title: name,
        model: chosenModel,
        tags: ['im-bridge-task'],
        prompt: text.trim(),
      });
      target = created.id;
      baseStep = -1;
    }

    const clientId = randomUUID();
    const row = this.store.insertTask({
      origin,
      threadId: target,
      clientId,
      title: name,
      text: text.trim(),
      baseStep,
      status: 'queued',
      meta: JSON.stringify(metaObj),
    });
    this.log?.info('已派出后台任务', { id: row.id, thread: target, projectId: metaObj.projectId, model: chosenModel });
    return { threadId: target, title: name, row, meta: metaObj };
  }

  resolveSyncThread({ channel = 'feishu', targetId = null, conversationId = null } = {}) {
    if (conversationId && !conversationId.startsWith('pending:')) {
      const s = this.store.sessionByThread(conversationId);
      return { threadId: conversationId, title: s?.title || null };
    }
    const cfg = this.getConfig()?.[channel];
    const appId = channel === 'feishu' ? cfg?.appId : cfg?.accountId;
    if (appId && targetId) {
      const exactKey = `${channel}:${appId}:${targetId}`;
      const bound = this.store.binding(exactKey);
      if (bound?.thread_id && !bound.thread_id.startsWith('pending:')) {
        const s = this.store.sessionByThread(bound.thread_id);
        return { threadId: bound.thread_id, title: s?.title || null };
      }
    }
    if (targetId) {
      const row = this.store.db.prepare(`SELECT chat_key FROM inbox WHERE channel = ? AND chat_id = ? ORDER BY id DESC LIMIT 1`).get(channel, targetId);
      if (row?.chat_key) {
        const bound = this.store.binding(row.chat_key);
        if (bound?.thread_id && !bound.thread_id.startsWith('pending:')) {
          const s = this.store.sessionByThread(bound.thread_id);
          return { threadId: bound.thread_id, title: s?.title || null };
        }
      }
    }
    const fallback = this.store.db.prepare(`
      SELECT b.thread_id, s.title
      FROM bindings b
      JOIN sessions s ON s.thread_id = b.thread_id
      WHERE s.channel = ? AND b.thread_id NOT LIKE 'pending:%'
      ORDER BY b.updated_at DESC
      LIMIT 1
    `).get(channel);
    if (fallback?.thread_id) return { threadId: fallback.thread_id, title: fallback.title || null };
    return null;
  }

  // 执行来自沙箱内 CLI 或外部脚本的委托操作（新建项目注册 + 建任务、跨会话 --as-user 派活、自动推送同步等）
  async processPendingOps() {
    const ops = this.store.pendingOps();
    for (const op of ops) {
      try {
        const payload = JSON.parse(op.payload);
        if (op.op_type === 'start_task') {
          const origin = this.store.getInbox(payload.originId);
          if (!origin) throw new Error('找不到原始手机消息');
          let projectId = payload.projectId || null;
          if (!projectId && payload.projectQuery) {
            const found = this.gateway.findProject(payload.projectQuery);
            if (!found) throw new Error(`找不到名为「${payload.projectQuery}」的项目，请先运行 agy-im projects list 查看。`);
            projectId = found.id;
          }
          const result = await this.startTask({
            origin,
            text: payload.text,
            title: payload.title || null,
            threadId: payload.threadId || null,
            projectId,
            newProject: payload.newProject || null,
            model: payload.model || null,
          });
          this.store.completeOp(op.id, {
            status: 'done',
            result: { threadId: result.threadId, title: result.title, meta: result.meta },
          });
        } else if (op.op_type === 'create_session') {
          const created = await this.createSession(payload.chatKey, payload.title || '新会话');
          this.store.completeOp(op.id, { status: 'done', result: created });
        } else if (op.op_type === 'sync_push') {
          const target = this.resolveSyncThread({
            channel: payload.channel || 'feishu',
            targetId: payload.targetId || null,
            conversationId: payload.conversationId || null,
          });
          if (!target) {
            this.store.completeOp(op.id, { status: 'done', result: { synced: false, reason: 'no_entrance_session' } });
            continue;
          }
          // 若入口会话正在处理主人的实时手机提问，暂缓同步直到本轮空闲（最多等待 15 分钟），避免干扰当前对话。
          if (this.store.runningInThread(target.threadId).length > 0 && this.now() - op.created_at < 15 * MINUTE) {
            continue;
          }
          const chLabel = CHANNEL_NAMES[payload.channel] ?? payload.channel ?? 'IM';
          const noticeTitle = payload.title ? `${chLabel}自动推送：${payload.title}` : `${chLabel}自动推送同步`;
          const text = formatOutboundSyncMessage({
            channel: payload.channel || 'feishu',
            title: payload.title || null,
            body: payload.body || '',
            sourceFile: payload.sourceFile || null,
            archiveFile: payload.archiveFile || null,
            sentAt: payload.sentAt || op.created_at,
          });
          await this.gateway.sendSystemNotice({ threadId: target.threadId, title: noticeTitle, text });
          this.log?.info('已将自动推送同步到入口会话', { channel: payload.channel, thread: target.threadId, title: noticeTitle });
          this.store.completeOp(op.id, {
            status: 'done',
            result: { synced: true, threadId: target.threadId, title: target.title, archiveFile: payload.archiveFile || null },
          });
        } else {
          throw new Error(`未知操作类型：${op.op_type}`);
        }
      } catch (error) {
        this.log?.warn('执行委托操作失败', { id: op.id, type: op.op_type, error: error.message });
        this.store.completeOp(op.id, { status: 'failed', error: error.message });
      }
    }
  }

  async #command(row, command) {
    const chatKey = row.chat_key;
    switch (command.name) {
      case 'help':
        return helpText(row.channel);
      case 'weixin-login':
        return this.actions.weixinLogin ? this.actions.weixinLogin(row, (text, suffix) => this.#say(row, text, suffix)) : '当前桥接服务不支持在手机上登录微信。';
      case 'new': {
        const title = command.arg.replace(/\s+/g, ' ').slice(0, 40) || `会话 ${this.store.sessions(chatKey).length + 1}`;
        const session = await this.createSession(chatKey, title);
        return `已在本项目新开会话「${session.title}」（默认模型 ${session.model}），后面的消息会发到这里。`;
      }
      case 'list':
        return `${this.listText(chatKey)}\n\n发 /切换 序号 换会话。`;
      case 'use': {
        const index = Number.parseInt(command.arg, 10);
        const target = Number.isFinite(index) ? this.switchTo(chatKey, index) : null;
        return target ? `已切换到「${target.title}」。` : `没有这个序号。\n\n${this.listText(chatKey)}`;
      }
      case 'back': {
        const previous = this.store.binding(chatKey)?.previous_thread_id;
        const session = previous ? this.store.sessionByThread(previous) : null;
        if (!session) return '没有上一个会话。';
        this.store.bind(chatKey, session.thread_id);
        return `已回到「${session.title}」。`;
      }
      case 'status': {
        const current = this.store.binding(chatKey)?.thread_id;
        const session = current ? this.store.sessionByThread(current) : null;
        const running = this.store.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status = 'running' AND task_title IS NULL ORDER BY id`).all(chatKey);
        const waiting = Math.max(0, this.store.pendingCount(chatKey) - running.length);
        const lines = [
          `当前会话：${session?.title ?? '尚未建立'}`,
          `默认模型：日常 ${this.chatModel()} ｜ 大任务 ${this.taskModel()}`,
          running.length
            ? `正在处理：${running.length} 条，已经 ${minutesSince(running[0].queued_at ?? running[0].created_at, this.now())}`
            : '正在处理：没有',
          `等着处理：${waiting} 条`,
        ];
        if (current && stopTarget(this.steerDir, current)) lines.push('已经要求停止，正在拦截后续工具调用并收尾。');
        const tasks = this.store.tasks(chatKey, { active: true });
        if (tasks.length) lines.push(`后台任务：${tasks.map((t) => `「${t.task_title}」`).join('、')} 还在进行中`);
        return lines.join('\n');
      }
      case 'stop':
        return this.#stop(row);
      default:
        return `不认识的命令 /${command.arg}。\n\n${helpText(row.channel)}`;
    }
  }

  async #cancel(row) {
    this.store.updateInbox(row.id, { status: 'cancelled' });
    await this.channels[row.channel]?.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
  }

  async #stop(row) {
    const chatKey = row.chat_key;
    let cancelled = 0;
    for (const held of this.store.heldRows(chatKey)) {
      await this.#cancel(held);
      cancelled += 1;
    }
    const threadId = this.store.binding(chatKey)?.thread_id;
    const waiting = this.store.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status IN ('delivering', 'steer') AND task_title IS NULL AND id != ? ORDER BY id`)
      .all(chatKey, row.id);
    for (const r of waiting) {
      await this.#cancel(r);
      cancelled += 1;
    }
    for (const thread of new Set(waiting.filter((r) => r.status === 'steer').map((r) => r.thread_id))) {
      if (!this.store.steerRows(thread).length) clearSteer(this.steerDir, thread);
    }
    const running = threadId ? this.store.runningInThread(threadId) : [];
    const activeQueued = threadId
      ? this.store.db.prepare(`SELECT * FROM inbox WHERE thread_id = ? AND status = 'queued' AND task_title IS NULL ORDER BY id`).all(threadId)
      : [];
    const targetRow = running.at(-1) || activeQueued.at(-1) || null;
    const extra = cancelled ? `另外取消了 ${cancelled} 条还没开始处理的消息。` : '';
    if (targetRow && this.steerDir) {
      markStop(this.steerDir, threadId, targetRow.turn_id || `row:${targetRow.id}`);
      this.log?.info('用户要求停止', { thread: threadId, turn: targetRow.turn_id || targetRow.id, cancelled });
      return ['好的，已通知管家立刻停止后续步骤并收尾。结果会照常发回来。', extra].filter(Boolean).join('\n');
    }
    if (cancelled) return `已取消 ${cancelled} 条还没开始处理的消息。`;
    return '现在没有正在处理或排队的消息。';
  }

  async #prepareParts(row) {
    const channel = this.channels[row.channel];
    const meta = parseMeta(row);
    if (channel.prepare && (meta.resources?.length || meta.merged || meta.parentId || meta.quote)) return channel.prepare(row, meta);
    return { text: row.text, quote: null, attachments: [] };
  }

  async #prepare(row) {
    if (row.body != null) return { body: row.body, images: JSON.parse(row.images || '[]') };
    const prepared = await this.#prepareParts(row);
    const body = composeBody(prepared);
    const images = prepared.attachments.filter((item) => item.kind === 'image' && item.path).map((item) => item.path);
    this.store.updateInbox(row.id, { body, images: JSON.stringify(images) });
    return { body, images };
  }

  async #deliver(row) {
    let threadId = await this.ensureThread(row.chat_key);
    const label = row.label || this.store.nextLabel(LABEL_PREFIX[row.channel] ?? 'M');
    const clientId = row.client_id || randomUUID();
    const reactionId = row.reaction_id || await this.channels[row.channel].addTyping?.(row.message_id, { chatId: row.chat_id });
    const { body } = await this.#prepare(row);

    // 首次投递到占位会话：通过 CreateConversation 带 prompt 原子建会话并立即启动首轮
    if (threadId.startsWith('pending:')) {
      const placeholderId = threadId;
      const session = this.store.sessionByThread(placeholderId);
      const channel = session?.channel || row.channel;
      const fullTitle = session?.title || this.titleFor(channel, '入口');
      const model = session?.model || this.chatModel();
      this.store.updateInbox(row.id, {
        status: 'delivering',
        client_id: clientId,
        label,
        reaction_id: reactionId ?? null,
      });
      const created = await this.gateway.createThread({
        projectId: this.projectId,
        title: fullTitle,
        model,
        tags: ['im-bridge', channel],
        prompt: body,
      });
      threadId = created.id;
      this.store.replaceSessionThread(placeholderId, threadId);
      const time = this.now();
      this.store.updateInbox(row.id, {
        status: 'queued',
        thread_id: threadId,
        base_step: -1,
        queued_at: time,
        last_wake_at: time,
        wake_count: 1,
      });
      this.store.touchSession(threadId);
      this.log?.info('已创建并启动手机入口会话', { id: row.id, label, thread: threadId, title: fullTitle, model });
      return;
    }

    const steerTurn = this.#steerTarget(threadId, row.id);
    if (steerTurn) {
      this.store.updateInbox(row.id, {
        status: 'steer',
        thread_id: threadId,
        client_id: clientId,
        label,
        reaction_id: reactionId ?? null,
        turn_id: steerTurn,
        queued_at: this.now(),
      });
      markSteer(this.steerDir, threadId);
      this.log?.info('会话正在处理，消息等待钩子插进当前这一轮', { id: row.id, label, thread: threadId, turn: steerTurn });
      return;
    }

    this.store.updateInbox(row.id, {
      status: 'delivering',
      thread_id: threadId,
      client_id: clientId,
      label,
      reaction_id: reactionId ?? null,
    });

    // 清掉旧的 stop 缓存，避免误判新轮次
    this.store.deleteKv(`stop:${threadId}`);
    const sent = await this.gateway.sendMessage({ threadId, text: body, model: this.chatModel() });
    const time = this.now();
    this.store.updateInbox(row.id, {
      status: 'queued',
      base_step: sent.baseStep,
      queued_at: time,
      last_wake_at: time,
      wake_count: 1,
    });
    this.store.touchSession(threadId);
    this.log?.info('已投递给 Antigravity', { id: row.id, label, thread: threadId, baseStep: sent.baseStep, asUser: sent.usedAsUser });
  }

  #steerTarget(threadId, rowId) {
    if (!this.steerDir) return null;
    const running = this.store.runningInThread(threadId);
    if (!running.length) return null;
    const currentTurn = running.at(-1).turn_id;
    if (stopTarget(this.steerDir, threadId)) return null;
    const waiting = this.store.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE thread_id = ? AND id != ? AND status IN ('delivering', 'queued')`)
      .get(threadId, rowId).n;
    if (waiting) return null;
    return currentTurn;
  }

  #settleSteered() {
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status = 'running' AND steer_via = 'stop' AND steer_prior IS NOT NULL ORDER BY id`).all()
      .filter((row) => this.channels[row.channel]);
    for (const row of rows) {
      const earlier = this.store.runningInThread(row.thread_id).filter((r) => r.turn_id === row.turn_id && r.id < row.id);
      if (row.steer_prior.trim()) {
        earlier.forEach((r, index) => this.#finish(r, index === earlier.length - 1 ? row.steer_prior : null));
      }
      this.store.updateInbox(row.id, { steer_prior: null });
    }
  }

  async #releaseSteer() {
    for (const row of this.store.steerRows().filter((r) => this.channels[r.channel])) {
      const stillRunning = this.store.runningInThread(row.thread_id).some((r) => r.turn_id === row.turn_id);
      if (stillRunning) continue;
      if (!this.store.releaseSteer(row.id)) continue;
      if (!this.store.steerRows(row.thread_id).length) clearSteer(this.steerDir, row.thread_id);
      this.log?.info('上一轮结束前没插进去，改为新开一轮投递', { id: row.id, label: row.label });
      await this.#serial(row.chat_key, () => this.#tryDeliver(this.store.getInbox(row.id)));
    }
  }

  async recover() {
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status IN ('received', 'delivering') ORDER BY id`).all()
      .filter((row) => this.channels[row.channel]);
    for (const row of rows) {
      await this.#serial(row.chat_key, () => this.#resume(this.store.getInbox(row.id)));
    }
  }

  async #resume(row) {
    if (row.status === 'received') return this.#process(row);
    if (row.status !== 'delivering') return undefined;
    if (row.thread_id && row.body) {
      const inspection = await this.gateway.inspectTurn({
        threadId: row.thread_id,
        baseStep: row.base_step ?? -1,
        body: row.body,
      });
      if (inspection.started) {
        this.store.updateInbox(row.id, { status: 'running', turn_id: inspection.turnId, queued_at: row.queued_at || this.now() });
        return undefined;
      }
    }
    return this.#tryDeliver(row);
  }

  async #retryStuck() {
    const time = this.now();
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status = 'delivering' AND deliver_attempts > 0 ORDER BY id`).all()
      .filter((row) => this.channels[row.channel] && (row.next_attempt_at ?? 0) <= time && !this.chains.has(row.chat_key));
    for (const row of rows) {
      await this.#serial(row.chat_key, () => this.#resume(this.store.getInbox(row.id)));
    }
  }

  async #flushDue() {
    const time = this.now();
    for (const chatKey of this.store.heldChats()) {
      const rows = this.store.heldRows(chatKey);
      if (!rows.length || !this.channels[rows[0].channel] || this.chains.has(chatKey) || !this.#heldDue(rows, time)) continue;
      await this.#serial(chatKey, () => this.#flushHeld(chatKey));
    }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.processPendingOps();
      await this.#retryStuck();
      await this.#flushDue();
      this.#settleSteered();
      await this.#progressNotices();

      const rows = this.store.activeInbox().filter((row) => this.channels[row.channel]);
      const byThread = new Map();
      for (const row of rows) {
        if (row.status === 'replying') continue;
        if (!byThread.has(row.thread_id)) byThread.set(row.thread_id, []);
        byThread.get(row.thread_id).push(row);
      }
      for (const [threadId, threadRows] of byThread) {
        try {
          await this.#trackThread(threadId, threadRows);
        } catch (error) {
          this.log?.warn('检查会话进度失败', { thread: threadId, error: error.message });
        }
      }
      await this.#releaseSteer();
      for (const row of this.store.activeInbox().filter((r) => r.status === 'replying' && this.channels[r.channel])) {
        await this.#sendAnswer(row);
      }
    } finally {
      this.ticking = false;
    }
  }

  #readStopInfo(threadId, sinceMs) {
    try {
      const info = JSON.parse(this.store.getKv(`stop:${threadId}`) || 'null');
      if (!info) return null;
      if (sinceMs && info.at && info.at < sinceMs - 1000) return null;
      return info;
    } catch {
      return null;
    }
  }

  async #trackThread(threadId, rows) {
    const time = this.now();

    // 1. 匹配还未绑定 turn_id 的 queued 消息
    const unmatched = rows.filter((row) => row.status === 'queued' && !row.turn_id);
    for (const row of unmatched) {
      const stopInfo = this.#readStopInfo(threadId, row.queued_at);
      const inspection = await this.gateway.inspectTurn({
        threadId,
        baseStep: row.base_step ?? -1,
        body: row.body || row.text || '',
        stopInfo,
      });
      if (inspection.started) {
        row.turn_id = inspection.turnId;
        row.status = 'running';
        this.store.updateInbox(row.id, { status: 'running', turn_id: inspection.turnId });
      } else if (!row.notice_sent && time - (row.queued_at || row.created_at) >= this.timing.noticeAfter) {
        this.store.updateInbox(row.id, { notice_sent: 1 });
        await this.#say(
          row,
          row.task_title
            ? `「${row.task_title}」还在排队启动，开始后会照常把结果发回这里。`
            : '已收到，消息正在排队等待本机 Antigravity 开始处理，完成后会照常回复。',
          'n',
        );
      } else if (time - (row.queued_at || row.created_at) >= this.timing.lostAfter) {
        this.#finish(row, '这条消息已发出但长时间未在会话记录中出现。为免重复执行，没有自动重发，请到桌面查看。', true);
      }
    }

    // 2. 跟踪 running 轮次
    const running = rows.filter((row) => row.turn_id && row.status === 'running');
    if (!running.length) return;
    const turnIds = [...new Set(running.map((row) => row.turn_id))];

    for (const turnId of turnIds) {
      const group = running.filter((r) => r.turn_id === turnId).sort((a, b) => a.id - b.id);
      const latest = group.at(-1);
      const earliest = group[0];
      const stopInfo = this.#readStopInfo(threadId, earliest.queued_at || earliest.created_at);
      const inspection = await this.gateway.inspectTurn({
        threadId,
        baseStep: earliest.base_step ?? -1,
        turnId,
        body: earliest.body || earliest.text || '',
        stopInfo,
      });
      const feishu = latest.channel === 'feishu';

      if (!inspection.ended) {
        if (feishu && !latest.task_title && this.channels.feishu?.startPreview
          && time - (latest.queued_at || latest.created_at) < this.timing.staleAfter
          && !stopTarget(this.steerDir, threadId)) {
          await this.stream.preview(latest, this.channels.feishu, inspection.partialAnswer)
            .catch(() => this.log?.warn('更新飞书预览失败', { id: latest.id }));
        }
        for (const row of group) {
          if (time - (row.queued_at || row.created_at) >= this.timing.staleAfter) {
            this.#finish(row, '这一轮运行了很久仍没有结束记录，桥接服务不再等待。请到桌面查看结果。', true);
          }
        }
        continue;
      }

      const stopMark = this.steerDir ? stopTarget(this.steerDir, threadId) : null;
      const stopped = Boolean(stopMark && (stopMark === turnId || group.some((r) => stopMark === `row:${r.id}`)));
      let answer = pickAnswer(inspection);
      let failed = answerFailed(inspection);
      if (stopped) {
        const key = `stopped:${threadId}:${turnId}`;
        const keyAlt = `stopped:${threadId}`;
        const fired = Boolean(this.store.getKv(key) || this.store.getKv(keyAlt));
        answer = stoppedAnswer(inspection, fired);
        failed = false;
        this.store.deleteKv(key);
        this.store.deleteKv(keyAlt);
        clearStop(this.steerDir, threadId);
      }

      const steered = group.some((row) => row.steer_via);
      group.forEach((row, index) => {
        const last = index === group.length - 1;
        if (last) {
          const text = row.task_title ? taskAnswer(row.task_title, answer, failed) : answer;
          this.#finish(row, text, failed);
        } else if (steered) {
          this.#finish(row, null, false);
        } else {
          this.#finish(row, `已和后面那条消息一起处理，答复发在后面那条下面。`, false);
        }
      });
    }
  }

  // 微信进度提醒：每 3 分钟发一次，单轮最多 5 次（第 5 次为封顶提示，之后静默等结果），任一次发送失败即停止本轮后续提醒。
  async #progressNotices() {
    const time = this.now();
    const active = this.store.activeInbox().filter((row) => (
      !row.task_title
      && (row.status === 'queued' || row.status === 'running')
      && this.channels[row.channel]?.progressEvery
      && !row.progress_stopped
    ));
    const byChat = new Map();
    for (const row of active) {
      if (!byChat.has(row.chat_key)) byChat.set(row.chat_key, []);
      byChat.get(row.chat_key).push(row);
    }
    for (const [chatKey, rows] of byChat) {
      const oldest = rows[0];
      const channel = this.channels[oldest.channel];
      const every = channel.progressEvery;
      const maxNotices = channel.progressMaxNotices ?? 5;
      const last = Math.max(this.store.lastSaidAt(chatKey), oldest.queued_at ?? oldest.created_at);
      if (time - last < every) continue;

      const nextCount = (oldest.progress_count ?? 0) + 1;
      const elapsed = minutesSince(oldest.queued_at ?? oldest.created_at, time);
      const verb = oldest.status === 'queued' ? '还在排队' : '还在处理';
      const isFinalNotice = nextCount >= maxNotices;
      const notice = isFinalNotice
        ? `${verb}，已经 ${elapsed}。为避免触发微信限流，后续不再发送进度提醒，完成后直接发送完整结果。`
        : `${verb}，已经 ${elapsed}。`;

      const ok = await this.#say(oldest, notice, `p${nextCount}`);
      const stopped = !ok || isFinalNotice ? 1 : 0;
      for (const r of rows) {
        this.store.updateInbox(r.id, { progress_count: nextCount, progress_stopped: stopped });
      }
      if (!ok) {
        this.log?.warn('微信进度提醒发送失败，停止本轮后续提醒以保护限流配额', { chatKey, nextCount });
      }
    }
  }

  #finish(row, answer, failed = false) {
    this.store.updateInbox(row.id, {
      status: 'replying',
      answer: answer ?? '',
      outcome: failed ? 'failed' : 'ok',
      next_attempt_at: 0,
    });
  }

  async #sendAnswer(row) {
    const time = this.now();
    if ((row.next_attempt_at ?? 0) > time) return;
    const channel = this.channels[row.channel];
    const failed = row.outcome === 'failed';
    const text = row.answer ?? '';
    try {
      if (text) {
        const edited = row.channel === 'feishu' && !row.task_title && await this.stream.finish(row, channel, text);
        if (!edited) {
          await channel.reply(replyTarget(row), text, `agyim-${row.id}`, { chatId: row.chat_id });
        }
        this.store.markSaid(row.chat_key);
      }
      this.stream.clear(row);
      this.store.updateInbox(row.id, { status: 'done', error: null });
      const cleared = await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
      if (failed && cleared !== false) await channel.markFailed?.(row.message_id, { chatId: row.chat_id });
      this.log?.info('答复已发回手机', { id: row.id, channel: row.channel, task: Boolean(row.task_title) });
    } catch (error) {
      const attempts = (row.reply_attempts ?? 0) + 1;
      this.log?.warn('发回答复失败', { id: row.id, attempts, error: error.message });
      if (attempts >= this.timing.replyRetries) {
        this.stream.clear(row);
        this.store.updateInbox(row.id, { status: 'failed', reply_attempts: attempts, error: error.message });
        return;
      }
      const delay = Math.min(30 * MINUTE, 10 * SECOND * (2 ** (attempts - 1)));
      this.store.updateInbox(row.id, { reply_attempts: attempts, error: error.message, next_attempt_at: time + delay });
    }
  }
}
