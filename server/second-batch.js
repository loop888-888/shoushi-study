'use strict';

/**
 * 第二批功能（v0.8.0）：公开资料库、讨论区、每周学习周报、今日提示条、任务完成率。
 *
 * 设计边界（补丁（2）.md §4.4）：
 *   - 私有头像接口 GET /api/users/:id/avatar 保持"仅本人可读"，这里一行都不改。
 *   - 讨论区与公开资料库只引用 users.avatar_public_file_id，
 *     通过 GET /api/users/:id/avatar/public 读取，绝不复用私有头像接口。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db } = require('./db');
const storage = require('./storage');
const { purgeAccount } = require('./account-purge');
const { now, dayKey, addDays, rangeDays, dayStart } = require('./time');
const { badRequest, forbiddenAs, notFound, tooMany, ApiError } = require('./errors');

const uid = () => crypto.randomBytes(10).toString('hex');

function writeAudit(userId, action, detail, ip) {
  try {
    db.prepare('INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?, ?, ?, ?, ?)').run(
      userId || null,
      action,
      String(detail || '').slice(0, 200),
      ip || null,
      now()
    );
  } catch (err) {
    console.error(`[audit] 写入失败 action=${action}：${err.message}`);
  }
}

/** 简单限流桶：复用 throttle 表，只计数不释放（发帖/上传/举报这类操作不需要退还窗口） */
function hitBucket(bucket, limit, windowMs) {
  const since = now() - windowMs;
  db.prepare('DELETE FROM throttle WHERE at < ?').run(since - 60 * 60 * 1000);
  const used = db
    .prepare('SELECT COUNT(*) AS c FROM throttle WHERE bucket = ? AND at >= ?')
    .get(bucket, since).c;
  if (used >= limit) return false;
  db.prepare('INSERT INTO throttle (bucket, at) VALUES (?, ?)').run(bucket, now());
  return true;
}

/** XHR 上传的元数据头用 encodeURIComponent 传输，避免中文出现在 HTTP 头里 */
function headerText(value) {
  const raw = String(value || '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 纯文本：剥掉 HTML 标签与控制字符。前端一律 textContent 渲染，不解析富文本。 */
function plainBody(value, max = 2000) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, max);
}

const splitList = (raw) =>
  String(raw || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
const ADMIN_IDS = new Set(splitList(process.env.SHOUSHI_ADMIN_IDS));
const ADMIN_EMAILS = new Set(splitList(process.env.SHOUSHI_ADMIN_EMAILS).map((s) => s.toLowerCase()));

function isAdmin(ctx) {
  return ADMIN_IDS.has(ctx.user.id) || !!(ctx.user.email && ADMIN_EMAILS.has(String(ctx.user.email).toLowerCase()));
}

function isBanned(userId) {
  return !!db
    .prepare(
      'SELECT 1 AS x FROM user_bans WHERE user_id = ? AND active = 1 AND (until_at IS NULL OR until_at > ?) LIMIT 1'
    )
    .get(userId, now());
}

/* ---------- 补丁（3）新增配置与通用助手 ---------- */


function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : fallback;
}

const PUBLIC_LIBRARY_MAX_ITEMS = (() => {
  const raw = process.env.SHOUSHI_PUBLIC_LIBRARY_MAX_ITEMS;
  if (raw === undefined || String(raw).trim() === '') return Infinity;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? (n === 0 ? Infinity : n) : Infinity;
})();
const PUBLIC_LIBRARY_MAX_BYTES = (() => {
  const raw = process.env.SHOUSHI_PUBLIC_LIBRARY_MAX_BYTES;
  if (raw === undefined || String(raw).trim() === '') return Infinity;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? (n === 0 ? Infinity : n) : Infinity;
})();
const PUBLIC_UPLOAD_PER_HOUR = Math.max(0, Number(process.env.SHOUSHI_PUBLIC_UPLOAD_PER_HOUR || 0) || 0);

/**
 * 补丁（4）§4.1：下架资料的隔离保留天数。
 * 评审建议 7–30 天，默认 14 天；越界或非整数一律回落默认值，避免误设成 0 立即抹掉证据。
 */
const RETENTION_DAYS_DEFAULT = 14;
const RETENTION_DAYS = (() => {
  const raw = process.env.SHOUSHI_RETENTION_DAYS;
  if (raw === undefined || String(raw).trim() === '') return RETENTION_DAYS_DEFAULT;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 7 && n <= 30 ? n : RETENTION_DAYS_DEFAULT;
})();
const RETENTION_MS = RETENTION_DAYS * 24 * 3600 * 1000;

/** 故障注入：只在非生产环境生效，模拟「文件已落盘但写库失败」。 */
const FAULT_PUBLIC_LIBRARY_INSERT =
  process.env.SHOUSHI_FAULT_PUBLIC_DB === '1' && process.env.SHOUSHI_ENV !== 'production';

/** LIKE 通配符必须当字面量处理，否则输入 % / _ 会改变查询语义。 */
function escapeLike(raw) {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}

/**
 * 公开资料已占用的数量与字节数。文件本体仍在私有目录，按实际文件大小累计。
 * 补丁（4）§4.3：磁盘上已丢失的「幽灵文件」不再占份数配额——异常恢复后用户能自救。
 */
function publicQuota(userId, extraBytes = 0) {
  /* 只算仍在展示的资料：用户删除或管理员下架后，配额应当释放。 */
  const rows = db
    .prepare("SELECT file_id FROM public_library_items WHERE uploader_id = ? AND status = 'active'")
    .all(userId);
  let bytes = 0;
  let count = 0;
  for (const row of rows) {
    const p = storage.storagePath(row.file_id);
    if (!p || !fs.existsSync(p)) continue;
    count += 1;
    try {
      bytes += fs.statSync(p).size;
    } catch {
      /* 文件读不到时不计入，避免一个坏文件把上传永久卡死 */
    }
  }
  return { count, bytes: bytes + extraBytes };
}

/** 写库失败后不能留下孤儿文件；删不掉就进既有重试队列，不静默放弃。 */
function cleanupOrphanUpload(ctx, saved, reason) {
  const r = storage.removeStored(saved.storageKey);
  if (!r.ok) {
    storage.queuePending({
      userId: ctx.user.id,
      storageKey: saved.storageKey,
      kind: 'upload',
      reason: String(reason || '').slice(0, 120)
    });
  }
  writeAudit(
    ctx.user.id,
    r.ok ? 'public-library.upload.orphan.cleaned' : 'public-library.upload.orphan.deferred',
    `${saved.storageKey} ${reason || ''}`,
    ctx.ip
  );
}

/**
 * 下架 / 删除公开资料。
 *
 * 补丁（4）§4.1：管理员下架只做逻辑下架，文件移入隔离目录保留 RETENTION_DAYS 天，
 * 期间可从处理台恢复上架；到期才由维护任务真正删除。隔离失败时文件留在原处，
 * 由维护任务重试——绝不因为「下架」这个管理动作直接抹掉物理文件。
 *
 * 用户主动删除仍立即删除（明确的个人意图，且配额应及时释放）。
 */
