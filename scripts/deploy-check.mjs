#!/usr/bin/env node
/**
 * 开服前整备检查（v0.6）：`npm run deploy:check`
 *
 * 和 `server/preflight.js` 的分工：
 *   preflight      服务**启动时**跑，管「配了但自相矛盾」，错了就不许起
 *   deploy:check   部署**之前**跑，管「该配的还没配」，把所有缺口一次列清
 *
 * 后者存在的理由很实际：第一次部署时问题不是一个，而是一串。
 * 一次只报一个、改完再跑、再报下一个，是最耗人耐心的循环。
 * 这里一次全列出来，并标出「必须修」和「可以先这样」。
 *
 * 参数：
 *   --file <path>   指定环境文件（默认依次找 .env.production、.env）
 *   --quiet         只输出问题
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadEnvFile } from './lib/env.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

/* site-config 是 CommonJS 模块（服务端要复用同一份逻辑），用 createRequire 引入 */
const { validatePublicUrl } = require('../server/site-config.js');

const argv = process.argv.slice(2);
const fileArg = (() => {
  const i = argv.indexOf('--file');
  return i !== -1 ? argv[i + 1] : null;
})();
const quiet = argv.includes('--quiet');

const blockers = [];
const warnings = [];
const passed = [];
const blocker = (code, msg, fix) => blockers.push({ code, msg, fix });
const warn = (code, msg, fix) => warnings.push({ code, msg, fix });
const ok = (msg) => passed.push(msg);

/* ---------- 1. 环境文件 ---------- */
const candidates = fileArg ? [path.resolve(fileArg)] : [path.join(ROOT, '.env.production'), path.join(ROOT, '.env')];
const found = candidates.find((f) => fs.existsSync(f));
if (!found) {
  blocker(
    'NO_ENV_FILE',
    `没有找到环境文件（找过：${candidates.map((c) => path.basename(c)).join('、')}）`,
    '复制 deploy/env.production.example 为 .env.production，逐项填写'
  );
} else {
  const r = loadEnvFile(found);
  ok(`环境文件：${path.relative(ROOT, found)}（载入 ${r.applied.length} 项）`);
  /* 已在 shell 里设置的同名变量优先，这里要说明，否则「我明明改了文件却不生效」很难查 */
  if (r.skipped.length) {
    warn('ENV_SHADOWED', `这些变量已被外部环境覆盖，文件里的值不生效：${r.skipped.join(', ')}`, '检查 systemd / 容器 / shell 里是否也设了同名变量');
  }
  try {
    /* POSIX 权限位只在类 Unix 上有意义。Windows 的 NTFS 用 ACL（icacls 管理），
       fs.statSync().mode 恒返回 0o666，按位判断会永远误报「其他用户可读」。
       这里用 process.platform 区分，Windows 直接跳过（实际由 icacls 收紧）。 */
    if (process.platform !== 'win32') {
      const mode = fs.statSync(found).mode & 0o777;
      if (mode & 0o077) warn('ENV_PERMISSIONS', `环境文件权限是 ${mode.toString(8)}，其他用户可读（里面有授权码）`, `chmod 600 ${path.relative(ROOT, found)}`);
      else ok('环境文件权限不是全员可读');
    }
  } catch {
    /* 读不到权限信息时跳过，不阻断 */
  }
}

/* ---------- 2. 生产环境基本项 ---------- */
if (process.env.SHOUSHI_ENV !== 'production') {
  /* 部署检查就该按生产来看，而不是让缺 SHOUSHI_ENV 蒙混过关 */
  process.env.SHOUSHI_ENV = 'production';
  warn('ENV_NOT_PRODUCTION', 'SHOUSHI_ENV 不是 production，已按生产标准检查（部署时务必显式设置）', '在环境文件里写 SHOUSHI_ENV=production');
} else {
  ok('SHOUSHI_ENV=production');
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
const nodeMinor = Number(process.versions.node.split('.')[1]);
if (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5)) ok(`Node ${process.versions.node}（>= 22.5，有 node:sqlite）`);
else blocker('NODE_TOO_OLD', `Node ${process.versions.node} 太旧，没有内置 node:sqlite`, '升级到 22.5+（推荐 22 LTS 最新版）');

/* ---------- 3. 登录通道 ---------- */
const deliver = require(path.join(ROOT, 'server', 'deliver.js'));
const channels = deliver.channelStatus();
if (!channels.email && !channels.phone) {
  blocker(
    'NO_CHANNEL',
    '没有任何可用的验证码通道：部署上去谁也登录不进来',
    '配 SHOUSHI_SMTP_*（个人邮箱，最快）或 SHOUSHI_MAIL_WEBHOOK（自建网关）'
  );
} else {
  const names = [channels.phone && '短信', channels.email && '邮件'].filter(Boolean);
  ok(`可用登录通道：${names.join(' / ')}（${channels.mode}）`);
}
if (channels.email && channels.transports.email === 'none') {
  blocker('EMAIL_NO_TRANSPORT', '邮件通道显示可用但没有实际传输方式', '设置 SHOUSHI_SMTP_HOST 等，或 SHOUSHI_MAIL_WEBHOOK');
}

