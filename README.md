# SumiMail 墨邮

Preact 工作台与单体 Cloudflare Worker 共用同一站点。Worker 提供 HTTP API、Email Routing 收信、Cron 清理及可选的 InboxHub 实时推送。

## 本地验证

```powershell
npm ci
npm run check
npm test
npm run build
npm run dev:seed
```

在浏览器打开 http://127.0.0.1:8787，使用 holi / sumimail-local-demo 登录。种子库独立保存在 .wrangler/seed-state，提供 40 个邮箱、永久箱与验证码邮件。运行 npm run dev:seed -- --do 可启用本地 InboxHub，默认使用 ETag。npm run build 先生成 public/，再执行 Wrangler 干跑。

使用自己的本地 D1 时，执行 npx wrangler d1 migrations apply DB --local --config wrangler.example.jsonc，导入本地账号并设置 .dev.vars 后运行 npm run dev。AUTH_SECRET 必须与旧 MoeMail 的密码盐相同。SESSION_SECRET 使用至少 32 个字符的独立随机值。HTTP 开发 Cookie 仅用于 localhost 和 127.0.0.1。

## GitHub OAuth 迁移

Worker 使用旧 MoeMail 的 OAuth App 配置。

| 环境变量 | 用途 |
| --- | --- |
| AUTH_GITHUB_ID | GitHub OAuth App 的 Client ID |
| AUTH_GITHUB_SECRET | 同一 OAuth App 的 Client Secret，使用 Worker Secret 或本地 .dev.vars 设置 |
| ALLOW_GITHUB_SIGNUP | 可选。仅字符串 true 允许陌生 GitHub 账号注册，默认关闭。管理中心保存的 KV 设置优先 |
| SESSION_SECRET | 签署 OAuth state 和墨邮会话，使用至少 32 个字符的独立随机值 |

OAuth App 的 Authorization callback URL 使用站点原本的 HTTPS 域名和 /api/auth/callback/github 路径。原域名不变时可沿用旧回调配置。更换域名或用独立的本地测试 App 时，按新站点的协议、主机、端口和同一路径设置回调。

GitHub 登录先按旧 account 表的 provider 和 providerAccountId 查找原账号，直接继承 user.id、邮箱和角色，支持 password 与 username 均为空的用户。缺少关联时，Worker 使用经 GitHub 验证的邮箱匹配旧用户并补写关联。已绑定其他 GitHub ID 的用户保留现有关联。启用注册时，新账号、关联和默认角色在同一个 D1 事务中写入。此功能复用现有表结构。

## D1 迁移

- 空库按顺序应用 `0000_base_moemail_schema.sql`、`0001_sumimail_compat.sql` 和 `0002_sumimail_v2_features.sql`。
- 已有 MoeMail 库应用 `0001` 和 `0002` 增量迁移。切换前在数据库副本上核对旧库已到 Drizzle 0018。生产配置使用 `migrations/000[1-9]_*.sql`，排除空库基线 `0000`，由 Wrangler 记录已执行迁移。若曾手工应用 `0001`，先核对生产迁移记录与实际表结构，再启用自动迁移。
- 墨邮继续读取原 D1 表和 KV 配置。API Key 的 expiry 使用旧库 Unix 秒，邮箱、邮件和分享使用旧库毫秒。新 Key 延续 mk_ 前缀，数据库仅保存带 sha256: 标记的摘要。

## HTTP API

