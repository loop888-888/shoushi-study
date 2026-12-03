#!/usr/bin/env node
/**
 * 发布打包：只输出「代码 + 文档」，绝对不带运行时的 data/。
 *
 *   node scripts/pack.mjs                  生成 dist/shoushi-study-<version>/
 *   node scripts/pack.mjs --no-screenshots 不打包 docs/screenshots（体积更小）
 *
 * 打完之后把 dist 里的那个文件夹压缩给对方即可；
 * 千万不要直接压整个工作目录——里面可能躺着别人的账号数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = require('../package.json');

const args = process.argv.slice(2);
const withScreenshots = !args.includes('--no-screenshots');

const INCLUDE = [
  'server',
  'public',
  'scripts',
  'docs',
  'deploy',
  'vocab-library',
  'README.md',
  'package.json',
  'start.bat',
  'start-quiet.vbs',
  'stop.bat',
  'start.sh',
  '.gitignore'
];

const SKIP_DIRS = new Set(['data', 'backups', '.tmp-data', '.demo-data', 'dist', 'node_modules', '.git', '.workbuddy']);
const SKIP_FILES = new Set([
  'app.db',
  'app.db-wal',
  'app.db-shm',
  'server.pid',
  'outbox.log',
  'secret.key',
  '.DS_Store',
  '.test.log',
  '.last-test-count'
]);

/**
 * 除名单之外，还有两类必须拦住：
 *   - `.env` / `.env.*`：v0.6 起真正的凭据（SMTP 授权码、Webhook 密钥）就写在这里；
 *   - `.try-*` / `.tmp-*`：临时验证脚本，从来不属于发布内容。
 */
const SKIP_PATTERNS = [/^\.env(\..*)?$/, /^\.try-/, /^\.tmp-/, /\.log$/];

const OUT = path.join(ROOT, 'dist', `shoushi-study-${pkg.version}`);

function shouldSkipFile(from) {
  const name = path.basename(from);
  if (SKIP_FILES.has(name)) return true;
  return SKIP_PATTERNS.some((re) => re.test(name));
}

function copyEntry(from, to) {
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(from))) return 0;
    if (!withScreenshots && path.basename(from) === 'screenshots') return 0;
    fs.mkdirSync(to, { recursive: true });
    let count = 0;
    for (const name of fs.readdirSync(from)) {
      count += copyEntry(path.join(from, name), path.join(to, name));
    }
    return count;
  }
  if (shouldSkipFile(from)) return 0;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return 1;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let files = 0;
const missing = [];
for (const entry of INCLUDE) {
  const src = path.join(ROOT, entry);
  if (!fs.existsSync(src)) {
    missing.push(entry);
    continue;
  }
  files += copyEntry(src, path.join(OUT, entry));
}

/* 自检：发布包里不允许出现运行数据 */
const leaked = [];
(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (SKIP_DIRS.has(name)) leaked.push(path.relative(OUT, full));
      else walk(full);
    } else if (shouldSkipFile(full)) {
      leaked.push(path.relative(OUT, full));
    }
  }
})(OUT);

const size = (function du(dir) {
  return fs.readdirSync(dir).reduce((acc, name) => {
    const full = path.join(dir, name);
    return acc + (fs.statSync(full).isDirectory() ? du(full) : fs.statSync(full).size);
  }, 0);
})(OUT);

console.log();
console.log('  发布包已生成');
console.log(`  路径  ${OUT}`);
console.log(`  文件  ${files} 个，${(size / 1024 / 1024).toFixed(2)} MB`);
if (missing.length) console.log(`  [提示] 跳过不存在的条目：${missing.join(', ')}`);
if (leaked.length) {
  console.log('  [错误] 发布包里出现了运行时数据：');
  leaked.forEach((l) => console.log(`         ${l}`));
  process.exit(1);
}
console.log('  已确认：不含 data/、backups/、数据库、server.pid、outbox.log、签名密钥、.env*');
console.log();
console.log('  分发方式：把上面这个文件夹压缩后发给对方；首次运行会自动创建空的 data/。');
console.log();
