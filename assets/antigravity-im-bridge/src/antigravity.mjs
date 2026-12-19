import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  AGY_APP_DATA_DIR,
  AGY_PROJECTS_DIR,
  DEFAULT_CHAT_MODEL,
  PROJECT_ID,
  PROJECTS_CACHE_PATH,
  PROJECTS_ROOT,
} from './paths.mjs';

const execFileAsync = promisify(execFile);

// ---- 纯函数：Transcript 解析与轮次匹配（便于离线单测）----

export function extractUserRequestText(raw) {
  const text = String(raw ?? '');
  const match = /<USER_REQUEST>\s*\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(text);
  return (match ? match[1] : text).trim();
}

export function normalizeForMatch(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export function transcriptPaths(conversationId, appDataDir = AGY_APP_DATA_DIR) {
  const logsDir = path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  return {
    full: path.join(logsDir, 'transcript_full.jsonl'),
    compact: path.join(logsDir, 'transcript.jsonl'),
  };
}

export function parseTranscriptJsonl(raw) {
  const steps = [];
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      steps.push(obj);
    } catch {
      // 正在追加写入的末尾半行忽略
    }
  }
  return steps;
}

export function readTranscript(conversationId, appDataDir = AGY_APP_DATA_DIR) {
  const paths = transcriptPaths(conversationId, appDataDir);
  for (const file of [paths.full, paths.compact]) {
    try {
      if (fs.existsSync(file)) return parseTranscriptJsonl(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  return [];
}

export function stepNumber(step) {
  const n = Number.parseInt(step?.step_index, 10);
  return Number.isFinite(n) ? n : -1;
}

export function maxStepIndex(steps) {
  let max = -1;
  for (const step of steps) {
    const n = stepNumber(step);
    if (n > max) max = n;
  }
  return max;
}

function isTurnTriggerStep(step, allowSystemMessage = false) {
  if (step?.type === 'USER_INPUT') return true;
  if (allowSystemMessage && step?.type === 'SYSTEM_MESSAGE' && step?.source === 'SYSTEM') return true;
  return false;
}

// 查找从 baseStep 之后匹配本条用户消息的起始 step_index。
export function findTurnStartStep(steps, { baseStep = -1, body = '', allowSystemMessage = false } = {}) {
  const target = normalizeForMatch(body);
  const candidates = steps.filter((step) => stepNumber(step) > baseStep && isTurnTriggerStep(step, allowSystemMessage));
  if (!candidates.length) return null;
  if (target) {
    for (const step of candidates) {
      const content = step.type === 'USER_INPUT' ? extractUserRequestText(step.content) : String(step.content || '');
      const norm = normalizeForMatch(content);
      if (norm === target || (allowSystemMessage && norm.includes(target))) {
        return stepNumber(step);
      }
    }
  }
  // 如果仅有一条新的 USER_INPUT 且发生在 baseStep 之后，直接认领（兼容 Antigravity 注入包装头的情况）
  const userInputs = candidates.filter((s) => s.type === 'USER_INPUT');
  if (userInputs.length === 1) return stepNumber(userInputs[0]);
  return stepNumber(candidates[0]);
}

function hasToolCalls(step) {
  const tc = step?.tool_calls;
  if (!tc) return false;
  if (Array.isArray(tc)) return tc.length > 0;
  const s = String(tc).trim();
  return Boolean(s && s !== '[]');
}

// 提取指定轮次的最终答复与结束状态。
// turnStartStep 为该轮 USER_INPUT（或模拟 SYSTEM_MESSAGE）的 step_index。
export function extractTurnOutcome(steps, { turnStartStep, runState = null, stopInfo = null, allowSystemMessage = false } = {}) {
  const ordered = [...steps].sort((a, b) => stepNumber(a) - stepNumber(b));
  const startIdx = ordered.findIndex((s) => stepNumber(s) === turnStartStep);
  if (startIdx < 0) return { found: false, ended: false, status: 'pending', answer: null, partialAnswer: null, error: null };

  // 找到下一轮起始步（exclusive）
  let endIdx = ordered.length;
  let hasNewerTurn = false;
  for (let i = startIdx + 1; i < ordered.length; i += 1) {
    if (isTurnTriggerStep(ordered[i], allowSystemMessage)) {
      endIdx = i;
      hasNewerTurn = true;
      break;
    }
  }

  const slice = ordered.slice(startIdx + 1, endIdx);
  const plannerSteps = slice.filter((s) => s?.type === 'PLANNER_RESPONSE' && typeof s?.content === 'string' && s.content.trim().length > 0);
  const finalCandidates = plannerSteps.filter((s) => !hasToolCalls(s) && s?.status === 'DONE');
  const latestFinal = finalCandidates.at(-1)?.content?.trim() ?? null;
  const latestAny = plannerSteps.at(-1)?.content?.trim() ?? null;
  const maxTurnStep = slice.length ? stepNumber(slice.at(-1)) : turnStartStep;

  const stopMatchesTurn = Boolean(
    stopInfo
    && stopInfo.fullyIdle !== false
    && (stopInfo.lastStepIndex == null || stopInfo.lastStepIndex >= turnStartStep),
  );

  // 结束判定：
  // 1) 后面已经开始了新一轮
  // 2) ConversationService 明确返回 RUN_STATE_IDLE 且已有回复或 Stop 钩子确认结束
  // 3) Stop 钩子明确报告本轮结束（NO_TOOL_CALL / ERROR / USER_CANCELED / TERMINAL_CUSTOM_HOOK / MAX_*）
  let ended = false;
  if (hasNewerTurn) {
    ended = true;
  } else if (runState === 'RUN_STATE_IDLE') {
    ended = Boolean(latestAny || stopMatchesTurn || slice.length > 0);
  } else if (!runState && stopMatchesTurn) {
    ended = true;
  }

  if (!ended) {
    return {
      found: true,
      ended: false,
      status: 'running',
      answer: null,
      partialAnswer: latestFinal,
      error: null,
      maxStep: maxTurnStep,
    };
  }

  const reason = stopInfo?.terminationReason || '';
  if (reason === 'ERROR') {
    return {
      found: true,
      ended: true,
      status: 'failed',
      answer: latestFinal || latestAny,
      partialAnswer: latestFinal,
      error: { message: stopInfo?.error || '模型执行出错' },
      maxStep: maxTurnStep,
    };
  }
  if (reason === 'USER_CANCELED' || reason === 'TERMINAL_CUSTOM_HOOK') {
    return {
      found: true,
      ended: true,
      status: 'interrupted',
      answer: latestFinal || latestAny,
      partialAnswer: latestFinal,
      error: null,
      maxStep: maxTurnStep,
    };
  }
  return {
    found: true,
    ended: true,
    status: 'completed',
    answer: latestFinal || latestAny,
    partialAnswer: latestFinal,
    error: null,
    maxStep: maxTurnStep,
  };
}

// ---- 项目发现与动态注册 ----

export function listWorkspaceProjects(projectsDir = AGY_PROJECTS_DIR, cachePath = PROJECTS_CACHE_PATH) {
  const out = [];
  let files = [];
  let readOk = false;
  try {
    files = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
    readOk = true;
  } catch {
    // 沙箱内可能无法直接访问 ~/.gemini/config/projects，回退到 Sidecar 同步的工作区内缓存
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(cached)) return cached;
    } catch {}
    return out;
  }
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(projectsDir, file), 'utf8'));
      if (data.sidecar) continue;
      const uri = data.projectResources?.resources?.[0]?.folderUri || null;
      let folderPath = null;
      if (uri && uri.startsWith('file://')) {
        try { folderPath = fileURLToPath(uri); } catch { folderPath = decodeURIComponent(uri.slice(7)); }
      }
      out.push({
        id: data.id || path.basename(file, '.json'),
        name: data.name || path.basename(folderPath || file),
        folderUri: uri,
        folderPath,
      });
    } catch {}
  }
  const sorted = out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  if (readOk && !sorted.length) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(cached) && cached.length) return cached;
    } catch {}
  }
  return sorted;
}