function retirePublicLibrary(row, ctx, action, { quarantine = false } = {}) {
  if (row.status !== 'removed') {
    db.prepare("UPDATE public_library_items SET status = 'removed', updated_at = ? WHERE id = ?").run(now(), row.id);
  }
  let ok = true;
  let quarantined = false;
  if (quarantine) {
    const q = storage.quarantineStored(row.file_id);
    quarantined = q.ok;
    writeAudit(
      ctx.user.id,
      q.ok ? 'public-library.quarantined' : 'public-library.quarantine.deferred',
      `${row.id} retain=${RETENTION_DAYS}d ${q.error || ''}`.trim(),
      ctx.ip
    );
  } else {
    const r = storage.removeStored(row.file_id);
    ok = r.ok;
    if (!r.ok) {
      storage.queuePending({
        userId: row.uploader_id,
        storageKey: row.file_id,
        kind: 'upload',
        reason: String(r.error || action).slice(0, 120)
      });
    }
  }
  writeAudit(ctx.user.id, action, `${row.id}${ok ? '' : ' deferred'}`, ctx.ip);
  return { ok, quarantined };
}

/** 禁言只拦普通用户；管理员仍可履行治理职责。 */
function ensureNotBannedForOwnContent(ctx) {
  if (!isAdmin(ctx) && isBanned(ctx.user.id)) {
    throw forbiddenAs('USER_BANNED', '账号已被禁言，不能修改或删除内容');
  }
}

/** 公开身份摘要：只暴露昵称/用户名/公开头像，绝不泄露手机、邮箱、私有头像 */
function publicUserBrief(userId) {
  const row = db
    .prepare('SELECT id, display_name, username, avatar_public_file_id FROM users WHERE id = ?')
    .get(userId);
  if (!row) return { id: userId, name: '已注销用户', username: null, publicAvatarUrl: null };
  return {
    id: row.id,
    name: row.display_name,
    username: row.username || null,
    publicAvatarUrl: row.avatar_public_file_id ? `/api/users/${row.id}/avatar/public` : null
  };
}

/* ---------------- 公开头像（补丁（2）§4.4） ---------------- */

/** 与私有头像共用物理目录和校验，但写在独立的 users.avatar_public_file_id 列 */
const uploadPublicAvatar = async (ctx) => {
  const dataUrl = String(ctx.body.avatar || '');
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw badRequest('INVALID_AVATAR', '头像格式不正确（需 PNG / JPEG / WebP）');
  let buffer;
  try {
    buffer = Buffer.from(m[2], 'base64');
  } catch {
    throw badRequest('INVALID_AVATAR', '头像数据无法解析');
  }
  let saved;
  try {
    saved = storage.saveAvatar({ userId: ctx.user.id, mime: m[1], buffer });
  } catch (err) {
    const map = {
      UNSUPPORTED_AVATAR: ['UNSUPPORTED_AVATAR', '仅支持 PNG / JPEG / WebP 头像'],
      AVATAR_TOO_LARGE: ['AVATAR_TOO_LARGE', '头像不能超过 2 MB'],
      EMPTY_FILE: ['EMPTY_FILE', '头像为空']
    };
    const [code, message] = map[err.message] || ['UPLOAD_FAILED', '头像保存失败，请稍后重试'];
    throw new ApiError(err.status || 400, code, message);
  }
  const old = ctx.user.avatar_public_file_id;
  db.prepare('UPDATE users SET avatar_public_file_id = ? WHERE id = ?').run(saved.fileId, ctx.user.id);
  if (old) {
    const r = storage.removeAvatar(old);
    if (!r.ok) {
      storage.queuePending({
        userId: ctx.user.id,
        storageKey: old,
        kind: 'avatar',
        reason: r.error || 'unknown'
      });
      writeAudit(ctx.user.id, 'avatar.public.delete.deferred', `旧公开头像 ${old} 删除失败：${r.error || 'unknown'}`, ctx.ip);
    }
  }
  writeAudit(ctx.user.id, 'avatar.public.upload', `公开头像 ${saved.fileId}`, ctx.ip);
  return { body: { publicAvatarFileId: saved.fileId } };
};

const removePublicAvatar = async (ctx) => {
  const old = ctx.user.avatar_public_file_id;
  let deferred = false;
  if (old) {
    db.prepare('UPDATE users SET avatar_public_file_id = NULL WHERE id = ?').run(ctx.user.id);
    const r = storage.removeAvatar(old);
    if (!r.ok) {
      deferred = true;
      storage.queuePending({
        userId: ctx.user.id,
        storageKey: old,
        kind: 'avatar',
        reason: r.error || 'unknown'
      });
      writeAudit(ctx.user.id, 'avatar.public.delete.deferred', `公开头像 ${old} 删除失败，已排队：${r.error || 'unknown'}`, ctx.ip);
    }
  }
  return { body: { ok: true, publicAvatarFileId: null, deferredCleanup: deferred } };
};

/**
 * 任何人都能读的"公开头像"。
 * 注意：这里读的是 avatar_public_file_id，不是私有头像的 avatar_file_id。
 * 私有头像接口保持原样，不受这个接口影响。
 */
const getPublicAvatar = async (ctx) => {
  const row = db.prepare('SELECT avatar_public_file_id FROM users WHERE id = ?').get(ctx.params.id);
  if (!row || !row.avatar_public_file_id) throw notFound('该用户未设置公开头像');
  const p = storage.avatarPath(row.avatar_public_file_id);
  if (!p) throw notFound('公开头像文件已丢失');
  const data = fs.readFileSync(p.path);
  const mime = p.ext === '.png' ? 'image/png' : p.ext === '.webp' ? 'image/webp' : 'image/jpeg';
  ctx.res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': data.length,
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
  });
  ctx.res.end(data);
  return null;
};

/* ---------------- 公开资料库 ---------------- */

function mapLibraryItem(row) {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    category: row.category,
    tags: row.tags ? row.tags.split(',').filter(Boolean) : [],
    source: row.source,
    status: row.status,
    downloads: row.downloads,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    uploader: publicUserBrief(row.uploader_id)
  };
}

const listPublicLibrary = async (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().slice(0, 80);
  const category = String(ctx.query.get('category') || '').trim().slice(0, 40);
  const page = Math.max(1, Math.min(1000, Number(ctx.query.get('page')) || 1));
  const size = Math.max(1, Math.min(10000, Number(ctx.query.get('size')) || 10000));
  const where = ["status = 'active'"];
  const args = [];
  if (q) {
    where.push("(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    args.push(like, like, like);
  }
  if (category && category !== 'all') {
    where.push('category = ?');
    args.push(category);
  }
  const clause = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM public_library_items WHERE ${clause}`).get(...args).c;
  const rows = db
    .prepare(
      `SELECT * FROM public_library_items WHERE ${clause}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...args, size, (page - 1) * size);
  return { body: { total, page, size, items: rows.map(mapLibraryItem) } };
};

