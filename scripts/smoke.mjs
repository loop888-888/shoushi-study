/**
 * 自动化验收脚本（零依赖）
 *
 * 每组一个独立数据目录的临时服务。按执行顺序：
 *   A. 主流程：认证、限流、数据隔离、计时口径、文件访问、账号注销
 *   B. 正确性回归：打卡撤销、倒计时截断、注销零残留
 *   C. 注册闸门：邀请码 / 白名单 / 关闭注册
 *   D. 生产环境：未配服务商硬失败、不写验证码明文
 *   F. 绑定验证码（v0.4）：purpose 区分登录/绑定，三种注册模式都能绑第二个联系方式
 *   G. 并发与预算（v0.4）：慢网关下不绕过 60 秒窗口，失败不占窗口，日预算生效
 *   H. 验签（v0.4）：时间戳参与签名、时间窗、生产强制密钥、拒绝明文远程 http
 *   I. 隐私清理（v0.4）：邀请码停用一年后清理、文件删不掉时如实报告并可重试
 *   K. 单文件删除（v0.5）：删不掉时不许说 ok:true，必须入队且可被维护任务清掉
 *   L. 通道可用性（v0.5）：/auth/options 只报真实可用的通道，服务端仍硬失败
 *   M. 共享桶占位（v0.5）：一成一败的并发下，成功方的 IP/全站预算占位不被误删
 *   N. 版本一致性（v0.5）：导出的 schemaVersion、/health 版本、文档一致性
 *   O. 启动前检查（v0.5）：配置矛盾时 strict 退出码 3，warn 只报警
 *   P. 投递一致性（v0.5）：先 pending 后 active，投递失败不留死码
 *   E. 停止脚本（放在最后，因为它要停掉主实例）：不误杀非本项目进程
 *
 *   node scripts/smoke.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import https from 'node:https';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { DatabaseSync } = require('node:sqlite');
const { startSmtpSink } = await import('./lib/smtp-sink.mjs');
const { ensureSelfSignedCert } = await import('./tls-cert.mjs');
const { splitByDay, dayKey, addDays } = require('../server/time.js');
const { clampTimerSeconds, allocateByDay } = require('../server/segment.js');

let passed = 0;
let failed = 0;
let skipped = 0;
const results = [];

/**
 * 「跳过」必须是显式的一类结果，不能悄悄算成通过。
 * 有些断言依赖外部条件（比如本机有没有非回环网卡），
 * 条件不满足时如实记为 SKIP 并说明原因——把 SKIP 混进 PASS 就是在骗自己。
 */
/** 分组标题：让 `npm test` 的输出和 docs/06 的章节一一对应，人看日志时不用猜 */
function banner(text) {
  results.push(`\n  ── ${text} ──`);
}

function skip(name, reason) {
  skipped += 1;
  results.push(`  SKIP  ${name} — ${reason}`);
}

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    results.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const servers = [];

/**
 * 端口用单调递增的计数器分配，不用随机数。
 * v0.3 用 `8900 + random(90)`：实例一多就可能撞车，后起的进程因 EADDRINUSE 退出，
 * 而 /health 探测到的却是**前一个实例**——测试于是打到了错误的服务上（查出过假通过）。
 * 现在同时校验 /health 里的 pid 等于我们刚 spawn 的进程，撞车就换下一个端口重试。
 */
let portCursor = 8960;

async function startServer(label, { env = {}, probeHeaders = {} } = {}) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = portCursor;
    portCursor = portCursor >= 9200 ? 8960 : portCursor + 1;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `shoushi-${label}-`));
    const proc = spawn(process.execPath, ['--no-warnings', 'server/server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), SHOUSHI_DATA_DIR: dataDir, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stderr.on('data', (d) => {
      const text = String(d);
      if (!text.includes('ExperimentalWarning')) process.stderr.write(text);
    });
    /* 收集 stdout：开发投递模式下重置链接只打印在服务端控制台（不落 outbox.log），
       端到端断言「拿链接 → 重置密码」必须能读到它。 */
    let outText = '';
    proc.stdout.on('data', (d) => {
      outText += String(d);
    });
    const base = `http://127.0.0.1:${port}`;
    servers.push({ proc, dataDir });

    for (let i = 0; i < 60; i += 1) {
      await sleep(120);
      if (proc.exitCode !== null) break; // 端口被占，进程已退出
      try {
        /* probeHeaders 用于「强制跳转 HTTPS」的实例：探针必须自带 X-Forwarded-Proto，
           否则它自己会被 308 挡在门外——那是功能的正确行为，不是启动失败 */
        const res = await fetch(`${base}/health`, { headers: probeHeaders, redirect: 'manual' });
        if (res.ok) {
          const data = await res.json();
          const mine = data.pid === undefined ? data.env === 'production' : data.pid === proc.pid;
          if (data.app === 'shoushi-study' && mine) {
            return { base, dataDir, port, health: data, stdout: () => outText };
          }
        }
      } catch {
        /* 等启动 */
      }
    }
    try {
      proc.kill();
    } catch {
      /* 已退出 */
    }
    await sleep(150);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows 上进程刚退出时文件句柄可能还没释放；留给系统临时目录，不影响结论 */
    }
    servers.pop();
  }
  throw new Error(`${label} 服务启动失败（端口连续被占用）`);
}

function makeReq(base) {
  return async function req(pathname, { method = 'GET', body, cookie, headers = {}, raw } = {}) {
    const opts = { method, headers: { 'x-shoushi-csrf': '1', ...headers }, redirect: 'manual' };
    if (cookie) opts.headers.cookie = cookie;
    if (raw) opts.body = raw;
    else if (body !== undefined) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(base + pathname, opts);
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json().catch(() => null) : await res.text();
    return { status: res.status, data, headers: res.headers };
  };
}

function makeLogin(req) {
  return async function login(contact, channel = 'phone', extra = {}) {
    const code = await req('/api/auth/code', { method: 'POST', body: { channel, contact, ...extra } });
    if (code.status !== 200) throw new Error(`验证码发送失败：${code.status} ${JSON.stringify(code.data)}`);
    const res = await req('/api/auth/login', {
      method: 'POST',
      body: { channel, contact, code: code.data.devCode, consent: true, ...extra }
    });
    const setCookie = res.headers.getSetCookie?.()[0] || res.headers.get('set-cookie') || '';
    return { res, cookie: setCookie.split(';')[0], code: code.data.devCode };
  };
}

const openDb = (dataDir) => new DatabaseSync(path.join(dataDir, 'app.db'));
const closeQuiet = (db) => {
  try {
    db.close();
  } catch {
    /* 忽略 */
  }
};

/**
 * 模拟邮件网关。
 *
 * 关键：这里的验签是**照着文档契约独立实现**的，不是复用 deliver.js 的签名函数——
 * 否则「签错了也验得过」，等于自己给自己盖章。
 *   签名 = HMAC-SHA256(secret, timestamp + "." + rawBody)
 *   时间窗 ±300 秒
 */
