#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 文档一致性检查（v0.5）。
 *
 * 起因：评审（4）§4.5——`docs/08` 前面还写着 `HMAC(secret, rawBody)`，后文已经改成
 * 「时间戳 + 请求体」；`docs/04` 的密钥表说「对请求体做 HMAC」；`docs/08` 的
 * `User-Agent` 还停在 `0.3`。**单看任何一节都会得到错误的实现方式。**
 *
 * 一个外部网关开发者照着前面那节去实现，会 100% 验签失败——而且是那种
 * 「代码看起来完全对、就是发不出去」的失败。
 *
 * 所以这里不靠人眼，用「已知的过期说法」清单 + 交叉核对：
 *   1. 禁止串：出现即失败（旧签名方式、旧版本号、旧承诺）
 *   2. 一致性：package.json 版本 / SCHEMA_VERSION / README / docs 必须互相吻合
 *   3. 数字：文档里写的测试项数必须等于实际测试项数（由 smoke 输出的常量文件提供）
 *
 * 用法：
 *   node scripts/docs-check.mjs          检查，失败退出码 1
 *   node scripts/docs-check.mjs --list   只列出所有禁止串
 */

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * 从源码里读 SCHEMA_VERSION，不 require('./server/db')：
 * require 会真的去建库、建 data/ 目录——一个「检查文档」的脚本不该有副作用。
 */
const SCHEMA_VERSION = (() => {
  const src = read('server/db.js');
  const m = src.match(/const SCHEMA_VERSION\s*=\s*(\d+)/);
  if (!m) {
    console.error('无法从 server/db.js 读出 SCHEMA_VERSION');
    process.exit(1);
  }
  return Number(m[1]);
})();

/**
 * 禁止出现的字符串。
 * 每一条都要写清「为什么」，否则下一个人只会把它删掉了事。
 */
const FORBIDDEN = [
  {
    pattern: /HMAC[^\n]{0,40}\(secret,\s*rawBody\)/i,
    why: 'v0.4 起签名是 HMAC(secret, timestamp + "." + rawBody)，只签 body 会被网关拒绝'
  },
  {
    pattern: /sha256=<HMAC-SHA256\(secret,\s*rawBody\)>/i,
    why: '同上：签名字符串必须包含时间戳'
  },
  {
    pattern: /User-Agent:\s*shoushi-study\/0\.\d/,
    why: 'User-Agent 已改为从 package.json 取版本，文档里不该手写死版本'
  },
  {
    pattern: /没有按账号当日总额|未实现.{0,10}日预算|建议补一个日预算/,
    why: '日预算在 v0.4 已实现（SHOUSHI_SEND_DAILY_PER_CONTACT / _TOTAL）'
  },
  {
    /* 只抓「导出里写死旧版本」这种形态，不误伤迁移历史表里的 1→5 */
    pattern: /"schemaVersion":\s*[1-4]\b/,
    why: `导出的 schemaVersion 由 db.js 统一提供，当前是 ${SCHEMA_VERSION}`
  },
  {
    pattern: /love\.shoushi\.com(?!.*(不能|不得|不可|不被|不要|禁用|已被|他人|占用|授权))/,
    why: 'love.shoushi.com 已被他人解析到 208.98.40.36，不能作为本项目域名（提到时必须说明不能用）'
  },
  {
    pattern: /固定返回\s*\{?\s*ok:\s*true\s*\}?/,
    why: '删除接口不再固定返回 ok:true，失败时是 ok:false / partial:true'
  }
];

