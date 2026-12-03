'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.SHOUSHI_DATA_DIR || path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

/**
 * 数据库结构代数。**唯一来源**。
 *
 * v0.4 的教训：导出接口写死 `schemaVersion: 3`，README 与 docs/02 写 4，
 * 三处各写一份，于是谁都不知道真正该信哪个。
 * v0.5 起只有这一个数字，`server/api.js` 的导出、`docs/02` 的小节标题、
 * 测试断言全部指向它；`scripts/docs-check.mjs` 会核对文档里写的数字。
 *
 * 每次改动表结构（加表 / 加列 / 重建表）都要 +1：
 *   1 → 2  计时片段表 timer_segments
 *   2 → 3  注册闸门 invites / invite_uses
 *   3 → 4  待清理队列 pending_deletes、auth_codes.purpose
 *   4 → 5  throttle 加 id（发送窗口占位可精确释放）、auth_codes.status（先占位后投递）
 *   5 → 6  users 加 username / password_hash / avatar_file_id、password_resets 表
 *   6 → 7  pending_deletes 加 kind（区分上传文件与头像，补丁（1）§4.3）
 *   7 → 8  第二批：users.avatar_public_file_id、公开资料库/讨论区/举报/周报/封禁表
 *   8 → 9  词库导入：words 加 source/level/marked + (user_id, term) 唯一索引
 *   9 → 10 连续学习：word_goals / word_reviews / word_checkins
 *  10 → 11 改善（1）：words 加 phonetic、mistake_files（错题附件）、
 *          task_series 与 tasks.series_id（重复任务）
 */
