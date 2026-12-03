'use strict';

/**
 * 验证码投递适配层（v0.6）
 *
 * 四条运行态，按优先级：
 *   1. 配了 SMTP（v0.6）    → 直接用邮箱服务商发信。**不需要买域名**，
 *                             用本人已有的 QQ / 163 / Gmail 邮箱的 SMTP 授权码即可
 *   2. 配了 Webhook         → 交给自建网关，网关再对接服务商
 *   3. 开发环境都没配       → 「开发投递」：控制台 + data/outbox.log + 接口回传 devCode
 *   4. 生产环境都没配       → 直接拒绝（503 AUTH_DELIVERY_NOT_CONFIGURED），绝不回退开发投递
 *
 * 为什么加 SMTP：前五轮一直卡在「没有真实通道」上，而买域名 + 发件域名备案 + SPF/DKIM
 * 是一条要以天计的链路。对「只有自己和几个朋友用」的受控内测来说，
 * 用个人邮箱的 SMTP 是**最短路**：十分钟就能收到真实验证码，而且 SPF 天然通过
 * （发信 IP 就是邮箱服务商自己的）。
 *
 * 环境变量：
 *   SHOUSHI_ENV=production        运行环境
 *   SHOUSHI_SMTP_HOST             邮箱 SMTP 主机（如 smtp.qq.com）
 *   SHOUSHI_SMTP_PORT             465（隐式 TLS）/ 587（STARTTLS）
 *   SHOUSHI_SMTP_USER             登录账号（通常是完整邮箱地址）
 *   SHOUSHI_SMTP_PASS             授权码（**不是**登录密码）
 *   SHOUSHI_SMTP_FROM             发件地址，默认等于 USER
 *   SHOUSHI_SMTP_FROM_NAME        发件人显示名，默认「J-Magic」
 *   SHOUSHI_SMTP_TLS              implicit / starttls / none，默认按端口推断
 *   SHOUSHI_SMS_WEBHOOK           短信网关地址
 *   SHOUSHI_MAIL_WEBHOOK          邮件网关地址（配了 SMTP 时不再使用）
 *   SHOUSHI_WEBHOOK_SECRET        网关共享密钥。**生产配了网关就必须有它**，否则拒绝发送
 *   SHOUSHI_DEV_OUTBOX=0          开发环境也禁止写 outbox.log
 *   SHOUSHI_OUTBOX_RETENTION_DAYS 开发投递日志保留天数（默认 7）
 *
 * 签名（v0.4 起）：
 *   X-Shoushi-Timestamp: 秒级时间戳
 *   X-Shoushi-Signature: sha256=hex( HMAC-SHA256(secret, timestamp + "." + rawBody) )
 *   时间戳参与签名，网关必须同时校验签名与时间窗（±300 秒），否则「保留签名改时间戳」可以重放。
 *   v0.3 只对 body 签名，文档却写了带时间戳，属于文档与代码不一致。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR } = require('./db');
const { ApiError } = require('./errors');
const smtp = require('./smtp');
const { buildCodeMail, buildResetMail } = require('./mail');

const ENV = process.env.SHOUSHI_ENV || 'development';
const IS_PROD = ENV === 'production';
const OUTBOX = path.join(DATA_DIR, 'outbox.log');
const DEV_OUTBOX = !IS_PROD && process.env.SHOUSHI_DEV_OUTBOX !== '0';
const WEBHOOK_SECRET = (process.env.SHOUSHI_WEBHOOK_SECRET || '').trim();
const OUTBOX_RETENTION_DAYS = Number(process.env.SHOUSHI_OUTBOX_RETENTION_DAYS || 7);
const TIMEOUT_MS = 8000;
const CODE_TTL_MINUTES = 5;

function providerFor(channel) {
  /* 邮件走 SMTP 时不再读网关地址：两条路径同时存在只会让「到底谁在发」变得说不清 */
  if (channel === 'email' && SMTP.configured) return '';
  const url = channel === 'phone' ? process.env.SHOUSHI_SMS_WEBHOOK : process.env.SHOUSHI_MAIL_WEBHOOK;
  return url ? url.trim() : '';
}