if (deliver.SMTP_CONFIGURED) {
  const cfg = deliver.smtpConfig();
  ok(`SMTP：${cfg.host}:${cfg.port}（${cfg.tlsMode}）`);
  if (!process.env.SHOUSHI_SMTP_PASS) blocker('SMTP_NO_PASS', 'SMTP 没有授权码', 'SHOUSHI_SMTP_PASS 填邮箱设置里生成的授权码（不是登录密码）');
  /* 与 server/preflight.js 保持同一规则：连本机回环时允许 none（本地测试桩/本地中继） */
  const smtpLoopback = /^(localhost|127\.0\.0\.1|::1)$/i.test(String(cfg.host).replace(/^\[|\]$/g, ''));
  if (cfg.tlsMode === 'none' && !smtpLoopback) {
    blocker('SMTP_NO_TLS', 'SMTP 未加密，授权码会在网络上传明文', '改成 implicit（465）或 starttls（587）');
  }
  if (process.env.SHOUSHI_SMTP_TLS_INSECURE === '1') blocker('SMTP_INSECURE', '关闭了 SMTP 证书校验', '去掉 SHOUSHI_SMTP_TLS_INSECURE');
}

/* ---------- 4. HTTPS ---------- */
const hasTls = !!(process.env.SHOUSHI_TLS_CERT && process.env.SHOUSHI_TLS_KEY);
const trustProxy = process.env.SHOUSHI_TRUST_PROXY === '1';
if (!hasTls && !trustProxy) {
  blocker(
    'NO_HTTPS',
    '既没有自己的 TLS 证书，也没声明信任反向代理——线上就是明文 HTTP，会话 Cookie 会被嗅探',
    '用 Caddy/nginx 在前面终结 TLS 并设 SHOUSHI_TRUST_PROXY=1；或设 SHOUSHI_TLS_CERT/KEY 由 Node 直接终结'
  );
} else if (trustProxy) {
  ok('声明了信任反向代理（将按 X-Forwarded-Proto 判定 HTTPS）');
} else {
  ok('Node 直接终结 TLS');
  for (const [varName, kind] of [
    ['SHOUSHI_TLS_CERT', 'cert'],
    ['SHOUSHI_TLS_KEY', 'key']
  ]) {
    const p = process.env[varName];
    if (!fs.existsSync(p)) {
      blocker('TLS_FILE_MISSING', `${varName} 指向的文件不存在：${p}`, '检查路径；PEM 格式，证书与私钥要配对');
      continue;
    }
    if (kind === 'cert') {
      try {
        const cert = new crypto.X509Certificate(fs.readFileSync(p));
        const expires = new Date(cert.validTo);
        const daysLeft = Math.round((expires - Date.now()) / 86400000);
        if (daysLeft < 0) blocker('TLS_EXPIRED', `证书已于 ${expires.toISOString().slice(0, 10)} 过期`, '重新签发（Caddy 会自动续期；手工证书必须有人记得换）');
        else if (daysLeft < 14) warn('TLS_EXPIRING', `证书还有 ${daysLeft} 天过期`, '设置自动续期，别把这件事交给人记性');
        else ok(`证书有效期至 ${expires.toISOString().slice(0, 10)}（${daysLeft} 天）`);
        const selfSigned = cert.issuer === cert.subject;
        if (selfSigned) {
          blocker(
            'TLS_SELF_SIGNED',
            `证书是自签的（颁发者 = 主体 = ${cert.subject.replace(/\n/g, ' ')}）：浏览器会拦，公网不可用`,
            '自签证书只用于本地验证（npm run tls:cert）。线上用真实域名 + Caddy 自动签发'
          );
        }
      } catch (err) {
        blocker('TLS_PARSE', `证书无法解析：${err.message}`, '确认是 PEM 格式（以 -----BEGIN CERTIFICATE----- 开头）');
      }
    }
  }
}

if (process.env.SHOUSHI_SECURE_COOKIE !== '1') {
  blocker('NO_SECURE_COOKIE', 'SHOUSHI_SECURE_COOKIE 没开：会话 Cookie 会允许明文传输', '有 HTTPS 之后设置 SHOUSHI_SECURE_COOKIE=1');
} else {
  ok('会话 Cookie 带 Secure 标记');
}

/* ---------- 4b. 公共地址（补丁（1）§4.2）---------- */
/* 重置密码链接用它拼。没有它的话链接只能用请求的 Host 头拼，
   而 Host 头是客户端可控的 —— 攻击者能伪造出指向自己域名的重置链接。 */
const publicUrl = String(process.env.SHOUSHI_PUBLIC_URL || '').trim();
if (!publicUrl) {
  blocker(
    'PUBLIC_URL_MISSING',
    '没有设置 SHOUSHI_PUBLIC_URL：重置密码邮件里的链接没有可信来源',
    '设置 SHOUSHI_PUBLIC_URL=https://你的域名（生产环境必须是 https）'
  );
} else {
  const publicCheck = validatePublicUrl(publicUrl, { requireHttps: true });
  if (!publicCheck.ok) {
    blocker('PUBLIC_URL_INVALID', `SHOUSHI_PUBLIC_URL 不可用：${publicCheck.reason}`, '改成 https://开头的完整站点地址');
  } else {
    ok(`公共地址：${publicCheck.base}`);
  }
}

