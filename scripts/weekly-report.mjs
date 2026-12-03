#!/usr/bin/env node
/** 每周学习周报定时任务：为所有用户补齐上一整周的周报。
 * 建议每周一 00:10（东八区）执行；服务启动时也会自动补一次，二者互不冲突（按 user_id + week_start 去重）。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = require(path.join(ROOT, 'server', 'api.js'));

try {
  const result = api.ensureWeeklyReports();
  console.log(`[weekly-report] 周起始 ${result.weekStart}，新生成 ${result.generated} 份`);
  process.exit(0);
} catch (err) {
  console.error(`[weekly-report] 生成失败：${err.message}`);
  process.exit(1);
}
