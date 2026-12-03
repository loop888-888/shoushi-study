#!/usr/bin/env node
/**
 * 从备份恢复（v0.6）：`npm run restore -- --from data/backups/2026-11-24T14-30-00Z`
 *
 * 这是整个项目里**最危险**的命令：它会覆盖当前数据。
 * 所以护栏写得比功能多：
 *
 *   1. 先验证备份本身（能不能打开、integrity_check、行数与清单一致）——验证不过绝不碰现有数据；
 *   2. 服务在跑就拒绝（靠 data/server.pid + 进程存活判断），`--force` 才能越过；
 *   3. 覆盖之前先把当前数据整体挪到 `data.before-restore-<时间>`，**不删**；
 *   4. 需要显式 `--yes`，避免习惯性按回车把生产数据换掉；
 *   5. 恢复完再校验一次，并把「恢复了什么」打出来。
 *
 * 不做「自动挑最近的备份」：恢复是人的决定，不是脚本的猜测。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDirs, readManifest, verifyDb, copyTree, stampName, humanBytes } from './lib/backup-core.mjs';

// 先读 .env（v0.6）：否则 SHOUSHI_BACKUP_DIR 读不到，恢复时找不到 D 盘等异盘上的备份。
import { loadDefaultEnvFile } from './lib/env.mjs';
loadDefaultEnvFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i !== -1 ? argv[i + 1] : null;
};

if (argv.includes('--help') || argv.includes('-h') || !argOf('--from')) {
  console.log(`
用法：npm run restore -- --from <备份目录> [--yes] [--force]

  --from <dir>   备份目录（含 app.db 与 manifest.json），必填
  --yes          确认覆盖当前数据
  --force        即使检测到服务正在运行也继续（**不推荐**）

恢复前会先验证备份；验证不过不会动现有数据。
当前数据会被整体移到 data.before-restore-<时间>，不会删除。
`);
  process.exit(argOf('--from') ? 0 : 2);
}

const dirs = resolveDirs();
let from = path.resolve(argOf('--from'));
const assumeYes = argv.includes('--yes');
const force = argv.includes('--force');

/* ---------- 1. 验证备份 ---------- */
if (!fs.existsSync(from)) {
  console.error(`× 备份目录不存在：${from}`);
  process.exit(1);
}
const manifest = readManifest(from);
const backupDb = path.join(from, 'app.db');
if (!fs.existsSync(backupDb)) {
  console.error(`× 备份里没有 app.db：${from}`);
  process.exit(1);
}
const before = verifyDb(backupDb);
if (!before.ok) {
  console.error(`× 备份校验失败（${before.integrity}）${before.error || ''}`);
  console.error('  这份备份不可用，已中止——现有数据没有被动过。');
  process.exit(1);
}
if (!manifest) {
  console.error('! 这份备份没有 manifest.json，无法核对行数。');
  console.error('  如果你确定要用它，先手动把 app.db 拷回去，比跑这个脚本更稳妥。');
  process.exit(1);
}
const drift = Object.entries(manifest.db.counts || {}).filter(([t, n]) => before.counts[t] !== n);
if (drift.length) {
  console.error(`× 备份行数与清单不一致：${drift.map(([t, n]) => `${t}=${before.counts[t]}≠${n}`).join(', ')}`);
  console.error('  文件可能被截断或被改过，已中止。');
  process.exit(1);
}

/* ---------- 2. 服务是否在跑 ---------- */
function runningPid() {
  const pidFile = path.join(dirs.dataDir, 'server.pid');
  if (!fs.existsSync(pidFile)) return null;
  let pid;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8');
    const parsed = JSON.parse(raw);
    pid = parsed.pid;
  } catch {
    return null;
  }
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}
const pid = runningPid();
if (pid && !force) {
  console.error(`× 服务正在运行（pid ${pid}），恢复会覆盖它正在写的数据库。`);
  console.error('  先停掉：npm run stop');
  console.error('  确实要在运行中覆盖（几乎总是错的）：加 --force');
  process.exit(1);
}

/* ---------- 3. 摘要 ---------- */
console.log('');
console.log('  即将从备份恢复');
console.log(`    来源      ${from}`);
console.log(`    备份时间  ${manifest.createdAt}（版本 ${manifest.version} / schema ${manifest.schemaVersion ?? '?'}）`);
console.log(`    内容      ${manifest.db.counts.users} 个账号、${manifest.uploads.files} 个上传文件、${humanBytes(manifest.totalBytes)}`);
console.log(`    目标      ${dirs.dataDir}`);
console.log(`    现状      ${fs.existsSync(dirs.dbPath) ? humanBytes(fs.statSync(dirs.dbPath).size) : '（无数据库）'}`);
console.log('');

if (!assumeYes) {
  console.error('  这是覆盖操作。确认无误请加 --yes 再跑一次：');
  console.error(`    npm run restore -- --from "${from}" --yes`);
  console.error('');
  process.exit(2);
}

/* ---------- 4. 备份目录若在 data 里，先搬出去，否则挪 data 时会连它一起挪 ---------- */
let workFrom = from;
let tempCopy = null;
const rel = path.relative(dirs.dataDir, from);
if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
  tempCopy = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-restore-'));
  copyTree(from, tempCopy);
  workFrom = tempCopy;
  console.log('  · 备份位于 data 目录内部，已先复制到临时目录，避免被一起挪走');
}

/* ---------- 5. 挪走现有数据（不删） ---------- */
const aside = `${dirs.dataDir}.before-restore-${stampName()}`;
try {
  fs.mkdirSync(path.dirname(dirs.dataDir), { recursive: true });
  if (fs.existsSync(dirs.dataDir)) {
    fs.renameSync(dirs.dataDir, aside);
    console.log(`  · 现有数据已整体移到 ${aside}`);
  }
  fs.mkdirSync(dirs.dataDir, { recursive: true });

  fs.copyFileSync(path.join(workFrom, 'app.db'), dirs.dbPath);
  const up = copyTree(path.join(workFrom, 'uploads'), path.join(dirs.dataDir, 'uploads'));
  console.log(`  · 已写入 app.db 与 ${up.files} 个上传文件`);

  /* ---------- 6. 恢复后校验 ---------- */
  const after = verifyDb(dirs.dbPath);
  if (!after.ok) throw new Error(`恢复后的数据库校验失败：${after.integrity}`);
  const driftAfter = Object.entries(manifest.db.counts || {}).filter(([t, n]) => after.counts[t] !== n);
  if (driftAfter.length) throw new Error(`恢复后行数不符：${driftAfter.map(([t]) => t).join(', ')}`);

  console.log(`  ✓ 恢复完成：${after.counts.users} 个账号，integrity_check = ok`);
  console.log('');
  console.log('  下一步：');
  console.log('    1. npm start 启动，确认能登录；');
  console.log(`    2. 确认无误后再手动删除 ${aside}（它占着磁盘，但先别急着删）；`);
  console.log('    3. 若恢复的是旧版本备份，启动时会自动做列级迁移。');
  console.log('');
} catch (err) {
  console.error(`\n  × 恢复失败：${err.message}`);
  console.error(`    原数据仍在 ${aside}。`);
  console.error(`    回滚：把 ${aside} 改名回 ${dirs.dataDir} 即可。\n`);
  process.exit(1);
} finally {
  if (tempCopy) {
    try {
      fs.rmSync(tempCopy, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