/** 文件本体仍走私有存储；"公开"只是数据库里的一个维度 + 服务端鉴权 */
const uploadPublicLibrary = async (ctx) => {
  if (PUBLIC_UPLOAD_PER_HOUR > 0 && !hitBucket(`pub-upload:${ctx.user.id}`, PUBLIC_UPLOAD_PER_HOUR, 60 * 60 * 1000)) {
    throw tooMany(`每小时最多上传 ${PUBLIC_UPLOAD_PER_HOUR} 份公开资料`);
  }
  const name = headerText(ctx.req.headers['x-file-name']).slice(0, 120);
  if (!name) throw badRequest('MISSING_FILENAME', '缺少文件名');

  /* 配额在写盘前检查：拒绝时不留任何文件，也不消耗磁盘配额。 */
  const quota = publicQuota(ctx.user.id, ctx.raw.length);
  if (Number.isFinite(PUBLIC_LIBRARY_MAX_ITEMS) && quota.count >= PUBLIC_LIBRARY_MAX_ITEMS) {
    throw new ApiError(
      413,
      'PUBLIC_LIBRARY_ITEM_LIMIT',
      `公开资料最多 ${PUBLIC_LIBRARY_MAX_ITEMS} 份，请先清理旧资料`
    );
  }
  if (quota.bytes > PUBLIC_LIBRARY_MAX_BYTES) {
    throw new ApiError(
      413,
      'PUBLIC_LIBRARY_QUOTA',
      `公开资料总容量上限为 ${Math.round(PUBLIC_LIBRARY_MAX_BYTES / 1024 / 1024)} MB，请先清理旧资料`
    );
  }

  let saved;
  try {
    saved = storage.saveUpload({ userId: ctx.user.id, name, buffer: ctx.raw });
  } catch (err) {
    const map = {
      UNSUPPORTED_TYPE: ['UNSUPPORTED_TYPE', '文件类型不支持'],
      FILE_TOO_LARGE: ['FILE_TOO_LARGE', '文件大小不符合服务端配置'],
      TYPE_MISMATCH: ['TYPE_MISMATCH', '文件内容与扩展名不一致'],
      EMPTY_FILE: ['EMPTY_FILE', '文件为空']
    };
    const [code, message] = map[err.message] || ['UPLOAD_FAILED', '保存失败，请稍后重试'];
    throw new ApiError(err.status || 400, code, message);
  }
  const title = plainBody(headerText(ctx.req.headers['x-title']) || name, 120) || '未命名资料';
  const summary = plainBody(headerText(ctx.req.headers['x-summary']), 500);
  const category = plainBody(headerText(ctx.req.headers['x-category']) || 'other', 40) || 'other';
  const tags = plainBody(headerText(ctx.req.headers['x-tags']), 200);
  const source = plainBody(headerText(ctx.req.headers['x-source']), 300);
  if (!plainBody(title, 120)) throw badRequest('INVALID_TITLE', '标题不能为空');
  const id = uid();
  const at = now();
  try {
    if (FAULT_PUBLIC_LIBRARY_INSERT) throw new Error('injected-public-library-insert');
    db.prepare(
      `INSERT INTO public_library_items
        (id, uploader_id, file_id, title, summary, category, tags, source, status, downloads, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)`
    ).run(id, ctx.user.id, saved.storageKey, title, summary, category, tags, source, at, at);
  } catch (err) {
    cleanupOrphanUpload(ctx, saved, err.message);
    throw new ApiError(500, 'PUBLIC_LIBRARY_SAVE_FAILED', '公开资料登记失败，已清理临时文件，请稍后重试');
  }
  writeAudit(ctx.user.id, 'public-library.upload', `${id} ${title}`, ctx.ip);
  return { status: 201, body: { item: mapLibraryItem(db.prepare('SELECT * FROM public_library_items WHERE id = ?').get(id)) } };
};

const getPublicLibraryItem = async (ctx) => {
  const row = db
    .prepare("SELECT * FROM public_library_items WHERE id = ? AND status = 'active'")
    .get(ctx.params.id);
  if (!row) throw notFound('资料不存在或已下架');
  const item = mapLibraryItem(row);
  /* 短时链接指向服务端，下载时重新校验登录态与资料状态。
     补丁（3）§4.6：token 绑定「资料 + 时间」，不绑定下载人——登录后的朋友之间可以转发分享。
     补丁（4）§4.2：token 额外携带发放者 ID（参与签名），下载时写审计，便于追溯传播路径。 */
  item.downloadUrl = `/api/public-library/${row.id}/download?token=${encodeURIComponent(
    storage.signedShareToken(row.file_id, row.id, ctx.user.id)
  )}`;
  return { body: { item } };
};

const downloadPublicLibrary = async (ctx) => {
  const row = db
    .prepare("SELECT * FROM public_library_items WHERE id = ? AND status = 'active'")
    .get(ctx.params.id);
  if (!row) throw notFound('资料不存在或已下架');
  if (!hitBucket(`public-download:${ctx.user.id}`, 120, 60 * 60 * 1000)) {
    throw tooMany('每小时最多下载 120 份公开资料');
  }
  const token = String(ctx.query.get('token') || '');
  const issuer = storage.verifyShareToken(row.file_id, row.id, token);
  if (!issuer) {
    throw forbiddenAs('PUBLIC_LINK_EXPIRED', '下载链接无效或已过期，请重新打开资料页');
  }
  const file = storage.storagePath(row.file_id);
  if (!file || !fs.existsSync(file)) throw notFound('资料文件已丢失');
  const data = fs.readFileSync(file);
  db.prepare('UPDATE public_library_items SET downloads = downloads + 1 WHERE id = ?').run(row.id);
  /* 发放者与下载者分开留痕：链接可转发，但传播路径可查。 */
  writeAudit(ctx.user.id, 'public-library.download', `${row.id} issuer=${issuer}`, ctx.ip);
  /* HTTP 头必须是 latin1：中文标题直接塞进 filename 会抛 ERR_INVALID_CHAR。
     用资料 ID 做 ASCII 文件名，原始标题只显示在页面上。 */
  const safeName = `download-${row.id}`;
  ctx.res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': data.length,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  });
  ctx.res.end(data);
  return null;
};

function reportHandler(targetType, table, authorCol, notFoundMessage) {
  return async (ctx) => {
    const row = db.prepare(`SELECT id, ${authorCol} AS author FROM ${table} WHERE id = ?`).get(ctx.params.id);
    if (!row) throw notFound(notFoundMessage);
    if (row.author === ctx.user.id) throw badRequest('CANNOT_REPORT_OWN', '不能举报自己的内容');
    const reason = plainBody(ctx.body.reason, 300);
    if (reason.length < 2) throw badRequest('INVALID_REASON', '请说明举报原因（至少 2 个字）');
    if (!hitBucket(`report:${ctx.user.id}`, 20, 60 * 60 * 1000)) throw tooMany('每小时最多举报 20 次');
    const exists = db
      .prepare('SELECT 1 AS x FROM reports WHERE target_type = ? AND target_id = ? AND reporter_id = ?')
      .get(targetType, ctx.params.id, ctx.user.id);
    if (exists) throw badRequest('ALREADY_REPORTED', '你已经举报过这条内容');
    db.prepare(
      `INSERT INTO reports (id, target_type, target_id, reporter_id, reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`
    ).run(uid(), targetType, ctx.params.id, ctx.user.id, reason, now());
    writeAudit(ctx.user.id, 'report.create', `${targetType}:${ctx.params.id}`, ctx.ip);
    return { status: 201, body: { ok: true } };
  };
}

