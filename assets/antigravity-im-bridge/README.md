# Antigravity 飞书和微信桥接参考实现

把飞书机器人和微信 ClawBot（iLink）收到的私聊消息转进本机 Antigravity 入口项目的原生会话，等这一轮的最终答复出来再原路发回。飞书答复回到原消息下面（支持分段边写边更新），微信答复发到聊天里（支持 3 分钟进度提醒与 5 次限流保护）。在 macOS 上以 **Antigravity Sidecar** 常驻托管。

完整架构、Antigravity 接口实测结论与各渠道协议细节见上两级目录的 [SKILL.md](../../SKILL.md) 和 [references/](../../references/)。

## 环境要求

- macOS，已安装并登录 Antigravity 桌面应用（`Antigravity.app`）。
- Node.js 22.13 及以上（使用内置 `node:sqlite`）。
- 一个专门作为手机入口的目录，并已在 Antigravity 中添加为项目。

## 快速部署

1. 在入口项目根目录创建 `bridge/`，复制本目录的全部文件到 `<入口项目>/bridge/`，并确保 `.gitignore` 忽略 `.runtime/` 和 `bridge/node_modules/`。
2. 按需复制 `templates/` 下的三层按需人设模板到入口项目：
   - `templates/GEMINI.template.md` → `<入口项目>/GEMINI.md`（填写自己的背景锚点）
   - `templates/butler-domain.template.md` → `<入口项目>/.agents/rules/butler-domain.md`
   - `templates/deep-web-research.SKILL.md` → `<入口项目>/.agents/skills/deep-web-research/SKILL.md`
   - `templates/im-task-dispatch.SKILL.md` → `<入口项目>/.agents/skills/im-task-dispatch/SKILL.md`
   - `templates/MEMORY.template.md` → `<入口项目>/.agents/butler/MEMORY.md`
   - `templates/PROJECTS.template.md` → `<入口项目>/.agents/butler/PROJECTS.md`
3. 安装依赖、写入 Antigravity 钩子并生成 Sidecar 配置：

```sh
cd <入口项目>/bridge
npm ci
node bin/agy-im.mjs hooks install
node bin/agy-im.mjs sidecar install
```

> `sidecar install` 会自动扫描 `~/.gemini/config/projects/*.json` 匹配入口项目的 `Project ID`；如果还没在 Antigravity 中添加该项目，先添加后再运行，或传入 `--project-id <UUID>`。

4. 接入渠道（三选一或组合）：

- **从 Hermes Agent 无痛迁移已有飞书 + 微信机器人（无需重扫）**：
  ```sh
  node bin/agy-im.mjs import-hermes
  ```
  > 切记先停掉 Hermes 网关和 Hermes 桌面应用再启用本 Sidecar，详情见 [references/hermes-migration.md](../../references/hermes-migration.md)。
- **飞书扫码自动建机器人**（扫码人自动成为主人）：
  ```sh
  node bin/agy-im.mjs feishu login
  ```
- **飞书手动配置**（先在飞书开放平台建应用并开启长连接，再运行）：
  ```sh
  node bin/agy-im.mjs feishu setup --app-id cli_xxxxxxxx
  ```
- **接入微信**：在飞书里给机器人发 `/微信登录`（二维码图片和链接会发回飞书），或在终端运行：
  ```sh
  node bin/agy-im.mjs weixin login
  ```

5. 在 Antigravity 的 **Automations / Sidecars** 面板中启用 `IM Agent Bridge（飞书 + 微信入口）`。
6. 检查运行状态并用本机模拟走通一条真实会话：

```sh
node bin/agy-im.mjs status
node bin/agy-im.mjs simulate "你好，介绍一下你能做什么"
```

## CLI 命令一览

