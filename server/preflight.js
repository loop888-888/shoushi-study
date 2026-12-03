'use strict';

/**
 * 启动前配置检查（v0.5）。
 *
 * 起因：评审（4）§5.3——有一类错误只会在「用户点下去」的那一刻暴露：
 * 生产没配通道、配了网关却没密钥、Secure Cookie 没开、运营主体是空的。
 * 那时候用户看到的是 `503` 或 `未配置`，而运维以为服务「启动成功了」。
 *
 * 这里把它们提前到启动时判断，并且**分成两档**：
 *
 *   fatal  配置自相矛盾，启动下去只会骗人 → 直接退出（退出码 3）
 *   warn   能跑，但对外承诺不完整 → 大声打印，`/health` 与登录页会如实反映
 *
 * 为什么「生产没有可用通道」放在 warn 而不是 fatal：站点已经建好、用户已经存在时，
 * 短信商欠费或密钥轮换不该导致整站宕机——已登录用户还能正常用，
 * 只是登录页会显示维护状态（`/auth/options` 的 `channels` 全 false）。
 * 这与「静默假装能发」是两件事：前者如实告知，后者才是缺陷。
 *
 * `SHOUSHI_PREFLIGHT` 控制严格程度：production 默认 strict（fatal 即退出），
 * 其它环境默认 warn。设为 off 可完全跳过——这是运维旋钮，不是测试后门，
 * 默认值本身就站在安全的一侧。
 *
 * v0.6 增加 SMTP 一组检查。为什么值得单独列：SMTP 的配置错误**不会**在启动时报错，
 * 只会在「用户点获取验证码」时变成 500，而 500 的文案为了不泄露内部信息又必然含糊。
 * 结果是运维看到「发送失败」、用户看到「配置有误」，两边都不知道真实原因是
 * 「授权码那一栏填了登录密码」。所以宁可启动时就让配错的人看到确切原因。
 */

const { channelStatus, IS_PROD, ENV, smtpConfig, SMTP_CONFIGURED } = require('./deliver');
const siteConfig = require('./site-config');

const MODE = (() => {
  const explicit = (process.env.SHOUSHI_PREFLIGHT || '').trim().toLowerCase();
  if (explicit === 'off' || explicit === 'warn' || explicit === 'strict') return explicit;
  return IS_PROD ? 'strict' : 'warn';
})();

function webhookOf(channel) {
  const raw = channel === 'phone' ? process.env.SHOUSHI_SMS_WEBHOOK : process.env.SHOUSHI_MAIL_WEBHOOK;
  return raw ? raw.trim() : '';
}

/** 网关地址是否合规：https 任意，http 只允许本机回环 */
function urlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '不是合法 URL';
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'https:') return null;
  if (parsed.protocol === 'http:' && loopback) return null;
  return '必须是 https，或本机回环的 http';
}

