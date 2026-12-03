#!/usr/bin/env node
/**
 * 真实发信自检（v0.6）：`npm run mail:test -- 你的邮箱@qq.com`
 *
 * 这是这一轮最重要的一条命令。它做的事很简单：用你填在环境变量里的邮箱授权码，
 * 真的发一封验证码邮件到指定地址，并把每一步的结果打印出来。
 *
 * 它刻意**不**走应用的路由，也不写数据库——只测「SMTP 这条链路通不通」。
 * 想测完整登录流程，就用这个验证码去 `/login` 走一遍（或直接看控制台里的开发投递）。
 *
 * 常见失败的对应关系，脚本会直接告诉你该改哪个变量：
 *   535 / 5.7.8  授权码错（**不是**登录密码），或该邮箱未开启 SMTP 服务
 *   550 / 553    发件地址与登录账号不一致（多数邮箱要求 From 必须等于账号）
 *   ETIMEDOUT    端口被运营商或公司网络封了，换 465 试
 *   cert 相关    公司网络在做 TLS 中间人，或用了自签证书
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { loadDefaultEnvFile } from './lib/env.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const envLoaded = loadDefaultEnvFile(ROOT);
const smtp = require('../server/smtp.js');

const to = (process.argv[2] || '').trim();
const mask = (s) => (!s ? '(空)' : s.length <= 6 ? '***' : `${s.slice(0, 3)}***${s.slice(-2)}`);

function usage() {
  console.log(`
用法：npm run mail:test -- 收件邮箱

需要先在环境变量（或项目根目录的 .env / .env.production）里填好：

  SHOUSHI_SMTP_HOST=smtp.qq.com
  SHOUSHI_SMTP_PORT=465
  SHOUSHI_SMTP_USER=你的邮箱@qq.com
  SHOUSHI_SMTP_PASS=授权码            ← 不是登录密码
  SHOUSHI_SMTP_FROM=你的邮箱@qq.com   ← 多数邮箱要求与 USER 一致
  SHOUSHI_SMTP_FROM_NAME=J-Magic

QQ 邮箱：设置 → 账户 → 开启「IMAP/SMTP 服务」→ 生成授权码
163 邮箱：设置 → POP3/SMTP/IMAP → 开启服务 → 设置客户端授权密码
`);
}

if (!to || to === '--help' || to === '-h') {
  usage();
  process.exit(to ? 0 : 2);
}

const cfg = smtp.configFromEnv();
console.log('');
console.log(envLoaded.file ? `  配置文件：${envLoaded.file}` : '  配置文件：（未找到 .env / .env.production，只用当前环境变量）');
if (envLoaded.applied.length) console.log(`  已载入：${envLoaded.applied.join(', ')}`);
console.log('');
console.log('  连接计划');
console.log(`    主机     ${cfg.host || '(未配置)'}:${cfg.port}`);
console.log(`    加密     ${cfg.tlsMode}${cfg.tlsMode === 'implicit' ? '（465 隐式 TLS）' : cfg.tlsMode === 'starttls' ? '（587 明文连接后 STARTTLS）' : '（不加密，仅限本机测试）'}`);
console.log(`    账号     ${cfg.user || '(未配置)'}`);
console.log(`    授权码   ${mask(cfg.pass)}`);
console.log(`    发件人   ${cfg.fromName} <${cfg.from || '(未配置)'}>`);
console.log('');

if (!cfg.host) {
  console.error('  × 没有 SHOUSHI_SMTP_HOST，无法发送。先按上面的提示填环境变量。');
  process.exit(2);
}
if (!cfg.user || !cfg.pass) {
  console.error('  × 缺少 SHOUSHI_SMTP_USER 或 SHOUSHI_SMTP_PASS。');
  process.exit(2);
}
if (cfg.tlsMode === 'none' && !smtp.isLoopbackHost(cfg.host)) {
  console.error('  × SHOUSHI_SMTP_TLS=none 只允许连本机回环地址，拒绝把授权码明文发到公网。');
  process.exit(2);
}

const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const { buildCodeMail } = require('../server/mail.js');
const mail = buildCodeMail({ to, from: cfg.from, fromName: cfg.fromName, code, minutes: 5, purpose: 'login' });

const started = Date.now();
try {
  const res = await smtp.sendMail({ to, raw: mail.raw, config: cfg });
  const ms = Date.now() - started;
  console.log(`  ✓ 已投递（${ms} ms，认证方式 ${res.authMethod}，TLS ${res.tls ? '已加密' : '未加密'}）`);
  console.log(`    收件人：${res.accepted.join(', ')}`);
  console.log(`    主题：${mail.subject}`);
  console.log('');
  console.log('  下一步：去收件箱看一眼（可能进垃圾箱）。');
  console.log('  想测完整登录，把 .env 里的 SMTP 配置留着，启动站点后在登录页用这个邮箱收码即可。');
  console.log('');
} catch (err) {
  const ms = Date.now() - started;
  console.log(`  × 失败了（${ms} ms）`);
  console.log(`    phase=${err.phase || '?'} code=${err.code || 0} permanent=${!!err.permanent}`);
  console.log(`    原始信息：${err.message}`);
  console.log('');
  const hints = [];
  if (err.phase === 'connect') {
    hints.push('连不上主机：检查主机名是否写对；465 被墙时换 587（STARTTLS），反之亦然。');
    hints.push('公司网络常封 25/465/587——换手机热点试一次就能区分。');
  }
  if (err.phase === 'auth' || err.code === 535 || err.code === 571) {
    hints.push('授权码错了，或者该邮箱根本没开 SMTP 服务。注意授权码不是登录密码。');
    hints.push('QQ 邮箱要去「设置 → 账户」开启 IMAP/SMTP 并生成授权码。');
  }
  if (err.code === 550 || err.code === 553 || err.code === 501) {
    hints.push('多半是发件地址被拒：把 SHOUSHI_SMTP_FROM 改成与 SHOUSHI_SMTP_USER 完全相同。');
  }
  if (err.phase === 'starttls') {
    hints.push('TLS 握手失败：如果服务端是 465，要用 SHOUSHI_SMTP_TLS=implicit（默认按端口推断）；');
    hints.push('如果中间有公司代理做 TLS 拦截，会报证书错误——这种情况不要用 SHOUSHI_SMTP_TLS_INSECURE 绕过，换个网络。');
  }
  if (!hints.length) hints.push('看上面 phase 与 code：4xx 是临时失败（稍后重试），5xx 是配置问题（改了再试）。');
  hints.forEach((h) => console.log(`    · ${h}`));
  console.log('');
  process.exit(1);
}
