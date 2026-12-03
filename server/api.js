'use strict';

const crypto = require('node:crypto');
const { db, SCHEMA_VERSION } = require('./db');
const auth = require('./auth');
const storage = require('./storage');
const deliverer = require('./deliver');
const siteConfig = require('./site-config');
const phonetic = require('./phonetic');
const { now, dayKey, addDays, isDay, rangeDays, splitByDay, dayStart } = require('./time');
const { allocateByDay, clampTimerSeconds } = require('./segment');
const { badRequest, unauthorized, forbidden, notFound, tooMany, conflict, conflictAs, ApiError } = require('./errors');
const secondBatch = require('./second-batch');
const { purgeAccount, noteInconsistency, deleteStoredAndQueue } = require('./account-purge');

const uid = () => crypto.randomBytes(10).toString('hex');
const clampInt = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const asBool = (v) => v === true || v === 1 || v === '1' || v === 'true';

/**
 * 写一条审计。
 *
 * 审计写失败**不应该**让用户的操作失败——但也不能静默丢掉，
 * 所以 catch 之后往 stderr 打一行，由监控去发现。
 */
function writeAudit(userId, action, detail, ip) {
  try {
    db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
      userId || null,
      action,
      String(detail || '').slice(0, 200),
      ip || null,
      now()
    );
  } catch (err) {
    console.error(`[audit] 写入失败 action=${action}：${err.message}`);
  }
}

/* ---------------- 通用读取 ---------------- */

function mapTask(row) {
  return {
    id: row.id,
    title: row.title,
    note: row.note || '',
    priority: row.priority,
    day: row.day,
    done: !!row.done,
    doneAt: row.done_at,
    position: row.position,
    carriedFrom: row.carried_from,
    seriesId: row.series_id || null,
    createdAt: row.created_at
  };
}

function tasksOf(userId, day) {
  return db
    .prepare(
      `SELECT * FROM tasks WHERE user_id = ? AND day = ?
       ORDER BY CASE priority WHEN 'q1' THEN 1 WHEN 'q2' THEN 2 WHEN 'q3' THEN 3 ELSE 4 END,
                position ASC, created_at ASC`
    )
    .all(userId, day)
    .map(mapTask);
}

function focusSecondsOf(userId, day) {
  const row = db
    .prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM study_sessions WHERE user_id = ? AND day = ?')
    .get(userId, day);
  return row ? row.s : 0;
}

function daySet(sql, userId) {
  const rows = db.prepare(sql).all(userId);
  return new Set(rows.map((r) => r.day));
}

function streakEndingToday(set, today, allowYesterday = true) {
  let cursor = set.has(today) ? today : allowYesterday ? addDays(today, -1) : null;
  if (!cursor) return 0;
  let count = 0;
  while (set.has(cursor)) {
    count += 1;
    cursor = addDays(cursor, -1);
  }
  return count;
}

function longestStreak(set) {
  if (!set.size) return 0;
  const days = Array.from(set).sort();
  let best = 1;
  let cur = 1;
  for (let i = 1; i < days.length; i += 1) {
    if (addDays(days[i - 1], 1) === days[i]) cur += 1;
    else cur = 1;
    best = Math.max(best, cur);
  }
  return best;
}

function summaryOf(userId, day) {
  const tasks = tasksOf(userId, day);
  const done = tasks.filter((t) => t.done).length;
  const learnDays = daySet('SELECT DISTINCT day FROM study_sessions WHERE user_id = ?', userId);
  const checkinDays = daySet('SELECT day FROM checkins WHERE user_id = ?', userId);
  const checkedIn = checkinDays.has(day);
  return {
    total: tasks.length,
    done,
    focusSeconds: focusSecondsOf(userId, day),
    allDone: tasks.length > 0 && done === tasks.length,
    checkedIn,
    learningStreak: streakEndingToday(learnDays, day),
    checkinStreak: streakEndingToday(checkinDays, day, false),
    learningDays: learnDays.size,
    checkinDays: checkinDays.size,
    checkinLongest: longestStreak(checkinDays),
    learningLongest: longestStreak(learnDays)
  };
}

/* ---------------- 打卡一致性 ---------------- */

function dayCounts(userId, day) {
  const row = db
    .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM tasks WHERE user_id = ? AND day = ?')
    .get(userId, day);
  return { total: row.total, done: row.done };
}

/**
 * 严格口径（v0.3 修正）：
 * 「已打卡」只表示「当日任务全部完成」这一状态。任何让该断言不再成立的操作
 * （取消完成、删除已完成任务、新增未完成任务）都撤销当日打卡记录，
 * 保证 checkins 表里存在的行永远等价于「当天确实全部完成」。
 *
 * @returns {boolean} 是否发生了撤销
 */
function reconcileCheckin(userId, day) {
  const exists = db.prepare('SELECT 1 AS x FROM checkins WHERE user_id = ? AND day = ?').get(userId, day);
  if (!exists) return false;
  const { total, done } = dayCounts(userId, day);
  if (total > 0 && done === total) return false;
  db.prepare('DELETE FROM checkins WHERE user_id = ? AND day = ?').run(userId, day);
  return true;
}

/* ---------------- 认证 ---------------- */

/**
 * 发码接口只发登录码。
 * v0.3 允许在这里传 purpose=bind，但要等码发出去之后才检查登录态——
 * 等于陌生人也能触发一条真实短信。现在直接拒绝，绑定请走 /auth/bind/code。
 */
const sendCode = async (ctx) => {
  const channel = String(ctx.body.channel || '');
  const contact = auth.normalizeContact(channel, ctx.body.contact);
  if (ctx.body.purpose && ctx.body.purpose !== 'login') {
    throw badRequest('INVALID_PURPOSE', '该接口只发送登录验证码，绑定请使用 /api/auth/bind/code');
  }
  const result = await auth.issueCode({ channel, contact, ip: ctx.ip, invite: ctx.body.invite, purpose: 'login' });
  return {
    body: {
      ...result,
      message: result.devCode
        ? '开发模式：验证码未真实发送，见下方提示或服务器控制台'
        : '验证码已发送，5 分钟内有效'
    }
  };
};

/**
 * 注册策略 + **实际可用的登录通道**（v0.5）。
 *
 * v0.4 固定返回 `channel: 'both'`：只配了邮件网关的部署里，登录页照样显示手机号，
 * 用户点进去才收到 503。把「服务端没配」伪装成「你输错了」，是最难自查的一类误导。
 *
 * 现在如实回 `channels`。前端据此隐藏入口，但**服务端仍然硬失败**——
 * 隐藏按钮只是减少困惑，不是安全边界。
 * `channel` 字段保留，兼容不认识 `channels` 的旧前端。
 */
const authOptions = async () => {
  const channels = deliverer.channelStatus();
  const usable = [];
  if (channels.phone) usable.push('phone');
  if (channels.email) usable.push('email');
  return {
    body: {
      registration: auth.REGISTRATION_MODE,
      needsInvite: auth.REGISTRATION_MODE === 'invite',
      allowlistConfigured: process.env.AUTH_ALLOWED_EMAILS || process.env.AUTH_ALLOWED_PHONES ? true : false,
      channels: { phone: channels.phone, email: channels.email },
      deliveryMode: channels.mode,
      channel: usable.length === 2 ? 'both' : usable[0] || 'none',
      consentVersion: auth.CONSENT_VERSION
    }
  };
};

const login = async (ctx) => {
  const channel = String(ctx.body.channel || '');
  const contact = auth.normalizeContact(channel, ctx.body.contact);
  auth.verifyCode({ channel, contact, code: ctx.body.code, ip: ctx.ip, purpose: 'login' });
  const { user, created } = auth.findOrCreateUser({
    channel,
    contact,
    consent: ctx.body.consent,
    invite: ctx.body.invite,
    /* 闸门的二次校验也要按真实 IP 计数，否则最后一道关等于没有按 IP 限制 */
    ip: ctx.ip
  });
  const session = auth.createSession(user.id, ctx.ip, ctx.req.headers['user-agent']);
  db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
    user.id,
    created ? 'account.create' : 'auth.login',
    channel,
    ctx.ip,
    now()
  );
  return {
    headers: {
      'Set-Cookie': `ss_sid=${encodeURIComponent(session.token)}; Path=/; Max-Age=${session.maxAge}; HttpOnly; SameSite=Lax${
        ctx.secure ? '; Secure' : ''
      }`
    },
    body: { user: auth.mapUser(user), created }
  };
};

const logout = async (ctx) => {
  auth.revokeSession(ctx.token);
  return {
    headers: { 'Set-Cookie': 'ss_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' },
    body: { ok: true }
  };
};

/**
 * 密码登录（v0.7 补丁第一批）。
 * 用邮箱或手机号 + 密码登录，签发新会话。用户名不作为登录凭据（补丁 §3.2）。
 */
const loginWithPassword = async (ctx) => {
  const identifier = String(ctx.body.identifier || '').trim();
  const password = String(ctx.body.password || '');
  if (!identifier) throw badRequest('MISSING_IDENTIFIER', '请输入邮箱或手机号');
  if (!password) throw badRequest('MISSING_PASSWORD', '请输入密码');

  const user = await auth.passwordLogin({ identifier, password, ip: ctx.ip });
  const session = auth.createSession(user.id, ctx.ip, ctx.req.headers['user-agent']);
  db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
    user.id,
    'auth.login',
    'password',
    ctx.ip,
    now()
  );
  return {
    headers: {
      'Set-Cookie': `ss_sid=${encodeURIComponent(session.token)}; Path=/; Max-Age=${session.maxAge}; HttpOnly; SameSite=Lax${
        ctx.secure ? '; Secure' : ''
      }`
    },
    body: { user: auth.mapUser(user) }
  };
};

/**
 * 申请找回密码（v0.7 补丁第一批；补丁（1）§4.1 / §4.2 / §4.5 修订）。
 *
 * 三条硬要求：
 *   1. **不提示邮箱是否已注册**：响应体永远一样。
 *   2. **独立限流**：同一邮箱 5 次/小时、同 IP 20 次/小时。
 *      没有它，攻击者能反复为已知邮箱申请重置，把用户炸成邮件炸弹。
 *   3. **响应时间不能泄露账号是否存在**：真实发信要走 SMTP（几百毫秒到几秒），
 *      不存在的邮箱立刻返回——攻击者只要掐表就能枚举出注册邮箱。
 *      做法见下面的「等时投递」。
 */

/**
 * 等时投递：让「存在的邮箱」和「不存在的邮箱」的响应耗时接近。
 *
 * 做法不是「给不存在的邮箱补一段固定延时」——那需要先知道 SMTP 要多久，
 * 而 SMTP 的耗时随服务商波动，固定值永远对不上。
 *
 * 真正靠得住的是**反过来**：不管邮箱存不存在，都走同一条「算一个耗时 → 等这么久」的路径。
 * 具体分两步：
 *   1. **存在**：先把信投出去（这才是真实耗时来源），拿到本次投递耗时。
 *   2. **不存在**：等一个**标定值**——由历史投递耗时估算出来的中位数。
 * 两条路径最后都保证「从进入接口到返回，至少经过了标定耗时」。
 *
 * 标定值怎么来？用一个进程内的滑动窗口，记录最近 N 次真实投递的耗时。
 * 一开始没有样本，用保守的默认值（RESET_TIMING_FLOOR_MS）。
 * 这意味着：
 *   - 刚启动时两条路径都等默认值 → 一样慢 → 不可区分；
 *   - 跑了一阵后标定值贴近真实 SMTP 耗时 → 两条路径依然一样慢。
 *
 * 残留风险（如实记录在 docs/04）：如果标定值长期高于真实 SMTP 耗时，
 * 不存在的邮箱会显得「更慢」；如果低于，存在的邮箱会显得「更慢」。
 * 两者都是弱信号，且方向不固定（不是「存在就更慢」这种可直接二分的信号）。
 * 彻底消除需要异步队列 + 固定响应延迟，那是架构级改动，不在补丁（1）范围内。
 */
