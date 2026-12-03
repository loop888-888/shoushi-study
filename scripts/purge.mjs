#!/usr/bin/env node
/**
 * 手动执行一次「到期数据清理」，并打印各类删除条数。
 *
 * 平时由服务进程每小时自动跑（server.js 的定时器）；这个脚本是给两种场景用的：
 *   1. 运维想立刻清一次（比如刚停用了一批邀请码）；
 *   2. 测试要验证「一年后邀请码真的会被清掉」——总不能等一年。
 *
 * 用法：
 *   npm run purge
 *   SHOUSHI_DATA_DIR=/tmp/x node --no-warnings scripts/purge.mjs
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* --quiet：cron 里每小时跑一次时别刷屏；但有残留仍然要说话 */
const QUIET = process.argv.includes('--quiet');
const line = (t = '') => {
  if (!QUIET) console.log(t);
};

try {
  const auth = require(path.join(ROOT, 'server', 'auth.js'));
  const api = require(path.join(ROOT, 'server', 'api.js'));
  const { DATA_DIR } = require(path.join(ROOT, 'server', 'db.js'));
  const counts = auth.purgeExpired();
  /* 补丁（4）§4.1：隔离资料按保留期清理；到期删不掉时保留状态，下轮再试 */
  const quarantine = api.cleanupQuarantinedLibrary();

  line();
  line('  到期数据清理完成');
  line(`  数据目录：${DATA_DIR}`);
  line(`  验证码 ${counts.codes} · 会话 ${counts.sessions} · 限流桶 ${counts.throttle} · 审计 ${counts.audit}`);
  line(`  邀请码 ${counts.invites} · 邀请使用记录 ${counts.inviteUses} · 开发投递日志 ${counts.outbox}`);
  line(`  待清理文件：本轮重试 ${counts.pendingRetried} 个，仍剩 ${counts.pendingLeft} 个`);
  line(
    `  隔离资料：保留 ${quarantine.retentionDays} 天，补隔离 ${quarantine.recovered} · 到期末清理 ${quarantine.purged} · 失败 ${quarantine.failed}`
  );
  if (counts.pendingLeft > 0) {
    /* 有残留就必须说话，哪怕 --quiet：这是「用户以为删了其实没删」的信号 */
    console.log(`  仍有 ${counts.pendingLeft} 个文件删不掉（常见原因：被占用、无权限）。修好后重跑 npm run purge。`);
  }
  if (quarantine.failed > 0) {
    console.log(`  有 ${quarantine.failed} 份隔离资料到期仍删不掉，已保留并写审计；修好后重跑 npm run purge。`);
  }
  line();
} catch (err) {
  console.error(`\n  清理失败：${err.message}\n`);
  process.exit(1);
}