| 操作 | 请求 | 响应 |
| --- | --- | --- |
| 建箱 | POST /api/emails/generate，提交 {name, expiryTime, domain} | {id, email} |
| 邮箱与邮件 | GET /api/emails、/api/emails/:id、/api/emails/:id/meta、/api/emails/:id/:messageId | 保留旧游标与字段格式。邮箱列表可用 limit=1–300 |
| 分享 | POST 或 GET /api/emails/:id/share，DELETE /api/emails/:id/share/:shareId，GET /api/shared/:token | 创建返回 201 和分享记录。支持单邮件分享及旧公开分享的列表和详情路由 |
| 新增、轮换、吊销密钥 | POST /api/api-keys、/api/api-keys/:id/rotate、/api/api-keys/:id/revoke | 登录会话管理密钥。首次创建和轮换时返回明文 Key |
| 聚合收件 | GET /api/v2/feed，支持 domain、emailId、unread、cursor、limit | {messages, nextCursor, total} |
| 会话启动 | GET /api/auth/session | 访客获得公开 Turnstile 配置，已登录用户获得账号、实时模式、域名及配额 |
| 邮箱索引 | GET /api/v2/mailboxes | {mailboxes}，最多 500 个未过期邮箱，含未读数、永久标记与最近验证码，支持 ETag |
| 变更已读状态 | PATCH /api/v2/emails/:emailId/messages/:messageId/read，提交 {isRead} | {success} |
| 取码 | GET /api/v2/otp/:emailId 或 /api/v2/emails/:emailId/wait?timeout=25&after=0 | {otp, verifyLink, from, receivedAt}。时间为 Unix 毫秒，无匹配时字段为 null |
| 批量建箱 | POST /api/v2/emails/batch，提交 {emails: [{name, expiryTime, domain}]} | {emails: [{id, email}]}。每次 1–50 项并原子执行 |
| 批量删除 | POST /api/v2/emails/batch-delete，提交 {ids, forcePermanent?} | {deletedIds, protectedIds}。设为 forcePermanent: true 才能通过批量接口删除永久箱 |
| 实时通知 | GET /api/v2/ws，发起 WebSocket 升级 | 事件含 emailId、messageId、receivedAt、hasOtp。客户端以取码接口读取正文数据 |
| 安全统计 | GET /api/v2/security/stats | 皇帝会话查看当前 Worker isolate 的扫描与限流计数 |
| 历史搜索与单箱列表 | GET /api/v2/search?q=…、GET /api/emails/:id?view=feed | 收件摘要与分页游标。单箱列表支持 ETag |
| 批量已读与邮箱属性 | POST /api/v2/feed/mark-all-read、PATCH /api/v2/emails/:id | 标记名下活跃箱的收信、更新备注和延期或转永久 |
| 账号与管理 | POST /api/v2/account/password、/api/v2/admin/users、/api/v2/admin/overview、/api/v2/admin/cleanup | 自助设密使用登录会话，站点管理要求 emperor |

Webhook 沿用 /api/webhook 和 /api/webhook/test 的请求结构及 new_message 通知格式。回调限用公共 HTTPS 域名，禁止重定向。设置签名后，接收方用原始 JSON 请求体和共享密钥计算 HMAC-SHA256，将小写十六进制结果与 `X-SumiMail-Signature` 中 `sha256=` 后的值作恒时比较。Telegram 只向配置的 Chat ID 推送新收到的验证码。签名密钥和 Bot Token 只在保存请求中提交。

管理中心可设置注册开关、默认有效期和公告。账号密码公开注册默认关闭，启用 Turnstile 时注册和登录都校验挑战。管理中心修改密码或角色后，原会话需要重新登录，自助改密会为当前浏览器换发会话。

如需跨实例分析，可在 Wrangler 中绑定 `analytics_engine_datasets: [{"binding":"SECURITY_LOG","dataset":"sumimail_security"}]`，记录扫描类别、状态码和哈希化 IP 网段。

`.github/workflows/deploy.yml` 对 `v*` 标签和手动触发执行检查、测试和资源构建。配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID` 两个 Actions Secrets 后，工作流使用生产配置应用增量迁移并发布。

## 运行边界

- REALTIME_MODE=etag 使用带 30 秒有效期的 ETag，版本一致时在认证缓存命中后直接返回 304。KV 跨地点传播期间，客户端可能在签发窗口内读到旧版本。切换收信入口时，同步切换 Email Routing，让每次新写入都能发布版本。
- REALTIME_MODE=do 启用 InboxHub 的 WebSocket Hibernation 和最长 25 秒等待。etag 模式最多短等 750 毫秒后再查一次 D1，WebSocket 端点返回 503。
- API Key 轮换立即更新 D1，主动清理当前地点缓存和实时连接，跨地点认证缓存最长 30 秒。会话令牌有效期八小时，轮换 SESSION_SECRET 会使旧会话失效。Webhook 投递为一次尽力发送，单次 5 秒超时。
- 限流和安全统计以 Worker isolate 为单位。收信限制为 4 MiB，正文和 HTML 各保存前 120,000 字符。Cron 每 15 分钟清理最多 100 个过期邮箱。验收应使用真实流量和 Cloudflare 日志核对 CPU 目标与配额。