const RESET_TIMING_FLOOR_MS = Number(process.env.SHOUSHI_RESET_TIMING_FLOOR_MS || 400);
const RESET_TIMING_SAMPLES = 12;
const resetTimingSamples = [];

function noteResetTiming(ms) {
  resetTimingSamples.push(Math.max(0, Math.round(ms)));
  if (resetTimingSamples.length > RESET_TIMING_SAMPLES) resetTimingSamples.shift();
}

/** 标定值：最近投递耗时的中位数；没样本时用保守下限 */
function calibratedResetDelay() {
  if (!resetTimingSamples.length) return RESET_TIMING_FLOOR_MS;
  const sorted = [...resetTimingSamples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.max(RESET_TIMING_FLOOR_MS, sorted[mid]);
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const requestPasswordReset = async (ctx) => {
  const email = String(ctx.body.email || '').trim().toLowerCase();
  if (!email || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) {
    throw badRequest('INVALID_EMAIL', '请输入有效的邮箱地址');
  }

  /* ---- 限流：先占窗口，超限直接 429（不再往下走） ---- */
  const marks = auth.reserveResetWindow({ email, ip: ctx.ip });

  const startedAt = Date.now();
  const target = calibratedResetDelay();
  let deliveryError = null;

  try {
    const { token, user } = auth.issuePasswordReset(email);
    if (user) {
      /* 构造重置链接。**只用可信公共地址**，绝不拼请求的 Host 头（补丁（1）§4.2） */
      const publicBase = siteConfig.resolvePublicBase({ isProd: deliverer.IS_PROD });
      if (!publicBase.trusted) {
        /* 拿不到可信地址就不发信——宁可让用户知道「暂时不可用」，
           也不能发一个可能指向攻击者域名的链接 */
        deliveryError = new ApiError(
          503,
          'PUBLIC_URL_NOT_CONFIGURED',
          '重置功能暂时不可用：服务端没有配置可信站点地址，请联系管理员'
        );
        throw deliveryError;
      }
      const resetUrl = siteConfig.buildResetUrl(publicBase.base, token);
      const t0 = Date.now();
      await deliverer.deliverReset(email, resetUrl);
      noteResetTiming(Date.now() - t0);
    }
  } catch (err) {
    deliveryError = err;
  }

  /* 等到标定耗时，让两条路径的响应时间接近（§4.5） */
  const elapsed = Date.now() - startedAt;
  if (elapsed < target) await sleepMs(target - elapsed);

  /* 投递失败要退还限流占位，否则用户会因一次 SMTP 抖动就等一小时 */
  if (deliveryError) {
    auth.releaseResetWindow(marks);
    /* 生产环境投递失败是真故障，该让调用方知道；
       但**不区分**「邮箱不存在」和「投递失败」——那又会泄露账号状态。
       所以：生产环境抛通用错误，开发环境原样抛出方便调试。 */
    if (deliveryError.status && deliveryError.status !== 503) {
      throw deliveryError;
    }
    throw new ApiError(
      deliveryError.status || 502,
      deliveryError.code || 'RESET_DELIVERY_FAILED',
      '重置邮件发送失败，请稍后重试'
    );
  }

  /* 无论发没发，都回同一句话，防止枚举 */
  return {
    body: {
      ok: true,
      message: '如果这个邮箱已注册，我们已发送一封重置邮件，请查收（30 分钟内有效）'
    }
  };
};

/**
 * 用重置令牌设置新密码（v0.7 补丁第一批）。
 * 令牌单次使用、限时；成功后作废旧令牌并撤销该用户全部会话。
 */
const confirmPasswordReset = async (ctx) => {
  const token = String(ctx.body.token || '').trim();
  const password = String(ctx.body.password || '');
  if (!token) throw badRequest('MISSING_TOKEN', '缺少重置令牌');
  await auth.consumePasswordReset(token, password);
  return { body: { ok: true, message: '密码已重置，请用新密码登录' } };
};

/**
 * 绑定第二个联系方式：发码不受注册闸门约束（v0.4 修复）。
 * 前提是已登录 —— 路由层已标 needAuth，这里再断言一次，避免将来改路由时静默放宽。
 */
const bindCode = async (ctx) => {
  if (!ctx.user) throw unauthorized();
  const channel = String(ctx.body.channel || '');
  const contact = auth.normalizeContact(channel, ctx.body.contact);
  const result = await auth.issueCode({
    channel,
    contact,
    ip: ctx.ip,
    purpose: 'bind',
    userId: ctx.user.id
  });
  return { body: { ...result } };
};

const bind = async (ctx) => {
  const channel = String(ctx.body.channel || '');
  const contact = auth.normalizeContact(channel, ctx.body.contact);
  auth.verifyCode({ channel, contact, code: ctx.body.code, ip: ctx.ip, purpose: 'bind' });
  const user = auth.bindContact(ctx.user.id, channel, contact);
  return { body: { user } };
};

/* ---------------- 账号 ---------------- */

const me = async (ctx) => {
  const day = dayKey();
  return {
    body: {
      user: { ...auth.mapUser(ctx.user), isAdmin: secondBatch.isAdmin(ctx) },
      day,
      consentVersion: auth.CONSENT_VERSION
    }
  };
};

const updateMe = async (ctx) => {
  const name = String(ctx.body.name || '').trim();
  if (!name || name.length > 24) throw badRequest('INVALID_NAME', '昵称需为 1–24 个字符');
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, ctx.user.id);
  return { body: { user: auth.mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id)) } };
};

/**
 * 设置用户名（v0.7 补丁第一批）。
 * 补丁 §3.2：唯一、长度限制、字母数字下划线、不区分大小写判重但保留原大小写、
 * 不作为登录凭据。显示转义由前端 ui.esc 负责（服务端只存、不渲染 HTML）。
 */
const setUsername = async (ctx) => {
  const name = auth.setUsername(ctx.user.id, ctx.body.username);
  return { body: { user: auth.mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id)) } };
};

/**
 * 设置 / 修改密码（v0.7 补丁第一批）。
 * 已设过密码的要验证旧密码；改完撤销全部旧会话，重新签发一个新会话给当前用户。
 */
const setPassword = async (ctx) => {
  const oldPassword = String(ctx.body.oldPassword || '');
  const newPassword = String(ctx.body.password || '');
  await auth.changePassword(ctx.user.id, oldPassword, newPassword);
  /* 旧会话已全部失效，给当前用户重新签发一个，避免刚改完就被踢下线 */
  const session = auth.createSession(ctx.user.id, ctx.ip, ctx.req.headers['user-agent']);
  return {
    headers: {
      'Set-Cookie': `ss_sid=${encodeURIComponent(session.token)}; Path=/; Max-Age=${session.maxAge}; HttpOnly; SameSite=Lax${
        ctx.secure ? '; Secure' : ''
      }`
    },
    body: { ok: true, message: '密码已更新' }
  };
};

/**
 * 上传头像（v0.7 补丁第一批）。
 * 前端裁剪后以 base64 上传（JSON body），服务端校验类型与大小，存到独立目录。
 * 只允许 PNG / JPEG / WebP。
 */
const uploadAvatar = async (ctx) => {
  const dataUrl = String(ctx.body.avatar || '');
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw badRequest('INVALID_AVATAR', '头像格式不正确（需 PNG / JPEG / WebP）');
  const mime = m[1];
  let buffer;
  try {
    buffer = Buffer.from(m[2], 'base64');
  } catch {
    throw badRequest('INVALID_AVATAR', '头像数据无法解析');
  }
  let saved;
  try {
    saved = storage.saveAvatar({ userId: ctx.user.id, mime, buffer });
  } catch (err) {
    const map = {
      UNSUPPORTED_AVATAR: ['UNSUPPORTED_AVATAR', '仅支持 PNG / JPEG / WebP 头像'],
      AVATAR_TOO_LARGE: ['AVATAR_TOO_LARGE', '头像不能超过 2 MB'],
      EMPTY_FILE: ['EMPTY_FILE', '头像为空']
    };
    const [code, message] = map[err.message] || ['UPLOAD_FAILED', '头像保存失败，请稍后重试'];
    throw new ApiError(err.status || 400, code, message);
  }
  /* 替换头像时删掉旧文件（先存新的、再删旧的，避免失败时头像消失）。
   *
   * 补丁（1）§4.3：删除失败不能被忽略。
   * v0.7 这里是 `storage.removeAvatar(old)`——返回值直接丢掉。
   * 于是文件被占用或权限异常时，旧头像留在磁盘上，而数据库已经指向新头像，
   * 系统不会重试，孤儿文件永远积累下去。
   * 现在：失败就进 pending_deletes 队列（维护任务会重试），并写审计留痕。 */
  const old = ctx.user.avatar_file_id;
  db.prepare('UPDATE users SET avatar_file_id = ? WHERE id = ?').run(saved.fileId, ctx.user.id);
  if (old) {
    const r = storage.removeAvatar(old);
    if (!r.ok) {
      storage.queuePending({
        userId: ctx.user.id,
        storageKey: old,
        kind: 'avatar',
        reason: r.error || 'unknown'
      });
      writeAudit(ctx.user.id, 'avatar.delete.deferred', `旧头像 ${old} 删除失败：${r.error || 'unknown'}`, ctx.ip);
    }
  }
  return { body: { avatarFileId: saved.fileId } };
};

/** 恢复默认头像（v0.7 补丁第一批；补丁（1）§4.3 修订） */
const removeAvatarHandler = async (ctx) => {
  const old = ctx.user.avatar_file_id;
  let deferred = false;
  if (old) {
    db.prepare('UPDATE users SET avatar_file_id = NULL WHERE id = ?').run(ctx.user.id);
    const r = storage.removeAvatar(old);
    if (!r.ok) {
      /* 删不掉也要排队重试，并让调用方知道「文件还在，稍后清理」 */
      deferred = true;
      storage.queuePending({
        userId: ctx.user.id,
        storageKey: old,
        kind: 'avatar',
        reason: r.error || 'unknown'
      });
      writeAudit(ctx.user.id, 'avatar.delete.deferred', `头像 ${old} 删除失败，已排队：${r.error || 'unknown'}`, ctx.ip);
    }
  }
  return {
    body: {
      ok: true,
      avatarFileId: null,
      /* 明确告诉前端：数据库里已经清掉了，但磁盘文件留待后台清理 */
      deferredCleanup: deferred
    }
  };
};

