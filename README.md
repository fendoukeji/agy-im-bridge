# agy-im-bridge

面向 **Google Antigravity** 的 IM 桥接 Skill 与完整参考实现：让你在手机上通过**飞书机器人**或**微信 ClawBot（iLink）**私聊本机电脑上的 Antigravity。消息进入 Antigravity 自己的原生会话，由它使用自带工具、子代理与技能处理，支持续聊、新开/切换会话、运行时插话、`/停止` 拦截、跨项目或动态新建项目派发大任务（做完自动回传原手机消息），同时通过**三层按需抗压缩人设架构**把“手机个人助手”与普通桌面开发会话彻底隔离。

本项目灵感与协议参考自 Codex 版本的 [wan7up/im-agent-bridge](https://github.com/wan7up/im-agent-bridge)，针对 **Antigravity 原生体系**（Sidecar、`agentapi --as-user`、`ConversationService`、`.agents/hooks.json`、终端沙箱边界与 `GEMINI.md` / `.agents/rules` / `.agents/skills` 分层体系）重新设计与实测落地。

## 架构概览

```mermaid
flowchart LR
    P["手机端 飞书 / 微信私聊"] <--> S["Antigravity Sidecar<br/>收件去重、排队、发件箱、pending_ops"]
    S -- "CreateConversation / agentapi --as-user" --> E["Antigravity 入口会话<br/>日常模型（如 hydrogen-high）"]
    H["项目钩子 .agents/hooks.json<br/>1 行锚点 / 抗压缩重锚 / 插话 / 停止"] -.-> E
    E -- "读 transcript_full.jsonl 最终答复" --> S
    E -- "写入工作区 SQLite pending_ops" --> S
    S -- "大任务模型（如 neon-high）" --> O["其他已有项目 / 动态新建项目会话"]
    O -- "完成后自动回传原手机消息" --> S
```

## 核心特性（Antigravity 专属设计）

- **Antigravity Sidecar 原生托管**：无需自写 LaunchAgent；作为 Sidecar 运行时天然获得 `agentapi send-message --as-user` 权限、`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` 环境变量以及 `Antigravity.app` 的 macOS TCC 权限。
- **三层按需抗压缩人设隔离**：
  - **第 1 层**：`SessionStart` 仅向桥接登记的手机入口会话注入 1 行极简 `[IM 入口会话]` 锚点（约 30 tokens），`PreInvocation(0)` 每 40 步或压缩后自动重锚；普通开发会话零侵入。
  - **第 2 层**：工作区 `GEMINI.md` 常驻系统规则区（不受上下文压缩丢失），按 `[IM 入口会话]` 分流，仅保留精简基线与按需路由表。
  - **第 3 层**：专业口径放 `.agents/rules/*.md`（`trigger: model_decision`）、任务派发放 `.agents/skills/`、记忆与项目表放磁盘 Markdown，随改随生效、零静态陈旧快照。
- **双模型大小任务分流 + 动态新建项目**：日常问答默认走轻量高速模型（如 `gemini-4-hydrogen-high`），大任务通过 `agy-im task new` 异步派给已有 Antigravity 项目或直接新建目录并注册 `~/.gemini/config/projects/<uuid>.json`（无需重启 Antigravity），默认走强模型（如 `gemini-4-neon-high`），完成后自动回传原手机消息。
- **终端沙箱零审批弹窗**：运行态数据与附件全部落在工作区受控目录 `.runtime/`（`0700` 且忽略 Git），沙箱内 `read_file` 直读附件；跨目录创建项目和调用本地端口通过工作区 SQLite `pending_ops` 队列委托给沙箱外 Sidecar 执行。
- **定时推送实时回显进入口会话**：外部 `launchd`/`cron` 任务调用 `agy-im send` 主动发往飞书/微信时，自动通过 Sidecar 实时同步到对应入口会话时间线（支持对话进行中自动暂缓、超长原文落盘 `.runtime/pushes/`、绝不回发刷屏，`--no-sync` 可关闭），在手机或桌面追问定时简报无缝衔接上下文。
- **真 Chrome 独立持久化检索（可选增强）**：支持搭配 `chrome-devtools-mcp` 挂载独立真 Chrome Profile（`~/.gemini/chrome-agent-profile`），保留常用站点登录态且与日常主 Chrome 完全隔离，兼顾手机无值守检索成功率与安全边界。
- **双渠道 + Hermes 一键迁移**：支持飞书扫码建应用/手动接入与微信 iLink 扫码登录，也提供 `agy-im import-hermes` 从 `~/.hermes` 只读导入已有飞书/微信机器人（含游标与 `context_token`），无需重新扫码。

## 仓库内容

| 路径 | 说明 |
| --- | --- |
| [SKILL.md](SKILL.md) | 给 Antigravity 读取的 Skill 主文档：架构、接口能力、硬性规则、部署步骤、时间参数与验收清单 |
| [references/antigravity.md](references/antigravity.md) | Antigravity 原生接口实测笔记：Sidecar、`--as-user`、冷会话延迟创建、代理旁路、沙箱 `pending_ops`、钩子与 Transcript 解析 |
| [references/feishu.md](references/feishu.md) | 飞书扫码建应用、手动配置、WSClient 长连接、分段流式编辑、附件与引用处理 |
| [references/weixin-ilink.md](references/weixin-ilink.md) | 微信 iLink 协议、扫码登录、AES-128-ECB 附件解密、5 次进度提醒限流保护与 `-14` 处理 |
| [references/hermes-migration.md](references/hermes-migration.md) | 从 Hermes Agent 无痛迁移飞书/微信机器人及停用旧服务的避坑指南 |
| [assets/antigravity-im-bridge](assets/antigravity-im-bridge) | 完整 Node.js 参考实现（Node >= 22.13 内置 `node:sqlite`）、三层人设模板与离线单元测试 |

## 快速使用

### 1. 作为 Antigravity Skill 安装

克隆到你的 Antigravity 全局技能目录（或工作区 `.agents/skills/`）：

```sh
git clone https://github.com/fendoukeji/agy-im-bridge ~/.gemini/antigravity/skills/agy-im-bridge
```

之后在 Antigravity 里新建或打开你的入口项目，直接告诉它：

> 请读取 `agy-im-bridge` 技能，把飞书和微信机器人接到这台电脑的 Antigravity，并配置好手机入口助手和跨项目派活。

### 2. 手动部署参考实现

若想直接部署参考代码，参见 [assets/antigravity-im-bridge/README.md](assets/antigravity-im-bridge/README.md)。

## 实测范围

- **2026 年 12 月**在 macOS arm64、Node `v24.20.0`、Antigravity 桌面应用本地 Language Server 实测通过。
- **已真机实测**：Antigravity Sidecar 托管、`agentapi --as-user` 双模型（`gemini-4-hydrogen-high` / `gemini-4-neon-high`）、冷会话首条消息原子创建、飞书长连接文字收发、微信 iLink 长轮询文字收发、从 Hermes 无痛接管双机器人、三层按需抗压缩钩子、沙箱 `pending_ops` 跨项目/新建项目派活、`agy-im send` 定时推送实时同步进入口会话、以及 `chrome-devtools-mcp` 独立真 Chrome Profile 无弹窗中文检索。
- **仅通过离线单测与本机模拟验证**：飞书扫码自动建应用、飞书分段边写边更新、合并转发、微信 AES-128-ECB 附件解密、过期 `context_token` 降级重发、微信单轮 5 次进度提醒上限保护。
- Antigravity 的 `ConversationService` 与 Sidecar / Hooks 接口可能随客户端升级演进，升级后如遇异常请对照 [references/antigravity.md](references/antigravity.md) 核查。

## 致谢与许可

- 本项目的核心桥接思路、飞书/微信协议实现与 Skill 组织方式致敬并改编自 [wan7up/im-agent-bridge](https://github.com/wan7up/im-agent-bridge)（MIT）。
- 协议细节同时参考了腾讯 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin) 与 [Hermes Agent](https://github.com/NousResearch/hermes-agent)。
- 基于 [MIT License](LICENSE) 开源。
