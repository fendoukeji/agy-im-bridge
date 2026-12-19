# 从 Hermes Agent 无痛迁移指南

如果你之前在 Mac 上运行 [Hermes Agent](https://github.com/NousResearch/hermes-agent)，已经对接好了飞书机器人和/或微信 iLink 机器人，可以直接将两个机器人平滑迁移到 `agy-im-bridge`，**无需重新建应用，也无需重新微信扫码**。

## 1. 一键只读导入凭据与游标

在入口项目的 `bridge/` 目录下运行：

```sh
node bin/agy-im.mjs import-hermes
```

该命令对 `~/.hermes` **完全只读**（不修改、不删除 `~/.hermes` 下任何文件，方便随时回滚），自动完成以下迁移：

- **飞书**：读取 `~/.hermes/.env` 的 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_DOMAIN`、`FEISHU_HOME_CHANNEL` 及 `~/.hermes/platforms/pairing/feishu-approved.json` 白名单；校验凭据有效后将 `App Secret` 存入 macOS 钥匙串（`agy-im-bridge.feishu`）。
- **微信 iLink**：读取 `~/.hermes/.env` 与 `~/.hermes/weixin/accounts/<accountId>.json` 中的 `bot_token`、`base_url` 与白名单，将 `bot_token` 存入 macOS 钥匙串（`agy-im-bridge.weixin`），并同步 `<accountId>.sync.json` 的最新 `get_updates_buf` 游标和 `<accountId>.context-tokens.json` 的用户 `context_token`，确保接管瞬间不重拉历史消息且立即可发回复。

> 若当前网络环境离线仅想测试导入，可加 `--skip-validate` 跳过飞书在线凭据校验。

## 2. 必须彻底停掉 Hermes 旧进程（关键避坑！）

飞书长连接会在多个在线连接之间**随机分发消息**，微信 `getupdates` 多进程轮询会**互抢游标**。因此在启用 Antigravity Sidecar 之前，必须确认旧 Hermes 网关已彻底停止。

### 常见 launchd 服务
检查并停用用户级 Hermes 后台任务：

```sh
launchctl list | grep -i hermes
```

如果看到 `ai.hermes.gateway`、`ai.hermes.browser-supervisor` 等服务：

```sh
launchctl bootout "gui/$(id -u)/ai.hermes.gateway"
launchctl bootout "gui/$(id -u)/ai.hermes.browser-supervisor"
```

建议将对应的 `~/Library/LaunchAgents/ai.hermes.*.plist` 移至备份目录（例如 `~/.hermes/backups/launchd-disabled/`），防止下次开机自动拉起。

### 重大坑点：打开 `Hermes.app` 桌面端会暗中重生隐藏网关！

在实测中发现：即使卸载了 `ai.hermes.gateway`，只要打开 `Hermes.app` 桌面应用，它可能会通过 macOS Service Management 自动注册并启动一个隐藏的托管服务（名称类似 `com.nousresearch.hermes.runtime.<hash>`），在后台悄悄连上你的飞书长连接和微信轮询并抢走消息！

排查与清理方法：

```sh
# 1. 检查所有含 hermes 的进程与 launchd 任务
ps aux | grep -i hermes
launchctl list | grep -i hermes

# 2. 若发现 com.nousresearch.hermes.runtime.*，彻底退出 Hermes.app 并 bootout
osascript -e 'tell application "Hermes" to quit'
launchctl bootout "gui/$(id -u)/com.nousresearch.hermes.runtime.<你的实际后缀>"

# 3. 清理后重新同步一次微信最新游标（防止旧进程推进过游标）
node bridge/bin/agy-im.mjs import-hermes --skip-validate
```

确认无任何 Hermes 进程运行后，再启用 Antigravity 的 `agy-im-bridge` Sidecar。

## 3. 个人背景与记忆迁移建议

如果你之前在 `~/.hermes/memories/`（如 `MEMORY.md`、`USER.md`）或自定义技能里积累了长期背景，建议按 **三层按需抗压缩结构** 整理进 Antigravity 入口项目，而不要一次性塞进 `SessionStart` 钩子：

1. **最核心的 3–5 条稳定画像与沟通铁律** → 精炼写入入口项目根目录 `GEMINI.md`（仅在含 `[IM 入口会话]` 时生效）。
2. **细分领域的专业判断标准** → 放入 `.agents/rules/butler-domain.md`（设置 `trigger: model_decision` 按需触发）。
3. **详细的长期背景、过往偏好与常用项目表** → 分别放入 `.agents/butler/MEMORY.md` 与 `.agents/butler/PROJECTS.md`，由模型按需 `read_file` / `edit_file` 实时维护。
4. **常用个人技能** → 迁移为 Antigravity 标准的 `.agents/skills/<skill-name>/SKILL.md`。

## 4. 复用 Hermes 专属 Chrome Profile（保留已登录站点状态）

如果你之前在 Hermes 中使用过独立持久化 Chrome 目录 `~/.hermes/chrome-debug`，可以排除可重建缓存与锁文件后复制一份给 Antigravity 的 `chrome-devtools-mcp` 使用（不改动原 `~/.hermes` 备份，且继续与日常主 Chrome 隔离）：

```sh
mkdir -p ~/.gemini/chrome-agent-profile && chmod 700 ~/.gemini/chrome-agent-profile
rsync -a \
  --exclude='SingletonLock' --exclude='SingletonSocket' --exclude='SingletonCookie' \
  --exclude='Default/Cache' --exclude='Default/Code Cache' --exclude='Default/GPUCache' \
  --exclude='GrShaderCache' --exclude='ShaderCache' --exclude='Crashpad' \
  ~/.hermes/chrome-debug/ ~/.gemini/chrome-agent-profile/
```

随后按 [references/antigravity.md](antigravity.md) 第 10 节在 `~/.gemini/config/mcp_config.json` 中指向 `~/.gemini/chrome-agent-profile` 即可。

## 5. 兼容主动推送命令（替代 `hermes send`，且实时同步进入口会话）

如果你的定时脚本曾使用 `hermes send --to feishu:<id> --file report.md --json` 主动向手机发通知，可直接替换为：

```sh
node <入口项目>/bridge/bin/agy-im.mjs send --to feishu:<chat_id> --file report.md --title "每日简报" --json
# 或发往默认主通道：
node <入口项目>/bridge/bin/agy-im.mjs send --to feishu:home --text "定时任务已完成"
node <入口项目>/bridge/bin/agy-im.mjs send --to weixin:home --text "定时任务已完成"
```

- 默认会自动同步到对应的 Antigravity 入口会话时间线（便于后续追问，且绝不回发飞书/微信）；纯心跳告警可加 `--no-sync` 跳过同步；
- 注意 Python 等外部脚本校验返回 JSON 时请用 `json.loads(...)["success"] is True`，不要硬匹配带空格的字符串 `'"success": true'`（Node 的 `JSON.stringify` 输出紧凑 JSON `{"success":true,...}`）。
