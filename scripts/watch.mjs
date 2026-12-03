#!/usr/bin/env node
/**
 * 一次性健康巡检（v0.6）：`npm run watch`，适合放进 cron / 计划任务。
 *
 * 它回答的不是「进程还在吗」（那是 /healthz 的事），而是
 * **「现在有没有人正在被影响」**：
 *
 *   · 待清理队列堆积     → 用户以为文件删了，其实还在
 *   · 验证码卡在 pending → 有人收到了无法使用的码
 *   · 最近没有备份       → 下一次故障会变成数据丢失
 *   · 磁盘水位           → 写不进去的时候一切都晚了
 *   · 投递失败率         → 新用户已经登录不进来
 *   · 预检 fatal 但跑了 warn → **配置是错的，只是没人拦**
 *
 * 用法：
 *   npm run watch                       本地检查
 *   npm run watch -- --url http://127.0.0.1:8788   同时探测运行中的实例
 *   npm run watch -- --alert            有告警时发邮件/webhook
 *   npm run watch -- --json             机器可读输出
 *
 * 退出码：0 正常；1 有 critical；2 只有 warning。cron 据此决定要不要吵人。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadDefaultEnvFile } from './lib/env.mjs';
import { sendAlert } from './lib/alert.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const argv = process.argv.slice(2);
const wantJson = argv.includes('--json');
const wantAlert = argv.includes('--alert');
const quiet = argv.includes('--quiet');
const urlArg = (() => {
  const i = argv.indexOf('--url');
  return i !== -1 ? argv[i + 1] : process.env.SHOUSHI_WATCH_URL || '';
})();

loadDefaultEnvFile(ROOT);

const metrics = require(path.join(ROOT, 'server', 'metrics.js'));
const preflight = require(path.join(ROOT, 'server', 'preflight.js'));

const alerts = [];
const add = (level, code, message) => alerts.push({ level, code, message });

/* ---------- 1. 指标 ---------- */
let snap = null;
try {
  snap = metrics.snapshot();
  snap.alerts.forEach((a) => add(a.level, a.code, a.message));
} catch (err) {
  add('critical', 'METRICS_UNAVAILABLE', `读不到运行指标：${err.message}`);
}

/* ---------- 2. 配置预检：warn 模式下的 fatal 必须被看见（评审（5）§4.1） ---------- */
let pf = null;
try {
  pf = preflight.runPreflight();
  if (pf.fatal.length && !pf.shouldAbort) {
    add(
      'critical',
      'PREFLIGHT_WARN_MODE',
      `配置有 ${pf.fatal.length} 处 fatal 级问题，但当前是 ${pf.mode} 模式所以服务照常启动了：${pf.fatal
        .map((f) => f.code)
        .join(', ')}`
    );
  }
  pf.warn.forEach((w) => add('warn', w.code, w.message));
} catch (err) {
  add('warn', 'PREFLIGHT_UNAVAILABLE', `配置预检无法运行：${err.message}`);
}

/* ---------- 3. 探测运行中的实例 ---------- */
let remote = null;
if (urlArg) {
  try {
    const res = await fetch(new URL('/health', urlArg), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      add('critical', 'HTTP_UNHEALTHY', `${urlArg}/health 返回 ${res.status}`);
    } else {
      remote = await res.json();
      const ch = remote.channels || {};
      const usable = [ch.phone && '短信', ch.email && '邮件'].filter(Boolean);
      if (!usable.length) {
        add('critical', 'NO_LOGIN_CHANNEL', `${urlArg} 没有任何可用登录通道：新用户完全登录不进来`);
      }
      (remote.alerts || []).forEach((a) => {
        /* 只补本地没算过的那几条（远程实例的磁盘/备份它自己最清楚） */
        if (!alerts.some((x) => x.code === a.code)) add(a.level, a.code, a.message || a.code);
      });
    }
  } catch (err) {
    add('critical', 'HTTP_UNREACHABLE', `连不上 ${urlArg}：${err.message}`);
  }
}

/* ---------- 输出 ---------- */
const critical = alerts.filter((a) => a.level === 'critical');
const warns = alerts.filter((a) => a.level !== 'critical');
const stamp = new Date().toISOString();

if (wantJson) {
  console.log(JSON.stringify({ at: stamp, alerts, metrics: snap, remote: remote ? { version: remote.version, channels: remote.channels } : null }, null, 2));
} else if (!quiet || alerts.length) {
  console.log(`\n  巡检 ${stamp}`);
  if (snap) {
    console.log(
      `    账号 ${snap.counts.users} / 会话 ${snap.counts.sessions} / 待清理 ${snap.counts.pendingDeletes} / 卡住的码 ${snap.counts.stuckCodes}`
    );
    console.log(
      `    投递（近 1 小时）成功 ${snap.delivery.okLastHour} 失败 ${snap.delivery.failLastHour}；磁盘剩余 ${
        snap.storage.disk.freeBytes === null ? '?' : Math.round(snap.storage.disk.freeBytes / 1048576) + ' MB'
      }`
    );
    console.log(`    最近备份：${snap.backups.latest ? `${snap.backups.latest.name}（${snap.backups.latest.ageHours} 小时前）` : '无'}`);
  }
  if (remote) console.log(`    远程实例：${urlArg} v${remote.version}，通道 ${JSON.stringify(remote.channels || {})}`);
  console.log('');
  if (!alerts.length) {
    console.log('  ✓ 没有发现问题\n');
  } else {
    alerts.forEach((a) => console.log(`  ${a.level === 'critical' ? '×' : '!'} [${a.code}] ${a.message}`));
    console.log('');
  }
}

/* ---------- 告警 ---------- */
let alertResult = null;
if (wantAlert && alerts.length) {
  const subject =
    critical.length > 0
      ? `[J-Magic·严重] ${critical.length} 项需要处理`
      : `[J-Magic·提醒] ${warns.length} 项需要留意`;
  const text = [
    `巡检时间：${stamp}`,
    `环境：${process.env.SHOUSHI_ENV || 'development'}`,
    '',
    ...alerts.map((a) => `${a.level === 'critical' ? '×' : '!'} [${a.code}] ${a.message}`),
    '',
    '——',
    '处理建议：',
    '  PENDING_DELETES_HIGH  看 npm run purge 的输出，磁盘是否有权限/占用问题',
    '  DELIVERY_FAILING      npm run mail:test -- 你的邮箱 复现一次，看 phase 与 code',
    '  BACKUP_STALE/NO_BACKUP 检查 cron 里的 npm run backup 是否在跑',
    '  DISK_LOW              先清 backups 里的旧备份（保留策略），再考虑扩容',
    '  PREFLIGHT_WARN_MODE   把 SHOUSHI_PREFLIGHT 改回 strict，别让配错的服务继续跑'
  ].join('\n');
  alertResult = await sendAlert({ subject, text });
  if (!wantJson) {
    console.log(
      alertResult.delivered
        ? `  → 告警已通过 ${alertResult.via} 发出`
        : `  → 告警没能发出（${alertResult.via}：${alertResult.reason}）`
    );
    console.log('');
  }
  /* 告警发不出去，本身也是一个必须被知道的故障 */
  if (!alertResult.delivered) critical.push({ level: 'critical', code: 'ALERT_UNDELIVERED', message: alertResult.reason });
}

process.exitCode = critical.length ? 1 : warns.length ? 2 : 0;