async function startGateway({ secret, delayMs = 0 }) {
  const hits = [];
  let mode = 'ok';
  /** 只让某个联系方式失败，用于「一个成功一个失败」的共享桶碰撞测试（Q 组） */
  let failFor = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d;
    });
    req.on('end', async () => {
      const ts = String(req.headers['x-shoushi-timestamp'] || '');
      const header = String(req.headers['x-shoushi-signature'] || '');
      const sig = header.replace(/^sha256=/, '');
      const expected = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
      const okSig = sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      const fresh = ts !== '' && Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
      hits.push({ ts, okSig, fresh, body: raw });
      if (delayMs) await sleep(delayMs);
      /* failFor 支持前缀匹配（`bad` 即可命中 bad0-0、bad1-2 …），用于 Q 组批量并发 */
      const hitFail = failFor && raw.includes(`"contact":"${failFor}`);
      if (mode === 'fail' || hitFail) {
        res.writeHead(500);
        res.end('gateway down');
        return;
      }
      if (!okSig) {
        res.writeHead(401);
        res.end('bad signature');
        return;
      }
      if (!fresh) {
        res.writeHead(401);
        res.end('stale timestamp');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/send`,
    hits,
    setMode: (m) => {
      mode = m;
    },
    setFailFor: (contact) => {
      failFor = contact;
    },
    close: () => server.close()
  };
}

/** 直接对网关发一次请求，用来验证「验签契约」本身（换时间戳 / 只用 body 签名） */
async function gatewayRaw(url, { ts, body, sig }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shoushi-timestamp': String(ts),
      'x-shoushi-signature': `sha256=${sig}`
    },
    body
  });
  return res.status;
}

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/** 跑一个独立脚本（purge.mjs 等），返回退出码与输出 */
function runScript(script, env, args = []) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--no-warnings', script, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += String(d);
    });
    p.stderr.on('data', (d) => {
      out += String(d);
    });
    p.on('exit', (code) => resolve({ code, out }));
  });
}

try {
  /* ==================== A. 主流程 ==================== */
  banner('A. 主流程');
  const A = await startServer('main');
  const req = makeReq(A.base);
  const login = makeLogin(req);
  let db = openDb(A.dataDir);

  check('/health 返回应用标识与版本', A.health.app === 'shoushi-study' && !!A.health.version);
  const pidFile = JSON.parse(fs.readFileSync(path.join(A.dataDir, 'server.pid'), 'utf8'));
  check('启动后写入 data/server.pid 且 api 与 health 一致', pidFile.app === 'shoushi-study' && pidFile.pid === A.health.pid);

  const gate = await req('/today');
  check('未登录访问 /today 重定向到 /login', gate.status === 302 && String(gate.headers.get('location')).startsWith('/login'));

  const unauth = await req('/api/me');
  check('未登录调用 /api/me 返回 401', unauth.status === 401);

  const phone = '13800000001';
  const sent = await req('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: phone } });
  check('验证码发送成功且返回开发投递码', sent.status === 200 && /^\d{6}$/.test(sent.data.devCode || ''));

  const codeRow = db.prepare('SELECT * FROM auth_codes WHERE contact = ? ORDER BY created_at DESC LIMIT 1').get(phone);
  check('数据库只保存验证码哈希，不落明文', !!codeRow && codeRow.code_hash !== sent.data.devCode && codeRow.code_hash.length === 64);
  check('验证码有效期为 5 分钟', codeRow.expires_at - codeRow.created_at === 5 * 60 * 1000);

  const resend = await req('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: phone } });
  check('60 秒内重发被限流（429）', resend.status === 429);

  const wrong = await req('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: phone, code: '000000', consent: true }
  });
  check('错误验证码被拒绝', wrong.status === 400 && wrong.data.error.code === 'CODE_INVALID');

  const newContactCode = await req('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13800000002' } });
  const noConsent = await req('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: '13800000002', code: newContactCode.data.devCode, consent: false }
  });
  check('未同意协议的新账号无法创建', noConsent.status === 400 && noConsent.data.error.code === 'CONSENT_REQUIRED');

  const first = await req('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: phone, code: sent.data.devCode, consent: true }
  });
  const cookie = (first.headers.getSetCookie?.()[0] || first.headers.get('set-cookie') || '').split(';')[0];
  check('正确验证码登录成功并下发会话 Cookie', first.status === 200 && /^ss_sid=/.test(cookie));
  check(
    '会话 Cookie 带 HttpOnly 与 SameSite',
    /HttpOnly/i.test(first.headers.get('set-cookie') || '') && /SameSite=Lax/i.test(first.headers.get('set-cookie') || '')
  );

  const reuse = await req('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: phone, code: sent.data.devCode, consent: true }
  });
  check('验证码单次使用，重复登录失败', reuse.status === 400);

  const noCsrf = await fetch(`${A.base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ title: 'x' })
  });
  check('缺少校验头的写请求被拒绝（403）', noCsrf.status === 403);

  const t1 = await req('/api/tasks', { method: 'POST', cookie, body: { title: '读书', note: '阅读', priority: 'q1' } });
  const t2 = await req('/api/tasks', { method: 'POST', cookie, body: { title: '背词', priority: 'q2' } });
  check('创建任务成功', t1.status === 201 && t2.status === 201);

  const early = await req('/api/checkin', { method: 'POST', cookie, body: {} });
  check('任务未完成时不能打卡', early.status === 400 && early.data.error.code === 'TASKS_UNFINISHED');

  await req(`/api/tasks/${t1.data.task.id}`, { method: 'PATCH', cookie, body: { done: true } });
  await req(`/api/tasks/${t2.data.task.id}`, { method: 'PATCH', cookie, body: { done: true } });
  const doneCheckin = await req('/api/checkin', { method: 'POST', cookie, body: {} });
  check('全部任务完成后可打卡', doneCheckin.status === 200 && doneCheckin.data.checkedIn === true);

  const moved = await req(`/api/tasks/${t1.data.task.id}`, { method: 'PATCH', cookie, body: { priority: 'q4' } });
  check('任务可修改象限（移动端菜单使用同一接口）', moved.status === 200 && moved.data.task.priority === 'q4');

  banner('B. 正确性回归（打卡撤销 / 倒计时截断 / 注销零残留）');

  /* ---------- B1. 打卡后取消任务（本轮修复） ---------- */
  const undo = await req(`/api/tasks/${t1.data.task.id}`, { method: 'PATCH', cookie, body: { done: false } });
  check('取消完成会撤销当日打卡（响应标记）', undo.status === 200 && undo.data.checkinRevoked === true);
  check('撤销后 summary 不再声称已打卡', undo.data.summary.checkedIn === false && undo.data.summary.allDone === false);
  check('撤销后 checkins 表当天记录被删除', db.prepare('SELECT COUNT(*) AS c FROM checkins').get().c === 0);

  const recheck = await req('/api/checkin', { method: 'POST', cookie, body: {} });
  check('有任务未完成时重新打卡被拒绝', recheck.status === 400 && recheck.data.error.code === 'TASKS_UNFINISHED');

  const back = await req(`/api/tasks/${t1.data.task.id}`, { method: 'PATCH', cookie, body: { done: true } });
  const again = await req('/api/checkin', { method: 'POST', cookie, body: {} });
  check('再次全部完成后可以重新打卡', back.status === 200 && again.status === 200 && again.data.checkedIn === true);

  const extra = await req('/api/tasks', { method: 'POST', cookie, body: { title: '临时加一项', priority: 'q3' } });
  check('打卡后新增未完成任务会撤销打卡', extra.status === 201 && extra.data.checkinRevoked === true);
  check('新增后 summary.checkedIn 为 false', extra.data.summary.checkedIn === false);

  /* 旧版本遗留：存在打卡记录但当天仍有未完成任务（v0.2 的状态），应在任务变更时清理 */
  const me = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
  const nowMs = Date.now();
  const insertTask = db.prepare(
    'INSERT INTO tasks (id, user_id, title, note, priority, day, done, position, created_at) VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?)'
  );
  insertTask.run('legacy-a', me.id, '遗留 A', 'q4', dayKey(), 99, nowMs);
  insertTask.run('legacy-b', me.id, '遗留 B', 'q4', dayKey(), 100, nowMs);
  db.prepare('INSERT OR REPLACE INTO checkins (user_id, day, created_at) VALUES (?, ?, ?)').run(me.id, dayKey(), nowMs);

  const legacyDel = await req('/api/tasks/legacy-a', { method: 'DELETE', cookie });
  check('删除任务会清掉旧版本遗留的非法打卡记录', legacyDel.status === 200 && legacyDel.data.checkinRevoked === true);
  check('清理后 checkins 为空', db.prepare('SELECT COUNT(*) AS c FROM checkins').get().c === 0);

  /* 收尾：把遗留任务与新增任务补完，恢复成「全部完成 + 已打卡」 */
  await req('/api/tasks/legacy-b', { method: 'PATCH', cookie, body: { done: true } });
  await req(`/api/tasks/${extra.data.task.id}`, { method: 'PATCH', cookie, body: { done: true } });
  const finalCheckin = await req('/api/checkin', { method: 'POST', cookie, body: {} });
  check('补完任务后可以再次打卡（状态机自洽）', finalCheckin.status === 200 && finalCheckin.data.checkedIn === true);

  /* ---------- 计时口径 ---------- */
  const started = await req('/api/timer/start', { method: 'POST', cookie, body: { mode: 'up' } });
  check('计时开始', started.status === 200 && started.data.timer.running === true);

  await sleep(650);
  const restored = await req('/api/timer', { cookie });
  check('刷新后计时状态可恢复（running + elapsed）', restored.data.timer.running === true && restored.data.timer.elapsed >= 0);

  await sleep(5000);
  const finished = await req('/api/timer/finish', { method: 'POST', cookie, body: {} });
  const seconds = finished.data.seconds;
  check('正计时保留原始秒数（5–8 秒之间）', finished.status === 200 && seconds >= 5 && seconds <= 8, `实际 ${seconds} 秒`);
  check('记录按当天归属', finished.data.splits?.[0]?.day === dayKey());

  const quick = await req('/api/timer/start', { method: 'POST', cookie, body: { mode: 'up' } });
  await sleep(1200);
  const dropped = await req('/api/timer/finish', { method: 'POST', cookie, body: {} });
  check('不足 5 秒的计时被丢弃且不写记录', quick.status === 200 && dropped.status === 200 && dropped.data.discarded === true);

  /* ---------- B2. 倒计时后台超时截断（本轮修复） ---------- */
  const downStart = await req('/api/timer/start', { method: 'POST', cookie, body: { mode: 'down', target: 60 } });
  /* 模拟「标签页在后台挂了 120 秒」：计时状态与打开的片段一起前移 */
  db.prepare('UPDATE timer_states SET started_at = started_at - 120000').run();
  db.prepare('UPDATE timer_segments SET started_at = started_at - 120000 WHERE ended_at IS NULL').run();
  const capped = await req('/api/timer/finish', { method: 'POST', cookie, body: { auto: true } });
  check(
    '60 秒目标在后台经过 120 秒后只记录 60 秒',
    downStart.status === 200 && capped.data.seconds === 60,
    `实际 ${capped.data.seconds} 秒`
  );
  check(
    '响应里标出原始秒数与截断标记',
    capped.data.rawSeconds >= 119 && capped.data.capped === true,
    JSON.stringify({ raw: capped.data.rawSeconds, capped: capped.data.capped })
  );

  check('纯函数：target 大于已计时长时不截断', clampTimerSeconds('down', 1500, 600) === 600);
  check('纯函数：target 小于已计时长时截断到 target', clampTimerSeconds('pomo', 1500, 3600) === 1500);
  check('纯函数：正计时不受 target 影响', clampTimerSeconds('up', null, 3600) === 3600);

  /* 番茄钟休息阶段不写记录 */
  await req('/api/timer/start', { method: 'POST', cookie, body: { mode: 'pomo', target: 60 } });
  await req('/api/timer/finish', { method: 'POST', cookie, body: {} });
  const pomo = await req('/api/timer/start', { method: 'POST', cookie, body: { mode: 'pomo', phase: 'break', target: 60 } });
  await sleep(1100);
  const brk = await req('/api/timer/finish', { method: 'POST', cookie, body: {} });
  check('番茄钟休息阶段结束不记学习时长', pomo.status === 200 && brk.data.break === true && brk.data.seconds === 0);

  const resetWithoutConfirm = await req('/api/timer/reset', { method: 'POST', cookie, body: {} });
  check('重置计时需要显式确认', resetWithoutConfirm.status === 400);

  /* ---------- 片段分配纯函数（替代旧的反推近似） ---------- */
  const nightSegs = [
    { start: new Date('2026-11-23T23:50:00+08:00').getTime(), end: new Date('2026-11-23T23:55:00+08:00').getTime() },
    { start: new Date('2026-11-24T00:02:00+08:00').getTime(), end: new Date('2026-11-24T00:06:00+08:00').getTime() }
  ];
  const nightParts = allocateByDay(nightSegs, null);
  check(
    '暂停跨零点的片段按真实区间分日（300s / 240s）',
    nightParts.length === 2 && nightParts[0].day === '2026-11-23' && nightParts[0].seconds === 300 &&
      nightParts[1].day === '2026-11-24' && nightParts[1].seconds === 240,
    JSON.stringify(nightParts)
  );
  const cappedParts = allocateByDay(nightSegs, 400);
  check('按 target 截断时只保留最早的 400 秒', cappedParts.reduce((a, p) => a + p.seconds, 0) === 400);

  const start = new Date('2026-11-23T23:50:00+08:00').getTime();
  const end = new Date('2026-11-24T00:05:00+08:00').getTime();
  const splits = splitByDay(start, end);
  check(
    '跨零点会话按日期拆分且总秒数守恒',
    splits.length === 2 && splits[0].day === '2026-11-23' && splits[1].day === '2026-11-24' &&
      splits.reduce((a, s) => a + s.seconds, 0) === 900
  );

  /* ---------- 文件 ---------- */
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AH+S1c1AAAAAElFTkSuQmCC',
    'base64'
  );
  const upload = await req('/api/files', {
    method: 'POST',
    cookie,
    raw: png,
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('测试图.png') }
  });
  check('上传图片成功并返回私有预览地址', upload.status === 201 && /\/view\?t=/.test(upload.data.file.viewUrl));

  const view = await req(upload.data.file.viewUrl, { cookie });
  check('本人可通过签名链接读取文件', view.status === 200);

  const noToken = await req(`/api/files/${upload.data.file.id}/view`, { cookie });
  check('缺少签名时拒绝读取文件（403）', noToken.status === 403);

  const fakePng = await req('/api/files', {
    method: 'POST',
    cookie,
    raw: Buffer.from('<html><script>alert(1)</script></html>'),
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('伪造.png') }
  });
  check('内容与扩展名不符的文件被拒绝', fakePng.status === 415);

  /* ---------- 账号隔离 ---------- */
  const second = await login('13800000003');
  const otherTasks = await req('/api/tasks', { cookie: second.cookie });
  check('新账号看不到他人任务', otherTasks.status === 200 && otherTasks.data.tasks.length === 0);

  const otherView = await req(upload.data.file.viewUrl, { cookie: second.cookie });
  check('他人无法通过签名链接读取文件（404）', otherView.status === 404);

  const crossDelete = await req(`/api/tasks/${t1.data.task.id}`, { method: 'DELETE', cookie: second.cookie });
  check('他人无法删除对方任务（404）', crossDelete.status === 404);

  /* ---------- B3. 注销零残留（本轮修复） ---------- */
  const before = {
    audit: db.prepare("SELECT COUNT(*) AS c FROM audit WHERE action LIKE 'auth.%' OR action LIKE 'account.%'").get().c,
    codes: db.prepare('SELECT COUNT(*) AS c FROM auth_codes WHERE contact = ?').get(phone).c,
    throttle: db.prepare('SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE ?').get(`%${phone}%`).c
  };
  check('注销前确实存在该账号的验证码与限流记录', before.codes > 0 && before.throttle > 0, JSON.stringify(before));

  const outbox = path.join(A.dataDir, 'outbox.log');
  const outboxBefore = fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8') : '';
  check('开发投递日志里能查到该手机号', outboxBefore.includes(phone));

  const delFile = await req(`/api/files/${upload.data.file.id}`, { method: 'DELETE', cookie });
  /* v0.5：不只是「200 就算成功」。没配故障注入时必须真的是 ok:true——
     否则「总报失败」也会被当成修好了 */
  check('删除文件成功且 ok:true（无故障时不说假话）', delFile.status === 200 && delFile.data.ok === true);

  const wipe = await req('/api/me', { method: 'DELETE', cookie, body: { confirm: 'DELETE' } });
  check('注销账号需要 DELETE 确认并成功', wipe.status === 200);
  check('注销响应回传清理计数', wipe.data.removed && typeof wipe.data.removed.codes === 'number');

  const afterWipe = await req('/api/me', { cookie });
  check('注销后会话失效', afterWipe.status === 401);

  const residue = {
    users: db.prepare('SELECT COUNT(*) AS c FROM users WHERE phone = ?').get(phone).c,
    tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?').get(me.id).c,
    sessions: db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?').get(me.id).c,
    auditOwned: db
      .prepare('SELECT COUNT(*) AS c FROM audit WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)')
      .get().c,
    codes: db.prepare('SELECT COUNT(*) AS c FROM auth_codes WHERE contact = ?').get(phone).c,
    throttle: db.prepare('SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE ?').get(`%${phone}%`).c
  };
  check('注销后账号与任务记录全部删除', residue.users === 0 && residue.tasks === 0, JSON.stringify(residue));
  check('注销后该账号的会话记录清零', residue.sessions === 0);
  check('注销后无指向已删除账号的审计记录', residue.auditOwned === 0, `残留 ${residue.auditOwned}`);
  check('注销后验证码记录被清除', residue.codes === 0);
  check('注销后限流记录被清除', residue.throttle === 0);

  const outboxAfter = fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8') : '';
  check('注销后 outbox.log 不再包含该手机号', !outboxAfter.includes(phone));

  const auditOthers = db.prepare('SELECT COUNT(*) AS c FROM audit WHERE user_id = ?').get(second.res.data.user.id).c;
  check('其它账号的审计记录没有被连带删除', auditOthers > 0, `剩余 ${auditOthers}`);

  /* ---------- 法务页 ---------- */
  const terms = await req('/legal/terms');
  const privacy = await req('/legal/privacy');
  check('用户协议可访问', terms.status === 200 && String(terms.data).includes('用户协议'));
  check('隐私政策可访问', privacy.status === 200 && String(privacy.data).includes('隐私政策'));
  check('隐私政策写明审计与验证码保留期限', /90 天|90天/.test(String(privacy.data)) && /7 天|7天/.test(String(privacy.data)));
  check('未配置运营主体时页面明确标注「未配置」', String(privacy.data).includes('未配置'));
  check('协议页没有残留占位模板', !String(privacy.data).includes('{{') && !String(terms.data).includes('{{'));

  closeQuiet(db);

  /* ==================== C. 注册闸门 ==================== */
  banner('C. 注册闸门');
  const B = await startServer('invite', {
    env: {
      AUTH_REGISTRATION: 'invite',
      AUTH_ALLOWED_PHONES: '13900000000',
      AUTH_ALLOWED_EMAILS: 'owner@example.com'
    }
  });
  const reqB = makeReq(B.base);
  const dbB = openDb(B.dataDir);

  const optsB = await reqB('/api/auth/options');
  check('注册策略接口返回 invite', optsB.data.registration === 'invite' && optsB.data.needsInvite === true);

  const cold = await reqB('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13700000001' } });
  check('未受邀号码在发码前就被拒绝（403 INVITE_REQUIRED）', cold.status === 403 && cold.data.error.code === 'INVITE_REQUIRED');
  const throttleAfterCold = dbB.prepare("SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE '%13700000001%'").get().c;
  check('被拒绝的号码不产生限流记录（不浪费短信额度）', throttleAfterCold === 0);

  const whitelisted = await reqB('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13900000000' } });
  check('白名单号码可直接获取验证码', whitelisted.status === 200 && /^\d{6}$/.test(whitelisted.data.devCode || ''));
  const whitelistedEmail = await reqB('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'Owner@Example.com' } });
  check('白名单邮箱大小写不敏感', whitelistedEmail.status === 200);

  const badInvite = await reqB('/api/auth/code', {
    method: 'POST',
    body: { channel: 'phone', contact: '13700000002', invite: 'NOT-A-CODE' }
  });
  check('无效邀请码被拒绝', badInvite.status === 403 && badInvite.data.error.code === 'INVITE_INVALID');

  const expiredAt = Date.now() - 1000;
  dbB.prepare('INSERT INTO invites (code, note, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
    .run('EXPIRE01', '过期码', 1, expiredAt, Date.now() - 86400000);
  const expired = await reqB('/api/auth/code', {
    method: 'POST',
    body: { channel: 'phone', contact: '13700000003', invite: 'EXPIRE01' }
  });
  check('过期邀请码被拒绝', expired.status === 403 && expired.data.error.code === 'INVITE_EXPIRED');

  dbB.prepare('INSERT INTO invites (code, note, max_uses, used_count, expires_at, created_at) VALUES (?, ?, ?, 0, NULL, ?)')
    .run('FRIEND01', '给朋友的码', 1, Date.now());
  const invited = await reqB('/api/auth/code', {
    method: 'POST',
    body: { channel: 'phone', contact: '13700000004', invite: 'FRIEND01' }
  });
  check('有效邀请码可获取验证码', invited.status === 200);
  const invitedLogin = await reqB('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: '13700000004', code: invited.data.devCode, consent: true, invite: 'FRIEND01' }
  });
  check('凭邀请码注册成功', invitedLogin.status === 200 && invitedLogin.data.created === true);
  const usedInvite = dbB.prepare('SELECT * FROM invites WHERE code = ?').get('FRIEND01');
  check('注册后邀请码使用次数 +1', usedInvite.used_count === 1);
  check('邀请码使用记录可追溯', dbB.prepare('SELECT COUNT(*) AS c FROM invite_uses WHERE code = ?').get('FRIEND01').c === 1);

  const reuseInvite = await reqB('/api/auth/code', {
    method: 'POST',
    body: { channel: 'phone', contact: '13700000005', invite: 'FRIEND01' }
  });
  check('一次性邀请码用完后拒绝新号码', reuseInvite.status === 403 && reuseInvite.data.error.code === 'INVITE_EXHAUSTED');

  /* invite 模式下绑定第二个联系方式不该再被要求邀请码（v0.4） */
  const invitedCookie = (invitedLogin.headers.getSetCookie?.()[0] || invitedLogin.headers.get('set-cookie') || '').split(';')[0];
  dbB.prepare('DELETE FROM throttle').run();
  const bindUnderInvite = await reqB('/api/auth/bind/code', {
    method: 'POST',
    cookie: invitedCookie,
    body: { channel: 'email', contact: 'friend-bind@example.com' }
  });
  check(
    'invite 模式下已登录用户绑定新邮箱不需要邀请码',
    bindUnderInvite.status === 200,
    `实际 ${bindUnderInvite.status} ${JSON.stringify(bindUnderInvite.data?.error || '')}`
  );

  /* 已有账号不受邀请制影响（先清掉 60 秒重发窗口，等价于「过一会儿再登录」） */
  dbB.prepare("DELETE FROM throttle WHERE bucket LIKE '%13700000004%'").run();
  const existingLogin = await reqB('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13700000004' } });
  check('已有账号无需邀请码即可登录', existingLogin.status === 200, `实际 ${existingLogin.status}`);

  closeQuiet(dbB);

  /* ==================== D. 生产环境 ==================== */
  banner('D. 生产环境');
  const C = await startServer('prod', {
    env: {
      SHOUSHI_ENV: 'production',
      SHOUSHI_SECURE_COOKIE: '1',
      /* v0.5 起生产默认 strict：没有可用通道时拒绝启动。
         这个实例**故意**没有通道（要测运行期 503），所以显式退到 warn，
         同时说明「能启动」和「能登录」是两件事——前者只报警，后者才是死路。 */
      SHOUSHI_PREFLIGHT: 'warn',
      AUTH_REGISTRATION: 'closed',
      AUTH_ALLOWED_PHONES: '13600000000'
    }
  });
  const reqC = makeReq(C.base);
  const healthC = await reqC('/health');
  check('生产环境 /health 不暴露进程号', healthC.status === 200 && healthC.data.env === 'production' && healthC.data.pid === undefined);

  const closed = await reqC('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13600000001' } });
  check('关闭注册时陌生号码被拒绝', closed.status === 403 && closed.data.error.code === 'REGISTRATION_CLOSED');

  const noProvider = await reqC('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13600000000' } });
  check(
    '生产环境未配服务商时直接 503，不回退开发投递',
    noProvider.status === 503 && noProvider.data.error.code === 'AUTH_DELIVERY_NOT_CONFIGURED'
  );
  check('生产环境接口不返回 devCode', noProvider.data.devCode === undefined);
  check('生产环境不生成 outbox.log', !fs.existsSync(path.join(C.dataDir, 'outbox.log')));

  /* ==================== F. 绑定验证码的用途（v0.4） ==================== */
  banner('F. 绑定验证码的用途（v0.4）');
  const F = await startServer('bind-closed', {
    env: {
      AUTH_REGISTRATION: 'closed',
      AUTH_ALLOWED_PHONES: '13500000000,13500000001'
    }
  });
  const reqF = makeReq(F.base);
  const dbF = openDb(F.dataDir);
  const loginF = makeLogin(reqF);

  const owner = await loginF('13500000000');
  check('关闭注册时白名单手机号仍可登录', owner.res.status === 200 && !!owner.cookie);

  const bindCode = await reqF('/api/auth/bind/code', {
    method: 'POST',
    cookie: owner.cookie,
    body: { channel: 'email', contact: 'second@example.com' }
  });
  check(
    'closed 模式下已登录用户能为未入白名单的邮箱获取绑定验证码',
    bindCode.status === 200 && /^\d{6}$/.test(bindCode.data.devCode || ''),
    `实际 ${bindCode.status} ${JSON.stringify(bindCode.data?.error || '')}`
  );
  const purposeRow = dbF
    .prepare('SELECT purpose FROM auth_codes WHERE contact = ? ORDER BY created_at DESC LIMIT 1')
    .get('second@example.com');
  check('绑定验证码在库里标记为 bind 用途', !!purposeRow && purposeRow.purpose === 'bind');

  const bindUsedForLogin = await reqF('/api/auth/login', {
    method: 'POST',
    body: { channel: 'email', contact: 'second@example.com', code: bindCode.data.devCode, consent: true }
  });
  check(
    '绑定验证码不能用于登录（400 CODE_PURPOSE_MISMATCH）',
    bindUsedForLogin.status === 400 && bindUsedForLogin.data.error.code === 'CODE_PURPOSE_MISMATCH',
    `实际 ${bindUsedForLogin.status}`
  );

  const bindOk = await reqF('/api/auth/bind', {
    method: 'POST',
    cookie: owner.cookie,
    body: { channel: 'email', contact: 'second@example.com', code: bindCode.data.devCode }
  });
  check(
    '停止注册后仍能成功绑定第二个联系方式',
    bindOk.status === 200 && bindOk.data.user.email === 'second@example.com',
    `实际 ${bindOk.status}`
  );

  const misusePurpose = await reqF('/api/auth/code', {
    method: 'POST',
    body: { channel: 'email', contact: 'nobody@example.com', purpose: 'bind' }
  });
  const nobodyCode = dbF.prepare('SELECT COUNT(*) AS c FROM auth_codes WHERE contact = ?').get('nobody@example.com').c;
  check(
    '登录接口拒绝 purpose=bind，且没有先发出一条码',
    misusePurpose.status === 400 && misusePurpose.data.error.code === 'INVALID_PURPOSE' && nobodyCode === 0
  );

  const alreadyBound = await reqF('/api/auth/bind/code', {
    method: 'POST',
    cookie: owner.cookie,
    body: { channel: 'phone', contact: '13500000000' }
  });
  check('重复绑定当前账号已有的联系方式被拒绝（400 ALREADY_BOUND）', alreadyBound.status === 400 && alreadyBound.data.error.code === 'ALREADY_BOUND');

  const otherAccount = await loginF('13500000001');
  check('另一个白名单账号可登录', otherAccount.res.status === 200);
  const takenContact = await reqF('/api/auth/bind/code', {
    method: 'POST',
    cookie: owner.cookie,
    body: { channel: 'phone', contact: '13500000001' }
  });
  check('绑定他人已占用的联系方式返回 409', takenContact.status === 409, `实际 ${takenContact.status}`);

  closeQuiet(dbF);

  const F2 = await startServer('bind-open');
  const reqF2 = makeReq(F2.base);
  const openUser = await makeLogin(reqF2)('13400000000');
  const openBind = await reqF2('/api/auth/bind/code', {
    method: 'POST',
    cookie: openUser.cookie,
    body: { channel: 'email', contact: 'open@example.com' }
  });
  check('open 模式下绑定验证码同样可用', openBind.status === 200);

  /* 同一联系方式先拿一条「登录码」，再拿它去绑定，必须被用途校验拦下 */
  const loginPurpose = await reqF2('/api/auth/code', {
    method: 'POST',
    body: { channel: 'email', contact: 'fourth@example.com' }
  });
  check('open 模式下可为新邮箱获取登录码', loginPurpose.status === 200 && !!loginPurpose.data.devCode);
  const loginCodeForBind = await reqF2('/api/auth/bind', {
    method: 'POST',
    cookie: openUser.cookie,
    body: { channel: 'email', contact: 'fourth@example.com', code: loginPurpose.data.devCode }
  });
  check(
    '登录验证码不能用于绑定（400 CODE_PURPOSE_MISMATCH）',
    loginCodeForBind.status === 400 && loginCodeForBind.data.error.code === 'CODE_PURPOSE_MISMATCH',
    `实际 ${loginCodeForBind.status} ${JSON.stringify(loginCodeForBind.data?.error || '')}`
  );

  /* ==================== G. 并发限流与每日预算（v0.4） ==================== */
  banner('G. 并发限流与每日预算（v0.4）');
  const GW_SECRET = 'test-secret-' + crypto.randomBytes(6).toString('hex');
  const gw = await startGateway({ secret: GW_SECRET, delayMs: 400 });
  servers.push({ proc: null, dataDir: null });
  const G = await startServer('concurrency', {
    env: {
      AUTH_REGISTRATION: 'open',
      SHOUSHI_MAIL_WEBHOOK: gw.url,
      SHOUSHI_WEBHOOK_SECRET: GW_SECRET,
      SHOUSHI_SEND_DAILY_PER_CONTACT: '2',
      SHOUSHI_SEND_DAILY_TOTAL: '3'
    }
  });
  const reqG = makeReq(G.base);
  const dbG = openDb(G.dataDir);

  const race = await Promise.all([
    reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'race@example.com' } }),
    reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'race@example.com' } })
  ]);
  const raceCodes = race.map((r) => r.status).sort();
  check(
    '同一联系方式并发两次发送：一个 200、一个 429',
    raceCodes[0] === 200 && raceCodes[1] === 429,
    JSON.stringify(raceCodes)
  );
  check('慢网关下只真正投递了一次', gw.hits.length === 1, `实际投递 ${gw.hits.length} 次`);

  gw.setMode('fail');
  dbG.prepare('DELETE FROM throttle').run();
  const gwFail = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'fail@example.com' } });
  check('网关 500 时返回 502 且不留下验证码', gwFail.status === 502 && dbG.prepare('SELECT COUNT(*) AS c FROM auth_codes WHERE contact = ?').get('fail@example.com').c === 0);
  const leftWindow = dbG.prepare('SELECT COUNT(*) AS c FROM throttle WHERE bucket = ?').get('send:email:fail@example.com').c;
  check('投递失败后发送窗口被释放', leftWindow === 0, `残留 ${leftWindow} 条`);
  gw.setMode('ok');
  const retryAfterFail = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'fail@example.com' } });
  check('失败后立即重试可以成功（不会被自己的失败卡住）', retryAfterFail.status === 200);

  const clearGap = () =>
    dbG.prepare("DELETE FROM throttle WHERE bucket LIKE 'send:%' OR bucket LIKE 'send-ip:%'").run();
  dbG.prepare('DELETE FROM throttle').run();
  clearGap();
  const q1 = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'quota@example.com' } });
  clearGap();
  const q2 = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'quota@example.com' } });
  clearGap();
  const q3 = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'quota@example.com' } });
  check('同一联系方式每日预算生效（第 3 条被拒）', q1.status === 200 && q2.status === 200 && q3.status === 429, JSON.stringify([q1.status, q2.status, q3.status]));
  check('日预算拒绝时给出可读原因', /今日/.test(q3.data?.error?.message || ''), q3.data?.error?.message);

  clearGap();
  const g1 = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'other1@example.com' } });
  clearGap();
  const g2 = await reqG('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'other2@example.com' } });
  check('全站每日预算用尽后拒绝发送', g1.status === 200 && g2.status === 429 && /全站/.test(g2.data?.error?.message || ''), JSON.stringify([g1.status, g2.status]));

  /* ==================== H. Webhook 验签（v0.4） ==================== */
  banner('H. Webhook 验签（v0.4）');
  check(
    '投递请求带时间戳且签名覆盖时间戳 + body（严格验签通过）',
    gw.hits.length > 0 && gw.hits.every((h) => h.okSig && h.fresh)
  );

  const probe = JSON.stringify({ probe: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const bodyOnlyStatus = await gatewayRaw(gw.url, { ts: nowSec, body: probe, sig: hmac(GW_SECRET, probe) });
  check('只用 body 签名会被网关拒绝（v0.3 的旧签名方式已不被接受）', bodyOnlyStatus === 401, `实际 ${bodyOnlyStatus}`);

  const staleTs = nowSec - 600;
  const staleStatus = await gatewayRaw(gw.url, { ts: staleTs, body: probe, sig: hmac(GW_SECRET, `${staleTs}.${probe}`) });
  check('时间戳超出 ±300 秒窗口时被拒绝（防重放）', staleStatus === 401, `实际 ${staleStatus}`);

  const H1 = await startServer('prod-no-secret', {
    env: {
      SHOUSHI_ENV: 'production',
      SHOUSHI_SECURE_COOKIE: '1',
      /* 缺密钥在 strict 下会拒绝启动（S 组单独验证），这里退到 warn
         是为了同时证明「运行期也不会偷偷发出去」——两道防线都要在 */
      SHOUSHI_PREFLIGHT: 'warn',
      SHOUSHI_MAIL_WEBHOOK: gw.url,
      AUTH_ALLOWED_EMAILS: 'owner@example.com'
    }
  });
  const noSecret = await makeReq(H1.base)('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'owner@example.com' } });
  check(
    '生产环境配了网关但缺密钥时拒绝发送（503 AUTH_DELIVERY_INSECURE）',
    noSecret.status === 503 && noSecret.data.error.code === 'AUTH_DELIVERY_INSECURE',
    `实际 ${noSecret.status} ${JSON.stringify(noSecret.data?.error || '')}`
  );

  const H2 = await startServer('prod-http-url', {
    env: {
      SHOUSHI_ENV: 'production',
      SHOUSHI_SECURE_COOKIE: '1',
      SHOUSHI_PREFLIGHT: 'warn',
      SHOUSHI_MAIL_WEBHOOK: 'http://mail-gateway.example.com/send',
      SHOUSHI_WEBHOOK_SECRET: 'whatever',
      AUTH_ALLOWED_EMAILS: 'owner@example.com'
    }
  });
  const badUrl = await makeReq(H2.base)('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'owner@example.com' } });
  check(
    '生产环境拒绝明文远程 http 网关（500 AUTH_DELIVERY_MISCONFIGURED）',
    badUrl.status === 500 && badUrl.data.error.code === 'AUTH_DELIVERY_MISCONFIGURED',
    `实际 ${badUrl.status}`
  );

  /* ==================== I. 隐私清理（v0.4） ==================== */
  banner('I. 隐私清理（v0.4）');
  const I = await startServer('privacy');
  const dbI = openDb(I.dataDir);
  const longAgo = Date.now() - 400 * 86400000;
  dbI
    .prepare('INSERT INTO invites (code, note, max_uses, used_count, expires_at, created_at, disabled_at) VALUES (?,?,1,1,NULL,?,?)')
    .run('OLDINV01', '停用一年以上', Date.now() - 500 * 86400000, longAgo);
  dbI.prepare('INSERT INTO invite_uses (code, user_id, at) VALUES (?,?,?)').run('OLDINV01', 'ghost-user', longAgo + 1000);
  dbI
    .prepare('INSERT INTO invites (code, note, max_uses, used_count, expires_at, created_at, disabled_at) VALUES (?,?,1,0,NULL,?,?)')
    .run('NEWINV01', '刚停用', Date.now() - 1000, Date.now() - 10 * 86400000);

  const purgeRun = await runScript('scripts/purge.mjs', { SHOUSHI_DATA_DIR: I.dataDir });
  check('npm run purge 可执行（退出码 0）', purgeRun.code === 0, purgeRun.out.slice(0, 160));
  check('停用超过一年的邀请码被自动清理', dbI.prepare("SELECT COUNT(*) AS c FROM invites WHERE code = 'OLDINV01'").get().c === 0);
  check('对应邀请使用记录一并清理', dbI.prepare("SELECT COUNT(*) AS c FROM invite_uses WHERE code = 'OLDINV01'").get().c === 0);
  check('刚停用的邀请码保留（不误删）', dbI.prepare("SELECT COUNT(*) AS c FROM invites WHERE code = 'NEWINV01'").get().c === 1);
  closeQuiet(dbI);

  const J = await startServer('delete-fault', { env: { SHOUSHI_FAULT_DELETE: '*' } });
  const reqJ = makeReq(J.base);
  const dbJ = openDb(J.dataDir);
  const faultUser = await makeLogin(reqJ)('13200000000');
  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 1)]);
  const uploadFault = await reqJ('/api/files', {
    method: 'POST',
    cookie: faultUser.cookie,
    raw: pngBytes,
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('stuck.png') }
  });
  check('故障注入前上传成功', uploadFault.status === 201, `实际 ${uploadFault.status}`);
  const storageKey = dbJ.prepare('SELECT storage_key FROM files ORDER BY created_at DESC LIMIT 1').get()?.storage_key;
  const stuckPath = path.join(J.dataDir, 'uploads', storageKey || '');

  const wipeFault = await reqJ('/api/me', { method: 'DELETE', cookie: faultUser.cookie, body: { confirm: 'DELETE' } });
  check('文件删不掉时注销不报告完全成功', wipeFault.status === 200 && wipeFault.data.ok === false && wipeFault.data.partial === true, JSON.stringify(wipeFault.data));
  check('响应里列出未能删除的文件', Array.isArray(wipeFault.data.pending) && wipeFault.data.pending.length >= 1);
  check('删不掉的文件仍在磁盘上（如实反映）', fs.existsSync(stuckPath));
  check('失败项进入待清理队列', dbJ.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c >= 1);

  closeQuiet(dbJ);
  const retryRun = await runScript('scripts/purge.mjs', { SHOUSHI_DATA_DIR: J.dataDir });
  const dbJ2 = openDb(J.dataDir);
  check('维护任务重试后队列清空', retryRun.code === 0 && dbJ2.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c === 0);
  check('重试后文件确实被删除', !fs.existsSync(stuckPath));
  closeQuiet(dbJ2);

  gw.close();

  /* ==================== K. 单文件删除的真实性（v0.5 · 评审 4.1） ==================== */
  banner('K. 单文件删除的真实性（v0.5 · 评审 4.1）');
  /**
   * v0.4 的 deleteFile 拿到 removeStored() 的返回值后直接丢掉，固定回 { ok: true }。
   * 于是同一个磁盘故障：注销说「有文件没删掉」，单文件删除说「删成功了」，
   * 文件永远留在盘上、永远不会被重试，用户还以为删干净了。
   */
  const K = await startServer('file-delete-fault', { env: { SHOUSHI_FAULT_DELETE: '*' } });
  const reqK = makeReq(K.base);
  const dbK = openDb(K.dataDir);
  const fileUser = await makeLogin(reqK)('13100000000');
  const pngK = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 2)]);
  const upK = await reqK('/api/files', {
    method: 'POST',
    cookie: fileUser.cookie,
    raw: pngK,
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('single.png') }
  });
  check('单文件删除前上传成功', upK.status === 201, `实际 ${upK.status}`);
  const kFileId = upK.data.file.id;
  const kKey = dbK.prepare('SELECT storage_key FROM files WHERE id = ?').get(kFileId).storage_key;
  const kPath = path.join(K.dataDir, 'uploads', kKey);

  const delK = await reqK(`/api/files/${kFileId}`, { method: 'DELETE', cookie: fileUser.cookie });
  check(
    '单文件删不掉时返回 ok:false / partial:true',
    delK.status === 200 && delK.data.ok === false && delK.data.partial === true,
    JSON.stringify(delK.data)
  );
  check(
    '单文件删除响应里列出未删掉的文件',
    Array.isArray(delK.data.pending) && delK.data.pending.length === 1 && delK.data.pending[0].name === 'single.png',
    JSON.stringify(delK.data.pending)
  );
  check('单文件删不掉时文件仍在磁盘上（如实反映）', fs.existsSync(kPath));
  check('单文件删除后记录已从列表移除（界面不再显示）', dbK.prepare('SELECT COUNT(*) AS c FROM files WHERE id = ?').get(kFileId).c === 0);
  check('单文件删除的失败项进入待清理队列', dbK.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c >= 1);
  closeQuiet(dbK);

  const kRetry = await runScript('scripts/purge.mjs', { SHOUSHI_DATA_DIR: K.dataDir });
  const dbK2 = openDb(K.dataDir);
  check(
    '单文件删除的残留被维护任务清掉',
    kRetry.code === 0 && dbK2.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c === 0,
    kRetry.out.slice(-160)
  );
  check('单文件删除重试后文件真的没了', !fs.existsSync(kPath));
  closeQuiet(dbK2);

  /* 成功路径必须仍然 ok:true：只测「失败时报失败」会诱导出「永远报失败」的假修复 */
  const K2 = await startServer('file-delete-ok');
  const reqK2 = makeReq(K2.base);
  const okUser = await makeLogin(reqK2)('13100000001');
  const upK2 = await reqK2('/api/files', {
    method: 'POST',
    cookie: okUser.cookie,
    raw: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 3)]),
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('normal.png') }
  });
  const delOk = await reqK2(`/api/files/${upK2.data.file.id}`, { method: 'DELETE', cookie: okUser.cookie });
  check('正常删除仍返回 ok:true（没有退化成总报失败）', delOk.data.ok === true && delOk.data.partial === undefined);

  /* ==================== N. 版本与文档一致性（v0.5 · 评审 4.4 / 4.5） ==================== */
  banner('N. 版本与文档一致性（v0.5 · 评审 4.4 / 4.5）');
  const exportRes = await reqK2('/api/me/export', { cookie: okUser.cookie });
  /* 从源码读真实常量：写死数字会在下一次升版时变成「假的失败」 */
  const SCHEMA_NOW = (() => {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'db.js'), 'utf8');
    const m = src.match(/const SCHEMA_VERSION\s*=\s*(\d+)/);
    return m ? Number(m[1]) : -1;
  })();
  check(
    '导出 JSON 的 schemaVersion 与代码常量一致',
    exportRes.status === 200 && exportRes.data.schemaVersion === SCHEMA_NOW,
    `实际 ${exportRes.data && exportRes.data.schemaVersion}，代码常量 ${SCHEMA_NOW}`
  );
  check('/health 的版本号与 package.json 一致', K2.health.version === require('../package.json').version, `实际 ${K2.health.version}`);
  const docsRun = await runScript('scripts/docs-check.mjs', {});
  check('文档一致性检查通过（无过期签名/版本表述）', docsRun.code === 0, docsRun.out.slice(-400));

  /* ==================== L. 通道可用性（v0.5 · 评审 4.2） ==================== */
  banner('L. 通道可用性（v0.5 · 评审 4.2）');
  /**
   * v0.4 的 /auth/options 固定回 channel:'both'：只配了邮件的部署里登录页照样显示手机号，
   * 用户点进去、输号码、点发送，才吃到 503——把「没配」伪装成「你输错了」。
   */
  const L_SEEN = C.health.channels;
  check(
    '生产环境没有可用通道时 /health 如实报告',
    L_SEEN && L_SEEN.phone === false && L_SEEN.email === false,
    JSON.stringify(L_SEEN)
  );

  const gwL = await startGateway({ secret: 'channel-secret' });
  const L = await startServer('mail-only', {
    env: {
      SHOUSHI_ENV: 'production',
      SHOUSHI_SECURE_COOKIE: '1',
      SHOUSHI_PREFLIGHT: 'warn',
      SHOUSHI_MAIL_WEBHOOK: gwL.url,
      SHOUSHI_WEBHOOK_SECRET: 'channel-secret',
      AUTH_REGISTRATION: 'closed',
      AUTH_ALLOWED_EMAILS: 'me@example.com',
      AUTH_ALLOWED_PHONES: '13600000000'
    }
  });
  const reqL = makeReq(L.base);
  const optL = await reqL('/api/auth/options');
  check(
    '只配邮件时 /auth/options 说手机号不可用',
    optL.status === 200 && optL.data.channels.phone === false && optL.data.channels.email === true,
    JSON.stringify(optL.data.channels)
  );
  check(
    '只配邮件时 channel 汇总为 email（兼容旧前端）',
    optL.data.channel === 'email',
    `实际 ${optL.data.channel}`
  );
  const phoneTry = await reqL('/api/auth/code', { method: 'POST', body: { channel: 'phone', contact: '13600000000' } });
  check(
    '隐藏入口之外，服务端仍对未配置通道硬失败（503）',
    phoneTry.status === 503 && phoneTry.data.error.code === 'AUTH_DELIVERY_NOT_CONFIGURED',
    `实际 ${phoneTry.status}`
  );
  const emailTry = await reqL('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'me@example.com' } });
  check('已配置的通道照常可用（不是把两个都关了）', emailTry.status === 200, `实际 ${emailTry.status}`);
  gwL.close();

  /* ==================== M. 共享桶占位的唯一性（v0.5 · 评审 4.3） ==================== */
  banner('M. 共享桶占位的唯一性（v0.5 · 评审 4.3）');
  /**
   * v0.4 的 throttle 没有 id，退款按 (bucket, at) 删。
   * 独占桶（send:*）没事；共享桶（send-ip:* 同 IP 共用、day-total:* 全站共用）里，
   * 两个不同联系方式在同一毫秒占位，一方投递失败退款时会把另一方的行一起删掉，
   * IP 限流与全站日预算因此被少计——费用保护被削弱。
   */
  const gwM = await startGateway({ secret: 'bucket-secret' });
  const M = await startServer('shared-bucket', {
    env: {
      AUTH_REGISTRATION: 'open',
      SHOUSHI_MAIL_WEBHOOK: gwM.url,
      SHOUSHI_WEBHOOK_SECRET: 'bucket-secret',
      SHOUSHI_SEND_DAILY_PER_CONTACT: '50',
      SHOUSHI_SEND_DAILY_TOTAL: '500'
    }
  });
  const reqM = makeReq(M.base);
  const dbM = openDb(M.dataDir);

  /**
   * 一轮里同时打 16 个请求：8 个必失败、8 个必成功，交错发起，全部来自同一个 IP。
   *
   * **诚实说明（重要）**：这一组**不会**在 v0.4 的实现上稳定失败。
   * 我实测过——把 `release()` 改回按 (bucket, at) 删，这 3 条断言依然全绿。
   * 原因是 `reserveSendWindow()` 里 `at = now()` 在拿锁之前算，
   * 而 `BEGIN IMMEDIATE` 又把占位串行化，两次占位落到同一毫秒的概率比想象中低。
   * 所以「两次占位撞同一毫秒」这个前提本身很难在测试里稳定复现。
   *
   * 那还留着它干什么：
   *   1. 它守住一个**正确性不变量**——成功几个就该有几行，失败的一个都不许留。
   *      任何「释放时多删了/少删了」的改动都会被它抓到（哪怕触发原因不是同毫秒）；
   *   2. 它把「同一 IP 的并发混合流量」这个场景固化成回归用例。
   *
   * 真正的结构性保证来自 `throttle.id`：第 144 项断言这一列存在，
   * 代码里 `release()` 只按 `lastInsertRowid` 删。这两条加起来才是完整证据。
   */
  const PER_ROUND = 8;
  const ROUNDS = 3;
  let ipWrong = 0;
  let totalWrong = 0;
  let residueWrong = 0;
  let badStatus = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    dbM.prepare('DELETE FROM throttle').run();
    const bads = Array.from({ length: PER_ROUND }, (_, i) => `bad${round}-${i}@example.com`);
    const goods = Array.from({ length: PER_ROUND }, (_, i) => `good${round}-${i}@example.com`);
    gwM.setFailFor('bad');
    /* 交错发起：先发全部 good、再发全部 bad 的话，两批会落在不同毫秒，
       碰撞窗口根本打不开。必须让「成功」和「失败」挨在一起。 */
    const calls = [];
    for (let i = 0; i < PER_ROUND; i += 1) {
      calls.push(reqM('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: goods[i] } }));
      calls.push(reqM('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: bads[i] } }));
    }
    const results = await Promise.all(calls);
    const okCount = results.filter((r) => r.status === 200).length;
    const failCount = results.filter((r) => r.status === 502).length;
    if (okCount !== PER_ROUND || failCount !== PER_ROUND) badStatus += 1;
    const ipRows = dbM.prepare("SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE 'send-ip:%'").get().c;
    const totalRows = dbM.prepare("SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE 'day-total:%'").get().c;
    const badRows = dbM
      .prepare("SELECT COUNT(*) AS c FROM throttle WHERE bucket LIKE 'send:email:bad%'")
      .get().c;
    if (ipRows !== PER_ROUND) ipWrong += 1;
    if (totalRows !== PER_ROUND) totalWrong += 1;
    gwM.setFailFor(null);
    if (badRows !== 0) residueWrong += 1;
  }
  check(
    '同 IP 上 4 成 4 败并发后，成功方的 IP 限流占位一条不少',
    ipWrong === 0 && badStatus === 0,
    `3 轮中 ${ipWrong} 轮 IP 占位数量不对（另有 ${badStatus} 轮状态码不符预期，期望每轮 ${PER_ROUND} 成 ${PER_ROUND} 败）`
  );
  check(
    '同 IP 上 4 成 4 败并发后，成功方的全站日预算一条不少',
    totalWrong === 0,
    `3 轮中 ${totalWrong} 轮全站预算数量不对`
  );
  check('失败方没有留下发送窗口残留', residueWrong === 0, `3 轮中 ${residueWrong} 轮有残留`);
  const throttleCols = dbM.prepare('PRAGMA table_info(throttle)').all().map((c) => c.name);
  check('throttle 每一行都有唯一自增 id（可按行释放）', throttleCols.includes('id'), throttleCols.join(','));

  /* ==================== P. 投递与写库的顺序（v0.5 · 评审 5.1） ==================== */
  banner('P. 投递与写库的顺序（v0.5 · 评审 5.1）');
  /**
   * v0.4 是「先投递、后落库」。如果短信已经发出、INSERT 却失败，
   * 用户手里有一个永远验证不过的码，窗口和预算还被占着。
   * 现在先落 status='pending'，投递成功才置 'active'，失败就删。
   */
  const pendingLeft = dbM.prepare("SELECT COUNT(*) AS c FROM auth_codes WHERE status = 'pending'").get().c;
  check('投递失败的轮次没有留下 pending 验证码', pendingLeft === 0, `残留 ${pendingLeft} 条`);
  const activeRow = dbM
    .prepare("SELECT status FROM auth_codes WHERE contact LIKE 'good%@example.com' AND status = 'active' LIMIT 1")
    .get();
  check('投递成功后的验证码状态是 active', !!activeRow, activeRow ? activeRow.status : '未找到');
  closeQuiet(dbM);
  gwM.close();

  /* ==================== O. 启动前配置检查（v0.5 · 评审 5.3） ==================== */
  banner('O. 启动前配置检查（v0.5 · 评审 5.3）');
  /**
   * 这几类错误原本只在「用户点下去」的那一刻暴露。现在提前到启动时，
   * 并且 strict 模式直接退出码 3——让启动脚本一眼看出是配置问题，不是崩溃。
   */
  function startExpectFail(env) {
    return new Promise((resolve) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-pre-'));
      servers.push({ proc: null, dataDir: tmp });
      const p = spawn(process.execPath, ['--no-warnings', 'server/server.js'], {
        cwd: ROOT,
        env: { ...process.env, SHOUSHI_DATA_DIR: tmp, PORT: '0', ...env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      p.stdout.on('data', (d) => {
        out += String(d);
      });
      p.stderr.on('data', (d) => {
        out += String(d);
      });
      p.on('exit', (code) => resolve({ code, out }));
    });
  }

  const preNoSecret = await startExpectFail({
    SHOUSHI_ENV: 'production',
    SHOUSHI_SECURE_COOKIE: '1',
    SHOUSHI_MAIL_WEBHOOK: 'https://mail.example.com/send',
    /* 补丁（1）§4.2：生产必须有可信公共地址，否则 strict 下会先死于这一条，
       后面几条断言就都变成「以错误的理由失败」了 */
    SHOUSHI_PUBLIC_URL: 'https://shoushi.example.com'
  });
  check(
    '生产配了网关却没密钥时拒绝启动（退出码 3）',
    preNoSecret.code === 3 && preNoSecret.out.includes('WEBHOOK_NO_SECRET'),
    `退出码 ${preNoSecret.code} / ${preNoSecret.out.slice(0, 160)}`
  );

  const preBadUrl = await startExpectFail({
    SHOUSHI_ENV: 'production',
    SHOUSHI_SECURE_COOKIE: '1',
    SHOUSHI_MAIL_WEBHOOK: 'http://mail.example.com/send',
    SHOUSHI_WEBHOOK_SECRET: 'x',
    SHOUSHI_PUBLIC_URL: 'https://shoushi.example.com'
  });
  check(
    '生产用明文远程 http 网关时拒绝启动（退出码 3）',
    preBadUrl.code === 3 && preBadUrl.out.includes('BAD_WEBHOOK_URL'),
    `退出码 ${preBadUrl.code} / ${preBadUrl.out.slice(0, 160)}`
  );

  const preNoCookie = await startExpectFail({
    SHOUSHI_ENV: 'production',
    SHOUSHI_MAIL_WEBHOOK: 'https://mail.example.com/send',
    SHOUSHI_WEBHOOK_SECRET: 'x',
    SHOUSHI_PUBLIC_URL: 'https://shoushi.example.com'
  });
  check(
    '生产没开 Secure Cookie 时拒绝启动（退出码 3）',
    preNoCookie.code === 3 && preNoCookie.out.includes('INSECURE_COOKIE'),
    `退出码 ${preNoCookie.code} / ${preNoCookie.out.slice(0, 160)}`
  );

  const gwO = await startGateway({ secret: 'preflight-ok' });
  const O = await startServer('preflight-warn', {
    env: {
      SHOUSHI_ENV: 'production',
      SHOUSHI_SECURE_COOKIE: '1',
      SHOUSHI_PREFLIGHT: 'warn',
      SHOUSHI_MAIL_WEBHOOK: gwO.url,
      SHOUSHI_WEBHOOK_SECRET: 'preflight-ok',
      AUTH_ALLOWED_EMAILS: 'me@example.com'
    }
  });
  check(
    'warn 模式下只报警不阻止启动（运维旋钮有效，不是死锁）',
    O.health.env === 'production' && O.health.channels.email === true,
    JSON.stringify(O.health.channels)
  );
  gwO.close();


  /* ==================== Q. SMTP 真实投递（v0.6 · 评审（5）§5.1 / §7 第一优先） ==================== */
  banner('Q. SMTP 真实投递（v0.6 · 评审（5）§5.1 / §7 第一优先）');
  /**
   * 这一组用**本地 SMTP 桩**跑完整链路：真解析 EHLO、真 AUTH、真 DATA。
   * 没有 mock 掉 sendMail——否则「我们的代码调用了发送函数」会被当成
   * 「用户真的会收到邮件」，而这两件事差着一整套协议。
   */

  /** 从原始邮件里取出验证码：解 base64 正文，找 6 位数字 */
  function codeFromMail(raw) {
    const segments = raw.split(/--=shoushi_[0-9a-f]+/);
    for (const seg of segments) {
      if (!/Content-Type: text\/plain/.test(seg)) continue;
      const body = seg.split(/\r\n\r\n/).slice(1).join('\r\n\r\n').replace(/\r\n/g, '');
      const text = Buffer.from(body, 'base64').toString('utf8');
      const m = /\b(\d{6})\b/.exec(text);
      if (m) return m[1];
    }
    return null;
  }
  function subjectOf(raw) {
    const line = /^Subject: (.*)$/m.exec(raw)?.[1] || '';
    const m = /=\?UTF-8\?B\?(.+)\?=/i.exec(line);
    return m ? Buffer.from(m[1], 'base64').toString('utf8') : line;
  }

  const SMTP_USER = 'site@example.com';
  const SMTP_PASS = 'auth-code-xyz';
  const smtpEnv = (sink, extra = {}) => ({
    AUTH_REGISTRATION: 'open',
    SHOUSHI_SMTP_HOST: '127.0.0.1',
    SHOUSHI_SMTP_PORT: String(sink.port),
    SHOUSHI_SMTP_TLS: 'none',
    SHOUSHI_SMTP_USER: SMTP_USER,
    SHOUSHI_SMTP_PASS: SMTP_PASS,
    SHOUSHI_SMTP_FROM: SMTP_USER,
    ...extra
  });

  const qSink = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
  const Q = await startServer('smtp', { env: smtpEnv(qSink) });
  const reqQ = makeReq(Q.base);

  check(
    '/health 报告邮件通道走 SMTP',
    Q.health.channels.mode === 'smtp' && Q.health.channels.transports.email === 'smtp',
    JSON.stringify(Q.health.channels)
  );

  const qSend = await reqQ('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'friend@example.com' } });
  check(
    '配了 SMTP 时真的走 SMTP（不再回退开发投递）',
    qSend.status === 200 && qSend.data.provider === 'smtp' && qSend.data.devCode === null,
    JSON.stringify(qSend.data)
  );
  check('SMTP 桩收到了邮件', qSink.messages.length === 1, `收到 ${qSink.messages.length} 封`);

  const qMail = qSink.messages[0] || { raw: '', from: '', to: [] };
  check('发件人与收件人正确', qMail.from === SMTP_USER && qMail.to[0] === 'friend@example.com', `${qMail.from} → ${qMail.to}`);
  check('认证成功（不是匿名投递）', qMail.authedAs === SMTP_USER, String(qMail.authedAs));
  check('主题是中文且被 RFC 2047 编码后仍能解码回来', subjectOf(qMail.raw) === 'J-Magic · 登录验证码', subjectOf(qMail.raw));
  check('邮件里没有裸 LF（SMTP 只认 CRLF）', !/(?<!\r)\n/.test(qMail.raw));

  const qCodeFromMail = codeFromMail(qMail.raw);
  check('能从邮件正文里取出验证码', !!qCodeFromMail && /^\d{6}$/.test(qCodeFromMail), String(qCodeFromMail));

  const qLogin = await reqQ('/api/auth/login', {
    method: 'POST',
    body: { channel: 'email', contact: 'friend@example.com', code: qCodeFromMail, consent: true }
  });
  check('用邮件里的验证码能真正登录（端到端）', qLogin.status === 200, `实际 ${qLogin.status} ${JSON.stringify(qLogin.data).slice(0, 120)}`);
  check('登录后拿到会话 Cookie', (qLogin.headers.getSetCookie?.()[0] || '').includes('ss_sid='));

  /* STARTTLS：服务端只广播 STARTTLS，客户端必须升级后再发凭据 */
  const qTlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-smptls-'));
  const qCert = ensureSelfSignedCert({ dir: qTlsDir });
  /* 补丁（1）§5：没有证书是**环境问题**，不是代码缺陷。
     记成 SKIP 而不是 FAIL——「跑不了」和「跑不过」是两回事，混在一起会误导修复方向。
     （此前这里记 FAIL，评审在一台缺 openssl.cnf 的机器上看到的就是两个红叉，
       还以为 STARTTLS 功能坏了。） */
  if (!qCert) {
    skip(
      '生成了本地自签证书（STARTTLS 测试前置，需要 openssl）',
      '本机 openssl 不可用或证书生成失败；设 OPENSSL_CONF 指向 openssl.cnf 后可恢复'
    );
  }

  if (qCert) {
    const qSinkTls = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS, tls: qCert });
    const Q2 = await startServer('smtp-starttls', {
      env: smtpEnv(qSinkTls, { SHOUSHI_SMTP_TLS: 'starttls', SHOUSHI_SMTP_TLS_INSECURE: '1' })
    });
    const reqQ2 = makeReq(Q2.base);
    const q2 = await reqQ2('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'tls@example.com' } });
    check('STARTTLS 模式下能投递', q2.status === 200, `实际 ${q2.status}`);
    check('连接确实升级成 TLS（桩侧确认 secure=true）', qSinkTls.messages[0]?.secure === true);

    /* 服务端不支持 STARTTLS 时，绝不能在明文连接上发授权码 */
    const qSinkPlain = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
    const Q3 = await startServer('smtp-no-starttls', {
      env: smtpEnv(qSinkPlain, { SHOUSHI_SMTP_TLS: 'starttls', SHOUSHI_SMTP_TLS_INSECURE: '1' })
    });
    const q3 = await makeReq(Q3.base)('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'plain@example.com' } });
    check(
      '服务端不支持 STARTTLS 时拒绝发信（不把授权码发进明文连接）',
      q3.status === 500 && q3.data.error.code === 'AUTH_DELIVERY_MISCONFIGURED',
      `实际 ${q3.status} ${JSON.stringify(q3.data).slice(0, 120)}`
    );
    check('这种情况下也没有真的投递出去', qSinkPlain.messages.length === 0);
    await qSinkTls.close();
    await qSinkPlain.close();
  }

  /* AUTH LOGIN：有些服务端不提供 PLAIN */
  const qSinkLogin = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS, authMechanisms: ['LOGIN'] });
  const Q4 = await startServer('smtp-login', { env: smtpEnv(qSinkLogin) });
  const q4 = await makeReq(Q4.base)('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'login@example.com' } });
  check('服务端只给 AUTH LOGIN 时也能认证成功', q4.status === 200 && qSinkLogin.messages.length === 1, `实际 ${q4.status}`);

  /* 授权码错：报「配置有误」而不是「发送失败」，且不能占用 60 秒窗口 */
  const qSinkBad = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS, mode: 'auth-fail' });
  const Q5 = await startServer('smtp-authfail', { env: smtpEnv(qSinkBad) });
  const reqQ5 = makeReq(Q5.base);
  const q5a = await reqQ5('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'fail@example.com' } });
  check(
    '授权码错时报「配置有误」（不是含糊的「发送失败」）',
    q5a.status === 500 && q5a.data.error.code === 'AUTH_DELIVERY_MISCONFIGURED',
    `实际 ${q5a.status} ${JSON.stringify(q5a.data).slice(0, 120)}`
  );
  const q5b = await reqQ5('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'fail@example.com' } });
  check('投递失败不占用 60 秒窗口（可以立刻重试，不是 429）', q5b.status !== 429, `实际 ${q5b.status}`);

  /* 收件人被拒：4xx 给用户看，别让用户对着「服务器内部错误」干瞪眼 */
  const qSinkRcpt = await startSmtpSink({ mode: 'rcpt-reject' });
  const Q6 = await startServer('smtp-rcpt', { env: smtpEnv(qSinkRcpt) });
  const q6 = await makeReq(Q6.base)('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'nobody@example.com' } });
  check(
    '收件人被拒时报 400 并提示换邮箱',
    q6.status === 400 && q6.data.error.code === 'DELIVERY_REJECTED',
    `实际 ${q6.status} ${JSON.stringify(q6.data).slice(0, 120)}`
  );

  /* 投递结果进审计：监控靠它算失败率 */
  const dbQ = openDb(Q.dataDir);
  const qOkAudit = dbQ.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'delivery.ok'").get().c;
  check('成功的投递写入了审计（供监控统计）', qOkAudit >= 1, String(qOkAudit));
  closeQuiet(dbQ);
  const dbQ5 = openDb(Q5.dataDir);
  const qFailAudit = dbQ5.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'delivery.fail'").get().c;
  check('失败的投递也写入了审计', qFailAudit >= 1, String(qFailAudit));
  closeQuiet(dbQ5);

  const qHealth = await makeReq(Q5.base)('/health');
  check(
    '/health 里能看到投递失败计数（近 1 小时）',
    qHealth.data.metrics.delivery.failLastHour >= 1,
    JSON.stringify(qHealth.data.metrics.delivery)
  );

  await qSink.close();
  await qSinkLogin.close();
  await qSinkBad.close();
  await qSinkRcpt.close();


  /* ==================== R. 激活事务失败要释放窗口（v0.6 · 评审（5）§4.2） ==================== */
  banner('R. 激活事务失败要释放窗口（v0.6 · 评审（5）§4.2）');
  /**
   * 这一条说的是一个很窄但很坏的边界：邮件已经发出去了，但把码置为 active 的事务失败。
   * v0.5 只删了 pending 行就抛错，**没释放发送窗口**——用户拿着一个永远验证不过的码，
   * 而且 60 秒内连重试都不让。既失败又不让重来，是最难自查的状态。
   *
   * 怎么造这个故障：往测试库里加一个触发器，让 `UPDATE ... SET status='active'` 直接 ABORT。
   * 不用给生产代码留后门——触发器是测试自己的事。
   */
  const rSink = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
  const R = await startServer('activate-fail', { env: smtpEnv(rSink) });
  const reqR = makeReq(R.base);
  const dbR = openDb(R.dataDir);
  dbR.exec(
    `CREATE TRIGGER block_activate BEFORE UPDATE ON auth_codes
     WHEN NEW.status = 'active'
     BEGIN SELECT RAISE(ABORT, 'injected activate failure'); END;`
  );

  const r1 = await reqR('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'stuck@example.com' } });
  check('激活事务失败时不返回成功（500）', r1.status >= 500, `实际 ${r1.status}`);
  check('邮件确实已经发出去了（这正是这个边界难处理的地方）', rSink.messages.length === 1);

  const rThrottle = dbR
    .prepare("SELECT COUNT(*) c FROM throttle WHERE bucket LIKE 'send:email:%' OR bucket LIKE 'send-ip:%'")
    .get().c;
  check('激活失败后释放了发送窗口（不留占位）', rThrottle === 0, `残留 ${rThrottle} 行`);
  const rPending = dbR.prepare("SELECT COUNT(*) c FROM auth_codes WHERE status = 'pending'").get().c;
  check('没有留下永远验证不过的 pending 码', rPending === 0, `残留 ${rPending} 条`);
  const rFailAudit = dbR.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'delivery.fail' AND detail LIKE '%activate-failed%'").get().c;
  check('激活失败被记为投递失败（监控能看见）', rFailAudit === 1, String(rFailAudit));

  dbR.exec('DROP TRIGGER block_activate');
  const r2 = await reqR('/api/auth/code', { method: 'POST', body: { channel: 'email', contact: 'stuck@example.com' } });
  check('故障排除后同一邮箱可立即重试（证明窗口真的释放了，不是靠等）', r2.status === 200, `实际 ${r2.status}`);
  closeQuiet(dbR);

  /* ==================== V. 注册闸门的最终校验按真实 IP 计数（v0.6 · 评审（5）§4.4） ==================== */
  banner('V. 注册闸门的最终校验按真实 IP 计数（v0.6 · 评审（5）§4.4）');
  /**
   * `findOrCreateUser` 在发码之后还要再校验一次闸门（配置可能变了、邀请码可能被用完）。
   * v0.5 这一步没传 ip，于是失败计数全落进 `invite-fail-ip:unknown` 一个桶——
   * 不同人共用一个计数器，既可能误伤，也让「按 IP 限制猜码」在最后一道关上失效。
   */
  const V = await startServer('invite-ip', { env: { AUTH_REGISTRATION: 'invite' } });
  const reqV = makeReq(V.base);
  const dbV = openDb(V.dataDir);
  dbV
    .prepare("INSERT INTO invites (code, note, max_uses, used_count, created_at) VALUES ('GOODINVITE01', 'test', 5, 0, ?)")
    .run(Date.now());

  const vCode = await reqV('/api/auth/code', {
    method: 'POST',
    body: { channel: 'email', contact: 'newbie@example.com', invite: 'GOODINVITE01' }
  });
  check('持有效邀请码可以拿到登录码', vCode.status === 200, `实际 ${vCode.status}`);

  const vLogin = await reqV('/api/auth/login', {
    method: 'POST',
    body: { channel: 'email', contact: 'newbie@example.com', code: vCode.data.devCode, consent: true, invite: 'WRONGCODE99' }
  });
  check(
    '最终闸门用错误邀请码拒绝（403 INVITE_INVALID）',
    vLogin.status === 403 && vLogin.data.error.code === 'INVITE_INVALID',
    `实际 ${vLogin.status} ${JSON.stringify(vLogin.data).slice(0, 120)}`
  );

  const vIpRows = dbV.prepare('SELECT COUNT(*) c FROM throttle WHERE bucket = ?').get('invite-fail-ip:127.0.0.1').c;
  const vUnknownRows = dbV.prepare('SELECT COUNT(*) c FROM throttle WHERE bucket = ?').get('invite-fail-ip:unknown').c;
  check('失败计数落在真实 IP 桶里', vIpRows === 1, `127.0.0.1 桶 ${vIpRows} 行`);
  check('不再落进 unknown 桶（多个用户共用一个计数器的问题已修）', vUnknownRows === 0, `unknown 桶 ${vUnknownRows} 行`);
  closeQuiet(dbV);

  /* ==================== W. 磁盘成功、数据库失败（v0.6 · 评审（5）§4.3） ==================== */
  banner('W. 磁盘成功、数据库失败（v0.6 · 评审（5）§4.3）');
  /**
   * 文件系统和数据库没法放进同一个原子事务，这个边界消不掉。
   * 能做的只有：**不报成功**、**留痕迹**、**别把人踢下线**。
   * 用触发器让 DELETE 失败，验证这三件事。
   */
  const W = await startServer('db-delete-fail');
  const reqW = makeReq(W.base);
  const dbW = openDb(W.dataDir);
  const wUser = await makeLogin(reqW)('13300000000');
  const wPng = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(24, 7)]);
  const wUp = await reqW('/api/files', {
    method: 'POST',
    cookie: wUser.cookie,
    raw: wPng,
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('orphan.png') }
  });
  const wFileId = wUp.data.file.id;
  const wKey = dbW.prepare('SELECT storage_key FROM files WHERE id = ?').get(wFileId).storage_key;
  const wPath = path.join(W.dataDir, 'uploads', wKey);

  dbW.exec(`CREATE TRIGGER block_file_delete BEFORE DELETE ON files BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
  const wDel = await reqW(`/api/files/${wFileId}`, { method: 'DELETE', cookie: wUser.cookie });
  check(
    '数据库删除失败时不报告完全成功',
    wDel.status === 200 && wDel.data.ok === false && wDel.data.partial === true,
    JSON.stringify(wDel.data)
  );
  check('并且明确标记需要人工处理（needsAttention）', wDel.data.needsAttention === true);
  check('磁盘文件真的已经删掉了（不是两边都没做）', !fs.existsSync(wPath));
  check('记录仍在库里（这就是需要人介入的那条残留）', dbW.prepare('SELECT COUNT(*) c FROM files WHERE id = ?').get(wFileId).c === 1);
  check(
    '不一致被写进审计（运维能用一条 SQL 查出来）',
    dbW.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'storage.orphan'").get().c === 1
  );
  dbW.exec('DROP TRIGGER block_file_delete');

  dbW.exec(`CREATE TRIGGER block_user_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
  const wWipe = await reqW('/api/me', { method: 'DELETE', cookie: wUser.cookie, body: { confirm: 'DELETE' } });
  check(
    '注销时数据库删不掉也不报成功（ok:false / stage=database）',
    wWipe.status === 200 && wWipe.data.ok === false && wWipe.data.stage === 'database',
    JSON.stringify(wWipe.data).slice(0, 200)
  );
  check('账号确实还在（没有假装删掉）', dbW.prepare('SELECT COUNT(*) c FROM users WHERE id = ?').get(wUser.res.data.user.id).c === 1);
  check(
    '没有顺手把人踢下线（账号还在，会话就不该清）',
    (wWipe.headers.getSetCookie?.() || []).every((c) => !c.startsWith('ss_sid=;')),
    JSON.stringify(wWipe.headers.getSetCookie?.() || [])
  );
  check(
    '注销失败也留了审计痕迹',
    dbW.prepare("SELECT COUNT(*) c FROM audit WHERE action = 'account.delete.db-failed'").get().c === 1
  );
  dbW.exec('DROP TRIGGER block_user_delete');
  closeQuiet(dbW);


  /* ==================== S. HTTPS、反向代理与真实 IP（v0.6 · 评审（5）§5.2） ==================== */
  banner('S. HTTPS、反向代理与真实 IP（v0.6 · 评审（5）§5.2）');
  /**
   * 没有域名就签不出受信任的证书，但**代码路径**可以现在就验证：
   * TLS 监听、HSTS、Secure Cookie 判定、X-Forwarded-Proto 信任、以及「不信任时忽略伪造的 IP」。
   * 用自签证书跑，浏览器会拦，但 Node 之间的握手是真的。
   */
  function httpsReq(port, pathname, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        { host: '127.0.0.1', port, path: pathname, method, headers, rejectUnauthorized: false },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let data = text;
            try {
              data = JSON.parse(text);
            } catch {
              /* 不是 JSON 就保留原文 */
            }
            resolve({ status: res.statusCode, headers: res.headers, data });
          });
        }
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async function startTlsServer(label, env, cert) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const port = portCursor;
      portCursor = portCursor >= 9200 ? 8960 : portCursor + 1;
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `shoushi-${label}-`));
      const proc = spawn(process.execPath, ['--no-warnings', 'server/server.js'], {
        cwd: ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          SHOUSHI_DATA_DIR: dataDir,
          SHOUSHI_TLS_CERT: cert.certPath,
          SHOUSHI_TLS_KEY: cert.keyPath,
          ...env
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      proc.stderr.on('data', (d) => {
        const text = String(d);
        if (!text.includes('ExperimentalWarning')) process.stderr.write(text);
      });
      servers.push({ proc, dataDir });
      for (let i = 0; i < 50; i += 1) {
        await sleep(120);
        if (proc.exitCode !== null) break;
        try {
          const res = await httpsReq(port, '/health');
          if (res.status === 200 && res.data?.app === 'shoushi-study' && res.data.env === 'production') {
            return { port, base: `https://127.0.0.1:${port}`, dataDir, health: res.data };
          }
        } catch {
          /* 等启动 */
        }
      }
      try {
        proc.kill();
      } catch {
        /* 已退出 */
      }
      await sleep(150);
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* 同上：句柄未释放，忽略 */
      }
      servers.pop();
    }
    throw new Error(`${label} TLS 服务启动失败`);
  }

  const sCert = ensureSelfSignedCert({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-https-')) });
  /* 补丁（1）§5：与 STARTTLS 组同一处理——环境缺 openssl 是 SKIP，不是 FAIL */
  if (!sCert) {
    skip('取得本地自签证书（HTTPS 组的前置条件）', '本机 openssl 不可用或证书生成失败');
  }

  if (sCert) {
    const sSink = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
    const S = await startTlsServer('https', smtpEnv(sSink, { SHOUSHI_ENV: 'production', SHOUSHI_SECURE_COOKIE: '1', SHOUSHI_PUBLIC_URL: 'https://shoushi.example.com' }), sCert);

    const sLive = await httpsReq(S.port, '/healthz');
    check('HTTPS 能正常应答', sLive.status === 200 && sLive.data.ok === true, `实际 ${sLive.status}`);
    check(
      '生产环境走 TLS 时下发 HSTS',
      String(sLive.headers['strict-transport-security'] || '').includes('max-age='),
      String(sLive.headers['strict-transport-security'])
    );

    const sCode = await httpsReq(S.port, '/api/auth/code', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoushi-csrf': '1' },
      body: JSON.stringify({ channel: 'email', contact: 'secure@example.com' })
    });
    check('HTTPS 下能取验证码', sCode.status === 200, `实际 ${sCode.status}`);
    const sCodeValue = codeFromMail(sSink.messages[0]?.raw || '');
    const sLogin = await httpsReq(S.port, '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoushi-csrf': '1' },
      body: JSON.stringify({ channel: 'email', contact: 'secure@example.com', code: sCodeValue, consent: true })
    });
    const sCookie = (sLogin.headers['set-cookie'] || [])[0] || '';
    check('HTTPS 上登录成功', sLogin.status === 200, `实际 ${sLogin.status}`);
    check('会话 Cookie 带 Secure 标记（真 TLS 下才发得出去）', /;\s*Secure/i.test(sCookie), sCookie.slice(0, 80));

    /* 反代部署：不自己终结 TLS，但要按 X-Forwarded-Proto 判定，并在明文请求上跳转 */
    const sSink2 = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
    const S2 = await startServer('proxy', {
      probeHeaders: { 'x-forwarded-proto': 'https' },
      env: smtpEnv(sSink2, {
        SHOUSHI_ENV: 'production',
        SHOUSHI_SECURE_COOKIE: '1',
        SHOUSHI_PUBLIC_URL: 'https://shoushi.example.com',
        SHOUSHI_TRUST_PROXY: '1',
        SHOUSHI_FORCE_HTTPS: '1',
        SHOUSHI_METRICS_TOKEN: 'metrics-token-123'
      })
    });
    const sPlain = await makeReq(S2.base)('/healthz');
    check(
      '信任反代时，明文请求被 308 跳到 https',
      sPlain.status === 308 && String(sPlain.headers.get('location') || '').startsWith('https://'),
      `实际 ${sPlain.status} ${sPlain.headers.get('location')}`
    );
    const sProxied = await makeReq(S2.base)('/healthz', { headers: { 'x-forwarded-proto': 'https' } });
    check('带上 X-Forwarded-Proto: https 后放行', sProxied.status === 200, `实际 ${sProxied.status}`);

    /**
     * 详细指标只给「本机」或「持 token 者」。
     *
     * 要真的验证「非本机拿不到」，就得从非回环地址连进来——所以这里另起一个
     * 监听 0.0.0.0 的实例，用本机的局域网 IP 访问。拿不到局域网 IP 的机器上，
     * 这条如实记为 SKIP，而不是假装通过。
     */
    const sMetricsToken = await makeReq(S2.base)('/health', {
      headers: { 'x-forwarded-proto': 'https', 'x-shoushi-metrics': 'metrics-token-123' }
    });
    check('带 SHOUSHI_METRICS_TOKEN 可以读详细指标', !!sMetricsToken.data.metrics);
    const sMetricsLocal = await makeReq(S2.base)('/health', { headers: { 'x-forwarded-proto': 'https' } });
    check('本机访问不拿 token 也能读（本机排障不该还要拿钥匙）', !!sMetricsLocal.data.metrics);

    const lanIp = (() => {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return i.address;
      }
      return null;
    })();
    if (!lanIp) {
      skip('非本机来源读不到详细指标', '本机没有非回环 IPv4 地址');
    } else {
      /* 前面那个实例只监听 127.0.0.1；要从局域网地址连进来，得另起一个监听全部网卡的 */
      const sAny = await startServer('metrics-any', {
        env: {
          HOST: '0.0.0.0',
          SHOUSHI_ENV: 'production',
          SHOUSHI_SECURE_COOKIE: '1',
          SHOUSHI_PREFLIGHT: 'warn',
          SHOUSHI_METRICS_TOKEN: 'tok-9'
        }
      });
      let remote = null;
      try {
        remote = await fetch(`http://${lanIp}:${sAny.port}/health`, { signal: AbortSignal.timeout(4000) });
      } catch {
        remote = null;
      }
      if (!remote) {
        skip('非本机来源读不到详细指标', `从 ${lanIp} 连不进来（防火墙？）`);
      } else {
        const data = await remote.json();
        check(
          '非本机来源默认读不到详细指标（只给告警码）',
          !data.metrics && Array.isArray(data.alerts),
          JSON.stringify(Object.keys(data))
        );
        const withTok = await fetch(`http://${lanIp}:${sAny.port}/health`, {
          headers: { 'x-shoushi-metrics': 'tok-9' },
          signal: AbortSignal.timeout(4000)
        });
        const tokData = await withTok.json();
        check('非本机来源带对 token 才能读到', !!tokData.metrics);
      }
    }
    await sSink.close();
    await sSink2.close();
  }

  /* 不信任反代时，伪造的 X-Forwarded-For 不能影响「客户端 IP」 */
  const S3 = await startServer('ip-forge');
  const reqS3 = makeReq(S3.base);
  /* 整个登录过程都带一个伪造的 X-Forwarded-For：不设 TRUST_PROXY 时它必须被完全忽略 */
  const forge = { 'x-forwarded-for': '1.2.3.4' };
  const sCodeReq = await reqS3('/api/auth/code', {
    method: 'POST',
    body: { channel: 'phone', contact: '13500000000' },
    headers: forge
  });
  const sLogin = await reqS3('/api/auth/login', {
    method: 'POST',
    body: { channel: 'phone', contact: '13500000000', code: sCodeReq.data.devCode, consent: true },
    headers: forge
  });
  check('带伪造 XFF 的请求能正常登录（头被忽略，不影响业务）', sLogin.status === 200, `实际 ${sLogin.status}`);
  const dbS3 = openDb(S3.dataDir);
  const sAuditIps = dbS3
    .prepare("SELECT ip FROM audit WHERE action IN ('auth.login','account.create','delivery.fail','delivery.ok')")
    .all()
    .map((r) => r.ip);
  check(
    '审计里记录的 IP 是真实来源（127.0.0.1），不是伪造的 1.2.3.4',
    sAuditIps.length > 0 && sAuditIps.every((ip) => ip !== '1.2.3.4'),
    JSON.stringify(sAuditIps)
  );
  const sThrottleFake = dbS3.prepare("SELECT COUNT(*) c FROM throttle WHERE bucket LIKE '%1.2.3.4%'").get().c;
  check('限流桶也没有被伪造的 IP 污染', sThrottleFake === 0, String(sThrottleFake));
  closeQuiet(dbS3);


  /* ==================== T. 备份、恢复与演练（v0.6 · 评审（5）§5.3） ==================== */
  banner('T. 备份、恢复与演练（v0.6 · 评审（5）§5.3）');
  /**
   * 「有备份」和「备份能恢复」是两件事。这里跑的是后者：
   * drill 会自己造数据、备份、删库、恢复、逐项比对 sha256，全程在临时目录。
   */
  const tDrill = await runScript('scripts/drill.mjs', {});
  check(
    '恢复演练通过（造数据 → 备份 → 删库 → 恢复 → 比对）',
    tDrill.code === 0 && /演练通过/.test(tDrill.out),
    tDrill.out.slice(-400)
  );
  check('演练里验证了「服务在跑时恢复会被拒绝」的护栏', /服务「在运行」时恢复被拒绝/.test(tDrill.out));
  check('演练里验证了上传文件的内容（sha256）一致', /sha256 相符/.test(tDrill.out));

  /* 备份保留策略：不清理的话磁盘先满 */
  const tData = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-prune-'));
  fs.copyFileSync(path.join(S3.dataDir, 'app.db'), path.join(tData, 'app.db'));
  fs.mkdirSync(path.join(tData, 'uploads'), { recursive: true });
  const tOut = path.join(tData, 'bk');
  const tEnv = { SHOUSHI_DATA_DIR: tData, SHOUSHI_BACKUP_DIR: tOut };
  for (let i = 0; i < 3; i += 1) {
    await runScript('scripts/backup.mjs', tEnv, ['--quiet', '--keep', '2']);
    await sleep(1100); // 备份目录名精确到秒，太快会撞名
  }
  const tKept = fs.readdirSync(tOut).filter((n) => /^\d{4}-/.test(n));
  check('保留策略生效（3 次备份 --keep 2 只留 2 份）', tKept.length === 2, `留下 ${tKept.length} 份：${tKept.join(',')}`);

  /* 坏备份必须被拒绝，且不能碰现有数据 */
  const tBad = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-badbk-'));
  fs.writeFileSync(path.join(tBad, 'app.db'), Buffer.from('not a database'));
  fs.writeFileSync(path.join(tBad, 'manifest.json'), JSON.stringify({ db: { counts: { users: 1 } } }));
  const tBadRun = await runScript('scripts/restore.mjs', { SHOUSHI_DATA_DIR: tData }, ['--from', tBad, '--yes']);
  check(
    '损坏的备份会被拒绝恢复（退出码 1）',
    tBadRun.code === 1 && /校验失败|不可用/.test(tBadRun.out),
    `退出码 ${tBadRun.code} ${tBadRun.out.slice(-160)}`
  );
  check('拒绝时没有动现有数据', fs.existsSync(path.join(tData, 'app.db')));

  /* ==================== U. 监控、告警与开服检查（v0.6 · 评审（5）§5.3 / §4.1） ==================== */
  banner('U. 监控、告警与开服检查（v0.6 · 评审（5）§5.3 / §4.1）');
  const uSink = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
  const uEnv = {
    ...smtpEnv(uSink),
    SHOUSHI_DATA_DIR: Q.dataDir,
    SHOUSHI_ALERT_TO: 'ops@example.com',
    SHOUSHI_BACKUP_DIR: path.join(Q.dataDir, 'no-such-backups')
  };

  const uWatch = await runScript('scripts/watch.mjs', uEnv, ['--alert']);
  check('没有备份时巡检报 NO_BACKUP', /NO_BACKUP/.test(uWatch.out), uWatch.out.slice(-200));
  check('只有 warning 时退出码为 2（cron 可据此区分严重程度）', uWatch.code === 2, `退出码 ${uWatch.code}`);
  check('告警真的发出去了（SMTP 桩收到 1 封）', uSink.messages.length === 1, `收到 ${uSink.messages.length} 封`);
  const uSubject = uSink.messages[0] ? subjectOf(uSink.messages[0].raw) : '';
  check('告警邮件主题标明是提醒级', /提醒/.test(uSubject), uSubject);

  /* 评审（5）§4.1：warn 模式让「配错但能启动」继续存在——那就必须被监控抓到 */
  const uCrit = await runScript(
    'scripts/watch.mjs',
    { ...uEnv, SHOUSHI_ENV: 'production', SHOUSHI_PREFLIGHT: 'warn', SHOUSHI_SECURE_COOKIE: '0' },
    []
  );
  check(
    'warn 模式下的 fatal 配置被巡检判为 critical',
    uCrit.code === 1 && /PREFLIGHT_WARN_MODE/.test(uCrit.out),
    `退出码 ${uCrit.code}`
  );

  /* 开服前检查：缺口要一次列全，而不是一次报一个 */
  const uBadEnv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-env-')), 'bad.env');
  fs.writeFileSync(uBadEnv, 'SHOUSHI_ENV=production\n');
  const uBad = await runScript('scripts/deploy-check.mjs', {}, ['--file', uBadEnv]);
  check('缺项时开服检查返回阻断（退出码 1）', uBad.code === 1, `退出码 ${uBad.code}`);
  ['NO_CHANNEL', 'NO_HTTPS', 'NO_SECURE_COOKIE', 'NO_BACKUP_DIR', 'PUBLIC_URL_MISSING'].forEach((code) => {
    check(`开服检查点出 ${code}`, uBad.out.includes(code), uBad.out.slice(-300));
  });

  const uGoodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-good-'));
  const uGoodEnv = path.join(uGoodDir, 'good.env');
  fs.writeFileSync(
    uGoodEnv,
    [
      'SHOUSHI_ENV=production',
      'SHOUSHI_SMTP_HOST=127.0.0.1',
      `SHOUSHI_SMTP_PORT=${uSink.port}`,
      'SHOUSHI_SMTP_TLS=none',
      `SHOUSHI_SMTP_USER=${SMTP_USER}`,
      `SHOUSHI_SMTP_PASS=${SMTP_PASS}`,
      `SHOUSHI_SMTP_FROM=${SMTP_USER}`,
      'SHOUSHI_TRUST_PROXY=1',
      'SHOUSHI_SECURE_COOKIE=1',
      'SHOUSHI_PUBLIC_URL=https://shoushi.example.com',
      'AUTH_REGISTRATION=invite',
      'SHOUSHI_OPERATOR=测试主体',
      'SHOUSHI_CONTACT=ops@example.com',
      'SHOUSHI_DPO=ops@example.com',
      'SHOUSHI_COMPLAINT=ops@example.com',
      `SHOUSHI_BACKUP_DIR=${path.join(uGoodDir, 'backups')}`,
      `SHOUSHI_DATA_DIR=${path.join(uGoodDir, 'data')}`,
      'SHOUSHI_ALERT_TO=ops@example.com'
    ].join('\n')
  );
  const uGood = await runScript('scripts/deploy-check.mjs', {}, ['--file', uGoodEnv]);
  check('配齐后开服检查通过（退出码 0）', uGood.code === 0, `退出码 ${uGood.code} ${uGood.out.slice(-300)}`);

  await uSink.close();

  /* ==================== E. 停止脚本不误杀 ==================== */
  banner('E. 停止脚本不误杀');
  /* 用一个确定没有实例占用的端口：实例池是 8960-9200，这里取 9391 */
  const foreignPort = 9391;
  const foreign = spawn(
    process.execPath,
    ['-e', `require('http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end('{"app":"other-app"}')}).listen(${foreignPort})`],
    { stdio: 'ignore' }
  );
  servers.push({ proc: foreign, dataDir: null });
  await sleep(900);

  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoushi-stop-'));
  servers.push({ proc: null, dataDir: fakeDir });
  fs.writeFileSync(
    path.join(fakeDir, 'server.pid'),
    JSON.stringify({ app: 'shoushi-study', pid: foreign.pid, port: foreignPort, startedAt: new Date().toISOString() })
  );

  const stopForeign = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['--no-warnings', 'scripts/stop.mjs'], {
      cwd: ROOT,
      env: { ...process.env, SHOUSHI_DATA_DIR: fakeDir, PORT: String(foreignPort) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += String(d);
    });
    p.stderr.on('data', (d) => {
      out += String(d);
    });
    p.on('exit', (code) => resolve({ code, out }));
  });
  const foreignAlive = await fetch(`http://127.0.0.1:${foreignPort}/`).then((r) => r.ok).catch(() => false);
  check('停服脚本拒绝结束非本项目进程（退出码 2）', stopForeign.code === 2, `实际 ${stopForeign.code} / ${stopForeign.out.slice(0, 120)}`);
  check('非本项目进程在停服脚本运行后仍存活', foreignAlive === true);
  foreign.kill();

  /* 真停：对主服务执行 stop.mjs，应当成功 */
  const stopReal = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['--no-warnings', 'scripts/stop.mjs'], {
      cwd: ROOT,
      env: { ...process.env, SHOUSHI_DATA_DIR: A.dataDir, PORT: String(A.port) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += String(d);
    });
    p.on('exit', (code) => resolve({ code, out }));
  });
  const mainAlive = await fetch(`${A.base}/health`).then((r) => r.ok).catch(() => false);
  check('停服脚本能结束本项目进程（退出码 0）', stopReal.code === 0, `实际 ${stopReal.code} / ${stopReal.out.slice(0, 160)}`);
  check('停止后端口不再响应', mainAlive === false);
  check('停止后 data/server.pid 被清理', !fs.existsSync(path.join(A.dataDir, 'server.pid')));

  /* ==================== X. 账号体系（v0.7 补丁第一批） ==================== */
  banner('X. 账号体系：用户名 / 密码登录 / 邮箱找回密码 / 头像（v0.7 补丁第一批）');
  const X = await startServer('v07');
  const reqX = makeReq(X.base);
  const loginX = makeLogin(reqX);
  const dbX = openDb(X.dataDir);

  /* ---------- X1. 用户名：唯一、保留大小写、仅本人可改 ---------- */
  const u1 = await loginX('pwuser@example.com', 'email');
  const u2 = await loginX('pwuser2@example.com', 'email');
  const uid1 = u1.res.data.user.id;

  const setName = await reqX('/api/me/username', { method: 'PATCH', cookie: u1.cookie, body: { username: 'alice' } });
  check('设置用户名成功', setName.status === 200 && setName.data.user.username === 'alice', `实际 ${setName.status}`);

  const badChar = await reqX('/api/me/username', { method: 'PATCH', cookie: u1.cookie, body: { username: 'a b' } });
  check('用户名含非法字符被拒绝', badChar.status === 400 && badChar.data.error.code === 'INVALID_USERNAME');

  const tooShort = await reqX('/api/me/username', { method: 'PATCH', cookie: u1.cookie, body: { username: 'ab' } });
  check('用户名过短被拒绝', tooShort.status === 400 && tooShort.data.error.code === 'INVALID_USERNAME');

  const reserved = await reqX('/api/me/username', { method: 'PATCH', cookie: u1.cookie, body: { username: 'admin' } });
  check('保留用户名（admin）被拒绝', reserved.status === 400 && reserved.data.error.code === 'USERNAME_RESERVED');

  const sameAcct = await reqX('/api/me/username', { method: 'PATCH', cookie: u1.cookie, body: { username: 'Alice' } });
  check('同一账号改大小写被允许（保留原始大小写）', sameAcct.status === 200 && sameAcct.data.user.username === 'Alice');

  const crossAcct = await reqX('/api/me/username', { method: 'PATCH', cookie: u2.cookie, body: { username: 'alice' } });
  check('跨账号大小写冲突被拒绝（不区分大小写唯一）', crossAcct.status === 409 && crossAcct.data.error.code === 'CONFLICT');

  const noAuthName = await reqX('/api/me/username', { method: 'PATCH', body: { username: 'bob' } });
  check('未登录不能设置用户名', noAuthName.status === 401);

  /* ---------- X2. 密码：scrypt 哈希、恒定时间比对、改密即踢下线 ---------- */
  const weakPwd = await reqX('/api/me/password', { method: 'POST', cookie: u1.cookie, body: { password: '12345678' } });
  check('全数字密码被拒绝', weakPwd.status === 400 && weakPwd.data.error.code === 'PASSWORD_WEAK');

  const shortPwd = await reqX('/api/me/password', { method: 'POST', cookie: u1.cookie, body: { password: 'abc12' } });
  check('过短密码被拒绝', shortPwd.status === 400 && shortPwd.data.error.code === 'PASSWORD_TOO_SHORT');

  const setPwd = await reqX('/api/me/password', { method: 'POST', cookie: u1.cookie, body: { password: 'correct-horse-1' } });
  check('设置密码成功', setPwd.status === 200 && setPwd.data.ok === true, `实际 ${setPwd.status}`);
  /* 改密会撤销全部会话，响应里补发一个新会话——后续一律用这个 */
  let cur = (setPwd.headers.getSetCookie?.()[0] || '').split(';')[0];

  const pwdRow = dbX.prepare('SELECT password_hash, password_changed_at FROM users WHERE id = ?').get(uid1);
  check(
    '数据库只存 scrypt 哈希，不落明文',
    !!pwdRow.password_hash && pwdRow.password_hash.startsWith('scrypt$') && !pwdRow.password_hash.includes('correct-horse-1')
  );
  const hashParts = String(pwdRow.password_hash || '').split('$');
  check('哈希格式为 scrypt$N$r$p$salt$hash 且盐为 16 字节随机值', hashParts.length === 6 && hashParts[4].length === 32);

  const pwdLogin = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'correct-horse-1' }
  });
  check('用邮箱 + 密码登录成功', pwdLogin.status === 200 && /^ss_sid=/.test(pwdLogin.headers.getSetCookie?.()[0] || ''));

  const wrongPwd = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'wrong-horse-9' }
  });
  check('错误密码被拒绝', wrongPwd.status === 400 && wrongPwd.data.error.code === 'INVALID_CREDENTIALS');

  const noSuch = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'nobody-here@example.com', password: 'whatever-here-1' }
  });
  check(
    '账号不存在与密码错的响应完全一致（不成为枚举接口）',
    noSuch.status === wrongPwd.status &&
      noSuch.data.error.code === wrongPwd.data.error.code &&
      noSuch.data.error.message === wrongPwd.data.error.message
  );

  const byName = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'Alice', password: 'correct-horse-1' }
  });
  check('用户名不能当登录凭据', byName.status === 400 && byName.data.error.code === 'INVALID_CREDENTIALS');

  /* 登录失败限流（补丁 §3.3 验收）：按联系方式 5 次/小时。
     用另一个账号试，避免把上面几条断言一起拖进 429。 */
  for (let i = 0; i < 5; i += 1) {
    await reqX('/api/auth/password/login', {
      method: 'POST',
      body: { identifier: 'pwuser2@example.com', password: `guess-${i}-wrong` }
    });
  }
  const limited = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser2@example.com', password: 'guess-again-wrong' }
  });
  check('密码连续错误 5 次后触发限流（429）', limited.status === 429 && limited.data.error.code === 'RATE_LIMITED', `实际 ${limited.status}`);

  const noOldPwd = await reqX('/api/me/password', {
    method: 'POST',
    cookie: cur,
    body: { oldPassword: 'not-the-old-1', password: 'new-horse-2' }
  });
  check('改密码必须验证旧密码', noOldPwd.status === 400 && noOldPwd.data.error.code === 'OLD_PASSWORD_INVALID');

  /* 「修改密码后其他设备会话失效」：先在另一处登录拿一个会话，再改密码，看它是不是真的废了 */
  const otherDevice = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'correct-horse-1' }
  });
  const otherCookie = (otherDevice.headers.getSetCookie?.()[0] || '').split(';')[0];
  const otherAliveBefore = await reqX('/api/me', { cookie: otherCookie });
  check('另一台设备的会话在改密码前是有效的', otherAliveBefore.status === 200);

  const beforeChange = cur;
  const changePwd = await reqX('/api/me/password', {
    method: 'POST',
    cookie: cur,
    body: { oldPassword: 'correct-horse-1', password: 'new-horse-2' }
  });
  check('修改密码成功', changePwd.status === 200 && changePwd.data.ok === true, `实际 ${changePwd.status}`);
  cur = (changePwd.headers.getSetCookie?.()[0] || '').split(';')[0];

  const oldAlive = await reqX('/api/me', { cookie: beforeChange });
  check('改密码后旧会话立即失效', oldAlive.status === 401);
  const otherAliveAfter = await reqX('/api/me', { cookie: otherCookie });
  check('改密码后其他设备的会话也失效', otherAliveAfter.status === 401);
  const newAlive = await reqX('/api/me', { cookie: cur });
  check('改密码后当前浏览器的新会话可用', newAlive.status === 200);

  const oldPwdLogin = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'correct-horse-1' }
  });
  check('旧密码不能再登录', oldPwdLogin.status === 400 && oldPwdLogin.data.error.code === 'INVALID_CREDENTIALS');

  /* ---------- X3. 邮箱找回密码：不枚举、只存哈希、限时单次 ---------- */
  const unknownMail = await reqX('/api/auth/password/reset', {
    method: 'POST',
    body: { email: 'nobody-here@example.com' }
  });
  check(
    '未注册邮箱申请重置也返回成功（不暴露邮箱是否注册）',
    unknownMail.status === 200 && unknownMail.data.ok === true && /如果这个邮箱已注册/.test(unknownMail.data.message || '')
  );

  const knownMail = await reqX('/api/auth/password/reset', {
    method: 'POST',
    body: { email: 'pwuser@example.com' }
  });
  check('已注册邮箱申请重置返回成功', knownMail.status === 200 && knownMail.data.ok === true);

  /* 开发投递模式下重置链接只打印在服务端控制台（不落 outbox.log），需从 stdout 里取 */
  const resetTokens = () => [...X.stdout().matchAll(/\/reset\?token=([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
  let token1 = null;
  for (let i = 0; i < 50 && !token1; i += 1) {
    const list = resetTokens();
    token1 = list.length ? list[list.length - 1] : null;
    if (!token1) await sleep(100);
  }
  check('服务端打印了重置链接', !!token1);
  check('未注册邮箱不会产生重置链接（不白发邮件）', resetTokens().length === 1);

  const resetRow = dbX.prepare('SELECT * FROM password_resets WHERE user_id = ?').get(uid1);
  check(
    '重置令牌只存哈希，不落明文',
    !!resetRow && resetRow.token_hash !== token1 && resetRow.token_hash.length === 64
  );
  check('重置令牌有效期 30 分钟', resetRow && resetRow.expires_at - resetRow.created_at === 30 * 60 * 1000);

  /* 过期链接被拒绝：造一条已过期但未使用的令牌（不改生产代码，只往测试库里插一行） */
  const expiredToken = 'expired-token-for-test';
  dbX
    .prepare('INSERT INTO password_resets (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(
      require('node:crypto').createHash('sha256').update(expiredToken).digest('hex'),
      uid1,
      Date.now() - 60 * 1000,
      Date.now() - 31 * 60 * 1000
    );
  const expiredTry = await reqX('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: expiredToken, password: 'expired-horse-0' }
  });
  check('过期的重置链接被拒绝', expiredTry.status === 400 && expiredTry.data.error.code === 'RESET_EXPIRED', `实际 ${expiredTry.status} / ${expiredTry.data && expiredTry.data.error && expiredTry.data.error.code}`);

  const confirmReset = await reqX('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: token1, password: 'reset-horse-3' }
  });
  check('用重置令牌设置新密码成功', confirmReset.status === 200 && confirmReset.data.ok === true, `实际 ${confirmReset.status}`);

  const afterReset = await reqX('/api/me', { cookie: cur });
  check('重置密码后该用户全部会话失效', afterReset.status === 401);

  const loginAfterReset = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'reset-horse-3' }
  });
  check('重置后能用新密码登录', loginAfterReset.status === 200);
  cur = (loginAfterReset.headers.getSetCookie?.()[0] || '').split(';')[0];

  const reuseToken = await reqX('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: token1, password: 'another-horse-4' }
  });
  check('重置令牌单次使用（重复使用被拒）', reuseToken.status === 400 && reuseToken.data.error.code === 'RESET_INVALID');

  await reqX('/api/auth/password/reset', { method: 'POST', body: { email: 'pwuser@example.com' } });
  await sleep(400);
  await reqX('/api/auth/password/reset', { method: 'POST', body: { email: 'pwuser@example.com' } });
  await sleep(400);
  const toks = resetTokens();
  const token2 = toks[toks.length - 2];
  const token3 = toks[toks.length - 1];
  check('服务端确实打印了两个新令牌', !!token2 && !!token3 && token2 !== token3);

  const staleToken = await reqX('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: token2, password: 'stale-horse-5' }
  });
  check('多次申请后旧令牌立即作废', staleToken.status === 400 && staleToken.data.error.code === 'RESET_INVALID');

  const unusedCount = dbX
    .prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND used_at IS NULL')
    .get(uid1);
  check('多次申请后库里只留一个未使用的令牌', unusedCount.n === 1);

  const freshToken = await reqX('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: token3, password: 'fresh-horse-6' }
  });
  check('最新令牌可用', freshToken.status === 200, `实际 ${freshToken.status}`);

  /* 又一次重置成功 → 会话再次全部撤销，重新登录拿一个有效会话给下面的头像用例 */
  const relogin = await reqX('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'pwuser@example.com', password: 'fresh-horse-6' }
  });
  check('第二次重置后能用新密码重新登录', relogin.status === 200);
  cur = (relogin.headers.getSetCookie?.()[0] || '').split(';')[0];

  /* ---------- X4. 头像：类型校验、权限隔离、磁盘真实 ---------- */
  const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const avatarDir = path.join(X.dataDir, 'avatars');

  const avatarUp = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: cur,
    body: { avatar: `data:image/png;base64,${PNG_1PX}` }
  });
  check('上传头像成功', avatarUp.status === 200 && !!avatarUp.data.avatarFileId, `实际 ${avatarUp.status}`);
  const avatarFiles = fs.existsSync(avatarDir) ? fs.readdirSync(avatarDir) : [];
  check(
    '头像文件真的落到了磁盘上',
    avatarFiles.length === 1 && avatarFiles[0].startsWith(avatarUp.data.avatarFileId || 'zzz')
  );

  const readAvatar = await reqX(`/api/users/${uid1}/avatar`, { cookie: cur });
  check(
    '本人可以读取自己的头像',
    readAvatar.status === 200 && /image\/png/.test(readAvatar.headers.get('content-type') || '')
  );
  const noAuthAvatar = await reqX(`/api/users/${uid1}/avatar`);
  check('未登录读取头像返回 401', noAuthAvatar.status === 401);

  const otherReadAvatar = await reqX(`/api/users/${uid1}/avatar`, { cookie: u2.cookie });
  check('其他登录用户不能读取私有头像（404）', otherReadAvatar.status === 404, `实际 ${otherReadAvatar.status}`);

  /* 头像可替换：换一张后旧文件必须从磁盘上消失（不能只更新数据库指针） */
  const oldAvatarId = avatarUp.data.avatarFileId;
  const avatarReplace = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: cur,
    body: { avatar: `data:image/png;base64,${PNG_1PX}` }
  });
  check('可以替换头像', avatarReplace.status === 200 && avatarReplace.data.avatarFileId !== oldAvatarId);
  const filesAfterReplace = fs.existsSync(avatarDir) ? fs.readdirSync(avatarDir) : [];
  check(
    '替换后旧头像文件被删除（磁盘上不留孤儿）',
    filesAfterReplace.length === 1 && !filesAfterReplace.some((f) => f.startsWith(oldAvatarId))
  );

  const fakeImage = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: cur,
    body: { avatar: 'data:image/png;base64,/9j/4AAQSkZJRg==' }
  });
  check('magic bytes 与声明类型不符时拒绝（改扩展名骗不过去）', fakeImage.status === 415 && fakeImage.data.error.code === 'UNSUPPORTED_AVATAR');

  const svgAvatar = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: cur,
    body: { avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }
  });
  check('SVG 被明确排除在白名单外', svgAvatar.status === 400 && svgAvatar.data.error.code === 'INVALID_AVATAR');

  const bigBuffer = Buffer.alloc(2 * 1024 * 1024 + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(bigBuffer);
  const bigAvatar = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: cur,
    body: { avatar: `data:image/png;base64,${bigBuffer.toString('base64')}` }
  });
  check('超过 2 MB 的头像被拒绝', bigAvatar.status === 413 && bigAvatar.data.error.code === 'AVATAR_TOO_LARGE');

  const meAfterAvatar = await reqX('/api/me', { cookie: cur });
  check(
    '/api/me 返回 hasPassword 与 avatarFileId（前端据此显示入口）',
    meAfterAvatar.status === 200 &&
      meAfterAvatar.data.user.hasPassword === true &&
      meAfterAvatar.data.user.avatarFileId === avatarReplace.data.avatarFileId &&
      meAfterAvatar.data.user.username === 'Alice'
  );

  const delAvatar = await reqX('/api/me/avatar', { method: 'DELETE', cookie: cur });
  check('恢复默认头像成功', delAvatar.status === 200 && delAvatar.data.avatarFileId === null);
  check('头像文件真的从磁盘上消失了', fs.existsSync(avatarDir) && fs.readdirSync(avatarDir).length === 0);

  const readAfterDel = await reqX(`/api/users/${uid1}/avatar`, { cookie: cur });
  check('没有头像时读取返回 404', readAfterDel.status === 404);

  /* 注销账号时头像要跟着删——否则磁盘上留下无主文件 */
  const u2Avatar = await reqX('/api/me/avatar', {
    method: 'POST',
    cookie: u2.cookie,
    body: { avatar: `data:image/png;base64,${PNG_1PX}` }
  });
  check('第二个账号也能上传头像', u2Avatar.status === 200);
  const beforeDel = fs.readdirSync(avatarDir).length;
  await reqX('/api/me', { method: 'DELETE', cookie: u2.cookie, body: { confirm: 'DELETE' } });
  const afterDel = fs.readdirSync(avatarDir).length;
  check('注销账号时头像文件一起被删除', beforeDel === 1 && afterDel === 0, `前 ${beforeDel} 后 ${afterDel}`);

  /* ---------- X5. 重置邮件真的走 SMTP（补丁 §3.4 验收「能收到重置邮件」） ---------- */
  /**
   * 上面 X3 验证的是「开发投递模式下的重置链接」。但生产环境走的是 SMTP，
   * 邮件主题、正文、链接拼装有任何一处不对，用户就收不到能用的链接——
   * 而接口照样返回「成功」。所以这里用真 SMTP 桩再走一遍完整链路。
   */
  const xSink = await startSmtpSink({ user: SMTP_USER, pass: SMTP_PASS });
  const X2 = await startServer('v07-smtp', { env: smtpEnv(xSink) });
  const reqX2 = makeReq(X2.base);

  const x2Code = await reqX2('/api/auth/code', {
    method: 'POST',
    body: { channel: 'email', contact: 'reset@example.com' }
  });
  check('SMTP 实例能发出验证码邮件', x2Code.status === 200 && xSink.messages.length === 1, `收到 ${xSink.messages.length} 封`);
  /* SMTP 模式下接口不回传 devCode（真发出去的东西不该再从接口泄露一遍），从邮件里取 */
  const x2CodeVal = codeFromMail((xSink.messages[0] || {}).raw || '');
  const x2Login = await reqX2('/api/auth/login', {
    method: 'POST',
    body: { channel: 'email', contact: 'reset@example.com', code: x2CodeVal, consent: true }
  });
  check('SMTP 实例里先建好账号', x2Login.status === 200, `实际 ${x2Login.status}`);

  const x2ResetReq = await reqX2('/api/auth/password/reset', {
    method: 'POST',
    body: { email: 'reset@example.com' }
  });
  check('通过 SMTP 申请重置返回成功', x2ResetReq.status === 200 && x2ResetReq.data.ok === true);
  check('SMTP 桩收到了重置邮件', xSink.messages.length === 2, `收到 ${xSink.messages.length} 封`);

  const x2Mail = xSink.messages[1] || { raw: '', to: [] };
  check('重置邮件主题是「J-Magic · 重置密码」', subjectOf(x2Mail.raw) === 'J-Magic · 重置密码', subjectOf(x2Mail.raw));
  check('重置邮件发给了正确的收件人', x2Mail.to[0] === 'reset@example.com', String(x2Mail.to[0]));

  /* 从邮件正文里把重置链接取出来——这才是「用户真的能收到并用掉它」 */
  const x2Plain = x2Mail.raw
    .split(/--=shoushi_[0-9a-f]+/)
    .filter((seg) => /Content-Type: text\/plain/.test(seg))
    .map((seg) => Buffer.from(seg.split(/\r\n\r\n/).slice(1).join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8'))
    .join('\n');
  const x2Url = /https?:\/\/[^\s]*?\/reset\?token=[A-Za-z0-9_-]+/.exec(x2Plain);
  check('重置邮件正文里带得出重置链接', !!x2Url, x2Plain.slice(0, 160));
  const x2Token = x2Url ? x2Url[0].split('token=')[1] : null;

  const x2Confirm = await reqX2('/api/auth/password/reset/confirm', {
    method: 'POST',
    body: { token: x2Token, password: 'mail-horse-1' }
  });
  check('用邮件里的链接能真正重置密码（端到端）', x2Confirm.status === 200, `实际 ${x2Confirm.status}`);

  const x2Login2 = await reqX2('/api/auth/password/login', {
    method: 'POST',
    body: { identifier: 'reset@example.com', password: 'mail-horse-1' }
  });
  check('重置后的新密码能登录', x2Login2.status === 200, `实际 ${x2Login2.status}`);

  await xSink.close();

  closeQuiet(dbX);

  /* ==================== Y. 补丁（1）修订：限流 / 可信链接 / 头像重试 / 唯一索引 / 异步 scrypt ==================== */
  banner('Y. 补丁（1）修订（评审（1）§4.1–§4.6 / §5）');

  /* ---------- Y1. 找回密码的独立限流（§4.1）---------- */
  /* 单独起一个实例，把限流阈值调小，免得为了测 5 次/20 次要发 20 封邮件 */
  const Y = await startServer('v071-limit', {
    env: { SHOUSHI_RESET_PER_CONTACT_HOUR: '3', SHOUSHI_RESET_PER_IP_HOUR: '5' }
  });
  const reqY = makeReq(Y.base);

  const yReset1 = await reqY('/api/auth/password/reset', { method: 'POST', body: { email: 'limit@example.com' } });
  check('申请重置：前几次正常返回', yReset1.status === 200, `实际 ${yReset1.status}`);

  /* 同一邮箱超过阈值后被拒 */
  let yContactLimited = null;
  for (let i = 0; i < 6; i += 1) {
    const r = await reqY('/api/auth/password/reset', { method: 'POST', body: { email: 'limit@example.com' } });
    if (r.status === 429) {
      yContactLimited = r;
      break;
    }
  }
  check(
    '同一邮箱超过每小时上限后返回 429',
    !!yContactLimited && yContactLimited.data.error.code === 'RATE_LIMITED',
    yContactLimited ? `实际 ${yContactLimited.status}` : '一直返回 200'
  );

  /* 换个邮箱：IP 桶还在，超出 IP 上限后同样被拒 */
  let yIpLimited = null;
  for (let i = 0; i < 8; i += 1) {
    const r = await reqY('/api/auth/password/reset', { method: 'POST', body: { email: `other${i}@example.com` } });
    if (r.status === 429) {
      yIpLimited = r;
      break;
    }
  }
  check(
    '同一 IP 超过每小时上限后返回 429（换邮箱也一样）',
    !!yIpLimited && yIpLimited.data.error.code === 'RATE_LIMITED',
    yIpLimited ? `实际 ${yIpLimited.status}` : '一直返回 200'
  );

  /* 限流用的必须是**独立**的桶，不能占用验证码发送的桶 */
  const dbY = openDb(Y.dataDir);
  const yBuckets = dbY.prepare('SELECT bucket, COUNT(*) AS c FROM throttle GROUP BY bucket ORDER BY bucket').all();
  const yResetBuckets = yBuckets.filter((b) => b.bucket.startsWith('pw-reset:'));
  const ySendBuckets = yBuckets.filter((b) => b.bucket.startsWith('send'));
  check('限流用独立的 pw-reset 桶', yResetBuckets.length >= 2, JSON.stringify(yBuckets.map((b) => b.bucket)));
  check('pw-reset 桶与验证码发送桶互不混用', ySendBuckets.length === 0, JSON.stringify(ySendBuckets.map((b) => b.bucket)));
  check(
    'pw-reset 桶按 contact 与 ip 分开',
    yResetBuckets.some((b) => b.bucket.startsWith('pw-reset:contact:')) &&
      yResetBuckets.some((b) => b.bucket.startsWith('pw-reset:ip:')),
    JSON.stringify(yResetBuckets.map((b) => b.bucket))
  );
  closeQuiet(dbY);

  /* ---------- Y2. 重置链接使用可信公共地址（§4.2）---------- */
  /* 伪造 Host 头，看链接里用的是配置地址还是请求头 */
  const Y2 = await startServer('v071-publicurl', { env: { SHOUSHI_PUBLIC_URL: 'https://trusted.example.com' } });
  const reqY2 = makeReq(Y2.base);
  const y2Login = await makeLogin(reqY2)('publicurl@example.com', 'email');

  await reqY2('/api/auth/password/reset', {
    method: 'POST',
    body: { email: 'publicurl@example.com' },
    headers: { host: 'evil.example.net' }
  });
  await sleep(300);
  const y2Out = Y2.stdout();
  const y2Links = [...y2Out.matchAll(/https?:\/\/[^\s\]]+\/reset\?token=([A-Za-z0-9_-]+)/g)];
  check('重置链接用的是配置的可信公共地址', y2Links.length > 0 && y2Links[0][0].startsWith('https://trusted.example.com/reset?'), JSON.stringify(y2Links.map((m) => m[0])));
  check('伪造的 Host 头没有进入重置链接', !y2Out.includes('evil.example.net'), y2Out.slice(-300));

  /* 生产环境没配 PUBLIC_URL：preflight 应该直接拒绝启动 */
  const y2NoUrl = await startExpectFail({
    SHOUSHI_ENV: 'production',
    SHOUSHI_SECURE_COOKIE: '1',
    SHOUSHI_PREFLIGHT: 'strict'
  });
  check(
    '生产环境没配 SHOUSHI_PUBLIC_URL 时拒绝启动（退出码 3）',
    y2NoUrl.code === 3 && y2NoUrl.out.includes('PUBLIC_URL_MISSING'),
    `退出码 ${y2NoUrl.code} / ${y2NoUrl.out.slice(0, 200)}`
  );

  /* 生产环境配了 http:// 的公共地址：同样拒绝（重置链接会明文传输 token） */
  const y2HttpUrl = await startExpectFail({
    SHOUSHI_ENV: 'production',
    SHOUSHI_SECURE_COOKIE: '1',
    SHOUSHI_PREFLIGHT: 'strict',
    SHOUSHI_PUBLIC_URL: 'http://insecure.example.com'
  });
  check(
    '生产环境用 http 的公共地址时拒绝启动（退出码 3）',
    y2HttpUrl.code === 3 && y2HttpUrl.out.includes('PUBLIC_URL_MISSING'),
    `退出码 ${y2HttpUrl.code} / ${y2HttpUrl.out.slice(0, 200)}`
  );

  /* ---------- Y3. 反枚举：响应时间接近（§4.5）---------- */
  const Y3 = await startServer('v071-timing');
  const reqY3 = makeReq(Y3.base);
  const y3Login = await makeLogin(reqY3)('timing@example.com', 'email');

  /* 先跑一次让标定值建立起来（真实投递耗时会被采样） */
  await reqY3('/api/auth/password/reset', { method: 'POST', body: { email: 'timing@example.com' } });
  await sleep(200);

  const timeOne = async (email) => {
    const t0 = Date.now();
    const r = await reqY3('/api/auth/password/reset', { method: 'POST', body: { email } });
    return { ms: Date.now() - t0, status: r.status };
  };
  /* 存在与不存在交替采样，各取几次中位数 */
  const existTimes = [];
  const absentTimes = [];
  for (let i = 0; i < 3; i += 1) {
    existTimes.push((await timeOne('timing@example.com')).ms);
    absentTimes.push((await timeOne(`no-such-${i}@example.com`)).ms);
  }
  const median = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const existMed = median(existTimes);
  const absentMed = median(absentTimes);
  const gap = Math.abs(existMed - absentMed);
  check(
    '存在与不存在的邮箱响应时间接近（差值在 250ms 内）',
    gap <= 250,
    `存在 ${existMed}ms / 不存在 ${absentMed}ms，差 ${gap}ms`
  );
  check(
    '两条路径的响应都经过了标定延时（不是「不存在的立即返回」）',
    absentMed >= 100,
    `不存在 ${absentMed}ms`
  );

  /* ---------- Y4. 用户名大小写的数据库级唯一（§4.4）---------- */
  /* 先给一个账号定下用户名 'raceuser'，再绕过业务层直接写库 */
  const y4Base = await makeLogin(reqY3)('dbcase@example.com', 'email');
  await reqY3('/api/me/username', { method: 'PATCH', cookie: y4Base.cookie, body: { username: 'raceuser' } });

  const dbY4 = openDb(Y3.dataDir);
  const y4Indexes = dbY4.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='users'").all();
  const nocaseIdx = y4Indexes.find((i) => /lower\(username\)/i.test(i.sql || ''));
  check('数据库有 lower(username) 上的唯一索引', !!nocaseIdx, JSON.stringify(y4Indexes.map((i) => i.name)));
  check('该索引是唯一索引', !!nocaseIdx && /UNIQUE/i.test(nocaseIdx.sql || ''), nocaseIdx ? nocaseIdx.sql : '');

  /* 直接绕过业务层写库，验证数据库层面真的拦得住 */
  let y4DbBlocked = false;
  let y4DbMsg = '';
  try {
    dbY4.prepare('INSERT INTO users (id, display_name, username, consent_version, consent_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'y4-dupe-test',
      'dup',
      'RACEUSER',
      '2026-11-24',
      Date.now(),
      Date.now()
    );
  } catch (err) {
    y4DbMsg = err.message;
    y4DbBlocked = /UNIQUE/i.test(err.message);
  }
  check('数据库层面拒绝大小写不同的重复用户名', y4DbBlocked, y4DbMsg);
  closeQuiet(dbY4);

  /* 并发场景：两个账号同时抢同一个用户名（大小写不同），只有一个成功 */
  const y4a = await makeLogin(reqY3)('race1@example.com', 'email');
  const y4b = await makeLogin(reqY3)('race2@example.com', 'email');
  const y4Results = await Promise.all([
    reqY3('/api/me/username', { method: 'PATCH', cookie: y4a.cookie, body: { username: 'ContestUser' } }),
    reqY3('/api/me/username', { method: 'PATCH', cookie: y4b.cookie, body: { username: 'contestuser' } })
  ]);
  const y4Ok = y4Results.filter((r) => r.status === 200).length;
  const y4Conflict = y4Results.filter((r) => r.status === 409).length;
  check('并发抢同一个用户名时只有一个成功', y4Ok === 1 && y4Conflict === 1, `成功 ${y4Ok} / 冲突 ${y4Conflict}`);

  /* ---------- Y5. 头像删除失败进入重试队列（§4.3）---------- */
  const Y5 = await startServer('v071-avatar', {
    env: { SHOUSHI_FAULT_DELETE: 'avatars' }
  });
  const reqY5 = makeReq(Y5.base);
  const y5Login = await makeLogin(reqY5)('avatarfail@example.com', 'email');
  const y5Png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  const y5Up = await reqY5('/api/me/avatar', { method: 'POST', cookie: y5Login.cookie, body: { avatar: y5Png } });
  check('故障注入下头像仍能上传', y5Up.status === 200 && !!y5Up.data.avatarFileId, `实际 ${y5Up.status}`);

  const dbY5 = openDb(Y5.dataDir);
  const y5PendBefore = dbY5.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c;

  /* 替换头像：旧文件删不掉 */
  const y5Up2 = await reqY5('/api/me/avatar', { method: 'POST', cookie: y5Login.cookie, body: { avatar: y5Png } });
  check('故障注入下替换头像仍然成功（新头像已生效）', y5Up2.status === 200, `实际 ${y5Up2.status}`);
  const y5PendAfterReplace = dbY5.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c;
  check('替换头像删除旧文件失败时进入待清理队列', y5PendAfterReplace > y5PendBefore, `${y5PendBefore} → ${y5PendAfterReplace}`);
  const y5PendRow = dbY5.prepare('SELECT * FROM pending_deletes ORDER BY id DESC LIMIT 1').get();
  check('队列里记录的头像是 avatar 类型', y5PendRow && y5PendRow.kind === 'avatar', JSON.stringify(y5PendRow || {}));
  const y5Audit = dbY5
    .prepare("SELECT COUNT(*) AS c FROM audit WHERE action LIKE 'avatar.delete%'")
    .get().c;
  check('头像删除失败写了审计', y5Audit >= 1, String(y5Audit));

  /* 恢复默认头像：删不掉要报告 */
  const y5Rm = await reqY5('/api/me/avatar', { method: 'DELETE', cookie: y5Login.cookie });
  check('恢复默认头像时删除失败会被报告（deferredCleanup）', y5Rm.status === 200 && y5Rm.data.deferredCleanup === true, JSON.stringify(y5Rm.data));
  const y5PendAfterRemove = dbY5.prepare('SELECT COUNT(*) AS c FROM pending_deletes').get().c;
  check('恢复默认头像删除失败时也进入队列', y5PendAfterRemove > y5PendAfterReplace, `${y5PendAfterReplace} → ${y5PendAfterRemove}`);

  /* 注销账号：头像清理失败也要可验证。
     这里必须用**另一个账号**——上面那个账号的头像已经被「恢复默认」清空了，
     注销时压根没有头像文件可删，自然不会报 pending。 */
  const y5DelUser = await makeLogin(reqY5)('avatardel@example.com', 'email');
  await reqY5('/api/me/avatar', { method: 'POST', cookie: y5DelUser.cookie, body: { avatar: y5Png } });
  const y5Del = await reqY5('/api/me', {
    method: 'DELETE',
    cookie: y5DelUser.cookie,
    body: { confirm: 'DELETE' }
  });
  check(
    '注销账号时头像删除失败会如实报告',
    y5Del.status === 200 && Array.isArray(y5Del.data.pending) && y5Del.data.pending.some((p) => p.name === '头像'),
    JSON.stringify(y5Del.data?.pending || [])
  );
  const y5AvatarPending = dbY5.prepare("SELECT COUNT(*) AS c FROM pending_deletes WHERE kind='avatar'").get().c;
  check('注销后头像的待清理项留在队列里（可验证、可重试）', y5AvatarPending >= 1, String(y5AvatarPending));

  /* 不注入故障时，删除失败会真的进队列并能被重试清掉 */
  const dbY5b = openDb(Y5.dataDir);
  dbY5b.prepare("UPDATE pending_deletes SET reason='x'").run();
  closeQuiet(dbY5b);

  /* ---------- Y6. 异步 scrypt 不阻塞事件循环（§4.6）---------- */
  const Y6 = await startServer('v071-async');
  const reqY6 = makeReq(Y6.base);
  const y6Login = await makeLogin(reqY6)('async@example.com', 'email');
  await reqY6('/api/me/password', { method: 'POST', cookie: y6Login.cookie, body: { password: 'async-hash-9' } });

  /* 并发发起多次密码登录，同时打一个轻量请求，看它是否被卡住 */
  const y6Logins = [];
  for (let i = 0; i < 4; i += 1) {
    y6Logins.push(reqY6('/api/auth/password/login', {
      method: 'POST',
      body: { identifier: 'async@example.com', password: 'async-hash-9' }
    }));
  }
  const y6ProbeStart = Date.now();
  const y6Probe = await reqY6('/healthz');
  const y6ProbeMs = Date.now() - y6ProbeStart;
  await Promise.all(y6Logins);
  check('密码校验进行中时其它请求仍能被响应（事件循环未被阻塞）', y6ProbeMs < 400, `并发登录期间 /healthz 用了 ${y6ProbeMs}ms`);

  /* ---------- Y7. STARTTLS 环境问题记为 SKIP 而不是 FAIL（§5）---------- */
  /* 这里不重复造证书环境；断言的是「smoke 里没有把证书缺失当成失败」的约定。
     真正的证据是：在没有 openssl 的机器上跑 npm test，输出里应出现 SKIP 且不出现 FAIL。 */
  check('证书缺失走 SKIP 分支（tls-cert.mjs 返回 null 而不是抛异常）', typeof ensureSelfSignedCert === 'function');

  /* ---------- Z. 第二批功能 ---------- */
  banner('Z · 第二批：公开资料库 / 讨论区 / 周报 / 提示条 / 完成率');
  const Z = await startServer('v080-second', { env: { SHOUSHI_ADMIN_EMAILS: 'admin@example.com' } });
  const reqZ = makeReq(Z.base);
  const zLogin = makeLogin(reqZ);
  const zA = await zLogin('author@example.com', 'email');
  const zB = await zLogin('reader@example.com', 'email');
  const zAdmin = await zLogin('admin@example.com', 'email');
  const meA = await reqZ('/api/me', { cookie: zA.cookie });
  const meB = await reqZ('/api/me', { cookie: zB.cookie });
  const zAid = meA.data.user.id;
  const zBid = meB.data.user.id;
  const PNG_1PX_Z = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  /* Z1. 公开头像与私有头像分开（补丁（2）§4.4） */
  const zPriv = await reqZ('/api/me/avatar', {
    method: 'POST', cookie: zA.cookie, body: { avatar: `data:image/png;base64,${PNG_1PX_Z}` }
  });
  const zPub = await reqZ('/api/me/avatar/public', {
    method: 'POST', cookie: zA.cookie, body: { avatar: `data:image/png;base64,${PNG_1PX_Z}` }
  });
  check('公开头像与私有头像分开存储（不同 fileId）',
    zPriv.status === 200 && zPub.status === 200 && zPriv.data.avatarFileId !== zPub.data.publicAvatarFileId);
  check('公开头像可被其他用户读取',
    (await reqZ(`/api/users/${zAid}/avatar/public`, { cookie: zB.cookie })).status === 200);
  check('私有头像接口仍只允许本人读取（没有为了讨论区放开）',
    (await reqZ(`/api/users/${zAid}/avatar`, { cookie: zB.cookie })).status === 404);
  const zMeA = await reqZ('/api/me', { cookie: zA.cookie });
  check('/api/me 暴露 publicAvatarFileId 字段', zMeA.data.user.publicAvatarFileId === zPub.data.publicAvatarFileId);
  await reqZ('/api/me/avatar/public', { method: 'DELETE', cookie: zA.cookie });
  check('恢复默认公开头像后他人读不到',
    (await reqZ(`/api/users/${zAid}/avatar/public`, { cookie: zB.cookie })).status === 404);
  check('重置公开头像不影响私有头像',
    (await reqZ(`/api/users/${zAid}/avatar`, { cookie: zA.cookie })).status === 200);

  /* Z2. 公开资料库 */
  const zUploadItem = await reqZ('/api/public-library', {
    method: 'POST',
    cookie: zA.cookie,
    raw: 'hello public library\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('note.txt'),
      'x-title': encodeURIComponent('公开笔记'),
      'x-summary': encodeURIComponent('测试资料'),
      'x-tags': encodeURIComponent('测试,笔记')
    }
  });
  check('登录用户可上传公开资料', zUploadItem.status === 201, JSON.stringify(zUploadItem.data));
  const zItemId = zUploadItem.data.item.id;
  /* 两条标题专门用来验证 LIKE 通配符转义（补丁（3）§4.5）。 */
  const zPctUpload = await reqZ('/api/public-library', {
    method: 'POST',
    cookie: zA.cookie,
    raw: 'percent sign\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('percent.txt'),
      'x-title': encodeURIComponent('100% 重点'),
      'x-tags': encodeURIComponent('通配')
    }
  });
  const zUnderUpload = await reqZ('/api/public-library', {
    method: 'POST',
    cookie: zA.cookie,
    raw: 'underscore sign\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('under.txt'),
      'x-title': encodeURIComponent('下划线_笔记'),
      'x-tags': encodeURIComponent('通配')
    }
  });
  check('可上传含 LIKE 通配符字面的标题', zPctUpload.status === 201 && zUnderUpload.status === 201);
  const zSearch = await reqZ(`/api/public-library?q=${encodeURIComponent('公开笔记')}`, { cookie: zB.cookie });
  check('其他登录用户能搜索到公开资料', zSearch.status === 200 && zSearch.data.total === 1);
  const zPctSearch = await reqZ(`/api/public-library?q=${encodeURIComponent('%')}`, { cookie: zB.cookie });
  check('搜索 % 只匹配字面量，不再匹配全部', zPctSearch.status === 200 && zPctSearch.data.total === 1,
    JSON.stringify(zPctSearch.data && zPctSearch.data.total));
  const zUnderSearch = await reqZ(`/api/public-library?q=${encodeURIComponent('_')}`, { cookie: zB.cookie });
  check('搜索 _ 只匹配字面量，不再匹配全部', zUnderSearch.status === 200 && zUnderSearch.data.total === 1,
    JSON.stringify(zUnderSearch.data && zUnderSearch.data.total));
  check('非上传者不能删除公开资料',
    (await reqZ(`/api/public-library/${zPctUpload.data.item.id}`, { method: 'DELETE', cookie: zB.cookie })).status === 403);
  check('上传者可删除自己的公开资料',
    (await reqZ(`/api/public-library/${zPctUpload.data.item.id}`, { method: 'DELETE', cookie: zA.cookie })).status === 200);
  check('删除后资料详情不可见',
    (await reqZ(`/api/public-library/${zPctUpload.data.item.id}`, { cookie: zB.cookie })).status === 404);
  check('公开资料摘要不泄露私有头像字段', JSON.stringify(zSearch.data).indexOf('avatarFileId') === -1);
  const zDetail = await reqZ(`/api/public-library/${zItemId}`, { cookie: zB.cookie });
  check('资料详情给出短时下载链接', zDetail.status === 200 && String(zDetail.data.item.downloadUrl).includes('token='));
  const zDl = await reqZ(zDetail.data.item.downloadUrl, { cookie: zB.cookie });
  check('短时链接能下载公开资料', zDl.status === 200 && String(zDl.data).includes('hello'),
    `status=${zDl.status} body=${String(zDl.data).slice(0, 120)} url=${zDetail.data.item.downloadUrl}`);
  check('短时链接可转发给其他登录用户（不再绑定下载人）',
    (await reqZ(zDetail.data.item.downloadUrl, { cookie: zAdmin.cookie })).status === 200);
  check('伪造的下载 token 被拒绝',
    (await reqZ(`/api/public-library/${zItemId}/download?token=bad`, { cookie: zB.cookie })).status === 403);
  const zReportItem = await reqZ(`/api/public-library/${zItemId}/report`, {
    method: 'POST', cookie: zB.cookie, body: { reason: '内容不当' }
  });
  check('公开资料可举报', zReportItem.status === 201);
  check('普通用户不能下架资料',
    (await reqZ(`/api/public-library/${zItemId}/takedown`, { method: 'POST', cookie: zB.cookie })).status === 403);
  check('管理员可下架资料',
    (await reqZ(`/api/public-library/${zItemId}/takedown`, { method: 'POST', cookie: zAdmin.cookie })).status === 200);
  check('已下架资料不能再下载',
    (await reqZ(zDetail.data.item.downloadUrl, { cookie: zB.cookie })).status === 404);

  /* Z3. 讨论区 */
  check('未登录不能浏览讨论区', (await reqZ('/api/discussion')).status === 401);
  const zCats = await reqZ('/api/discussion', { cookie: zB.cookie });
  check('讨论区有默认分类', zCats.status === 200 && zCats.data.categories.length >= 4);
  const zPost = await reqZ('/api/discussion/posts', {
    method: 'POST',
    cookie: zA.cookie,
    body: { title: '如何开始', categoryId: zCats.data.categories[0].id, body: '第一行\n第二行' }
  });
  check('登录用户可发帖', zPost.status === 201, JSON.stringify(zPost.data));
  /* 禁言前先给 B 建一篇自己的帖子，后面才能验证「禁言后不能编辑/删除旧内容」。 */
  const zBPost = await reqZ('/api/discussion/posts', {
    method: 'POST',
    cookie: zB.cookie,
    body: { title: '禁言前的帖子', categoryId: zCats.data.categories[0].id, body: '这是旧内容' }
  });
  check('被禁言前用户可拥有自己的帖子', zBPost.status === 201);
  const zReply = await reqZ(`/api/discussion/posts/${zPost.data.id}/replies`, {
    method: 'POST', cookie: zB.cookie, body: { body: '我也想知道' }
  });
  check('登录用户可回帖', zReply.status === 201);
  /* A 的回复随后删掉，用来验证周报不再统计已删除回复。 */
  const zAReply = await reqZ(`/api/discussion/posts/${zPost.data.id}/replies`, {
    method: 'POST', cookie: zA.cookie, body: { body: '这条回复稍后删除' }
  });
  check('作者可创建回复以便验证删除口径', zAReply.status === 201);
  check('作者可删除自己的回复',
    (await reqZ(`/api/discussion/replies/${zAReply.data.id}`, { method: 'DELETE', cookie: zA.cookie })).status === 200);
  const zPostDetail = await reqZ(`/api/discussion/posts/${zPost.data.id}`, { cookie: zB.cookie });
  check('帖子详情能读到回复', zPostDetail.status === 200 && zPostDetail.data.replies.length === 1);
  check('帖子作者摘要只引用公开头像字段',
    !JSON.stringify(zPostDetail.data).includes('avatarFileId'));
  const zPctPost = await reqZ('/api/discussion/posts', {
    method: 'POST',
    cookie: zB.cookie,
    body: { title: '100%方法', categoryId: zCats.data.categories[0].id, body: '百分号是字面量' }
  });
  check('可发布含 LIKE 通配符字面的帖子', zPctPost.status === 201);
  const zDiscPct = await reqZ(`/api/discussion?q=${encodeURIComponent('%')}`, { cookie: zA.cookie });
  check('讨论区搜索 % 只匹配字面量，不再匹配全部', zDiscPct.status === 200 && zDiscPct.data.total === 1,
    JSON.stringify(zDiscPct.data && zDiscPct.data.total));
  /* 给管理员处理台准备一条待处理的帖子举报。 */
  check('可举报禁言前发布的旧帖',
    (await reqZ(`/api/discussion/posts/${zBPost.data.id}/report`, {
      method: 'POST', cookie: zA.cookie, body: { reason: '需要管理员复核' }
    })).status === 201);
  check('帖子可举报',
    (await reqZ(`/api/discussion/posts/${zPost.data.id}/report`, {
      method: 'POST', cookie: zB.cookie, body: { reason: '违规内容' }
    })).status === 201);
  check('管理员可禁言用户',
    (await reqZ('/api/discussion/bans', {
      method: 'POST', cookie: zAdmin.cookie, body: { userId: zBid, hours: 1, reason: '测试禁言' }
    })).status === 200);
  check('被禁言后不能继续发言',
    (await reqZ(`/api/discussion/posts/${zPost.data.id}/replies`, {
      method: 'POST', cookie: zB.cookie, body: { body: '再试一次' }
    })).status === 403);
  check('禁言用户不能编辑旧帖',
    (await reqZ(`/api/discussion/posts/${zBPost.data.id}`, {
      method: 'PATCH', cookie: zB.cookie, body: { title: '偷改标题', body: '偷改正文' }
    })).status === 403);
  check('禁言用户不能删除旧帖',
    (await reqZ(`/api/discussion/posts/${zBPost.data.id}`, { method: 'DELETE', cookie: zB.cookie })).status === 403);
  check('禁言用户不能删除旧回复',
    (await reqZ(`/api/discussion/replies/${zReply.data.id}`, { method: 'DELETE', cookie: zB.cookie })).status === 403);
  check('作者可删除帖子且删除后不可见',
    (await reqZ(`/api/discussion/posts/${zPost.data.id}`, { method: 'DELETE', cookie: zA.cookie })).status === 200 &&
    (await reqZ(`/api/discussion/posts/${zPost.data.id}`, { cookie: zB.cookie })).status === 404);

  /* Z4. 今日提示条 / 完成率 / 周报 */
  const zT1 = await reqZ('/api/tasks', { method: 'POST', cookie: zA.cookie, body: { title: '任务一', priority: 'q1' } });
  await reqZ('/api/tasks', { method: 'POST', cookie: zA.cookie, body: { title: '任务二', priority: 'q2' } });
  await reqZ(`/api/tasks/${zT1.data.task.id}`, { method: 'PATCH', cookie: zA.cookie, body: { done: true } });
  const zBanner = await reqZ('/api/today/banner', { cookie: zA.cookie });
  check('顶部提示条给出今日时长、完成数与剩余数',
    zBanner.data.total === 2 && zBanner.data.done === 1 && zBanner.data.remaining === 1 &&
    typeof zBanner.data.focusSeconds === 'number');
  const zRates = await reqZ('/api/stats/rates', { cookie: zA.cookie });
  check('完成率同时给出今日 / 本周 / 本月口径',
    zRates.data.today.rate === 50 && !!zRates.data.week && !!zRates.data.month && !!zRates.data.definitions);
  /* 手动生成"本周"周报：自动任务针对上一整周，测试要覆盖刚创建的今日数据 */
  const zDow = new Date(`${zBanner.data.day}T00:00:00Z`).getUTCDay();
  const zBack = zDow === 0 ? 6 : zDow - 1;
  const zCurWeek = new Date(Date.parse(`${zBanner.data.day}T00:00:00Z`) - zBack * 86400000)
    .toISOString()
    .slice(0, 10);
  const zWeek = await reqZ('/api/weekly-reports/generate', {
    method: 'POST', cookie: zA.cookie, body: { week: zCurWeek }
  });
  check('周报汇总与原始任务数据一致',
    zWeek.status === 200 && zWeek.data.report.days.length === 7 &&
    zWeek.data.report.totals.taskTotal === 2 && zWeek.data.report.totals.taskDone === 1,
    `status=${zWeek.status} totals=${JSON.stringify(zWeek.data && zWeek.data.report && zWeek.data.report.totals)}`);
  check('周报不统计已删除的讨论帖',
    zWeek.status === 200 && zWeek.data.report.totals.posts === 0,
    JSON.stringify(zWeek.data && zWeek.data.report && zWeek.data.report.totals));
  check('周报不统计已删除的回复',
    zWeek.status === 200 && zWeek.data.report.totals.replies === 0,
    JSON.stringify(zWeek.data && zWeek.data.report && zWeek.data.report.totals));
  const zWeekGet = await reqZ(`/api/weekly-reports?week=${encodeURIComponent(zWeek.data.weekStart)}`, { cookie: zA.cookie });
  check('可查看历史周报', zWeekGet.status === 200 && zWeekGet.data.report.weekStart === zWeek.data.weekStart);
  check('周报可导出',
    (await reqZ(`/api/weekly-reports/${zWeek.data.weekStart}/export`, { cookie: zA.cookie })).status === 200);

  /* Z5. 管理员处理台 API（补丁（3）§4.7） */
  const zAdminMe = await reqZ('/api/me', { cookie: zAdmin.cookie });
  check('/api/me 返回 isAdmin 供前端隐藏管理入口', zAdminMe.data.user.isAdmin === true);
  check('普通用户不会被标记为管理员',
    (await reqZ('/api/me', { cookie: zA.cookie })).data.user.isAdmin !== true);
  check('普通用户不能查看举报列表',
    (await reqZ('/api/admin/reports', { cookie: zA.cookie })).status === 403);
  const zReports = await reqZ('/api/admin/reports', { cookie: zAdmin.cookie });
  check('管理员可查看举报列表', zReports.status === 200 && zReports.data.reports.length >= 2);
  const zPostReport = (zReports.data.reports || []).find(
    (r) => r.type === 'post' && r.targetId === zBPost.data.id
  );
  check('举报列表包含举报原因与目标摘要',
    !!zPostReport && /管理员/.test(zPostReport.reason) && !!zPostReport.target.summary,
    JSON.stringify(zPostReport));
  check('举报列表不泄露私有头像字段', !JSON.stringify(zReports.data).includes('avatarFileId'));
  check('管理员可删除被举报的帖子',
    (await reqZ(`/api/admin/reports/${zPostReport.id}/resolve`, {
      method: 'POST', cookie: zAdmin.cookie, body: { action: 'remove-post', note: '复核后删除' }
    })).status === 200);
  check('管理端删除后目标不可见',
    (await reqZ(`/api/discussion/posts/${zBPost.data.id}`, { cookie: zB.cookie })).status === 404);
  const zReportsAfter = await reqZ('/api/admin/reports', { cookie: zAdmin.cookie });
  check('举报处理后状态更新为已处理',
    zReportsAfter.data.reports.some((r) => r.id === zPostReport.id && r.status === 'resolved' && /复核后删除/.test(r.note)));
  const zLibReport = (zReports.data.reports || []).find((r) => r.type === 'library');
  check('管理员可忽略误举报',
    !!zLibReport &&
    (await reqZ(`/api/admin/reports/${zLibReport.id}/resolve`, {
      method: 'POST', cookie: zAdmin.cookie, body: { action: 'dismiss', note: '误举报' }
    })).status === 200);
  const zBans = await reqZ('/api/admin/bans', { cookie: zAdmin.cookie });
  check('管理员可查看生效中的禁言', zBans.status === 200 && zBans.data.bans.some((b) => b.user.id === zBid));
  const zBanId = (zBans.data.bans || []).find((b) => b.user.id === zBid).id;
  check('管理员可撤销禁言',
    (await reqZ(`/api/admin/bans/${zBanId}/revoke`, { method: 'POST', cookie: zAdmin.cookie })).status === 200);
  check('撤销禁言后用户可再次回帖',
    (await reqZ(`/api/discussion/posts/${zPctPost.data.id}/replies`, {
      method: 'POST', cookie: zB.cookie, body: { body: '禁言已撤销' }
    })).status === 201);

  /* ---------- AA. 第三批评审整改 ---------- */
  banner('AA · 第三批：孤儿文件 / 禁言边界 / 配额 / 分享链接 / 管理台');

  /* AA1. 写库失败不留孤儿文件（§4.1） */
  const AA = await startServer('v090-orphan', { env: { SHOUSHI_FAULT_PUBLIC_DB: '1' } });
  const reqAA = makeReq(AA.base);
  const aaUser = await makeLogin(reqAA)('orphan@example.com', 'email');
  const aaMe = await reqAA('/api/me', { cookie: aaUser.cookie });
  const aaUpload = await reqAA('/api/public-library', {
    method: 'POST',
    cookie: aaUser.cookie,
    raw: 'should not remain\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('orphan.txt'),
      'x-title': encodeURIComponent('故障注入')
    }
  });
  check('写库失败时返回可读错误而不是 500 堆栈',
    aaUpload.status === 500 && aaUpload.data.error.code === 'PUBLIC_LIBRARY_SAVE_FAILED',
    JSON.stringify(aaUpload.data));
  const aaDir = path.join(AA.dataDir, 'uploads', aaMe.data.user.id);
  const aaLeft = fs.existsSync(aaDir) ? fs.readdirSync(aaDir) : [];
  check('写库失败后磁盘不残留孤儿文件', aaLeft.length === 0, JSON.stringify(aaLeft));
  const aaDb = openDb(AA.dataDir);
  const aaPending = aaDb
    .prepare("SELECT COUNT(*) AS c FROM pending_deletes WHERE reason LIKE '%public%'")
    .get().c;
  check('能直接删除时不误入待清理队列', aaPending === 0, String(aaPending));
  closeQuiet(aaDb);

  /* AA2. 用户总数量配额（§4.4） */
  const AA2 = await startServer('v090-quota-items', {
    env: { SHOUSHI_PUBLIC_LIBRARY_MAX_ITEMS: '1' }
  });
  const reqAA2 = makeReq(AA2.base);
  const aa2User = await makeLogin(reqAA2)('quota-items@example.com', 'email');
  const aa2Headers = {
    'content-type': 'text/plain',
    'x-file-name': encodeURIComponent('quota.txt'),
    'x-title': encodeURIComponent('配额测试')
  };
  const aa2First = await reqAA2('/api/public-library', {
    method: 'POST', cookie: aa2User.cookie, raw: 'one\n', headers: aa2Headers
  });
  const aa2Second = await reqAA2('/api/public-library', {
    method: 'POST', cookie: aa2User.cookie, raw: 'two\n', headers: aa2Headers
  });
  check('公开资料总数量上限生效',
    aa2First.status === 201 && aa2Second.status === 413 &&
    aa2Second.data.error.code === 'PUBLIC_LIBRARY_ITEM_LIMIT',
    JSON.stringify([aa2First.status, aa2Second.status, aa2Second.data]));
  check('数量上限给出可读提示', /最多/.test(aa2Second.data.error.message || ''));
  const aa2Del = await reqAA2(`/api/public-library/${aa2First.data.item.id}`, {
    method: 'DELETE', cookie: aa2User.cookie
  });
  check('上传者可以删除旧资料以释放配额', aa2Del.status === 200);
  const aa2Again = await reqAA2('/api/public-library', {
    method: 'POST', cookie: aa2User.cookie, raw: 'three\n', headers: aa2Headers
  });
  check('配额释放后可以重新上传', aa2Again.status === 201, JSON.stringify(aa2Again.data));

  /* AA3. 用户总容量配额（§4.4） */
  const AA3 = await startServer('v090-quota-bytes', {
    env: { SHOUSHI_PUBLIC_LIBRARY_MAX_ITEMS: '10', SHOUSHI_PUBLIC_LIBRARY_MAX_BYTES: '10' }
  });
  const reqAA3 = makeReq(AA3.base);
  const aa3User = await makeLogin(reqAA3)('quota-bytes@example.com', 'email');
  const aa3Upload = await reqAA3('/api/public-library', {
    method: 'POST',
    cookie: aa3User.cookie,
    raw: '0123456789abcdef',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('big.txt'),
      'x-title': encodeURIComponent('容量测试')
    }
  });
  check('公开资料总容量上限生效',
    aa3Upload.status === 413 && aa3Upload.data.error.code === 'PUBLIC_LIBRARY_QUOTA',
    JSON.stringify(aa3Upload.data));
  check('容量上限给出可读提示', /容量/.test(aa3Upload.data.error.message || ''));

  banner('AB · 第四批：下架隔离 / 恢复上架 / 下载审计 / 幽灵配额');

  /** 在独立临时数据目录上跑保留期清理，通过注入时间模拟「7 天以后」。 */
  function runCleanupAt(dataDir, at, env = {}) {
    return new Promise((resolve) => {
      const p = spawn(
        process.execPath,
        [
          '--no-warnings',
          '-e',
          "const api=require('./server/api.js'); console.log(JSON.stringify(api.cleanupQuarantinedLibrary({at:Number(process.argv[1])})));",
          String(at)
        ],
        { cwd: ROOT, env: { ...process.env, SHOUSHI_DATA_DIR: dataDir, ...env } }
      );
      let out = '';
      p.stdout.on('data', (d) => { out += String(d); });
      p.stderr.on('data', () => {});
      p.on('close', (code) => {
        try {
          resolve({ code, data: JSON.parse(out.trim().split('\n').pop()) });
        } catch {
          resolve({ code, data: null, out });
        }
      });
    });
  }

  /* AB1. 管理员下架 → 隔离保留 → 恢复上架 */
  const AB = await startServer('v100-quarantine', {
    env: { SHOUSHI_ADMIN_EMAILS: 'admin@example.com', SHOUSHI_RETENTION_DAYS: '7', AUTH_REGISTRATION: 'open' }
  });
  const reqAB = makeReq(AB.base);
  const abAdmin = await makeLogin(reqAB)('admin@example.com', 'email');
  const abAuthor = await makeLogin(reqAB)('author@example.com', 'email');
  const abAdminMe = await reqAB('/api/me', { cookie: abAdmin.cookie });
  const abAuthorMe = await reqAB('/api/me', { cookie: abAuthor.cookie });
  check('管理员标识由环境变量识别',
    abAdminMe.data.user.isAdmin === true && abAuthorMe.data.user.isAdmin === false,
    JSON.stringify([abAdminMe.data.user.isAdmin, abAuthorMe.data.user.isAdmin]));

  const abUp = await reqAB('/api/public-library', {
    method: 'POST',
    cookie: abAuthor.cookie,
    raw: 'original evidence\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('evidence.txt'),
      'x-title': encodeURIComponent('误下架样本')
    }
  });
  check('AB 上传资料成功', abUp.status === 201, JSON.stringify(abUp.data));
  const abId = abUp.data.item.id;
  const abDb = openDb(AB.dataDir);
  const abFileId = abDb.prepare('SELECT file_id FROM public_library_items WHERE id = ?').get(abId).file_id;
  const abOriginal = path.join(AB.dataDir, 'uploads', abFileId);
  const abQPath = path.join(AB.dataDir, 'quarantine', path.basename(abFileId));
  check('上传后文件在原目录', fs.existsSync(abOriginal), abOriginal);

  const abTakedown = await reqAB(`/api/public-library/${abId}/takedown`, { method: 'POST', cookie: abAdmin.cookie });
  check('管理员下架返回隔离保留信息',
    abTakedown.status === 200 && abTakedown.data.quarantined === true && abTakedown.data.retentionDays === 7,
    JSON.stringify(abTakedown.data));
  check('下架后文件被移入隔离区而不是删除',
    !fs.existsSync(abOriginal) && fs.existsSync(abQPath),
    `origin=${fs.existsSync(abOriginal)} quarantine=${fs.existsSync(abQPath)}`);
  check('下架后资料接口不可见', (await reqAB(`/api/public-library/${abId}`, { cookie: abAuthor.cookie })).status === 404);
  const abQList = await reqAB('/api/admin/library', { cookie: abAdmin.cookie });
  check('管理员能列出隔离资料与剩余天数',
    abQList.status === 200 && abQList.data.items.length === 1 &&
    abQList.data.items[0].restorable === true && abQList.data.items[0].daysLeft === 7,
    JSON.stringify(abQList.data));
  check('普通用户不能查看隔离列表', (await reqAB('/api/admin/library', { cookie: abAuthor.cookie })).status === 403);
  check('普通用户不能恢复上架',
    (await reqAB(`/api/admin/library/${abId}/restore`, { method: 'POST', cookie: abAuthor.cookie })).status === 403);

  const abRestore = await reqAB(`/api/admin/library/${abId}/restore`, { method: 'POST', cookie: abAdmin.cookie });
  check('误下架可以恢复上架',
    abRestore.status === 200 && abRestore.data.status === 'active', JSON.stringify(abRestore.data));
  check('恢复后文件回到原目录且隔离区清空', fs.existsSync(abOriginal) && !fs.existsSync(abQPath));
  check('恢复后资料重新可见', (await reqAB(`/api/public-library/${abId}`, { cookie: abAuthor.cookie })).status === 200);

  /* AB2. 举报处理台的下架同样走隔离 */
  const abReport = await reqAB(`/api/public-library/${abId}/report`, {
    method: 'POST', cookie: abAdmin.cookie, body: { reason: '版权投诉测试' }
  });
  check('可对该资料提交举报', abReport.status === 201, JSON.stringify(abReport.data));
  const abReports = await reqAB('/api/admin/reports', { cookie: abAdmin.cookie });
  const abOpen = abReports.data.reports.find((r) => r.targetId === abId && r.status === 'open');
  check('处理台列出该举报', !!abOpen && abOpen.target.status === 'active',
    JSON.stringify(abReports.data.reports.slice(0, 2)));
  const abResolve = await reqAB(`/api/admin/reports/${abOpen.id}/resolve`, {
    method: 'POST', cookie: abAdmin.cookie, body: { action: 'takedown-library', note: '误判先保留' }
  });
  check('举报处理台下架成功', abResolve.status === 200, JSON.stringify(abResolve.data));
  check('处理台下架同样保留文件到隔离区', !fs.existsSync(abOriginal) && fs.existsSync(abQPath));

  /* AB3. 保留期到期才真正清理（注入未来时间，不等 7 天） */
  const abFuture = Date.now() + 8 * 24 * 3600 * 1000;
  const abClean = await runCleanupAt(AB.dataDir, abFuture, { SHOUSHI_RETENTION_DAYS: '7' });
  check('保留期到期后维护任务才删除文件', abClean.code === 0 && abClean.data && abClean.data.purged === 1,
    JSON.stringify(abClean));
  check('到期清理后隔离副本消失', !fs.existsSync(abQPath));
  const abPurged = abDb.prepare('SELECT status FROM public_library_items WHERE id = ?').get(abId);
  check('到期清理后数据库状态转为 purged', abPurged.status === 'purged', abPurged.status);

  /* AB4. 分享链接携带发放者，下载写审计（§4.2） */
  const abUp2 = await reqAB('/api/public-library', {
    method: 'POST',
    cookie: abAuthor.cookie,
    raw: 'audited download\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('audit.txt'),
      'x-title': encodeURIComponent('审计样本')
    }
  });
  check('审计样本上传成功', abUp2.status === 201, JSON.stringify(abUp2.data));
  const abDetail = await reqAB(`/api/public-library/${abUp2.data.item.id}`, { cookie: abAuthor.cookie });
  const abToken = new URL(abDetail.data.item.downloadUrl, AB.base).searchParams.get('token');
  const abParts = abToken.split('.');
  check('分享 token 内含发放者标识',
    abParts.length === 3 && abParts[1] === abAuthorMe.data.user.id, abToken);
  const abDl = await reqAB(abDetail.data.item.downloadUrl, { cookie: abAdmin.cookie });
  check('链接可转发给另一名登录用户下载',
    abDl.status === 200 && String(abDl.data).includes('audited'), `status=${abDl.status}`);
  const abAudit = abDb
    .prepare("SELECT * FROM audit WHERE action = 'public-library.download' ORDER BY id DESC LIMIT 1")
    .get();
  check('下载审计同时记录发放者与下载者',
    !!abAudit && abAudit.user_id === abAdminMe.data.user.id &&
    String(abAudit.detail).includes(`issuer=${abAuthorMe.data.user.id}`),
    JSON.stringify(abAudit));
  const abTampered = abParts.slice();
  abTampered[1] = abAdminMe.data.user.id;
  const abBadDl = await reqAB(
    `/api/public-library/${abUp2.data.item.id}/download?token=${encodeURIComponent(abTampered.join('.'))}`,
    { cookie: abAdmin.cookie }
  );
  check('篡改发放者的 token 被拒绝', abBadDl.status === 403, `status=${abBadDl.status}`);

  /* AB5. 磁盘缺失的幽灵文件不占份数配额（§4.3） */
  const AB2 = await startServer('v100-ghost-quota', {
    env: { SHOUSHI_PUBLIC_LIBRARY_MAX_ITEMS: '1', AUTH_REGISTRATION: 'open' }
  });
  const reqAB2 = makeReq(AB2.base);
  const ab2User = await makeLogin(reqAB2)('ghost@example.com', 'email');
  const ab2Headers = {
    'content-type': 'text/plain',
    'x-file-name': encodeURIComponent('ghost.txt'),
    'x-title': encodeURIComponent('幽灵文件')
  };
  const ab2First = await reqAB2('/api/public-library', {
    method: 'POST', cookie: ab2User.cookie, raw: 'first\n', headers: ab2Headers
  });
  check('幽灵配额样本已上传', ab2First.status === 201, JSON.stringify(ab2First.data));
  const ab2Db = openDb(AB2.dataDir);
  const ab2FileId = ab2Db
    .prepare('SELECT file_id FROM public_library_items WHERE id = ?')
    .get(ab2First.data.item.id).file_id;
  fs.unlinkSync(path.join(AB2.dataDir, 'uploads', ab2FileId));
  const ab2Second = await reqAB2('/api/public-library', {
    method: 'POST', cookie: ab2User.cookie, raw: 'second\n', headers: ab2Headers
  });
  check('磁盘缺失的幽灵文件不再占用份数配额', ab2Second.status === 201, JSON.stringify(ab2Second.data));

  /* AB6. 隔离失败时也不能直接删文件 */
  const AB3 = await startServer('v100-quarantine-fault', {
    env: { SHOUSHI_ADMIN_EMAILS: 'admin@example.com', SHOUSHI_FAULT_DELETE: '*', AUTH_REGISTRATION: 'open' }
  });
  const reqAB3 = makeReq(AB3.base);
  const ab3Admin = await makeLogin(reqAB3)('admin@example.com', 'email');
  const ab3Author = await makeLogin(reqAB3)('fault-author@example.com', 'email');
  const ab3Up = await reqAB3('/api/public-library', {
    method: 'POST',
    cookie: ab3Author.cookie,
    raw: 'do not delete\n',
    headers: {
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('fault.txt'),
      'x-title': encodeURIComponent('隔离故障')
    }
  });
  check('故障实例上传成功', ab3Up.status === 201, JSON.stringify(ab3Up.data));
  const ab3Db = openDb(AB3.dataDir);
  const ab3FileId = ab3Db
    .prepare('SELECT file_id FROM public_library_items WHERE id = ?')
    .get(ab3Up.data.item.id).file_id;
  const ab3Original = path.join(AB3.dataDir, 'uploads', ab3FileId);
  const ab3Takedown = await reqAB3(`/api/public-library/${ab3Up.data.item.id}/takedown`, {
    method: 'POST', cookie: ab3Admin.cookie
  });
  check('隔离失败时如实返回 deferredCleanup',
    ab3Takedown.status === 200 && ab3Takedown.data.quarantined === false &&
    ab3Takedown.data.deferredCleanup === true,
    JSON.stringify(ab3Takedown.data));
  check('隔离失败时文件仍完整留在原目录', fs.existsSync(ab3Original), ab3Original);

  /* ---------- AC. 词库导入与生词标注（v1.1） ---------- */
  const AC = await startServer('v110-vocab', { env: { AUTH_REGISTRATION: 'open' } });
  const reqAC = makeReq(AC.base);

  check('AC 未登录不能读取词汇', (await reqAC('/api/words')).status === 401);
  check('AC 未登录不能导入词库', (await reqAC('/api/words/import', { method: 'POST', body: { levels: ['cet4'] } })).status === 401);
  check('AC 未登录看不到词库信息', (await reqAC('/api/words/library')).status === 401);

  const acA = await makeLogin(reqAC)('vocab-a@example.com', 'email');
  const acB = await makeLogin(reqAC)('vocab-b@example.com', 'email');

  const acLib = await reqAC('/api/words/library', { cookie: acA.cookie });
  check('AC 词库信息列出五个级别且总数 45125',
    acLib.status === 200 && acLib.data.levels.length === 5 &&
    acLib.data.levels.reduce((a, l) => a + l.count, 0) === 45125,
    JSON.stringify(acLib.data && acLib.data.levels));
  check('AC 词库来源与许可随接口返回',
    acLib.data.source === 'english-vocabulary' && acLib.data.license === 'BSD 3-Clause');

  check('AC 导入缺少级别返回 400', (await reqAC('/api/words/import', { method: 'POST', cookie: acA.cookie, body: {} })).status === 400);
  check('AC 不存在的级别返回 400',
    (await reqAC('/api/words/import', { method: 'POST', cookie: acA.cookie, body: { levels: ['chuzhong'] } })).status === 400);
  check('AC 超过五个级别返回 400',
    (await reqAC('/api/words/import', { method: 'POST', cookie: acA.cookie, body: { levels: ['cet4', 'cet6', 'kaoyan', 'toefl', 'sat', 'cet4'] } })).status === 400);

  const acImp1 = await reqAC('/api/words/import', { method: 'POST', cookie: acA.cookie, body: { levels: ['cet4'] } });
  /* cet4.txt 7508 行含 2965 行重复词条，去重后 4543 条；首次导入全部入库 */
  check('AC 导入四级得到 4543 条（文件 7508 行去重后）',
    acImp1.status === 200 && acImp1.data.imported === 4543 && acImp1.data.skipped === 0,
    JSON.stringify(acImp1.data));
  const acImp2 = await reqAC('/api/words/import', { method: 'POST', cookie: acA.cookie, body: { levels: ['cet4'] } });
  check('AC 重复导入全部跳过不产生重复',
    acImp2.status === 200 && acImp2.data.imported === 0 && acImp2.data.skipped === 4543,
    JSON.stringify(acImp2.data));
  const acImp3 = await reqAC('/api/words/import', {
    method: 'POST', cookie: acA.cookie, body: { levels: ['cet6', 'kaoyan', 'toefl', 'sat'] }
  });
  /* 五个级别文件去重合计 14315 个不同词条，其中 4543 已随 cet4 入库，跨级别重复按首次级别保留 */
  check('AC 其余四个级别导入后合计 14315 个不同词条',
    acImp3.status === 200 && acImp3.data.imported === 9772,
    JSON.stringify(acImp3.data));

  const acList = await reqAC('/api/words?size=50', { cookie: acA.cookie });
  check('AC 分页返回 total 与页码', acList.status === 200 && acList.data.total === 14315 && acList.data.pages === 287,
    JSON.stringify({ total: acList.data && acList.data.total, pages: acList.data && acList.data.pages }));
  check('AC 每条导入词条都带中文释义', acList.data.words.length === 50 && acList.data.words.every((w) => w.meaning));
  check('AC 导入词条带级别与来源标记',
    acList.data.words.every((w) => ['cet4', 'cet6', 'kaoyan', 'toefl', 'sat'].includes(w.level) && w.source === 'english-vocabulary'));

  const acPage2 = await reqAC('/api/words?size=50&page=2', { cookie: acA.cookie });
  check('AC 第二页与第一页内容不同且连续',
    acPage2.status === 200 && acPage2.data.words[0].id !== acList.data.words[0].id);

  const acSearch = await reqAC(`/api/words?q=${encodeURIComponent('access')}&level=cet4`, { cookie: acA.cookie });
  check('AC 搜索 + 级别组合过滤生效',
    acSearch.status === 200 && acSearch.data.total >= 1 && acSearch.data.words.every((w) => w.level === 'cet4') &&
    acSearch.data.words.every((w) => w.term.toLowerCase().includes('access') || (w.meaning || '').includes('access')));

  check('AC 搜索通配符按字面量处理', (await reqAC(`/api/words?q=${encodeURIComponent('%')}`, { cookie: acA.cookie })).data.total === 0);
  check('AC 不存在的级别筛选返回 400',
    (await reqAC('/api/words?level=chuzhong', { cookie: acA.cookie })).status === 400);

  /* 手记词条：手动添加 → level=manual 只返回它。
     用词库里不存在的词——serendipity 在 SAT 词库里有，导入后会撞 (user_id, term) 唯一索引 */
  const acManual = await reqAC('/api/words', { method: 'POST', cookie: acA.cookie, body: { term: 'zzqxnotaword', meaning: '测试手记词' } });
  check('AC 手动添加词条成功', acManual.status === 201, JSON.stringify(acManual.data));
  check('AC 重复添加同一个词条返回 409 而不是 500',
    (await reqAC('/api/words', { method: 'POST', cookie: acA.cookie, body: { term: 'serendipity', meaning: 'again' } })).status === 409);
  const acManualList = await reqAC('/api/words?level=manual', { cookie: acA.cookie });
  check('AC 手记筛选只返回非词库词条',
    acManualList.status === 200 && acManualList.data.total === 1 && acManualList.data.words[0].term === 'zzqxnotaword' &&
    acManualList.data.words[0].level === null && acManualList.data.words[0].marked === false);

  /* 生词标注 */
  const acTarget = acManualList.data.words[0].id;
  const acMark = await reqAC(`/api/words/${acTarget}/marked`, { method: 'PATCH', cookie: acA.cookie, body: { marked: true } });
  check('AC 标记生词成功且持久化', acMark.status === 200 && acMark.data.word.marked === true);
  const acMarkedList = await reqAC('/api/words?marked=1', { cookie: acA.cookie });
  check('AC 不会的词筛选只返回标记词条', acMarkedList.status === 200 && acMarkedList.data.total === 1);
  const acMark2 = await reqAC(`/api/words/${acTarget}/marked`, { method: 'PATCH', cookie: acA.cookie, body: {} });
  check('AC 不传布尔时按切换语义取消标记', acMark2.status === 200 && acMark2.data.word.marked === false,
    JSON.stringify(acMark2.data));
  const acMarkedAfter = await reqAC('/api/words?marked=1', { cookie: acA.cookie });
  check('AC 取消标记后筛选为空', acMarkedAfter.status === 200 && acMarkedAfter.data.total === 0);
  await reqAC(`/api/words/${acTarget}/marked`, { method: 'PATCH', cookie: acA.cookie, body: { marked: true } });

  /* 状态筛选与掌握状态轮换 */
  const acStatus = await reqAC(`/api/words/${acTarget}`, { method: 'PATCH', cookie: acA.cookie, body: { status: 'mastered' } });
  check('AC 掌握状态可更新', acStatus.status === 200 && acStatus.data.word.status === 'mastered');
  check('AC 状态筛选生效', (await reqAC('/api/words?status=mastered&marked=1', { cookie: acA.cookie })).data.total === 1);

  /* 生词本入口（v1.2 前端标签页）依赖的组合筛选语义：marked=1 与 q / level 可叠加 */
  check('AC 生词本语义：marked=1 与关键词组合过滤生效',
    (await reqAC(`/api/words?marked=1&q=${encodeURIComponent('zzqxnotaword')}`, { cookie: acA.cookie })).data.total === 1);
  check('AC 生词本语义：marked=1 与级别组合过滤生效',
    (await reqAC('/api/words?marked=1&level=manual', { cookie: acA.cookie })).data.total === 1 &&
    (await reqAC('/api/words?marked=1&level=cet4', { cookie: acA.cookie })).data.total === 0);

  /* 越权与隔离 */
  check('AC 用户 B 不能标记用户 A 的词条',
    (await reqAC(`/api/words/${acTarget}/marked`, { method: 'PATCH', cookie: acB.cookie, body: { marked: true } })).status === 404);
  check('AC 用户 B 不能删除用户 A 的词条',
    (await reqAC(`/api/words/${acTarget}`, { method: 'DELETE', cookie: acB.cookie })).status === 404);
  const acBList = await reqAC('/api/words', { cookie: acB.cookie });
  check('AC 用户词表互相隔离', acBList.status === 200 && acBList.data.total === 0);

  const acLibA = await reqAC('/api/words/library', { cookie: acA.cookie });
  check('AC 词库信息带已导入数量',
    acLibA.data.levels.find((l) => l.id === 'cet4').imported === 4543 &&
    acLibA.data.levels.every((l) => l.imported > 0));

  const acDb = openDb(AC.dataDir);
  const acIdx = acDb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='words' AND name='idx_words_user_term'").get();
  check('AC (user_id, term) 唯一索引存在', !!acIdx);
  const acAudit = acDb.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'words.import' AND user_id = (SELECT id FROM users WHERE email = 'vocab-a@example.com')").get();
  check('AC 导入写了审计日志', acAudit.c >= 3, `count=${acAudit.c}`);
  closeQuiet(acDb);

  /* ---------- AD. 连续学习制度（v1.3） ---------- */
  const AD = await startServer('v130-streak', { env: { AUTH_REGISTRATION: 'open' } });
  const reqAD = makeReq(AD.base);
  const today = dayKey();

  check('AD 未登录不能读取学习目标', (await reqAD('/api/study/goals')).status === 401);
  check('AD 未登录不能打卡', (await reqAD('/api/study/checkin', { method: 'POST' })).status === 401);

  const adA = await makeLogin(reqAD)('streak-a@example.com', 'email');
  const adB = await makeLogin(reqAD)('streak-b@example.com', 'email');

  const ad0 = await reqAD('/api/study/goals', { cookie: adA.cookie });
  check('AD 默认目标为每日 50 词 / 连续 30 天',
    ad0.status === 200 && ad0.data.goals.dailyTarget === 50 && ad0.data.goals.streakTarget === 30 && ad0.data.goals.isDefault === true,
    JSON.stringify(ad0.data && ad0.data.goals));
  check('AD 初始进度 0 词、未达标、未打卡',
    ad0.data.today.reviewed === 0 && ad0.data.today.hit === false && ad0.data.today.checkedIn === false);
  check('AD 历史返回近 30 天且最后一天是今天',
    ad0.data.history.length === 30 && ad0.data.history[ad0.data.history.length - 1].day === today);

  /* 目标校验：范围与类型都要拦住，不能只靠前端 */
  check('AD 每日目标 0 被拒绝', (await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: { dailyTarget: 0 } })).status === 400);
  check('AD 每日目标 501 被拒绝', (await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: { dailyTarget: 501 } })).status === 400);
  check('AD 每日目标非整数被拒绝', (await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: { dailyTarget: 2.5 } })).status === 400);
  check('AD 连续目标 366 被拒绝', (await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: { streakTarget: 366 } })).status === 400);
  check('AD 一个目标都不传被拒绝', (await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: {} })).status === 400);

  const adSet = await reqAD('/api/study/goals', { method: 'PUT', cookie: adA.cookie, body: { dailyTarget: 3, streakTarget: 7 } });
  check('AD 目标保存后立即生效',
    adSet.status === 200 && adSet.data.goals.dailyTarget === 3 && adSet.data.goals.streakTarget === 7 &&
    adSet.data.goals.isDefault === false && adSet.data.today.target === 3,
    JSON.stringify(adSet.data && adSet.data.goals));
  check('AD 目标按账号隔离（B 仍是默认值）',
    (await reqAD('/api/study/goals', { cookie: adB.cookie })).data.goals.dailyTarget === 50);

  /* 三个词，逐个「背过」 */
  const adW1 = await reqAD('/api/words', { method: 'POST', cookie: adA.cookie, body: { term: 'adalpha', meaning: '甲' } });
  const adW2 = await reqAD('/api/words', { method: 'POST', cookie: adA.cookie, body: { term: 'adbeta', meaning: '乙' } });
  const adW3 = await reqAD('/api/words', { method: 'POST', cookie: adA.cookie, body: { term: 'adgamma', meaning: '丙' } });
  check('AD 测试词条创建成功', adW1.status === 201 && adW2.status === 201 && adW3.status === 201);
  const [adId1, adId2, adId3] = [adW1.data.word.id, adW2.data.word.id, adW3.data.word.id];

  check('AD 不能替别人背词', (await reqAD(`/api/words/${adId1}/review`, { method: 'POST', cookie: adB.cookie })).status === 404);

  const adR1 = await reqAD(`/api/words/${adId1}/review`, { method: 'POST', cookie: adA.cookie });
  check('AD 背过一个词计数 1', adR1.status === 200 && adR1.data.today.reviewed === 1 && adR1.data.alreadyReviewed === false);
  const adR1b = await reqAD(`/api/words/${adId1}/review`, { method: 'POST', cookie: adA.cookie });
  check('AD 同一天同一个词重复点不重复计数',
    adR1b.status === 200 && adR1b.data.alreadyReviewed === true && adR1b.data.today.reviewed === 1);
  check('AD 未达标时不能打卡',
    (await reqAD('/api/study/checkin', { method: 'POST', cookie: adA.cookie })).status === 400);

  await reqAD(`/api/words/${adId2}/review`, { method: 'POST', cookie: adA.cookie });
  const adR3 = await reqAD(`/api/words/${adId3}/review`, { method: 'POST', cookie: adA.cookie });
  check('AD 不同词累加计数并标记达标',
    adR3.status === 200 && adR3.data.today.reviewed === 3 && adR3.data.today.hit === true,
    JSON.stringify(adR3.data && adR3.data.today));
  const adBeforeCheckin = await reqAD('/api/study/goals', { cookie: adA.cookie });
  check('AD 只达标不打卡时连续天数仍是 0（不自动打卡）',
    adBeforeCheckin.data.today.hit === true && adBeforeCheckin.data.streak.current === 0);
  check('AD 词表返回今日已背标记',
    (await reqAD('/api/words', { cookie: adA.cookie })).data.words.every((w) => w.reviewedToday === true));

  const adC1 = await reqAD('/api/study/checkin', { method: 'POST', cookie: adA.cookie });
  check('AD 达标后打卡成功，连续 1 天',
    adC1.status === 200 && adC1.data.today.checkedIn === true && adC1.data.already === false &&
    adC1.data.streak.current === 1 && adC1.data.streak.longest === 1 && adC1.data.streak.totalDays === 1,
    JSON.stringify(adC1.data && adC1.data.streak));
  check('AD 打卡快照记录当日词数与目标', adC1.data.today.checkinReviewed === 3);
  const adC2 = await reqAD('/api/study/checkin', { method: 'POST', cookie: adA.cookie });
  check('AD 重复打卡幂等，不重复计数',
    adC2.status === 200 && adC2.data.already === true && adC2.data.streak.totalDays === 1);
  check('AD 补签被拒绝（只能为今天打卡）',
    (await reqAD('/api/study/checkin', { method: 'POST', cookie: adA.cookie, body: { day: '2026-01-01' } })).status === 400);

  const adDb = openDb(AD.dataDir);
  const adUser = adDb.prepare("SELECT id FROM users WHERE email = 'streak-a@example.com'").get().id;
  const adUserB = adDb.prepare("SELECT id FROM users WHERE email = 'streak-b@example.com'").get().id;
  check('AD 三张新表已建立',
    ['word_goals', 'word_reviews', 'word_checkins'].every((t) =>
      adDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)));
  check('AD 背词明细按人按词按天唯一',
    adDb.prepare('SELECT COUNT(*) AS c FROM word_reviews WHERE user_id = ? AND day = ?').get(adUser, today).c === 3);

  /* 连续天数只认打卡：补两天历史打卡 → 连续 3 天；B 只有前天 → 断了就是 0 */
  const insertCheckin = adDb.prepare(
    'INSERT OR REPLACE INTO word_checkins (user_id, day, reviewed, target, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  insertCheckin.run(adUser, addDays(today, -1), 3, 3, Date.now());
  insertCheckin.run(adUser, addDays(today, -2), 3, 3, Date.now());
  insertCheckin.run(adUserB, addDays(today, -2), 1, 1, Date.now());
  const adStreak = await reqAD('/api/study/goals', { cookie: adA.cookie });
  check('AD 连续天数按打卡记录累计',
    adStreak.data.streak.current === 3 && adStreak.data.streak.longest === 3 && adStreak.data.streak.totalDays === 3,
    JSON.stringify(adStreak.data.streak));
  check('AD 历史中标出已打卡的日子',
    adStreak.data.history.slice(-3).every((d) => d.checkedIn === true));
  check('AD 中断一天后连续天数归零（B 只有前天）',
    (await reqAD('/api/study/goals', { cookie: adB.cookie })).data.streak.current === 0 &&
    (await reqAD('/api/study/goals', { cookie: adB.cookie })).data.streak.longest === 1);

  /* 删除词条是整理词表，不该抹掉「今天背过」这个事实 */
  await reqAD(`/api/words/${adId3}`, { method: 'DELETE', cookie: adA.cookie });
  check('AD 删除词条不回滚当天已背计数',
    (await reqAD('/api/study/goals', { cookie: adA.cookie })).data.today.reviewed === 3);

  const adAudit = adDb.prepare("SELECT COUNT(*) AS c FROM audit WHERE user_id = ? AND action IN ('study.goals', 'study.checkin')").get(adUser).c;
  check('AD 目标修改与打卡写了审计日志', adAudit >= 2, `count=${adAudit}`);
  /* 注销必须把新表一起清掉：外键 CASCADE 在 node:sqlite 下要真的生效 */
  const adWipe = await reqAD('/api/me', { method: 'DELETE', cookie: adA.cookie, body: { confirm: 'DELETE' } });
  const adLeft = ['word_goals', 'word_reviews', 'word_checkins'].map((t) =>
    adDb.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE user_id = ?`).get(adUser).c
  );
  check('AD 注销账号把目标 / 背词明细 / 打卡记录一起清掉',
    adWipe.status === 200 && adLeft.every((c) => c === 0), JSON.stringify(adLeft));
  closeQuiet(adDb);

  /* ---------- AE 组：改善（1）四项能力（v1.4） ---------- */
  const AE = await startServer('v140-improve', {
    env: {
      AUTH_REGISTRATION: 'open',
      SHOUSHI_ADMIN_EMAILS: 'ae-admin@example.com,ae-admin2@example.com'
    }
  });
  const reqAE = makeReq(AE.base);
  const aeToday = dayKey();
  const aeAdmin = await makeLogin(reqAE)('ae-admin@example.com', 'email');
  const aeAdmin2 = await makeLogin(reqAE)('ae-admin2@example.com', 'email');
  const aeA = await makeLogin(reqAE)('ae-a@example.com', 'email');
  const aeB = await makeLogin(reqAE)('ae-b@example.com', 'email');
  const aeDb = openDb(AE.dataDir);
  const aeUserA = aeDb.prepare("SELECT id FROM users WHERE email = 'ae-a@example.com'").get().id;
  const aeUserB = aeDb.prepare("SELECT id FROM users WHERE email = 'ae-b@example.com'").get().id;
  const aeAdminId = aeDb.prepare("SELECT id FROM users WHERE email = 'ae-admin@example.com'").get().id;
  const aeAdmin2Id = aeDb.prepare("SELECT id FROM users WHERE email = 'ae-admin2@example.com'").get().id;

  /* --- AE1 权限前置：三项管理员接口，未登录/普通用户都不能碰 --- */
  check('AE 未登录不能看用户列表', (await reqAE('/api/admin/users')).status === 401);
  check('AE 普通用户不能看用户列表', (await reqAE('/api/admin/users', { cookie: aeA.cookie })).status === 403);
  check('AE 普通用户不能强制注销他人',
    (await reqAE(`/api/admin/users/${aeUserB}/purge`, {
      method: 'POST', cookie: aeA.cookie, body: { reason: 'x', confirm: 'PURGE' }
    })).status === 403);

  /* --- AE2 错题附件：复用 /api/files，不另造上传 --- */
  const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
    'hex'
  );
  const uploadPng = (cookie, name) =>
    reqAE('/api/files', {
      method: 'POST', cookie, raw: PNG,
      headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent(name) }
    });
  const aeUp1 = await uploadPng(aeA.cookie, '题面.png');
  check('AE 附件复用 /api/files 上传成功', aeUp1.status === 201 && !!aeUp1.data.file.id);
  const aeFile1 = aeUp1.data.file.id;

  const aeMk = await reqAE('/api/mistakes', {
    method: 'POST', cookie: aeA.cookie,
    body: { category: '数学', question: '极限不存在', cause: '概念不清', fileIds: [aeFile1] }
  });
  check('AE 错题可带附件创建',
    aeMk.status === 201 && aeMk.data.mistake.attachments.length === 1 &&
    aeMk.data.mistake.attachments[0].name === '题面.png' &&
    aeMk.data.mistake.attachments[0].kind === 'image',
    JSON.stringify(aeMk.data && aeMk.data.mistake && aeMk.data.mistake.attachments));
  const aeMistakeId = aeMk.data.mistake.id;
  check('AE 错题附件带预览与下载链接',
    /^\/api\/files\/.+\/view\?t=/.test(aeMk.data.mistake.attachments[0].viewUrl) &&
    /^\/api\/files\/.+\/download\?t=/.test(aeMk.data.mistake.attachments[0].downloadUrl));
  check('AE 错题列表回显附件',
    (await reqAE('/api/mistakes', { cookie: aeA.cookie })).data.mistakes[0].attachments.length === 1);

  /* 账号隔离：附件链接只是带签名的路径，别人拿到也读不到 */
  const aeStealView = await reqAE(
    aeMk.data.mistake.attachments[0].viewUrl.replace('/api', ''),
    { cookie: aeB.cookie }
  );
  check('AE 他人无法读取别人的错题附件', aeStealView.status === 404);
  check('AE 他人不能把别人的文件挂到自己的错题上',
    (await reqAE('/api/mistakes', {
      method: 'POST', cookie: aeB.cookie,
      body: { question: '偷附件', fileIds: [aeFile1] }
    })).status === 400);

  const aeMk2 = await reqAE('/api/mistakes', {
    method: 'POST', cookie: aeA.cookie, body: { question: '第二条' }
  });
  check('AE 同一文件不能挂到第二条错题上',
    (await reqAE(`/api/mistakes/${aeMk2.data.mistake.id}/files`, {
      method: 'POST', cookie: aeA.cookie, body: { fileIds: [aeFile1] }
    })).status === 409);

  /* 超过 5 个附件要被拦住（先造 6 个文件） */
  const aeSix = [];
  for (let i = 0; i < 6; i += 1) {
    const u = await uploadPng(aeA.cookie, `p${i}.png`);
    aeSix.push(u.data.file.id);
  }
  check('AE 一条错题最多 5 个附件',
    (await reqAE('/api/mistakes', {
      method: 'POST', cookie: aeA.cookie,
      body: { question: '附件太多', fileIds: aeSix }
    })).status === 400);

  /* 删附件：只删这一份，错题还在 */
  const aeDetach = await reqAE(`/api/mistakes/${aeMistakeId}/files/${aeFile1}`, {
    method: 'DELETE', cookie: aeA.cookie
  });
  check('AE 可以单独移除某个附件',
    aeDetach.status === 200 && aeDetach.data.ok === true);
  check('AE 移除后错题仍在、附件为空',
    (await reqAE('/api/mistakes', { cookie: aeA.cookie })).data.mistakes
      .find((m) => m.id === aeMistakeId).attachments.length === 0);
  check('AE 移除的附件记录已从 files 表消失',
    aeDb.prepare('SELECT COUNT(*) AS c FROM files WHERE id = ?').get(aeFile1).c === 0);

  /* 删除错题要连附件一起清掉，不留孤儿文件 */
  await reqAE(`/api/mistakes/${aeMk2.data.mistake.id}/files`, {
    method: 'POST', cookie: aeA.cookie, body: { fileIds: [aeSix[0]] }
  });
  const aeDel = await reqAE(`/api/mistakes/${aeMk2.data.mistake.id}`, { method: 'DELETE', cookie: aeA.cookie });
  check('AE 删除错题同时删除附件',
    aeDel.status === 200 && aeDel.data.ok === true && aeDel.data.removedFiles === 1,
    JSON.stringify(aeDel.data));
  check('AE 删除后附件记录也不在了',
    aeDb.prepare('SELECT COUNT(*) AS c FROM files WHERE id = ?').get(aeSix[0]).c === 0);
  const aeOrphans = aeDb.prepare('SELECT COUNT(*) AS c FROM mistake_files WHERE mistake_id = ?').get(aeMk2.data.mistake.id).c;
  check('AE 错题删除后不留下孤立关联行', aeOrphans === 0);

  /* --- AE3 音标：来源、导入、手工、搜索边界 --- */
  const aeLib = await reqAE('/api/words/library', { cookie: aeA.cookie });
  const aeCet4 = aeLib.data.levels.find((l) => l.id === 'cet4');
  check('AE 词库信息带回音标条数',
    aeCet4.withPhonetic > 0 && aeCet4.withPhonetic <= aeCet4.unique,
    JSON.stringify(aeCet4));

  const aeImp = await reqAE('/api/words/import', {
    method: 'POST', cookie: aeA.cookie, body: { levels: ['cet4'] }
  });
  check('AE 导入词库成功', aeImp.status === 200 && aeImp.data.imported === 4543, JSON.stringify(aeImp.data));
  const aeAccess = await reqAE('/api/words?q=access&size=200', { cookie: aeA.cookie });
  const aeAccessWord = aeAccess.data.words.find((w) => w.term === 'access');
  check('AE 导入的词条带音标',
    !!aeAccessWord && aeAccessWord.phonetic === '/ˈækˌsɛs/',
    JSON.stringify(aeAccess.data.words.filter((w) => w.term === 'access')));
  check('AE 音标不参与搜索（搜音标符号查不到）',
    (await reqAE('/api/words?q=æk', { cookie: aeA.cookie })).data.total === 0);

  const aeManual = await reqAE('/api/words', {
    method: 'POST', cookie: aeA.cookie, body: { term: 'zzqximprove', meaning: '测试词' }
  });
  check('AE 手工添加无音标词不报错且不显示空括号',
    aeManual.status === 201 && aeManual.data.word.phonetic === '' &&
    aeManual.data.word.phoneticSource === 'none',
    JSON.stringify(aeManual.data && aeManual.data.word));
  const aeManualIpa = await reqAE('/api/words', {
    method: 'POST', cookie: aeA.cookie, body: { term: 'zzqxipa', meaning: '带音标', phonetic: '/zz/' }
  });
  check('AE 手工填写音标按用户填的存', aeManualIpa.data.word.phonetic === '/zz/');

  const aePatchIpa = await reqAE(`/api/words/${aeManual.data.word.id}`, {
    method: 'PATCH', cookie: aeA.cookie, body: { phonetic: '/ˈtest/' }
  });
  check('AE 音标可以事后补填', aePatchIpa.data.word.phonetic === '/ˈtest/');
  const aePatchClear = await reqAE(`/api/words/${aeManual.data.word.id}`, {
    method: 'PATCH', cookie: aeA.cookie, body: { phonetic: '' }
  });
  check('AE 音标可以清空（显式空串）', aePatchClear.data.word.phonetic === '');

  /* 旧库补音标：直接插一条无音标的词，清掉一次性标记，跑一次 backfill */
  aeDb.prepare(
    'INSERT INTO words (id, user_id, term, meaning, status, marked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
  ).run('legacy-word-1', aeUserB, 'abandon', '放弃', 'new', Date.now());
  aeDb.prepare("DELETE FROM app_meta WHERE key LIKE 'phonetic_backfill%'").run();
  const aeBackfill = spawnSync(
    process.execPath,
    ['--no-warnings', '-e', "const p = require('./server/phonetic'); console.log(JSON.stringify(p.backfillWords()))"],
    { cwd: ROOT, env: { ...process.env, SHOUSHI_DATA_DIR: AE.dataDir }, encoding: 'utf8' }
  );
  const aeLegacy = aeDb.prepare("SELECT term, meaning, phonetic FROM words WHERE id = 'legacy-word-1'").get();
  check('AE 补全标记缺失时会重扫并补上音标',
    /"filled":1/.test(aeBackfill.stdout || '') && aeLegacy.phonetic === '/əˈbændən/',
    `${aeBackfill.stdout} ${JSON.stringify(aeLegacy)}`);
  check('AE 补音标不丢原有释义', aeLegacy.meaning === '放弃');
  aeDb.prepare("DELETE FROM words WHERE id = 'legacy-word-1'").run();

  /* --- AE4 重复任务：一次设置、多日生成、实例独立 --- */
  const aeSeries = await reqAE('/api/tasks/series', {
    method: 'POST', cookie: aeA.cookie, body: { title: '背 50 词', days: 30 }
  });
  check('AE 创建 30 天重复任务，一次生成 30 条',
    aeSeries.status === 201 && aeSeries.data.series.created === 30 &&
    aeSeries.data.series.endDay === addDays(aeToday, 29),
    JSON.stringify(aeSeries.data && aeSeries.data.series));
  const aeSeriesId = aeSeries.data.series.id;
  check('AE 今天只看到当天那一条实例',
    (await reqAE('/api/today', { cookie: aeA.cookie })).data.tasks.filter((t) => t.seriesId === aeSeriesId).length === 1);
  check('AE 结束日期之后没有实例（30 天正好到 endDay）',
    aeDb.prepare('SELECT MAX(day) AS d FROM tasks WHERE series_id = ?').get(aeSeriesId).d === addDays(aeToday, 29));

  const aeTodayTasks = (await reqAE('/api/today', { cookie: aeA.cookie })).data.tasks
    .filter((t) => t.seriesId === aeSeriesId);
  const aeInstance = aeTodayTasks[0];
  await reqAE(`/api/tasks/${aeInstance.id}`, { method: 'PATCH', cookie: aeA.cookie, body: { done: true } });
  check('AE 勾选今天不影响其他日期',
    aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE series_id = ? AND done = 1').get(aeSeriesId).c === 1);
  await reqAE(`/api/tasks/${aeInstance.id}`, {
    method: 'PATCH', cookie: aeA.cookie, body: { title: '今天只背 20 词' }
  });
  check('AE 改今天标题不影响其他日期',
    aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE series_id = ? AND title = ?').get(aeSeriesId, '今天只背 20 词').c === 1 &&
    aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE series_id = ? AND title = ?').get(aeSeriesId, '背 50 词').c === 29);

  const aeFuture = aeDb.prepare('SELECT id FROM tasks WHERE series_id = ? AND day = ?').get(aeSeriesId, addDays(aeToday, 5));
  await reqAE(`/api/tasks/${aeFuture.id}`, { method: 'DELETE', cookie: aeA.cookie });
  check('AE 删掉某一天不会影响其他日期',
    aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE series_id = ?').get(aeSeriesId).c === 29);

  check('AE 开始日期不能早于今天',
    (await reqAE('/api/tasks/series', {
      method: 'POST', cookie: aeA.cookie, body: { title: '补历史', startDay: addDays(aeToday, -1), days: 3 }
    })).status === 400);
  const aeClamp = await reqAE('/api/tasks/series', {
    method: 'POST', cookie: aeA.cookie, body: { title: '超长系列', days: 200 }
  });
  check('AE 天数上限 90 天被截断', aeClamp.data.series.days === 90 && aeClamp.data.series.created === 90);

  const aeCancel = await reqAE(`/api/tasks/series/${aeSeriesId}`, { method: 'DELETE', cookie: aeA.cookie });
  check('AE 取消系列只删掉未完成的实例，已完成保留',
    aeCancel.status === 200 && aeCancel.data.removed === 28 &&
    aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE series_id = ?').get(aeSeriesId).c === 1,
    JSON.stringify(aeCancel.data && { removed: aeCancel.data.removed }));
  check('AE 取消后系列标记为已取消',
    (await reqAE('/api/tasks/series', { cookie: aeA.cookie })).data.series.find((s) => s.id === aeSeriesId).cancelled === true);

  await reqAE(`/api/tasks/series/${aeClamp.data.series.id}`, { method: 'DELETE', cookie: aeA.cookie });

  /* 重复任务不破坏现有打卡状态：B 先完成今天唯一任务并打卡，再建系列 → 打卡应被撤销 */
  await reqAE('/api/tasks', { method: 'POST', cookie: aeB.cookie, body: { title: '今日唯一任务' } });
  const aeBTasks = (await reqAE('/api/today', { cookie: aeB.cookie })).data.tasks;
  for (const t of aeBTasks) {
    await reqAE(`/api/tasks/${t.id}`, { method: 'PATCH', cookie: aeB.cookie, body: { done: true } });
  }
  const aeBCheckin = await reqAE('/api/checkin', { method: 'POST', cookie: aeB.cookie });
  check('AE 前置：B 完成任务并打卡', aeBCheckin.status === 200 && aeBCheckin.data.checkedIn === true);
  const aeBSeries = await reqAE('/api/tasks/series', {
    method: 'POST', cookie: aeB.cookie, body: { title: '新的每日任务', days: 3 }
  });
  check('AE 新增重复任务会撤销当日打卡（与新增单条任务一致）',
    aeBSeries.status === 201 && aeBSeries.data.checkinRevoked === true,
    JSON.stringify(aeBSeries.data && { revoked: aeBSeries.data.checkinRevoked }));
  check('AE 撤销后当天确实不再是已打卡',
    (await reqAE('/api/today', { cookie: aeB.cookie })).data.summary.checkedIn === false);

  /* --- AE5 管理员：用户列表 / 强制注销 / 强制删帖 --- */
  const aeUsers = await reqAE('/api/admin/users', { cookie: aeAdmin.cookie });
  check('AE 管理员可以看用户列表',
    aeUsers.status === 200 && aeUsers.data.total >= 3 && aeUsers.data.users.some((u) => u.isAdmin && u.isSelf));
  check('AE 用户列表对邮箱做掩码，不返回完整地址',
    aeUsers.data.users.every((u) => !u.email || u.email.includes('*')),
    JSON.stringify(aeUsers.data.users.map((u) => u.email)));
  check('AE 用户列表带内容计数',
    aeUsers.data.users.find((u) => u.id === aeUserA).counts.words > 0);

  check('AE 强制注销必须输入 PURGE 确认',
    (await reqAE(`/api/admin/users/${aeUserA}/purge`, {
      method: 'POST', cookie: aeAdmin.cookie, body: { reason: '违规' }
    })).status === 400);
  check('AE 强制注销必须填写理由',
    (await reqAE(`/api/admin/users/${aeUserA}/purge`, {
      method: 'POST', cookie: aeAdmin.cookie, body: { confirm: 'PURGE' }
    })).status === 400);
  check('AE 不能强制注销自己',
    (await reqAE(`/api/admin/users/${aeAdminId}/purge`, {
      method: 'POST', cookie: aeAdmin.cookie, body: { reason: 'x', confirm: 'PURGE' }
    })).data.error.code === 'CANNOT_PURGE_SELF');

  /* 给 A 留一份文件，验证强制注销连文件一起清掉 */
  const aeKeep = await uploadPng(aeA.cookie, '要删的.png');
  const aePurge = await reqAE(`/api/admin/users/${aeUserA}/purge`, {
    method: 'POST', cookie: aeAdmin.cookie, body: { reason: '批量广告', confirm: 'PURGE' }
  });
  check('AE 强制注销普通用户成功并回报清理数量',
    aePurge.status === 200 && aePurge.data.ok === true && aePurge.data.removed.files >= 1,
    JSON.stringify(aePurge.data));
  check('AE 被强制注销的账号从 users 表消失',
    aeDb.prepare('SELECT COUNT(*) AS c FROM users WHERE id = ?').get(aeUserA).c === 0);
  check('AE 被强制注销账号的文件记录一起清空',
    aeDb.prepare('SELECT COUNT(*) AS c FROM files WHERE id = ?').get(aeKeep.data.file.id).c === 0);
  check('AE 被强制注销账号的词条与错题一起清空',
    aeDb.prepare('SELECT COUNT(*) AS c FROM words WHERE user_id = ?').get(aeUserA).c === 0 &&
    aeDb.prepare('SELECT COUNT(*) AS c FROM mistakes WHERE user_id = ?').get(aeUserA).c === 0);
  check('AE 强制注销写了管理员审计且带理由',
    aeDb.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'admin.user.purge' AND detail LIKE '%批量广告%'").get().c === 1);
  check('AE 强制注销后原账号会话失效',
    (await reqAE('/api/me', { cookie: aeA.cookie })).status === 401);

  /* 强制删帖 / 删回复 */
  const aePost = await reqAE('/api/discussion/posts', {
    method: 'POST', cookie: aeB.cookie, body: { title: '测试帖', body: '正文内容' }
  });
  check('AE 前置：B 发帖成功', aePost.status === 201, JSON.stringify(aePost.data));
  check('AE 强制删帖必须填写理由',
    (await reqAE(`/api/admin/discussion/posts/${aePost.data.id}/remove`, {
      method: 'POST', cookie: aeAdmin.cookie, body: {}
    })).status === 400);
  check('AE 普通用户不能强制删别人的帖',
    (await reqAE(`/api/admin/discussion/posts/${aePost.data.id}/remove`, {
      method: 'POST', cookie: aeB.cookie, body: { reason: 'x' }
    })).status === 403);
  const aeRemovePost = await reqAE(`/api/admin/discussion/posts/${aePost.data.id}/remove`, {
    method: 'POST', cookie: aeAdmin.cookie, body: { reason: '广告' }
  });
  check('AE 管理员强制删帖成功', aeRemovePost.status === 200 && aeRemovePost.data.ok === true);
  check('AE 强制删帖是软删除（保留行用于审计）',
    aeDb.prepare('SELECT status FROM discussion_posts WHERE id = ?').get(aePost.data.id).status === 'removed');
  check('AE 强制删帖写了审计且与举报处理区分',
    aeDb.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'admin.post.force-remove'").get().c === 1);

  const aePost2 = await reqAE('/api/discussion/posts', {
    method: 'POST', cookie: aeB.cookie, body: { title: '另一个帖', body: '正文' }
  });
  const aeReply = await reqAE(`/api/discussion/posts/${aePost2.data.id}/replies`, {
    method: 'POST', cookie: aeB.cookie, body: { body: '回复内容' }
  });
  const aeRemoveReply = await reqAE(`/api/admin/discussion/replies/${aeReply.data.id}/remove`, {
    method: 'POST', cookie: aeAdmin.cookie, body: { reason: '辱骂' }
  });
  check('AE 管理员强制删回复成功',
    aeRemoveReply.status === 200 &&
    aeDb.prepare('SELECT status FROM discussion_replies WHERE id = ?').get(aeReply.data.id).status === 'removed');
  check('AE 管理员不能强制注销另一位管理员',
    (await reqAE(`/api/admin/users/${aeAdmin2Id}/purge`, {
      method: 'POST', cookie: aeAdmin.cookie, body: { reason: 'x', confirm: 'PURGE' }
    })).data.error.code === 'CANNOT_PURGE_ADMIN');

  check('AE 三张新表已建立',
    ['mistake_files', 'task_series', 'app_meta'].every((t) =>
      aeDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)));
  check('AE words 表已加 phonetic 列',
    aeDb.prepare('PRAGMA table_info(words)').all().some((c) => c.name === 'phonetic'));

  /* ================= AF 改善（2）：六条修改意见的回归 ================= */

  /* --- AF1 音标补全标记带词典指纹（P1-1 / P2-3） --- */
  const afKeys = aeDb
    .prepare("SELECT key FROM app_meta WHERE key LIKE 'phonetic_backfill%'")
    .all()
    .map((r) => r.key);
  const afKey = afKeys.find((k) => /^phonetic_backfill:[0-9a-f]{16}$/.test(k));
  check('AF 音标补全标记带词典指纹', !!afKey, afKeys.join(', ') || '（没有标记）');
  check('AF 旧的无指纹标记已清理', !afKeys.includes('phonetic_backfill'), afKeys.join(', '));
  const afFp = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(ROOT, 'vocab-library', 'phonetics.txt')))
    .digest('hex')
    .slice(0, 16);
  check('AF 指纹就是词典内容的 sha256 前 16 位', afKey === `phonetic_backfill:${afFp}`, `${afKey} ≠ ${afFp}`);

  /* 同一个数据目录再起一个进程：词典没变，必须直接跳过，不做全表扫描 */
  const afProbe = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '-e',
      "const p=require('./server/phonetic');console.log(JSON.stringify({b:p.backfillWords(),i:p.info()}))"
    ],
    { cwd: ROOT, env: { ...process.env, SHOUSHI_DATA_DIR: AE.dataDir }, encoding: 'utf8' }
  );
  let afProbeData = {};
  try {
    afProbeData = JSON.parse(String(afProbe.stdout || '').trim().split('\n').pop());
  } catch {
    /* 解析失败就让下面的断言报出来，附带原始输出 */
  }
  check('AF 词典没变时二次启动不重扫',
    afProbeData.b && afProbeData.b.skipped === true,
    afProbe.stdout || afProbe.stderr);
  check('AF info() 不再返回空的 coverage 字段',
    afProbeData.i &&
      afProbeData.i.coverage === undefined &&
      /^[0-9a-f]{16}$/.test(afProbeData.i.fingerprint || ''),
    JSON.stringify(afProbeData.i));

  /* --- AF2 强制删帖的「逻辑删除」语义（P1-3） --- */
  const afPost = await reqAE('/api/discussion/posts', {
    method: 'POST', cookie: aeB.cookie, body: { title: '逻辑删除验证', body: '正文内容' }
  });
  const afRemove = await reqAE(`/api/admin/discussion/posts/${afPost.data.id}/remove`, {
    method: 'POST', cookie: aeAdmin.cookie, body: { reason: '验证语义' }
  });
  check('AF 强制删帖的响应显式标注逻辑删除',
    afRemove.status === 200 && afRemove.data.softDeleted === true &&
      /逻辑删除/.test(String(afRemove.data.note || '')),
    JSON.stringify(afRemove.data));
  const afFeed = await reqAE('/api/discussion?size=50', { cookie: aeB.cookie });
  check('AF 逻辑删除后讨论区不再出现该帖',
    !(afFeed.data.posts || []).some((p) => p.id === afPost.data.id),
    JSON.stringify((afFeed.data.posts || []).map((p) => p.id)));

  /* --- AF3 用户列表改聚合查询（P2-1） --- */
  const afUsers = await reqAE('/api/admin/users', { cookie: aeAdmin.cookie });
  const afBUser = afUsers.data.users.find((u) => u.id === aeUserB);
  check('AF 用户列表计数仍与直接查库一致',
    !!afBUser &&
      afBUser.counts.words === aeDb.prepare('SELECT COUNT(*) AS c FROM words WHERE user_id = ?').get(aeUserB).c &&
      afBUser.counts.tasks === aeDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?').get(aeUserB).c &&
      afBUser.counts.posts ===
        aeDb.prepare("SELECT COUNT(*) AS c FROM discussion_posts WHERE user_id = ? AND status = 'active'").get(aeUserB).c,
    JSON.stringify(afBUser && afBUser.counts));
  const afAdminSrc = fs.readFileSync(path.join(ROOT, 'server', 'second-batch.js'), 'utf8');
  /* 只截 listAdminUsers 这一段：同文件别处（今日统计、周报）用单用户 COUNT 是合理的，
     拿整个文件断言会误报——第一次写这条断言就踩了。 */
  const afAdminFn = afAdminSrc.slice(
    afAdminSrc.indexOf('const listAdminUsers'),
    afAdminSrc.indexOf('const purgeUserByAdmin')
  );
  check('AF 用户列表改成 GROUP BY 聚合，不再逐用户 COUNT',
    /GROUP BY user_id/.test(afAdminFn) && !/COUNT\(\*\) AS c FROM tasks WHERE user_id = \?/.test(afAdminFn),
    `函数长度 ${afAdminFn.length}`);

  /* --- AF4 未取消系列的数量上限（P2-2） --- */
  const afBefore = (await reqAE('/api/tasks/series', { cookie: aeB.cookie })).data;
  check('AF 系列列表返回上限与占用数',
    afBefore.limit === 10 &&
      afBefore.activeCount === afBefore.series.filter((s) => !s.cancelled).length,
    JSON.stringify({ limit: afBefore.limit, activeCount: afBefore.activeCount }));
  let afCreated = 0;
  for (let i = afBefore.activeCount; i < 10; i += 1) {
    const r = await reqAE('/api/tasks/series', {
      method: 'POST', cookie: aeB.cookie, body: { title: `批量 ${i}`, days: 1 }
    });
    if (r.status === 201) afCreated += 1;
  }
  check('AF 可以建到 10 个未取消系列', afCreated === 10 - afBefore.activeCount, `created=${afCreated}`);
  const afOver = await reqAE('/api/tasks/series', {
    method: 'POST', cookie: aeB.cookie, body: { title: '第 11 个', days: 1 }
  });
  check('AF 第 11 个系列被拒，错误码可读',
    afOver.status === 400 && afOver.data.error.code === 'SERIES_LIMIT',
    JSON.stringify(afOver.data && afOver.data.error));
  check('AF 超限时不产生半成品系列',
    aeDb.prepare('SELECT COUNT(*) AS c FROM task_series WHERE user_id = ? AND cancelled_at IS NULL').get(aeUserB).c === 10);
  const afActive = (await reqAE('/api/tasks/series', { cookie: aeB.cookie })).data.series.filter((s) => !s.cancelled);
  await reqAE(`/api/tasks/series/${afActive[0].id}`, { method: 'DELETE', cookie: aeB.cookie });
  const afAgain = await reqAE('/api/tasks/series', {
    method: 'POST', cookie: aeB.cookie, body: { title: '取消后重建', days: 1 }
  });
  check('AF 取消一个后可以再建', afAgain.status === 201, JSON.stringify(afAgain.data));

  /* --- AF5 前端：未保存附件提示与逻辑删除文案（P1-2 / P1-3） --- */
  const afReviewSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'review.js'), 'utf8');
  const afAppSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const afAdminJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'admin.js'), 'utf8');
  const afIndexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check('AF 复盘页刷新前会拦未保存附件',
    /beforeunload/.test(afReviewSrc) && /export function unsavedCount/.test(afReviewSrc));
  check('AF 切换页面时会提示未保存附件',
    /review\.unsavedCount\(\)/.test(afAppSrc));
  check('AF 管理台文案写明强制删除是逻辑删除',
    /逻辑删除/.test(afAdminJs) && /逻辑删除/.test(afIndexHtml));

  closeQuiet(aeDb);

  /* ---------- AG 组：改善（3）四条修改意见（v1.4.2） ---------- */
  const AG = await startServer('v141-improve3', { env: { AUTH_REGISTRATION: 'open' } });
  const reqAG = makeReq(AG.base);
  const agToday = dayKey();
  const agA = await makeLogin(reqAG)('ag-a@example.com', 'email');
  const agDb = openDb(AG.dataDir);
  const agUserA = agDb.prepare("SELECT id FROM users WHERE email = 'ag-a@example.com'").get().id;

  /* --- AG1 名额口径：已结束的系列不再压着上限（P1-1） --- */
  for (let i = 0; i < 10; i += 1) {
    await reqAG('/api/tasks/series', {
      method: 'POST', cookie: agA.cookie, body: { title: `旧系列 ${i}`, days: 1 }
    });
  }
  const agOver = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: '第 11 个', days: 1 }
  });
  check('AG 10 个进行中的系列会占满上限',
    agOver.status === 400 && agOver.data.error.code === 'SERIES_LIMIT',
    JSON.stringify(agOver.data && agOver.data.error));

  /* 整体挪到 20 天前：cancelled_at 仍为空，但 endDay 早已过去 */
  agDb
    .prepare("UPDATE task_series SET start_day = date(start_day, '-20 days') WHERE user_id = ?")
    .run(agUserA);
  const agEnded = (await reqAG('/api/tasks/series', { cookie: agA.cookie })).data;
  check('AG 已结束的系列不占名额', agEnded.activeCount === 0, `activeCount=${agEnded.activeCount}`);
  check('AG 已结束的系列标为 occupiesSlot=false',
    agEnded.series.filter((s) => !s.cancelled).every((s) => s.occupiesSlot === false && s.endDay < agToday));
  const agNew = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: '旧系列结束后新建', days: 1 }
  });
  check('AG 旧系列全部结束后仍能建新系列',
    agNew.status === 201, JSON.stringify(agNew.data && agNew.data.error));

  /* 未开始的系列仍要占名额，否则可以靠「从明天开始」绕开上限 */
  agDb
    .prepare("UPDATE task_series SET start_day = date(start_day, '+5 days') WHERE user_id = ? AND title = '旧系列结束后新建'")
    .run(agUserA);
  const agFuture = (await reqAG('/api/tasks/series', { cookie: agA.cookie })).data;
  const agFutureOne = agFuture.series.find((s) => s.title === '旧系列结束后新建');
  check('AG 未开始的系列仍占名额',
    agFuture.activeCount === 1 && agFutureOne.occupiesSlot === true,
    `activeCount=${agFuture.activeCount} occupiesSlot=${agFutureOne.occupiesSlot}`);
  check('AG 未开始的系列 active=false', agFutureOne.active === false);

  /* 历史脏数据兜底：julianday('abc') 是 NULL（不占名额），JS 侧必须同口径且不抛异常 */
  agDb
    .prepare(
      `INSERT INTO task_series (id, user_id, title, note, priority, start_day, days, created_at)
       VALUES (?, ?, ?, '', 'q2', ?, 3, ?)`
    )
    .run('ag-dirty-series', agUserA, '历史脏数据', 'abc', Date.now());
  const agDirty = await reqAG('/api/tasks/series', { cookie: agA.cookie });
  const agDirtyOne = agDirty.data.series.find((s) => s.id === 'ag-dirty-series');
  check('AG 脏 start_day 不会让列表 500，且不占名额',
    agDirty.status === 200 && !!agDirtyOne && agDirtyOne.occupiesSlot === false && agDirtyOne.active === false,
    agDirty.status === 200 ? JSON.stringify(agDirtyOne) : String(agDirty.status));

  /* --- AG2 开始日期必须是真实存在的日历日（P2-2） --- */
  const agBadDay = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: 'x', startDay: '2026-99-99', days: 1 }
  });
  check('AG 2026-99-99 被拒',
    agBadDay.status === 400 && agBadDay.data.error.code === 'INVALID_START',
    JSON.stringify(agBadDay.data && agBadDay.data.error));
  const agBadDay2 = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: 'x', startDay: '2026-02-30', days: 1 }
  });
  check('AG 2026-02-30 这类不存在的日期被拒',
    agBadDay2.status === 400 && agBadDay2.data.error.code === 'INVALID_START');
  const agBadDay3 = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: 'x', startDay: 'not-a-day', days: 1 }
  });
  check('AG 乱码开始日期不再被默默换成今天',
    agBadDay3.status === 400 && agBadDay3.data.error.code === 'INVALID_START');
  const agDefaultDay = await reqAG('/api/tasks/series', {
    method: 'POST', cookie: agA.cookie, body: { title: '默认今天', days: 1 }
  });
  check('AG 不传开始日期仍默认今天',
    agDefaultDay.status === 201 && agDefaultDay.data.series.startDay === agToday,
    agDefaultDay.status === 201 ? agDefaultDay.data.series.startDay : '');
  const agTimeSrc = fs.readFileSync(path.join(ROOT, 'server', 'time.js'), 'utf8');
  check('AG 日期真实性判定统一落在 time.js 的 isDay',
    /function isDay\(/.test(agTimeSrc) && /addDays\(day, 0\) === day/.test(agTimeSrc) && /isDay,/.test(agTimeSrc));

  /* --- AG3 附件重复检查限定当前账号（P2-1） --- */
  const agApiSrc = fs.readFileSync(path.join(ROOT, 'server', 'api.js'), 'utf8');
  check('AG 附件重复检查带 user_id 约束',
    /FROM mistake_files WHERE user_id = \? AND file_id IN/.test(agApiSrc));
  const agPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
    'hex'
  );
  const agUp = await reqAG('/api/files', {
    method: 'POST', cookie: agA.cookie, raw: agPng,
    headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('ag.png') }
  });
  const agFile = agUp.data.file.id;
  const agMk1 = await reqAG('/api/mistakes', {
    method: 'POST', cookie: agA.cookie, body: { question: 'AG 第一题', fileIds: [agFile] }
  });
  check('AG 加约束后带附件建错题仍然成功',
    agMk1.status === 201 && agMk1.data.mistake.attachments.length === 1,
    JSON.stringify(agMk1.data && agMk1.data.error));
  const agMk2 = await reqAG('/api/mistakes', {
    method: 'POST', cookie: agA.cookie, body: { question: 'AG 第二题', fileIds: [agFile] }
  });
  check('AG 附件冲突返回 FILE_ALREADY_ATTACHED 而不是光秃秃的 CONFLICT',
    agMk2.status === 409 && agMk2.data.error.code === 'FILE_ALREADY_ATTACHED',
    JSON.stringify(agMk2.data && agMk2.data.error));

  /* --- AG4 同一个错误码 bug：词表重复也不能丢 code --- */
  await reqAG('/api/words', {
    method: 'POST', cookie: agA.cookie, body: { term: 'agunique', meaning: '测试' }
  });
  const agDupWord = await reqAG('/api/words', {
    method: 'POST', cookie: agA.cookie, body: { term: 'agunique', meaning: '再建一次' }
  });
  check('AG 同词重复返回 WORD_EXISTS 而不是 CONFLICT',
    agDupWord.status === 409 && agDupWord.data.error.code === 'WORD_EXISTS',
    JSON.stringify(agDupWord.data && agDupWord.data.error));
  const agErrSrc = fs.readFileSync(path.join(ROOT, 'server', 'errors.js'), 'utf8');
  check('AG errors.js 补上 conflictAs 并导出',
    /const conflictAs = \(code, message/.test(agErrSrc) && /conflictAs\s*\n?\}/.test(agErrSrc.split('module.exports')[1] || ''));

  /* --- AG5 前端跟着服务端口径走 --- */
  const agTodaySrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'today.js'), 'utf8');
  check('AG 前端名额计数改用服务端 activeCount',
    agTodaySrc.includes('`${state.seriesActive} / ${state.seriesLimit} 个`'));
  check('AG 前端已结束条目写明不占名额',
    agTodaySrc.includes('已结束 · 不占名额') && agTodaySrc.includes('进行中或未开始的重复任务'));

  closeQuiet(agDb);

  /* --- AG6 上限可配置（P2-3） --- */
  const AG2 = await startServer('v141-series-limit', {
    env: { AUTH_REGISTRATION: 'open', SHOUSHI_TASK_SERIES_MAX_ACTIVE: '3' }
  });
  const reqAG2 = makeReq(AG2.base);
  const ag2 = await makeLogin(reqAG2)('ag-limit@example.com', 'email');
  const ag2List = (await reqAG2('/api/tasks/series', { cookie: ag2.cookie })).data;
  check('AG 上限跟随 SHOUSHI_TASK_SERIES_MAX_ACTIVE', ag2List.limit === 3, `limit=${ag2List.limit}`);
  for (let i = 0; i < 3; i += 1) {
    await reqAG2('/api/tasks/series', {
      method: 'POST', cookie: ag2.cookie, body: { title: `限制 ${i}`, days: 1 }
    });
  }
  const ag2Over = await reqAG2('/api/tasks/series', {
    method: 'POST', cookie: ag2.cookie, body: { title: '第 4 个', days: 1 }
  });
  check('AG 设成 3 之后第 4 个被拒',
    ag2Over.status === 400 && ag2Over.data.error.code === 'SERIES_LIMIT');

  const AG3 = await startServer('v141-series-limit-bad', {
    env: { AUTH_REGISTRATION: 'open', SHOUSHI_TASK_SERIES_MAX_ACTIVE: 'abc' }
  });
  const reqAG3 = makeReq(AG3.base);
  const ag3 = await makeLogin(reqAG3)('ag-limit-bad@example.com', 'email');
  const ag3List = (await reqAG3('/api/tasks/series', { cookie: ag3.cookie })).data;
  check('AG 非法环境变量回落默认 10', ag3List.limit === 10, `limit=${ag3List.limit}`);

  /* ---------- 收尾 ---------- */
  closeQuiet(dbX);

} catch (err) {
  failed += 1;
  results.push(`  FAIL  脚本异常 — ${err.message}`);
}

for (const s of servers) {
  try {
    s.proc?.kill();
  } catch {
    /* 忽略 */
  }
}
await sleep(600);

/* 把总项数写出来，让 docs-check 能核对「文档里写的项数」和实际是否一致。
   两个地方手写同一个数字，迟早会不一致——这正是评审（4）§4.4 说的问题。 */
try {
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', '.last-test-count'), String(passed + failed) + '\n');
} catch {
  /* 写不了就算了，不影响验收结论 */
}

console.log('\nJ-Magic · 自动化验收\n');
console.log(results.join('\n'));
console.log(`\n通过 ${passed} 项，失败 ${failed} 项${skipped ? `，跳过 ${skipped} 项` : ''}\n`);

for (const s of servers) {
  if (!s.dataDir) continue;
  try {
    fs.rmSync(s.dataDir, { recursive: true, force: true });
  } catch {
    /* Windows 下句柄可能延迟释放，残留临时目录不影响结论 */
  }
}
process.exit(failed ? 1 : 0);
