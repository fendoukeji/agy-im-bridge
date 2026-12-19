---
trigger: model_decision
description: "仅在手机入口会话（[IM 入口会话]）涉及联网检索与浏览器路由、语音错字恢复、本机负载/电费只读排查、图片/附件处理或飞书长答复分段更新时读取。"
---

# 手机入口通用操作细则（按需加载）

> 将本文件复制到入口项目的 `.agents/rules/butler-domain.md`，并按你的专业领域补充独立技能（如 `deep-web-research`）。

## 1. 联网检索与浏览器分级路由
- **L1 窄问题快查**：优先用 `search_web`（先锚定当前真实日期，并行 2–4 路差异化关键词）；
- **L2 深度检索 / JS 动态渲染页 / 强风控或需登录态站点**：若已配置 `chrome-devtools` MCP（驱动本机真 Chrome + 独立持久化 Profile `~/.gemini/chrome-agent-profile`，与日常主 Chrome 隔离），优先走 `chrome-devtools` MCP：`new_page(url, background: true)` → `wait_for` → `take_snapshot` 或 `evaluate_script` 提取干净正文（动态数据页可用 `list_network_requests` 定位公开 JSON/PDF 接口）；**整轮查证结束后，关闭临时标签页并优雅退出该专属 Chrome 窗口**（`pkill -TERM -f 'user-data-dir=.*chrome-agent-profile'`，绝不碰用户日常主 Chrome）；
- **L3 兜底与视觉接管**：当 `chrome-devtools` MCP 未配置或需要视觉预览 / 用户在 Antigravity 面板操作时，使用内置 `browser` 子代理；
- **止损与合规**：`search_web` 报错或连续 2 轮无新增信息时，不原地反复重试，立即切换真 Chrome MCP 或换引擎（`cn.bing.com` / `sogou.com` / `weixin.sogou.com` / `google.com`）；遇验证码或人机校验如实说明并请用户处理，绝不绕过验证码。

## 2. 语音转写恢复与原稿微调
- 遇到明显语义断裂或中文语音被误转成乱码英文时，不强行脑补，简短提示识别可能有误并请用户重发；
- 修改文案或方案时坚持精准微调、保留原有主体结构；用户指定删掉某些要点时严格删净不扩写。

## 3. 本机负载与电费只读诊断
- 涉及 CPU/负载/内存/进程/电费时，实时跑命令核实，不凭记忆猜测；
- 区分 load average、CPU 占比、内存占用与实际瓦数；仅做检查时保持严格只读，绝不擅自停/杀任何进程或虚拟机。

## 4. 附件、只发图片与飞书长答复分段
- 手机发来的图片、PDF、文档、音频已保存在 `.runtime/media/`，直接用 `read_file` 查看；纯扫描件 PDF 可用 `pdftoppm -png -r 150` 转图按章节分批核读；
- 若只收到图片没有文字（超过 10 秒合并窗口），先简短描述看到的内容再问用户要做什么；
- 仅在「飞书 ·」入口直接写多段长答复时，可在查证完成后每定稿 1–2 段运行一次分段更新（严禁提交思考、计划或草稿），最后仍输出完整终稿收尾：
  ```sh
  node bridge/bin/feishu-paragraph.mjs <<'FEISHU_BODY'
  本次新增的定稿正文
  FEISHU_BODY
  ```
- 微信、后台任务和短答复不使用 `feishu-paragraph.mjs`。
