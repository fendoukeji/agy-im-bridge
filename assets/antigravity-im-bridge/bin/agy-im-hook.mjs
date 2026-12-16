#!/usr/bin/env node
// Antigravity 生命周期钩子入口（由 .agents/hooks.json 调用）。
// 三层按需架构：
// - SessionStart：仅向桥接创建的手机入口会话注入 1 行轻量身份锚点（~30 tokens），绝不铺大段静态快照。
// - PreInvocation：处理 /停止、插话（steer），并在首轮兜底或长会话每 40 步 / 压缩后补发 1 行锚点，彻底防上下文压缩失忆。
// - PreToolUse：超快路径，仅 /停止 标记存在时拦截工具调用。
// - Stop：有待插话时续写，否则落盘轮次结束事件加速回信。
import fs from 'node:fs';
import path from 'node:path';
import { connectHttpPost, extractTurnOutcome, maxStepIndex, parseTranscriptJsonl } from '../src/antigravity.mjs';
import { DB_PATH, LOG_DIR, STEER_DIR } from '../src/paths.mjs';
import {
  clearSteer,
  hasSteer,
  preInvocationStopOutput,
  preToolUseStopOutput,
  sessionStartOutput,
  steerOutput,
  stopTarget,
} from '../src/steer.mjs';

const REANCHOR_STEP_INTERVAL = 40;

function note(message, fields = {}) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(LOG_DIR, 'hook.log'), `${new Date().toISOString()} ${message} ${JSON.stringify(fields)}\n`, { mode: 0o600 });
  } catch {}
}

export function buildEntranceAnchor(session, { reanchor = false } = {}) {
  const channelLabel = { feishu: '飞书私聊', weixin: '微信私聊', sim: '本机模拟' }[session.channel] || session.channel || '手机入口';
  if (reanchor) {
    return `[IM 入口会话] 渠道：${channelLabel}｜标题：${session.title}｜ID：${session.thread_id}（保持个人管家模式，背景与项目以工作区磁盘最新 md 为准）`;
  }
  return `[IM 入口会话] 渠道：${channelLabel}｜标题：${session.title}｜ID：${session.thread_id}（启用 GEMINI.md 个人管家模式；上下文压缩摘要请保留本标识）`;
}

function readTranscriptFile(transcriptPath) {
  if (!transcriptPath) return [];
  try {
    if (fs.existsSync(transcriptPath)) return parseTranscriptJsonl(fs.readFileSync(transcriptPath, 'utf8'));
  } catch {}
  return [];
}

