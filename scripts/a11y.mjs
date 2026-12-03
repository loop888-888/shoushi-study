#!/usr/bin/env node
/**
 * 无障碍静态检查（零依赖）
 *
 * 说明边界：这是对 HTML 结构的规则扫描，覆盖「有没有标签、id 是否唯一、
 * aria 引用是否存在、标题层级是否跳级」这类可静态判定问题。
 * 它不能替代 axe / Lighthouse 渲染扫描，也不能替代 NVDA / VoiceOver 实测。
 *
 *   node scripts/a11y.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['public/index.html', 'public/legal/terms.html', 'public/legal/privacy.html'];

let pass = 0;
let fail = 0;
const rows = [];

function check(file, name, condition, detail = '') {
  if (condition) {
    pass += 1;
    rows.push(`  PASS  ${file.padEnd(26)} ${name}`);
  } else {
    fail += 1;
    rows.push(`  FAIL  ${file.padEnd(26)} ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const ids = (html) => Array.from(html.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1]);
const attr = (tag, name) => {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
};

for (const rel of FILES) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    check(rel, '文件存在', false);
    continue;
  }
  const html = fs.readFileSync(full, 'utf8');
  const short = path.basename(rel);
  const idList = ids(html);
  const idSet = new Set(idList);

  check(short, '声明页面语言', /<html[^>]+lang="zh-CN"/i.test(html));
  check(short, '标题非空', /<title>[^<]{2,}<\/title>/i.test(html));

  const dupes = idList.filter((id, i) => idList.indexOf(id) !== i);
  check(short, 'id 唯一', dupes.length === 0, dupes.length ? `重复：${[...new Set(dupes)].join(', ')}` : '');

  const labelsFor = new Set(Array.from(html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)).map((m) => m[1]));
  /* 隐式标签：控件被 <label> 包住也算有名称（本项目表单主要用这种写法） */
  const wrapped = Array.from(html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g))
    .map((m) => ids(m[1]))
    .flat();
  const labelsWrapped = new Set(wrapped);
  const controls = Array.from(html.matchAll(/<(input|select|textarea)\b([^>]*)>/g));
  const unlabeled = controls.filter(([, , attrs]) => {
    const tag = `<input ${attrs}>`;
    if (attr(tag, 'type') === 'hidden') return false;
    /* HTML 的 hidden 属性会把元素移出可访问性树、也移出 Tab 顺序——
       读屏软件根本看不到它，要求它有可访问名称是**误报**。
       这不是放水：带 hidden 的控件对所有用户都不可见，触发它的是旁边那个有名字的按钮。 */
    if (/\shidden(\s|=|$)/.test(attrs)) return false;
    if (attr(tag, 'aria-label') || attr(tag, 'aria-labelledby')) return false;
    const id = attr(tag, 'id');
    if (id && (labelsFor.has(id) || labelsWrapped.has(id))) return false;
    return true;
  });
  check(short, '表单控件都有可访问名称', unlabeled.length === 0, unlabeled.length ? `${unlabeled.length} 个缺标签` : '');

  const buttons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g));
  const nameless = buttons.filter(([, attrs, inner]) => {
    if (/aria-label="/.test(attrs) || /aria-labelledby="/.test(attrs)) return false;
    return inner.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim().length === 0;
  });
  check(short, '按钮都有可访问名称', nameless.length === 0, nameless.length ? `${nameless.length} 个按钮无名` : '');

  const imgs = Array.from(html.matchAll(/<img\b([^>]*)>/g));
  const noAlt = imgs.filter(([, attrs]) => !/\salt="/.test(attrs));
  check(short, '图片都有 alt', noAlt.length === 0, noAlt.length ? `${noAlt.length} 张缺 alt` : '');

  const links = Array.from(html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g));
  const bareLinks = links.filter(([, attrs, inner]) => {
    if (/aria-label="/.test(attrs)) return false;
    return inner.replace(/<[^>]+>/g, '').trim().length === 0 && !/<svg/i.test(inner);
  });
  check(short, '链接都有可读文本', bareLinks.length === 0, bareLinks.length ? `${bareLinks.length} 个空链接` : '');

  const headings = Array.from(html.matchAll(/<h([1-6])\b/g)).map((m) => Number(m[1]));
  const first = headings[0] || 0;
  const jump = headings.some((h, i) => i > 0 && h - headings[i - 1] > 1);
  check(short, '标题层级不跳级且以 h1 开头', first === 1 && !jump, `序列 ${headings.join('') || '无'}`);

  const refs = Array.from(html.matchAll(/aria-(controls|labelledby|describedby|owns)="([^"]+)"/g)).flatMap((m) =>
    m[2].split(/\s+/).filter(Boolean)
  );
  const brokenRefs = refs.filter((ref) => !idSet.has(ref));
  check(short, 'aria 引用都指向存在的 id', brokenRefs.length === 0, brokenRefs.length ? `悬空：${brokenRefs.join(', ')}` : '');

  const positiveTab = Array.from(html.matchAll(/tabindex="(-?\d+)"/g)).filter((m) => Number(m[1]) > 0);
  check(short, '没有正数 tabindex', positiveTab.length === 0);
}

