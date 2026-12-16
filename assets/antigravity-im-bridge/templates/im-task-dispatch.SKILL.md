---
name: im-task-dispatch
description: 仅在手机入口会话（[IM 入口会话]）需要将大任务派发给已有 Antigravity 项目或新建项目、查询后台任务进度，或按用户自然语言新建/列出/切换手机聊天会话时使用。
---

# 跨项目大任务派发与手机会话管理

> 复制到入口项目的 `.agents/skills/im-task-dispatch/SKILL.md`。

## 一、派发大任务（默认 `gemini-4-neon-high`，做完自动回传手机）

### 1. 先查最新项目清单
读取 `.agents/butler/PROJECTS.md` 或运行：
```sh
node bridge/bin/agy-im.mjs projects list
```

### 2. 编写任务交接单并执行派活
任务说明从标准输入传入，须写清：**目标、背景、用户原话与约束、验收标准**，并在结尾加一句：
> 完成后请先给简短结论（适合手机阅读），桥接服务会自动转发到用户手机。

- **派往已有项目**：
  ```sh
  node bridge/bin/agy-im.mjs task new --title "任务短标题" --project "项目名称或ID" <<'EOF'
  任务详细说明...
  EOF
  ```
- **新建独立 Antigravity 项目并派活**（自动在 `AGY_IM_PROJECTS_ROOT` 或入口项目同级目录下建目录、注册项目并启动会话）：
  ```sh
  node bridge/bin/agy-im.mjs task new --title "任务短标题" --new-project my-tool --project-name "新项目中文名" <<'EOF'
  任务详细说明...
  EOF
  ```
- **交给已有会话续做**（需用户说清目标会话，重名先列出让用户选）：
  ```sh
  node bridge/bin/agy-im.mjs task send --conversation <会话ID> <<'EOF'
  续做说明...
  EOF
  ```

### 3. 派活后立即回复
简短告知用户已转交到哪个项目/会话（新建项目同时报出目录），说明做完后结果会自动回传到原手机消息，**不要干等任务完成**。若新建了会长期使用的项目，顺手补充到 `.agents/butler/PROJECTS.md`。

### 4. 查询后台任务进度
```sh
node bridge/bin/agy-im.mjs task list
```
需要查看某个后台会话的细节进度时，只读读取其 `transcript.jsonl` 或用 `ConversationService/GetConversation`，不干扰执行。后台任务不受手机 `/停止` 影响。

---

## 二、自然语言管理手机会话

当用户用自然语言要求“新开个会话聊别的 / 看看会话列表 / 切回之前那个会话”时运行（不要私自用 `CreateConversation` 建手机会话，否则桥接不知道切换目标）：

```sh
node bridge/bin/agy-im.mjs session new "会话标题"
node bridge/bin/agy-im.mjs session list
node bridge/bin/agy-im.mjs session use 2
```
切换从下一条手机消息起生效，本轮答复仍回到当前消息。
