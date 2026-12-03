'use strict';

const crypto = require('node:crypto');
const { db } = require('./db');
const deliverer = require('./deliver');
const { deliver } = deliverer;
const storage = require('./storage');
const { badRequest, tooMany, unauthorized, conflict, forbiddenAs } = require('./errors');
const { now, dayKey } = require('./time');
const siteConfig = require('./site-config');

const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const COOKIE_NAME = 'ss_sid';
const CONSENT_VERSION = '2026-11-24';
const AUDIT_RETENTION_DAYS = Number(process.env.SHOUSHI_AUDIT_RETENTION_DAYS || 90);
/** 邀请码停用后保留期：隐私政策承诺「停用后一年」。0 表示不清理（不推荐） */
const INVITE_RETENTION_DAYS = Number(process.env.SHOUSHI_INVITE_RETENTION_DAYS || 365);
/** 单个联系方式每天最多发多少条（只在配置了真实网关时生效，见 issueCode 注释） */
const SEND_DAILY_PER_CONTACT = Number(process.env.SHOUSHI_SEND_DAILY_PER_CONTACT || 10);
/** 全站每天最多发多少条，兜住「很多受邀者一起刷」的情况 */
const SEND_DAILY_TOTAL = Number(process.env.SHOUSHI_SEND_DAILY_TOTAL || 120);
/** 邀请码错误次数上限（按 IP 每小时），防止短码被枚举 */
const INVITE_FAIL_PER_IP_HOUR = Number(process.env.SHOUSHI_INVITE_FAIL_PER_IP_HOUR || 20);
/** 自定义邀请码的最短长度：太短会被枚举 */
const INVITE_MIN_LENGTH = 8;

const PURPOSES = new Set(['login', 'bind']);

/* ---------------- 注册闸门 ---------------- */

const splitList = (raw) =>
  String(raw || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const ALLOWED_EMAILS = new Set(splitList(process.env.AUTH_ALLOWED_EMAILS).map((s) => s.toLowerCase()));
const ALLOWED_PHONES = new Set(splitList(process.env.AUTH_ALLOWED_PHONES).map((s) => s.replace(/\D/g, '').slice(-11)));

/**
 * open    任何人都能用验证过的联系方式注册
 * invite  陌生人必须提供有效邀请码；白名单与已有账号不受限
 * closed  只允许已有账号登录，完全不开放注册
 *
 * 未显式配置时：开发环境 open（本地好调试），生产环境 closed（默认最严格）
 */
const REGISTRATION_MODE = (() => {
  const raw = String(process.env.AUTH_REGISTRATION || '').trim().toLowerCase();
  if (['open', 'invite', 'closed'].includes(raw)) return raw;
  return deliverer.IS_PROD ? 'closed' : 'open';
})();

function isAllowlisted(channel, contact) {
  return channel === 'phone' ? ALLOWED_PHONES.has(contact) : ALLOWED_EMAILS.has(contact.toLowerCase());
}

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const hashCode = (code, salt) => crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');

/* ---------------- 密码（v0.7 补丁第一批） ---------------- */

/**
 * 密码哈希用 scrypt（Node 内置，零第三方依赖）。
 *
 * 为什么 scrypt 而不是 bcrypt / argon2：两者都需要原生模块或额外的包，破坏「零依赖」。
 * scrypt 的内存开销参数 N 让它对 GPU/ASIC 暴力破解有较高成本，且是 Node 标准库自带。
 *
 * 存储格式：`scrypt$N$r$p$salt$hash`，把参数一起存进去，将来要调参时能识别旧哈希并兼容。
 */
const PASSWORD_N = 16384;
const PASSWORD_r = 8;
const PASSWORD_p = 1;
const PASSWORD_KEYLEN = 32;
const PASSWORD_MAX_BYTES = 128; // 密码上限（字节），防 DoS：scrypt 对超长输入也照样算

/**
 * 异步 scrypt（补丁（1）§4.6）。
 *
 * 评审指出 `scryptSync` 会阻塞 Node 事件循环：一次校验约几十毫秒，
 * 并发登录时会把**其它所有请求**（包括静态资源）一起卡住。
 * 单机小规模看不出问题，公开后遇到 IP 分布式攻击会被放大。
 *
 * 改用 `crypto.scrypt` 的异步版本：它把计算丢到 libuv 线程池，
 * 事件循环继续处理别的连接。注意默认线程池只有 4 个线程，
 * 所以再加一层「登录总并发上限」防止线程池被占满（见 PASSWORD_CONCURRENCY）。
 */
const scryptAsync = (password, salt, keylen, options) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });

/** 登录/改密的 scrypt 总并发上限：超出排队，避免线程池被占满拖垮整个进程 */
const PASSWORD_CONCURRENCY = siteConfig.resolvePasswordConcurrency().value;
let passwordInFlight = 0;
const passwordQueue = [];

/**
 * 把 scrypt 调用排队执行，超过并发上限的等待。
 * 不抛错、不吞错——只是把 CPU 密集操作挪出事件循环的主线程。
 */
async function withPasswordSlot(fn) {
  if (passwordInFlight >= PASSWORD_CONCURRENCY) {
    await new Promise((resolve) => passwordQueue.push(resolve));
  }
  passwordInFlight += 1;
  try {
    return await fn();
  } finally {
    passwordInFlight -= 1;
    const next = passwordQueue.shift();
    if (next) next();
  }
}

