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

## 9. 手机无值守权限设置（避免桌面卡审核弹窗）

按 Antigravity 官方权限模型，在默认的 **`Auto`** 预设下，所有 **MCP 工具（如 `chrome-devtools`）与网页访问（`read_url` / `execute_url`）默认为 `Ask`**。当用户在外面通过飞书/微信触发浏览器检索时，会话会卡在桌面等待手动点击“允许”，手机端无从得知也无法点确认。

另外注意：在会话输入框菜单里切 `Turbo` **仅对当前单条会话生效**，且 `CreateConversation` / `agentapi` 接口不允许桥接程序替用户提权，因此之后 `/新会话` 或跨项目新开的会话仍会继承项目/全局默认预设。

推荐由用户在 Antigravity 客户端设置中二选一：
- **省事方案（项目级或全局 Turbo）**：在 **Settings → Projects → 入口项目 → Permission Preset** 选 **Turbo**（只放开入口项目，其他开发项目保持 `Auto` 沙箱）；若跨项目/新建项目也希望全免审核，可在 **Settings → General → Global Permissions** 设为 **Turbo**，并保留 `GEMINI.md` 中的软安全约束。
- **最小权限方案（保持 `Auto` 沙箱 + 放行检索）**：在 **Settings → General → Global Permissions → Allow** 添加 `mcp(chrome-devtools/*)`、`read_url(*)`、`execute_url(*)`，既不卡手机查资料，又继续保留终端沙箱与高危命令审核。

## 10. 搭配真 Chrome 独立持久化 Profile 加强日常资料检索

Antigravity 内置 `browser` 子代理与日常 Google Chrome 隔离。对于需要 JS 渲染、保留常用站点登录态或中文反爬较强的页面，推荐通过全局 `~/.gemini/config/mcp_config.json` 挂载 `chrome-devtools-mcp` 并使用**独立持久化 Profile**（**不要**用 `--autoConnect` 直连日常主 Chrome——`--autoConnect` 每次都会在桌面弹远程调试确认窗，且主 Chrome 含网银/邮箱等高敏登录态）：

```sh
npm install -g chrome-devtools-mcp
```

在 `~/.gemini/config/mcp_config.json` 中加入：

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "/opt/homebrew/bin/chrome-devtools-mcp",
      "args": [
        "--channel=stable",
        "--userDataDir=/Users/<你的用户名>/.gemini/chrome-agent-profile",
        "--viewport=1280x800",
        "--chromeArg=--disable-blink-features=AutomationControlled",
        "--no-usage-statistics",
        "--no-performance-crux"
      ],
      "env": {
        "NODE_USE_ENV_PROXY": "0"
      }
    }
  }
}
```

实战要点：
- **省焦与善后**：查页时用 `new_page(url, background: true)` 不抢桌面焦点；`chrome-devtools-mcp` 不会自动关闭最后一个空白页，建议在规则/技能里要求整轮浏览器查证完成后用 `pkill -TERM -f 'user-data-dir=.*chrome-agent-profile'` 优雅关闭专属 Chrome 窗口（绝不触碰日常主 Chrome），或直接加上 `--headless` 切无头模式；
- 改动 `mcp_config.json` 后在 Antigravity 右上角 **`...` → `MCP Servers`** 点击刷新或重启客户端即生效。

## 11. 外部定时推送实时同步进入口会话（`agy-im send`）

外部 `launchd` / `cron` 定时任务调用 `agy-im send --to feishu:<id> --file report.md --title "简报标题" --json` 主动发消息到飞书或微信时，平台不会把“机器人自己发出的消息”再推回桥接。为让桌面端与手机入口会话都能直接看到并支持后续追问：
- `agy-im send` 发完渠道后，默认把正文留档到 `.runtime/pushes/`（30 天自动清理），并写入 SQLite `pending_ops`（`sync_push`）；
- Sidecar 消费 `sync_push`：按显式 `--conversation` → 精确 `chat_key` → `inbox.chat_id` 反查 → 通道最近绑定会话的顺序解析入口会话；若入口会话正在处理用户实时提问，自动暂缓直到本轮空闲；随后调用**非 `--as-user`** 的 `agentapi send-message --title=...` 同步进会话时间线（不入 `inbox`，绝不回发飞书/微信）；
- 即使 Sidecar 当时正在重启，`agy-im send` 渠道发送照常返回 `{"success":true}`，同步记录留在 `pending_ops` 中，等 Sidecar 恢复后自动补同步；不需要同步的心跳告警可传 `--no-sync`。

## 12. 宿主机或客户端重启/更新期间的行为

- 桥接进程作为 Sidecar 随 Antigravity 一起停止与拉起（建议将 `Antigravity.app` 加入 macOS 登录项）。
- **微信（iLink）**：靠本地 SQLite 游标拉取，停机 ≤ 30 分钟内发来的消息恢复后自动补处理；超过 30 分钟触发安全防线不自动执行并提示重发。
- **飞书（WSClient）**：短暂断连在服务端重试窗口内会自动补推；若停机超出飞书重投窗口则不再补推（手机端直观现象是未出现 `Typing` 表情，待恢复后重发即可）。
- **已落盘未完成消息**：Sidecar 启动时执行 `recover()`，先核对 `transcript_full.jsonl` 确认是否已入会话（绝不重复执行），未送达则重试 3 次，已生成待回信的 `replying` 记录自动从发件箱补发。

