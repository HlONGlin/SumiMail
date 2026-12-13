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

- 空库按顺序应用 `0000` 至 `0004_sumimail_antispam_tg.sql`。已运行 Phase 5 的 SumiMail 库应用 `0004`。
- 从 MoeMail Drizzle 0018 迁移时，先在数据库副本上验证 `0001` 至 `0004`。生产配置使用 `migrations/000[1-9]_*.sql`，由 Wrangler 记录已执行的增量迁移。若旧库已应用 MoeMail Drizzle 0019，收藏、置顶和回收站列与 `0003` 重叠，应先在副本核对迁移历史与实际列，再制定数据迁移。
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

Webhook 沿用 /api/webhook 和 /api/webhook/test 的请求结构及 new_message 通知格式。回调限用公共 HTTPS 域名，禁止重定向。设置签名后，接收方用原始 JSON 请求体和共享密钥计算 HMAC-SHA256，将小写十六进制结果与 `X-SumiMail-Signature` 中 `sha256=` 后的值作恒时比较。签名密钥和 Bot Token 只在保存请求中提交。

### 反垃圾与 Telegram 双向控制台

管理中心的「反垃圾规则」支持精确发件人、精确域名和主题关键词。个人与全站规则合并判断，白名单优先。配置主题白名单时，候选黑名单邮件需要先读取主题。已缓存的发件人或域名拦截只查询一次 D1 确认收件箱，命中次数在后台更新。变更会刷新 KV 与当前实例缓存，跨地区传播取决于 KV。勾选清理旧信时，匹配邮件移入当前账号的回收站。

在「通知推送」保存 Bot Token 和 Chat ID，选择智能、仅验证码、全部或暂停。开启推送后，白名单邮件会通过智能和仅验证码模式。管理员可另选安全盾异常告警。使用 HTTPS 站点激活双向 Webhook，并在 Telegram 私聊发送 `/start`。建议使用专用 Bot 和私聊 Chat ID。群组的成员可操作绑到该群的 SumiMail 账号。激活会替换该 Bot 的现有 Webhook。更换 Bot Token 或 Chat ID 前，先停用双向 Webhook。命令菜单列出邮箱、回收站与反垃圾操作，运维命令由 Worker 实时校验角色。

管理中心可设置注册开关、默认有效期和公告。账号密码公开注册默认关闭，启用 Turnstile 时注册和登录都校验挑战。管理中心修改密码或角色后，原会话需要重新登录，自助改密会为当前浏览器换发会话。

如需跨实例分析，可在 Wrangler 中绑定 `analytics_engine_datasets: [{"binding":"SECURITY_LOG","dataset":"sumimail_security"}]`，记录扫描类别、状态码和哈希化 IP 网段。

`.github/workflows/deploy.yml` 对 `v*` 标签和手动触发执行检查、测试和资源构建。配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID` 两个 Actions Secrets 后，工作流使用生产配置应用增量迁移并发布。

## Python 客户端

客户端使用 Python 3.8+ 标准库，向标准输出写 JSON。默认站点为 `https://115611.xyz`。密钥读取 `SUMIMAIL_API_KEY`，兼容 `MOEMAIL_API_KEY`。本地验证可从管理中心创建测试密钥后在 PowerShell 运行以下命令。

```powershell
$env:SUMIMAIL_URL = 'http://127.0.0.1:8787'
python clients/sumimail.py create --domain '<已启用域名>' --expiry 1h
python clients/sumimail.py batch 10 --domain '<已启用域名>' --prefix demo
python clients/sumimail.py wait '<邮箱 ID>' --timeout 60 --after 0
python clients/sumimail.py otp '<邮箱 ID>'
python clients/sumimail.py feed
python clients/sumimail.py list
python clients/sumimail.py delete '<邮箱 ID>'
python -m unittest discover -s test -p 'test_sumimail_client.py'
```

在触发验证码邮件前记录 Unix 毫秒值并传给 `--after`，即可只取新验证码。`wait` 优先长请求，在 ETag 模式或长等待暂不可用时回退短查询。超时退出码为 4。`delete` 默认保护永久箱和收藏箱，报告受保护的 ID 并退出 3。`--force-protected` 可显式删除受保护的邮箱，旧参数 `--force-permanent` 继续有效。API 或网络失败写入标准错误，退出码为 1。

## 回收站、邮箱管理和原文

删除邮件默认移入回收站，最长保留 7 天。删除邮箱或到期清理会级联删除该邮箱的邮件。工作台提示中的撤销按钮保留 10 秒。邮箱分享和取码在软删除后排除该信，恢复后可重新读取。批量删除保护收藏和永久邮箱。自动清理空箱会同时检查回收站内是否仍有该箱的邮件。

在 Wrangler 配置中可选用私有 R2 Bucket，绑定名为 `MAIL_ASSETS`。示例配置包含启用方式。Worker 保存最大 4 MiB 的原始邮件和前 8 个附件位置中不超过 2 MiB 的附件。下载使用登录会话或有权读取该邮箱的 API Key。旧邮件或无存储绑定时，`.eml` 由 D1 的正文和基本邮件头重建。Cron 批量删除资产后才移除队列记录。若需停用 R2，请先清理队列并保留存量文件所需的备份。

