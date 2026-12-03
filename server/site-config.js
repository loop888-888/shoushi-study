'use strict';

/**
 * 站点公共地址（补丁（1）§4.2）。
 *
 * 起因：v0.7 的重置密码链接是**用请求的 Host 头拼出来的**：
 *
 *     const host = ctx.req.headers.host || 'localhost';
 *     const resetUrl = `${proto}://${host}/reset?token=...`;
 *
 * Host 头是**客户端可控**的。如果 Node 被直接暴露在公网（没走反代），
 * 或者反代没有覆盖 Host，攻击者可以伪造 `Host: evil.com`，
 * 于是受害者收到的重置邮件里是一个指向攻击者域名的链接——
 * 他一点，token 就送到了攻击者手里。这叫「密码重置投毒」，
 * 是真实存在的一类漏洞，不是理论风险。
 *
 * 修法：**邮件里的链接只用配置里的可信地址**，永远不用请求头。
 *
 *   SHOUSHI_PUBLIC_URL=https://study.example.com
 *
 * 没配怎么办？分两种情况：
 *   - 生产环境：**拒绝启动**（preflight fatal）。没有可信地址就不能发重置邮件，
 *     与其发一个可能指向攻击者的链接，不如明确地不提供这个功能。
 *   - 开发环境：退回用请求 Host，但**只允许本机回环地址**。
 *     这样本地调试（localhost:8788）仍然能跑通，生产链路则必须显式配置。
 *
 * 顺带修一个相关的小问题：协议头也从 Host 推导，同样不可信。
 * 站点是否走 HTTPS 应当由配置（SHOUSHI_SECURE_COOKIE / 反代约定）决定。
 */

/** scrypt 并发闸门默认值：非法配置一律回落到这里 */
const PASSWORD_CONCURRENCY_DEFAULT = 4;

/**
 * 解析密码校验并发上限（补丁（2）§4.3）。
 *
 * `passwordInFlight >= PASSWORD_CONCURRENCY` 是排队条件。如果运维把变量误设成 0，
 * 这个条件永远成立，等待队列永远不会被放行——表现为「所有密码登录卡死」；
 * 设成 NaN 则闸门完全失效，libuv 线程池会被 scrypt 塞满。
 * 所以这里只接受 >=1 的有限整数，其它一律回落到默认值，并在启动预检里报警。
 */
function resolvePasswordConcurrency({ env = process.env } = {}) {
  const raw = env.SHOUSHI_PASSWORD_CONCURRENCY;
  if (raw === undefined || String(raw).trim() === '') {
    return { value: PASSWORD_CONCURRENCY_DEFAULT, raw: '', problem: '' };
  }
  const text = String(raw).trim();
  const n = Number(text);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    return {
      value: PASSWORD_CONCURRENCY_DEFAULT,
      raw: text,
      problem: `SHOUSHI_PASSWORD_CONCURRENCY=${text} 不是 >=1 的整数，已回落到默认值 ${PASSWORD_CONCURRENCY_DEFAULT}`
    };
  }
  return { value: n, raw: text, problem: '' };
}

/** 去掉末尾斜杠，避免拼出 `https://x.com//reset` */
function normalizeBase(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/\/+$/, '');
}

/**
 * 校验公共地址。返回 { ok, base, reason }。
 * 生产环境只允许 https——重置链接会出现在邮件里，
 * 明文 http 意味着 token 在传输途中可被中间人看到。
 */
function validatePublicUrl(raw, { requireHttps = false } = {}) {
  const s = normalizeBase(raw);
  if (!s) return { ok: false, base: '', reason: '没有设置 SHOUSHI_PUBLIC_URL' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, base: '', reason: '不是合法的 URL' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, base: '', reason: '只支持 http 或 https' };
  }
  if (requireHttps && parsed.protocol !== 'https:') {
    return { ok: false, base: '', reason: '生产环境必须是 https' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, base: '', reason: '不能带查询参数或锚点' };
  }
  return { ok: true, base: s, reason: '' };
}

/** 本机回环地址：开发环境允许它当公共地址 */
function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
}

/**
 * 算出「可信公共地址」，用于拼邮件链接。
 *
 * @param {object} opts
 * @param {boolean} opts.isProd 生产环境必须 https 且必须显式配置
 * @returns {{ base:string, trusted:boolean, reason:string }}
 */
function resolvePublicBase({ isProd = false, env = process.env } = {}) {
  const configured = normalizeBase(env.SHOUSHI_PUBLIC_URL);
  if (configured) {
    const v = validatePublicUrl(configured, { requireHttps: isProd });
    if (!v.ok) return { base: '', trusted: false, reason: `SHOUSHI_PUBLIC_URL ${v.reason}` };
    return { base: v.base, trusted: true, reason: '' };
  }
  if (isProd) {
    return {
      base: '',
      trusted: false,
      reason: '生产环境必须设置 SHOUSHI_PUBLIC_URL（否则重置邮件里的链接不可信）'
    };
  }
  /* 开发环境：允许 http://localhost:<port>，仅本机 */
  const local = normalizeBase(env.SHOUSHI_DEV_PUBLIC_URL || 'http://localhost:8788');
  const v = validatePublicUrl(local, { requireHttps: false });
  if (!v.ok) return { base: '', trusted: false, reason: `SHOUSHI_DEV_PUBLIC_URL ${v.reason}` };
  const host = new URL(v.base).hostname;
  if (!isLoopbackHost(host)) {
    return { base: '', trusted: false, reason: '开发环境只允许本机回环地址' };
  }
  return { base: v.base, trusted: true, reason: '' };
}

/**
 * 拼重置链接。只接受已判定可信的 base。
 * @param {string} base 可信公共地址（不带末尾斜杠）
 * @param {string} token 重置令牌
 */
function buildResetUrl(base, token) {
  const b = normalizeBase(base);
  if (!b) throw new Error('缺少可信公共地址，不能生成重置链接');
  return `${b}/reset?token=${encodeURIComponent(token)}`;
}

module.exports = {
  PASSWORD_CONCURRENCY_DEFAULT,
  resolvePasswordConcurrency,
  normalizeBase,
  validatePublicUrl,
  isLoopbackHost,
  resolvePublicBase,
  buildResetUrl
};
