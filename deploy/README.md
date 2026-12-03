# 部署手册（v0.6）

两种部署形态，按你手上有什么选：

| | A · 个人邮箱（推荐先做） | B · 正式域名 |
| --- | --- | --- |
| 需要买域名 | **不需要** | 需要 |
| 需要备案 | 不需要 | 境内服务器需要；境外不需要 |
| HTTPS | 本机/内网可不用 | 必须 |
| 能收到的验证码 | 真实（你的邮箱发给你） | 真实 |
| 耗时 | 10 分钟 | 以天计（域名实名 + 备案 + DNS 生效） |
| 适合 | 自己 + 两三个朋友 | 给不特定的人用 |

**先做 A。** A 跑通之后再决定要不要做 B——因为 A 会先暴露出所有真正的问题
（授权码错了、端口被封了、邮件进垃圾箱了），而这些问题和域名一点关系都没有。

---

## A · 个人邮箱直发（不买域名）

### A1. 拿授权码

不是登录密码，是邮箱服务商单独生成的「客户端授权码」。

- **QQ 邮箱**：设置 → 账户 → 开启「IMAP/SMTP 服务」→ 生成授权码（会要求短信验证）
- **163 邮箱**：设置 → POP3/SMTP/IMAP → 开启服务 → 设置客户端授权密码
- **Gmail**：账号安全 → 两步验证 → 应用专用密码（国内访问不稳定，不推荐）
- **Outlook**：账号安全 → 高级安全选项 → 应用密码

### A2. 填配置

在项目根目录建 `.env`（本地）或 `.env.production`（常驻）：

```bash
# 本机跑用 development：它会走真实 SMTP（只要配了 SMTP，开发环境也真发信），
# 但不会强制要求 HTTPS。等上了 B 段再改 production。
SHOUSHI_ENV=development
SHOUSHI_SMTP_HOST=smtp.qq.com
SHOUSHI_SMTP_PORT=465
SHOUSHI_SMTP_USER=你的邮箱@qq.com
SHOUSHI_SMTP_PASS=授权码
SHOUSHI_SMTP_FROM=你的邮箱@qq.com
SHOUSHI_SMTP_FROM_NAME=J-Magic
SHOUSHI_SMTP_TLS=implicit

# 只在本机跑就够：
HOST=127.0.0.1
PORT=8788
# 本机没有 HTTPS，所以先别开 Secure Cookie；等上了 B 再说
# SHOUSHI_SECURE_COOKIE=1
# 本机跑时重置链接默认用 http://localhost:8788，不用配。
# 上了 B 段（有真实域名）必须显式配，且必须是 https：
# SHOUSHI_PUBLIC_URL=https://love.shoushi.com

AUTH_REGISTRATION=closed
AUTH_ALLOWED_EMAILS=你的邮箱@qq.com
SHOUSHI_OPERATOR=你的名字
SHOUSHI_CONTACT=你的邮箱@qq.com
SHOUSHI_DPO=你的邮箱@qq.com
SHOUSHI_COMPLAINT=你的邮箱@qq.com

SHOUSHI_ALERT_TO=你的邮箱@qq.com
SHOUSHI_BACKUP_DIR=./backups
```

> **为什么本机用 development 而不是 production**
>
> `SHOUSHI_ENV=production` 时启动自检是 strict，会因为「没开 Secure Cookie」直接拒绝启动——
> 因为生产环境发 Secure Cookie 必须有 HTTPS。而你本机没有 HTTPS，这就是个死结。
>
> 关键点是：**开发环境 + SMTP 也是真发信**。投递层先看有没有配 SMTP，配了就用真的，
> 只有什么都没配时才回退到「控制台打印验证码」。所以本机用 `development` 并不会让
> 「真实邮件登录」打折扣，只是不强制 HTTPS 而已。
>
> 如果你连本机也想要 HTTPS（比如要测 Secure Cookie），可以用 Caddy 给 `localhost` 签本地证书，
> 或者 `npm run tls:cert` 生成自签证书后设 `SHOUSHI_TLS_CERT` / `SHOUSHI_TLS_KEY`。
> 自签证书浏览器会拦，但足以验证代码路径（`npm test` 就是这么测的）。