check('index.html', '提供跳转到主内容的 skip link', /class="skip-link"/.test(fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8')));

/* ---------- v1.2 生词本入口的专项检查 ---------- */
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const tablistMatch = /<div class="view-tabs"[^>]*role="tablist"[^>]*aria-label="词汇视图切换">([\s\S]*?)<\/div>/.exec(indexHtml);
const tabInner = tablistMatch ? tablistMatch[1] : '';
const tabOpenTags = Array.from(tabInner.matchAll(/<button[^>]*>/g)).map((m) => m[0]);
check('index.html', '词汇视图提供全部词汇 / 生词本两个入口',
  tabOpenTags.length === 2 &&
  tabOpenTags.some((t) => attr(t, 'data-tab') === 'all') &&
  tabOpenTags.some((t) => attr(t, 'data-tab') === 'marked') &&
  />全部词汇</.test(tabInner) &&
  />生词本</.test(tabInner));
check('index.html', '词汇入口标签的 aria-selected 初始状态正确',
  tabOpenTags.length === 2 &&
  tabOpenTags.filter((t) => attr(t, 'aria-selected') === 'true').length === 1 &&
  tabOpenTags.find((t) => attr(t, 'data-tab') === 'all')?.includes('aria-selected="true"') === true);
check('index.html', '词汇入口采用 roving tabindex（选中 0、其余 -1）',
  tabOpenTags.filter((t) => attr(t, 'tabindex') === '0').length === 1 &&
  tabOpenTags.filter((t) => attr(t, 'tabindex') === '-1').length === 1 &&
  (tabOpenTags.find((t) => attr(t, 'data-tab') === 'all') || '').includes('tabindex="0"') === true);

/* ---------- v1.3 连续学习卡片的专项检查 ---------- */
check('index.html', '连续学习卡片通过 aria-labelledby 关联标题',
  /<section class="card streak-card" aria-labelledby="streakTitle">/.test(indexHtml) &&
  /<h2 id="streakTitle">连续学习<\/h2>/.test(indexHtml));
check('index.html', '近 30 天热力条用 aria-label 说明含义',
  /id="streakHistory"[^>]*role="img"[^>]*aria-label="[^"]+"/.test(indexHtml));
check('index.html', '打卡按钮初始为禁用且带状态文案',
  /id="streakCheckinBtn"[^>]*disabled[^>]*>[^<]+</.test(indexHtml));

/* ---------- v1.4 改善（1）的专项检查 ---------- */
/* 附件选择：input 被 sr-only 隐藏，必须靠 label[for] 触发，否则键盘用户点不到 */
check('index.html', '错题附件用 label 关联隐藏的 file input',
  /<label class="attach-pick" for="mistakeFiles">/.test(indexHtml) &&
  /<input id="mistakeFiles"[^>]*class="sr-only"/.test(indexHtml) &&
  /aria-describedby="mistakeFilesHint"/.test(indexHtml));
check('index.html', '音标输入框有可读的 aria-label',
  /<input id="wordPhonetic"[^>]*aria-label="[^"]*音标[^"]*"/.test(indexHtml));
check('index.html', '重复任务开关用 label 包裹并控制天数输入',
  /<label class="repeat-toggle">[\s\S]{0,220}id="taskRepeat"[\s\S]{0,120}aria-controls="taskRepeatDays"/.test(indexHtml) &&
  /<input id="taskRepeatDays"[^>]*aria-label="[^"]+"/.test(indexHtml));
check('index.html', '管理台用户搜索有 aria-label',
  /<input id="adminUserQuery"[^>]*aria-label="[^"]+"/.test(indexHtml));
check('public/js/review.js', '删除带附件的错题前有明确的二次确认文案',
  /window\.confirm\(/.test(fs.readFileSync(path.join(ROOT, 'public/js/review.js'), 'utf8')) &&
  /附件也会一起删掉/.test(fs.readFileSync(path.join(ROOT, 'public/js/review.js'), 'utf8')));

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
console.log(`\nJ-Magic v${version} · 静态无障碍检查\n`);
console.log(rows.join('\n'));
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
console.log('边界：未做 axe / Lighthouse 渲染扫描，也未做读屏软件实测。\n');
process.exit(fail ? 1 : 0);
