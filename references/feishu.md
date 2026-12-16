# 飞书机器人接入与收发参考

参考实现使用官方 Node SDK `@larksuiteoapi/node-sdk` 1.77.0，收发细节参考了 [wan7up/im-agent-bridge](https://github.com/wan7up/im-agent-bridge)、Hermes Agent 飞书适配器与飞书官方 OpenClaw 插件。

## 1. 扫码自动建机器人（最快捷）

与 `@larksuite/openclaw-lark-tools` 使用同一官方注册接口，扫码后自动创建个人应用且扫码人自动成为主人：

1. `POST https://accounts.feishu.cn/oauth/v1/app/registration`（表单编码 `action=init`），确认 `supported_auth_methods` 包含 `client_secret`。
2. 同地址发送 `action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id`，获取 `device_code`、`verification_uri_complete`、`interval` 与 `expire_in`（约 10 分钟）。
3. 给 `verification_uri_complete` 附加 `from=onboard` 生成二维码（权限 `0600`，用完或退出立刻删除）。
4. 按 `interval` 轮询 `action=poll`：
   - `authorization_pending` 继续等待；`slow_down` 将间隔增加 5 秒；`access_denied` 中止；`expired_token` 自动换码。
   - 若 `user_info.tenant_brand === "lark"`，自动切换至国际版域名 `accounts.larksuite.com` / `open.larksuite.com`。
   - 成功后拿到 `client_id`、`client_secret` 和 `user_info.open_id`，校验通过后将密钥写入 macOS 钥匙串（服务名 `agy-im-bridge.feishu`），`open_id` 写入主人白名单；若未返回 `open_id` 则自动生成 30 分钟一次性 6 位配对码。
5. **权限收敛提醒**：扫码自动创建的应用默认权限偏宽，建议接入后到飞书开放平台移除不需要的文档/日历/多维表格等权限。

## 2. 手动建应用接入

扫码不可用时，在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用：

1. 开启**机器人**能力。
2. 在「事件与回调」选择**使用长连接接收事件**（无需公网域名），订阅 `im.message.receive_v1`。
3. 开通权限：
   - 必需：读取用户发给机器人的单聊消息（`im:message.p2p_msg:readonly`）、以应用身份发消息（`im:message:send_as_bot`）。
   - 推荐：获取消息中的资源文件（`im:resource`，用于下载图片/文件/音频）、读取消息内容（用于引用和合并转发）、消息表情回复（用于处理中 `Typing` 与失败 `CrossMark` 标记）。
4. 发布应用版本使其生效。
5. 运行 `node bridge/bin/agy-im.mjs feishu setup --app-id cli_xxxxxxxx`，在隐藏提示符中输入 App Secret（绝不入命令行参数），随后把终端打印的 6 位配对码在飞书里发给机器人完成主人绑定。

## 3. 收消息与事件去重

- 使用 `WSClient`（`autoReconnect: true`）建立长连接，经 `EventDispatcher` 监听 `im.message.receive_v1`。
- **3 秒确认铁律**：回调内仅做白名单/类型初检与同步 SQLite 落库后立刻返回，下载附件、读取引用与投递模型全部异步进行。
- 为常见伴随事件注册空处理器，避免 SDK 刷屏告警：
  - `im.message.message_read_v1`
  - `im.message.reaction.created_v1` / `im.message.reaction.deleted_v1`
  - `im.message.recalled_v1`
  - `im.chat.access_event.bot_p2p_chat_entered_v1`
  - `im.chat.member.bot.added_v1` / `im.chat.member.bot.deleted_v1`
- 启动时调用 `GET /open-apis/bot/v3/info` 记录机器人自身 `open_id`，过滤机器人自身发出的消息。
- 严格校验 `app_id`、`chat_type === "p2p"`、`sender_type === "user"`，按 `message_id` 去重，发出超过 30 分钟的断线补推旧消息拒绝执行并礼貌说明。

## 4. 消息内容、附件与合并规则

- 按 `message_type` 解析 JSON `content`：`text` 还原 `@` 提及；`post` 富文本提取文本与内嵌图片/视频；`image`/`file`/`audio`/`media` 记为附件；`merge_forward` 通过 `GET /open-apis/im/v1/messages/<message_id>` 展开；卡片/位置/名片等转为简洁文字描述。
- 附件通过 `im.messageResource.get` 下载至 `<入口项目>/.runtime/media/YYYY-MM-DD/`（单文件上限 30 MB），确保 Antigravity 沙箱内 `read_file` 零弹窗直读。
- 带 `parent_id` 时拉取被引用消息内容附加到正文后。
- **纯图片合并窗口**：手机端飞书发图常无法同时附文字，因此仅含图片的消息先暂存 10 秒（连发多图从最后一张算起，上限 1 分钟），期间收到文字则合并为同一轮投递；文字、文件、语音、视频和合并转发不等待。
- 无附件的单行富文本同样识别斜杠命令（兼容飞书输入框把 `/状态` 等渲染为代码块样式的场景）。

## 5. 回复、分段流式编辑与连接守护

- 回复使用 `im.message.reply` 挂到原消息下，带最长 50 字符的去重 `uuid`。若原消息已撤回/删除（错误码 `230011` / `231003`），自动改用 `im.message.create` 发到 `chat_id`。
- 含 Markdown 时发 `post`（`tag: "md"`），并将围栏代码块拆分为独立的 `md` 元素（否则飞书会吞掉代码块后的内容）；若 `post` 被拒则降级为去格式纯文本。长答复按 4000 字分段，切在代码块内时自动补全围栏标记。
- **边写边更新**：长答复场景下，入口会话可每定稿 1–2 段通过 `node bridge/bin/feishu-paragraph.mjs` 提交已定稿段落；桥接服务先发首段，再以至少 1.5 秒间隔调用 `im.message.update` 更新同一条回复（上限 17 次），最后用完整终稿收尾。
- **表情反馈**：处理中给原消息加 `Typing` 表情，完成后移除；失败/中断时在成功移除 `Typing` 后加 `CrossMark`。
- **单连接锁与巡检**：通过 `.runtime/locks/feishu-<appId>.lock` 保证单进程连接；每 30 秒巡检连接状态，不健康满 3 分钟自动断开重建。