### A3. 先验证能不能发出去

```bash
npm run mail:test -- 你的邮箱@qq.com
```

看到 `✓ 已投递（xxx ms，认证方式 PLAIN，TLS 已加密）` 才算通。
去收件箱确认（**先看垃圾箱**）。失败时脚本会直接告诉你该改哪个变量。

### A4. 启动并真登录一次

```bash
npm start
```

打开 `http://127.0.0.1:8788/login`，填你的邮箱，点获取验证码。
邮件里的 6 位数字填进去 → 进入 `/today`。**这一步过了，才算「个人邮箱真实登录」完成。**

### A5. 把它变成常驻

Windows：双击 `start-quiet.vbs`（已有），或用任务计划程序开机启动。
Linux：见下面 B6 的 systemd 单元，只是不用配 HTTPS 部分。

**什么时候改成 `SHOUSHI_ENV=production`**：当你给了它一个真实的 HTTPS 地址
（域名 + Caddy，或者内网也可以挂一个自签/内部 CA 的证书）。
在此之前保持 `development`，并且在 `AUTH_REGISTRATION` 上用 `invite` 或 `closed`——
`development` 下默认是 `open`，谁扫到都能注册。

> **v0.7.1 新增**：改成 production 之前，必须先把 `SHOUSHI_PUBLIC_URL` 配好。
> 本站生产环境的值固定为 `SHOUSHI_PUBLIC_URL=https://love.shoushi.com`，必须是 https。
> 少了它，production 的启动自检会直接拒绝启动（`PUBLIC_URL_MISSING`，退出码 3）——
> 因为重置密码邮件里的链接没有可信来源的话，就可能指向攻击者的服务器。
> 这个变量只影响**邮件里的链接**，与 Caddy 怎么配无关。

---

## B · 正式域名 + HTTPS

### B1. 买域名

先查能不能买，以及值不值得买：

```bash
npm run domain:check -- 你想用的域名.com
```

输出会明确告诉你「已被注册 / 未注册 / 查不到」，已注册的还会给到期时间。
**「查不到」不等于「可以买」**，那种情况必须去注册商页面确认。

在哪买：阿里云 / 腾讯云 / Cloudflare（.com 首年通常 60–90 元）。
境内服务器要走备案，域名必须实名；境外服务器（VPS）不需要备案。

### B2. 验证域名归你

买完先加一条 TXT 记录，然后：

```bash
npm run domain:check -- 你的域名.com --token 随便一个随机串
```

看到「✓ 找到匹配的 TXT 记录」才算真的控制了它。
这一步的意义：确认 DNS 改的是**你的**域名，而不是拼错成了别人的。

### B3. 解析到服务器

| 记录 | 主机 | 值 |
| --- | --- | --- |
| A | `@` | 服务器公网 IP |
| A | `www` | 同 IP（可选） |

生效检查：`npm run domain:check -- 你的域名.com`，看 A 记录是不是你的 IP。

### B4. HTTPS（Caddy）

```bash
sudo apt install caddy          # Debian/Ubuntu；其它系统见 caddy 官网
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile  # 改域名和邮箱
sudo systemctl reload caddy
```

Caddy 会自动申请证书并**自动续期**。验证：

```bash
curl -I https://你的域名.com/healthz
# 期望：HTTP/2 200，且有 strict-transport-security 头
```

> 为什么不让 Node 自己终结 TLS：证书续期要人记得，而人一定会忘。
> 如果确实要让 Node 自己扛（比如没有反代），用 `SHOUSHI_TLS_CERT` / `SHOUSHI_TLS_KEY`，
> `npm run deploy:check` 会检查证书是否过期、是否自签。

### B5. 环境变量与整备检查

```bash
cp deploy/env.production.example .env.production
chmod 600 .env.production
nano .env.production
npm run deploy:check
```

