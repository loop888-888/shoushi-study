/**
 * 运维告警发送（v0.6）。
 *
 * 三条路，按可用性依次尝试：
 *   1. SMTP 邮件 → 直接发到运维邮箱（复用了验证码那套发信代码，不另起炉灶）
 *   2. Webhook    → 企业微信 / 飞书 / Slack 机器人
 *   3. 都没有     → 打到 stderr，并返回 delivered:false
 *
 * 第三条不是为了“兜底”，而是为了**诚实**：告警没送出去这件事本身要被看见。
 * 一个悄悄失败的告警系统，比没有告警更糟——它让人以为有人在盯着。
 *
 * 发送失败**不会**抛异常给调用方：告警通道挂了不该让监控脚本崩掉，
 * 但会在返回值里说明，让 `watch.mjs` 把「告警发送失败」本身也算一条告警。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');

const smtp = require(path.join(ROOT, 'server', 'smtp.js'));
const { buildPlainMail } = require(path.join(ROOT, 'server', 'mail.js'));

export async function sendAlert({ subject, text, to }) {
  const recipient = to || process.env.SHOUSHI_ALERT_TO || process.env.SHOUSHI_CONTACT || '';
  const webhook = (process.env.SHOUSHI_ALERT_WEBHOOK || '').trim();

  if (smtp.isConfigured()) {
    const cfg = smtp.configFromEnv();
    if (!recipient) {
      return { delivered: false, via: 'smtp', reason: '没有收件人：设置 SHOUSHI_ALERT_TO' };
    }
    try {
      const mail = buildPlainMail({ to: recipient, from: cfg.from, fromName: 'J-Magic 监控', subject, text });
      await smtp.sendMail({ to: recipient, raw: mail.raw, config: cfg });
      return { delivered: true, via: 'smtp', to: recipient };
    } catch (err) {
      return { delivered: false, via: 'smtp', reason: `${err.phase || '?'}/${err.code || 0}: ${err.message}` };
    }
  }

  if (webhook) {
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: `${subject}\n\n${text}` } }),
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) return { delivered: false, via: 'webhook', reason: `HTTP ${res.status}` };
      return { delivered: true, via: 'webhook' };
    } catch (err) {
      return { delivered: false, via: 'webhook', reason: err.message };
    }
  }

  return { delivered: false, via: 'none', reason: '未配置 SMTP 与告警 Webhook' };
}