const reportLibrary = reportHandler('library', 'public_library_items', 'uploader_id', '资料不存在');

const takedownLibrary = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以下架资料');
  const row = db.prepare('SELECT * FROM public_library_items WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('资料不存在');
  const r = retirePublicLibrary(row, ctx, 'public-library.takedown', { quarantine: true });
  return {
    body: {
      ok: true,
      status: 'removed',
      quarantined: r.quarantined,
      retentionDays: RETENTION_DAYS,
      deferredCleanup: !r.quarantined
    }
  };
};

/** 补丁（3）配套配额：上传者需要能清掉自己的旧资料，否则配额一旦满就无法自救。 */
const deletePublicLibrary = async (ctx) => {
  const row = db.prepare('SELECT * FROM public_library_items WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('资料不存在');
  if (row.uploader_id !== ctx.user.id && !isAdmin(ctx)) throw forbiddenAs('NOT_OWNER', '只能删除自己的资料');
  const r = retirePublicLibrary(row, ctx, 'public-library.delete');
  return { body: { ok: true, status: 'removed', deferredCleanup: !r.ok } };
};

/* ---------------- 讨论区 ---------------- */

const listDiscussion = async (ctx) => {
  const category = String(ctx.query.get('category') || 'all').slice(0, 40);
  const q = String(ctx.query.get('q') || '').trim().slice(0, 80);
  const page = Math.max(1, Math.min(1000, Number(ctx.query.get('page')) || 1));
  const size = Math.max(1, Math.min(50, Number(ctx.query.get('size')) || 20));
  const categories = db
    .prepare("SELECT id, name, slug, sort FROM discussion_categories WHERE status = 'active' ORDER BY sort ASC")
    .all();
  const where = ["p.status = 'active'"];
  const args = [];
  if (category !== 'all') {
    where.push('p.category_id = ?');
    args.push(category);
  }
  if (q) {
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    args.push(like, like);
  }
  const clause = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM discussion_posts p WHERE ${clause}`).get(...args).c;
  const rows = db
    .prepare(
      `SELECT p.*,
              (SELECT COUNT(*) FROM discussion_replies r WHERE r.post_id = p.id AND r.status = 'active') AS reply_count
       FROM discussion_posts p WHERE ${clause}
       ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...args, size, (page - 1) * size);
  return {
    body: {
      total,
      page,
      size,
      categories,
      posts: rows.map((r) => ({
        id: r.id,
        title: r.title,
        excerpt: String(r.body || '').slice(0, 120),
        categoryId: r.category_id,
        author: publicUserBrief(r.user_id),
        replyCount: r.reply_count,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }))
    }
  };
};

const getDiscussionPost = async (ctx) => {
  const row = db
    .prepare("SELECT * FROM discussion_posts WHERE id = ? AND status = 'active'")
    .get(ctx.params.id);
  if (!row) throw notFound('帖子不存在或已删除');
  const replies = db
    .prepare("SELECT * FROM discussion_replies WHERE post_id = ? AND status = 'active' ORDER BY created_at ASC")
    .all(row.id);
  return {
    body: {
      post: {
        id: row.id,
        title: row.title,
        body: row.body,
        categoryId: row.category_id,
        author: publicUserBrief(row.user_id),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        canEdit: row.user_id === ctx.user.id || isAdmin(ctx)
      },
      replies: replies.map((r) => ({
        id: r.id,
        body: r.body,
        author: publicUserBrief(r.user_id),
        createdAt: r.created_at,
        canEdit: r.user_id === ctx.user.id || isAdmin(ctx)
      }))
    }
  };
};