const SMTP = (() => {
  const cfg = smtp.configFromEnv();
  return { configured: smtp.isConfigured(), cfg };
})();

/**
 * 有没有真实通道：限流层据此决定要不要扣「每天预算」。
 *
 * v0.5 只认 Webhook，于是配了 SMTP 的部署不会扣预算——「只有真发得出去才计费」
 * 这个判断本身是对的，但它漏掉了新加的真实通道。这里一并算上。
 */
function hasProvider(channel) {
  if (channel === 'email' && SMTP.configured) return true;
  return !!providerFor(channel);
}

/** 某个通道用的是哪条真实路径，给日志与 /health 用 */
function transportOf(channel) {
  if (channel === 'email' && SMTP.configured) return 'smtp';
  if (providerFor(channel)) return 'webhook';
  return 'none';
}

/**
 * 每个通道**现在真的能发出验证码吗**（v0.5）。
 *
 * 之前 `/auth/options` 固定回 `channel: 'both'`，于是「只配了邮件」的灰度部署里
 * 登录页照样显示手机号标签，用户点进去才吃到 503——把配置缺失伪装成用户输入错误。
 *
 * 判定规则：
 *   开发环境：开发投递对两个通道都有效 → 都可用（这是本地开发的前提）
 *   生产环境：配了对应网关才算可用；没配就是不可用，前端不该给入口
 *
 * 注意这只影响**界面呈现**。服务端的硬失败（503）保留——UI 是提示，不是保险。
 */
function channelStatus() {
  const email = hasProvider('email');
  const phone = hasProvider('phone');
  const transports = { phone: transportOf('phone'), email: transportOf('email') };
  /* mode 用「最强的那个真实路径」表述，避免出现「mixed」这种既没说清也没法判断的值 */
  let mode;
  if (email && phone) mode = transports.email === 'smtp' ? 'smtp+webhook' : 'webhook';
  else if (email) mode = transports.email === 'smtp' ? 'smtp' : 'webhook';
  else if (phone) mode = 'webhook';
  else mode = IS_PROD ? 'none' : 'dev-outbox';

  if (IS_PROD) return { phone, email, mode, transports };
  /* 开发环境：开发投递对两个通道都有效，所以都是「可用」，但 mode 如实反映有没有真通道 */
  return { phone: true, email: true, mode, transports };
}

/** 至少有一个通道能用，登录才不是死路 */
function anyChannel() {
  const s = channelStatus();
  return s.phone || s.email;
}

/**
 * 网关地址白名单：https 任意；http 仅限本机回环。
 * 允许 http 到公网等于把验证码明文发到网上，签名也救不了。
 */
function assertWebhookUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError(500, 'AUTH_DELIVERY_MISCONFIGURED', '验证码网关地址不是合法 URL');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && loopback) return;
  throw new ApiError(
    500,
    'AUTH_DELIVERY_MISCONFIGURED',
    '验证码网关必须是 https 地址，或本机回环（127.0.0.1 / localhost）的 http 地址'
  );
}

function mask(contact) {
  if (!contact) return '';
  if (contact.includes('@')) {
    const [name, domain] = contact.split('@');
    return `${name.slice(0, 2)}***@${domain}`;
  }
  return `${contact.slice(0, 3)}****${contact.slice(-4)}`;
}

/** 时间戳与请求体一起签名，网关侧无法「留签名改时间」 */
function signatureOf(timestamp, body) {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex');
}

async function postWebhook(url, payload) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    'Content-Type': 'application/json',
    /* 版本从 package.json 取，不再手写——手写的那次就漏改过（docs/08 还写着 0.3） */
    'User-Agent': `shoushi-study/${require('../package.json').version}`
  };
  if (WEBHOOK_SECRET) {
    headers['X-Shoushi-Timestamp'] = timestamp;
    headers['X-Shoushi-Signature'] = 'sha256=' + signatureOf(timestamp, body);
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: ac.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? ' ' + text.slice(0, 120) : ''}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用 SMTP 直发验证码邮件。
 *
 * 错误分级是有意的：把「我配置错了」和「这个地址收不到」和「对方暂时忙」
 * 分开报，否则用户看到的永远是同一句「发送失败」，而运维也无从下手。
 * 对外的文案一律不含主机名、账号、响应原文——那是内部信息。
 */
