#!/usr/bin/env node
/**
 * 停止本地服务，只结束「确认属于本项目」的进程。
 *
 * 判定顺序：
 *   1. 读 data/server.pid 拿到端口与进程号；
 *   2. 请求该端口的 /health，比对 app 标识必须是 shoushi-study；
 *   3. 只有健康检查通过，才以它返回的 pid 为准结束进程。
 *
 * 因此即使别的程序占着 8788，也不会被误杀——它不会返回本项目的 /health。
 *
 * 用法：node scripts/stop.mjs   （stop.bat 只是它的外壳，便于双击）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.SHOUSHI_DATA_DIR || path.join(ROOT, 'data');
const PID_FILE = path.join(DATA_DIR, 'server.pid');
const APP_ID = 'shoushi-study';
const DEFAULT_PORT = Number(process.env.PORT || 8788);

const line = (t = '') => console.log(t);

function readPidFile() {
  try {
    if (!fs.existsSync(PID_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (data?.app !== APP_ID) return null;
    return data;
  } catch {
    return null;
  }
}

function removePidFile() {
  try {
    if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
  } catch {
    /* 忽略 */
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function identify(port) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1200);
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.app === APP_ID ? data : null;
  } catch {
    return null;
  }
}

function portOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    setTimeout(() => done(false), 800);
  });
}

const info = readPidFile();
const ports = Array.from(new Set([info?.port, DEFAULT_PORT].filter(Boolean).map(Number)));

let target = null;
for (const port of ports) {
  const health = await identify(port);
  if (health) {
    target = { port, pid: health.pid, version: health.version };
    break;
  }
}

if (!target) {
  line();
  line(`  没有发现本项目的服务在运行（检查了端口 ${ports.join(' / ')}）。`);
  if (info && !alive(info.pid)) {
    removePidFile();
    line(`  data/server.pid 里的进程 ${info.pid} 已经不存在，已清理残留文件。`);
  } else if (info) {
    line(`  data/server.pid 记录的进程 ${info.pid} 仍在，但它不响应 /health，`);
    line('  无法确认身份，因此不做任何结束操作。请手动检查后处理。');
    line();
    process.exit(2);
  }
  line();
  process.exit(0);
}

if (!target.pid) {
  line();
  line('  服务有响应，但没有报告进程号（可能是 production 环境隐藏了 pid）。');
  line('  请到运行它的终端按 Ctrl+C 停止，避免结束错误进程。');
  line();
  process.exit(2);
}

if (!alive(target.pid)) {
  line();
  line(`  /health 报告的进程 ${target.pid} 已经退出，端口 ${target.port} 或许正在释放。`);
  removePidFile();
  line();
  process.exit(0);
}

line();
line(`  确认身份：${APP_ID} v${target.version || '?'} · pid ${target.pid} · 端口 ${target.port}`);
try {
  process.kill(target.pid, 'SIGTERM');
} catch (err) {
  line(`  结束进程失败：${err.message}`);
  line();
  process.exit(1);
}

/* 等端口释放，最多 3 秒 */
for (let i = 0; i < 15; i += 1) {
  await new Promise((r) => setTimeout(r, 200));
  if (!alive(target.pid) && !(await portOpen(target.port))) break;
}

if (alive(target.pid)) {
  line(`  进程 ${target.pid} 仍在运行，可能被系统保护。请手动结束。`);
  line();
  process.exit(1);
}

removePidFile();
line(`  已停止 pid ${target.pid}，端口 ${target.port} 已释放。`);
line();
process.exit(0);