const createDiscussionPost = async (ctx) => {
  if (isBanned(ctx.user.id)) throw forbiddenAs('USER_BANNED', '账号已被禁言，不能发言');
  const categoryId = plainBody(ctx.body.categoryId, 40) || 'cat-general';
  if (!db.prepare("SELECT 1 AS x FROM discussion_categories WHERE id = ? AND status = 'active'").get(categoryId)) {
    throw badRequest('INVALID_CATEGORY', '帖子分类不存在');
  }
  const title = plainBody(ctx.body.title, 120);
  const body = plainBody(ctx.body.body, 4000);
  if (title.length < 2) throw badRequest('INVALID_TITLE', '标题至少 2 个字');
  if (body.length < 2) throw badRequest('INVALID_BODY', '正文至少 2 个字');
  if (!hitBucket(`discussion-post:${ctx.user.id}`, 10, 60 * 60 * 1000)) throw tooMany('每小时最多发 10 帖');
  const id = uid();
  const at = now();
  db.prepare(
    `INSERT INTO discussion_posts (id, user_id, category_id, title, body, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
  ).run(id, ctx.user.id, categoryId, title, body, at, at);
  writeAudit(ctx.user.id, 'discussion.post.create', id, ctx.ip);
  return { status: 201, body: { id } };
};

const patchDiscussionPost = async (ctx) => {
  ensureNotBannedForOwnContent(ctx);
  const row = db.prepare("SELECT * FROM discussion_posts WHERE id = ? AND status = 'active'").get(ctx.params.id);
  if (!row) throw notFound('帖子不存在');
  if (row.user_id !== ctx.user.id && !isAdmin(ctx)) throw forbiddenAs('NOT_OWNER', '只能编辑自己的帖子');
  const title = plainBody(ctx.body.title, 120);
  const body = plainBody(ctx.body.body, 4000);
  if (title.length < 2 || body.length < 2) throw badRequest('INVALID_CONTENT', '标题和正文至少 2 个字');
  db.prepare('UPDATE discussion_posts SET title = ?, body = ?, updated_at = ? WHERE id = ?').run(
    title,
    body,
    now(),
    row.id
  );
  writeAudit(ctx.user.id, 'discussion.post.edit', row.id, ctx.ip);
  return { body: { ok: true } };
};

const deleteDiscussionPost = async (ctx) => {
  ensureNotBannedForOwnContent(ctx);
  const row = db.prepare("SELECT * FROM discussion_posts WHERE id = ? AND status = 'active'").get(ctx.params.id);
  if (!row) throw notFound('帖子不存在');
  if (row.user_id !== ctx.user.id && !isAdmin(ctx)) throw forbiddenAs('NOT_OWNER', '只能删除自己的帖子');
  /* 删除不可恢复：软删除只保留行用于审计与引用完整性，接口上不再可见 */
  db.prepare("UPDATE discussion_posts SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.id);
  writeAudit(ctx.user.id, 'discussion.post.delete', row.id, ctx.ip);
  return { body: { ok: true } };
};

const createDiscussionReply = async (ctx) => {
  if (isBanned(ctx.user.id)) throw forbiddenAs('USER_BANNED', '账号已被禁言，不能发言');
  const post = db.prepare("SELECT id FROM discussion_posts WHERE id = ? AND status = 'active'").get(ctx.params.id);
  if (!post) throw notFound('帖子不存在或已删除');
  const body = plainBody(ctx.body.body, 2000);
  if (body.length < 2) throw badRequest('INVALID_BODY', '回复至少 2 个字');
  if (!hitBucket(`discussion-reply:${ctx.user.id}`, 30, 60 * 60 * 1000)) throw tooMany('每小时最多回复 30 次');
  const id = uid();
  db.prepare(
    `INSERT INTO discussion_replies (id, post_id, user_id, body, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`
  ).run(id, post.id, ctx.user.id, body, now(), now());
  writeAudit(ctx.user.id, 'discussion.reply.create', `${post.id}:${id}`, ctx.ip);
  return { status: 201, body: { id } };
};

const deleteDiscussionReply = async (ctx) => {
  ensureNotBannedForOwnContent(ctx);
  const row = db.prepare("SELECT * FROM discussion_replies WHERE id = ? AND status = 'active'").get(ctx.params.id);
  if (!row) throw notFound('回复不存在');
  if (row.user_id !== ctx.user.id && !isAdmin(ctx)) throw forbiddenAs('NOT_OWNER', '只能删除自己的回复');
  db.prepare("UPDATE discussion_replies SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.id);
  writeAudit(ctx.user.id, 'discussion.reply.delete', row.id, ctx.ip);
  return { body: { ok: true } };
};

const reportPost = reportHandler('post', 'discussion_posts', 'user_id', '帖子不存在');
const reportReply = reportHandler('reply', 'discussion_replies', 'user_id', '回复不存在');

const banUser = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以禁言');
  const userId = plainBody(ctx.body.userId, 40);
  if (!userId || userId === ctx.user.id) throw badRequest('INVALID_TARGET', '不能禁言自己');
  if (!db.prepare('SELECT 1 AS x FROM users WHERE id = ?').get(userId)) throw notFound('用户不存在');
  const hours = Math.max(1, Math.min(24 * 30, Number(ctx.body.hours) || 24));
  const reason = plainBody(ctx.body.reason, 200) || '违规发言';
  db.prepare(
    'INSERT INTO user_bans (id, user_id, reason, until_at, created_at, active) VALUES (?, ?, ?, ?, ?, 1)'
  ).run(uid(), userId, reason, now() + hours * 3600 * 1000, now());
  writeAudit(ctx.user.id, 'discussion.user.ban', `${userId} ${hours}h ${reason}`, ctx.ip);
  return { body: { ok: true, userId, hours } };
};

/* ---------------- 管理员处理台（补丁（3）§4.7） ---------------- */

/** 举报目标摘要：只给管理员看必要的判断信息，正文一律纯文本截断。 */
function reportTargetBrief(type, id) {
  const missing = { missing: true, label: '已消失的内容', url: '', summary: '', status: 'missing', userId: null };
  if (type === 'library') {
    const r = db.prepare('SELECT id, title, status, uploader_id FROM public_library_items WHERE id = ?').get(id);
    if (!r) return missing;
    return {
      missing: false,
      label: '公开资料',
      url: `/public-library?item=${encodeURIComponent(r.id)}`,
      summary: plainBody(r.title, 120),
      status: r.status,
      userId: r.uploader_id
    };
  }
  if (type === 'post') {
    const r = db.prepare('SELECT id, title, status, user_id FROM discussion_posts WHERE id = ?').get(id);
    if (!r) return missing;
    return {
      missing: false,
      label: '讨论帖',
      url: `/discussion?post=${encodeURIComponent(r.id)}`,
      summary: plainBody(r.title, 120),
      status: r.status,
      userId: r.user_id
    };
  }
  if (type === 'reply') {
    const r = db.prepare('SELECT id, post_id, body, status, user_id FROM discussion_replies WHERE id = ?').get(id);
    if (!r) return missing;
    return {
      missing: false,
      label: '回复',
      url: `/discussion?post=${encodeURIComponent(r.post_id)}`,
      summary: plainBody(r.body, 160),
      status: r.status,
      userId: r.user_id
    };
  }
  return missing;
}

const listAdminReports = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以查看举报');
  const limit = Math.max(1, Math.min(200, Number(ctx.query.get('limit')) || 100));
  const rows = db
    .prepare(
      `SELECT * FROM reports
       ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT ?`
    )
    .all(limit);
  return {
    body: {
      reports: rows.map((r) => ({
        id: r.id,
        type: r.type || r.target_type,
        targetId: r.target_id,
        reason: plainBody(r.reason, 300),
        status: r.status,
        note: plainBody(r.note, 200),
        createdAt: r.created_at,
        handledAt: r.handled_at,
        reporter: publicUserBrief(r.reporter_id),
        target: reportTargetBrief(r.target_type, r.target_id)
      }))
    }
  };
};

const resolveAdminReport = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以处理举报');
  const row = db.prepare('SELECT * FROM reports WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('举报不存在');
  const action = plainBody(ctx.body.action, 40);
  const note = plainBody(ctx.body.note, 200);
  const allowed = new Set(['dismiss', 'takedown-library', 'remove-post', 'remove-reply']);
  if (!allowed.has(action)) throw badRequest('INVALID_ACTION', '不支持的处理动作');

  db.exec('BEGIN');
  try {
    if (action === 'takedown-library' && row.target_type === 'library') {
      const target = db.prepare('SELECT * FROM public_library_items WHERE id = ?').get(row.target_id);
      if (target) retirePublicLibrary(target, ctx, 'admin.report.takedown', { quarantine: true });
    } else if (action === 'remove-post' && row.target_type === 'post') {
      db.prepare("UPDATE discussion_posts SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.target_id);
    } else if (action === 'remove-reply' && row.target_type === 'reply') {
      db.prepare("UPDATE discussion_replies SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.target_id);
    }
    db.prepare(
      "UPDATE reports SET status = 'resolved', handler_id = ?, handled_at = ?, note = ? WHERE id = ?"
    ).run(ctx.user.id, now(), note || action, row.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  writeAudit(ctx.user.id, 'admin.report.resolve', `${row.id} ${action}`, ctx.ip);
  return { body: { ok: true, action, status: 'resolved' } };
};

const listAdminBans = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以查看禁言列表');
  const rows = db
    .prepare('SELECT * FROM user_bans WHERE active = 1 ORDER BY created_at DESC LIMIT 200')
    .all();
  return {
    body: {
      bans: rows.map((b) => ({
        id: b.id,
        user: publicUserBrief(b.user_id),
        reason: plainBody(b.reason, 200),
        untilAt: b.until_at,
        active: b.until_at === null || b.until_at > now()
      }))
    }
  };
};

const revokeBan = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以撤销禁言');
  const row = db.prepare('SELECT id, user_id FROM user_bans WHERE id = ? AND active = 1').get(ctx.params.id);
  if (!row) throw notFound('禁言记录不存在或已撤销');
  db.prepare('UPDATE user_bans SET active = 0 WHERE id = ?').run(row.id);
  writeAudit(ctx.user.id, 'admin.ban.revoke', row.user_id, ctx.ip);
  return { body: { ok: true, userId: row.user_id } };
};

/* ---------------- 管理员强制治理（改善（1）§3.3） ----------------
 *
 * 三条原则：
 *   1. **不能对自己动手** —— 强制注销自己会让系统失去一个管理入口；
 *      另一位管理员也不能被强制注销，避免管理员之间互相清除。
 *   2. **必须给理由** —— 强制注销、强制删帖都要写 reason，并原样进审计表。
 *   3. **复用同一段销毁逻辑** —— 强制注销直接调 account-purge.purgeAccount，
 *      和用户自己注销走完全相同的清理范围（文件、头像、会话、关联数据）。
 */

/** 用户列表：只给管理判断所需的字段，邮箱/手机号做掩码，避免整份通讯录被复制走。 */
function maskContact(value) {
  const v = String(value || '');
  if (!v) return '';
  const at = v.indexOf('@');
  if (at > 0) {
    const name = v.slice(0, at);
    const domain = v.slice(at + 1);
    const head = name.slice(0, Math.min(2, name.length));
    return `${head}${'*'.repeat(Math.max(1, name.length - head.length))}@${domain}`;
  }
  if (v.length <= 4) return `${v[0] || ''}***`;
  return `${v.slice(0, 3)}${'*'.repeat(Math.max(1, v.length - 5))}${v.slice(-2)}`;
}

function isAdminRecord(user) {
  if (!user) return false;
  if (ADMIN_IDS.has(user.id)) return true;
  return !!(user.email && ADMIN_EMAILS.has(String(user.email).toLowerCase()));
}

const listAdminUsers = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以查看用户列表');
  const q = String(ctx.query.get('q') || '').trim().slice(0, 60);
  const page = Math.max(1, Math.min(10000, Number(ctx.query.get('page')) || 1));
  const size = Math.max(1, Math.min(100, Number(ctx.query.get('size')) || 20));
  const where = [];
  const args = [];
  if (q) {
    where.push("(COALESCE(username, '') LIKE ? ESCAPE '\\' OR COALESCE(email, '') LIKE ? ESCAPE '\\' OR id = ?)");
    const like = `%${escapeLike(q)}%`;
    args.push(like, like, q);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM users ${clause}`).get(...args).c;
  const rows = db
    .prepare(`SELECT * FROM users ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...args, size, (page - 1) * size);

  /* 改善（2）P2-1：原来每个用户 6 条 COUNT，一页 20 人就是 120 条。
     改成对当前页的 id 集合各查一次 GROUP BY —— 固定 6 条，与页大小无关。 */
  const ids = rows.map((u) => u.id);
  const maps = {
    tasks: new Map(),
    words: new Map(),
    mistakes: new Map(),
    files: new Map(),
    bans: new Map(),
    posts: new Map()
  };
  if (ids.length) {
    const holes = ids.map(() => '?').join(', ');
    const pick = (sql) =>
      new Map(db.prepare(sql).all(...ids).map((r) => [r.user_id, r.c]));
    maps.tasks = pick(`SELECT user_id, COUNT(*) AS c FROM tasks WHERE user_id IN (${holes}) GROUP BY user_id`);
    maps.words = pick(`SELECT user_id, COUNT(*) AS c FROM words WHERE user_id IN (${holes}) GROUP BY user_id`);
    maps.mistakes = pick(`SELECT user_id, COUNT(*) AS c FROM mistakes WHERE user_id IN (${holes}) GROUP BY user_id`);
    maps.files = pick(`SELECT user_id, COUNT(*) AS c FROM files WHERE user_id IN (${holes}) GROUP BY user_id`);
    maps.posts = pick(
      `SELECT user_id, COUNT(*) AS c FROM discussion_posts
        WHERE user_id IN (${holes}) AND status = 'active' GROUP BY user_id`
    );
    maps.bans = new Map(
      db
        .prepare(
          `SELECT user_id, COUNT(*) AS c FROM user_bans
            WHERE user_id IN (${holes}) AND active = 1 AND (until_at IS NULL OR until_at > ?)
            GROUP BY user_id`
        )
        .all(...ids, now())
        .map((r) => [r.user_id, r.c])
    );
  }
  const countOf = (map, id) => map.get(id) || 0;

  return {
    body: {
      total,
      page,
      size,
      pages: Math.max(1, Math.ceil(total / size)),
      users: rows.map((u) => ({
        id: u.id,
        name: u.display_name,
        username: u.username || '',
        email: maskContact(u.email),
        phone: maskContact(u.phone),
        createdAt: u.created_at,
        isAdmin: isAdminRecord(u),
        isSelf: u.id === ctx.user.id,
        banned: countOf(maps.bans, u.id) > 0,
        counts: {
          tasks: countOf(maps.tasks, u.id),
          words: countOf(maps.words, u.id),
          mistakes: countOf(maps.mistakes, u.id),
          files: countOf(maps.files, u.id),
          posts: countOf(maps.posts, u.id)
        }
      }))
    }
  };
};

const purgeUserByAdmin = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以强制注销账号');
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.params.id);
  if (!target) throw notFound('用户不存在');
  if (target.id === ctx.user.id) throw badRequest('CANNOT_PURGE_SELF', '不能强制注销自己的账号');
  if (isAdminRecord(target)) throw forbiddenAs('CANNOT_PURGE_ADMIN', '不能强制注销管理员账号');
  if (String(ctx.body.confirm || '') !== 'PURGE') {
    throw badRequest('CONFIRM_REQUIRED', '强制注销需要输入 PURGE 以确认');
  }
  const reason = plainBody(ctx.body.reason, 200);
  if (!reason) throw badRequest('MISSING_REASON', '强制注销必须填写理由');

  const result = purgeAccount({
    userId: target.id,
    contacts: [target.phone, target.email].filter(Boolean),
    avatarFileId: target.avatar_file_id,
    avatarPublicFileId: target.avatar_public_file_id
  });
  /* 审计记在管理员名下：被删账号的审计行已经随账号一起消失了 */
  writeAudit(
    ctx.user.id,
    'admin.user.purge',
    `${target.id} ${result.ok ? 'ok' : 'partial'} reason=${reason}`,
    ctx.ip
  );
  return {
    body: {
      ok: result.ok,
      partial: result.partial,
      removed: result.removed,
      pending: result.pending,
      target: { id: target.id, name: target.display_name },
      message: result.message
    }
  };
};

/**
 * 强制删帖：独立入口，必须带理由，审计与举报处理区分开。
 *
 * **逻辑删除**（改善（2）P1-3）：只把 status 改成 removed + 记 deleted_at，
 * 原行保留用于审计与事后核查，讨论区不再展示。响应里显式回 `softDeleted: true`，
 * 让管理台能把「内容还在、只是不再展示」这件事说清楚，而不是让管理员以为磁盘上也没了。
 */
const adminRemovePost = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以强制删除帖子');
  const row = db.prepare('SELECT * FROM discussion_posts WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('帖子不存在');
  if (row.status !== 'active') {
    return { body: { ok: true, alreadyRemoved: true, id: row.id, softDeleted: true, status: row.status } };
  }
  const reason = plainBody(ctx.body.reason, 200);
  if (!reason) throw badRequest('MISSING_REASON', '强制删除必须填写理由');
  db.prepare("UPDATE discussion_posts SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.id);
  writeAudit(ctx.user.id, 'admin.post.force-remove', `${row.id} reason=${reason}`, ctx.ip);
  return {
    body: {
      ok: true,
      id: row.id,
      softDeleted: true,
      status: 'removed',
      note: '逻辑删除：讨论区不再展示，原内容与审计仍保留在数据库中'
    }
  };
};

const adminRemoveReply = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以强制删除回复');
  const row = db.prepare('SELECT * FROM discussion_replies WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('回复不存在');
  if (row.status !== 'active') {
    return { body: { ok: true, alreadyRemoved: true, id: row.id, softDeleted: true, status: row.status } };
  }
  const reason = plainBody(ctx.body.reason, 200);
  if (!reason) throw badRequest('MISSING_REASON', '强制删除必须填写理由');
  db.prepare("UPDATE discussion_replies SET status = 'removed', deleted_at = ? WHERE id = ?").run(now(), row.id);
  writeAudit(ctx.user.id, 'admin.reply.force-remove', `${row.id} reason=${reason}`, ctx.ip);
  return {
    body: {
      ok: true,
      id: row.id,
      softDeleted: true,
      status: 'removed',
      note: '逻辑删除：讨论区不再展示，原内容与审计仍保留在数据库中'
    }
  };
};

/* ---------------- 下架隔离与恢复（补丁（4）§4.1） ---------------- */

/** 管理员列出处于隔离保留期的资料，展示剩余天数与是否还能恢复。 */
const listAdminLibrary = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以查看隔离资料');
  const rows = db
    .prepare("SELECT * FROM public_library_items WHERE status = 'removed' ORDER BY updated_at DESC LIMIT 200")
    .all();
  const at = now();
  return {
    body: {
      retentionDays: RETENTION_DAYS,
      items: rows.map((r) => {
        const until = r.updated_at + RETENTION_MS;
        return {
          id: r.id,
          title: plainBody(r.title, 120),
          uploader: publicUserBrief(r.uploader_id),
          removedAt: r.updated_at,
          retentionUntil: until,
          daysLeft: Math.max(0, Math.ceil((until - at) / 86400000)),
          restorable: storage.hasQuarantined(r.file_id),
          quarantined: storage.hasQuarantined(r.file_id)
        };
      })
    }
  };
};

/** 恢复上架：文件从隔离区移回原路径，数据库状态回到 active。 */
const restorePublicLibrary = async (ctx) => {
  if (!isAdmin(ctx)) throw forbiddenAs('NOT_ADMIN', '只有管理员可以恢复资料');
  const row = db.prepare('SELECT * FROM public_library_items WHERE id = ?').get(ctx.params.id);
  if (!row) throw notFound('资料不存在');
  if (row.status !== 'removed') throw badRequest('NOT_RESTORABLE', '只有隔离中的资料可以恢复');
  const r = storage.restoreQuarantined(row.file_id);
  if (!r.ok) {
    throw new ApiError(409, 'RESTORE_FAILED', `恢复失败：${r.error || '隔离副本不存在'}`);
  }
  db.prepare("UPDATE public_library_items SET status = 'active', updated_at = ? WHERE id = ?").run(now(), row.id);
  writeAudit(ctx.user.id, 'admin.library.restore', row.id, ctx.ip);
  return { body: { ok: true, status: 'active' } };
};

/**
 * 维护任务：隔离到期清理 + 隔离失败补做。
 *
 * - 未到期但仍在原路径的文件（上次隔离失败）再试一次，避免永久卡在原处；
 * - 到期且隔离副本存在 → 真正删除，数据库转 purged（幂等，重复跑无副作用）；
 * - 到期但副本删不掉 → 保留 removed 状态与审计，下轮再试，绝不静默丢弃。
 *
 * @param {object} opts.at 可注入的当前时间戳（毫秒），供测试模拟保留期到期。
 */
function cleanupQuarantinedLibrary({ at = now() } = {}) {
  const rows = db.prepare("SELECT * FROM public_library_items WHERE status = 'removed'").all();
  let recovered = 0;
  let purged = 0;
  let failed = 0;
  for (const row of rows) {
    if (at < row.updated_at + RETENTION_MS) {
      const src = storage.storagePath(row.file_id);
      if (src && fs.existsSync(src)) {
        const q = storage.quarantineStored(row.file_id);
        if (q.ok) {
          recovered += 1;
          writeAudit(null, 'public-library.quarantine.retried', row.id, null);
        }
      }
      continue;
    }
    const r = storage.removeQuarantined(row.file_id);
    if (!r.ok) {
      failed += 1;
      writeAudit(null, 'public-library.purge.failed', `${row.id} ${r.error || ''}`, null);
      continue;
    }
    db.prepare("UPDATE public_library_items SET status = 'purged', updated_at = ? WHERE id = ?").run(at, row.id);
    purged += 1;
    writeAudit(null, 'public-library.purged', `${row.id} retained=${RETENTION_DAYS}d`, null);
  }
  return { retentionDays: RETENTION_DAYS, recovered, purged, failed };
}

/* ---------------- 每周学习周报 ---------------- */

function weekStartOf(day = dayKey()) {
  const dow = new Date(dayStart(day)).getUTCDay(); // 0=周日
  const back = dow === 0 ? 6 : dow - 1;
  return addDays(day, -back);
}

function lastWeekStart() {
  return addDays(weekStartOf(), -7);
}

function countBetween(table, userId, from, to, { activeOnly = false } = {}) {
  const extra = activeOnly ? " AND status = 'active'" : '';
  return db
    .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id = ? AND created_at >= ? AND created_at < ?${extra}`)
    .get(userId, from, to).c;
}

/** 生成指定自然周（周一起）的周报；已存在则覆盖，保证数据总是与原始记录一致 */
function buildWeeklyReport(userId, weekStart) {
  const days = [];
  for (let i = 0; i < 7; i += 1) days.push(addDays(weekStart, i));
  const detail = days.map((day) => {
    const from = dayStart(day);
    const to = dayStart(addDays(day, 1));
    const task = db
      .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM tasks WHERE user_id = ? AND day = ?')
      .get(userId, day);
    const focus = db
      .prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM study_sessions WHERE user_id = ? AND day = ?')
      .get(userId, day).s;
    return {
      day,
      focusSeconds: focus,
      taskTotal: task.total,
      taskDone: task.done,
      newWords: countBetween('words', userId, from, to),
      mistakes: countBetween('mistakes', userId, from, to),
      /* 讨论统计只看当前仍可见的内容；被删除/下架的不算。词汇、错题是个人历史记录，不过滤。 */
      posts: countBetween('discussion_posts', userId, from, to, { activeOnly: true }),
      replies: countBetween('discussion_replies', userId, from, to, { activeOnly: true }),
      completionRate: task.total ? Math.round((task.done / task.total) * 100) : 0
    };
  });
  const totals = detail.reduce(
    (acc, d) => {
      acc.focusSeconds += d.focusSeconds;
      acc.taskTotal += d.taskTotal;
      acc.taskDone += d.taskDone;
      acc.newWords += d.newWords;
      acc.mistakes += d.mistakes;
      acc.posts += d.posts;
      acc.replies += d.replies;
      return acc;
    },
    { focusSeconds: 0, taskTotal: 0, taskDone: 0, newWords: 0, mistakes: 0, posts: 0, replies: 0 }
  );
  const payload = {
    weekStart,
    generatedAt: now(),
    timezone: 'UTC+8',
    days: detail,
    totals,
    completionRate: totals.taskTotal ? Math.round((totals.taskDone / totals.taskTotal) * 100) : 0
  };
  db.prepare(
    `INSERT OR REPLACE INTO weekly_reports (id, user_id, week_start, payload, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(uid(), userId, weekStart, JSON.stringify(payload), now());
  return payload;
}

/** 启动/定时任务：为所有用户补齐"上一整周"的周报（每周一凌晨自动生成） */
function ensureWeeklyReports() {
  const week = lastWeekStart();
  const users = db.prepare('SELECT id FROM users').all();
  let generated = 0;
  for (const user of users) {
    const exists = db
      .prepare('SELECT 1 AS x FROM weekly_reports WHERE user_id = ? AND week_start = ?')
      .get(user.id, week);
    if (!exists) {
      buildWeeklyReport(user.id, week);
      generated += 1;
    }
  }
  return { weekStart: week, generated };
}

const listWeeklyReports = async (ctx) => {
  const week = String(ctx.query.get('week') || lastWeekStart()).slice(0, 10);
  let row = db.prepare('SELECT payload FROM weekly_reports WHERE user_id = ? AND week_start = ?').get(ctx.user.id, week);
  if (!row && week === lastWeekStart()) {
    buildWeeklyReport(ctx.user.id, week);
    row = db.prepare('SELECT payload FROM weekly_reports WHERE user_id = ? AND week_start = ?').get(ctx.user.id, week);
  }
  return { body: { weekStart: week, report: row ? JSON.parse(row.payload) : null } };
};

const generateWeeklyReport = async (ctx) => {
  const week = String(ctx.body.week || lastWeekStart()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) throw badRequest('INVALID_WEEK', '周起始日期格式应为 YYYY-MM-DD');
  const report = buildWeeklyReport(ctx.user.id, week);
  writeAudit(ctx.user.id, 'weekly-report.generate', week, ctx.ip);
  return { body: { weekStart: week, report } };
};

const exportWeeklyReport = async (ctx) => {
  const week = String(ctx.params.week || '').slice(0, 10);
  const row = db.prepare('SELECT payload FROM weekly_reports WHERE user_id = ? AND week_start = ?').get(ctx.user.id, week);
  if (!row) throw notFound('该周周报不存在');
  return {
    raw: true,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="j-magic-weekly-${week}.json"`
    },
    body: JSON.parse(row.payload)
  };
};