```powershell
python clients/sumimail.py extend '<邮箱 ID>' --expiry 1d
python clients/sumimail.py favorite '<邮箱 ID>'
python clients/sumimail.py trash
python clients/sumimail.py restore '<邮件 ID>'
python clients/sumimail.py download-eml '<邮箱 ID>' '<邮件 ID>' -o 'message.eml'
```

## 生产切换与回滚

1. 保存 MoeMail 的部署版本、站点域名绑定和 Email Routing Catch-all 当前目标。确认生产配置的 D1、KV、Worker 名称和 `AUTH_GITHUB_ID` 均对应原站点。导出 D1 到安全位置，在副本上验证迁移与 GitHub 旧账号继承。备份可能包含邮件和旧明文密钥，按生产数据保管。

   ```powershell
   npx wrangler d1 export DB --remote --config wrangler.production.jsonc --output moemail-pre-cutover.sql
   npx wrangler d1 migrations list DB --remote --config wrangler.production.jsonc
   npx wrangler d1 execute DB --remote --config wrangler.production.jsonc --command "PRAGMA table_info(message); PRAGMA table_info(email); PRAGMA table_info(user); SELECT name FROM sqlite_master WHERE type='table' AND name='user_notification';"
   ```

2. 将迁移状态与表结构逐项核对。`0001` 增加 OTP、验证链接、已读列和查询索引。`0002` 增加邮箱备注、附件元数据、用户会话版本及通知设置。`0003` 增加邮箱管理、回收站以及 R2 清理队列与触发器。若迁移记录与列状态不符，先在副本查明原因。应用生产配置中尚未执行的增量迁移，再配置密钥。`AUTH_SECRET` 沿用 MoeMail 原值。`SESSION_SECRET` 使用至少 32 个字符的独立随机值。GitHub 保留原 OAuth App 与 `/api/auth/callback/github` 回调。

   ```powershell
   npm run build
   npx wrangler d1 migrations apply DB --remote --config wrangler.production.jsonc
   npx wrangler d1 migrations list DB --remote --config wrangler.production.jsonc
   npx wrangler secret put AUTH_SECRET --config wrangler.production.jsonc
   npx wrangler secret put SESSION_SECRET --config wrangler.production.jsonc
   npx wrangler secret put AUTH_GITHUB_SECRET --config wrangler.production.jsonc
   npx wrangler deploy --config wrangler.production.jsonc
   ```

3. 在 Cloudflare 收件域名下打开 **Email Routing → Routing rules → Catch-all address**，将操作设为 **Send to a Worker** 并选择 `sumimail`。仅切换本次确认的收件域名，`975000.xyz` 保持现状。用旧 GitHub 账号核对权限和历史箱，向临时箱发送测试信并确认 OTP、分享和 API。验收后在 **设置与管理中心 → API 密钥** 轮换名为 `sad` 的旧密钥，将新值更新到调用方，再验证旧值返回 401。若旧 Worker 只识别明文密钥，提前备妥回滚时可用的独立密钥。

4. 若需回滚，先恢复 Catch-all 原目标，再恢复原站点路由或 MoeMail 部署。同一 Worker 内的版本可用 `npx wrangler rollback <原版本ID> --config wrangler.production.jsonc`。保留 D1 增量结构和切换后的写入。若发生数据损坏，将切换前的备份恢复到独立数据库，核对切换后的新增邮件及写入后再决定是否切换绑定。用预留的有效密钥复查旧站点。

## 运行边界

- `npm run build` 对示例和生产配置分别执行 Wrangler 干跑，输出到 `dist/example` 和 `dist/production`。
- 站点配置冷读取使用 `SUMIMAIL_CONFIG_V1` 和独立的 `EMAIL_DOMAINS`，热读取经 5 秒 isolate 缓存和 30 秒边缘缓存。直接在 KV 控制台修改域名后，缓存到期才会重读，跨地区仍遵循 KV 的传播时间。其他聚合字段通过管理中心更新，并同步写旧键。
- OTP 缓存命中时跳过邮箱和邮件查询，API Key 鉴权缓存也命中时整个请求为 0 次 D1。普通会话以及冷 API Key 仍执行独立的鉴权检查。OTP 条目与邮箱所有者、有效期和删除版本绑定，读取走 KV 的最终一致性。

- REALTIME_MODE=etag 使用带 30 秒有效期的 ETag，版本一致时在认证缓存命中后直接返回 304。KV 跨地点传播期间，客户端可能在签发窗口内读到旧版本。切换收信入口时，同步切换 Email Routing，让每次新写入都能发布版本。
- REALTIME_MODE=do 启用 InboxHub 的 WebSocket Hibernation 和最长 25 秒等待。etag 模式最多短等 750 毫秒后再查一次 D1，WebSocket 端点返回 503。
- API Key 轮换立即更新 D1，主动清理当前地点缓存和实时连接，跨地点认证缓存最长 30 秒。会话令牌有效期八小时，轮换 SESSION_SECRET 会使旧会话失效。Webhook 投递为一次尽力发送，单次 5 秒超时。
- 限流和安全统计以 Worker isolate 为单位。收信限制为 4 MiB，正文和 HTML 各保存前 120,000 字符。Cron 每 15 分钟清理最多 100 个过期邮箱。验收应使用真实流量和 Cloudflare 日志核对 CPU 目标与配额。
