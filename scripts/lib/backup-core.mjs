/**
 * 备份 / 恢复的共用逻辑（v0.6）。
 *
 * 设计取舍：备份产物是**一个普通目录**，不是 tar、不是自定义格式。
 *
 *   backups/
 *     2026-11-24T14-30-00Z/
 *       app.db             ← SQLite 在线备份（一致快照）
 *       uploads/…          ← 上传文件原样拷贝
 *       manifest.json      ← 版本、行数、每个文件的 sha256
 *
 * 理由：灾难恢复那天，人多半是慌的。这时候能用 `cp`、`scp`、`rsync` 操作的东西，
 * 比需要用本项目的脚本才能解开的东西可靠得多。清单负责证明「这份备份是完整的」，
 * 但它不是恢复的前提——没有它也能恢复，只是少了校验。
 *
 * 为什么用 node:sqlite 的 `backup()` 而不是复制文件：WAL 模式下 app.db 还在被写，
 * 单纯 `cp` 可能拿到半新半旧的页。`backup()` 走 SQLite 的在线备份协议，
 * 保证拿到的是某个时间点的一致快照，**且服务不用停**。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function resolveDirs(env = process.env) {
  const root = ROOT;
  const dataDir = env.SHOUSHI_DATA_DIR ? path.resolve(env.SHOUSHI_DATA_DIR) : path.join(root, 'data');
  return {
    root,
    dataDir,
    uploadDir: path.join(dataDir, 'uploads'),
    dbPath: path.join(dataDir, 'app.db'),
    backupDir: env.SHOUSHI_BACKUP_DIR ? path.resolve(env.SHOUSHI_BACKUP_DIR) : path.join(dataDir, 'backups')
  };
}

/** 备份目录名用 UTC，避免服务器时区变化导致排序错乱 */
export function stampName(date = new Date()) {
  return date.toISOString().replace(/:/g, '-').replace(/\..+$/, 'Z');
}

export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** 递归拷贝，保留相对路径；不跟随符号链接（备份里出现链接说明有事不对劲） */
export function copyTree(src, dst, { onFile } = {}) {
  const out = { files: 0, bytes: 0, skippedLinks: 0 };
  if (!fs.existsSync(src)) return out;
  const stack = [['', src]];
  while (stack.length) {
    const [rel, dir] = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const from = path.join(dir, e.name);
      const to = path.join(dst, rel, e.name);
      if (e.isSymbolicLink()) {
        out.skippedLinks += 1;
        continue;
      }
      if (e.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        stack.push([path.join(rel, e.name), from]);
      } else if (e.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        const size = fs.statSync(to).size;
        out.files += 1;
        out.bytes += size;
        if (onFile) onFile(path.join(rel, e.name), to, size);
      }
    }
  }
  return out;
}

export function removeTree(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

/** 关键表的行数：恢复后拿它和清单对，比「文件在不在」更有说服力 */
export const COUNT_TABLES = ['users', 'sessions', 'tasks', 'study_sessions', 'files', 'words', 'mistakes', 'audit'];

export function tableCounts(db) {
  const out = {};
  for (const t of COUNT_TABLES) {
    try {
      out[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
    } catch {
      out[t] = null; // 老版本备份可能没有这张表
    }
  }
  return out;
}

/**
 * 打开一个数据库做只读校验。返回 { ok, integrity, counts, schemaVersion, error }。
 * `PRAGMA integrity_check` 是唯一能证明「这份文件还是不是一个能用的 SQLite」的办法，
 * 只看文件大小或能不能打开是不够的——损坏的文件照样能被打开。
 */
export function verifyDb(dbPath) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const value = integrity ? Object.values(integrity)[0] : 'unknown';
    let schemaVersion = null;
    try {
      schemaVersion = db.prepare('SELECT MAX(version) AS v FROM schema_meta').get()?.v ?? null;
    } catch {
      schemaVersion = null;
    }
    return { ok: value === 'ok', integrity: value, counts: tableCounts(db), schemaVersion, error: null };
  } catch (err) {
    return { ok: false, integrity: 'unreadable', counts: null, schemaVersion: null, error: err.message };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 在线备份。必须传一个已经打开源库的 DatabaseSync——调用方负责关它。
 * 返回实际写入的页数（0 也是成功，表示源库是空的）。
 */
export async function onlineBackup(sourceDb, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  return sqliteBackup(sourceDb, destFile);
}

/**
 * 把备份出来的库「收敛成单文件」。
 *
 * 源库是 WAL 模式，`backup()` 复制出来的目标库会继承 WAL——于是目录里会多出
 * `app.db-wal` 和 `app.db-shm`。这两个文件是噪音，更糟的是：恢复时只拷 `app.db`、
 * 漏掉 `-wal`，就可能丢掉最后一次 checkpoint 之后的数据。
 *
 * 所以备份完成后立刻切到 DELETE 日志模式并 checkpoint，让 app.db 自己就是完整的一份。
 * 这一步之后，`cp app.db` 就是一次正确的恢复——不需要任何本项目脚本。
 */
export function finalizeBackupDb(file) {
  let db = null;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA journal_mode = DELETE');
    return true;
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    /* 收敛后这两个文件应当已经为空；残留就删掉，避免被误当成「还要一起拷」 */
    ['-wal', '-shm'].forEach((suffix) => {
      const p = file + suffix;
      try {
        if (fs.existsSync(p) && fs.statSync(p).size === 0) fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    });
  }
}

/** 从源码里读 SCHEMA_VERSION，不 require('./server/db')——那会顺手建库，脚本不该有副作用 */
export function readSchemaVersion(root = ROOT) {
  try {
    const src = fs.readFileSync(path.join(root, 'server', 'db.js'), 'utf8');
    const m = /const SCHEMA_VERSION\s*=\s*(\d+)/.exec(src);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** 按目录名排序取最近的 N 个，多余的要删——备份不做保留策略，磁盘会先满 */
export function pruneBackups(backupDir, keep) {
  if (!fs.existsSync(backupDir)) return [];
  const names = fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(e.name))
    .map((e) => e.name)
    .sort();
  const drop = names.slice(0, Math.max(0, names.length - keep));
  drop.forEach((n) => removeTree(path.join(backupDir, n)));
  return drop;
}

export function humanBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