async function hashPassword(password) {
  const pwd = String(password || '');
  if (!pwd) throw badRequest('INVALID_PASSWORD', '密码不能为空');
  if (Buffer.byteLength(pwd, 'utf8') > PASSWORD_MAX_BYTES) {
    throw badRequest('PASSWORD_TOO_LONG', `密码不能超过 ${PASSWORD_MAX_BYTES} 字节`);
  }
  const salt = crypto.randomBytes(16);
  const hash = await withPasswordSlot(() =>
    scryptAsync(pwd, salt, PASSWORD_KEYLEN, { N: PASSWORD_N, r: PASSWORD_r, p: PASSWORD_p })
  );
  return `scrypt$${PASSWORD_N}$${PASSWORD_r}$${PASSWORD_p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const pwd = String(password || '');
  if (!pwd || !stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltHex, hashHex] = parts;
  let expected;
  try {
    expected = Buffer.from(hashHex, 'hex');
  } catch {
    return false;
  }
  if (!expected.length) return false;
  const actual = await withPasswordSlot(() =>
    scryptAsync(pwd, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p)
    })
  );
  return crypto.timingSafeEqual(actual, expected);
}

/* 密码强度：至少 8 位，且不能全数字 / 全字母（否则和「6 位验证码」的强度没区别） */
function validatePasswordStrength(password) {
  const pwd = String(password || '');
  if (pwd.length < 8) throw badRequest('PASSWORD_TOO_SHORT', '密码至少 8 位');
  if (Buffer.byteLength(pwd, 'utf8') > PASSWORD_MAX_BYTES) {
    throw badRequest('PASSWORD_TOO_LONG', `密码不能超过 ${PASSWORD_MAX_BYTES} 字节`);
  }
  if (/^\d+$/.test(pwd)) throw badRequest('PASSWORD_WEAK', '密码不能全为数字');
  if (/^[a-zA-Z]+$/.test(pwd)) throw badRequest('PASSWORD_WEAK', '密码不能全为字母');
  return pwd;
}

/* ---------------- 用户名（v0.7 补丁第一批） ---------------- */

const USERNAME_RE = /^[A-Za-z0-9_]+$/;
const USERNAME_MIN = 3;
const USERNAME_MAX = 20;
/* 保留一些容易混淆 / 冒充系统的用户名 */
const USERNAME_RESERVED = new Set(['admin', 'administrator', 'root', 'system', 'moderator', 'j-magic', 'jmagic', 'official']);

function normalizeUsername(raw) {
  const name = String(raw || '').trim();
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) {
    throw badRequest('INVALID_USERNAME', `用户名需为 ${USERNAME_MIN}–${USERNAME_MAX} 个字符`);
  }
  if (!USERNAME_RE.test(name)) {
    throw badRequest('INVALID_USERNAME', '用户名只能包含字母、数字和下划线');
  }
  if (USERNAME_RESERVED.has(name.toLowerCase())) {
    throw badRequest('USERNAME_RESERVED', '该用户名不可使用');
  }
  return name;
}

function usernameTaken(name, excludeUserId) {
  /* 不区分大小写判重：用户名是给别人看的标识，`Alice` 和 `alice` 不该是两个账号 */
  const row = db
    .prepare('SELECT id FROM users WHERE lower(username) = lower(?) AND (? IS NULL OR id != ?)')
    .get(name, excludeUserId ?? null, excludeUserId ?? null);
  return !!row;
}

function setUsername(userId, raw) {
  const name = normalizeUsername(raw);
  if (usernameTaken(name, userId)) {
    throw conflict('该用户名已被使用');
  }
  try {
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(name, userId);
  } catch (err) {
    /* UNIQUE 索引兜底：并发下上面查重可能都通过，这里捕获约束冲突 */
    if (String(err.message).includes('UNIQUE')) {
      throw conflict('该用户名已被使用');
    }
    throw err;
  }
  return name;
}

/* ---------------- 密码找回（v0.7 补丁第一批） ---------------- */

const RESET_TTL_MS = 30 * 60 * 1000; // 重置链接 30 分钟有效
/** 同一邮箱每小时最多申请多少次重置（补丁（1）§4.1） */
const RESET_PER_CONTACT_HOUR = Number(process.env.SHOUSHI_RESET_PER_CONTACT_HOUR || 5);
/** 同一 IP 每小时最多申请多少次重置（补丁（1）§4.1） */
const RESET_PER_IP_HOUR = Number(process.env.SHOUSHI_RESET_PER_IP_HOUR || 20);

const resetContactBucket = (email) => `pw-reset:contact:${email}`;
const resetIpBucket = (ip) => `pw-reset:ip:${ip}`;

/**
 * 申请重置的限流闸门（补丁（1）§4.1）。
 *
 * 评审指出 v0.7 的 README 与接口契约写着「按联系方式 5 次/小时、按 IP 20 次/小时」，
 * 但代码里根本没有这两个桶——**文档承诺了限流，实现却没有**。
 * 后果是攻击者可以反复为某个已知邮箱申请重置：用户被重置邮件轰炸，
 * 就算攻击者拿不到密码，SMTP 额度与用户耐心也被消耗掉了。
 *
 * 检查与计数放在同一个 IMMEDIATE 事务里（和 issueCode 的发送窗口同一套做法），
 * 否则两个并发请求可能都通过检查、都发信。
 *
 * 占位在**发信之前**；投递失败时精确退还（按 rowid），不误伤别人的计数。
 */
function reserveResetWindow({ email, ip }) {
  const contactBucket = resetContactBucket(email);
  const ipBucket = resetIpBucket(ip);
  const at = now();

  db.exec('BEGIN IMMEDIATE');
  try {
    if (countBucket(ipBucket, 3600 * 1000) >= RESET_PER_IP_HOUR) {
      db.exec('ROLLBACK');
      throw tooMany('同一 IP 申请重置过于频繁，请 1 小时后再试', { retryAfter: 3600 });
    }
    if (countBucket(contactBucket, 3600 * 1000) >= RESET_PER_CONTACT_HOUR) {
      db.exec('ROLLBACK');
      throw tooMany('该邮箱申请重置过于频繁，请 1 小时后再试', { retryAfter: 3600 });
    }
    const contactMark = markBucket(contactBucket, at);
    const ipMark = markBucket(ipBucket, at);
    db.exec('COMMIT');
    return [contactMark, ipMark];
  } catch (err) {
    /* ROLLBACK 在上面已显式执行过的情况不能再执行，否则会报错掩盖真实异常 */
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已在上面回滚过 */
    }
    throw err;
  }
}

/**
 * 退还限流占位（投递失败时用）。
 * 按 rowid 精确删，只删自己占的那两行，不误伤别人的计数。
 */
function releaseResetWindow(marks) {
  return unmarkBuckets(marks);
}

function issuePasswordReset(email) {
  const at = now();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  /**
   * 安全要求：不提示该邮箱是否已注册。
   * 无论有没有这个账号，都返回成功、都生成一个「看起来一样的」令牌，
   * 避免被人用来枚举「哪些邮箱注册了」。
   */
  const token = crypto.randomBytes(32).toString('base64url');
  if (user) {
    /* 多次重置只保留最新：先作废旧令牌，再插入新的 */
    db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(at, user.id);
    db.prepare(
      'INSERT INTO password_resets (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
    ).run(sha256(token), user.id, at + RESET_TTL_MS, at);
  }
  return { token, user: !!user };
}

async function consumePasswordReset(token, newPassword) {
  const tokenHash = sha256(token);
  const row = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(tokenHash);
  if (!row) throw badRequest('RESET_INVALID', '重置链接无效，请重新申请');
  if (row.used_at) throw badRequest('RESET_INVALID', '该链接已被使用，请重新申请');
  if (row.expires_at < now()) throw badRequest('RESET_EXPIRED', '重置链接已过期，请重新申请');

  const pwd = validatePasswordStrength(newPassword);
  const at = now();
  /* 先算哈希（异步、耗时），再开事务写库——
     避免持有写锁时等待 CPU 计算，把其它请求一起卡住 */
  const hash = await hashPassword(pwd);
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(
      hash,
      at,
      row.user_id
    );
    db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(at, tokenHash);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  /* 重置成功撤销该用户全部会话：旧会话里的登录态全部失效，逼着重新登录 */
  revokeAllSessions(row.user_id);
  return { userId: row.user_id };
}

/** 修改密码后旧会话失效：撤销该用户全部会话，由调用方重新签发一个新会话 */
async function changePassword(userId, oldPassword, newPassword) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw unauthorized();
  if (user.password_hash) {
    /* 已经设过密码的，改密码要验证旧密码 */
    if (!(await verifyPassword(oldPassword, user.password_hash))) {
      throw badRequest('OLD_PASSWORD_INVALID', '当前密码不正确');
    }
  }
  const pwd = validatePasswordStrength(newPassword);
  const at = now();
  const hash = await hashPassword(pwd);
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(
    hash,
    at,
    userId
  );
  /* 补丁 §3.3：修改密码后旧会话失效 */
  revokeAllSessions(userId);
  return { changedAt: at };
}

function randomId() {
  return crypto.randomBytes(12).toString('hex');
}

function normalizeContact(channel, raw) {
  if (channel === 'phone') {
    let digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
    if (!/^1[3-9]\d{9}$/.test(digits)) {
      throw badRequest('INVALID_CONTACT', '请输入有效的 11 位手机号');
    }
    return digits;
  }
  if (channel === 'email') {
    const email = String(raw || '').trim().toLowerCase();
    if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) {
      throw badRequest('INVALID_CONTACT', '请输入有效的邮箱地址');
    }
    return email;
  }
  throw badRequest('INVALID_CHANNEL', '不支持的登录方式');
}

function maskContact(contact) {
  if (contact.includes('@')) {
    const [name, domain] = contact.split('@');
    return `${name.slice(0, 2)}***@${domain}`;
  }
  return `${contact.slice(0, 3)}****${contact.slice(-4)}`;
}

function countBucket(bucket, windowMs) {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM throttle WHERE bucket = ? AND at >= ?')
    .get(bucket, now() - windowMs);
  return row ? row.c : 0;
}

function lastBucketAt(bucket) {
  const row = db.prepare('SELECT MAX(at) AS t FROM throttle WHERE bucket = ?').get(bucket);
  return row && row.t ? row.t : 0;
}

/**
 * 占位一行，返回本次插入的 rowid。
 *
 * v0.4 返回 undefined，于是「退款」只能按 (bucket, at) 删。对独占桶（send:*）够用，
 * 但对**共享桶**（send-ip:* 一个 IP 共用、day-total:* 全站共用）会误伤：
 * 两个不同联系方式在同一毫秒占位，其中一个投递失败，退款时按同样的 at 删，
 * 把另一个成功请求的行也删掉了——IP 限流和全站日预算因此被少计。
 * 有了 rowid，每个占位只删自己那一行。
 */
function markBucket(bucket, at = now()) {
  const info = db.prepare('INSERT INTO throttle (bucket, at) VALUES (?, ?)').run(bucket, at);
  return Number(info.lastInsertRowid);
}

/** 按行 ID 精确释放（v0.5）：只删自己占的那些行，绝不按 bucket+at 猜 */
function unmarkBuckets(ids) {
  if (!ids || ids.length === 0) return 0;
  const stmt = db.prepare('DELETE FROM throttle WHERE id = ?');
  let removed = 0;
  ids.forEach((id) => {
    removed += stmt.run(id).changes;
  });
  return removed;
}

const sendBucketOf = (channel, contact) => `send:${channel}:${contact}`;
const ipBucketOf = (ip) => `send-ip:${ip}`;
const dayBucketOf = (channel, contact) => `day:${channel}:${contact}:${dayKey()}`;
const dayTotalBucketOf = () => `day-total:${dayKey()}`;

/**
 * 原子地占用「发送窗口」。
 *
 * v0.3 的问题：先查限流 → 等网关投递（可能几百毫秒）→ 投递成功后才写限流。
 * 两个并发请求在这段窗口里都能通过检查，于是同一号码会收到两条短信。
 *
 * v0.4 改成：检查与占用放在同一个 IMMEDIATE 事务里，先占住再投递；
 * 投递失败时把刚占的几条精确删掉，等于「退款」。
 * v0.5 再修一处：占位行记下自己的 rowid，退款按 rowid 删而不是按 (bucket, at)——
 * 后者在共享桶（同 IP 限流、全站预算）里可能删掉别人的行。
 */
function reserveSendWindow({ channel, contact, ip, withBudget }) {
  const sendBucket = sendBucketOf(channel, contact);
  const ipBucket = ipBucketOf(ip);
  const dayBucket = dayBucketOf(channel, contact);
  const dayTotalBucket = dayTotalBucketOf();
  const at = now();
  const marks = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    const last = lastBucketAt(sendBucket);
    if (last && at - last < RESEND_GAP_MS) {
      const wait = Math.max(1, Math.ceil((RESEND_GAP_MS - (at - last)) / 1000));
      throw tooMany(`发送过于频繁，请 ${wait} 秒后重试`, { retryAfter: wait });
    }
    if (countBucket(sendBucket, 3600 * 1000) >= 5) {
      throw tooMany('该联系方式 1 小时内获取验证码次数过多，请稍后再试', { retryAfter: 600 });
    }
    if (countBucket(ipBucket, 3600 * 1000) >= 20) {
      throw tooMany('当前网络获取验证码过于频繁，请稍后再试', { retryAfter: 600 });
    }
    /* 每日预算只在「真的会产生费用」时才生效：配了服务商才扣 */
    if (withBudget) {
      if (countBucket(dayBucket, 24 * 3600 * 1000) >= SEND_DAILY_PER_CONTACT) {
        throw tooMany('该联系方式今日验证码条数已达上限，请明天再试', { retryAfter: 3600 });
      }
      if (countBucket(dayTotalBucket, 24 * 3600 * 1000) >= SEND_DAILY_TOTAL) {
        throw tooMany('今日全站验证码发送量已达上限，请明天再试', { retryAfter: 3600 });
      }
    }

    marks.push(markBucket(sendBucket, at));
    marks.push(markBucket(ipBucket, at));
    if (withBudget) {
      marks.push(markBucket(dayBucket, at));
      marks.push(markBucket(dayTotalBucket, at));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    at,
    /** 本次占位的行 ID，测试用它核对「只删了自己的行」 */
    ids: marks.slice(),
    release() {
      /* 只删自己占的那几行：共享桶里别人的行动都不动 */
      return unmarkBuckets(marks);
    }
  };
}

/**
 * 把投递结果记进审计表（v0.6）。
 *
 * 监控要回答「最近一小时投递失败几次」，就必须有人把失败记下来。
 * 之前只在 console 里打一行，进程一重启就没了——运维半夜看到的只有「登录不上」。
 *
 * 记的是**结果与原因码**，不记联系方式、不记验证码本身：审计表是长期保存的，
 * 它不该成为另一份用户数据副本。
 */
function logDelivery(ok, channel, purpose, detail, ip) {
  try {
    db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
      null,
      ok ? 'delivery.ok' : 'delivery.fail',
      `${channel}/${purpose}${detail ? ' ' + String(detail).slice(0, 80) : ''}`,
      ip || null,
      now()
    );
  } catch {
    /* 审计写不进去不该让登录失败，但那确实是个问题，交给 stderr */
    console.error('[audit] 投递结果写入失败');
  }
}

/**
 * 发验证码。
 * purpose = 'login'  登录 / 注册：受注册闸门约束
 * purpose = 'bind'   绑定新联系方式：**不受注册闸门约束**，但必须已登录
 *                    （v0.3 的缺陷：绑定也走闸门，closed 模式下本人无法绑第二个联系方式）
 */
async function issueCode({ channel, contact, ip, invite, purpose = 'login', userId = null }) {
  if (!PURPOSES.has(purpose)) throw badRequest('INVALID_PURPOSE', '不支持的验证码用途');

  let gate;
  if (purpose === 'bind') {
    if (!userId) throw unauthorized();
    const owner = findByContact(channel, contact);
    if (owner && owner.id !== userId) {
      throw conflict(channel === 'phone' ? '该手机号已绑定其他账号' : '该邮箱已绑定其他账号');
    }
    if (owner && owner.id === userId) {
      throw badRequest('ALREADY_BOUND', channel === 'phone' ? '该手机号已绑定到当前账号' : '该邮箱已绑定到当前账号');
    }
    gate = { allowed: true, reason: 'bind', invite: null };
  } else {
    /* 注册闸门在发码之前：不合法就不发码、不写限流，避免产生真实短信费用 */
    gate = registrationState(channel, contact, invite, ip);
  }

  const slot = reserveSendWindow({
    channel,
    contact,
    ip,
    withBudget: deliverer.hasProvider(channel)
  });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = crypto.randomBytes(16).toString('hex');
  const at = slot.at;
  const codeId = randomId();

  /**
   * 顺序很重要（v0.5 改）。
   *
   * v0.4 是「先投递 → 后落库」。如果短信已经发出、邮件已经投递，而 INSERT 失败：
   * 用户手里有一个永远验证不过的码，发送窗口和每日预算还都被占着，
   * 而且没有任何记录说明「发出去过」。
   *
   * 现在先落一条 status='pending' 的行，投递成功才置 'active'，失败就删掉。
   * verifyCode 只认 active，所以 pending 行对用户完全不可见，却让
   * 「发出去的码」和「库里的码」始终对得上。
   *
   * 注意「作废旧码」不能提前做：那会让一次失败的重发，连带把用户手上
   * 原本还能用的码作废掉。它和激活放在同一个事务里，成功才生效。
   */
  db.prepare(
    `INSERT INTO auth_codes
       (id, contact, channel, code_hash, salt, created_at, expires_at, attempts, ip, invite, purpose, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending')`
  ).run(codeId, contact, channel, hashCode(code, salt), salt, at, at + CODE_TTL_MS, ip, gate.invite || null, purpose);

  const voidCode = () => {
    db.prepare('DELETE FROM auth_codes WHERE id = ?').run(codeId);
  };

  let delivery;
  try {
    delivery = await deliver(channel, contact, code, purpose);
  } catch (err) {
    voidCode(); // 没发出去，库里也不留
    slot.release(); // 投递失败不占用 60 秒窗口与每日预算
    logDelivery(false, channel, purpose, err && err.code ? `http-${err.status || '?'}/${err.code}` : 'error', ip);
    throw err;
  }
  if (!delivery.delivered) {
    voidCode();
    slot.release();
    logDelivery(false, channel, purpose, 'not-delivered', ip);
    throw badRequest('DELIVERY_FAILED', '验证码发送失败，请稍后重试');
  }
  logDelivery(true, channel, purpose, delivery.provider, ip);

  /* 投递成功：作废该联系方式之前那些没用掉的码，再让这一条生效。同一事务，避免半途 */
  db.exec('BEGIN');
  try {
    db.prepare(
      'UPDATE auth_codes SET consumed_at = ? WHERE contact = ? AND consumed_at IS NULL AND id != ?'
    ).run(at, contact, codeId);
    db.prepare("UPDATE auth_codes SET status = 'active' WHERE id = ?").run(codeId);
    db.exec('COMMIT');
  } catch (err) {
    /**
     * 激活失败（评审（5）§4.2）。
     *
     * 走到这里时邮件/短信**已经发出去了**，但库里没能把这条码置为 active。
     * v0.5 只删了 pending 行就抛错，没有释放发送窗口：
     * 用户手里拿着一个永远验证不过的码，而且 60 秒内连重试都做不到——
     * 这种「既失败又不让重试」的状态是最难自查的。
     *
     * 现在两条补救都做：删掉不可用的码 + 释放窗口与预算，让用户能立刻重来一次。
     * 如果连 ROLLBACK 都失败（库已经不可用），release 仍会尝试执行——
     * 它只是一条 DELETE，失败也无害；原始异常照旧抛给调用方，不被覆盖。
     */
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 事务可能已经被 SQLite 自动回滚，这里不掩盖原始错误 */
    }
    try {
      voidCode();
    } catch {
      /* 同上：删不掉 pending 行不影响「已经放行让用户重试」这件事 */
    }
    slot.release();
    logDelivery(false, channel, purpose, 'activate-failed', ip);
    throw err;
  }

  return {
    expiresIn: Math.floor(CODE_TTL_MS / 1000),
    resendAfter: Math.floor(RESEND_GAP_MS / 1000),
    masked: maskContact(contact),
    devCode: delivery.devCode,
    provider: delivery.provider,
    purpose,
    registration: { mode: REGISTRATION_MODE, reason: gate.reason }
  };
}