/* ---------- 5. 合规信息 ---------- */
[['SHOUSHI_OPERATOR', '运营主体'], ['SHOUSHI_CONTACT', '联系邮箱'], ['SHOUSHI_DPO', '个人信息保护负责人'], ['SHOUSHI_COMPLAINT', '投诉渠道']].forEach(
  ([k, label]) => {
    if (!(process.env[k] || '').trim()) warn('MISSING_' + k, `没有设置 ${k}（${label}）：协议页会显示「未配置」`, `填真实${label}`);
    else ok(`${label}已填写`);
  }
);

/* ---------- 6. 注册策略 ---------- */
const reg = String(process.env.AUTH_REGISTRATION || '').toLowerCase();
if (!reg) warn('NO_REGISTRATION_MODE', '没有显式设置 AUTH_REGISTRATION，生产默认 closed（外人无法注册）', '准备给人用时设 invite，并把邀请码发给对方');
else ok(`注册策略：${reg}`);
if (reg === 'open') warn('REGISTRATION_OPEN', '允许任何人注册：一旦被扫到，验证码费用和内容风险都由你承担', '内测阶段用 invite');

/* ---------- 7. 备份 ---------- */
const backupDir = process.env.SHOUSHI_BACKUP_DIR;
if (!backupDir) {
  blocker(
    'NO_BACKUP_DIR',
    '没有设置 SHOUSHI_BACKUP_DIR：备份会落在 data/backups，和数据同盘',
    '指到另一块盘 / NAS / 挂载点；磁盘坏了备份要还在'
  );
} else {
  ok(`备份目录：${backupDir}`);
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    /* 用实际的数据目录（认 SHOUSHI_DATA_DIR），不是硬编码 ROOT/data：
       否则自定义数据目录时这条检查会静默失效，然后你以为它检查过了 */
    const dataDir = process.env.SHOUSHI_DATA_DIR ? path.resolve(process.env.SHOUSHI_DATA_DIR) : path.join(ROOT, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dataStat = fs.statSync(dataDir);
    const backupStat = fs.statSync(backupDir);
    if (dataStat.dev === backupStat.dev) {
      warn('BACKUP_SAME_DEVICE', '备份目录与数据目录在**同一个文件系统**上：磁盘坏了两份一起没', '换到另一块物理盘 / 网络存储；至少要定期把备份 rsync 出去');
    } else {
      ok('备份目录与数据目录不在同一文件系统');
    }
  } catch {
    warn('BACKUP_DIR_UNWRITABLE', `备份目录不可写或不存在：${backupDir}`, '先创建目录并给运行用户写权限');
  }
}

/* ---------- 8. 监控 ---------- */
if (!process.env.SHOUSHI_ALERT_TO && !process.env.SHOUSHI_ALERT_WEBHOOK) {
  warn('NO_ALERT_CHANNEL', '没有配置告警出口（邮件或 webhook）：出了问题没人知道', '设 SHOUSHI_ALERT_TO=你的邮箱，或 SHOUSHI_ALERT_WEBHOOK');
} else {
  ok(`告警出口：${process.env.SHOUSHI_ALERT_TO ? `邮件 ${process.env.SHOUSHI_ALERT_TO}` : 'Webhook'}`);
}

/* ---------- 9. 预检（复用启动时那套） ---------- */
const preflight = require(path.join(ROOT, 'server', 'preflight.js'));
const pf = preflight.runPreflight();
pf.fatal.forEach((f) => blockers.push({ code: f.code, msg: f.message, fix: f.fix }));

/* ---------- 输出 ---------- */
if (!quiet || blockers.length || warnings.length) {
  console.log('\n  开服前整备检查\n');
  if (!quiet) passed.forEach((p) => console.log(`  ✓ ${p}`));
  if (blockers.length) {
    console.log('');
    blockers.forEach((b) => {
      console.log(`  × [${b.code}] ${b.msg}`);
      console.log(`     → ${b.fix}`);
    });
  }
  if (warnings.length) {
    console.log('');
    warnings.forEach((w) => {
      console.log(`  ! [${w.code}] ${w.msg}`);
      console.log(`     → ${w.fix}`);
    });
  }
  console.log('');
}

console.log(
  blockers.length
    ? `  结论：还有 ${blockers.length} 个阻断项、${warnings.length} 个提醒。**现在不能上线。**\n`
    : `  结论：没有阻断项${warnings.length ? `，${warnings.length} 个提醒可以接受` : ''}。可以部署。\n`
);
if (!blockers.length) {
  console.log('  部署后请立刻做三件事：');
  console.log('    1. npm run mail:test -- 你的邮箱      ← 确认真能收到');
  console.log('    2. npm run backup                     ← 第一次备份');
  console.log('    3. npm run drill                      ← 恢复演练（不碰真实数据）\n');
}
process.exit(blockers.length ? 1 : 0);