| 命令 | 作用 |
| --- | --- |
| `daemon` | 前台运行桥接守护服务（由 Antigravity Sidecar 托管启动） |
| `status` | 查看项目 ID、默认模型、密钥、Sidecar 心跳、飞书/微信连接、消息统计与入口会话 |
| `hooks install \| status` | 写入或查看 `<入口项目>/.agents/hooks.json` |
| `sidecar install [--project-id ID] \| status` | 生成或查看 `~/.gemini/config/sidecars/<id>/sidecar.json` |
| `import-hermes [--skip-validate]` | 从 `~/.hermes` 只读迁移飞书/微信凭据、白名单、游标和 `context_token` |
| `feishu login \| setup --app-id ID` | 飞书扫码建机器人或手动填写凭据（密钥不入命令行参数） |
| `weixin login` | 终端扫码绑定微信 iLink 机器人 |
| `pair [--channel feishu\|weixin]` | 生成 30 分钟有效的一次性 6 位配对码 |
| `send --to <feishu:id\|weixin:id> [--file F \| --text T] [--title 标题] [--no-sync] [--json]` | 独立主动发送消息，默认经 Sidecar 实时同步进对应入口会话时间线（不回发刷屏） |
| `projects list \| new --slug S [--name N]` | 列出本地 Antigravity 项目或动态创建并注册新项目 |
| `session list \| new <标题> \| use <序号>` | 在手机入口会话内由模型调用，按自然语言管理当前聊天的会话 |
| `task new --title T [--project P \| --new-project S [--project-name N]]` | 派发跨项目或新建项目的后台大任务，完成后自动回传原手机消息 |
| `task send --conversation ID \| task list` | 向已有会话派活或查询后台任务状态 |
| `simulate "文字" [--image P] [--then T --after S]` | 用本机模拟渠道走通真实 Antigravity 会话 |

手机端内置斜杠命令：`/新会话 标题`、`/会话`、`/切换 序号`、`/返回`、`/状态`、`/停止`、`/帮助`（飞书端还支持 `/微信登录`）。

## 本机文件与安全边界

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 配置文件 | `<入口项目>/.runtime/config.json` | `0600`，不含密钥明文 |
| 消息与状态库 | `<入口项目>/.runtime/bridge.sqlite` | SQLite（含 `inbox` / `outbox` / `sessions` / `pending_ops` / `kv`） |
| 项目清单缓存 | `<入口项目>/.runtime/projects-cache.json` | 由 Sidecar 定时同步，供沙箱内 `projects list` 读取 |
| 下载的附件 | `<入口项目>/.runtime/media/YYYY-MM-DD/` | 放工作区内，使 `read_file` 零审批弹窗直读 |
| 主动推送留档 | `<入口项目>/.runtime/pushes/` | `agy-im send` 原文留档（30 天自动清理），超长推送供模型按需 `read_file` |
| 插话/停止标记 | `<入口项目>/.runtime/steer/` | 钩子超快路径检查 |
| 日志 | `<入口项目>/.runtime/logs/` | `daemon.log`、`hook.log`，超过 5 MB 自动轮转 |
| 飞书 App Secret | macOS 钥匙串 | 服务名 `agy-im-bridge.feishu`，账户名为 App ID |
| 微信 `bot_token` | macOS 钥匙串 | 服务名 `agy-im-bridge.weixin`，账户名为机器人账号 |
| Sidecar 清单 | `~/.gemini/config/sidecars/agy-im-bridge/sidecar.json` | 由 `sidecar install` 生成，带 `NODE_USE_ENV_PROXY=0` |

## 环境变量

默认值适合绝大多数场景；运行 `sidecar install` 时会写入 `sidecar.json`。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_IM_PROJECT_DIR` | `bridge/` 的上一级目录 | 入口项目根目录 |
| `AGY_IM_PROJECT_ID` | 自动匹配 `~/.gemini/config/projects/*.json` | 入口项目的 Antigravity Project ID |
| `AGY_IM_PROJECTS_ROOT` | 入口项目的同级目录 | `task new --new-project` 创建新项目的父目录 |
| `AGY_IM_CHAT_MODEL` | `gemini-4-hydrogen-high` | 日常手机入口会话默认模型 |
| `AGY_IM_TASK_MODEL` | `gemini-4-neon-high` | 跨项目 / 新建项目大任务默认模型 |
| `AGY_IM_SIDECAR_ID` | `agy-im-bridge` | Sidecar 目录名 |
| `AGY_IM_STATE_DIR` / `AGY_IM_LOG_DIR` | `<入口项目>/.runtime` 与 `.runtime/logs` | 运行态数据与日志目录 |
| `AGY_IM_TZ` | 系统时区 | 时间格式化时区 |

## 离线测试

```sh
npm ci
npm test
```

测试完全离线运行，使用内存 SQLite、假渠道与假 Gateway，并在临时目录中实际拉起 `bin/agy-im-hook.mjs` 验证 `SessionStart` 锚点注入、40 步抗压缩重锚、`PreInvocation` 插话与 `/停止` 拦截，不触碰本机任何配置和会话。
