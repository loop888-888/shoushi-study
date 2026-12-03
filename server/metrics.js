'use strict';

/**
 * 运行指标与告警判定（v0.6）。
 *
 * 为什么要有这一层：前五轮所有「健康」的结论都来自测试，而测试只能证明
 * 「此刻的代码在干净数据上是对的」。真实部署出问题时不会有测试来告诉你，
 * 需要的是**能被持续读到的数字**，以及「数字超过多少就该叫人」的阈值。
 *
 * 这里只做「读」，不做任何修改。副作用为零，所以可以安全地被 /health、
 * 被 `npm run watch`、被人随手 require 一遍。
 *
 * 阈值的默认值都刻意定得很宽：告警太吵等于没有告警，
 * 运维会开始忽略它，然后真的出事那天也没人看。
 */

const fs = require('node:fs');
const path = require('node:path');
const { db, DATA_DIR, UPLOAD_DIR, SCHEMA_VERSION, ROOT } = require('./db');

const BACKUP_DIR = process.env.SHOUSHI_BACKUP_DIR || path.join(DATA_DIR, 'backups');

const THRESHOLDS = {
  pendingDeletes: Number(process.env.SHOUSHI_ALERT_PENDING_DELETES || 20),
  backupMaxHours: Number(process.env.SHOUSHI_ALERT_BACKUP_MAX_HOURS || 36),
  diskFreeMb: Number(process.env.SHOUSHI_ALERT_DISK_FREE_MB || 500),
  deliveryFailsPerHour: Number(process.env.SHOUSHI_ALERT_DELIVERY_FAILS_PER_HOUR || 5),
  stuckCodes: Number(process.env.SHOUSHI_ALERT_STUCK_CODES || 10)
};

const one = (sql, ...args) => {
  const row = db.prepare(sql).get(...args);
  return row ? Object.values(row)[0] : 0;
};

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/** 上传目录的占用与文件数。逐层 walk，不用 shell 命令，跨平台一致 */
function walk(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* 读不到就按 0 算，不影响其他统计 */
        }
      }
    }
  }
  return { bytes, files };
}

function diskInfo(target = DATA_DIR) {
  try {
    const st = fs.statfsSync(target);
    const free = st.bavail * st.bsize;
    const total = st.blocks * st.bsize;
    return { freeBytes: free, totalBytes: total, usedPercent: total ? Math.round(((total - free) / total) * 100) : 0 };
  } catch {
    return { freeBytes: null, totalBytes: null, usedPercent: null };
  }
}

/** 最近一次备份：目录名以 UTC 时间戳开头，取最大者 */
function latestBackup() {
  let entries = [];
  try {
    entries = fs.readdirSync(BACKUP_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return { dir: BACKUP_DIR, exists: false, count: 0, latest: null };
  }
  const names = entries.map((e) => e.name).sort();
  const latestName = names[names.length - 1] || null;
  if (!latestName) return { dir: BACKUP_DIR, exists: true, count: 0, latest: null };

  const full = path.join(BACKUP_DIR, latestName);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(full, 'manifest.json'), 'utf8'));
  } catch {
    /* 没有清单也算存在，但会被下面的告警记为「不完整」 */
  }
  const createdAt = manifest && manifest.createdAt ? Date.parse(manifest.createdAt) : fs.statSync(full).mtimeMs;
  return {
    dir: BACKUP_DIR,
    exists: true,
    count: names.length,
    latest: {
      name: latestName,
      path: full,
      createdAt: new Date(createdAt).toISOString(),
      ageHours: Math.round(((Date.now() - createdAt) / 3600000) * 10) / 10,
      bytes: fileSize(path.join(full, 'app.db')),
      hasManifest: !!manifest,
      counts: manifest ? manifest.counts || null : null
    }
  };
}