function verifyCode({ channel, contact, code, ip, purpose = 'login' }) {
  if (!PURPOSES.has(purpose)) throw badRequest('INVALID_PURPOSE', '不支持的验证码用途');
  const failBucket = `fail:${channel}:${contact}`;
  const failIpBucket = `fail-ip:${ip}`;
  if (countBucket(failIpBucket, 3600 * 1000) >= 30) {
    throw tooMany('验证失败次数过多，请 1 小时后再试', { retryAfter: 3600 });
  }
  if (countBucket(failBucket, 3600 * 1000) >= 10) {
    throw tooMany('该账号验证失败次数过多，请 1 小时后再试', { retryAfter: 3600 });
  }

  const row = db
    .prepare(
      `SELECT * FROM auth_codes
       WHERE contact = ? AND consumed_at IS NULL AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(contact);

  const fail = (code_, message) => {
    markBucket(failBucket);
    markBucket(failIpBucket);
    throw badRequest(code_, message);
  };

  if (!row) fail('CODE_NOT_FOUND', '请先获取验证码');
  if (row.channel !== channel) fail('CODE_CHANNEL_MISMATCH', '验证码与登录方式不匹配');
  /* 用途必须匹配：绑定码不能拿去登录，登录码也不能拿去绑定 */
  if ((row.purpose || 'login') !== purpose) {
    fail(
      'CODE_PURPOSE_MISMATCH',
      purpose === 'login' ? '该验证码用于绑定，不能用于登录' : '该验证码用于登录，不能用于绑定'
    );
  }
  if (row.expires_at < now()) fail('CODE_EXPIRED', '验证码已过期，请重新获取');
  if (row.attempts >= CODE_MAX_ATTEMPTS) {
    throw tooMany('该验证码尝试次数已达上限，请重新获取', { retryAfter: 60 });
  }

  const provided = String(code || '').trim();
  const expected = Buffer.from(row.code_hash, 'hex');
  const actual = Buffer.from(hashCode(provided, row.salt), 'hex');
  const ok = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  if (!ok) {
    db.prepare('UPDATE auth_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    const left = CODE_MAX_ATTEMPTS - (row.attempts + 1);
    fail('CODE_INVALID', left > 0 ? `验证码不正确，还可尝试 ${left} 次` : '验证码不正确，请重新获取');
  }

  db.prepare('UPDATE auth_codes SET consumed_at = ? WHERE id = ?').run(now(), row.id);
  return true;
}

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.display_name,
    username: row.username || null,
    phone: row.phone,
    email: row.email,
    hasPassword: !!row.password_hash,
    avatarFileId: row.avatar_file_id || null,
    publicAvatarFileId: row.avatar_public_file_id || null,
    passwordChangedAt: row.password_changed_at || null,
    consentVersion: row.consent_version,
    consentAt: row.consent_at,
    createdAt: row.created_at
  };
}

function findByContact(channel, contact) {
  const col = channel === 'phone' ? 'phone' : 'email';
  return db.prepare(`SELECT * FROM users WHERE ${col} = ?`).get(contact);
}

/**
 * 判断这个联系方式此刻能不能拿验证码 / 建账号。
 * 返回 { allowed, reason, invite }，不允许时抛 403（都发生在发码之前）。
 *
 * ip 用于「邀请码猜错」的按 IP 计数：随机码空间足够大，但站长可以自定义短码，
 * 短码会被枚举，所以失败也要计数（v0.4）。
 */
function registrationState(channel, contact, invite, ip = '') {
  if (isAllowlisted(channel, contact)) return { allowed: true, reason: 'allowlist', invite: null };
  if (findByContact(channel, contact)) return { allowed: true, reason: 'existing', invite: null };
  if (REGISTRATION_MODE === 'open') return { allowed: true, reason: 'open', invite: null };

  if (REGISTRATION_MODE === 'closed') {
    throw forbiddenAs('REGISTRATION_CLOSED', '当前未开放注册，只有已有账号与白名单联系方式可以登录');
  }

  const failBucket = `invite-fail-ip:${ip || 'unknown'}`;
  if (countBucket(failBucket, 3600 * 1000) >= INVITE_FAIL_PER_IP_HOUR) {
    throw tooMany('邀请码尝试次数过多，请 1 小时后再试', { retryAfter: 3600 });
  }
  const deny = (code_, message) => {
    markBucket(failBucket);
    throw forbiddenAs(code_, message);
  };

  const code = String(invite || '')
    .trim()
    .toUpperCase();
  if (!code) deny('INVITE_REQUIRED', '当前为邀请制，请输入邀请码');
  const row = db.prepare('SELECT * FROM invites WHERE code = ?').get(code);
  /* 无效 / 停用 / 过期统一措辞，避免泄露「这个码存在但停了」 */
  if (!row) deny('INVITE_INVALID', '邀请码无效');
  if (row.disabled_at) deny('INVITE_INVALID', '邀请码无效');
  if (row.expires_at && row.expires_at < now()) deny('INVITE_EXPIRED', '邀请码已过期');
  if (row.used_count >= row.max_uses) deny('INVITE_EXHAUSTED', '邀请码使用次数已用完');
  return { allowed: true, reason: 'invite', invite: code };
}

function consumeInvite(code, userId) {
  if (!code) return;
  const res = db
    .prepare(
      `UPDATE invites SET used_count = used_count + 1
        WHERE code = ? AND disabled_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND used_count < max_uses`
    )
    .run(code, now());
  if (!res.changes) {
    // 条件更新没命中：可能是并发抢走了最后一次，也可能是发码之后被停用/过期
    const row = db.prepare('SELECT * FROM invites WHERE code = ?').get(code);
    if (!row) throw forbiddenAs('INVITE_INVALID', '邀请码无效');
    if (row.disabled_at) throw forbiddenAs('INVITE_INVALID', '该邀请码已停用');
    if (row.expires_at && row.expires_at < now()) throw forbiddenAs('INVITE_EXPIRED', '邀请码已过期');
    throw forbiddenAs('INVITE_EXHAUSTED', '邀请码使用次数已用完');
  }
  db.prepare('INSERT INTO invite_uses (code, user_id, at) VALUES (?, ?, ?)').run(code, userId, now());
}

function findOrCreateUser({ channel, contact, consent, invite, ip = '' }) {
  const existing = findByContact(channel, contact);
  const at = now();
  if (existing) {
    if (existing.consent_version !== CONSENT_VERSION) {
      db.prepare('UPDATE users SET consent_version = ?, consent_at = ? WHERE id = ?').run(
        CONSENT_VERSION,
        at,
        existing.id
      );
      return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id), created: false };
    }
    return { user: existing, created: false };
  }
  if (consent !== true) {
    throw badRequest('CONSENT_REQUIRED', '请先阅读并同意《用户协议》与《隐私政策》');
  }
  /**
   * 建号前再校验一次闸门：发码到提交之间配置可能被改，或邀请码被他人用完。
   *
   * ip 必须传（评审（5）§4.4）：v0.5 漏了它，于是这一步的失败计数全落进
   * `invite-fail-ip:unknown` 一个桶里——不同的人共用一个计数器，
   * 既可能误伤无关请求，也让「按 IP 限制猜码」在最后一道关上失效。
   */
  const gate = registrationState(channel, contact, invite, ip);
  const id = randomId();
  const displayName = channel === 'phone' ? `学习者 ${contact.slice(-4)}` : contact.split('@')[0].slice(0, 16);

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO users (id, phone, email, display_name, consent_version, consent_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      channel === 'phone' ? contact : null,
      channel === 'email' ? contact : null,
      displayName,
      CONSENT_VERSION,
      at,
      at
    );
    consumeInvite(gate.invite, id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(id), created: true };
}

/**
 * 密码登录（v0.7 补丁第一批）。
 *
 * 登录标识只能是「已绑定到账号的联系方式」：手机号或邮箱，或用户名。
 * 用户名不作为登录凭据（补丁 §3.2 明确），所以这里用「邮箱或手机号」查账号。
 * 失败限流独立于验证码的限流：用 `pw-fail:` 桶。
 */
const PASSWORD_FAIL_PER_CONTACT_HOUR = 5;
const PASSWORD_FAIL_PER_IP_HOUR = 20;

async function passwordLogin({ identifier, password, ip }) {
  const idf = String(identifier || '').trim().toLowerCase();
  const contactBucket = `pw-fail:contact:${idf}`;
  const ipBucket = `pw-fail:ip:${ip}`;

  if (countBucket(ipBucket, 3600 * 1000) >= PASSWORD_FAIL_PER_IP_HOUR) {
    throw tooMany('密码错误次数过多，请 1 小时后再试', { retryAfter: 3600 });
  }
  if (countBucket(contactBucket, 3600 * 1000) >= PASSWORD_FAIL_PER_CONTACT_HOUR) {
    throw tooMany('该账号密码错误次数过多，请 1 小时后再试', { retryAfter: 3600 });
  }

  /* 用邮箱或手机号定位账号。用户名不是登录凭据。 */
  let user;
  if (idf.includes('@')) {
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(idf);
  } else {
    const digits = idf.replace(/\D/g, '');
    user = db.prepare('SELECT * FROM users WHERE phone = ?').get(digits);
  }

  const fail = (code, message) => {
    markBucket(contactBucket);
    markBucket(ipBucket);
    throw badRequest(code, message);
  };

  /* 账号不存在或没设密码，都报「账号或密码错误」，不泄露「这个邮箱有没有注册」 */
  if (!user || !user.password_hash) {
    fail('INVALID_CREDENTIALS', '账号或密码错误');
  }
  if (!(await verifyPassword(password, user.password_hash))) {
    fail('INVALID_CREDENTIALS', '账号或密码错误');
  }
  return user;
}

function createSession(userId, ip, ua) {
  const token = crypto.randomBytes(32).toString('base64url');
  const at = now();
  db.prepare(
    `INSERT INTO sessions (id, user_id, created_at, last_seen, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(sha256(token), userId, at, at, at + SESSION_TTL_MS, ip, String(ua || '').slice(0, 200));
  return { token, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

function resolveSession(token) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.id AS sid, s.expires_at, s.last_seen, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`
    )
    .get(sha256(token));
  if (!row) return null;
  if (row.expires_at < now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.sid);
    return null;
  }
  if (now() - row.last_seen > 60 * 1000) {
    db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now(), row.sid);
  }
  return row;
}

function revokeSession(token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sha256(token));
}

function revokeAllSessions(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

function bindContact(userId, channel, contact) {
  const col = channel === 'phone' ? 'phone' : 'email';
  const owner = db.prepare(`SELECT id FROM users WHERE ${col} = ?`).get(contact);
  if (owner && owner.id !== userId) {
    throw conflict(channel === 'phone' ? '该手机号已绑定其他账号' : '该邮箱已绑定其他账号');
  }
  db.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).run(contact, userId);
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
}

function purgeExpired() {
  const at = now();
  const removed = {};
  removed.codes = db.prepare('DELETE FROM auth_codes WHERE expires_at < ?').run(at - 24 * 3600 * 1000).changes;
  removed.sessions = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(at).changes;
  removed.throttle = db.prepare('DELETE FROM throttle WHERE at < ?').run(at - 24 * 3600 * 1000).changes;
  removed.audit = db
    .prepare('DELETE FROM audit WHERE at < ?')
    .run(at - AUDIT_RETENTION_DAYS * 24 * 3600 * 1000).changes;

  /* 邀请码：隐私政策承诺「停用后一年」。先删该码的使用记录，再删码本身 */
  if (INVITE_RETENTION_DAYS > 0) {
    const cutoff = at - INVITE_RETENTION_DAYS * 24 * 3600 * 1000;
    const stale = db
      .prepare('SELECT code FROM invites WHERE disabled_at IS NOT NULL AND disabled_at < ?')
      .all(cutoff)
      .map((r) => r.code);
    let uses = 0;
    stale.forEach((code) => {
      uses += db.prepare('DELETE FROM invite_uses WHERE code = ?').run(code).changes;
      db.prepare('DELETE FROM invites WHERE code = ?').run(code);
    });
    /* 码已不存在（手动删过）但记录还留着的，同样按时间清理 */
    uses += db
      .prepare('DELETE FROM invite_uses WHERE at < ? AND code NOT IN (SELECT code FROM invites)')
      .run(cutoff).changes;
    removed.invites = stale.length;
    removed.inviteUses = uses;
  } else {
    removed.invites = 0;
    removed.inviteUses = 0;
  }

  try {
    removed.outbox = deliverer.purgeOutbox();
  } catch {
    removed.outbox = 0;
  }
  try {
    /* 注销时删不掉的文件在这里重试；一直失败就继续留在队列里 */
    const r = storage.retryPendingDeletes();
    removed.pendingRetried = r.tried;
    removed.pendingLeft = r.left;
  } catch {
    removed.pendingRetried = 0;
    removed.pendingLeft = 0;
  }
  return removed;
}

/** 注销时按联系方式清干净：验证码、限流桶（含每日预算桶）、开发投递明文 */
function forgetContact(contact) {
  if (!contact) return { codes: 0, throttle: 0, outbox: 0 };
  const codes = db.prepare('DELETE FROM auth_codes WHERE contact = ?').run(contact).changes;
  let throttle = 0;
  ['phone', 'email'].forEach((ch) => {
    throttle += db
      .prepare('DELETE FROM throttle WHERE bucket IN (?, ?)')
      .run(`send:${ch}:${contact}`, `fail:${ch}:${contact}`).changes;
    /* 每日预算桶带日期后缀，用前缀匹配清掉该联系方式的全部历史 */
    throttle += db
      .prepare('DELETE FROM throttle WHERE bucket LIKE ?')
      .run(`day:${ch}:${contact}:%`).changes;
  });
  const outbox = deliverer.forgetContact(contact);
  return { codes, throttle, outbox };
}

/** 生成邀请码（运维脚本用）。自定义码不得短于 8 位，否则等于给自己开枚举入口 */
function createInvite({ code, note = '', maxUses = 1, days = null } = {}) {
  const custom = String(code || '').replace(/[^A-Za-z0-9-]/g, '');
  if (code && custom.length < INVITE_MIN_LENGTH) {
    throw badRequest('INVITE_TOO_SHORT', `自定义邀请码至少 ${INVITE_MIN_LENGTH} 位（太短会被枚举）`);
  }
  const finalCode = (custom || crypto.randomBytes(4).toString('hex')).toUpperCase();
  const at = now();
  db.prepare(
    'INSERT INTO invites (code, note, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)'
  ).run(finalCode, String(note).slice(0, 80), Math.max(1, Number(maxUses) || 1), days ? at + days * 86400000 : null, at);
  return finalCode;
}

module.exports = {
  CODE_TTL_MS,
  RESEND_GAP_MS,
  CODE_MAX_ATTEMPTS,
  COOKIE_NAME,
  CONSENT_VERSION,
  AUDIT_RETENTION_DAYS,
  INVITE_RETENTION_DAYS,
  INVITE_MIN_LENGTH,
  SEND_DAILY_PER_CONTACT,
  SEND_DAILY_TOTAL,
  INVITE_FAIL_PER_IP_HOUR,
  REGISTRATION_MODE,
  normalizeContact,
  maskContact,
  isAllowlisted,
  registrationState,
  issueCode,
  verifyCode,
  mapUser,
  findOrCreateUser,
  createSession,
  resolveSession,
  revokeSession,
  revokeAllSessions,
  bindContact,
  forgetContact,
  createInvite,
  purgeExpired,
  sha256,
  hashPassword,
  verifyPassword,
  validatePasswordStrength,
  normalizeUsername,
  usernameTaken,
  setUsername,
  issuePasswordReset,
  consumePasswordReset,
  changePassword,
  passwordLogin,
  reserveResetWindow,
  releaseResetWindow,
  RESET_PER_CONTACT_HOUR,
  RESET_PER_IP_HOUR,
  RESET_TTL_MS
};
