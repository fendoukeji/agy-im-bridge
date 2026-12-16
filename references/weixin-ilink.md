# 微信 ClawBot（iLink）协议与实现参考

参考实现位于 [assets/antigravity-im-bridge/src/weixin.mjs](../assets/antigravity-im-bridge/src/weixin.mjs)。协议与实践参考腾讯 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin)、[Hermes Agent](https://github.com/NousResearch/hermes-agent) 的微信适配器与 [wan7up/im-agent-bridge](https://github.com/wan7up/im-agent-bridge)。

## 1. 与飞书的核心差异

| 维度 | 微信 iLink | 飞书 |
| --- | --- | --- |
| 收消息方式 | HTTP 长轮询 `getupdates` + 本地持久游标 | WebSocket 长连接推送 |
| 回复定位 | 发到私聊会话，携带用户最近一条入站消息的 `context_token` | 可直接回复到某条消息下方 |
| 处理中反馈 | `sendtyping` 输入状态 + 每 3 分钟进度提示（**单轮最多 5 次**） | 原消息 `Typing` 表情 + 可编辑消息边写边更新 |
| 编辑已发消息 | 不支持 | 支持 |
| 附件下载 | 走微信 CDN + **AES-128-ECB** 解密 | 开放平台接口直接下载 |
| 群聊 | ClawBot 通常不支持普通微信群 | 支持（本桥接仅限主人私聊） |

## 2. 扫码登录流程

1. `POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3`，请求体 `{"local_token_list": [...]}`，取得 `qrcode` 和 `qrcode_img_content`。
2. 轮询 `GET /ilink/bot/get_qrcode_status?qrcode=<qrcode>`（单次约 35 秒，带 `iLink-App-Id` 与 `iLink-App-ClientVersion`）：
   - `wait` 继续轮询；`scaned` 提示用户在微信点击确认；
   - 含 `need_verifycode` 时要求用户输入微信上显示的校验数字并附带 `verify_code` 续查；
   - `scaned_but_redirect` 时切换到返回的 `redirect_host` 继续轮询；
   - `expired` / `verify_code_blocked` 自动换新码（最多 3 次）；
   - `binded_redirect` 表示该微信已绑定，不重复下发凭据；
   - `confirmed` 返回 `bot_token`、`ilink_bot_id`、`baseurl`、`ilink_user_id`。
3. 凭据存储：`bot_token` 写入 macOS 钥匙串（服务名 `agy-im-bridge.weixin`），扫码人 `ilink_user_id` 自动加入主人白名单。
4. 支持两种触发方式：在飞书里发 `/微信登录`（二维码发回飞书，校验数字直接回飞书），或在电脑终端运行 `node bridge/bin/agy-im.mjs weixin login`。

## 3. 请求头与大整数 ID 防精度丢失

- 通用请求头：`Content-Type: application/json`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`（随机 uint32 十进制字符串再 Base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`。
- 请求体携带 `base_info`（`channel_version` 与 `bot_agent`）。使用 Node 原生 `fetch`（经实测稳定；部分网关会直接断开 Python `urllib` 连接）。
- `message_id`、`msg_id`、`svr_id` 为 uint64，超过 JS 安全整数范围（`2^53 - 1`），`parseIlinkJson` 在 `JSON.parse` 之前先将这些字段的数字包装为字符串。

## 4. 收消息与附件解密

- 长轮询 `POST /ilink/bot/getupdates`，传入上次保存的 `get_updates_buf`；先持久化 `context_token` 与入站消息，再推进游标，防止中途崩溃漏消息。
- 仅处理 `message_type === 1`（用户发出）且不含 `room_id` / `chat_room_id` / `group_id` 的私聊消息；同时按 `message_id` 和「发送者 + 时间 + 正文」做双重去重（兼容 iLink 偶发换 ID 重推同一条消息）。
- `item_list` 类型：`1` 文字、`2` 图片、`3` 语音（优先读取微信自带的 `voice_item.text` 转写文本）、`4` 文件、`5` 视频；`ref_msg` 保留引用摘要。
- 附件下载地址严格校验微信官方 CDN 域名白名单，默认 `<cdnBaseUrl>/download?encrypted_query_param=...`，上限 30 MB，下载后用 **AES-128-ECB**（PKCS7）解密存入 `<入口项目>/.runtime/media/YYYY-MM-DD/`。
- 密钥解析兼容三种格式：`image_item.aeskey`（32 位 hex）、`media.aes_key`（Base64 解出 16 字节原始密钥）或 Base64 解出 32 位 ASCII hex 再转 16 字节。

## 5. 发消息、令牌失效与限流保护

- `POST /ilink/bot/sendmessage` 携带最新 `context_token`，单段上限 2000 字，段间间隔 1 秒，并把已发送段数落库以支持失败后断点续发。发送前清理微信无法渲染的图片标记与五六级标题。
- **输入状态**：通过 `getconfig` 换取 `typing_ticket`（缓存 10 分钟），轮次进行中每 5 秒调一次 `sendtyping`（`status: 1`），结束时发送 `status: 2` 取消。
- **过期令牌降级**：收到 `ret === -2`（`prepare failed` / `unknown error`）或 `-14` 时，先尝试去掉 `context_token` 重发一次；若仍失败再按普通重试退避（上限 8 次），期间用户发来新消息获得新令牌后立刻重试。
- **登录失效（`-14`）**：`getupdates` 返回 `-14` 时暂停该账号轮询 1 小时，并在 `agy-im status` 中明确提示重新扫码。
- **长任务 5 次进度提醒上限保护**：微信无法编辑消息也无表情回应，参考实现在单轮运行超过 3 分钟时每隔 3 分钟发一句「还在处理，已用时 N 分钟」，但**严格限制单轮最多发 5 次**（第 5 次提示“后续不再发送进度提醒，完成后直接发最终结果”），且**一旦某次进度提醒发送失败立刻停发本轮后续提醒**，避免长任务耗尽 iLink 主动消息配额。

## 6. 单进程锁

同一微信机器人由 `.runtime/locks/weixin-<accountId>.lock` 严格限制只允许一个轮询进程持有，避免多进程竞争游标导致漏消息或重复回复。如果已有 Hermes / OpenClaw 在用同一个机器人，请先停掉旧程序再迁移，或单独扫码绑定一个新机器人账号。
