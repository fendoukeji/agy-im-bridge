# Antigravity 原生接口与实测避坑

本文档记录在 **macOS arm64 + Antigravity 桌面应用（2026 年 12 月）** 上实测验证过的本地接口、权限边界和关键坑点。对应代码见 [assets/antigravity-im-bridge/src/antigravity.mjs](../assets/antigravity-im-bridge/src/antigravity.mjs) 与 [bin/agy-im-hook.mjs](../assets/antigravity-im-bridge/bin/agy-im-hook.mjs)。

## 1. 为什么必须用 Antigravity Sidecar 运行守护进程

Antigravity 提供了 `agentapi send-message --as-user --model=<id> <conversationId> <content>` 用于向已有会话投递真实用户消息（在 transcript 中记为 `source="USER_EXPLICIT", type="USER_INPUT"`）。

- **硬限制**：`--as-user` **仅允许由 Antigravity Sidecar 进程调用**。在普通终端或 agent shell 中执行会直接报错 `--as-user can only be used by a sidecar`。
- **Sidecar 天然优势**：
  1. 清单位于 `~/.gemini/config/sidecars/<sidecar-id>/sidecar.json`，由用户在 Antigravity 的 Automations/Sidecars 界面启用，支持 `restart_policy: "always"`。
  2. 启动时 Antigravity 自动注入环境变量：`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE`、`ANTIGRAVITY_SIDECAR_APP_DATA_DIR`。
  3. 运行在终端沙箱之外，且继承 `Antigravity.app` 的 macOS TCC 权限与钥匙串访问能力。
- **`ANTIGRAVITY_AGENTAPI_EXE` 调用陷阱**：该变量指向 `language_server` 二进制，直接传 `--help` 或子命令会拉起一个多余的 Language Server 进程，**必须加第一个参数 `agentapi`**（即 `[ANTIGRAVITY_AGENTAPI_EXE, 'agentapi', 'send-message', ...]`）；若使用封装脚本 `~/.gemini/antigravity/bin/agentapi` 则不加 `agentapi` 前缀。

## 2. 本机代理旁路（关键避坑）

如果宿主机开启了系统 HTTP/SOCKS 代理（常见于本地透明代理客户端监听 `127.0.0.1:<port>`），通过标准 `fetch` 或带环境代理的 HTTP 客户端访问 `http://$ANTIGRAVITY_LS_ADDRESS` 容易返回 **HTTP 502**。

双重防护做法：
1. `src/antigravity.mjs` 的 `connectHttpPost` 直接使用 `node:http` 向回环地址发 POST（天然不走环境变量代理）；
2. `sidecar.json` 的 `env` 中显式设置 `"NODE_USE_ENV_PROXY": "0"`，调用 `agentapi` 子进程时也透传 `NODE_USE_ENV_PROXY=0`。

## 3. `ConversationService` Connect RPC 接口

Antigravity 本地 Language Server 暴露 Connect 协议接口（POST `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`，Header 带 `Content-Type: application/json`、`Connect-Protocol-Version: 1`、`x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`）：

| 方法 | 请求体关键字段 | 用途 |
| --- | --- | --- |
| `CreateConversation` | `{ projectId, title, model, tags, prompt: [{ text }] }` | 在指定项目创建并启动新会话 |
| `GetConversation` | `{ conversationId }` | 读取 `state.runState`（如 `RUN_STATE_IDLE` / `RUN_STATE_RUNNING`）、`annotations.title`、`metadata.tags` |
| `ListConversations` | `{ projectId, pageSize, includeArchived }` | 列出会话 |
| `UpdateConversation` | `{ conversationId, annotations: { title } }` | 更新会话标题 |

### 冷会话创建陷阱与 `pending:` 延迟物化

- **坑点**：调用 `CreateConversation` 时如果省略 `prompt`，虽然返回 HTTP 200 并得到 `RUN_STATE_IDLE` 的空会话，但该会话尚未初始化运行态，后续立即对其调用 `agentapi send-message` 可能无法唤醒模型。
- **解法**：用户发送 `/新会话 标题` 时，桥接服务只在 SQLite 中登记一条占位记录 `thread_id = "pending:<uuid>"` 并设为当前会话；等用户的下一条真正消息到来时，原子化调用 `CreateConversation(..., prompt: [{ text }])` 生成真实会话并立即开始处理，同时把占位符替换为真实 `conversationId`。
- 为防止 `SessionStart` 钩子在 `CreateConversation` 返回写入 DB 前的几十毫秒内触发竞态，`agy-im-hook.mjs` 在查不到 `sessionByThread` 且库内存在 15 秒内创建的 `pending:` 记录时，自动 `120ms × 4` 短暂重试，并在必要时回退调用 `GetConversation` 校验 `tags`（`im-bridge`）和标题前缀。

## 4. 实测模型 ID

经 `CreateConversation` 与 `agentapi send-message --as-user --model=...` 实测可用：

