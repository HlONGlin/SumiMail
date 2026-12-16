<div align="center">

# 📮 SumiMail · 墨邮

**单体 Cloudflare Worker 的自托管临时邮箱系统**

Preact 工作台与 Worker 共用同一站点：HTTP API、Email Routing 收信、Cron 清理、Telegram 双向控制台，一次部署全搞定。

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/Storage-D1%20%2B%20KV-F38020)
![Preact](https://img.shields.io/badge/Frontend-Preact-673AB8?logo=preact&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)

</div>

![SumiMail 工作台](docs/screenshot.png)

> 工作台实机界面（本地种子示例数据）：收件瀑布、验证码一键复制、ETag 同步。

---

## ✨ 功能一览

| 模块 | 能力 |
| --- | --- |
| 📬 邮箱 | 临时 / 永久邮箱、批量建箱与删除、收藏、置顶、标签、分组、备注、延期转永久 |
| 📤 发信 | Cloudflare 原生发信，默认关闭，仅管理员可用，支持已验证目标和付费外部发送 |
| 📥 收信 | Email Routing Catch-all 收信、聚合收件瀑布、全文搜索、回收站（保留 7 天，可撤销） |
| 🔑 验证码 | OTP 自动提取、长等待取码接口、验证链接识别 |
| 🔗 分享 | 单邮件分享、公开分享链接、旧 MoeMail 分享路由兼容 |
| 🔐 账号 | 账号密码、GitHub OAuth（继承 MoeMail 旧账号）、角色权限、Turnstile 可选 |
| 🗝️ API Key | 创建 / 轮换 / 吊销，数据库只存 `sha256:` 摘要，兼容旧 `mk_` 前缀 |
| 🛡️ 反垃圾 | 发件人 / 域名 / 主题关键词规则，白名单优先，个人与全站规则合并 |
| 🤖 Telegram | 验证码推送（智能 / 仅验证码 / 全部 / 暂停）、双向控制台命令、安全盾告警 |
| 🪝 Webhook | 新信回调、HMAC-SHA256 签名、禁止重定向 |
| ⚡ 实时 | ETag 同步（默认）或 InboxHub WebSocket 推送 |
| 🐍 客户端 | Python 3.8+ 标准库 CLI，输出 JSON |

## 🏗️ 架构

```
发件方 ──▶ Cloudflare Email Routing (Catch-all)
                    │
                    ▼
            ┌───────────────┐      ┌──────────────┐
            │  sumimail     │─────▶│  D1 (moemail) │  邮箱 / 邮件 / 用户
            │  单体 Worker   │─────▶│  KV           │  站点配置 / OTP 缓存
            │               │─────▶│  R2 (可选)     │  原始 .eml / 附件
            └──────┬────────┘      └──────────────┘
                   │
        ┌──────────┼──────────┐
        ▼          ▼          ▼
   Preact 工作台  HTTP API   Telegram / Webhook
```

- 收信上限 4 MiB，正文与 HTML 各保存前 120,000 字符
- Cron 每 15 分钟清理最多 100 个过期邮箱
- OTP 缓存与 API Key 鉴权缓存同时命中时，取码请求为 0 次 D1 查询

## 🚀 本地快速开始

```powershell
npm ci
npm run check      # 类型检查
npm test           # 单元测试
npm run build      # 构建前端 + Wrangler 干跑
npm run dev:seed   # 种子库本地运行
```

打开 <http://127.0.0.1:8787>，用 `holi / sumimail-local-demo` 登录。种子库独立保存在 `.wrangler/seed-state`，含 40 个邮箱、永久箱与验证码邮件。

- `npm run dev:seed -- --do` 启用本地 InboxHub 实时推送，默认走 ETag
- 用自己的本地 D1：`npx wrangler d1 migrations apply DB --local --config wrangler.example.jsonc`，导入账号、设置 `.dev.vars` 后 `npm run dev`
- `AUTH_SECRET` 必须与旧 MoeMail 的密码盐相同；`SESSION_SECRET` 用至少 32 字符的独立随机值

## 📦 生产部署

> [!WARNING]
> **Workers Builds 只自动部署代码，不会自动跑 D1 迁移。**
> 每次推送带新迁移的版本后，必须先手动应用迁移再打开页面，否则新代码查不到新表 / 新列，接口会报 `Internal server error`、邮箱列表显示为 0（数据本身不会丢）。

### 七日休眠订阅

复用现有分享表，无需新增迁移。仅 `sleep:` 前缀的分享记录使用 `expires_at` 表示本轮收信截止时间，清理时需保留。在邮箱的「订阅链接」中选「七日休眠」。临时邮箱须确认转为永久邮箱，继续占用邮箱名额。每个邮箱限一条长期唤醒链接。持链接者可查看历史和后续收件，包括验证码，请仅发给可信的人。

创建或手动唤醒后开放收信 168 小时。到期后整个邮箱拒收新信，不补收。访问和刷新不会续期，休眠时点击「唤醒邮箱」重新开放。其他分享不具备唤醒权限。撤销专属链接后恢复常规收信，邮箱仍为永久。

### 部署前检查清单

- [ ] 导出 D1 备份到安全位置（备份含邮件与旧明文密钥，按生产数据保管）
- [ ] 核对生产配置的 D1、KV、Worker 名称与 `AUTH_GITHUB_ID`
- [ ] 确认 `compatibility_flags` 含 `fetch_redirect_error`（见下方踩坑记录）
- [ ] 确认 `observability.enabled = true` 已写进 wrangler 配置（控制台手动开启会被下次部署覆盖）
- [ ] 应用尚未执行的增量迁移

```powershell
npx wrangler d1 export DB --remote --config wrangler.production.jsonc --output moemail-pre-cutover.sql
npx wrangler d1 migrations list DB --remote --config wrangler.production.jsonc
npx wrangler d1 migrations apply DB --remote --config wrangler.production.jsonc
npx wrangler secret put AUTH_SECRET --config wrangler.production.jsonc
npx wrangler secret put SESSION_SECRET --config wrangler.production.jsonc
npx wrangler secret put AUTH_GITHUB_SECRET --config wrangler.production.jsonc
npx wrangler deploy --config wrangler.production.jsonc
```

部署后到 Cloudflare **Email Routing → Routing rules → Catch-all address**，将操作设为 **Send to a Worker → `sumimail`**（逐个域名确认，不要误切未计划的域名）。

`.github/workflows/deploy.yml` 对 `v*` 标签和手动触发执行检查、测试与构建；配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 两个 Actions Secrets 后，工作流会应用增量迁移并发布。

### 回滚

1. 先恢复 Catch-all 原目标，再恢复原站点路由或旧部署
2. 同一 Worker 内可用 `npx wrangler rollback <原版本ID> --config wrangler.production.jsonc`
3. 保留 D1 增量结构与切换后的写入；数据损坏时把备份恢复到独立数据库，核对新增邮件后再决定是否切换绑定

## 🗄️ D1 迁移说明

| 迁移 | 内容 |
| --- | --- |
| `0000` | MoeMail 基础表结构（空库从这里开始） |
| `0001` | OTP、验证链接、已读列与查询索引 |
| `0002` | 邮箱备注、附件元数据、用户会话版本、通知设置表 |
| `0003` | 邮箱收藏 / 置顶 / 标签 / 分组、回收站、R2 清理队列与触发器 |
| `0004` | 反垃圾规则表、Telegram 模式与双向控制台表 |
| `0005` | Cloudflare 发信策略、月度发送尝试与请求去重 |

- 空库按顺序应用 `0000` 至 `0005`；已运行旧版的库只应用缺失的增量
- 从 MoeMail Drizzle 0018 迁移时，先在数据库副本上验证 `0001` 至 `0005`
- 迁移记录与实际列状态不符时（例如手工跑过迁移），先在副本核对再处理，避免重复执行
- API Key 的 `expiry` 使用旧库 Unix 秒；邮箱、邮件、分享使用旧库毫秒

## 📤 Cloudflare 原生发信

1. 备份 D1 并按部署清单应用 `0005`。两个 Wrangler 配置均使用 `send_email` 的 `EMAIL` 绑定，无需第三方邮件 SDK 或 API Token。默认关闭，只允许 `emperor` 的网页登录会话，API Key 和 Telegram 不能调用发信接口。
2. 免费模式：使用已配置 Email Routing 或 Email Sending 的域名。在 Cloudflare → Compute → Email Service → Email Routing → Destination Addresses 中验证目标邮箱，再到「设置/密钥 → 写邮件 → 发信设置」选择「仅已验证地址」，逐行填写这些地址。名单是本站限制，不会查询或修改 Cloudflare 验证状态；在付费账户上，若地址未验证或验证被删除，仍可能计费。
3. 付费模式：自行开通 Workers Paid，在 Email Sending 接入发件域名、完成 DNS 验证，然后在上述设置里启用外部地址。本站不会购买或取消套餐。发信前核对域名、收件人及费用。仅用于符合 Cloudflare 要求的邮件。
4. 「写邮件」支持单收件人纯文本，发件邮箱必须归本人所有且未过期。「已发送」只显示所选邮箱最近 20 封，已受理不等于送达。临时邮箱到期清理后历史也会删除。提交失败或超时请先查看 Cloudflare 记录，不要直接重复发送。
5. 本站上限默认每 UTC 自然月 100 次，所有管理员、所有模式共用。发送前原子占位，提交失败不返还，切换模式或删除邮箱不会重置。该数值不是 Cloudflare 的账户额度或账单上限。实际费用参见 [Email Service 定价](https://developers.cloudflare.com/email-service/platform/pricing/) 和 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)。

## 🔐 GitHub OAuth

| 环境变量 | 用途 |
| --- | --- |
| `AUTH_GITHUB_ID` | OAuth App 的 Client ID |
| `AUTH_GITHUB_SECRET` | OAuth App 的 Client Secret（Worker Secret 或 `.dev.vars`） |
| `ALLOW_GITHUB_SIGNUP` | 可选。仅字符串 `true` 允许陌生 GitHub 账号注册，默认关闭；管理中心 KV 设置优先 |
| `SESSION_SECRET` | 签署 OAuth state 与会话，至少 32 字符独立随机值 |

- 回调地址：`https://<站点域名>/api/auth/callback/github`，原域名不变可沿用旧配置
- 登录先按旧 `account` 表的 provider + providerAccountId 继承原 `user.id`、邮箱与角色（支持 password / username 为空的用户）
- 无关联时用经 GitHub 验证的邮箱匹配旧用户并补写关联；已绑定其他 GitHub ID 的不覆盖
- 启用注册时，新账号、关联与默认角色在同一 D1 事务中写入

## 🌐 HTTP API

| 操作 | 请求 | 说明 |
| --- | --- | --- |
| 建箱 | `POST /api/emails/generate` | 提交 `{name, expiryTime, domain}`，返回 `{id, email}` |
| 邮箱与邮件 | `GET /api/emails` 等 | 保留旧游标与字段格式，列表 `limit=1–300` |
| 分享 | `POST/GET /api/emails/:id/share`、`GET /api/shared/:token` | 创建返回 201 |
| 密钥管理 | `POST /api/api-keys`、`/rotate`、`/revoke` | 仅创建与轮换时返回明文 Key |
| 聚合收件 | `GET /api/v2/feed` | 支持 domain、emailId、unread、cursor、limit |
| 邮箱索引 | `GET /api/v2/mailboxes` | 最多 500 个未过期邮箱，含未读数与最近验证码，支持 ETag |
| 取码 | `GET /api/v2/otp/:emailId` 或 `/wait?timeout=25&after=0` | 时间为 Unix 毫秒，无匹配字段为 null |
| 批量建箱 | `POST /api/v2/emails/batch` | 每次 1–50 项，原子执行 |
| 批量删除邮件 | `POST /api/v2/feed/batch-trash` | `ids` 每次 1–50 个邮件 ID，返回实际移入回收站的数量 `moved` |
| 批量删除邮箱 | `POST /api/v2/emails/batch-delete` | 永久箱需 `forcePermanent: true` |
| 实时通知 | `GET /api/v2/ws` | WebSocket 事件含 emailId、messageId、hasOtp |
| 历史搜索 | `GET /api/v2/search?q=…` | 收件摘要与分页游标 |
| 账号与管理 | `POST /api/v2/account/password`、`/api/v2/admin/*` | 站点管理要求 emperor 角色 |

**Webhook**：沿用 `/api/webhook` 与 `/api/webhook/test`，`new_message` 格式。回调限公共 HTTPS 域名且禁止重定向；设置签名后，接收方用原始 JSON 体与共享密钥计算 HMAC-SHA256，与 `X-SumiMail-Signature` 中 `sha256=` 后的小写十六进制值恒时比较。

## 🤖 反垃圾与 Telegram 控制台

在 Wrangler 的 `vars.SITE_ORIGIN` 配置本站 HTTPS 根地址（例如 `https://mail.example.org`），新推送会显示「打开原件」。链接仅定位邮件，不授予访问权限；需登录所属账号。点击网页收件列表中的邮件会将其标为已读，自动预览不改变状态。需要稍后处理时，可在阅读器中手动标为未读。

- **反垃圾**：精确发件人 / 域名 / 主题关键词，个人与全站规则合并、白名单优先；勾选清理旧信时匹配邮件移入回收站
- **Telegram 推送**：在「通知推送」保存 Bot Token 与 Chat ID，选择智能 / 仅验证码 / 全部 / 暂停；管理员可另开安全盾异常告警
- **双向控制台**：HTTPS 站点激活 Webhook 后，在 Telegram 私聊发送 `/start`；命令菜单含邮箱、回收站与反垃圾操作，运维命令由 Worker 实时校验角色
- 建议使用专用 Bot + 私聊 Chat ID；激活会替换该 Bot 现有 Webhook；更换 Token / Chat ID 前先停用双向 Webhook

## 🐍 Python 客户端

标准库实现，输出 JSON。密钥读 `SUMIMAIL_API_KEY`（兼容 `MOEMAIL_API_KEY`），默认站点 `https://115611.xyz`。

```powershell
$env:SUMIMAIL_URL = 'http://127.0.0.1:8787'
python clients/sumimail.py create --domain '<已启用域名>' --expiry 1h
python clients/sumimail.py batch 10 --domain '<已启用域名>' --prefix demo
python clients/sumimail.py wait '<邮箱 ID>' --timeout 60 --after 0
python clients/sumimail.py otp '<邮箱 ID>'
python clients/sumimail.py feed
python clients/sumimail.py list
python clients/sumimail.py delete '<邮箱 ID>'
python clients/sumimail.py extend '<邮箱 ID>' --expiry 1d
python clients/sumimail.py favorite '<邮箱 ID>'
python clients/sumimail.py trash
python clients/sumimail.py restore '<邮件 ID>'
python clients/sumimail.py download-eml '<邮箱 ID>' '<邮件 ID>' -o 'message.eml'
```

- 触发验证码前记录 Unix 毫秒并传 `--after`，只取新验证码；`wait` 超时退出码 4
- `delete` 默认保护永久箱与收藏箱（退出码 3），`--force-protected` 显式删除
- API / 网络失败写标准错误，退出码 1

> [!TIP]
> PowerShell 5.1 里用 `curl.exe -d '{"name":"x"}'` 会吃掉 JSON 内层引号导致服务端 500。
> 请改用 `Invoke-RestMethod` + `ConvertTo-Json`，或把 JSON 写文件后 `curl.exe -d "@body.json"`。

## 🗑️ 回收站与原文存储

- 在收件瀑布或搜索结果右上角点「多选」，逐封勾选、Shift 连选或全选当前已加载结果。移入回收站不会删除邮箱，勾选也不会改变已读状态。
- 工作台右上角可直接退出登录。

- 删除邮件默认进回收站，最长保留 7 天；工作台撤销按钮保留 10 秒
- 软删除后分享与取码排除该信，恢复后可重新读取
- 可选私有 R2 绑定 `MAIL_ASSETS`：保存最大 4 MiB 原始邮件与前 8 个附件中不超过 2 MiB 的附件
- 无 R2 或旧邮件时，`.eml` 由 D1 正文与基本邮件头重建
- 停用 R2 前先清理资产队列并保留存量文件备份

## 🧯 实机踩坑记录

### 1. Telegram / Webhook / GitHub 登录同时失效

三处出站 `fetch`（Telegram 推送、Webhook、GitHub OAuth 换 token）写了 `redirect: 'error'`，而 Workers 默认不支持该值，调用即抛 `TypeError: Invalid redirect value`，又被 `catch` 吞掉，请求从未发出。表现为 Telegram 测试恒失败、GitHub 登录恒跳 `auth_error=oauth_failed`。

**修复**：wrangler 配置加 `"compatibility_flags": ["fetch_redirect_error"]`，并给失败路径加 `console.error` 记录上游状态（不记令牌）。

### 2. 更新后邮箱列表为 0

新代码已部署但 D1 迁移未跑，接口查新表 / 新列报错。数据未丢，补跑迁移即恢复。见上方部署警告。

### 3. 控制台开启的日志被部署覆盖

在 Cloudflare 控制台手动启用的 Workers Logs，下次按 wrangler 配置部署会被关掉。把 `"observability": {"enabled": true, "head_sampling_rate": 1}` 写进配置才持久。

### 4. 令牌不要进聊天和截图

Bot Token、API Key 一旦出现在截图或聊天记录里即视为泄露，立即在 BotFather `/revoke` 或管理中心轮换，只把新值填回设置页。

## ⚙️ 运行边界

- `npm run build` 对示例与生产配置分别干跑，输出到 `dist/example`、`dist/production`
- 站点配置冷读 `SUMIMAIL_CONFIG_V1` + 独立 `EMAIL_DOMAINS`，热读经 5 秒 isolate 缓存与 30 秒边缘缓存；KV 改域名后等缓存到期，跨地区遵循 KV 传播
- `REALTIME_MODE=etag`：30 秒 ETag，版本一致且认证缓存命中时直接 304；`do` 模式启用 InboxHub WebSocket 与最长 25 秒等待
- API Key 轮换立即更新 D1 并清理当前地点缓存，跨地点认证缓存最长 30 秒
- 会话令牌有效期 8 小时；轮换 `SESSION_SECRET` 使旧会话失效
- Webhook 为一次尽力投递，单次 5 秒超时；限流与安全统计以 isolate 为单位
- 跨实例安全分析可选绑定 Analytics Engine：`analytics_engine_datasets: [{"binding":"SECURITY_LOG","dataset":"sumimail_security"}]`

---

<div align="center">

墨邮 SumiMail · 自托管 · 单 Worker · 数据在自己手里

</div>
