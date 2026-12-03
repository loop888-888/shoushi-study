'use strict';

/**
 * 验证码邮件的内容与编码（v0.6）。
 *
 * 三个容易出错的点，这里都显式处理：
 *
 * 1. **换行必须是 CRLF**。SMTP 的 DATA 段按 CRLF 切行，只写 `\n` 时
 *    QQ 邮箱能收、部分服务端会把它当成一行超长正文，导致正文错乱或整封被拒。
 * 2. **中文主题必须做 RFC 2047 编码**。直接写 UTF-8 中文，Outlook 会显示成乱码，
 *    因为它默认按 ASCII 解析头部。
 * 3. **正文用 base64**。中文、全角标点、以 `.` 开头的行、超过 998 字符的行，
 *    这些在 7bit 正文里都是坑；base64 一次全绕开，代价只是人眼不可读。
 *
 * 邮件本身刻意做得很朴素：没有图片、没有外链、没有追踪像素。
 * 一封「登录验证码」邮件不该顺带告诉别人你打开了它。
 */

const crypto = require('node:crypto');

const CRLF = '\r\n';

/** RFC 2047 编码词：中文明文直接进头部会被按 latin-1 解析成乱码 */
function encodeWord(text) {
  const s = String(text || '');
  if (!s) return '';
  if (/^[\x20-\x7e]*$/.test(s)) return s; // 纯 ASCII 且有内容，不用编码
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function formatAddress(name, address) {
  const addr = String(address || '').trim();
  const label = encodeWord((name || '').trim());
  return label ? `${label} <${addr}>` : `<${addr}>`;
}

/** 折行成 76 字符一行的 base64（RFC 2045 要求） */
function base64Lines(text) {
  const b = Buffer.from(String(text), 'utf8').toString('base64');
  return (b.match(/.{1,76}/g) || []).join(CRLF);
}

/** RFC 5322 日期：`Tue, 24 Nov 2026 22:45:00 +0800`，必须用英文缩写 */
function rfc2822Date(date = new Date()) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n) => String(n).padStart(2, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${days[date.getDay()]}, ${p(date.getDate())} ${months[date.getMonth()]} ${date.getFullYear()} ${p(
    date.getHours()
  )}:${p(date.getMinutes())}:${p(date.getSeconds())} ${sign}${p(Math.floor(abs / 60))}${p(abs % 60)}`;
}

function sceneCopy(purpose) {
  if (purpose === 'bind') {
    return {
      subject: 'J-Magic · 绑定验证码',
      title: '绑定新的联系方式',
      lead: '你正在把这个邮箱绑定到 J-Magic 账号。验证码如下：'
    };
  }
  return {
    subject: 'J-Magic · 登录验证码',
    title: '登录验证',
    lead: '你正在登录 J-Magic，验证码如下：'
  };
}

function textBody({ code, minutes, purpose }) {
  const copy = sceneCopy(purpose);
  return [
    copy.title,
    '',
    copy.lead,
    '',
    `    ${code}`,
    '',
    `（${minutes} 分钟内有效，用一次即失效）`,
    '',
    '如果你没有发起这次操作，忽略这封邮件即可——没有验证码，别人无法登录你的账号。',
    '我们不会通过任何渠道向你索要验证码，包括以客服名义。',
    '',
    '——',
    'J-Magic · 学习执行系统（自动发送，请勿直接回复）'
  ].join(CRLF);
}

function htmlBody({ code, minutes, purpose }) {
  const copy = sceneCopy(purpose);
  /* 内联样式 + 系统字体：邮件客户端普遍剥掉 <style>，外链字体也加载不了 */
  return [
    '<!doctype html><html><body style="margin:0;padding:24px;background:#f6f5f2;">',
    '<div style="max-width:420px;margin:0 auto;background:#fffefb;border:1px solid #e6e2d9;border-radius:10px;padding:28px 24px;',
    'font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',\'Microsoft YaHei\',sans-serif;color:#2b2926;">',
    `<h1 style="margin:0 0 6px;font-size:17px;font-weight:600;letter-spacing:.02em;">${copy.title}</h1>`,
    `<p style="margin:0 0 20px;font-size:13px;line-height:1.9;color:#6b665f;">${copy.lead}</p>`,
    `<div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:30px;letter-spacing:.22em;`,
    'font-weight:600;padding:14px 0;text-align:center;background:#f3f1ea;border-radius:8px;">',
    `${code}</div>`,
    `<p style="margin:18px 0 0;font-size:12px;line-height:1.9;color:#8a847a;">${minutes} 分钟内有效，用一次即失效。</p>`,
    '<p style="margin:14px 0 0;font-size:12px;line-height:1.9;color:#8a847a;">',
    '如果你没有发起这次操作，忽略这封邮件即可——没有验证码，别人无法登录你的账号。',
    '我们不会通过任何渠道向你索要验证码。</p>',
    '<p style="margin:22px 0 0;padding-top:14px;border-top:1px solid #efebe2;font-size:11px;color:#a9a29a;">',
    'J-Magic · 学习执行系统（自动发送，请勿直接回复）</p>',
    '</div></body></html>'
  ].join('');
}

/**
 * 组装完整邮件。返回可直接喂给 smtp.sendMail 的 raw 字符串。
 * 每一行都以 CRLF 结尾，最后一行也是——DATA 的结束标记由 smtp 层补。
 */
function buildCodeMail({ to, from, fromName = 'J-Magic', code, minutes = 5, purpose = 'login', subjectPrefix = '' }) {
  const copy = sceneCopy(purpose);
  const boundary = `=shoushi_${crypto.randomBytes(12).toString('hex')}`;
  const domain = String(from).split('@')[1] || 'localhost';
  const subject = subjectPrefix ? `${subjectPrefix}${copy.subject}` : copy.subject;

  const headers = [
    `Date: ${rfc2822Date()}`,
    `From: ${formatAddress(fromName, from)}`,
    `To: <${to}>`,
    `Subject: ${encodeWord(subject)}`,
    `Message-ID: <${crypto.randomBytes(10).toString('hex')}.${Date.now()}@${domain}>`,
    'MIME-Version: 1.0',
    /* 告诉收件方的自动回复系统：这是机器发的，别回 */
    'Auto-Submitted: auto-generated',
    'X-Mailer: shoushi-study',
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ].join(CRLF);

  const part = (type, text) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=utf-8`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(text)
    ].join(CRLF);

  const body = [
    'This is a multi-part message in MIME format.',
    part('text/plain', textBody({ code, minutes, purpose })),
    part('text/html', htmlBody({ code, minutes, purpose })),
    `--${boundary}--`
  ].join(CRLF);

  return { subject, raw: headers + CRLF + CRLF + body + CRLF, boundary };
}

