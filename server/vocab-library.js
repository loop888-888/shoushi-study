/**
 * 词库加载：读取随项目打包的 `vocab-library/` 目录下的 5 个词表文件。
 *
 * 来源：https://github.com/KyleBing/english-vocabulary（master，BSD 3-Clause）
 * 许可与哈希记录在 docs/07-素材台账.md；LICENSE 原文随目录保存。
 * 格式：UTF-8，Tab 分隔，每行 `单词\t中文释义`。
 *
 * 设计要点：
 *  - 不建全局词库表：文件就是词库，导入时按级别写入用户自己的 words 表（规划 §3.2）；
 *  - 进程内缓存解析结果（约 4.5 万条，内存几 MB，一次性成本），
 *    避免每次导入都重复读盘拆字符串；
 *  - 行格式不合法的行跳过并计数，不让一个坏行中断整个级别；
 *  - 只暴露五个白名单级别，初中、高中文件即使被人放进目录也不会被导入。
 */
const fs = require('node:fs');
const path = require('node:path');
const phonetic = require('./phonetic');

const LIB_DIR = path.join(__dirname, '..', 'vocab-library');

/* 白名单级别：id 是 API 与 level 列的取值，name 是界面文案，file 是随包文件名 */
const LEVELS = [
  { id: 'cet4', name: '四级', file: 'cet4.txt' },
  { id: 'cet6', name: '六级', file: 'cet6.txt' },
  { id: 'kaoyan', name: '考研', file: 'kaoyan.txt' },
  { id: 'toefl', name: '托福', file: 'toefl.txt' },
  { id: 'sat', name: 'SAT', file: 'sat.txt' }
];

const SOURCE = 'english-vocabulary';
const cache = new Map(); // levelId → { entries, badLines }

function parseFile(levelId) {
  const meta = LEVELS.find((l) => l.id === levelId);
  if (!meta) return null;
  if (cache.has(levelId)) return cache.get(levelId);

  const file = path.join(LIB_DIR, meta.file);
  if (!fs.existsSync(file)) {
    cache.set(levelId, { entries: [], validLines: 0, badLines: 0, missing: true });
    return cache.get(levelId);
  }
  const text = fs.readFileSync(file, 'utf8');
  const entries = [];
  const seen = new Set(); // 词库文件含重复词条（如 cet4 有 2355 个重复词），首个出现的释义为准
  let validLines = 0;
  let badLines = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) {
      badLines += 1;
      continue;
    }
    const term = line.slice(0, tab).trim();
    const meaning = line.slice(tab + 1).trim();
    /* 词条必须非空且不超过 words.term 的 40 字符约束；释义可空但保留到 160 内 */
    if (!term || term.length > 40) {
      badLines += 1;
      continue;
    }
    validLines += 1;
    if (seen.has(term)) continue;
    seen.add(term);
    /* 音标来自另一份数据（vocab-library/phonetics.txt），查不到就是空串，前端不渲染括号 */
    entries.push({ term, meaning: meaning.slice(0, 160), phonetic: phonetic.lookup(term) });
  }
  const result = { entries, validLines, badLines, missing: false };
  cache.set(levelId, result);
  return result;
}

/** 级别列表与词条数，供 GET /api/words/library 使用 */
function libraryInfo() {
  return {
    source: SOURCE,
    license: 'BSD 3-Clause',
    levels: LEVELS.map((l) => {
      const parsed = parseFile(l.id);
      /* count 是文件原始行数（描述词库规模），unique 是去重后实际可导入词条数，
         withPhonetic 是其中有音标的条数——覆盖不满 100%，界面上如实显示 */
      const withPhonetic = parsed.entries.filter((e) => e.phonetic).length;
      return {
        id: l.id,
        name: l.name,
        count: parsed.validLines,
        unique: parsed.entries.length,
        withPhonetic
      };
    })
  };
}

/** 某个级别的词条数组；级别不存在时返回 null */
function levelEntries(levelId) {
  if (!LEVELS.some((l) => l.id === levelId)) return null;
  return parseFile(levelId).entries;
}

module.exports = { LEVELS, SOURCE, libraryInfo, levelEntries };