export function syncProjectsCache(projectsDir = AGY_PROJECTS_DIR, cachePath = PROJECTS_CACHE_PATH) {
  try {
    const list = listWorkspaceProjects(projectsDir, cachePath);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cachePath, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
    return list;
  } catch {
    return [];
  }
}

export function findProject(query, projectsDir = AGY_PROJECTS_DIR) {
  const projects = listWorkspaceProjects(projectsDir);
  const q = String(query || '').trim();
  if (!q) return null;
  const lower = q.toLowerCase();
  return projects.find((p) => p.id === q)
    || projects.find((p) => p.name.toLowerCase() === lower)
    || projects.find((p) => p.folderPath && path.resolve(p.folderPath) === path.resolve(q))
    || projects.find((p) => p.folderPath && path.basename(p.folderPath).toLowerCase() === lower)
    || projects.find((p) => p.name.toLowerCase().includes(lower))
    || null;
}

export function createProject({ name, slug, projectsRoot = PROJECTS_ROOT, projectsDir = AGY_PROJECTS_DIR, readme = null }) {
  const cleanSlug = String(slug || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(cleanSlug)) {
    throw new Error('项目英文短名（--slug）只能包含字母、数字、点、下划线和横线');
  }
  const displayName = String(name || cleanSlug).trim().slice(0, 60);
  let folderPath = path.join(projectsRoot, cleanSlug);
  for (let n = 2; fs.existsSync(folderPath); n += 1) {
    folderPath = path.join(projectsRoot, `${cleanSlug}-${n}`);
  }
  fs.mkdirSync(folderPath, { recursive: true });
  const readmePath = path.join(folderPath, 'README.md');
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, readme || `# ${displayName}\n\n由 Antigravity IM Bridge 创建于 ${new Date().toISOString()}。\n`);
  }
  const id = randomUUID();
  const folderUri = pathToFileURL(folderPath).toString();
  fs.mkdirSync(projectsDir, { recursive: true });
  const jsonPath = path.join(projectsDir, `${id}.json`);
  fs.writeFileSync(jsonPath, `${JSON.stringify({
    id,
    name: displayName,
    projectResources: { resources: [{ folderUri }] },
    permissionGrants: { v2Migrated: true },
    settings: {},
    isWorkspaceOnly: false,
  }, null, 2)}\n`);
  return { id, name: displayName, folderPath, folderUri, configPath: jsonPath };
}

