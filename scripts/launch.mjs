#!/usr/bin/env node
/**
 * 启动器：环境自检 → 起服务 → 确认「端口上确实是本项目」→ 打开浏览器
 *
 * 与 v0.2 的区别：
 *   - 端口被占用时不再盲猜「可能已经在跑」，而是请求 /health 比对应用标识；
 *   - 是别的程序占着就明确报错并给出换端口的方法，不打开错误页面；
 *   - 只有健康检查通过才打开浏览器。
 *
 * 之所以不用批处理写提示语：cmd 按控制台代码页解析 .bat，中文在部分环境
 * （尤其是 UTF-8 控制台）会被拆行，导致「'。' 不是内部或外部命令」。
 *
 * 用法：node --no-warnings scripts/launch.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 先读 .env（v0.6）：启动器是环境的入口，必须在任何 process.env 读取之前加载，
// 这样 SMTP 等配置才会被下面拿到的 PORT/HOST 以及 spawn 透传给子进程的 env 一并带上。
// loadDefaultEnvFile 内部遵循「已存在的环境变量优先」，命令行临时注入不会被 .env 覆盖。
import { loadDefaultEnvFile } from './lib/env.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadDefaultEnvFile(ROOT);
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';
const LOGIN = `http://127.0.0.1:${PORT}/login`;
const APP_ID = 'shoushi-study';

const line = (t = '') => console.log(t);

function checkNode() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 5);
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, HOST);
  });
}

/** 读 /health，确认这个端口上是不是本项目 */
async function identify(port) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1200);
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return { ours: false, status: res.status };
    const data = await res.json();
    return { ours: data?.app === APP_ID, status: res.status, data };
  } catch {
    return { ours: false, offline: true };
  }
}

async function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const id = await identify(port);
    if (id.ours) return id;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '""', url], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    /* 打不开浏览器不算启动失败，地址已经打印出来了 */
  }
}

line();
line('  J-Magic v1.2.1 · 学习执行系统');
line(`  Node.js ${process.versions.node} · ${ROOT}`);
line();

if (!checkNode()) {
  line('  [错误] 需要 Node.js 22.5 或更高版本（依赖内置的 node:sqlite）。');
  line(`         当前版本：${process.versions.node}`);
  line('         下载地址：https://nodejs.org/');
  line();
  process.exit(1);
}

mkdirSync(path.join(ROOT, 'data'), { recursive: true });

if (!(await portFree(PORT))) {
  const id = await identify(PORT);
  if (id.ours) {
    line(`  本项目已经在 ${PORT} 端口运行（v${id.data.version || '?'}，pid ${id.data.pid ?? '-'}）。`);
    line(`  直接打开：${LOGIN}`);
    line();
    openBrowser(LOGIN);
    process.exit(0);
  }
  line(`  [错误] 端口 ${PORT} 被其他程序占用，不是本项目的服务。`);
  line(id.offline ? '         该端口没有响应 HTTP 请求。' : `         /health 返回 ${id.status}，应用标识不匹配。`);
  line('         为了不打开错误页面，本次没有启动浏览器。换一个端口再试：');
  line('           Windows:  set PORT=8790 && node --no-warnings scripts\\launch.mjs');
  line('           macOS/Linux:  PORT=8790 node --no-warnings scripts/launch.mjs');
  line();
  process.exit(2);
}

const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server', 'server.js')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env
});

child.on('error', (err) => {
  line(`\n  [错误] 启动失败：${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) line(`\n  服务已停止（${signal}）。`);
  else line('\n  服务已停止。');
  process.exit(code ?? 0);
});

const healthy = await waitHealthy(PORT, 20000);
if (healthy) {
  line(`  地址  ${LOGIN}`);
  line('  验证码会打印在本窗口，也写在 data/outbox.log（仅开发环境）');
  line('  停止服务：按 Ctrl+C，或直接关掉本窗口');
  line();
  openBrowser(LOGIN);
} else {
  line(`\n  [警告] 端口 ${PORT} 在 20 秒内没有通过健康检查，请检查上面的日志。\n`);
}