/**
 * 读取头像（v0.7 补丁第一批）。
 *
 * 补丁 §3.5 的验收标准是「其他用户不能读取私有头像」，所以**只有本人能读自己的头像**。
 * 未登录 401（needAuth），登录但不是本人 → 404。
 *
 * 用 404 而不是 403：403 会告诉别人「这个账号确实存在、只是没权限」，
 * 那本身就是一条信息泄露。本项目对越权访问统一用 404（见 docs/04 T8）。
 *
 * 将来做公开资料库 / 讨论区时，若要让别人看到作者头像，
 * 应当另加一个「公开头像」维度，而不是把这里的私有读取放开。
 */
const getAvatar = async (ctx) => {
  if (ctx.params.id !== ctx.user.id) throw notFound('该用户未设置头像');
  const row = db.prepare('SELECT avatar_file_id FROM users WHERE id = ?').get(ctx.params.id);
  if (!row || !row.avatar_file_id) {
    /* 无头像：返回 404，前端据此显示默认占位 */
    throw notFound('该用户未设置头像');
  }
  const p = storage.avatarPath(row.avatar_file_id);
  if (!p) throw notFound('头像文件已丢失');
  const data = require('node:fs').readFileSync(p.path);
  const mime = p.ext === '.png' ? 'image/png' : p.ext === '.webp' ? 'image/webp' : 'image/jpeg';
  ctx.res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': data.length,
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
  });
  ctx.res.end(data);
  return null;
};

const exportData = async (ctx) => {
  const userId = ctx.user.id;
  const payload = {
    exportedAt: new Date().toISOString(),
    /* 唯一来源是 db.js 的 SCHEMA_VERSION；v0.4 这里写死 3，和文档对不上 */
    schemaVersion: SCHEMA_VERSION,
    account: auth.mapUser(ctx.user),
    tasks: db.prepare('SELECT * FROM tasks WHERE user_id = ?').all(userId),
    studySessions: db.prepare('SELECT * FROM study_sessions WHERE user_id = ?').all(userId),
    checkins: db.prepare('SELECT day, created_at FROM checkins WHERE user_id = ?').all(userId),
    files: db.prepare('SELECT id, name, mime, size, sha256, created_at FROM files WHERE user_id = ?').all(userId),
    words: db.prepare('SELECT * FROM words WHERE user_id = ?').all(userId),
    wordGoals: db
      .prepare('SELECT daily_target, streak_target, created_at, updated_at FROM word_goals WHERE user_id = ?')
      .all(userId),
    wordCheckins: db
      .prepare('SELECT day, reviewed, target, created_at FROM word_checkins WHERE user_id = ?')
      .all(userId),
    wordReviews: db.prepare('SELECT word_id, day, at FROM word_reviews WHERE user_id = ?').all(userId),
    mistakes: db.prepare('SELECT * FROM mistakes WHERE user_id = ?').all(userId),
    favorites: db.prepare('SELECT quote_id, added_at FROM favorites WHERE user_id = ?').all(userId)
  };
  return {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="shoushi-export-${dayKey()}.json"`
    },
    body: payload,
    raw: true
  };
};

/* 删盘 + 失败入队、以及「账号销毁」的实现都移到了 account-purge.js：
   注销（本人）与管理员强制注销必须走同一段代码，否则两边的清理范围迟早不一致。 */

const deleteAccount = async (ctx) => {
  if (String(ctx.body.confirm || '') !== 'DELETE') {
    throw badRequest('CONFIRM_REQUIRED', '请输入 DELETE 以确认注销');
  }
  const result = purgeAccount({
    userId: ctx.user.id,
    contacts: [ctx.user.phone, ctx.user.email].filter(Boolean),
    avatarFileId: ctx.user.avatar_file_id,
    avatarPublicFileId: ctx.user.avatar_public_file_id
  });
  /* 账号还在（数据库删除失败）时**不能**清 Cookie：把人踢下线、重登发现账号还在，
     比直接报错更让人困惑（评审（5）§4.3）。只有确实删掉了才清。 */
  const deleted = result.stage !== 'database';
  return {
    ...(deleted
      ? { headers: { 'Set-Cookie': 'ss_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' } }
      : {}),
    body: result
  };
};

/* ---------------- 今日与任务 ---------------- */

const getToday = async (ctx) => {
  const day = ctx.query.get('day') || dayKey();
  const recent = db
    .prepare('SELECT * FROM study_sessions WHERE user_id = ? ORDER BY ended_at DESC LIMIT 6')
    .all(ctx.user.id)
    .map((r) => ({ id: r.id, mode: r.mode, day: r.day, seconds: r.seconds, endedAt: r.ended_at }));
  return {
    body: {
      day,
      tasks: tasksOf(ctx.user.id, day),
      recentSessions: recent,
      summary: summaryOf(ctx.user.id, day),
      timer: readTimer(ctx.user.id)
    }
  };
};

const createTask = async (ctx) => {
  const title = String(ctx.body.title || '').trim();
  if (!title || title.length > 80) throw badRequest('INVALID_TITLE', '任务需为 1–80 个字符');
  const priority = ['q1', 'q2', 'q3', 'q4'].includes(ctx.body.priority) ? ctx.body.priority : 'q2';
  const day = ctx.body.day && /^\d{4}-\d{2}-\d{2}$/.test(ctx.body.day) ? ctx.body.day : dayKey();
  const posRow = db
    .prepare('SELECT COALESCE(MAX(position), -1) AS p FROM tasks WHERE user_id = ? AND day = ?')
    .get(ctx.user.id, day);
  const id = uid();
  db.prepare(
    `INSERT INTO tasks (id, user_id, title, note, priority, day, done, position, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(id, ctx.user.id, title, String(ctx.body.note || '').slice(0, 200), priority, day, posRow.p + 1, now());
  /* 新增未完成任务会让「全部完成」不再成立，若当天已打卡则撤销 */
  const checkinRevoked = reconcileCheckin(ctx.user.id, day);
  return {
    status: 201,
    body: {
      task: mapTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)),
      summary: summaryOf(ctx.user.id, day),
      checkinRevoked
    }
  };
};

const patchTask = async (ctx) => {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('任务不存在');
  const fields = [];
  const values = [];
  if (typeof ctx.body.title === 'string') {
    const title = ctx.body.title.trim();
    if (!title || title.length > 80) throw badRequest('INVALID_TITLE', '任务需为 1–80 个字符');
    fields.push('title = ?');
    values.push(title);
  }
  if (typeof ctx.body.note === 'string') {
    fields.push('note = ?');
    values.push(ctx.body.note.slice(0, 200));
  }
  if (['q1', 'q2', 'q3', 'q4'].includes(ctx.body.priority)) {
    fields.push('priority = ?');
    values.push(ctx.body.priority);
  }
  if (ctx.body.done !== undefined) {
    const done = asBool(ctx.body.done);
    fields.push('done = ?', 'done_at = ?');
    values.push(done ? 1 : 0, done ? now() : null);
  }
  if (!fields.length) throw badRequest('NOTHING_TO_UPDATE', '没有可更新的字段');
  values.push(ctx.params.id, ctx.user.id);
  db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);

  const wasDone = !!row.done;
  const isDone = ctx.body.done !== undefined ? asBool(ctx.body.done) : wasDone;
  /* 取消完成：当日若已打卡，立即撤销，避免页面与真实状态矛盾 */
  const checkinRevoked = wasDone && !isDone ? reconcileCheckin(ctx.user.id, row.day) : false;

  return {
    body: {
      task: mapTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(ctx.params.id)),
      summary: summaryOf(ctx.user.id, row.day),
      checkinRevoked
    }
  };
};