// ---- Loopback HTTP 客户端（直连本机回环地址，绕过系统 HTTP_PROXY 等本地代理）----

export function connectHttpPost(lsAddress, csrfToken, method, body, timeoutMs = 20_000) {
  if (!lsAddress || !csrfToken) {
    return Promise.reject(new Error('未检测到 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN'));
  }
  const [host, portRaw] = lsAddress.split(':');
  const port = Number(portRaw);
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: host || '127.0.0.1',
      port,
      path: `/product.v1.ConversationService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : {}; } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed ?? {});
        } else {
          const msg = parsed?.message || text.slice(0, 200) || `HTTP ${res.statusCode}`;
          const err = new Error(`ConversationService/${method} 失败 (${res.statusCode}): ${msg}`);
          err.statusCode = res.statusCode;
          reject(err);
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`ConversationService/${method} 超时`)); });
    req.on('error', reject);
    req.end(payload);
  });
}

function resolveAgentApiInvocation(appDataDir = AGY_APP_DATA_DIR) {
  if (process.env.ANTIGRAVITY_AGENTAPI_EXE) {
    return { bin: process.env.ANTIGRAVITY_AGENTAPI_EXE, prefix: ['agentapi'] };
  }
  const wrapper = path.join(appDataDir, 'bin', 'agentapi');
  if (fs.existsSync(wrapper)) return { bin: wrapper, prefix: [] };
  return { bin: 'agentapi', prefix: [] };
}

export class AntigravityGateway {
  constructor({
    lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    projectId = PROJECT_ID,
    appDataDir = AGY_APP_DATA_DIR,
    projectsDir = AGY_PROJECTS_DIR,
    defaultChatModel = DEFAULT_CHAT_MODEL,
    preferAsUser = true,
    log = null,
  } = {}) {
    this.lsAddress = lsAddress;
    this.csrfToken = csrfToken;
    this.projectId = projectId;
    this.appDataDir = appDataDir;
    this.projectsDir = projectsDir;
    this.defaultChatModel = defaultChatModel;
    this.preferAsUser = preferAsUser;
    this.log = log;
    this.asUserSupported = preferAsUser;
  }

  hasConversationService() {
    return Boolean(this.lsAddress && this.csrfToken);
  }

  async rpc(method, body) {
    return connectHttpPost(this.lsAddress, this.csrfToken, method, body);
  }

  async runAgentApi(args, timeoutMs = 30_000) {
    const { bin, prefix } = resolveAgentApiInvocation(this.appDataDir);
    const { stdout, stderr } = await execFileAsync(bin, [...prefix, ...args], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NODE_USE_ENV_PROXY: '0' },
    });
    const text = stdout.trim();
    if (!text) return {};
    try { return JSON.parse(text); } catch {
      return { raw: text, stderr: stderr.trim() };
    }
  }

  // 创建会话。传入 prompt 时原子化启动首轮；省略时创建空闲会话。
  async createThread({ projectId = this.projectId, title, model = this.defaultChatModel, tags = ['im-bridge'], prompt = null } = {}) {
    if (this.hasConversationService()) {
      const req = { projectId, title, model, tags };
      if (prompt) req.prompt = [{ text: prompt }];
      const res = await this.rpc('CreateConversation', req);
      const conv = res.conversation || res;
      if (!conv?.id) throw new Error('CreateConversation 未返回会话 ID');
      return {
        id: conv.id,
        projectId: conv.metadata?.projectId || projectId,
        title: conv.annotations?.title || title,
        runState: conv.state?.runState || 'RUN_STATE_IDLE',
      };
    }
    if (!prompt) {
      throw new Error('缺少 ConversationService 连接信息且未提供初始提示词，无法建会话');
    }
    const args = ['new-conversation', `--model=${model}`];
    if (title) args.push(`--title=${title}`);
    args.push('--', prompt);
    const res = await this.runAgentApi(args);
    if (res.error) throw new Error(res.error);
    const id = res.response?.newConversation?.conversationId;
    if (!id) throw new Error('agentapi new-conversation 未返回会话 ID');
    return { id, projectId, title, runState: 'RUN_STATE_RUNNING' };
  }

  async readThread(threadId) {
    if (this.hasConversationService()) {
      const conv = await this.rpc('GetConversation', { conversationId: threadId });
      return {
        id: conv.id || threadId,
        projectId: conv.metadata?.projectId || null,
        title: conv.annotations?.title || conv.state?.summary || null,
        runState: conv.state?.runState || null,
        updateTime: conv.state?.updateTime || null,
        archived: Boolean(conv.annotations?.archived),
      };
    }
    const res = await this.runAgentApi(['get-conversation-metadata', threadId]);
    if (res.error) throw new Error(res.error);
    const md = res.response?.conversationMetadata?.metadata;
    if (!md) throw new Error('找不到会话元数据');
    return {
      id: threadId,
      projectId: md.projectId || null,
      title: null,
      runState: null,
      archived: false,
    };
  }

  async listConversations({ projectId = null, pageSize = 20, includeArchived = false } = {}) {
    const req = { pageSize, includeArchived };
    if (projectId) req.projectId = projectId;
    const res = await this.rpc('ListConversations', req);
    return res.conversations || [];
  }

  async updateTitle(threadId, title) {
    if (!this.hasConversationService()) return;
    await this.rpc('UpdateConversation', { conversationId: threadId, annotations: { title } });
  }

  currentStep(threadId) {
    return maxStepIndex(readTranscript(threadId, this.appDataDir));
  }

  // 向已有会话发送一条消息并立即触发运行。
  // Sidecar 内自动使用 --as-user（真实 USER_INPUT）；非 Sidecar 模拟环境下自动降级为普通 send-message。
  async sendMessage({ threadId, text, model = this.defaultChatModel } = {}) {
    const baseStep = this.currentStep(threadId);
    if (this.asUserSupported) {
      try {
        const res = await this.runAgentApi(['send-message', '--as-user', `--model=${model}`, threadId, text]);
        if (!res.error) return { baseStep, usedAsUser: true };
        if (/only be used by a sidecar/i.test(res.error)) {
          this.asUserSupported = false;
          this.log?.warn('当前进程非 Sidecar，send-message 自动降级为非 --as-user 模式');
        } else {
          throw new Error(res.error);
        }
      } catch (error) {
        const msg = `${error.message} ${error.stdout || ''} ${error.stderr || ''}`;
        if (/only be used by a sidecar/i.test(msg)) {
          this.asUserSupported = false;
          this.log?.warn('当前进程非 Sidecar，send-message 自动降级为非 --as-user 模式');
        } else {
          throw error;
        }
      }
    }
    const res = await this.runAgentApi(['send-message', threadId, text]);
    if (res.error) throw new Error(res.error);
    return { baseStep, usedAsUser: false };
  }

  // 以非 --as-user 系统消息形式将外部自动推送同步到入口会话时间线（不冒充用户提问、不入 inbox、不回发手机）。
  async sendSystemNotice({ threadId, title = null, text } = {}) {
    const args = ['send-message'];
    if (title) args.push(`--title=${title}`);
    args.push(threadId, text);
    const res = await this.runAgentApi(args);
    if (res.error) throw new Error(res.error);
    return { delivered: true };
  }

  // 检查一条已投递消息对应的轮次进度与最终答复。
  async inspectTurn({ threadId, baseStep = -1, turnId = null, body = '', stopInfo = null, allowSystemMessage = !this.asUserSupported } = {}) {
    const steps = readTranscript(threadId, this.appDataDir);
    let startStep = null;
    if (turnId && /^step:(\d+)$/.test(turnId)) {
      startStep = Number.parseInt(turnId.slice(5), 10);
    } else {
      startStep = findTurnStartStep(steps, { baseStep, body, allowSystemMessage });
    }
    if (startStep === null) {
      return { started: false, turnId: null, ended: false, status: 'queued', answer: null, partialAnswer: null, error: null };
    }
    let runState = null;
    if (this.hasConversationService()) {
      try {
        const conv = await this.readThread(threadId);
        runState = conv.runState;
      } catch (error) {
        this.log?.warn('读取会话 runState 失败，回退到 transcript + Stop 钩子判定', { thread: threadId, error: error.message });
      }
    }
    const outcome = extractTurnOutcome(steps, { turnStartStep: startStep, runState, stopInfo, allowSystemMessage });
    return {
      started: true,
      turnId: `step:${startStep}`,
      ...outcome,
    };
  }

  // 读取当前会话最新一轮中最后一条文本答复（用于飞书预览或 Stop 插话保存上段答复）。
  latestAssistantReply(threadId, turnId = null) {
    const steps = readTranscript(threadId, this.appDataDir);
    if (!steps.length) return null;
    let startStep = 0;
    if (turnId && /^step:(\d+)$/.test(turnId)) {
      startStep = Number.parseInt(turnId.slice(5), 10);
    }
    const outcome = extractTurnOutcome(steps, { turnStartStep: startStep, runState: 'RUN_STATE_IDLE', allowSystemMessage: true });
    return outcome.partialAnswer || outcome.answer || null;
  }

  listProjects() {
    return listWorkspaceProjects(this.projectsDir);
  }

  findProject(query) {
    return findProject(query, this.projectsDir);
  }

  createProject(opts) {
    return createProject({ ...opts, projectsDir: this.projectsDir });
  }

  close() {}
}
