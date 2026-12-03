#!/usr/bin/env node
/**
 * 邀请码运维脚本（零依赖，直接读写 data/app.db）
 *
 *   node scripts/invite.mjs                         生成 1 个一次性、7 天有效的邀请码
 *   node scripts/invite.mjs --uses 3 --days 30      3 次、30 天有效
 *   node scripts/invite.mjs --note "给小王"          备注
 *   node scripts/invite.mjs --list                  列出全部邀请码
 *   node scripts/invite.mjs --disable ABCD-1234     停用某个码
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const auth = require('../server/auth.js');
const { db } = require('../server/db.js');

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

const fmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '永久');

if (has('list')) {
  const rows = db.prepare('SELECT * FROM invites ORDER BY created_at DESC').all();
  if (!rows.length) {
    console.log('\n  还没有邀请码。运行 node scripts/invite.mjs 生成一个。\n');
  } else {
    console.log('\n  CODE         已用/上限  过期时间              备注');
    rows.forEach((r) => {
      const state = r.disabled_at ? '（已停用）' : '';
      console.log(
        `  ${r.code.padEnd(13)}${String(r.used_count).padStart(2)}/${String(r.max_uses).padEnd(6)}${fmt(r.expires_at).padEnd(21)}${r.note || ''}${state}`
      );
    });
    console.log();
  }
  process.exit(0);
}

if (has('disable')) {
  const code = String(flag('disable')).trim().toUpperCase();
  const res = db.prepare('UPDATE invites SET disabled_at = ? WHERE code = ? AND disabled_at IS NULL').run(Date.now(), code);
  console.log(res.changes ? `\n  已停用邀请码 ${code}\n` : `\n  没有找到可停用的邀请码 ${code}\n`);
  process.exit(res.changes ? 0 : 1);
}

const maxUses = Math.max(1, Number(flag('uses', 1)) || 1);
const days = flag('days') === null ? 7 : Math.max(0, Number(flag('days')) || 0);
const note = flag('note', '');

let code;
try {
  code = auth.createInvite({ code: flag('code'), note, maxUses, days: days || null });
} catch (err) {
  console.error(`\n  生成失败：${err.message}\n`);
  process.exit(1);
}

console.log();
console.log(`  邀请码  ${code}`);
console.log(`  可用次数 ${maxUses} 次，${days ? `${days} 天后过期` : '永不过期'}${note ? `，备注：${note}` : ''}`);
console.log('  注册时在登录页填写；服务端会校验次数与有效期。');
console.log(`  停用：node scripts/invite.mjs --disable ${code}`);
console.log('  （停用满一年后，邀请码与使用记录会被自动清理，见 docs/02 §4）');
console.log();
