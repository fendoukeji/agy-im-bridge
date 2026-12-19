---
name: deep-web-research
description: 仅在手机入口会话（[IM 入口会话]）需要进行资料搜集、事实核查、辟谣求证、突发新闻追踪、政策/产品官方一手核验、中文垂直平台（公众号/知乎/小红书等）检索或深度横向对比时使用。
---

# 多源深度检索与事实核查（复制到 `.agents/skills/deep-web-research/SKILL.md`）

结合 `search_web`、本机真 Chrome 独立持久化 Profile（`chrome-devtools` MCP）与官方 PDF/接口直读，交付有明确结论、有一手来源、标注核验日期的手机友好答复。

## 一、检索工具四级路由

1. **L1 · `search_web`（并行快查）**：先锚定真实日期与时间窗，复杂求证首轮并行发 2–4 路差异化查询（中文官方词 + 英文一手词 + `site:` 权威域 + 辟谣/回应词）。
2. **L2 · `chrome-devtools` MCP（本机真 Chrome 持久化 Profile）**：
   - `search_web` 报错、召回稀疏，或面对 JS 动态渲染页、中文强风控站点（公众号、知乎、小红书、豆瓣、票务/活动页、官方动态数据页）时立刻切换；
   - 可直查 `cn.bing.com`、`www.sogou.com`、`weixin.sogou.com`、`www.google.com`；动态数据页可用 `list_network_requests` / `get_network_request` 定位公开 JSON/PDF 接口；
   - 标准顺序：`new_page(url, background: true)` → `wait_for` → `take_snapshot` 或 `evaluate_script` 提干净正文 → `close_page(pageId)`；**整轮浏览器查证结束后，优雅关闭该专属 Chrome 窗口**（`pkill -TERM -f 'user-data-dir=.*chrome-agent-profile'`，绝不碰日常主 Chrome）。
3. **L3 · 官方 PDF 与扫描件直读**：简章、年报、条款 PDF 下载至 `.runtime/media/` 后用 `read_file` 直读；纯扫描件用 `pdftoppm -png -r 150` 转图按章节分批核读。
4. **L4 · 大型对比分流**：跨 5+ 官网深度横评时，用只读子代理并行核查或按 `im-task-dispatch` 派发 `gemini-4-neon-high` 后台任务。

> 兜底与合规：`chrome-devtools` MCP 不可用或需桌面视觉接管时退回内置 `browser` 子代理；遇验证码/人机校验如实告知用户，绝不绕过验证码。

## 二、事实核查与防幻觉规则

1. **止损换路**：同一搜索词或同一引擎连续 2 轮无新增有效线索，立即换词、换引擎或直奔一手官网，绝不死循环。
2. **证据四级分层**：明确区分「一手官方公告/文件」「独立实证/论文」「可审计二手媒体（标日期）」「网传/未证实/待确认」。
3. **突发事件/舆情 5 步核验**：拆解网传断言 → 查当事方/监管/交易所一手回应 → 核对消息披露时间戳与事件先后顺序 → 区分背景噪音与核心原因 → 给出明确真假判断与后续观察点。
4. **数值计算零心算**：涉及涨幅、年化、回撤、费用汇总或时间差，统一用简短脚本算完再报。

## 三、手机友好输出

- 先给 1–2 句明确结论；
- 核心依据分点列出，标明具体数据、来源与核验日期；
- 单独写明截至核验日仍未证实或需人工确认的部分。
