'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'vocab-library', 'phonetics.txt');

/**
 * 音标数据（改善（1）§3.2，改善（2）P1-1 / P2-3 修订）。
 *
 * 词库文件本身只有「词条 + 中文释义」，**不含音标**，所以另配一份
 * `vocab-library/phonetics.txt`（`词条<TAB>/IPA/`，一行一个，只取第一读音）。
 *
 * 来源：open-dict-data/ipa-dict 的 en_US 数据集，MIT 许可，
 * 许可证原文见 `vocab-library/LICENSE.ipa-dict`，素材台账登记在 docs/07。
 * 处理：去掉所有格与专有名词（`'` 与大写开头的条目），同一个词只留第一条读音，
 * 并把美式的 ɹ 统一写成 r —— 学习者更熟悉 r 的写法，含义不变。
 *
 * 覆盖率是**有意不追求 100%** 的：对 14,315 个词库词条实测 13,199 个有音标（92.20%），
 * 缺口集中在派生词（groundlessly）和英式拼写（dishonour / aeroplane）。
 * 宁可空着，也不要拿一个猜出来的音标骗人——前端对空值不渲染任何括号。
 *
 * 注意：这里的 92.20% 是**对随包词库的实测值**，写死在文档里，不在运行时计算。
 * 用户导入哪些词条只有他自己知道，拿它当"当前账号覆盖率"会误导人（改善（2）P2-3）。
 */

let map = null;
let meta = { entries: 0, missing: false, fingerprint: '' };

function load() {
  if (map) return map;
  map = new Map();
  try {
    const text = fs.readFileSync(FILE, 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      if (!raw) continue;
      const tab = raw.indexOf('\t');
      if (tab <= 0) continue;
      const word = raw.slice(0, tab).trim().toLowerCase();
      const ipa = raw.slice(tab + 1).trim();
      if (!word || !ipa) continue;
      if (!map.has(word)) map.set(word, tidy(ipa));
    }
    meta = {
      entries: map.size,
      missing: false,
      /* 词典指纹：只取前 16 位，够区分版本，也不至于把 app_meta 的键撑得很长 */
      fingerprint: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
    };
  } catch (err) {
    meta = { entries: 0, missing: true, fingerprint: '' };
    console.warn(`[phonetic] 音标文件不可用（${err.code || err.message}），词条将不显示音标`);
  }
  return map;
}

/** 只做一处归一：美式 ɹ → r。其余符号原样保留，避免"美化"出一个没人认得的音标。 */
function tidy(ipa) {
  return ipa.replace(/\u0279/g, 'r');
}

/** 查一个词条的音标；查不到返回空字符串（调用方据此决定不渲染）。 */
function lookup(term) {
  const t = String(term || '').trim().toLowerCase();
  if (!t) return '';
  return load().get(t) || '';
}

/**
 * 词典自身的信息。`fingerprint` 供补全逻辑判断"词典换过没有"，
 * 也是排查"为什么这次启动没补音标"时最直接的证据。
 */
function info() {
  const m = load();
  return {
    entries: m.size,
    missing: meta.missing,
    fingerprint: meta.fingerprint,
    file: path.relative(ROOT, FILE)
  };
}

const BACKFILL_PREFIX = 'phonetic_backfill:';
/* v1.4.0 用的无指纹旧键：升级后第一次启动要重扫一遍才能确认它是按当前词典补的 */
const LEGACY_KEY = 'phonetic_backfill';

/** 记下「这份词典补过了」，顺手把别的指纹键清掉——旧指纹没有用处，留着只会越积越多。 */
function markDone(db, key) {
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(key, String(Date.now()));
  db.prepare("DELETE FROM app_meta WHERE key LIKE 'phonetic_backfill:%' AND key <> ?").run(key);
  db.prepare('DELETE FROM app_meta WHERE key = ?').run(LEGACY_KEY);
}

/**
 * 给旧词条补音标（改善（2）P1-1：键带词典指纹）。
 *
 * 只在「当前词典的指纹没有补过」时跑：
 *   - 换了或扩充了 phonetics.txt → 指纹变 → 下次启动自动重扫缺失音标的词条；
 *   - 词典没变 → 键已存在 → 直接跳过，不做全表扫描。
 *
 * 旧版本留下的 `phonetic_backfill` 键没有指纹，无法证明它用的是当前词典，
 * 所以升级后允许重扫一次（只填空值，幂等），随后清掉旧键避免混淆。
 */
function backfillWords() {
  const { db } = require('./db');
  load();
  if (meta.missing || !meta.fingerprint) {
    return { skipped: true, filled: 0, reason: 'dictionary-unavailable' };
  }
  const key = BACKFILL_PREFIX + meta.fingerprint;
  const done = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key);
  if (done) return { skipped: true, filled: 0, fingerprint: meta.fingerprint };

  /* 注意引号：SQLite 把双引号当标识符，空串必须用单引号，否则启动即报
     `no such column: ""` 并被 catch 掉，看起来像"补音标没生效" */
  const rows = db.prepare("SELECT id, term FROM words WHERE phonetic IS NULL OR phonetic = ''").all();
  let filled = 0;
  if (rows.length) {
    const upd = db.prepare('UPDATE words SET phonetic = ? WHERE id = ?');
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const ipa = lookup(r.term);
        if (!ipa) continue;
        upd.run(ipa, r.id);
        filled += 1;
      }
      markDone(db, key);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 已自动回滚 */
      }
      console.error(`[phonetic] 补音标失败：${err.message}`);
      return { skipped: false, filled: 0, error: err.message };
    }
  } else {
    markDone(db, key);
  }
  if (filled) console.log(`[phonetic] 已为 ${filled} 条旧词条补上音标（词典 ${meta.fingerprint}）`);
  return { skipped: false, filled, fingerprint: meta.fingerprint };
}

module.exports = { lookup, info, backfillWords, FILE };