/** 只检查这些文件（README + docs 下的 markdown） */
function docFiles() {
  const docs = fs
    .readdirSync(path.join(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`);
  return ['README.md', ...docs];
}

const failures = [];
const notes = [];

function fail(file, line, message, text) {
  failures.push({ file, line, message, text: text.trim().slice(0, 120) });
}

/* ---------- 1. 禁止串 ---------- */
const files = docFiles();
if (process.argv.includes('--list')) {
  console.log('\n文档禁止串清单：\n');
  FORBIDDEN.forEach((f, i) => {
    console.log(`  ${i + 1}. ${f.pattern}`);
    console.log(`     原因：${f.why}\n`);
  });
  process.exit(0);
}

/**
 * 「说明旧缺陷」和「还在用旧写法」长得一样，但意思相反。
 * README 里写「代码签 HMAC(secret, rawBody)，文档写……」是在**描述已修的问题**，
 * 不该被拦。区分办法：同一行里出现了对比/修复词，就认定它是在讲历史。
 */
const EXPLAINING = ['问题', '旧', '已改', '改为', '不一致', 'v0.3', 'v0.4', '评审', '禁止', '曾经'];

files.forEach((rel) => {
  const lines = read(rel).split('\n');
  lines.forEach((text, idx) => {
    FORBIDDEN.forEach((rule) => {
      if (!rule.pattern.test(text)) return;
      const explaining = EXPLAINING.some((w) => text.includes(w));
      if (explaining) return;
      fail(rel, idx + 1, rule.why, text);
    });
  });
});

/* ---------- 2. 版本一致性 ---------- */
const version = pkg.version;
const schemaTag = `schemaVersion = ${SCHEMA_VERSION}`;

const readme = read('README.md');
if (!readme.includes(`v${version}`) && !readme.includes(version)) {
  fail('README.md', 1, `README 标题里没有当前版本 ${version}`, '');
}
const readmeSchema = readme.match(/schemaVersion\s*=\s*(\d+)/);
if (readmeSchema && Number(readmeSchema[1]) !== SCHEMA_VERSION) {
  fail('README.md', 1, `README 写 schemaVersion = ${readmeSchema[1]}，代码是 ${SCHEMA_VERSION}`, '');
}

/* docs/02 的表数量与保留期说明要和代码对得上 */
const dbSource = read('server/db.js');
const tableCount = (dbSource.match(/CREATE TABLE IF NOT EXISTS (\w+)/g) || []).length;
const doc02 = read('docs/02-数据模型.md');
const doc02Tables = doc02.match(/(\d+)\s*张表/);
if (doc02Tables && Number(doc02Tables[1]) !== tableCount) {
  fail('docs/02-数据模型.md', 1, `文档写 ${doc02Tables[1]} 张表，代码里是 ${tableCount} 张`, '');
}
if (!doc02.includes(String(SCHEMA_VERSION))) {
  fail('docs/02-数据模型.md', 1, `文档没有提到 schemaVersion = ${SCHEMA_VERSION}`, '');
}

/* ---------- 3. 文档里写的测试项数 ---------- */
/** smoke.mjs 跑完会把总项数写进 data/.last-test-count，避免两处手写 */
const countFile = path.join(ROOT, 'data', '.last-test-count');
if (fs.existsSync(countFile)) {
  const total = Number(fs.readFileSync(countFile, 'utf8').trim());
  notes.push(`上次测试项数：${total}`);
  ['docs/06-测试与验收记录.md', 'README.md'].forEach((rel) => {
    const text = read(rel);
    const claimed = [...text.matchAll(/(\d+)\s*项(?=通过|自动化|接口断言|断言)/g)].map((m) => Number(m[1]));
    claimed.forEach((n) => {
      if (n !== total && n > 30) {
        fail(rel, 0, `写的测试项数 ${n} 与实际 ${total} 不一致（改完测试记得同步文档）`, '');
      }
    });
  });
} else {
  notes.push('没有 data/.last-test-count，跳过测试项数核对（先跑一次 npm test）');
}

/* ---------- 4. 签名契约必须处处一致 ---------- */
const signingDocs = ['docs/03-接口契约.md', 'docs/04-认证与威胁模型.md', 'docs/05-路由与部署.md', 'docs/08-接入真实邮件与短信.md'];
signingDocs.forEach((rel) => {
  const text = read(rel);
  const mentions = /timestamp\s*\+\s*"\."\s*\+\s*rawBody|timestamp \+ "\." \+ body|时间戳 \+ \.+请求体/.test(text);
  if (!mentions) {
    notes.push(`${rel} 没有出现「时间戳 + 请求体」的表述，若该文不涉及验签可忽略`);
  }
});

/* ---------- 输出 ---------- */
console.log(`\n文档一致性检查 · v${version} · schemaVersion ${SCHEMA_VERSION}\n`);
if (notes.length) notes.forEach((n) => console.log(`  · ${n}`));
if (failures.length === 0) {
  console.log(`  PASS   ${files.length} 个文档没有过期表述，版本与结构数字一致\n`);
  process.exit(0);
}

console.log(`\n  发现 ${failures.length} 处不一致：\n`);
failures.forEach((f, i) => {
  console.log(`  ${i + 1}. ${f.file}${f.line ? ':' + f.line : ''}`);
  console.log(`     ${f.message}`);
  if (f.text) console.log(`     原文：${f.text}`);
  console.log('');
});
process.exit(1);
