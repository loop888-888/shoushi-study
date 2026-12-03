/**
 * 极简 .env 读取（v0.6）。
 *
 * 为什么不装 dotenv：本项目零依赖，而 .env 的语法就那么几条。
 * 这里只支持真正会用到的子集：`KEY=VALUE`、`#注释`、`export KEY=VALUE`、
 * 单双引号包裹、行尾 `\n` 转义。不支持多行值——需要多行就别用 .env。
 *
 * **已存在的环境变量优先**：这样 systemd / 容器注入的环境不会被仓库里的 .env 覆盖，
 * 也让人可以在命令行临时 `FOO=1 npm start` 试一下，而不必改文件。
 */

import fs from 'node:fs';
import path from 'node:path';

export function parseEnv(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      /* 无引号时行尾注释无效（和 shell 一致：`FOO=bar # baz` 的值就是整串），
         但去掉常见的误写——「值 + 空格 + #注释」几乎总是想注释 */
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    out[m[1]] = value.replace(/\\n/g, '\n');
  }
  return out;
}

/**
 * 读取并注入 process.env。返回 { file, applied, skipped }。
 * @param {string} file 绝对或相对路径
 */
export function loadEnvFile(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) return { file: resolved, applied: [], skipped: [], missing: true };
  const parsed = parseEnv(fs.readFileSync(resolved, 'utf8'));
  const applied = [];
  const skipped = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] !== undefined && process.env[k] !== '') {
      skipped.push(k);
      continue;
    }
    process.env[k] = v;
    applied.push(k);
  }
  return { file: resolved, applied, skipped, missing: false };
}

/** 默认按顺序找：$SHOUSHI_ENV_FILE → ./.env.production → ./.env */
export function loadDefaultEnvFile(root) {
  const explicit = process.env.SHOUSHI_ENV_FILE;
  const candidates = explicit
    ? [explicit]
    : [path.join(root, '.env.production'), path.join(root, '.env')];
  for (const c of candidates) {
    if (fs.existsSync(c)) return loadEnvFile(c);
  }
  return { file: null, applied: [], skipped: [], missing: true };
}
