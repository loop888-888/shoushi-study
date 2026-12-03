#!/usr/bin/env node
/**
 * 本地 SMTP 测试桩的 CLI（v0.6）：`npm run mail:sink`
 *
 * 没有真实邮箱授权码时，用它把整条链路跑通：
 *
 *   终端 A： npm run mail:sink
 *   终端 B： SHOUSHI_SMTP_HOST=127.0.0.1 SHOUSHI_SMTP_PORT=2525 SHOUSHI_SMTP_TLS=none \
 *            SHOUSHI_SMTP_USER=dev@local SHOUSHI_SMTP_PASS=dev \
 *            npm run mail:test -- anyone@example.com
 *
 * 收到的邮件会打印在终端 A，正文是 base64（这是真实编码，不是 bug）。
 */

import { startSmtpSink } from './lib/smtp-sink.mjs';

const port = Number(process.env.SINK_PORT || 2525);
const user = process.env.SINK_USER || 'dev@local';
const pass = process.env.SINK_PASS || 'dev';

const sink = await startSmtpSink({ port, user, pass });
console.log(`本地 SMTP 测试桩已启动：127.0.0.1:${sink.port}`);
console.log(`账号 ${user} / 授权码 ${pass}（明文，仅本机）`);
console.log('等待邮件…（Ctrl+C 退出）\n');

let n = 0;
setInterval(() => {
  while (n < sink.messages.length) {
    const m = sink.messages[n++];
    console.log(`── 第 ${n} 封 ─────────────────────────────`);
    console.log(`From: ${m.from}  To: ${m.to.join(', ')}  认证: ${m.authedAs || '(匿名)'}  TLS: ${m.secure}`);
    const subjectRaw = /^Subject: (.*)$/m.exec(m.raw)?.[1] || '';
    const decoded = /=\?UTF-8\?B\?(.+)\?=/i.test(subjectRaw)
      ? Buffer.from(/=\?UTF-8\?B\?(.+)\?=/i.exec(subjectRaw)[1], 'base64').toString('utf8')
      : subjectRaw;
    console.log(`主题: ${decoded}`);
    const b64 = m.raw.split(/\r\n\r\n/).slice(1).join('\r\n\r\n');
    const plain = b64.split('--=shoushi_')[1];
    if (plain) {
      const body = plain.split(/\r\n\r\n/).slice(1).join('\r\n\r\n').split(/\r\n--/)[0];
      try {
        const text = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
        console.log('正文（text/plain）：');
        console.log(text.split('\r\n').map((l) => '  ' + l).join('\n'));
        const code = /\b\d{6}\b/.exec(text)?.[0];
        if (code) console.log(`\n  → 验证码：${code}`);
      } catch {
        console.log('（正文解码失败）');
      }
    }
    console.log('');
  }
}, 200);