function snapshot() {
  const now = Date.now();
  const hourAgo = now - 3600 * 1000;

  const deliveryOkHour = one("SELECT COUNT(*) FROM audit WHERE action = 'delivery.ok' AND at >= ?", hourAgo);
  const deliveryFailHour = one("SELECT COUNT(*) FROM audit WHERE action = 'delivery.fail' AND at >= ?", hourAgo);
  const lastOk = one("SELECT MAX(at) FROM audit WHERE action = 'delivery.ok'");
  const lastFail = one("SELECT MAX(at) FROM audit WHERE action = 'delivery.fail'");

  const uploads = walk(UPLOAD_DIR);
  const dbPath = path.join(DATA_DIR, 'app.db');
  const disk = diskInfo(DATA_DIR);
  const backups = latestBackup();

  const counts = {
    users: one('SELECT COUNT(*) FROM users'),
    sessions: one('SELECT COUNT(*) FROM sessions WHERE expires_at > ?', now),
    files: one('SELECT COUNT(*) FROM files'),
    pendingDeletes: one('SELECT COUNT(*) FROM pending_deletes'),
    /* pending 码正常只存在几秒；超过 60 秒还在的，说明进程在投递中途死过 */
    stuckCodes: one("SELECT COUNT(*) FROM auth_codes WHERE status = 'pending' AND created_at < ?", now - 60 * 1000),
    throttleRows: one('SELECT COUNT(*) FROM throttle'),
    auditRows: one('SELECT COUNT(*) FROM audit')
  };

  const alerts = [];
  const push = (level, code, message, value) => alerts.push({ level, code, message, value });

  if (counts.pendingDeletes >= THRESHOLDS.pendingDeletes) {
    push(
      'warn',
      'PENDING_DELETES_HIGH',
      `待清理文件队列有 ${counts.pendingDeletes} 条（阈值 ${THRESHOLDS.pendingDeletes}）：磁盘删除在持续失败，用户以为删掉了但文件还在`,
      counts.pendingDeletes
    );
  }
  if (counts.stuckCodes >= THRESHOLDS.stuckCodes) {
    push(
      'warn',
      'STUCK_CODES',
      `有 ${counts.stuckCodes} 条验证码停在 pending 状态超过 60 秒：上一次投递中途失败，用户可能收到了无法使用的码`,
      counts.stuckCodes
    );
  }
  if (!backups.exists || !backups.latest) {
    push('warn', 'NO_BACKUP', `还没有任何备份（目录 ${BACKUP_DIR}）：一旦磁盘损坏，数据全部丢失`, 0);
  } else if (!backups.latest.hasManifest) {
    push('warn', 'BACKUP_NO_MANIFEST', `最近一次备份 ${backups.latest.name} 没有 manifest.json，无法确认完整性`, 0);
  } else if (backups.latest.ageHours > THRESHOLDS.backupMaxHours) {
    push(
      'warn',
      'BACKUP_STALE',
      `最近一次备份是 ${backups.latest.ageHours} 小时前（阈值 ${THRESHOLDS.backupMaxHours}）：备份任务可能没在跑`,
      backups.latest.ageHours
    );
  }
  if (disk.freeBytes !== null && disk.freeBytes < THRESHOLDS.diskFreeMb * 1024 * 1024) {
    push(
      'critical',
      'DISK_LOW',
      `磁盘剩余 ${Math.round(disk.freeBytes / 1048576)} MB，低于阈值 ${THRESHOLDS.diskFreeMb} MB`,
      Math.round(disk.freeBytes / 1048576)
    );
  }
  if (deliveryFailHour >= THRESHOLDS.deliveryFailsPerHour) {
    push(
      'critical',
      'DELIVERY_FAILING',
      `最近一小时验证码投递失败 ${deliveryFailHour} 次：登录可能已经对新用户不可用`,
      deliveryFailHour
    );
  }

  return {
    at: new Date(now).toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    schemaVersion: SCHEMA_VERSION,
    counts,
    delivery: {
      okLastHour: deliveryOkHour,
      failLastHour: deliveryFailHour,
      lastOkAt: lastOk ? new Date(lastOk).toISOString() : null,
      lastFailAt: lastFail ? new Date(lastFail).toISOString() : null
    },
    storage: {
      dbBytes: fileSize(dbPath),
      walBytes: fileSize(`${dbPath}-wal`),
      uploads,
      disk
    },
    backups,
    thresholds: THRESHOLDS,
    alerts
  };
}

/** 给 /health 用的精简版：只留「运维需要一眼看到」的字段 */
function brief() {
  const s = snapshot();
  return {
    counts: s.counts,
    delivery: s.delivery,
    diskFreeMb: s.storage.disk.freeBytes === null ? null : Math.round(s.storage.disk.freeBytes / 1048576),
    lastBackup: s.backups.latest ? { name: s.backups.latest.name, ageHours: s.backups.latest.ageHours } : null,
    alerts: s.alerts,
    thresholds: s.thresholds
  };
}

module.exports = { snapshot, brief, THRESHOLDS, BACKUP_DIR, walk, diskInfo };
