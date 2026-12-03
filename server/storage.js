'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, UPLOAD_DIR, db } = require('./db');

const MAX_FILE_SIZE = (() => {
  const n = Number(process.env.SHOUSHI_FILE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
})();
const QUOTA = 200 * 1024 * 1024; // 账号总量 200 MB
const SIGN_TTL_MS = 5 * 60 * 1000;

/**
 * 补丁（4）§4.1：管理员下架的资料先移到这里隔离保留，不直接删除。
 * 隔离目录与上传目录同级但独立：备份时一起带上，恢复上架时再移回去。
 */
const QUARANTINE_DIR = path.join(DATA_DIR, 'quarantine');
const QUARANTINE_SAFE = /^[0-9a-f]{20}\.[a-z0-9]+$/;

/* 头像（v0.7 补丁第一批）：只允许 PNG / JPEG / WebP，上限 2 MB（裁剪后的头像远小于此） */
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const AVATAR_MAX_SIZE = 2 * 1024 * 1024;
const AVATAR_TYPES = {
  'image/png': { ext: '.png', magic: '89504e47' },
  'image/jpeg': { ext: '.jpg', magic: 'ffd8ff' },
  'image/webp': { ext: '.webp', magic: null } // webp 的 magic 在偏移 8 处，单独判断
};

function classifyAvatar(mime, buffer) {
  const t = AVATAR_TYPES[mime];
  if (!t) return null;
  if (t.magic) {
    /* 取 magic 字符串对应的完整字节数（每个十六进制字符半个字节） */
    const len = t.magic.length / 2;
    if (buffer.length < len) return null;
    if (!buffer.subarray(0, len).toString('hex').startsWith(t.magic)) return null;
  } else if (mime === 'image/webp') {
    /* WebP：RIFF....WEBP */
    if (buffer.subarray(0, 4).toString('ascii') !== 'RIFF' || buffer.subarray(8, 12).toString('ascii') !== 'WEBP') {
      return null;
    }
  }
  return t;
}

function saveAvatar({ userId, mime, buffer }) {
  const type = classifyAvatar(mime, buffer);
  if (!type) {
    const err = new Error('UNSUPPORTED_AVATAR');
    err.status = 415;
    throw err;
  }
  if (buffer.length === 0) {
    const err = new Error('EMPTY_FILE');
    err.status = 400;
    throw err;
  }
  if (buffer.length > AVATAR_MAX_SIZE) {
    const err = new Error('AVATAR_TOO_LARGE');
    err.status = 413;
    throw err;
  }
  const fileId = crypto.randomBytes(10).toString('hex');
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const filename = `${fileId}${type.ext}`;
  fs.writeFileSync(path.join(AVATAR_DIR, filename), buffer);
  return { fileId, mime, size: buffer.length };
}

function avatarPath(fileId) {
  if (!fileId) return null;
  /* 只允许十六进制的 fileId，防路径穿越 */
  if (!/^[0-9a-f]{20}$/.test(fileId)) return null;
  const dir = fs.readdirSync(AVATAR_DIR, { withFileTypes: true }).map((e) => e.name);
  const hit = dir.find((n) => n.startsWith(fileId));
  if (!hit) return null;
  const resolved = path.resolve(AVATAR_DIR, hit);
  if (!resolved.startsWith(path.resolve(AVATAR_DIR) + path.sep)) return null;
  return { path: resolved, ext: path.extname(hit) };
}

function removeAvatar(fileId) {
  const p = avatarPath(fileId);
  if (!p) return { ok: true, error: null };
  if (faulted(p.path)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.unlinkSync(p.path);
    return { ok: !fs.existsSync(p.path), error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

const TYPES = {
  '.png': { mime: 'image/png', kind: 'image', previewable: true },
  '.jpg': { mime: 'image/jpeg', kind: 'image', previewable: true },
  '.jpeg': { mime: 'image/jpeg', kind: 'image', previewable: true },
  '.webp': { mime: 'image/webp', kind: 'image', previewable: true },
  '.gif': { mime: 'image/gif', kind: 'image', previewable: true },
  '.pdf': { mime: 'application/pdf', kind: 'pdf', previewable: true },
  '.txt': { mime: 'text/plain; charset=utf-8', kind: 'text', previewable: true },
  '.md': { mime: 'text/plain; charset=utf-8', kind: 'text', previewable: true },
  '.doc': { mime: 'application/msword', kind: 'doc', previewable: false },
  '.docx': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kind: 'doc',
    previewable: false
  },
  '.xlsx': {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    kind: 'doc',
    previewable: false
  }
};

function secret() {
  const file = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  return fs.readFileSync(file, 'utf8').trim();
}

const sign = (fileId, userId, mode, exp) =>
  crypto
    .createHash('sha256')
    .update(`${secret()}|${fileId}|${userId}|${mode}|${exp}`)
    .digest('hex')
    .slice(0, 32);

function signedToken(fileId, userId, mode) {
  const exp = Date.now() + SIGN_TTL_MS;
  return `${exp}.${sign(fileId, userId, mode, exp)}`;
}

function verifyToken(fileId, userId, mode, token) {
  const [expRaw, sig] = String(token || '').split('.');
  const exp = Number(expRaw);
  if (!exp || !sig || exp < Date.now()) return false;
  const expected = sign(fileId, userId, mode, exp);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * 补丁（4）§4.2：可分享链接仍然只绑「资料 + 5 分钟」，但把发放者写进 token。
 * 签名覆盖 issuer，攻击者改不出真签名；下载时可以审计「谁发的 / 谁用的 / 哪个 IP」。
 * issuer 只清洗为 URL 安全字符，避免出现 '.' 破坏 token 的三段结构。
 */
function signedShareToken(fileId, itemId, issuerId) {
  const exp = Date.now() + SIGN_TTL_MS;
  const issuer = String(issuerId || 'anonymous').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'anonymous';
  const sig = sign(fileId, itemId, `public-share:${issuer}`, exp);
  return `${exp}.${issuer}.${sig}`;
}

/** 验证分享 token，成功返回发放者 ID；失败返回 null。 */
function verifyShareToken(fileId, itemId, token) {
  const [expRaw, issuer, sig] = String(token || '').split('.');
  const exp = Number(expRaw);
  if (!exp || !issuer || !sig || exp < Date.now()) return null;
  const expected = sign(fileId, itemId, `public-share:${issuer}`, exp);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return issuer;
}

function classify(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const type = TYPES[ext];
  if (!type) return null;
  return { ext, ...type };
}

function looksLike(type, buffer) {
  const hex = buffer.subarray(0, 12).toString('hex');
  if (type.kind === 'image') {
    if (type.ext === '.png') return hex.startsWith('89504e47');
    if (type.ext === '.jpg' || type.ext === '.jpeg') return hex.startsWith('ffd8ff');
    if (type.ext === '.gif') return hex.startsWith('474946');
    if (type.ext === '.webp') return buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (type.kind === 'pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (type.kind === 'doc') {
    // docx / doc 只做粗略校验：docx 是 zip，doc 是 OLE
    if (type.ext === '.xlsx') return hex.startsWith('504b0304');
    return hex.startsWith('504b0304') || hex.startsWith('d0cf11e0');
  }
  if (type.kind === 'text') {
    // 文本不允许出现 NUL 字节（避免把二进制伪装成文本）
    return !buffer.subarray(0, 4096).includes(0);
  }
  return true;
}

function saveUpload({ userId, name, buffer }) {
  const safeName = path.basename(String(name || '')).replace(/[\u0000-\u001f]/g, '').slice(0, 120) || 'unnamed';
  const type = classify(safeName);
  if (!type) {
    const err = new Error('UNSUPPORTED_TYPE');
    err.status = 415;
    throw err;
  }
  if (buffer.length === 0) {
    const err = new Error('EMPTY_FILE');
    err.status = 400;
    throw err;
  }
  if (buffer.length > MAX_FILE_SIZE) {
    const err = new Error('FILE_TOO_LARGE');
    err.status = 413;
    throw err;
  }
  if (!looksLike(type, buffer)) {
    const err = new Error('TYPE_MISMATCH');
    err.status = 415;
    throw err;
  }

  const id = crypto.randomBytes(10).toString('hex');
  const dir = path.join(UPLOAD_DIR, userId);
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(userId, `${id}${type.ext}`);
  fs.writeFileSync(path.join(UPLOAD_DIR, key), buffer);

  return {
    id,
    name: safeName,
    mime: type.mime,
    kind: type.kind,
    previewable: type.previewable,
    size: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    storageKey: key
  };
}

function storagePath(key) {
  const resolved = path.resolve(UPLOAD_DIR, key);
  if (!resolved.startsWith(path.resolve(UPLOAD_DIR) + path.sep)) return null;
  return resolved;
}

/**
 * 故障注入：只在非生产环境生效，用于测试「删不掉时会发生什么」。
 * 用法：SHOUSHI_FAULT_DELETE=stuck.png
 * 生产环境读取该变量也没有任何效果——避免它变成后门。
 */
const FAULT_PATTERNS = (process.env.SHOUSHI_FAULT_DELETE || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function faulted(target) {
  if (process.env.SHOUSHI_ENV === 'production') return false;
  if (FAULT_PATTERNS.includes('*')) return true;
  return FAULT_PATTERNS.some((p) => String(target).includes(p));
}

/**
 * 删除单个已存文件。
 * 返回 { ok, error }：**不吞异常**。v0.3 这里 catch 后什么都不做，
 * 于是「文件没删掉」和「文件本来就不存在」无法区分，注销照样报成功。
 */
function removeStored(key) {
  const file = storagePath(key);
  if (!file) return { ok: false, error: 'INVALID_KEY' };
  if (!fs.existsSync(file)) return { ok: true, error: null };
  if (faulted(file)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.unlinkSync(file);
    return { ok: !fs.existsSync(file), error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

/* ---------------- 隔离保留（补丁（4）§4.1） ---------------- */

/** 隔离区路径只允许 20 位十六进制 fileId + 小写扩展名，杜绝路径穿越。 */
function quarantinePath(key) {
  const base = path.basename(String(key || ''));
  if (!QUARANTINE_SAFE.test(base)) return null;
  return path.join(QUARANTINE_DIR, base);
}

function hasQuarantined(key) {
  const p = quarantinePath(key);
  return !!(p && fs.existsSync(p));
}

/**
 * 把文件从上传目录移入隔离目录（同盘 rename 是原子操作）。
 * 文件已不在原处但隔离区有副本时视为成功——这是重试路径，不是失败。
 */
function quarantineStored(key) {
  const src = storagePath(key);
  const dst = quarantinePath(key);
  if (!src || !dst) return { ok: false, error: 'INVALID_KEY' };
  if (!fs.existsSync(src)) return hasQuarantined(key) ? { ok: true, error: null } : { ok: false, error: 'MISSING' };
  if (faulted(src)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.mkdirSync(QUARANTINE_DIR, { recursive: true });
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
    fs.renameSync(src, dst);
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

/** 恢复上架：把隔离副本移回原路径。找不到副本时不碰数据库，交由调用方报错。 */
function restoreQuarantined(key) {
  const src = quarantinePath(key);
  const dst = storagePath(key);
  if (!src || !dst) return { ok: false, error: 'INVALID_KEY' };
  if (!fs.existsSync(src)) return { ok: false, error: 'QUARANTINE_MISSING' };
  if (faulted(src)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

/** 保留期结束后真正删除隔离副本。文件本来就不在时按成功处理，保证幂等。 */
function removeQuarantined(key) {
  const p = quarantinePath(key);
  if (!p) return { ok: false, error: 'INVALID_KEY' };
  if (!fs.existsSync(p)) return { ok: true, error: null };
  if (faulted(p)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.unlinkSync(p);
    return { ok: !fs.existsSync(p), error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

/** 删除用户目录，返回 { ok, error } */
function removeUserDir(userId) {
  if (!userId) return { ok: true, error: null };
  const dir = path.join(UPLOAD_DIR, userId);
  if (!fs.existsSync(dir)) return { ok: true, error: null };
  if (faulted(dir)) return { ok: false, error: 'EACCES (injected)' };
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: !fs.existsSync(dir), error: null };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

/**
 * 删除失败的文件进队列，等下一次维护任务重试。
 *
 * kind 区分对象类型（补丁（1）§4.3）：
 *   'upload' —— 用户上传的文件，走 removeStored（路径在 UPLOAD_DIR 下）
 *   'avatar' —— 头像，走 removeAvatar（路径在 AVATAR_DIR 下）
 * 两者路径规则不同，不区分就会算错路径，重试永远失败。
 */
function queuePending({ userId, storageKey, dir, reason, kind = 'upload' }) {
  db.prepare(
    `INSERT INTO pending_deletes (user_id, storage_key, dir, kind, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    userId || null,
    storageKey || null,
    dir || null,
    kind === 'avatar' ? 'avatar' : 'upload',
    String(reason || '').slice(0, 120),
    Date.now()
  );
}

/**
 * 重试待清理队列。返回 { tried, left }。
 * 仍失败的不删除，只累加 attempts，下轮再试——不做「试三次就丢弃」那种静默放弃。
 */
function retryPendingDeletes({ limit = 50 } = {}) {
  const rows = db
    .prepare('SELECT * FROM pending_deletes ORDER BY created_at ASC LIMIT ?')
    .all(limit);
  let tried = 0;
  rows.forEach((row) => {
    tried += 1;
    let r;
    if (row.kind === 'avatar') {
      r = removeAvatar(row.storage_key);
    } else if (row.dir) {
      r = removeUserDir(row.dir);
    } else {
      r = removeStored(row.storage_key);
    }
    if (r.ok) {
      db.prepare('DELETE FROM pending_deletes WHERE id = ?').run(row.id);
    } else {
      db.prepare('UPDATE pending_deletes SET attempts = attempts + 1, last_try = ?, reason = ? WHERE id = ?').run(
        Date.now(),
        String(r.error || 'unknown').slice(0, 120),
        row.id
      );
    }
  });
  const left = db.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c;
  return { tried, left };
}

function pendingCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c;
}

module.exports = {
  MAX_FILE_SIZE,
  QUOTA,
  SIGN_TTL_MS,
  TYPES,
  AVATAR_MAX_SIZE,
  AVATAR_TYPES,
  classify,
  saveUpload,
  storagePath,
  removeStored,
  removeUserDir,
  queuePending,
  retryPendingDeletes,
  pendingCount,
  signedToken,
  verifyToken,
  signedShareToken,
  verifyShareToken,
  quarantinePath,
  hasQuarantined,
  quarantineStored,
  restoreQuarantined,
  removeQuarantined,
  saveAvatar,
  avatarPath,
  removeAvatar
};