/* ---------------- 顶部今日提示条 / 任务完成率 ---------------- */

const todayBanner = async (ctx) => {
  const day = dayKey();
  const row = db
    .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM tasks WHERE user_id = ? AND day = ?')
    .get(ctx.user.id, day);
  const focus = db
    .prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM study_sessions WHERE user_id = ? AND day = ?')
    .get(ctx.user.id, day).s;
  return {
    body: {
      day,
      focusSeconds: focus,
      done: row.done,
      total: row.total,
      remaining: Math.max(0, row.total - row.done)
    }
  };
};

function rateForRange(userId, days) {
  const list = rangeDays(days);
  const row = db
    .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM tasks WHERE user_id = ? AND day >= ? AND day <= ?')
    .get(userId, list[0], list[list.length - 1]);
  return {
    days,
    total: row.total,
    done: row.done,
    rate: row.total ? Math.round((row.done / row.total) * 100) : 0,
    empty: row.total === 0
  };
}

const taskRates = async (ctx) => {
  const day = dayKey();
  const one = db
    .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM tasks WHERE user_id = ? AND day = ?')
    .get(ctx.user.id, day);
  return {
    body: {
      definitions: {
        today: '当日任务中已完成的数量占比',
        week: '最近 7 个自然日（含今天）的任务完成占比',
        month: '最近 30 个自然日（含今天）的任务完成占比',
        empty: '分母为 0 时显示 0%，不等于"没完成"'
      },
      today: {
        days: 1,
        total: one.total,
        done: one.done,
        rate: one.total ? Math.round((one.done / one.total) * 100) : 0,
        empty: one.total === 0
      },
      week: rateForRange(ctx.user.id, 7),
      month: rateForRange(ctx.user.id, 30)
    }
  };
};