async function deliverSmtp(contact, code, scene) {
  const cfg = SMTP.cfg;
  const mail = buildCodeMail({
    to: contact,
    from: cfg.from,
    fromName: cfg.fromName,
    code,
    minutes: CODE_TTL_MINUTES,
    purpose: scene
  });
  try {
    const res = await smtp.sendMail({ to: contact, raw: mail.raw, config: cfg });
    return { delivered: true, devCode: null, provider: 'smtp', meta: { auth: res.authMethod, tls: res.tls } };
  } catch (err) {
    const detail = `[deliver] SMTP 投递失败 phase=${err.phase || '?'} code=${err.code || 0} permanent=${!!err.permanent}：${err.message}`;
    console.error(detail);
    if (err.phase === 'auth' || err.phase === 'config' || err.phase === 'connect' || err.phase === 'starttls') {
      throw new ApiError(500, 'AUTH_DELIVERY_MISCONFIGURED', '邮件服务配置有误，暂时无法发送验证码（请联系管理员）');
    }
    if (err.phase === 'rcpt-to' && err.code >= 500) {
      throw new ApiError(400, 'DELIVERY_REJECTED', '这个邮箱地址无法接收邮件，请检查是否输错');
    }
    if (err.code >= 500) {
      throw new ApiError(502, 'DELIVERY_FAILED', '验证码邮件被服务商拒收，请稍后重试或换一个邮箱');
    }
    throw new ApiError(502, 'DELIVERY_FAILED', '验证码发送失败，请稍后重试');
  }
}

