#!/usr/bin/env node
/**
 * 恢复演练（v0.6）：`npm run drill`
 *
 * 「有备份」和「备份能恢复」是两件事。这一条命令把后者变成可重复的事实：
 *
 *   造数据（真表结构 + 真上传文件）
 *     → 备份
 *     → **删掉数据**（模拟磁盘损坏 / 误删）
 *     → 从备份恢复
 *     → 逐项比对：行数、文件字节、sha256
 *
 * 全程在临时目录里进行，不碰 `data/`，可以随便跑。
 *
 * 它同时是一次「恢复脚本本身」的验收：`restore.mjs` 的护栏（备份校验、
 * 行数比对、覆盖前挪走旧数据）如果哪天被改坏了，这里会红。
 *
 * 建议每月跑一次，并把结果记在运维日志里——没跑过的恢复流程不叫流程，叫希望。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// 先读 .env（v0.6）：让演练内部调用的 backup/restore 看到一致的 SHOUSHI_BACKUP_* 配置。
import { loadDefaultEnvFile } from './lib/env.mjs';
loadDefaultEnvFile(ROOT);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-drill-'));
const dataDir = path.join(work, 'data');
const backupOut = path.join(work, 'backups');
let failures = 0;

function check(label, ok, detail = '') {
  console.log(`  ${ok ? '✓' : '×'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function run(script, env, args = []) {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8'
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

console.log(`\n  恢复演练（临时目录：${work}）\n`);

try {
  /* ---------- 1. 造数据：用真实的 db.js 建表，插真行 ---------- */
  console.log('  1) 造数据');
  process.env.SHOUSHI_DATA_DIR = dataDir;
  const { db } = require(path.join(ROOT, 'server', 'db.js'));
  const now = Date.now();
  const users = [];
  for (let i = 0; i < 5; i += 1) {
    const id = `u${i}${crypto.randomBytes(4).toString('hex')}`;
    users.push(id);
    db.prepare(
      `INSERT INTO users (id, phone, email, display_name, consent_version, consent_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, i % 2 === 0 ? `1390000000${i}` : null, i % 2 === 0 ? null : `drill${i}@example.com`, `演练用户 ${i}`, '2026-11-24', now, now);
    db.prepare(`INSERT INTO tasks (id, user_id, title, priority, day, done, position, created_at) VALUES (?, ?, ?, 'q1', '2026-11-24', 0, 0, ?)`).run(
      `t${i}${crypto.randomBytes(4).toString('hex')}`,
      id,
      `任务 ${i}`,
      now
    );
    db.prepare(`INSERT INTO study_sessions (id, user_id, mode, day, seconds, started_at, ended_at, created_at) VALUES (?, ?, 'focus', '2026-11-24', 1500, ?, ?, ?)`).run(
      `s${i}${crypto.randomBytes(4).toString('hex')}`,
      id,
      now - 1500000,
      now,
      now
    );
  }
  /* 一个真实的“上传文件”，内容随机，方便用 sha256 比对 */
  const upDir = path.join(dataDir, 'uploads', users[0]);
  fs.mkdirSync(upDir, { recursive: true });
  const payload = crypto.randomBytes(64 * 1024);
  const upFile = path.join(upDir, 'drill.bin');
  fs.writeFileSync(upFile, payload);
  const upHash = crypto.createHash('sha256').update(payload).digest('hex');
  db.prepare(
    `INSERT INTO files (id, user_id, name, mime, size, sha256, storage_key, created_at) VALUES (?, ?, 'drill.bin', 'application/octet-stream', ?, ?, ?, ?)`
  ).run('fdrill0001', users[0], payload.length, upHash, path.join(users[0], 'drill.bin'), now);

  const liveCounts = {
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    tasks: db.prepare('SELECT COUNT(*) c FROM tasks').get().c,
    study_sessions: db.prepare('SELECT COUNT(*) c FROM study_sessions').get().c
  };
  check('数据已创建', liveCounts.users === 5 && liveCounts.tasks === 5, JSON.stringify(liveCounts));

  /* 关掉再交给子进程，否则 Windows 上文件被占用 */
  if (typeof db.close === 'function') db.close();

  /* ---------- 2. 备份 ---------- */
  console.log('\n  2) 备份');
  const bk = run('backup.mjs', { SHOUSHI_DATA_DIR: dataDir, SHOUSHI_BACKUP_DIR: backupOut }, ['--quiet']);
  const stamps = fs.existsSync(backupOut) ? fs.readdirSync(backupOut).filter((n) => /^\d{4}-/.test(n)).sort() : [];
  check('备份命令成功', bk.code === 0, bk.code === 0 ? '' : bk.out.slice(-300));
  check('生成了备份目录', stamps.length === 1, stamps.join(','));
  const backupPath = stamps.length ? path.join(backupOut, stamps[0]) : null;
  const manifest = backupPath ? JSON.parse(fs.readFileSync(path.join(backupPath, 'manifest.json'), 'utf8')) : null;
  check('清单记录了 5 个账号', manifest?.db?.counts?.users === 5, String(manifest?.db?.counts?.users));
  check('备份是单文件（没有 -wal / -shm 旁文件）', backupPath ? !fs.existsSync(path.join(backupPath, 'app.db-wal')) : false);

  /* ---------- 3. 模拟灾难：数据库文件损坏、上传目录丢失 ----------
     刻意保留 data 目录本身：真实故障里最常见的是「库写坏了 / 误删了 app.db」，
     而不是整个目录消失（那样连备份目录都不在了，只能靠异地副本）。 */
  console.log('\n  3) 模拟数据损坏');
  fs.writeFileSync(path.join(dataDir, 'app.db'), Buffer.from('this is not a sqlite file'));
  fs.rmSync(path.join(dataDir, 'uploads'), { recursive: true, force: true });
  check('数据库已被破坏、上传目录已丢失', !fs.existsSync(path.join(dataDir, 'uploads')));

  /* ---------- 3b. 护栏：服务在跑时必须拒绝 ---------- */
  console.log('\n  3b) 检查护栏');
  fs.writeFileSync(
    path.join(dataDir, 'server.pid'),
    JSON.stringify({ app: 'shoushi-study', pid: process.pid, port: 0 })
  );
  const guarded = run('restore.mjs', { SHOUSHI_DATA_DIR: dataDir }, ['--from', backupPath, '--yes']);
  check(
    '服务「在运行」时恢复被拒绝（退出码 1）',
    guarded.code === 1 && /正在运行/.test(guarded.out),
    `退出码 ${guarded.code}`
  );
  fs.rmSync(path.join(dataDir, 'server.pid'), { force: true });

  /* 没有 --yes 时也必须停下来问 */
  const noYes = run('restore.mjs', { SHOUSHI_DATA_DIR: dataDir }, ['--from', backupPath]);
  check('没带 --yes 时只打印摘要、不执行（退出码 2）', noYes.code === 2, `退出码 ${noYes.code}`);

  /* ---------- 4. 恢复 ---------- */
  console.log('\n  4) 从备份恢复');
  const rs = run('restore.mjs', { SHOUSHI_DATA_DIR: dataDir }, ['--from', backupPath, '--yes']);
  check('恢复命令成功', rs.code === 0, rs.code === 0 ? '' : rs.out.slice(-400));

  /* ---------- 5. 逐项比对 ---------- */
  console.log('\n  5) 验证恢复结果');
  const restored = new DatabaseSync(path.join(dataDir, 'app.db'), { readOnly: true });
  const integrity = Object.values(restored.prepare('PRAGMA integrity_check').get())[0];
  check('integrity_check = ok', integrity === 'ok', String(integrity));
  const after = {
    users: restored.prepare('SELECT COUNT(*) c FROM users').get().c,
    tasks: restored.prepare('SELECT COUNT(*) c FROM tasks').get().c,
    study_sessions: restored.prepare('SELECT COUNT(*) c FROM study_sessions').get().c
  };
  check('行数与灾难前一致', JSON.stringify(after) === JSON.stringify(liveCounts), JSON.stringify(after));

  const restoredFile = path.join(dataDir, 'uploads', users[0], 'drill.bin');
  const exists = fs.existsSync(restoredFile);
  const hash = exists ? crypto.createHash('sha256').update(fs.readFileSync(restoredFile)).digest('hex') : '';
  check('上传文件已恢复且内容一致', exists && hash === upHash, exists ? (hash === upHash ? 'sha256 相符' : 'sha256 不符') : '文件缺失');

  const loginable = restored.prepare('SELECT display_name FROM users WHERE email = ?').get('drill1@example.com');
  check('账号数据可读（能按邮箱查回）', loginable?.display_name === '演练用户 1', String(loginable?.display_name));
  restored.close();

  /* ---------- 6. 覆盖前确实留了原数据 ---------- */
  const aside = fs.readdirSync(work).filter((n) => n.startsWith('data.before-restore-'));
  check('覆盖前把原数据挪到了 data.before-restore-*（而不是删掉）', aside.length === 1, aside.join(','));

  console.log('');
  if (failures === 0) {
    console.log('  ✓ 演练通过：备份可用，恢复脚本可用，数据一致。\n');
  } else {
    console.log(`  × 演练失败：${failures} 项不通过。这份备份不能用来救数据。\n`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n  × 演练异常：${err.message}\n`);
  process.exitCode = 1;
} finally {
  /* 演练产物没有保留价值；失败时也清掉，免得下次误以为是数据 */
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch {
    console.log(`  （临时目录未能清理：${work}）`);
  }
}