/* ---------------- 路由 ---------------- */

const routes = [
  ['POST', '/me/avatar/public', uploadPublicAvatar, true],
  ['DELETE', '/me/avatar/public', removePublicAvatar, true],
  ['GET', '/users/:id/avatar/public', getPublicAvatar, true],

  ['GET', '/public-library', listPublicLibrary, true],
  ['POST', '/public-library', uploadPublicLibrary, true],
  ['DELETE', '/public-library/:id', deletePublicLibrary, true],
  ['GET', '/public-library/:id', getPublicLibraryItem, true],
  ['GET', '/public-library/:id/download', downloadPublicLibrary, true],
  ['POST', '/public-library/:id/report', reportLibrary, true],
  ['POST', '/public-library/:id/takedown', takedownLibrary, true],

  ['GET', '/discussion', listDiscussion, true],
  ['GET', '/discussion/posts/:id', getDiscussionPost, true],
  ['POST', '/discussion/posts', createDiscussionPost, true],
  ['PATCH', '/discussion/posts/:id', patchDiscussionPost, true],
  ['DELETE', '/discussion/posts/:id', deleteDiscussionPost, true],
  ['POST', '/discussion/posts/:id/replies', createDiscussionReply, true],
  ['DELETE', '/discussion/replies/:id', deleteDiscussionReply, true],
  ['POST', '/discussion/posts/:id/report', reportPost, true],
  ['POST', '/discussion/replies/:id/report', reportReply, true],
  ['POST', '/discussion/bans', banUser, true],

  ['GET', '/admin/reports', listAdminReports, true],
  ['POST', '/admin/reports/:id/resolve', resolveAdminReport, true],
  ['GET', '/admin/library', listAdminLibrary, true],
  ['POST', '/admin/library/:id/restore', restorePublicLibrary, true],
  ['GET', '/admin/bans', listAdminBans, true],
  ['POST', '/admin/bans/:id/revoke', revokeBan, true],

  ['GET', '/admin/users', listAdminUsers, true],
  ['POST', '/admin/users/:id/purge', purgeUserByAdmin, true],
  ['POST', '/admin/discussion/posts/:id/remove', adminRemovePost, true],
  ['POST', '/admin/discussion/replies/:id/remove', adminRemoveReply, true],

  ['GET', '/weekly-reports', listWeeklyReports, true],
  ['POST', '/weekly-reports/generate', generateWeeklyReport, true],
  ['GET', '/weekly-reports/:week/export', exportWeeklyReport, true],

  ['GET', '/today/banner', todayBanner, true],
  ['GET', '/stats/rates', taskRates, true]
];

module.exports = {
  routes,
  ensureWeeklyReports,
  cleanupQuarantinedLibrary,
  RETENTION_DAYS,
  buildWeeklyReport,
  weekStartOf,
  lastWeekStart,
  isAdmin,
  isBanned,
  plainBody,
  hitBucket
};