const SCHEMA_VERSION = 11;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 4000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  phone         TEXT UNIQUE,
  email         TEXT UNIQUE,
  username      TEXT UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT,
  avatar_file_id TEXT,
  password_changed_at INTEGER,
  consent_version TEXT NOT NULL,
  consent_at    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resets_user ON password_resets(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT,
  user_agent  TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS auth_codes (
  id          TEXT PRIMARY KEY,
  contact     TEXT NOT NULL,
  channel     TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  salt        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  ip          TEXT,
  invite      TEXT,
  purpose     TEXT NOT NULL DEFAULT 'login',
  status      TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_codes_contact ON auth_codes(contact, consumed_at);

-- 每个限流/预算占位是**独立一行**（v0.5）。
-- v0.4 没有 id，「退款」只能按 (bucket, at) 删：共享桶（send-ip / day-total）里
-- 两个不同联系方式在同一毫秒占位时，一方失败会把另一方的行一起删掉，预算被少计。
CREATE TABLE IF NOT EXISTS throttle (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_throttle ON throttle(bucket, at);

CREATE TABLE IF NOT EXISTS tasks (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  note         TEXT,
  priority     TEXT NOT NULL DEFAULT 'q2',
  day          TEXT NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0,
  done_at      INTEGER,
  position     INTEGER NOT NULL DEFAULT 0,
  carried_from TEXT,
  series_id    TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_user_day ON tasks(user_id, day);

/* 重复任务系列（改善（1）§3.4）。
   一次设置「内容 + 开始日期 + 持续天数」，创建时就把每一天的任务实例写进 tasks，
   实例之间彼此独立：改一天、删一天都不影响别的日期。
   之所以一次性物化而不是每天现生成：当天删掉的实例不应该第二天又被补回来。 */
CREATE TABLE IF NOT EXISTS task_series (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  note         TEXT,
  priority     TEXT NOT NULL DEFAULT 'q2',
  start_day    TEXT NOT NULL,
  days         INTEGER NOT NULL,
  cancelled_at INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_series_user ON task_series(user_id);

CREATE TABLE IF NOT EXISTS study_sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode       TEXT NOT NULL,
  day        TEXT NOT NULL,
  seconds    INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER NOT NULL,
  auto       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_log ON study_sessions(user_id, day);

CREATE TABLE IF NOT EXISTS checkins (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS timer_states (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mode        TEXT NOT NULL,
  phase       TEXT NOT NULL DEFAULT 'focus',
  started_at  INTEGER,
  accumulated INTEGER NOT NULL DEFAULT 0,
  target      INTEGER,
  run_id      TEXT,
  updated_at  INTEGER NOT NULL
);

-- 每段开始/暂停各落一条，结束时按片段精确拆天（替代旧的「反推起点」近似）
CREATE TABLE IF NOT EXISTS timer_segments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id     TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_segments_run ON timer_segments(user_id, run_id, started_at);

CREATE TABLE IF NOT EXISTS files (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT,
  storage_key TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id);

CREATE TABLE IF NOT EXISTS words (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  term       TEXT NOT NULL,
  meaning    TEXT,
  phonetic   TEXT,
  status     TEXT NOT NULL DEFAULT 'new',
  source     TEXT,
  level      TEXT,
  marked     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_words_user ON words(user_id);

/* 连续学习制度（v1.3）：目标设置 / 每日背词明细 / 每日打卡。
   - word_reviews 每「人 + 词 + 天」只留一条：同一天反复点同一个词只算 1 个词，
     并且**不随词条删除而消失**——删词是整理词表，不该抹掉那天已经背过的事实。
   - word_checkins 只有用户本人点「打卡」才会写入，且写入时快照 reviewed / target，
     便于日后解释「那天到底背了多少、当时的目标是多少」。 */
CREATE TABLE IF NOT EXISTS word_goals (
  user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  daily_target  INTEGER NOT NULL,
  streak_target INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS word_reviews (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (user_id, word_id, day)
);
CREATE INDEX IF NOT EXISTS idx_word_reviews_day ON word_reviews(user_id, day);

CREATE TABLE IF NOT EXISTS word_checkins (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day        TEXT NOT NULL,
  reviewed   INTEGER NOT NULL,
  target     INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS mistakes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category   TEXT NOT NULL,
  question   TEXT NOT NULL,
  cause      TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mistakes_user ON mistakes(user_id);

/* 错题附件（改善（1）§3.1）：只存「错题 ↔ 已上传文件」的关联。
   上传本身复用 POST /api/files，这里不重复实现一套存储。
   两张表都 ON DELETE CASCADE：删错题时关联行自动消失（磁盘文件在接口里显式清理），
   删文件时也不会留下指向空文件的关联行。 */
CREATE TABLE IF NOT EXISTS mistake_files (
  mistake_id TEXT NOT NULL REFERENCES mistakes(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (mistake_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_mistake_files_user ON mistake_files(user_id);

CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS favorites (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, quote_id)
);

CREATE TABLE IF NOT EXISTS audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  action  TEXT NOT NULL,
  detail  TEXT,
  ip      TEXT,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);

-- 注册闸门：邀请码（第三阶段）+ 使用记录，便于审计「谁用了哪个码」
CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  note       TEXT,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS invite_uses (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  code    TEXT NOT NULL,
  user_id TEXT NOT NULL,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invite_uses_code ON invite_uses(code);

-- 文件删除失败时的待清理队列（v0.4）：注销不能因为「删不掉」就假装删干净
-- kind 区分待删对象的类型（补丁（1）§4.3）：'upload' 是用户上传文件，
-- 'avatar' 是头像。两者路径规则不同（上传在 UPLOAD_DIR，头像在 AVATAR_DIR），
-- 混在一个字段里重试时会算错路径。
CREATE TABLE IF NOT EXISTS pending_deletes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT,
  storage_key TEXT,
  dir        TEXT,
  kind       TEXT NOT NULL DEFAULT 'upload',
  reason     TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_try   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_at ON pending_deletes(created_at);

/* ── 第二批：公开资料库 ──────────────────────────────────────────────
 * 文件本体仍存在私有存储目录；这里只存"公开"这个维度：谁能看、状态、统计。
 * 私有文件不会因为没有这张表里的行而被搜到——搜索只查这张表。 */
CREATE TABLE IF NOT EXISTS public_library_items (
  id          TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_id     TEXT NOT NULL,
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT 'other',
  tags        TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active',
  downloads   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_public_library_status ON public_library_items(status, created_at);
CREATE INDEX IF NOT EXISTS idx_public_library_uploader ON public_library_items(uploader_id);

/* 通用举报：资料、帖子、回复共用一张表，target_type 区分 */
CREATE TABLE IF NOT EXISTS reports (
  id          TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open',
  handler_id  TEXT,
  handled_at  INTEGER,
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

/* ── 第二批：讨论区 ───────────────────────────────────────────────── */
CREATE TABLE IF NOT EXISTS discussion_categories (
  id     TEXT PRIMARY KEY,
  name   TEXT NOT NULL,
  slug   TEXT NOT NULL UNIQUE,
  sort   INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS discussion_posts (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES discussion_categories(id),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_posts_category ON discussion_posts(category_id, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_user ON discussion_posts(user_id);
CREATE TABLE IF NOT EXISTS discussion_replies (
  id         TEXT PRIMARY KEY,
  post_id    TEXT NOT NULL REFERENCES discussion_posts(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_replies_post ON discussion_replies(post_id, created_at);
CREATE TABLE IF NOT EXISTS user_bans (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  until_at   INTEGER,
  created_at INTEGER NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_user_bans_active ON user_bans(user_id, active);

/* ── 第二批：每周学习周报 ─────────────────────────────────────────── */
CREATE TABLE IF NOT EXISTS weekly_reports (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, week_start)
);
CREATE INDEX IF NOT EXISTS idx_weekly_reports_user ON weekly_reports(user_id, week_start);
`);

/* 讨论区默认分类：固定 ID，重复启动不会插入第二份 */
for (const [id, name, slug, sort] of [
  ['cat-general', '综合讨论', 'general', 1],
  ['cat-method', '学习方法', 'method', 2],
  ['cat-resource', '资料分享', 'resource', 3],
  ['cat-question', '问题求助', 'question', 4]
]) {
  db.prepare(
    'INSERT OR IGNORE INTO discussion_categories (id, name, slug, sort, status) VALUES (?, ?, ?, ?, ?)'
  ).run(id, name, slug, sort, 'active');
}

/* 旧库补列：v0.2 的 auth_codes 没有 invite 字段 */
function hasColumn(table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

if (!hasColumn('auth_codes', 'invite')) {
  db.exec('ALTER TABLE auth_codes ADD COLUMN invite TEXT');
}
if (!hasColumn('auth_codes', 'purpose')) {
  db.exec("ALTER TABLE auth_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'login'");
}
if (!hasColumn('auth_codes', 'status')) {
  /* 旧验证码一律视为已生效：它们当初确实是「投递成功后才落库」的 */
  db.exec("ALTER TABLE auth_codes ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
}
if (!hasColumn('timer_states', 'run_id')) {
  db.exec('ALTER TABLE timer_states ADD COLUMN run_id TEXT');
}

/* v0.7（补丁第一批）：账号体系。给 users 补列，password_resets 由上方 CREATE TABLE IF NOT EXISTS 建好。
   注意 username 需要 UNIQUE 索引，而 SQLite 的 ALTER TABLE ADD COLUMN 不支持直接加 UNIQUE 约束，
   所以唯一性用单独的 CREATE UNIQUE INDEX 保证——约束和索引在 SQLite 里等价。 */
if (!hasColumn('users', 'username')) {
  db.exec('ALTER TABLE users ADD COLUMN username TEXT');
}
if (!hasColumn('users', 'password_hash')) {
  db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
}
if (!hasColumn('users', 'avatar_file_id')) {
  db.exec('ALTER TABLE users ADD COLUMN avatar_file_id TEXT');
}
/* 第二批 §4.4：公开头像与私有头像分开存。
 * 不复用 avatar_file_id：私有头像接口保持"仅本人可读"，公开资料库/讨论区只读这一列。 */
if (!hasColumn('users', 'avatar_public_file_id')) {
  db.exec('ALTER TABLE users ADD COLUMN avatar_public_file_id TEXT');
}
if (!hasColumn('users', 'password_changed_at')) {
  db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER');
}
/* pending_deletes 加 kind（补丁（1）§4.3）：旧库里没有这列，默认按上传文件处理 */
if (!hasColumn('pending_deletes', 'kind')) {
  db.exec("ALTER TABLE pending_deletes ADD COLUMN kind TEXT NOT NULL DEFAULT 'upload'");
}
/* 大小写不敏感的 username 唯一性（补丁（1）§4.4）。
 *
 * v0.7 只在业务层用 `WHERE lower(username) = lower(?)` 判重，
 * 唯一的数据库约束是 `users.username` 上的普通 UNIQUE 索引——**它区分大小写**，
 * 所以拦不住 `Alice` 与 `alice` 并发写入时两个都通过判重的情况。
 *
 * SQLite 支持表达式索引（3.9+），`lower(username)` 上的唯一索引才是真正的兜底：
 * 谁先提交谁成功，后一个必然撞约束。
 *
 * 迁移注意：这个索引建在**已有数据**上。如果旧库里已经存在
 * 「Alice 与 alice」这样的历史脏数据，建索引会失败。
 * 这时不能启动失败（那等于整站打不开），所以：先把冲突的账号重命名成
 * 唯一的变体，再建索引，并把这件事写进 stderr 提醒运维去核对。
 */
function dedupeCaseInsensitiveUsernames() {
  const rows = db
    .prepare('SELECT id, username FROM users WHERE username IS NOT NULL')
    .all();
  const seen = new Map(); // lower(username) → 原始 username
  const conflicts = [];
  for (const r of rows) {
    const key = String(r.username).toLowerCase();
    if (seen.has(key)) {
      conflicts.push({ id: r.id, username: r.username });
    } else {
      seen.set(key, r.username);
    }
  }
  if (!conflicts.length) return 0;

  /* 冲突的账号改名：加数字后缀直到不撞，并保证长度不超 20 */
  for (const c of conflicts) {
    const base = String(c.username).slice(0, 20);
    let candidate = base;
    let n = 2;
    while (seen.has(candidate.toLowerCase())) {
      const suffix = String(n);
      candidate = base.slice(0, 20 - suffix.length) + suffix;
      n += 1;
    }
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(candidate, c.id);
    seen.set(candidate.toLowerCase(), candidate);
    console.error(
      `[db] 用户名大小写冲突：${c.username}（${c.id}）已改名为 ${candidate}，请人工核对`
    );
  }
  return conflicts.length;
}

const usernameConflicts = dedupeCaseInsensitiveUsernames();
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username)');
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(lower(username))');
} catch (err) {
  /* 理论上上面已经去重过，走到这里说明还有别的约束冲突（如 NULL 与空串混排）。
     不让整站起不来：降级为「只有精确唯一索引 + 业务层判重」，并大声报错。 */
  console.error(`[db] 大小写不敏感的用户名唯一索引创建失败：${err.message}`);
  console.error('[db] 已降级：并发写入极小概率产生大小写重复的用户名，请尽快人工核对');
}
if (usernameConflicts) {
  console.warn(`[db] 已自动重命名 ${usernameConflicts} 个大小写冲突的用户名`);
}

/**
 * throttle 从「(bucket, at) 两列」升到「自增 id + bucket + at」。
 *
 * SQLite 的 ALTER TABLE 加不了带 AUTOINCREMENT 的主键，只能重建表。
 * 这里**故意不迁移旧数据**：限流桶是瞬态状态，丢掉最多让某个号码多一次重发机会；
 * 而保留旧行的代价是这些行永远没有 id，也就永远无法精确释放——
 * 那就等于把 v0.4 的缺陷永久留在库里。
 * 重建只在首次升级时发生一次（由「有没有 id 列」判断）。
 */
if (!hasColumn('throttle', 'id')) {
  db.exec('DROP TABLE IF EXISTS throttle');
  db.exec(`
    CREATE TABLE throttle (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      bucket TEXT NOT NULL,
      at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_throttle ON throttle(bucket, at);
  `);
}

/* 词库导入（v1.1）：words 加 source / level / marked 三列。
 * 旧库已有词条一律 source/level 为 NULL（表示手记）、marked 默认 0。 */
if (!hasColumn('words', 'source')) {
  db.exec('ALTER TABLE words ADD COLUMN source TEXT');
}
if (!hasColumn('words', 'level')) {
  db.exec('ALTER TABLE words ADD COLUMN level TEXT');
}
if (!hasColumn('words', 'marked')) {
  db.exec('ALTER TABLE words ADD COLUMN marked INTEGER NOT NULL DEFAULT 0');
}
/* 音标（改善（1）§3.2）：旧词条先留空，启动后由 backfillPhonetics() 按词库补；
   补不上的就是真的没有（见 server/phonetic.js 的覆盖率说明），前端不显示空括号。 */
if (!hasColumn('words', 'phonetic')) {
  db.exec('ALTER TABLE words ADD COLUMN phonetic TEXT');
}
/* 重复任务（改善（1）§3.4）：实例指回系列。旧任务没有系列，保持 NULL。 */
if (!hasColumn('tasks', 'series_id')) {
  db.exec('ALTER TABLE tasks ADD COLUMN series_id TEXT');
}
/* 索引必须在列确定存在之后再建：旧库升级时上面这段 ALTER 才刚把列加上 */
db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_series ON tasks(series_id, day)');

/* (user_id, term) 唯一索引：同一用户不会重复导入同一个单词（规划 §3.1）。
 * SQLite 的 ALTER TABLE 加不了唯一约束，与 username 一样用单独索引兜底。
 * 旧库里用户手填的词条可能已有重复（同一个词记了两次），直接建索引会失败——
 * 先按精确 term 去重（每组保留最早一条），再建索引。 */
function dedupeWordsBeforeUniqueIndex() {
  const dupes = db
    .prepare(
      'SELECT COUNT(*) AS c FROM (SELECT user_id, term FROM words GROUP BY user_id, term HAVING COUNT(*) > 1)'
    )
    .get().c;
  if (!dupes) return;
  const removed = db
    .prepare(
      `DELETE FROM words WHERE id IN (
         SELECT w.id FROM words AS w
           JOIN (SELECT user_id, term FROM words GROUP BY user_id, term HAVING COUNT(*) > 1) AS d
             ON w.user_id = d.user_id AND w.term = d.term
          WHERE w.id <> (
            SELECT w2.id FROM words AS w2
             WHERE w2.user_id = w.user_id AND w2.term = w.term
             ORDER BY w2.created_at ASC, w2.id ASC LIMIT 1
          )
       )`
    )
    .run().changes;
  console.warn(`[db] words 表存在重复词条（同用户同词），已每组保留最早一条，删除 ${removed} 条`);
}

dedupeWordsBeforeUniqueIndex();
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_words_user_term ON words(user_id, term)');

module.exports = { db, DATA_DIR, UPLOAD_DIR, ROOT, SCHEMA_VERSION, hasColumn };