const deleteTask = async (ctx) => {
  const row = db.prepare('SELECT id, day, done FROM tasks WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('任务不存在');
  db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').run(ctx.params.id, ctx.user.id);
  const checkinRevoked = reconcileCheckin(ctx.user.id, row.day);
  return {
    body: {
      ok: true,
      summary: summaryOf(ctx.user.id, row.day),
      checkinRevoked
    }
  };
};

const carryOver = async (ctx) => {
  const today = dayKey();
  const previous = db
    .prepare(
      `SELECT day FROM tasks
       WHERE user_id = ? AND day < ? AND done = 0
       GROUP BY day ORDER BY day DESC LIMIT 1`
    )
    .get(ctx.user.id, today);
  if (!previous) return { body: { moved: 0, from: null } };

  const undone = db
    .prepare('SELECT * FROM tasks WHERE user_id = ? AND day = ? AND done = 0 ORDER BY position ASC')
    .all(ctx.user.id, previous.day);
  const exists = db
    .prepare('SELECT carried_from FROM tasks WHERE user_id = ? AND day = ? AND carried_from IS NOT NULL')
    .all(ctx.user.id, today)
    .map((r) => r.carried_from);
  const base = db
    .prepare('SELECT COALESCE(MAX(position), -1) AS p FROM tasks WHERE user_id = ? AND day = ?')
    .get(ctx.user.id, today).p;

  let moved = 0;
  undone.forEach((task, i) => {
    if (exists.includes(task.id)) return;
    db.prepare(
      `INSERT INTO tasks (id, user_id, title, note, priority, day, done, position, carried_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    ).run(uid(), ctx.user.id, task.title, task.note, task.priority, today, base + 1 + i, task.id, now());
    moved += 1;
  });
  const checkinRevoked = moved > 0 ? reconcileCheckin(ctx.user.id, today) : false;
  return { body: { moved, from: previous.day, checkinRevoked } };
};

/* ---------------- 重复任务（改善（1）§3.4） ----------------
 *
 * 一次设置「内容 + 开始日期 + 持续天数」，创建时就把范围内的每一天写成一条普通 task，
 * 并用 series_id 指回系列。这样：
 *   - 每天打开页面时当天的任务**本来就已经在**，不需要"定时生成"这种脆弱机制；
 *   - 某一天的任务被改、被勾、被删，都只影响那一行，不会波及其他日期；
 *   - 也不会出现"今天删掉的任务明天又被补回来"。
 * 代价是未来的任务行会提前落库——上限 90 天，量级完全可控。
 */

const SERIES_MAX_DAYS = 90;
/* 每个系列最多 90 天、每天一条 task，上限 10 个就是最坏 900 行——
   再多的话页面和配额都不划算，也确实没人需要同时跑十几个重复任务。
   改善（3）P2-3：允许用环境变量调，非法值（非整数、<=0、>100）一律回落默认 10，
   免得误设成 0 之后连一个系列都建不了。 */
const SERIES_MAX_ACTIVE_DEFAULT = 10;
const SERIES_MAX_ACTIVE = (() => {
  const raw = process.env.SHOUSHI_TASK_SERIES_MAX_ACTIVE;
  if (raw === undefined || String(raw).trim() === '') return SERIES_MAX_ACTIVE_DEFAULT;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : SERIES_MAX_ACTIVE_DEFAULT;
})();
const SERIES_START_MAX_AHEAD_DAYS = 180;

/* 改善（3）P1-1：上限只压「还会再出现」的系列。
   已结束（endDay < 今天）和已取消的都不占名额，否则跑满 10 个 30 天系列之后
   用户必须先去取消一堆早就结束的系列才能建新的，提示语也变成废话。
   日期存的是 YYYY-MM-DD，用 julianday 做算术；格式异常时 julianday 返回 NULL，
   比较结果为 NULL → 不计入，方向是放宽而不是误拒。 */
const SERIES_SLOT_SQL = `cancelled_at IS NULL AND julianday(start_day) + days - 1 >= julianday(?)`;

function seriesRowsOf(userId) {
  return db
    .prepare('SELECT * FROM task_series WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId);
}

const listTaskSeries = async (ctx) => {
  const rows = seriesRowsOf(ctx.user.id);
  const today = dayKey();
  const stats = db
    .prepare(
      `SELECT series_id, COUNT(*) AS total, COALESCE(SUM(done), 0) AS done
         FROM tasks WHERE user_id = ? AND series_id IS NOT NULL GROUP BY series_id`
    )
    .all(ctx.user.id);
  const byId = new Map(stats.map((s) => [s.series_id, s]));
  const series = rows.map((r) => {
    const s = byId.get(r.id) || { total: 0, done: 0 };
    /* 脏 start_day 不能让这里抛异常，也不能和 SQL 口径打架：
       julianday('abc') 是 NULL（不占名额），这里就必须同样判为不占。
       v1.4.2 起写入已经过 isDay() 校验，这层只为历史数据兜底。 */
    const validStart = isDay(r.start_day);
    const endDay = validStart ? addDays(r.start_day, r.days - 1) : r.start_day;
    /* occupiesSlot 是「占不占上限名额」，与 active 不同：
       未开始的系列也占名额，已结束的不占。口径与 SERIES_SLOT_SQL 一致。 */
    const occupiesSlot = validStart && !r.cancelled_at && endDay >= today;
    return {
      id: r.id,
      title: r.title,
      note: r.note || '',
      priority: r.priority,
      startDay: r.start_day,
      endDay,
      days: r.days,
      active: occupiesSlot && today >= r.start_day,
      cancelled: !!r.cancelled_at,
      occupiesSlot,
      total: s.total,
      done: s.done,
      createdAt: r.created_at
    };
  });
  return {
    body: {
      series,
      /* 前端据此在接近上限时提示，不必自己猜规则 */
      limit: SERIES_MAX_ACTIVE,
      activeCount: series.filter((s) => s.occupiesSlot).length
    }
  };
};

const createTaskSeries = async (ctx) => {
  const title = String(ctx.body.title || '').trim();
  if (!title || title.length > 80) throw badRequest('INVALID_TITLE', '任务需为 1–80 个字符');
  const priority = ['q1', 'q2', 'q3', 'q4'].includes(ctx.body.priority) ? ctx.body.priority : 'q2';
  const note = String(ctx.body.note || '').slice(0, 200);
  const days = clampInt(ctx.body.days, 1, SERIES_MAX_DAYS, 30);
  const today = dayKey();
  /* 改善（3）P2-2：原来只校验格式，`2026-99-99` 能一路带进 addDays，
     轻则生成一串 2027 年的任务，重则 endDay 与 startDay 对不上。
     现在必须是真的日历日。不传（或传空串）仍然默认今天。 */
  let startDay = today;
  const rawStartDay = ctx.body.startDay;
  if (rawStartDay !== undefined && rawStartDay !== null && rawStartDay !== '') {
    if (!isDay(rawStartDay)) throw badRequest('INVALID_START', '开始日期不是真实存在的日期');
    startDay = rawStartDay;
  }
  /* 不允许从过去开始：补 30 条历史任务既没意义，也会污染完成率统计 */
  if (startDay < today) throw badRequest('INVALID_START', '开始日期不能早于今天');
  if (startDay > addDays(today, SERIES_START_MAX_AHEAD_DAYS)) {
    throw badRequest('INVALID_START', `开始日期不能晚于 ${SERIES_START_MAX_AHEAD_DAYS} 天后`);
  }

  const id = uid();
  const at = now();
  let created = 0;
  db.exec('BEGIN');
  try {
    /* 检查放在事务里：校验与插入之间不会插进另一个请求，超限时一行都不会写。
       名额口径见 SERIES_SLOT_SQL：已结束的系列不再占位。 */
    const active = db
      .prepare(`SELECT COUNT(*) AS n FROM task_series WHERE user_id = ? AND ${SERIES_SLOT_SQL}`)
      .get(ctx.user.id, today).n;
    if (active >= SERIES_MAX_ACTIVE) {
      throw badRequest(
        'SERIES_LIMIT',
        `最多同时保留 ${SERIES_MAX_ACTIVE} 个进行中或未开始的重复任务，请先取消不用的系列`
      );
    }
    db.prepare(
      `INSERT INTO task_series (id, user_id, title, note, priority, start_day, days, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, ctx.user.id, title, note, priority, startDay, days, at);
    const posStmt = db.prepare('SELECT COALESCE(MAX(position), -1) AS p FROM tasks WHERE user_id = ? AND day = ?');
    const insert = db.prepare(
      `INSERT INTO tasks (id, user_id, title, note, priority, day, done, position, series_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    );
    for (let i = 0; i < days; i += 1) {
      const day = addDays(startDay, i);
      const base = posStmt.get(ctx.user.id, day).p;
      insert.run(uid(), ctx.user.id, title, note, priority, day, base + 1, id, at);
      created += 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已自动回滚 */
    }
    throw err;
  }
  /* 今天新增了未完成任务，若今天已打卡则撤销（和单条新增一致） */
  const checkinRevoked = startDay === today ? reconcileCheckin(ctx.user.id, today) : false;
  writeAudit(ctx.user.id, 'tasks.series.create', `${id} ${startDay}+${days}`, ctx.ip);
  return {
    status: 201,
    body: {
      series: { id, title, note, priority, startDay, endDay: addDays(startDay, days - 1), days, created },
      summary: summaryOf(ctx.user.id, today),
      checkinRevoked
    }
  };
};

/**
 * 取消一个系列。已发生的（过去的、今天已完成的）保留；今天未完成与未来未完成的一并删掉，
 * 因为"取消"如果还留着 29 条待办，用户会以为没生效。
 */
const cancelTaskSeries = async (ctx) => {
  const row = db.prepare('SELECT * FROM task_series WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('系列不存在');
  if (row.cancelled_at) return { body: { ok: true, removed: 0, alreadyCancelled: true } };
  const today = dayKey();
  const removed = db
    .prepare('DELETE FROM tasks WHERE user_id = ? AND series_id = ? AND day >= ? AND done = 0')
    .run(ctx.user.id, row.id, today).changes;
  db.prepare('UPDATE task_series SET cancelled_at = ? WHERE id = ? AND user_id = ?').run(now(), row.id, ctx.user.id);
  const checkinRevoked = reconcileCheckin(ctx.user.id, today);
  writeAudit(ctx.user.id, 'tasks.series.cancel', `${row.id} removed=${removed}`, ctx.ip);
  return { body: { ok: true, removed, summary: summaryOf(ctx.user.id, today), checkinRevoked } };
};

const checkin = async (ctx) => {
  const day = dayKey();
  const summary = summaryOf(ctx.user.id, day);
  if (!summary.total) throw badRequest('NO_TASKS', '今天还没有任务，先写下要完成的事');
  if (!summary.allDone) throw badRequest('TASKS_UNFINISHED', `还有 ${summary.total - summary.done} 项任务未完成`);
  const existing = db.prepare('SELECT day FROM checkins WHERE user_id = ? AND day = ?').get(ctx.user.id, day);
  if (!existing) {
    db.prepare('INSERT INTO checkins (user_id, day, created_at) VALUES (?, ?, ?)').run(ctx.user.id, day, now());
  }
  return { body: { checkedIn: true, already: !!existing, summary: summaryOf(ctx.user.id, day) } };
};

/* ---------------- 计时 ---------------- */

function readTimer(userId) {
  const row = db.prepare('SELECT * FROM timer_states WHERE user_id = ?').get(userId);
  if (!row) {
    return {
      mode: 'up',
      phase: 'focus',
      running: false,
      elapsed: 0,
      rawElapsed: 0,
      accumulated: 0,
      target: null,
      startedAt: null,
      capped: false
    };
  }
  const live = row.started_at ? Math.max(0, Math.floor((now() - row.started_at) / 1000)) : 0;
  const raw = row.accumulated + live;
  /* 倒计时 / 番茄钟的 elapsed 不超过 target：后台挂机不会把时长刷上去 */
  const elapsed = clampTimerSeconds(row.mode, row.target, raw);
  return {
    mode: row.mode,
    phase: row.phase,
    running: !!row.started_at,
    startedAt: row.started_at,
    accumulated: row.accumulated,
    elapsed,
    rawElapsed: raw,
    capped: raw > elapsed,
    target: row.target,
    updatedAt: row.updated_at
  };
}

function writeTimer(userId, patch) {
  const current = db.prepare('SELECT * FROM timer_states WHERE user_id = ?').get(userId);
  const next = {
    mode: patch.mode !== undefined ? patch.mode : current?.mode || 'up',
    phase: patch.phase !== undefined ? patch.phase : current?.phase || 'focus',
    started_at: patch.started_at !== undefined ? patch.started_at : current?.started_at ?? null,
    accumulated: patch.accumulated !== undefined ? patch.accumulated : current?.accumulated ?? 0,
    target: patch.target !== undefined ? patch.target : current?.target ?? null,
    run_id: patch.run_id !== undefined ? patch.run_id : current?.run_id ?? null,
    updated_at: now()
  };
  db.prepare(
    `INSERT INTO timer_states (user_id, mode, phase, started_at, accumulated, target, run_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       mode = excluded.mode, phase = excluded.phase, started_at = excluded.started_at,
       accumulated = excluded.accumulated, target = excluded.target,
       run_id = excluded.run_id, updated_at = excluded.updated_at`
  ).run(userId, next.mode, next.phase, next.started_at, next.accumulated, next.target, next.run_id, next.updated_at);
}

/* 计时片段：每次开始 / 继续各开一段，暂停 / 结束时闭合 */
function openSegment(userId, runId, at = now()) {
  if (!runId) return;
  db.prepare('INSERT INTO timer_segments (user_id, run_id, started_at) VALUES (?, ?, ?)').run(userId, runId, at);
}

function closeSegment(userId, runId, at = now()) {
  if (!runId) return;
  db.prepare('UPDATE timer_segments SET ended_at = ? WHERE user_id = ? AND run_id = ? AND ended_at IS NULL').run(
    at,
    userId,
    runId
  );
}

function segmentsOf(userId, runId) {
  if (!runId) return [];
  return db
    .prepare('SELECT started_at, ended_at FROM timer_segments WHERE user_id = ? AND run_id = ? ORDER BY started_at ASC')
    .all(userId, runId);
}

function dropSegments(userId, runId) {
  if (!runId) return;
  db.prepare('DELETE FROM timer_segments WHERE user_id = ? AND run_id = ?').run(userId, runId);
}

const getTimer = async (ctx) => ({ body: { timer: readTimer(ctx.user.id) } });

const startTimer = async (ctx) => {
  const current = readTimer(ctx.user.id);
  if (current.running) throw conflict('已有正在进行的计时，请先结束或重置');
  const mode = ['up', 'down', 'pomo'].includes(ctx.body.mode) ? ctx.body.mode : 'up';
  const phase = ctx.body.phase === 'break' ? 'break' : 'focus';
  let target = null;
  if (mode !== 'up' || phase === 'break') {
    target = clampInt(ctx.body.target, 60, 3 * 3600, 25 * 60);
  }
  const at = now();
  const runId = uid();
  writeTimer(ctx.user.id, { mode, phase, started_at: at, accumulated: 0, target, run_id: runId });
  openSegment(ctx.user.id, runId, at);
  return { body: { timer: readTimer(ctx.user.id) } };
};

const pauseTimer = async (ctx) => {
  const current = readTimer(ctx.user.id);
  if (!current.running) return { body: { timer: current } };
  const at = now();
  const row = db.prepare('SELECT run_id FROM timer_states WHERE user_id = ?').get(ctx.user.id);
  closeSegment(ctx.user.id, row?.run_id, at);
  writeTimer(ctx.user.id, { started_at: null, accumulated: current.elapsed });
  return { body: { timer: readTimer(ctx.user.id) } };
};

const resumeTimer = async (ctx) => {
  const current = readTimer(ctx.user.id);
  if (current.running) return { body: { timer: current } };
  if (current.elapsed <= 0 && !current.accumulated) throw badRequest('NOT_STARTED', '请先开始计时');
  const at = now();
  const row = db.prepare('SELECT run_id FROM timer_states WHERE user_id = ?').get(ctx.user.id);
  let runId = row?.run_id;
  if (!runId) {
    runId = uid();
    writeTimer(ctx.user.id, { run_id: runId });
  }
  openSegment(ctx.user.id, runId, at);
  writeTimer(ctx.user.id, { started_at: at });
  return { body: { timer: readTimer(ctx.user.id) } };
};

function resetTimer(userId) {
  const row = db.prepare('SELECT run_id FROM timer_states WHERE user_id = ?').get(userId);
  dropSegments(userId, row?.run_id);
  writeTimer(userId, {
    started_at: null,
    accumulated: 0,
    target: null,
    mode: 'up',
    phase: 'focus',
    run_id: null
  });
}

const finishTimer = async (ctx) => {
  const state = db.prepare('SELECT * FROM timer_states WHERE user_id = ?').get(ctx.user.id);
  const current = readTimer(ctx.user.id);

  if (!state) {
    return { body: { recorded: 0, seconds: 0, timer: readTimer(ctx.user.id) } };
  }

  const at = now();
  closeSegment(ctx.user.id, state.run_id, at);

  if (current.phase === 'break') {
    resetTimer(ctx.user.id);
    return { body: { recorded: 0, seconds: 0, break: true, timer: readTimer(ctx.user.id) } };
  }

  const cap = state.mode === 'up' ? null : state.target || null;
  const segs = segmentsOf(ctx.user.id, state.run_id).filter((s) => s.ended_at);
  /* 兼容旧数据：没有片段记录时按「结束时间 - 已计时长」补一段 */
  const source = segs.length
    ? segs.map((s) => ({ start: s.started_at, end: s.ended_at }))
    : [{ start: at - current.elapsed * 1000, end: at }];

  const parts = allocateByDay(source, cap);
  const total = parts.reduce((acc, p) => acc + p.seconds, 0);

  if (total < 5) {
    resetTimer(ctx.user.id);
    return {
      body: {
        recorded: 0,
        seconds: total,
        discarded: true,
        timer: readTimer(ctx.user.id)
      }
    };
  }

  const firstStart = Math.min(...source.map((s) => s.start));
  const sessionId = uid();
  parts.forEach((part, i) => {
    db.prepare(
      `INSERT INTO study_sessions (id, user_id, mode, day, seconds, started_at, ended_at, auto, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      i === 0 ? sessionId : uid(),
      ctx.user.id,
      state.mode,
      part.day,
      part.seconds,
      firstStart,
      at,
      ctx.body.auto ? 1 : 0,
      now()
    );
  });

  const rawTotal = current.rawElapsed;
  resetTimer(ctx.user.id);
  return {
    body: {
      recorded: 1,
      seconds: total,
      rawSeconds: rawTotal,
      capped: rawTotal > total,
      splits: parts,
      sessionId,
      day: dayKey(),
      summary: summaryOf(ctx.user.id, dayKey()),
      timer: readTimer(ctx.user.id)
    }
  };
};

const resetTimerHandler = async (ctx) => {
  if (ctx.body.confirm !== true) throw badRequest('CONFIRM_REQUIRED', '重置需要显式确认');
  resetTimer(ctx.user.id);
  return { body: { timer: readTimer(ctx.user.id) } };
};

/** 结束一轮后保持当前模式待命（不开始计时、不写记录） */
const prepareTimer = async (ctx) => {
  const current = readTimer(ctx.user.id);
  if (current.running) throw conflict('计时进行中，无法切换待命模式');
  const mode = ['up', 'down', 'pomo'].includes(ctx.body.mode) ? ctx.body.mode : 'up';
  const phase = ctx.body.phase === 'break' ? 'break' : 'focus';
  const target = mode === 'up' ? null : clampInt(ctx.body.target, 60, 3 * 3600, 25 * 60);
  writeTimer(ctx.user.id, { mode, phase, started_at: null, accumulated: 0, target });
  return { body: { timer: readTimer(ctx.user.id) } };
};

/* ---------------- 统计 ---------------- */

const stats = async (ctx) => {
  const days = clampInt(ctx.query.get('days'), 7, 90, 7);
  const today = dayKey();
  const list = rangeDays(days, today);
  const rows = db
    .prepare(
      `SELECT day, SUM(seconds) AS seconds FROM study_sessions
       WHERE user_id = ? AND day >= ? GROUP BY day`
    )
    .all(ctx.user.id, list[0]);
  const byDay = new Map(rows.map((r) => [r.day, r.seconds]));

  const taskRows = db
    .prepare('SELECT priority, done, day FROM tasks WHERE user_id = ? AND day >= ?')
    .all(ctx.user.id, list[0]);
  const taskTotal = taskRows.length;
  const taskDone = taskRows.filter((r) => r.done).length;

  const priority = { q1: 0, q2: 0, q3: 0, q4: 0 };
  taskRows.forEach((r) => {
    priority[r.priority] = (priority[r.priority] || 0) + 1;
  });

  const sessionAgg = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(seconds), 0) AS seconds FROM study_sessions
       WHERE user_id = ? AND day >= ?`
    )
    .get(ctx.user.id, list[0]);

  const modeRows = db
    .prepare(
      `SELECT mode, COUNT(*) AS count, SUM(seconds) AS seconds FROM study_sessions
       WHERE user_id = ? AND day >= ? GROUP BY mode`
    )
    .all(ctx.user.id, list[0]);

  const summary = summaryOf(ctx.user.id, today);
  const totalSeconds = rows.reduce((acc, r) => acc + r.seconds, 0);

  return {
    body: {
      range: { days, from: list[0], to: today },
      totalSeconds,
      days: list.map((day) => ({ day, seconds: byDay.get(day) || 0 })),
      task: { total: taskTotal, done: taskDone, rate: taskTotal ? Math.round((taskDone / taskTotal) * 100) : 0 },
      priority,
      sessions: {
        count: sessionAgg.count,
        averageSeconds: sessionAgg.count ? Math.round(sessionAgg.seconds / sessionAgg.count) : 0,
        byMode: modeRows.map((r) => ({ mode: r.mode, count: r.count, seconds: r.seconds }))
      },
      streaks: {
        learning: summary.learningStreak,
        learningLongest: summary.learningLongest,
        checkin: summary.checkinStreak,
        checkinLongest: summary.checkinLongest,
        checkinDays: summary.checkinDays
      }
    }
  };
};

/* ---------------- 资料 ---------------- */

function mapFile(row) {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    createdAt: row.created_at,
    kind: storage.classify(row.name)?.kind || 'other',
    previewable: !!storage.classify(row.name)?.previewable,
    viewUrl: `/api/files/${row.id}/view?t=${storage.signedToken(row.id, row.user_id, 'view')}`,
    downloadUrl: `/api/files/${row.id}/download?t=${storage.signedToken(row.id, row.user_id, 'download')}`
  };
}

const listFiles = async (ctx) => {
  const rows = db.prepare('SELECT * FROM files WHERE user_id = ? ORDER BY created_at DESC').all(ctx.user.id);
  const used = rows.reduce((acc, r) => acc + r.size, 0);
  return {
    body: {
      files: rows.map(mapFile),
      usage: { used, limit: storage.QUOTA, count: rows.length, fileLimit: storage.MAX_FILE_SIZE }
    }
  };
};

const uploadFile = async (ctx) => {
  const name = decodeURIComponent(String(ctx.req.headers['x-file-name'] || ''));
  if (!name) throw badRequest('MISSING_NAME', '缺少文件名');
  const used = db
    .prepare('SELECT COALESCE(SUM(size), 0) AS s FROM files WHERE user_id = ?')
    .get(ctx.user.id).s;
  if (used + ctx.raw.length > storage.QUOTA) {
    throw new ApiError(413, 'QUOTA_EXCEEDED', '存储空间不足，请先删除部分文件');
  }
  let saved;
  try {
    saved = storage.saveUpload({ userId: ctx.user.id, name, buffer: ctx.raw });
  } catch (err) {
    const map = {
      UNSUPPORTED_TYPE: ['UNSUPPORTED_TYPE', '暂不支持该格式（支持 PDF / 图片 / Word / 文本）'],
      TYPE_MISMATCH: ['TYPE_MISMATCH', '文件内容与扩展名不符，已拒绝保存'],
      EMPTY_FILE: ['EMPTY_FILE', '文件为空'],
      FILE_TOO_LARGE: ['FILE_TOO_LARGE', '单个文件大小不符合服务端配置']
    };
    const [code, message] = map[err.message] || ['UPLOAD_FAILED', '保存失败，请稍后重试'];
    throw new ApiError(err.status || 400, code, message);
  }

  try {
    db.prepare(
      `INSERT INTO files (id, user_id, name, mime, size, sha256, storage_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(saved.id, ctx.user.id, saved.name, saved.mime, saved.size, saved.sha256, saved.storageKey, now());
  } catch (err) {
    storage.removeStored(saved.storageKey);
    throw err;
  }

  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(saved.id);
  return { status: 201, body: { file: mapFile(row) } };
};

function fileForRequest(ctx) {
  const row = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('文件不存在');
  return row;
}

function sendFile(ctx, mode) {
  const row = fileForRequest(ctx);
  if (!storage.verifyToken(row.id, ctx.user.id, mode, ctx.query.get('t'))) {
    throw forbidden('链接已过期，请刷新列表');
  }
  const file = storage.storagePath(row.storage_key);
  if (!file) throw notFound('文件已丢失');
  const data = require('node:fs').readFileSync(file);
  const disposition = mode === 'download' ? 'attachment' : 'inline';
  const encoded = encodeURIComponent(row.name).replace(/'/g, '%27');
  ctx.res.writeHead(200, {
    'Content-Type': row.mime,
    'Content-Length': data.length,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encoded}`,
    'Cache-Control': 'private, max-age=60',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
  });
  ctx.res.end(data);
  return null;
}

const viewFile = async (ctx) => sendFile(ctx, 'view');
const downloadFile = async (ctx) => sendFile(ctx, 'download');

/**
 * 删除单个文件。
 *
 * v0.4 这一行 `storage.removeStored(row.storage_key);` 把返回值扔掉了，
 * 于是「删库成功、删盘失败」被报告成 `{ ok: true }`。
 * 现在结果如实返回：删不掉就是 `ok:false / partial:true`，并已经进了待清理队列。
 *
 * 注意顺序：**先删盘再删库**。反过来的话，删盘失败时 `storage_key` 已经从
 * `files` 表里消失，队列只能靠内存里那一个变量，进程一重启就永久丢了这个线索。
 */
/**
 * 删掉一条文件记录（磁盘 + 数据库），返回真实结果。
 *
 * 单文件删除和「删错题顺带删附件」共用这一段：两处如果各写一遍，
 * 迟早在「删盘失败要不要排队」上分叉。给 attachments 用的调用方
 * 只需要一个布尔结果决定响应里要不要提示 partial。
 */
function purgeFileRecord(userId, row, reason) {
  const del = deleteStoredAndQueue({ userId, storageKey: row.storage_key, reason });
  let dbError = null;
  try {
    db.prepare('DELETE FROM files WHERE id = ? AND user_id = ?').run(row.id, userId);
  } catch (err) {
    dbError = err.message;
    noteInconsistency('storage.orphan', `${reason} db-failed file=${row.id} reason=${err.message}`);
    console.error(`[purgeFileRecord] 磁盘已删、数据库删除失败：file=${row.id} ${err.message}`);
  }
  return {
    ok: del.ok && !dbError,
    diskOk: del.ok,
    dbOk: !dbError,
    queued: !!del.queued,
    error: dbError || del.error || null
  };
}

const deleteFile = async (ctx) => {
  const row = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('文件不存在');

  const r = purgeFileRecord(ctx.user.id, row, 'delete-file');

  if (!r.dbOk) {
    return {
      body: {
        ok: false,
        partial: true,
        needsAttention: true,
        pending: [{ id: row.id, name: row.name, reason: '数据库记录未能删除' }],
        message:
          '磁盘上的文件已删除，但列表记录没能删掉，刷新后可能仍会看到它。这不影响隐私（文件确实已不存在），但需要管理员处理这条残留记录'
      }
    };
  }

  if (r.ok) return { body: { ok: true } };
  return {
    body: {
      ok: false,
      partial: true,
      pending: [{ id: row.id, name: row.name, reason: r.error }],
      message: '文件已从列表中移除，但磁盘上的副本暂时无法删除，已加入待清理队列，系统会继续重试'
    }
  };
};

/* ---------------- 词汇 ---------------- */

const vocabLibrary = require('./vocab-library');

/** LIKE 通配符当字面量：搜索 % / _ 不改变语义（与 second-batch 同一约定）。 */
function escapeLikeTerm(raw) {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}

function mapWord(r, reviewedToday = false) {
  return {
    id: r.id,
    term: r.term,
    meaning: r.meaning || '',
    /* 音标只做展示：不参与 q 搜索（wordsFilter 只查 term / meaning） */
    phonetic: r.phonetic || '',
    status: r.status,
    source: r.source || null,
    level: r.level || null,
    marked: !!r.marked,
    reviewedToday: !!reviewedToday,
    createdAt: r.created_at
  };
}

/** 分页 + 过滤的共享 WHERE 构造。query 为 URLSearchParams，q/level/status/marked 全部可组合。 */
function wordsFilter(query, userId) {
  const q = String(query.get('q') || '').trim().slice(0, 60);
  const level = String(query.get('level') || '').trim();
  const markedParam = String(query.get('marked') || '').trim();
  const statusParam = String(query.get('status') || '').trim();
  const where = ['user_id = ?'];
  const args = [userId];
  if (statusParam && ['new', 'learning', 'mastered'].includes(statusParam)) {
    where.push('status = ?');
    args.push(statusParam);
  }
  if (q) {
    where.push("(term LIKE ? ESCAPE '\\' OR meaning LIKE ? ESCAPE '\\')");
    const like = `%${escapeLikeTerm(q)}%`;
    args.push(like, like);
  }
  if (level && level !== 'all') {
    if (level === 'manual') {
      /* 手记：非词库导入的词条 */
      where.push('source IS NULL');
    } else if (vocabLibrary.LEVELS.some((l) => l.id === level)) {
      where.push('level = ?');
      args.push(level);
    } else {
      throw badRequest('INVALID_LEVEL', '词汇级别不存在');
    }
  }
  if (markedParam === '1' || markedParam === 'true') {
    where.push('marked = 1');
  }
  return { clause: where.join(' AND '), args };
}

const listWords = async (ctx) => {
  const { clause, args } = wordsFilter(ctx.query, ctx.user.id);
  const page = clampInt(ctx.query.get('page'), 1, 100000, 1);
  const size = clampInt(ctx.query.get('size'), 1, 200, 50);
  const total = db.prepare(`SELECT COUNT(*) AS c FROM words WHERE ${clause}`).get(...args).c;
  const rows = db
    .prepare(`SELECT * FROM words WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, size, (page - 1) * size);
  /* 今日已背标记：一次查出当天全部 word_id（每人每天最多几百条），避免 N+1 */
  const reviewed = new Set(
    db
      .prepare('SELECT word_id FROM word_reviews WHERE user_id = ? AND day = ?')
      .all(ctx.user.id, dayKey())
      .map((r) => r.word_id)
  );
  return {
    body: {
      words: rows.map((r) => mapWord(r, reviewed.has(r.id))),
      total,
      page,
      size,
      pages: Math.max(1, Math.ceil(total / size))
    }
  };
};

const wordsLibrary = async (ctx) => {
  const imported = db
    .prepare('SELECT level, COUNT(*) AS c FROM words WHERE user_id = ? AND level IS NOT NULL GROUP BY level')
    .all(ctx.user.id);
  const byLevel = Object.fromEntries(imported.map((r) => [r.level, r.c]));
  const info = vocabLibrary.libraryInfo();
  info.levels = info.levels.map((l) => ({ ...l, imported: byLevel[l.id] || 0 }));
  return { body: info };
};

/* 导入节流：一次全量导入 4.5 万条写入很快，但也不能被脚本连点刷审计日志。
   每小时 10 次对真人远够用（重复导入去重后近乎瞬时）。 */
const importWords = async (ctx) => {
  if (!secondBatch.hitBucket(`words-import:${ctx.user.id}`, 10, 60 * 60 * 1000)) {
    throw tooMany('导入太频繁，请一小时后再试');
  }
  const rawLevels = Array.isArray(ctx.body.levels) ? ctx.body.levels : [];
  /* 去重前先校验原始数量，否则六个里掺一个重复就只剩五个，拦截形同虚设 */
  if (rawLevels.length > 5) throw badRequest('TOO_MANY_LEVELS', '一次最多导入 5 个级别');
  const levels = [...new Set(rawLevels.filter((l) => typeof l === 'string'))];
  if (!levels.length) throw badRequest('MISSING_LEVELS', '请至少选择一个词汇级别');
  const unknown = levels.filter((l) => !vocabLibrary.LEVELS.some((x) => x.id === l));
  if (unknown.length) throw badRequest('INVALID_LEVEL', `不支持的级别：${unknown.join(', ')}`);

  const insert = db.prepare(
    `INSERT OR IGNORE INTO words (id, user_id, term, meaning, phonetic, status, source, level, marked, created_at)
     VALUES (?, ?, ?, ?, ?, 'new', ?, ?, 0, ?)`
  );
  const results = [];
  let imported = 0;
  let skipped = 0;
  const at = now();
  /* 按级别逐个事务：一个级别失败不影响其他级别（规划 §4.2） */
  for (const level of levels) {
    const entries = vocabLibrary.levelEntries(level);
    if (!entries || !entries.length) {
      results.push({ level, imported: 0, skipped: 0, error: '词库文件缺失' });
      continue;
    }
    let ok = 0;
    /* node:sqlite 没有 db.transaction()，手动 BEGIN/COMMIT，出错回滚 */
    db.exec('BEGIN');
    try {
      for (const e of entries) {
        ok += insert.run(uid(), ctx.user.id, e.term, e.meaning, e.phonetic || '', vocabLibrary.SOURCE, level, at).changes;
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败说明事务已终止，无需处理 */
      }
      results.push({ level, imported: 0, skipped: entries.length, error: err.message.slice(0, 80) });
      continue;
    }
    const skippedLevel = entries.length - ok;
    imported += ok;
    skipped += skippedLevel;
    results.push({ level, imported: ok, skipped: skippedLevel });
  }
  writeAudit(ctx.user.id, 'words.import', levels.join(',') + ` +${imported}`, ctx.ip);
  return { body: { imported, skipped, results } };
};

const patchWordMarked = async (ctx) => {
  const row = db.prepare('SELECT * FROM words WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('词条不存在');
  /* 显式传布尔则按传入值；没传就按当前状态取反（切换语义） */
  const marked =
    typeof ctx.body.marked === 'boolean' ? (ctx.body.marked ? 1 : 0) : (row.marked ? 0 : 1);
  db.prepare('UPDATE words SET marked = ? WHERE id = ? AND user_id = ?').run(marked, row.id, ctx.user.id);
  return { body: { word: { ...mapWord({ ...row, marked }) } } };
};

const createWord = async (ctx) => {
  const term = String(ctx.body.term || '').trim();
  if (!term || term.length > 40) throw badRequest('INVALID_TERM', '词条需为 1–40 个字符');
  const id = uid();
  /* 音标：用户填了就用用户的；没填就查随包词典，查到就顺手写上，查不到留空（前端不渲染空括号） */
  const phoneticInput = String(ctx.body.phonetic || '').trim().slice(0, 60);
  const ipa = phoneticInput || phonetic.lookup(term);
  const meaning = String(ctx.body.meaning || '').slice(0, 160);
  /* 手填与词库可能撞词：唯一索引兜底，撞上就是"已经有了"，不假装成功也不报 500 */
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO words (id, user_id, term, meaning, phonetic, status, marked, created_at)
       VALUES (?, ?, ?, ?, ?, 'new', 0, ?)`
    )
    .run(id, ctx.user.id, term, meaning, ipa, now());
  if (r.changes === 0) throw conflictAs('WORD_EXISTS', '这个词已经在你的词表里了');
  return {
    status: 201,
    body: {
      word: {
        id,
        term,
        meaning,
        phonetic: ipa,
        phoneticSource: phoneticInput ? 'manual' : ipa ? 'dictionary' : 'none',
        status: 'new',
        marked: false,
        createdAt: now()
      }
    }
  };
};

const patchWord = async (ctx) => {
  const row = db.prepare('SELECT * FROM words WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('词条不存在');
  const term = typeof ctx.body.term === 'string' ? ctx.body.term.trim() : row.term;
  if (!term || term.length > 40) throw badRequest('INVALID_TERM', '词条需为 1–40 个字符');
  const meaning = typeof ctx.body.meaning === 'string' ? ctx.body.meaning.slice(0, 160) : row.meaning;
  const status = ['new', 'learning', 'mastered'].includes(ctx.body.status) ? ctx.body.status : row.status;
  /* 音标可编辑：显式传空串表示「清掉」，不传则保持不变 */
  let ipa = row.phonetic || '';
  if (typeof ctx.body.phonetic === 'string') {
    ipa = ctx.body.phonetic.trim().slice(0, 60);
  } else if (term !== row.term && !ipa) {
    /* 改拼写时如果原本没有音标，按新词查一次；原本有人工音标就尊重原值 */
    ipa = phonetic.lookup(term);
  }
  db.prepare('UPDATE words SET term = ?, meaning = ?, phonetic = ?, status = ? WHERE id = ? AND user_id = ?').run(
    term,
    meaning,
    ipa,
    status,
    row.id,
    ctx.user.id
  );
  return { body: { word: mapWord({ ...row, term, meaning, phonetic: ipa, status }) } };
};

const deleteWord = async (ctx) => {
  const row = db.prepare('SELECT id FROM words WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('词条不存在');
  db.prepare('DELETE FROM words WHERE id = ? AND user_id = ?').run(ctx.params.id, ctx.user.id);
  return { body: { ok: true } };
};

/* ---------------- 连续学习制度（v1.3） ----------------
 *
 * 计数口径（与 docs/12 一致）：
 *   一个「背过的词」= 当天对该词条主动点过一次「背过」，按**去重词条数**计。
 *   - 同一天同一个词点多次只算 1 个（word_reviews 主键去重）；
 *   - 第二天再背同一个词，重新算 1 个（按天分桶）；
 *   - 导入词库、编辑释义、删除词条都不计数——那是整理词表，不是背；
 *   - 删除词条不会回滚当天已计入的数量（背过就是背过）；
 *   - 日界按 SHOUSHI_TZ_OFFSET（默认东八区）零点。
 */

const DEFAULT_DAILY_TARGET = 50;
const DEFAULT_STREAK_TARGET = 30;

function readGoals(userId) {
  const row = db.prepare('SELECT * FROM word_goals WHERE user_id = ?').get(userId);
  if (!row) {
    return {
      dailyTarget: DEFAULT_DAILY_TARGET,
      streakTarget: DEFAULT_STREAK_TARGET,
      updatedAt: 0,
      isDefault: true
    };
  }
  return {
    dailyTarget: row.daily_target,
    streakTarget: row.streak_target,
    updatedAt: row.updated_at,
    isDefault: false
  };
}

function reviewedOn(userId, day) {
  return db.prepare('SELECT COUNT(*) AS c FROM word_reviews WHERE user_id = ? AND day = ?').get(userId, day).c;
}

function checkinRowsOf(userId) {
  return db.prepare('SELECT * FROM word_checkins WHERE user_id = ?').all(userId);
}

/**
 * 组装连续学习的完整状态。
 * 连续天数只认「打卡记录」，不认「达标」——达标是打卡的前提，但忘了点按钮就是没打卡，
 * 这是「不能自动打卡」的直接后果，也是第一版不支持补签时必须说清楚的代价。
 */
function studyState(userId, today = dayKey()) {
  const goals = readGoals(userId);
  const reviewed = reviewedOn(userId, today);
  const checkins = checkinRowsOf(userId);
  const byDay = new Map(checkins.map((r) => [r.day, r]));
  const checkedIn = byDay.has(today);
  const days = rangeDays(30, today);
  const reviewRows = db
    .prepare('SELECT day, COUNT(*) AS c FROM word_reviews WHERE user_id = ? AND day >= ? AND day <= ? GROUP BY day')
    .all(userId, days[0], today);
  const reviewByDay = new Map(reviewRows.map((r) => [r.day, r.c]));
  const history = days.map((day) => {
    const snap = byDay.get(day);
    const count = reviewByDay.get(day) || 0;
    const target = snap ? snap.target : goals.dailyTarget;
    return {
      day,
      reviewed: count,
      target,
      hit: snap ? snap.reviewed >= snap.target : count >= goals.dailyTarget,
      checkedIn: !!snap
    };
  });
  const set = new Set(byDay.keys());
  const current = streakEndingToday(set, today, true);
  const longest = longestStreak(set);
  return {
    goals: {
      dailyTarget: goals.dailyTarget,
      streakTarget: goals.streakTarget,
      updatedAt: goals.updatedAt,
      isDefault: goals.isDefault
    },
    today: {
      day: today,
      reviewed,
      target: goals.dailyTarget,
      hit: reviewed >= goals.dailyTarget,
      checkedIn,
      checkinReviewed: checkedIn ? byDay.get(today).reviewed : null
    },
    streak: {
      current,
      longest,
      totalDays: set.size,
      target: goals.streakTarget,
      reached: current >= goals.streakTarget
    },
    history
  };
}

const getStudyGoals = async (ctx) => ({ body: studyState(ctx.user.id) });

const putStudyGoals = async (ctx) => {
  const patch = {};
  if (ctx.body.dailyTarget !== undefined) {
    const n = Number(ctx.body.dailyTarget);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      throw badRequest('INVALID_DAILY_TARGET', '每日背诵目标需为 1–500 的整数');
    }
    patch.dailyTarget = n;
  }
  if (ctx.body.streakTarget !== undefined) {
    const n = Number(ctx.body.streakTarget);
    if (!Number.isInteger(n) || n < 1 || n > 365) {
      throw badRequest('INVALID_STREAK_TARGET', '连续打卡目标需为 1–365 的整数');
    }
    patch.streakTarget = n;
  }
  if (!Object.keys(patch).length) {
    throw badRequest('NO_GOALS', '请至少提供每日背诵目标或连续打卡目标');
  }
  const current = readGoals(ctx.user.id);
  const next = {
    dailyTarget: patch.dailyTarget === undefined ? current.dailyTarget : patch.dailyTarget,
    streakTarget: patch.streakTarget === undefined ? current.streakTarget : patch.streakTarget
  };
  const at = now();
  db.prepare(
    `INSERT INTO word_goals (user_id, daily_target, streak_target, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       daily_target = excluded.daily_target,
       streak_target = excluded.streak_target,
       updated_at = excluded.updated_at`
  ).run(ctx.user.id, next.dailyTarget, next.streakTarget, at, at);
  writeAudit(ctx.user.id, 'study.goals', `daily=${next.dailyTarget} streak=${next.streakTarget}`, ctx.ip);
  return { body: studyState(ctx.user.id) };
};

const studyCheckin = async (ctx) => {
  const today = dayKey();
  /* 第一版不支持补签：请求里带别的日期直接拒绝，而不是悄悄记到今天 */
  if (ctx.body && ctx.body.day !== undefined && String(ctx.body.day) !== today) {
    throw badRequest('DAY_LOCKED', '只能为今天打卡，第一版不支持补签');
  }
  const existing = db.prepare('SELECT * FROM word_checkins WHERE user_id = ? AND day = ?').get(ctx.user.id, today);
  if (existing) {
    return { body: { ...studyState(ctx.user.id, today), checkedIn: true, already: true } };
  }
  const goals = readGoals(ctx.user.id);
  const reviewed = reviewedOn(ctx.user.id, today);
  if (reviewed < goals.dailyTarget) {
    throw badRequest(
      'NOT_REACHED',
      `今天已背 ${reviewed} 词，还差 ${goals.dailyTarget - reviewed} 词才能打卡`,
      { reviewed, target: goals.dailyTarget }
    );
  }
  db.prepare('INSERT INTO word_checkins (user_id, day, reviewed, target, created_at) VALUES (?, ?, ?, ?, ?)').run(
    ctx.user.id,
    today,
    reviewed,
    goals.dailyTarget,
    now()
  );
  writeAudit(ctx.user.id, 'study.checkin', `${today} ${reviewed}/${goals.dailyTarget}`, ctx.ip);
  return { body: { ...studyState(ctx.user.id, today), checkedIn: true, already: false } };
};

/** 记一次「背过」。重复点幂等，不报错——只是不重复计数。 */
const reviewWord = async (ctx) => {
  const row = db.prepare('SELECT * FROM words WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('词条不存在');
  const today = dayKey();
  const r = db
    .prepare('INSERT OR IGNORE INTO word_reviews (user_id, word_id, day, at) VALUES (?, ?, ?, ?)')
    .run(ctx.user.id, row.id, today, now());
  const goals = readGoals(ctx.user.id);
  const reviewed = reviewedOn(ctx.user.id, today);
  return {
    body: {
      word: mapWord(row, true),
      alreadyReviewed: r.changes === 0,
      today: { day: today, reviewed, target: goals.dailyTarget, hit: reviewed >= goals.dailyTarget }
    }
  };
};

/* ---------------- 错题 ---------------- */

const CATEGORIES = ['数学', '英语', '专业课', '政治', '其他'];
const MISTAKE_ATTACH_MAX = 5; // 单条错题最多 5 个附件，够贴题面 + 解析 + 草稿纸

/** 一条错题的附件摘要。只看本人文件：user_id 在 join 里再兜一层，防止历史脏关联。 */
function attachmentsOf(mistakeIds, userId) {
  if (!mistakeIds.length) return new Map();
  const holes = mistakeIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT mf.mistake_id, f.* FROM mistake_files mf
         JOIN files f ON f.id = mf.file_id
        WHERE mf.user_id = ? AND f.user_id = ? AND mf.mistake_id IN (${holes})
        ORDER BY mf.created_at ASC`
    )
    .all(userId, userId, ...mistakeIds);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.mistake_id)) out.set(r.mistake_id, []);
    out.get(r.mistake_id).push(mapFile(r));
  }
  return out;
}

function mapMistake(r, attachments) {
  return {
    id: r.id,
    category: r.category,
    question: r.question,
    cause: r.cause,
    attachments,
    createdAt: r.created_at
  };
}

const listMistakes = async (ctx) => {
  const rows = db.prepare('SELECT * FROM mistakes WHERE user_id = ? ORDER BY created_at DESC').all(ctx.user.id);
  const byMistake = attachmentsOf(rows.map((r) => r.id), ctx.user.id);
  return { body: { mistakes: rows.map((r) => mapMistake(r, byMistake.get(r.id) || [])) } };
};

/**
 * 校验 fileIds：必须都是本人的文件，最多 5 个。
 *
 * 「一个文件只属于一条错题」是硬约束：删错题会连附件一起删，
 * 如果同一份文件能挂在两条错题上，删掉 A 就让 B 的附件指向不存在的文件。
 * 所以已经被别的错题引用的文件直接拒绝（同一接口重复提交同样的 id 不受影响）。
 */
function resolveAttachmentIds(ctx, raw, exceptMistakeId = null) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('INVALID_ATTACHMENTS', '附件列表格式不正确');
  const ids = [...new Set(raw.filter((x) => typeof x === 'string' && x))];
  if (ids.length > MISTAKE_ATTACH_MAX) {
    throw badRequest('TOO_MANY_ATTACHMENTS', `一条错题最多 ${MISTAKE_ATTACH_MAX} 个附件`);
  }
  if (!ids.length) return [];
  const holes = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT id FROM files WHERE user_id = ? AND id IN (${holes})`)
    .all(ctx.user.id, ...ids);
  if (rows.length !== ids.length) {
    /* 不区分「不存在」和「不是你的」——否则可以拿这个接口探测别人的文件 id */
    throw badRequest('INVALID_ATTACHMENT', '附件不存在，或不属于当前账号');
  }
  /* 改善（3）P2-1：这里也要限定 user_id。文件 id 是随机的，跨账号碰撞几乎不可能，
     但「文件属于用户、关联也属于用户」就该显式写出来——
     否则一旦哪天有别的写入路径把 file_id 混进别人的行，重复检查会张冠李戴。 */
  const used = db
    .prepare(`SELECT DISTINCT mistake_id FROM mistake_files WHERE user_id = ? AND file_id IN (${holes})`)
    .all(ctx.user.id, ...ids)
    .map((r) => r.mistake_id)
    .filter((id) => id !== exceptMistakeId);
  if (used.length) throw conflictAs('FILE_ALREADY_ATTACHED', '这些文件已经挂在另一条错题上');
  return ids;
}

const createMistake = async (ctx) => {
  const question = String(ctx.body.question || '').trim();
  if (!question || question.length > 120) throw badRequest('INVALID_QUESTION', '题目摘要需为 1–120 个字符');
  const category = CATEGORIES.includes(ctx.body.category) ? ctx.body.category : '其他';
  const fileIds = resolveAttachmentIds(ctx, ctx.body.fileIds);
  const cause = String(ctx.body.cause || '').slice(0, 300);
  const id = uid();
  const at = now();
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO mistakes (id, user_id, category, question, cause, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      ctx.user.id,
      category,
      question,
      cause,
      at
    );
    const link = db.prepare('INSERT INTO mistake_files (mistake_id, file_id, user_id, created_at) VALUES (?, ?, ?, ?)');
    fileIds.forEach((fid) => link.run(id, fid, ctx.user.id, at));
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已自动回滚 */
    }
    throw err;
  }
  writeAudit(ctx.user.id, 'mistakes.create', `${id} files=${fileIds.length}`, ctx.ip);
  return {
    status: 201,
    body: { mistake: mapMistake({ id, category, question, cause, created_at: at }, attachmentsOf([id], ctx.user.id).get(id) || []) }
  };
};

/** 给已有错题补附件（上传走 /api/files，这里只建立关联）。 */
const attachMistakeFiles = async (ctx) => {
  const row = db.prepare('SELECT * FROM mistakes WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('记录不存在');
  const fileIds = resolveAttachmentIds(ctx, ctx.body.fileIds, row.id);
  if (!fileIds.length) throw badRequest('MISSING_ATTACHMENTS', '请选择要添加的文件');
  const existing = db
    .prepare('SELECT COUNT(*) AS c FROM mistake_files WHERE mistake_id = ?')
    .get(row.id).c;
  if (existing + fileIds.length > MISTAKE_ATTACH_MAX) {
    throw badRequest('TOO_MANY_ATTACHMENTS', `一条错题最多 ${MISTAKE_ATTACH_MAX} 个附件`);
  }
  const link = db.prepare('INSERT OR IGNORE INTO mistake_files (mistake_id, file_id, user_id, created_at) VALUES (?, ?, ?, ?)');
  const at = now();
  let added = 0;
  db.exec('BEGIN');
  try {
    fileIds.forEach((fid) => {
      added += link.run(row.id, fid, ctx.user.id, at).changes;
    });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已自动回滚 */
    }
    throw err;
  }
  writeAudit(ctx.user.id, 'mistakes.attach', `${row.id} +${added}`, ctx.ip);
  return {
    status: 201,
    body: { added, attachments: attachmentsOf([row.id], ctx.user.id).get(row.id) || [] }
  };
};

/**
 * 解除关联并删除文件本身（附件是这条错题专用的，不是文件库里的通用资产）。
 * 删除走 purgeFileRecord：删盘失败会入队重试，响应如实说 partial。
 */
const detachMistakeFile = async (ctx) => {
  const row = db.prepare('SELECT id FROM mistakes WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('记录不存在');
  const file = db
    .prepare(
      `SELECT f.* FROM mistake_files mf JOIN files f ON f.id = mf.file_id
        WHERE mf.mistake_id = ? AND mf.file_id = ? AND mf.user_id = ? AND f.user_id = ?`
    )
    .get(row.id, ctx.params.fileId, ctx.user.id, ctx.user.id);
  if (!file) throw notFound('附件不存在');
  db.prepare('DELETE FROM mistake_files WHERE mistake_id = ? AND file_id = ?').run(row.id, file.id);
  const r = purgeFileRecord(ctx.user.id, file, 'mistake-detach');
  writeAudit(ctx.user.id, 'mistakes.detach', `${row.id} file=${file.id}`, ctx.ip);
  return {
    body: {
      ok: r.ok,
      partial: !r.ok,
      pending: r.ok ? [] : [{ id: file.id, name: file.name, reason: r.error }]
    }
  };
};

const deleteMistake = async (ctx) => {
  const row = db.prepare('SELECT id FROM mistakes WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
  if (!row) throw notFound('记录不存在');
  /* 先取出附件，再删错题（关联行随 CASCADE 一起消失），最后删文件本身 */
  const files = db
    .prepare(
      `SELECT f.* FROM mistake_files mf JOIN files f ON f.id = mf.file_id
        WHERE mf.mistake_id = ? AND f.user_id = ?`
    )
    .all(row.id, ctx.user.id);
  db.prepare('DELETE FROM mistakes WHERE id = ? AND user_id = ?').run(ctx.params.id, ctx.user.id);
  const pending = [];
  files.forEach((f) => {
    const r = purgeFileRecord(ctx.user.id, f, 'mistake-deleted');
    if (!r.ok) pending.push({ id: f.id, name: f.name, reason: r.error });
  });
  writeAudit(ctx.user.id, 'mistakes.delete', `${row.id} files=${files.length}`, ctx.ip);
  return {
    body: {
      ok: pending.length === 0,
      partial: pending.length > 0,
      removedFiles: files.length - pending.length,
      pending,
      message: pending.length
        ? `错题已删除，但有 ${pending.length} 个附件暂时无法从磁盘删除，已加入待清理队列`
        : '错题与附件已删除'
    }
  };
};

/* ---------------- 收藏 ---------------- */

const listFavorites = async (ctx) => {
  const rows = db.prepare('SELECT quote_id FROM favorites WHERE user_id = ?').all(ctx.user.id);
  return { body: { favorites: rows.map((r) => r.quote_id) } };
};

const toggleFavorite = async (ctx) => {
  const quoteId = String(ctx.params.id || '').slice(0, 40);
  if (!quoteId) throw badRequest('INVALID_QUOTE', '短句编号无效');
  const exists = db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND quote_id = ?').get(ctx.user.id, quoteId);
  if (exists) {
    db.prepare('DELETE FROM favorites WHERE user_id = ? AND quote_id = ?').run(ctx.user.id, quoteId);
    return { body: { favorited: false } };
  }
  db.prepare('INSERT INTO favorites (user_id, quote_id, added_at) VALUES (?, ?, ?)').run(ctx.user.id, quoteId, now());
  return { body: { favorited: true } };
};

/* ---------------- 路由 ---------------- */

const routes = [
  ['GET', '/auth/options', authOptions],
  ['POST', '/auth/code', sendCode],
  ['POST', '/auth/login', login],
  ['POST', '/auth/password/login', loginWithPassword],
  ['POST', '/auth/password/reset', requestPasswordReset],
  ['POST', '/auth/password/reset/confirm', confirmPasswordReset],
  ['POST', '/auth/logout', logout],
  ['POST', '/auth/bind/code', bindCode, true],
  ['POST', '/auth/bind', bind, true],

  ['GET', '/me', me, true],
  ['PATCH', '/me', updateMe, true],
  ['PATCH', '/me/username', setUsername, true],
  ['POST', '/me/password', setPassword, true],
  ['POST', '/me/avatar', uploadAvatar, true],
  ['DELETE', '/me/avatar', removeAvatarHandler, true],
  ['GET', '/me/export', exportData, true],
  ['DELETE', '/me', deleteAccount, true],

  ['GET', '/users/:id/avatar', getAvatar, true],

  ['GET', '/today', getToday, true],
  ['GET', '/tasks', getToday, true],
  ['POST', '/tasks', createTask, true],
  ['POST', '/tasks/carry-over', carryOver, true],
  ['GET', '/tasks/series', listTaskSeries, true],
  ['POST', '/tasks/series', createTaskSeries, true],
  ['DELETE', '/tasks/series/:id', cancelTaskSeries, true],
  ['PATCH', '/tasks/:id', patchTask, true],
  ['DELETE', '/tasks/:id', deleteTask, true],
  ['POST', '/checkin', checkin, true],

  ['GET', '/timer', getTimer, true],
  ['POST', '/timer/start', startTimer, true],
  ['POST', '/timer/pause', pauseTimer, true],
  ['POST', '/timer/resume', resumeTimer, true],
  ['POST', '/timer/finish', finishTimer, true],
  ['POST', '/timer/reset', resetTimerHandler, true],
  ['POST', '/timer/prepare', prepareTimer, true],

  ['GET', '/stats', stats, true],

  ['GET', '/files', listFiles, true],
  ['POST', '/files', uploadFile, true],
  ['GET', '/files/:id/view', viewFile, true],
  ['GET', '/files/:id/download', downloadFile, true],
  ['DELETE', '/files/:id', deleteFile, true],

  ['GET', '/words', listWords, true],
  ['GET', '/words/library', wordsLibrary, true],
  ['POST', '/words/import', importWords, true],
  ['POST', '/words', createWord, true],
  ['PATCH', '/words/:id', patchWord, true],
  ['PATCH', '/words/:id/marked', patchWordMarked, true],
  ['POST', '/words/:id/review', reviewWord, true],
  ['DELETE', '/words/:id', deleteWord, true],

  ['GET', '/study/goals', getStudyGoals, true],
  ['PUT', '/study/goals', putStudyGoals, true],
  ['POST', '/study/checkin', studyCheckin, true],

  ['GET', '/mistakes', listMistakes, true],
  ['POST', '/mistakes', createMistake, true],
  ['POST', '/mistakes/:id/files', attachMistakeFiles, true],
  ['DELETE', '/mistakes/:id/files/:fileId', detachMistakeFile, true],
  ['DELETE', '/mistakes/:id', deleteMistake, true],

  ['GET', '/favorites', listFavorites, true],
  ['POST', '/favorites/:id', toggleFavorite, true],

  /* 第二批：公开资料库 / 讨论区 / 周报 / 今日提示条 / 完成率 */
  ...secondBatch.routes
];

const compiled = routes.map(([method, pattern, handler, needAuth]) => {
  const keys = [];
  const re = new RegExp(
    '^' + pattern.replace(/:([a-zA-Z]+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    }) + '$'
  );
  return { method, re, keys, handler, needAuth: !!needAuth };
});

/* 音标补全（改善（1）§3.2）：旧库升级后第一次启动把已有词条的音标补齐。
   内部用 app_meta 标记，第二次启动是空操作；失败不阻断启动。 */
try {
  phonetic.backfillWords();
} catch (err) {
  console.error(`[phonetic] 启动补音标异常：${err.message}`);
}

module.exports = {
  compiled,
  routes,
  summaryOf,
  readTimer,
  ensureWeeklyReports: secondBatch.ensureWeeklyReports,
  cleanupQuarantinedLibrary: secondBatch.cleanupQuarantinedLibrary,
  RETENTION_DAYS: secondBatch.RETENTION_DAYS,
  buildWeeklyReport: secondBatch.buildWeeklyReport,
  weekStartOf: secondBatch.weekStartOf,
  lastWeekStart: secondBatch.lastWeekStart
};