它会把所有缺口一次列出来：缺通道、缺 HTTPS、缺合规信息、备份和数据同盘、没配告警出口……
**只有它说「可以部署」才继续。**

v0.9 起还需要在同一份 `.env.production` 里确认三组值：

- `SHOUSHI_ADMIN_EMAILS` / `SHOUSHI_ADMIN_IDS`：至少一个管理员，登录后侧边栏才会出现「管理处理台」；
- `SHOUSHI_PUBLIC_LIBRARY_MAX_ITEMS` / `SHOUSHI_PUBLIC_LIBRARY_MAX_BYTES`：公开资料每用户配额，默认 100 份 / 100 MB；
- `SHOUSHI_PASSWORD_CONCURRENCY`：必须是 >=1 的整数，误设成 `0` 会让密码登录排队死锁。

`SHOUSHI_FAULT_PUBLIC_DB` 只用于开发期故障注入，生产环境写了也不生效，不要配。

### B6. 常驻服务

```bash
sudo cp deploy/shoushi.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shoushi
sudo systemctl status shoushi      # 看启动自检报告
journalctl -u shoushi -f
```

启动日志里会打印一份自检报告，包含「哪些通道可用、哪些不可用」。
如果退出码是 3，那是**配置问题**，不是崩溃——去看报告里标 `×` 的那几行。

### B7. 上线后立刻做的四件事

```bash
npm run mail:test -- 你的邮箱@qq.com   # 1. 真实收信
npm run backup                          # 2. 第一次备份
npm run drill                           # 3. 恢复演练（临时目录，不碰真实数据）
npm run watch -- --url https://你的域名.com   # 4. 巡检
```

### B8. 定时任务

```bash
sudo crontab -u shoushi -e
# 粘贴 deploy/cron.txt 里的四行
```

装完**手动跑一次**，确认日志里有输出。没跑过的定时任务等于没装。

---

## 出问题了怎么办

| 现象 | 先看什么 | 常见原因 |
| --- | --- | --- |
| 启动即退出，退出码 3 | 启动日志里的自检报告 | 配置矛盾（网关无密钥、生产没开 Secure Cookie、SMTP 缺账号） |
| 点「获取验证码」报 503 | `/health` 的 `channels` | 通道没配；或配了但服务商欠费 |
| 报「邮件服务配置有误」 | `npm run mail:test` 的 phase | 授权码错（最常见）、端口被封 |
| 验证码收不到但接口 200 | 垃圾箱；`npm run watch` 看投递失败率 | 收件方拦截、SPF 不通过 |
| 登录后立刻掉线 | 是否 HTTPS + `SHOUSHI_SECURE_COOKIE=1` | Secure Cookie 在 HTTP 下发不出去 |
| 数据没了 | `npm run restore -- --from <备份目录>` | 先 `npm run drill` 确认备份可用 |
| 磁盘满 | `npm run watch` | 先清 `backups/` 旧份，再查上传目录 |

**回滚**：`restore.mjs` 覆盖前会把整个 `data/` 改名成 `data.before-restore-<时间>`，不删除。
要回滚就把它改回去。

---

## 这一轮我做不了的部分

诚实地列出来，免得你以为已经做完了：

| 事项 | 为什么做不了 | 你要做什么 |
| --- | --- | --- |
| 买域名 | 要付款、要实名 | `npm run domain:check` 选好后去注册商买 |
| 备案 | 要身份证、要服务器在境内 | 境内服务器必须做；或选境外 VPS 规避 |
| 真实收信验证 | 我没有你的邮箱授权码 | `npm run mail:test -- 你的邮箱` |
| 公网 HTTPS | 没有真实域名就签不出受信任证书 | 按 B4 配 Caddy，它会自动签 |
| DNS 生效 | 要改你的域名解析 | B2 / B3 两步 |

前四项之外的东西——发信代码、TLS 终结、Secure Cookie 判定、备份恢复、监控告警——
都已经写完并且有自动化断言，`npm test` 覆盖了它们的正常路径与失败路径。
