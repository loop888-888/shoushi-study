'use strict';

const { db } = require('./db');
const auth = require('./auth');
const storage = require('./storage');
const { now } = require('./time');

/**
 * 账号销毁：**唯一**的「把人删干净」实现。
 *
 * 两处调用：
 *   1. 用户自己注销（`DELETE /api/me`，api.js）；
 *   2. 管理员强制注销（`POST /api/admin/users/:id/purge`，second-batch.js）。
 *
 * 为什么抽出来：管理员强制注销如果另写一遍，最可能出现的问题是
 * 「删了 users 行，但头像文件、公开头像、磁盘目录没清」——
 * 那等于留下一个没有主人的文件，还查不到是谁的。
 * 所以两条路径共用这一段，差异只在**谁发起**（写审计时区分）。
 */

function noteInconsistency(action, detail) {
  try {
    db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
      null,
      action,
      String(detail).slice(0, 200),
      null,
      now()
    );
  } catch {
    /* 连审计都写不进去，只能靠 stderr */
    console.error(`[inconsistency] ${action} ${detail}`);
  }
}

function deleteStoredAndQueue({ userId, storageKey = null, dir = null, reason = 'delete' }) {
  const r = dir ? storage.removeUserDir(dir) : storage.removeStored(storageKey);
  if (r.ok) return { ok: true, error: null, queued: false };
  storage.queuePending({ userId, storageKey, dir, reason: r.error || reason });
  return { ok: false, error: r.error, queued: true };
}

/**
 * 销毁一个账号。返回 deleteAccount 原本的响应体形状：
 * `{ ok, partial, removed, pending, message }`。
 *
 * 注意：**不碰会话 Cookie**。自己注销由调用方清；管理员强制注销时被删的是别人，
 * 更不能往管理员的响应里塞 Set-Cookie。
 */
function purgeAccount({ userId, contacts = [], avatarFileId = null, avatarPublicFileId = null }) {
  const removed = { audit: 0, codes: 0, throttle: 0, outbox: 0, files: 0, avatar: 0 };
  const pending = [];

  /* 0. 头像（私有 + 公开），与上传文件同属「磁盘数据」，先删 */
  if (avatarFileId) {
    const ar = storage.removeAvatar(avatarFileId);
    if (ar.ok) {
      removed.avatar = 1;
    } else {
      storage.queuePending({ userId, storageKey: avatarFileId, kind: 'avatar', reason: ar.error || 'account-deleted' });
      pending.push({ name: '头像', reason: ar.error });
    }
  }
  if (avatarPublicFileId) {
    const pr = storage.removeAvatar(avatarPublicFileId);
    if (pr.ok) {
      removed.publicAvatar = 1;
    } else {
      storage.queuePending({
        userId,
        storageKey: avatarPublicFileId,
        kind: 'avatar',
        reason: pr.error || 'account-deleted'
      });
      pending.push({ name: '公开头像', reason: pr.error });
    }
  }

  /* 1. 磁盘：先删上传文件（含错题附件——它们同样是 files 表里的一行） */
  const files = db.prepare('SELECT storage_key, name FROM files WHERE user_id = ?').all(userId);
  files.forEach((f) => {
    const r = deleteStoredAndQueue({ userId, storageKey: f.storage_key, reason: 'account-deleted' });
    if (r.ok) {
      removed.files += 1;
    } else {
      pending.push({ name: f.name, reason: r.error });
    }
  });
  const dirResult = deleteStoredAndQueue({ userId, dir: userId, reason: 'account-deleted' });
  if (!dirResult.ok) {
    pending.push({ name: `${userId}/`, reason: dirResult.error });
  }

  /* 2. 数据库：账号与业务数据在一个事务里删干净（子表靠 ON DELETE CASCADE） */
  db.exec('BEGIN');
  try {
    removed.audit = db.prepare('DELETE FROM audit WHERE user_id = ?').run(userId).changes;
    db.prepare('DELETE FROM invite_uses WHERE user_id = ?').run(userId);
    auth.revokeAllSessions(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已经自动回滚 */
    }
    /**
     * 走到这里：文件已经删了，账号行还在。
     * 如实说「文件已删、账号未删」，不抛 500、不报成功、不清 Cookie。
     */
    noteInconsistency('account.delete.db-failed', `user=${userId} reason=${err.message}`);
    console.error(`[purgeAccount] 文件已删、账号未删：user=${userId} ${err.message}`);
    return {
      ok: false,
      partial: true,
      needsAttention: true,
      stage: 'database',
      removed,
      pending: [...pending, { name: '账号记录', reason: '数据库删除未完成' }],
      message:
        '上传的文件已从磁盘删除，但账号记录没能删除，账号目前仍然存在。请稍后重试一次；如果持续失败，请联系管理员。'
    };
  }

  /* 3. 认证痕迹：验证码、限流桶、开发投递明文（涉及文件系统，放在事务外） */
  contacts.forEach((contact) => {
    const r = auth.forgetContact(contact);
    removed.codes += r.codes;
    removed.throttle += r.throttle;
    removed.outbox += r.outbox;
  });

  return {
    ok: pending.length === 0,
    partial: pending.length > 0,
    removed,
    pending,
    message:
      pending.length === 0
        ? '账号与数据已删除'
        : `账号已删除，但有 ${pending.length} 个文件暂时无法删除，已加入待清理队列，系统会继续重试`
  };
}

module.exports = { purgeAccount, noteInconsistency, deleteStoredAndQueue };