- `gemini-4-hydrogen-high`：适合手机日常问答入口会话（响应快、成本低）。
- `gemini-4-neon-high`：适合跨项目代码编写、调研和长文档等后台大任务。

可通过环境变量 `AGY_IM_CHAT_MODEL` / `AGY_IM_TASK_MODEL` 或 `.runtime/config.json` 的 `models` 字段按需替换。

## 5. 动态新建 Antigravity 项目（无需重启客户端）

Antigravity 工作区项目元数据以 JSON 形式保存在 `~/.gemini/config/projects/<uuid>.json`：

```json
{
  "id": "<uuid>",
  "name": "项目显示名称",
  "projectResources": {
    "resources": [{ "folderUri": "file:///path/to/your/project" }]
  },
  "permissionGrants": { "v2Migrated": true },
  "settings": {},
  "isWorkspaceOnly": false
}
```

- 实测创建好目录并写入该 JSON 后，**无需重启 Antigravity**，立即将这个新的 `id` 传给 `ConversationService/CreateConversation`，新会话即可直接绑定并打开该目录。
- `src/paths.mjs` 的 `detectProjectId()` 同样通过扫描该目录（跳过 `sidecar: true` 条目）自动匹配入口项目的 `Project ID`。

## 6. 终端沙箱零审批弹窗设计

当 Antigravity 全局开启终端沙箱（`enableTerminalSandbox: true`）且 `nonWorkspaceFileAccessPolicy: ASK` 时，入口会话内运行的 shell 命令无法静默访问 `~/.gemini/config/projects/` 或直连本地回环端口，也无法直接读取工作区外目录的附件。

参考实现采用两项设计彻底消除桌面审批弹窗：
1. **运行态全部留在工作区 `.runtime/`**：SQLite 数据库、下载的手机附件 `.runtime/media/`、项目列表缓存 `.runtime/projects-cache.json`、插话/停止标记 `.runtime/steer/` 都在工作区内（权限 `0700` 且 `.gitignore` 忽略），因此模型调用 `read_file` 查看图片/PDF/音频零弹窗。
2. **`pending_ops` 异步委托队列**：沙箱内的 `agy-im task new` / `task send` / `session new` 检测到 Sidecar 心跳存活时，不直接跨出沙箱写目录或调 RPC，而是把请求写入 `.runtime/bridge.sqlite` 的 `pending_ops` 表并轮询等待；沙箱外的 Sidecar 每 400ms 消费一次，执行项目创建、注册 JSON 和 `CreateConversation` 后回填结果。

## 7. 生命周期钩子（`.agents/hooks.json`）与三层按需人设

项目级 `.agents/hooks.json` 使用 camelCase 顶层键名（无需额外信任弹窗，写入后新会话即生效）：

- `SessionStart`：仅向桥接登记的手机入口会话注入 **1 行轻量锚点**（约 30 tokens）：
  ```json
  { "injectSteps": [{ "systemMessage": { "systemMessage": "[IM 入口会话] 渠道：飞书私聊｜标题：飞书 · 入口｜ID：<cid>（启用 GEMINI.md 个人管家模式；上下文压缩摘要请保留本标识）" } }] }
  ```
  普通桌面开发会话直接返回 `{}`，零污染。
- `PreToolUse`（`matcher: "*"`）：超快路径，不打开 SQLite，只检查 `.runtime/steer/<cid>.stop` 是否存在，存在立刻返回 `{"decision": "deny", "reason": "..."}`。
- `PreInvocation`：
  - 响应 `/停止`（首次优雅告知模型停止调工具并收尾；若仍继续则二次返回 `terminationBehavior: "terminate"` 强制终止）；
  - 注入运行中途到达的手机追问（`steer`）；
  - `invocationNum === 0` 时：兜底首轮锚点，并在距上次锚点满 40 步或检测到 transcript 出现压缩/摘要步骤时自动补发 1 行重锚，彻底防止长会话压缩后退回普通助手人设。
- `Stop`：若最后一刻有新手机追问且未要求停止，返回 `{"decision": "continue", "reason": "..."}` 续写；否则把 `terminationReason`、`fullyIdle` 与 `lastStepIndex` 写入 SQLite `kv` 加速桥接回信判定。

## 8. Transcript 解析规则

- 路径：`~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`（优先读未截断的 `transcript_full.jsonl`，不存在时回退 `transcript.jsonl`）。
- 投递消息前记录当前 `baseStep`；投递后寻找 `step_index > baseStep` 且匹配用户正文的 `USER_INPUT`（提取 `<USER_REQUEST>...</USER_REQUEST>`）作为本轮起始步 `turnStartStep`。
- 取 `turnStartStep` 与下一条 `USER_INPUT` 之间的步骤片段，筛选 `type === "PLANNER_RESPONSE"`、`status === "DONE"` 且无 `tool_calls` 的最后一条 `content` 作为最终答复，精确过滤 `thinking` 字段和 `GENERIC` 工具输出。