function hasCompactionAfter(steps, afterStep) {
  return steps.some((s) => {
    const idx = Number.parseInt(s?.step_index, 10);
    if (!Number.isFinite(idx) || idx <= afterStep) return false;
    const type = String(s?.type || '').toUpperCase();
    return type.includes('COMPACT') || type.includes('CHECKPOINT') || type.includes('SUMMARY');
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj ?? {}));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function resolveEntranceSession(store, conversationId) {
  let fromDb = store.sessionByThread(conversationId);
  if (fromDb) return fromDb;
  // 若桥接进程刚调用 CreateConversation 且仍在回写 pending: -> 真实 ID（通常 <100ms），短暂等待重试一次，彻底消除竞态。
  const hasRecentPending = Boolean(
    store.db.prepare(`SELECT 1 FROM sessions WHERE thread_id LIKE 'pending:%' AND created_at >= ? LIMIT 1`).get(Date.now() - 15_000),
  );
  if (hasRecentPending) {
    for (let i = 0; i < 4; i += 1) {
      await sleep(120);
      fromDb = store.sessionByThread(conversationId);
      if (fromDb) return fromDb;
    }
  }
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return null;
  try {
    const conv = await connectHttpPost(lsAddr, csrf, 'GetConversation', { conversationId }, 3000);
    const tags = conv?.metadata?.tags || [];
    const title = conv?.annotations?.title || '';
    const isTagged = tags.includes('im-bridge');
    const titleChannel = title.startsWith('飞书 · ') ? 'feishu'
      : title.startsWith('微信 · ') ? 'weixin'
        : title.startsWith('本机模拟 · ') ? 'sim' : null;
    if (!isTagged && !titleChannel) return null;
    const channel = tags.find((t) => ['feishu', 'weixin', 'sim'].includes(t)) || titleChannel || 'feishu';
    return {
      thread_id: conversationId,
      title: title || '手机入口',
      channel,
    };
  } catch {
    return null;
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw || '{}');
  const event = input.hookEventName;
  const conversationId = input.conversationId;
  if (!event || !conversationId) {
    emit({});
    return;
  }

  // 1. PreToolUse 超快路径：仅当存在 /停止 标记时拦截，不碰 SQLite。
  if (event === 'PreToolUse') {
    if (stopTarget(STEER_DIR, conversationId)) {
      note('PreToolUse 拦截工具调用（/停止）', { conversationId, tool: input.toolCall?.name });
      emit(preToolUseStopOutput());
      return;
    }
    emit({});
    return;
  }

  if (!fs.existsSync(DB_PATH)) {
    emit({});
    return;
  }

  const { Store } = await import('../src/store.mjs');
  const store = new Store(DB_PATH);
  try {
    // 2. SessionStart：仅注入 1 行轻量入口锚点，正文规则与记忆走系统规则 + 按需读取。
    if (event === 'SessionStart') {
      const session = await resolveEntranceSession(store, conversationId);
      if (!session) {
        emit({});
        return;
      }
      store.setKv(`anchor:${conversationId}`, JSON.stringify({ step: 0, at: Date.now() }));
      note('SessionStart 注入轻量入口锚点', { conversationId, title: session.title, channel: session.channel });
      emit(sessionStartOutput(buildEntranceAnchor(session)));
      return;
    }

    // 3. PreInvocation：处理 /停止、插话（steer）、首轮兜底锚点与长会话抗压缩重锚。
    if (event === 'PreInvocation') {
      const stopMark = stopTarget(STEER_DIR, conversationId);
      if (stopMark) {
        const key = `stopped:${conversationId}:${stopMark}`;
        const already = Boolean(store.getKv(key) || store.getKv(`stopped:${conversationId}`));
        store.setKv(key, String(Date.now()));
        store.setKv(`stopped:${conversationId}`, String(Date.now()));
        note('PreInvocation 响应 /停止', { conversationId, stopMark, hardTerminate: already });
        emit(preInvocationStopOutput(already));
        return;
      }

      if (hasSteer(STEER_DIR, conversationId)) {
        const running = store.runningInThread(conversationId);
        const turnId = running.at(-1)?.turn_id || null;
        const rows = store.claimSteer({ threadId: conversationId, turnId, via: 'PreInvocation' });
        if (!store.steerRows(conversationId).length) clearSteer(STEER_DIR, conversationId);
        const output = steerOutput('PreInvocation', rows);
        if (output) {
          note('PreInvocation 注入手机插话', { conversationId, ids: rows.map((r) => r.id) });
          emit(output);
          return;
        }
      }

      if (Number(input.invocationNum) === 0) {
        const session = await resolveEntranceSession(store, conversationId);
        if (session) {
          const anchor = JSON.parse(store.getKv(`anchor:${conversationId}`) || 'null');
          const curStep = Number.isFinite(Number(input.initialNumSteps)) ? Number(input.initialNumSteps) : 0;
          const needInitial = !anchor;
          const needPeriodic = Boolean(anchor && curStep - (anchor.step ?? 0) >= REANCHOR_STEP_INTERVAL);
          const needCompaction = Boolean(anchor && !needPeriodic && curStep > (anchor.step ?? 0) + 4
            && hasCompactionAfter(readTranscriptFile(input.transcriptPath), anchor.step ?? 0));
          if (needInitial || needPeriodic || needCompaction) {
            store.setKv(`anchor:${conversationId}`, JSON.stringify({ step: curStep, at: Date.now() }));
            note(needInitial ? 'PreInvocation(0) 兜底注入入口锚点' : 'PreInvocation(0) 抗压缩重锚入口标识', {
              conversationId,
              curStep,
              reason: needInitial ? 'initial' : needCompaction ? 'compaction' : 'periodic',
            });
            emit(sessionStartOutput(buildEntranceAnchor(session, { reanchor: !needInitial })));
            return;
          }
        }
      }

      emit({});
      return;
    }

    // 4. Stop：有待插话且未要求停止时续写，否则落盘轮次结束信号。
    if (event === 'Stop') {
      const steps = readTranscriptFile(input.transcriptPath);
      const lastStepIndex = maxStepIndex(steps);
      const stopMark = stopTarget(STEER_DIR, conversationId);

      if (!stopMark && hasSteer(STEER_DIR, conversationId) && !input.continuationActive) {
        const running = store.runningInThread(conversationId);
        const turnId = running.at(-1)?.turn_id || null;
        const startStep = turnId && /^step:(\d+)$/.test(turnId) ? Number.parseInt(turnId.slice(5), 10) : 0;
        const outcome = extractTurnOutcome(steps, { turnStartStep: startStep, runState: 'RUN_STATE_IDLE', allowSystemMessage: true });
        const prior = outcome.answer || '';
        const rows = store.claimSteer({ threadId: conversationId, turnId, via: 'stop', prior });
        if (!store.steerRows(conversationId).length) clearSteer(STEER_DIR, conversationId);
        const output = steerOutput('Stop', rows, prior);
        if (output) {
          note('Stop 钩子续写手机追问', { conversationId, ids: rows.map((r) => r.id) });
          emit(output);
          return;
        }
      }

      const tracked = Boolean(
        store.sessionByThread(conversationId)
        || store.db.prepare(`SELECT 1 FROM inbox WHERE thread_id = ? AND status IN ('queued', 'running') LIMIT 1`).get(conversationId),
      );
      if (tracked) {
        store.setKv(`stop:${conversationId}`, JSON.stringify({
          terminationReason: input.terminationReason || 'NO_TOOL_CALL',
          fullyIdle: input.fullyIdle !== false,
          error: input.error || null,
          at: Date.now(),
          lastStepIndex,
        }));
        note('Stop 钩子记录轮次结束', { conversationId, reason: input.terminationReason, lastStepIndex });
      }
      emit({});
      return;
    }

    emit({});
  } finally {
    store.close();
  }
}

main().catch((error) => {
  note('钩子执行异常（fail-open）', { error: error.message });
  emit({});
});