async function deliver(channel, contact, code, scene) {
  /* 邮件优先走 SMTP：那条路径不依赖任何自建网关，是「个人邮箱真实登录」的最短链 */
  if (channel === 'email' && SMTP.configured) {
    return deliverSmtp(contact, code, scene);
  }

  const url = providerFor(channel);

  if (url) {
    assertWebhookUrl(url);
    /* 生产环境配了网关却没有共享密钥：宁可发不出去，也不要发一堆无法验签的请求 */
    if (IS_PROD && !WEBHOOK_SECRET) {
      console.error('[deliver] 生产环境已配置网关但缺少 SHOUSHI_WEBHOOK_SECRET，已拒绝发送');
      throw new ApiError(
        503,
        'AUTH_DELIVERY_INSECURE',
        '验证码服务未配置签名密钥，暂时无法登录（请联系管理员）'
      );
    }
    try {
      await postWebhook(url, {
        channel,
        contact,
        code,
        scene,
        template: 'shoushi-code',
        minutes: CODE_TTL_MINUTES,
        expiresInSeconds: CODE_TTL_MINUTES * 60
      });
    } catch (err) {
      console.error(`[deliver] ${channel} 投递失败：${err.message}`);
      throw new ApiError(502, 'DELIVERY_FAILED', '验证码发送失败，请稍后重试');
    }
    return { delivered: true, devCode: null, provider: 'webhook' };
  }

  /* 生产环境绝不回退：没有服务商就等于没法验证身份，必须显式失败 */
  if (IS_PROD) {
    const varName = channel === 'phone' ? 'SHOUSHI_SMS_WEBHOOK' : 'SHOUSHI_MAIL_WEBHOOK 或 SHOUSHI_SMTP_HOST';
    console.error(`[deliver] 生产环境未配置 ${varName}，已拒绝发送验证码`);
    throw new ApiError(503, 'AUTH_DELIVERY_NOT_CONFIGURED', '当前环境未配置验证码服务商，暂时无法登录');
  }

  /* 开发投递：只在本机开发时可用 */
  const line = `[${new Date().toISOString()}] ${channel} ${contact} code=${code} scene=${scene}\n`;
  if (DEV_OUTBOX) {
    try {
      fs.appendFileSync(OUTBOX, line, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      console.error('[deliver] 写入 outbox.log 失败：', err.message);
    }
  }
  console.log(`\n  ┌ 开发投递（未配置${channel === 'phone' ? '短信' : '邮件'}服务商）`);
  console.log(`  │ ${channel} ${mask(contact)}`);
  console.log(`  │ 验证码 ${code}（${CODE_TTL_MINUTES} 分钟有效）`);
  console.log(`  └ ${DEV_OUTBOX ? '记录在 data/outbox.log' : 'SHOUSHI_DEV_OUTBOX=0，未写日志'}\n`);

  return { delivered: true, devCode: IS_PROD ? null : code, provider: 'dev-outbox' };
}

/**
 * 发找回密码邮件（v0.7 补丁第一批）。
 *
 * 与验证码邮件共用 SMTP 通道；开发环境没配 SMTP 时，把重置链接打印到控制台
 * （绝不让它进 outbox.log——那是明文验证码的日志，重置令牌比验证码更敏感）。
 */
async function deliverReset(contact, resetUrl) {
  if (SMTP.configured) {
    const cfg = SMTP.cfg;
    const mail = buildResetMail({ to: contact, from: cfg.from, fromName: cfg.fromName, resetUrl });
    try {
      await smtp.sendMail({ to: contact, raw: mail.raw, config: cfg });
      return { delivered: true, provider: 'smtp' };
    } catch (err) {
      console.error(`[deliver] 重置邮件投递失败 phase=${err.phase || '?'} code=${err.code || 0}：${err.message}`);
      throw new ApiError(502, 'DELIVERY_FAILED', '重置邮件发送失败，请稍后重试');
    }
  }
  if (IS_PROD) {
    console.error('[deliver] 生产环境未配置 SMTP，无法发送重置邮件');
    throw new ApiError(503, 'AUTH_DELIVERY_NOT_CONFIGURED', '当前环境未配置邮件服务，暂时无法找回密码');
  }
  /* 开发环境：重置链接打印到控制台，不落 outbox.log */
  console.log(`\n  ┌ 开发投递（未配置邮件服务商）`);
  console.log(`  │ 重置链接（${mask(contact)}）：${resetUrl}`);
  console.log(`  └ 仅本地开发可见，不会写入 outbox.log\n`);
  return { delivered: true, provider: 'dev-console' };
}

/** 注销账号时抹掉与该联系方式相关的开发投递记录 */
function forgetContact(contact) {
  if (!contact || !fs.existsSync(OUTBOX)) return 0;
  let text = '';
  try {
    text = fs.readFileSync(OUTBOX, 'utf8');
  } catch {
    return 0;
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const kept = lines.filter((l) => !l.includes(contact));
  if (kept.length !== lines.length) {
    fs.writeFileSync(OUTBOX, kept.length ? kept.join('\n') + '\n' : '', { encoding: 'utf8', mode: 0o600 });
  }
  return lines.length - kept.length;
}

/** 开发投递日志按天清理，避免验证码长期躺在磁盘上 */
function purgeOutbox(days = OUTBOX_RETENTION_DAYS) {
  if (!DEV_OUTBOX || !fs.existsSync(OUTBOX)) return 0;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  let lines = [];
  try {
    lines = fs.readFileSync(OUTBOX, 'utf8').split('\n').filter((l) => l.trim() !== '');
  } catch {
    return 0;
  }
  const kept = lines.filter((line) => {
    const m = /^\[([^\]]+)\]/.exec(line);
    if (!m) return false;
    const at = Date.parse(m[1]);
    return Number.isFinite(at) && at >= cutoff;
  });
  if (kept.length !== lines.length) {
    fs.writeFileSync(OUTBOX, kept.length ? kept.join('\n') + '\n' : '', { encoding: 'utf8', mode: 0o600 });
  }
  return lines.length - kept.length;
}

module.exports = {
  deliver,
  deliverReset,
  forgetContact,
  purgeOutbox,
  hasProvider,
  transportOf,
  channelStatus,
  anyChannel,
  smtpConfig: () => SMTP.cfg,
  SMTP_CONFIGURED: SMTP.configured,
  IS_PROD,
  ENV,
  DEV_OUTBOX,
  OUTBOX,
  OUTBOX_RETENTION_DAYS,
  HAS_WEBHOOK_SECRET: !!WEBHOOK_SECRET
};
