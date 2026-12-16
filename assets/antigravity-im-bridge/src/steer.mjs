import fs from 'node:fs';
import path from 'node:path';

// Antigravity 生命周期钩子辅助：
// - SessionStart / PreInvocation(0)：仅向桥接登记的手机入口会话注入个人管家人设（与全局人设和普通开发会话彻底隔离）。
// - PreInvocation：在工具调用后的下一次模型推理前注入手机追问（steer），或响应 /停止。
// - PreToolUse：收到 /停止 时立刻拦截后续工具调用。
// - Stop：记录轮次结束事件（terminationReason / fullyIdle / 最终答复），或在最后关头续写手机追问。

const CONV_ID = /^[0-9a-f-]{36}$/i;

export function markSteer(dir, conversationId) {
  if (!dir || !CONV_ID.test(conversationId ?? '')) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, conversationId), String(Date.now()));
}

export function clearSteer(dir, conversationId) {
  if (!dir || !CONV_ID.test(conversationId ?? '')) return;
  try { fs.unlinkSync(path.join(dir, conversationId)); } catch {}
}

export function hasSteer(dir, conversationId) {
  return Boolean(dir) && CONV_ID.test(conversationId ?? '') && fs.existsSync(path.join(dir, conversationId));
}

export function markStop(dir, conversationId, turnId) {
  if (!dir || !CONV_ID.test(conversationId ?? '') || !turnId) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${conversationId}.stop`), String(turnId));
}

export function clearStop(dir, conversationId) {
  if (!dir || !CONV_ID.test(conversationId ?? '')) return;
  try { fs.unlinkSync(path.join(dir, `${conversationId}.stop`)); } catch {}
}

export function stopTarget(dir, conversationId) {
  if (!dir || !CONV_ID.test(conversationId ?? '')) return null;
  try { return fs.readFileSync(path.join(dir, `${conversationId}.stop`), 'utf8').trim() || null; } catch { return null; }
}

export const STOP_INSTRUCTION = '用户刚从手机发了 /停止，要求你停下这一轮。不要再调用任何工具，也不要开始新的步骤。'
  + '直接用简短的最终答复说明已经停下、停在哪一步、有没有做了一半的改动。';

function joinBodies(rows) {
  return rows.map((row) => row.body || row.text || '').filter(Boolean).join('\n\n---\n\n');
}

function mediaHint(rows) {
  const hasMedia = rows.some((row) => {
    try { return JSON.parse(row.images || '[]').length > 0; } catch { return false; }
  });
  return hasMedia ? '\n\n消息里的图片或附件已存到工作区 .runtime/media 下，可用 read_file 直接查看。' : '';
}

export function sessionStartOutput(systemPrompt) {
  if (!systemPrompt) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemPrompt,
        },
      },
    ],
  };
}

export function preToolUseStopOutput() {
  return {
    decision: 'deny',
    reason: STOP_INSTRUCTION,
  };
}

export function preInvocationStopOutput(alreadyNotified = false) {
  if (alreadyNotified) {
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: '已按手机发送的 /停止 指令终止本轮执行。',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: STOP_INSTRUCTION,
        },
      },
    ],
    terminationBehavior: '',
  };
}

export function steerOutput(event, rows, prior = null) {
  if (!rows.length) return null;
  const bodies = joinBodies(rows) + mediaHint(rows);
  if (event === 'PreInvocation') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `用户在你处理这一轮时，又从手机发来了下面的消息。这是已核验本人发的，和这一轮开头的消息同等对待。请把它纳入当前任务，最终答复要一并回应。\n\n${bodies}`,
          },
        },
      ],
      terminationBehavior: '',
    };
  }
  if (event === 'Stop') {
    const lead = prior
      ? '用户又从手机发来了下面的消息。你上面的答复已经发到手机上了，请接着回复这条，不用重复上面的内容。'
      : '用户又从手机发来了下面的消息，请接着回复。';
    return {
      decision: 'continue',
      reason: `${lead}\n\n${bodies}`,
    };
  }
  return null;
}

// Antigravity .agents/hooks.json 格式（camelCase，顶层键为 hook 名称）
export function hooksConfig({ nodePath, hookScript }) {
  const command = `${nodePath} "${hookScript}"`;
  return {
    'im-agent-bridge': {
      enabled: true,
      SessionStart: [
        { type: 'command', command, timeout: 10 },
      ],
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            { type: 'command', command, timeout: 10 },
          ],
        },
      ],
      PreInvocation: [
        { type: 'command', command, timeout: 10 },
      ],
      Stop: [
        { type: 'command', command, timeout: 10 },
      ],
    },
  };
}
