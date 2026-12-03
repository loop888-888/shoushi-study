#!/usr/bin/env node
/**
 * 备份（v0.6）：`npm run backup`
 *
 * 做的事：对 app.db 做 SQLite 在线备份 + 拷贝 uploads + 写清单 + 校验 + 按策略清理旧备份。
 *
 * **可以在服务运行时执行**，不需要停机：`backup()` 拿到的是一致快照。
 * 这一点很重要——「需要停机才能备份」的系统，最后往往根本没有备份。
 *
 * 参数：
 *   --out <dir>    备份到别处（默认 data/backups；建议指到另一块盘或网络盘）
 *   --keep <n>     保留最近 n 份（默认取 SHOUSHI_BACKUP_KEEP，再默认 7；0 表示不清理）
 *   --no-prune     本次不清理
 *   --quiet        只输出结论
 *
 * 退出码：0 成功；1 失败（校验不过也算失败——备份了但恢复不了，等于没备份）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  resolveDirs,
  stampName,
  sha256File,
  copyTree,
  tableCounts,
  verifyDb,
  onlineBackup,
  finalizeBackupDb,
  readSchemaVersion,
  pruneBackups,
  humanBytes
} from './lib/backup-core.mjs';

// 先读 .env（v0.6）：否则 SHOUSHI_BACKUP_DIR 读不到，备份会退回 data/backups（同盘）。
import { loadDefaultEnvFile } from './lib/env.mjs';
loadDefaultEnvFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i !== -1 ? argv[i + 1] : null;
};
const quiet = argv.includes('--quiet');

const dirs = resolveDirs();
const targetRoot = argOf('--out') ? path.resolve(argOf('--out')) : dirs.backupDir;
const keep = Number(argOf('--keep') ?? process.env.SHOUSHI_BACKUP_KEEP ?? 7);

if (!fs.existsSync(dirs.dbPath)) {
  console.error(`× 找不到数据库：${dirs.dbPath}`);
  console.error('  还没有启动过服务？先 npm start 一次再备份。');
  process.exit(1);
}

const name = stampName();
const outDir = path.join(targetRoot, name);
const log = (...args) => {
  if (!quiet) console.log(...args);
};

console.log(`\n  备份 → ${outDir}`);

let source = null;
try {
  fs.mkdirSync(outDir, { recursive: true });

  /* 1. 数据库：在线备份，服务不用停 */
  source = new DatabaseSync(dirs.dbPath, { readOnly: true });
  const pages = await onlineBackup(source, path.join(outDir, 'app.db'));
  /* 收敛成单文件（见 finalizeBackupDb 注释）：否则目录里会有 -wal / -shm 旁文件 */
  finalizeBackupDb(path.join(outDir, 'app.db'));
  log(`    · app.db  ${humanBytes(fs.statSync(path.join(outDir, 'app.db')).size)}（${pages} 页）`);

  /* 2. 上传文件：原样拷贝，顺便算哈希 */
  const files = [];
  const up = copyTree(dirs.uploadDir, path.join(outDir, 'uploads'), {
    onFile: (rel, full, size) => {
      files.push({ path: rel, bytes: size, sha256: sha256File(full) });
    }
  });
  log(`    · uploads ${up.files} 个文件，${humanBytes(up.bytes)}`);

  /* 3. 校验备份本身：能不能打开、是否完整、行数对不对 */
  const verified = verifyDb(path.join(outDir, 'app.db'));
  const liveCounts = tableCounts(source);
  if (!verified.ok) {
    throw new Error(`备份出来的数据库校验失败：${verified.integrity} ${verified.error || ''}`);
  }
  const mismatched = Object.keys(liveCounts).filter((t) => liveCounts[t] !== verified.counts[t]);
  if (mismatched.length) {
    throw new Error(`备份行数与源库不一致：${mismatched.join(', ')}`);
  }

  /* 4. 清单：这是「这份备份是完整的」唯一凭据 */
  const manifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    app: 'shoushi-study',
    version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
    node: process.version,
    source: { dataDir: dirs.dataDir },
    schemaVersion: readSchemaVersion(),
    db: {
      bytes: fs.statSync(path.join(outDir, 'app.db')).size,
      sha256: sha256File(path.join(outDir, 'app.db')),
      integrity: verified.integrity,
      counts: verified.counts
    },
    uploads: { files: up.files, bytes: up.bytes, list: files },
    totalBytes: fs.statSync(path.join(outDir, 'app.db')).size + up.bytes
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  console.log(`  ✓ 完成：${humanBytes(manifest.totalBytes)}，校验 ${verified.integrity}，${verified.counts.users} 个账号`);

  /* 5. 清理旧备份 */
  if (!argv.includes('--no-prune') && keep > 0) {
    const dropped = pruneBackups(targetRoot, keep);
    if (dropped.length) console.log(`    清理旧备份 ${dropped.length} 份（保留最近 ${keep} 份）：${dropped.join(', ')}`);
  }
  const all = fs.readdirSync(targetRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  console.log(`    当前共 ${all} 份备份\n`);

  /* 是否与数据同盘：Windows 比盘符，类 Unix 比 stat.dev。
     只有真同盘才提示——之前是「无条件打印」，配了异盘备份后还在吓人，是误报。 */
  const sameVolume = (() => {
    try {
      if (process.platform === 'win32') {
        const vol = (p) => path.parse(p).root.toUpperCase();
        return vol(targetRoot) === vol(dirs.dataDir);
      }
      return fs.statSync(targetRoot).dev === fs.statSync(dirs.dataDir).dev;
    } catch {
      return true; /* 读不到就按最坏情况提示 */
    }
  })();
  if (sameVolume) {
    console.log('  提示：备份和数据在同一块盘上，磁盘坏了会一起没。');
    console.log('        把 --out 指到另一块盘 / NAS / 对象存储，才算真的防住磁盘故障。\n');
  } else {
    console.log('  ✓ 备份在另一块盘上，磁盘故障不会连带丢失。\n');
  }
} catch (err) {
  console.error(`\n  × 备份失败：${err.message}`);
  /* 失败时不留半成品：一份「看着像备份」的残缺目录比没有备份更危险 */
  try {
    fs.rmSync(outDir, { recursive: true, force: true });
    console.error('    已删除本次未完成的备份目录。\n');
  } catch {
    console.error(`    未能清理 ${outDir}，请手动删除。\n`);
  }
  process.exit(1);
} finally {
  if (source) {
    try {
      source.close();
    } catch {
      /* ignore */
    }
  }
}