function runPreflight() {
  const fatal = [];
  const warn = [];
  const info = [];
  const channels = channelStatus();
  const secret = (process.env.SHOUSHI_WEBHOOK_SECRET || '').trim();

  /* ---- 通道 ---- */
  const usable = [];
  if (channels.phone) usable.push('短信');
  if (channels.email) usable.push('邮件');

  if (usable.length === 0) {
    warn.push({
      code: 'NO_CHANNEL',
      message: '没有任何可用的验证码通道：登录页会显示维护状态，新用户无法登录',
      fix: '配置 SHOUSHI_SMS_WEBHOOK 或 SHOUSHI_MAIL_WEBHOOK（并设置 SHOUSHI_WEBHOOK_SECRET）'
    });
  } else {
    const modeLabel =
      channels.mode === 'smtp'
        ? 'SMTP 直发'
        : channels.mode === 'webhook'
          ? '真实网关'
          : channels.mode === 'smtp+webhook'
            ? 'SMTP + 网关'
            : channels.mode === 'none'
              ? '未配置'
              : '开发投递';
    info.push(`可用通道：${usable.join(' / ')}（${modeLabel}）`);
  }
  const missing = ['phone', 'email'].filter((c) => !channels[c]);
  if (missing.length && usable.length) {
    info.push(
      `不可用通道：${missing.map((c) => (c === 'phone' ? '短信' : '邮件')).join(' / ')}（登录页不显示入口）`
    );
  }

  /* ---- SMTP（v0.6）---- */
  const smtpCfg = smtpConfig();
  if (SMTP_CONFIGURED) {
    const target = `${smtpCfg.host}:${smtpCfg.port}`;
    if (!smtpCfg.user || !smtpCfg.pass) {
      fatal.push({
        code: 'SMTP_INCOMPLETE',
        message: `SHOUSHI_SMTP_HOST 已配置（${target}），但缺少 ${!smtpCfg.user ? 'SHOUSHI_SMTP_USER' : 'SHOUSHI_SMTP_PASS'}`,
        fix: '登录账号与授权码都要填；授权码是邮箱设置里生成的专用密码，不是登录密码'
      });
    }
    const loopback = /^(localhost|127\.0\.0\.1|::1)$/i.test(String(smtpCfg.host).replace(/^\[|\]$/g, ''));
    if (smtpCfg.tlsMode === 'none' && !loopback) {
      fatal.push({
        code: 'SMTP_NO_TLS',
        message: 'SHOUSHI_SMTP_TLS=none 但主机不是本机回环，授权码会在网络上传明文',
        fix: '改成 implicit（465）或 starttls（587）；只有连本地测试桩才允许 none'
      });
    }
    if (IS_PROD && process.env.SHOUSHI_SMTP_TLS_INSECURE === '1') {
      fatal.push({
        code: 'SMTP_INSECURE_VERIFY',
        message: '生产环境关闭了 SMTP 证书校验（SHOUSHI_SMTP_TLS_INSECURE=1），中间人可以拿到授权码',
        fix: '去掉这个变量；本地自签测试才用它'
      });
    }
    if (smtpCfg.port === 25) {
      warn.push({
        code: 'SMTP_PORT_25',
        message: '使用 25 端口：运营商与云厂商普遍封禁，且多半是明文投递',
        fix: '改用 465（隐式 TLS）或 587（STARTTLS）'
      });
    }
    const userDomain = String(smtpCfg.user).split('@')[1] || '';
    const fromDomain = String(smtpCfg.from).split('@')[1] || '';
    if (userDomain && fromDomain && userDomain.toLowerCase() !== fromDomain.toLowerCase()) {
      warn.push({
        code: 'SMTP_FROM_MISMATCH',
        message: `发件地址（${fromDomain}）与登录账号（${userDomain}）不同域，多数邮箱会直接拒发`,
        fix: '把 SHOUSHI_SMTP_FROM 改成与 SHOUSHI_SMTP_USER 相同'
      });
    }
    if (usable.length) {
      info.push(`邮件通道：SMTP ${target}（${smtpCfg.tlsMode}），发件人 ${smtpCfg.from}`);
    }
  }

  /* ---- 网关地址与密钥：这两类是「配了但配错」，任何时候都是 fatal ---- */
  ['phone', 'email'].forEach((channel) => {
    const url = webhookOf(channel);
    if (!url) return;
    const name = channel === 'phone' ? 'SHOUSHI_SMS_WEBHOOK' : 'SHOUSHI_MAIL_WEBHOOK';
    const problem = urlProblem(url);
    if (problem) {
      fatal.push({
        code: 'BAD_WEBHOOK_URL',
        message: `${name} 的地址不可用：${problem}`,
        fix: '改成 https 地址，或本机回环（127.0.0.1 / localhost）的 http 地址'
      });
    }
    if (!secret) {
      fatal.push({
        code: 'WEBHOOK_NO_SECRET',
        message: `${name} 已配置，但缺少 SHOUSHI_WEBHOOK_SECRET——发出的请求无法验签`,
        fix: '生成一个高强度随机串填进 SHOUSHI_WEBHOOK_SECRET（网关侧必须用同一个值）'
      });
    }
  });

  /* ---- 公共地址（补丁（1）§4.2）----
   *
   * 重置密码链接是用这个地址拼出来的。没配的话，链接只能用请求的 Host 头拼——
   * 而 Host 头是客户端可控的，攻击者能伪造出指向自己域名的重置链接
   * （密码重置投毒）。所以生产环境把它列为 fatal：宁可没有找回密码功能，
   * 也不能给用户发一个可能把 token 送到攻击者手里的链接。
   */
  const publicBase = siteConfig.resolvePublicBase({ isProd: IS_PROD });
  if (!publicBase.trusted) {
    if (IS_PROD) {
      fatal.push({
        code: 'PUBLIC_URL_MISSING',
        message: `没有配置可信的站点地址（${publicBase.reason}）`,
        fix: '设置 SHOUSHI_PUBLIC_URL=https://你的域名（生产环境必须是 https）'
      });
    } else {
      info.push(`公共地址：${publicBase.base}（开发环境默认本机地址；上线前务必显式配置 SHOUSHI_PUBLIC_URL）`);
    }
  } else {
    info.push(`公共地址：${publicBase.base}`);
  }

  /* ---- 密码校验并发闸门（补丁（2）§4.3）---- */
  const pw = siteConfig.resolvePasswordConcurrency();
  if (pw.problem) {
    warn.push({
      code: 'BAD_PASSWORD_CONCURRENCY',
      message: pw.problem,
      fix: `设置 SHOUSHI_PASSWORD_CONCURRENCY=${siteConfig.PASSWORD_CONCURRENCY_DEFAULT} 或更大的整数`
    });
  } else {
    info.push(`密码校验并发上限：${pw.value}`);
  }

  /* ---- Secure Cookie ---- */
  if (IS_PROD && process.env.SHOUSHI_SECURE_COOKIE !== '1') {
    fatal.push({
      code: 'INSECURE_COOKIE',
      message: '生产环境没有设置 SHOUSHI_SECURE_COOKIE=1，会话 Cookie 会在明文 HTTP 上传输',
      fix: '设置 SHOUSHI_SECURE_COOKIE=1（前提是真的有 HTTPS 在前面）'
    });
  }

  /* ---- 运营主体：合规文案里不能是空的 ---- */
  if (IS_PROD && !(process.env.SHOUSHI_OPERATOR || '').trim()) {
    warn.push({
      code: 'NO_OPERATOR',
      message: '没有设置 SHOUSHI_OPERATOR，用户协议与隐私政策会显示「未配置」',
      fix: '填真实运营主体名称；上线前这是必填项'
    });
  }
  if (IS_PROD && !(process.env.SHOUSHI_CONTACT || '').trim()) {
    warn.push({
      code: 'NO_CONTACT',
      message: '没有设置 SHOUSHI_CONTACT，投诉与联系渠道会显示「未配置」',
      fix: '填一个真的能收到信的邮箱'
    });
  }
  /* ---- ICP 备案：境内公开服务的页脚必须展示备案号 ---- */
  if (IS_PROD && !(process.env.SHOUSHI_ICP || '').trim()) {
    warn.push({
      code: 'NO_ICP',
      message: '没有设置 SHOUSHI_ICP，页脚会显示「ICP 备案号待配置」',
      fix: '境内公开服务先完成 ICP 备案，再把备案号填进 SHOUSHI_ICP；纯内网或境外部署可忽略'
    });
  }

  return {
    mode: MODE,
    env: ENV,
    production: IS_PROD,
    fatal,
    warn,
    info,
    channels,
    /** 只有 strict 模式才把 fatal 变成「不许启动」 */
    shouldAbort: MODE === 'strict' && fatal.length > 0
  };
}

/** 启动日志用：把检查结果排成几行，让人一眼看到「哪些能发、哪些不能」 */
function formatReport(result) {
  const lines = [];
  lines.push(`  配置自检（${result.mode} · ${result.env}）`);
  result.info.forEach((t) => lines.push(`    · ${t}`));
  result.warn.forEach((w) => {
    lines.push(`    ! ${w.code}  ${w.message}`);
    lines.push(`      处理：${w.fix}`);
  });
  result.fatal.forEach((f) => {
    lines.push(`    × ${f.code}  ${f.message}`);
    lines.push(`      处理：${f.fix}`);
  });
  if (!result.fatal.length && !result.warn.length) {
    lines.push('    ✓ 没有发现问题');
  }
  if (result.fatal.length && result.mode !== 'strict') {
    lines.push(`    （当前是 ${result.mode} 模式，只报警不阻止启动）`);
  }
  return lines.join('\n');
}

module.exports = { runPreflight, formatReport, MODE };