/**
 * 找回密码邮件（v0.7 补丁第一批）。
 *
 * 与验证码邮件不同：这里放的是一个「一次性重置链接」，不是 6 位数字。
 * 链接指向前端的重置页，令牌只在 URL 里出现一次；服务端只存它的哈希。
 */
function buildResetMail({ to, from, fromName = 'J-Magic', resetUrl, minutes = 30, subjectPrefix = '' }) {
  const subject = 'J-Magic · 重置密码';
  const boundary = `=shoushi_${crypto.randomBytes(12).toString('hex')}`;
  const domain = String(from).split('@')[1] || 'localhost';

  const text = [
    '重置你的 J-Magic 密码',
    '',
    '有人（希望是你）为这个邮箱申请了密码重置。点击下面的链接设置新密码：',
    '',
    `    ${resetUrl}`,
    '',
    `（链接 ${minutes} 分钟内有效，用过一次即失效。）`,
    '',
    '如果这不是你发起的操作，忽略这封邮件即可，你的密码不会被改动。',
    '我们不会通过任何渠道向你索要密码或重置链接。',
    '',
    '——',
    'J-Magic · 学习执行系统（自动发送，请勿直接回复）'
  ].join(CRLF);

  const html = [
    '<!doctype html><html><body style="margin:0;padding:24px;background:#f6f5f2;">',
    '<div style="max-width:440px;margin:0 auto;background:#fffefb;border:1px solid #e6e2d9;border-radius:10px;padding:28px 24px;',
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:#2b2926;\">",
    '<h1 style="margin:0 0 6px;font-size:17px;font-weight:600;">重置你的 J-Magic 密码</h1>',
    '<p style="margin:0 0 20px;font-size:13px;line-height:1.9;color:#6b665f;">有人（希望是你）为这个邮箱申请了密码重置。点击下面的按钮设置新密码：</p>',
    `<p style="margin:0 0 8px;text-align:center;"><a href="${resetUrl}" style="display:inline-block;background:#b23c34;color:#fff;`,
    'text-decoration:none;padding:12px 24px;border-radius:8px;font-size:14px;font-weight:600;">设置新密码</a></p>',
    `<p style="margin:8px 0 0;font-size:12px;line-height:1.9;color:#8a847a;text-align:center;">如果按钮无法点击，复制这个链接到浏览器打开：<br>${resetUrl}</p>`,
    `<p style="margin:14px 0 0;font-size:12px;line-height:1.9;color:#8a847a;">链接 ${minutes} 分钟内有效，用过一次即失效。如果这不是你发起的操作，忽略即可。</p>`,
    '<p style="margin:22px 0 0;padding-top:14px;border-top:1px solid #efebe2;font-size:11px;color:#a9a29a;">',
    'J-Magic · 学习执行系统（自动发送，请勿直接回复）</p>',
    '</div></body></html>'
  ].join('');

  const headers = [
    `Date: ${rfc2822Date()}`,
    `From: ${formatAddress(fromName, from)}`,
    `To: <${to}>`,
    `Subject: ${encodeWord(subjectPrefix ? `${subjectPrefix}${subject}` : subject)}`,
    `Message-ID: <${crypto.randomBytes(10).toString('hex')}.${Date.now()}@${domain}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    'X-Mailer: shoushi-study',
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ].join(CRLF);

  const part = (type, content) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=utf-8`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(content)
    ].join(CRLF);

  const body = [
    'This is a multi-part message in MIME format.',
    part('text/plain', text),
    part('text/html', html),
    `--${boundary}--`
  ].join(CRLF);

  return { subject, raw: headers + CRLF + CRLF + body + CRLF, boundary };
}

/**
 * 纯文本邮件（v0.6），用于运维告警。
 * 告警邮件不需要排版，只需要**能被一眼读完并且能干活**：
 * 主题里带严重级别，正文里带指标、阈值和下一步建议。
 */
function buildPlainMail({ to, from, fromName = 'J-Magic 监控', subject, text, subjectPrefix = '' }) {
  const domain = String(from).split('@')[1] || 'localhost';
  const headers = [
    `Date: ${rfc2822Date()}`,
    `From: ${formatAddress(fromName, from)}`,
    `To: <${to}>`,
    `Subject: ${encodeWord(subjectPrefix ? `${subjectPrefix}${subject}` : subject)}`,
    `Message-ID: <${crypto.randomBytes(10).toString('hex')}.${Date.now()}@${domain}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    'X-Mailer: shoushi-study',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64'
  ].join(CRLF);
  return { subject, raw: headers + CRLF + CRLF + base64Lines(text) + CRLF };
}

module.exports = { buildCodeMail, buildPlainMail, buildResetMail, encodeWord, formatAddress, rfc2822Date, base64Lines };
