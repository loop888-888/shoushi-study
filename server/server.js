'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const auth = require('./auth');
const api = require('./api');
const storage = require('./storage');
const { db, ROOT, DATA_DIR } = require('./db');
const { sendJson, parseCookies, clientIp, readJson, createLimiter, cookie } = require('./http');
const { ApiError } = require('./errors');
const { IS_PROD, ENV, channelStatus } = require('./deliver');
const { runPreflight, formatReport } = require('./preflight');
const metrics = require('./metrics');

const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';
const SECURE = process.env.SHOUSHI_SECURE_COOKIE === '1';

/**
 * TLS 与反向代理（v0.6）。
 *
 * 两种部署方式都支持，二选一：
 *   A. Node 自己终结 TLS：设 SHOUSHI_TLS_CERT / SHOUSHI_TLS_KEY（PEM 文件路径）
 *   B. Caddy / nginx 终结 TLS，Node 只监听回环明文：设 SHOUSHI_TRUST_PROXY=1
 *
 * **不设 TRUST_PROXY 就不读 X-Forwarded-Proto**：这个头谁都能伪造，
 * 无条件相信它等于让攻击者自己宣称「我是 https」，从而骗到 Secure Cookie 的判断。
 * 只有明确知道前面有一层自己控制的代理时才打开。
 *
 * SHOUSHI_FORCE_HTTPS=1 时，明文请求一律 308 跳到 https。这条只在反代部署下有意义。
 */
const TLS = (() => {
  const certPath = process.env.SHOUSHI_TLS_CERT;
  const keyPath = process.env.SHOUSHI_TLS_KEY;
  if (!certPath || !keyPath) return { enabled: false };
  try {
    return { enabled: true, cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), certPath, keyPath };
  } catch (err) {
    console.error(`[tls] 无法读取证书或私钥：${err.message}`);
    process.exit(3);
  }
})();
const TRUST_PROXY = process.env.SHOUSHI_TRUST_PROXY === '1';
const FORCE_HTTPS = process.env.SHOUSHI_FORCE_HTTPS === '1';
const HSTS_MAX_AGE = Number(process.env.SHOUSHI_HSTS_MAX_AGE || 31536000);

function isSecureReq(req) {
  if (TLS.enabled) return true;
  if (!TRUST_PROXY) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

/**
 * HSTS 只在「生产 + 本次响应确实走 TLS」时发。
 * 开发环境发 HSTS 会让 localhost 被浏览器记住，之后连自签证书都进不去，纯属自找麻烦。
 */
function applyTransportHeaders(req, res) {
  if (IS_PROD && isSecureReq(req) && HSTS_MAX_AGE > 0) {
    res.setHeader('Strict-Transport-Security', `max-age=${HSTS_MAX_AGE}; includeSubDomains`);
  }
}

/* 进程身份：启动器与 stop 脚本靠它判断「这个端口上是不是本项目」 */
const APP_ID = 'shoushi-study';
const VERSION = require('../package.json').version;
const STARTED_AT = new Date().toISOString();
const PID_FILE = path.join(DATA_DIR, 'server.pid');

const APP_ROUTES = new Set([
  '/today',
  '/focus',
  '/library',
  '/vocabulary',
  '/review',
  '/stats',
  '/profile',
  '/public-library',
  '/discussion',
  '/weekly',
  '/admin'
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

const apiLimiter = createLimiter();

/**
 * 协议页里的运营信息由部署者配置，避免出现「空白主体」或写死个人手机号。
 * 未配置时明确显示「未配置」，让访客一眼看出这不是已备案的正式服务。
 */
const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const LEGAL_FALLBACK = {
  OPERATOR: '未配置（部署者尚未填写运营主体）',
  CONTACT: '未配置（部署者尚未填写联系邮箱）',
  DPO: '未配置（部署者尚未指定个人信息保护负责人）',
  COMPLAINT: '未配置（部署者尚未填写投诉渠道）',
  /* 备案号没填时明确显示"待配置"，而不是留空让人以为已经合规 */
  ICP: 'ICP 备案号待配置'
};

const LEGAL_VARS = {
  OPERATOR: esc(process.env.SHOUSHI_OPERATOR || LEGAL_FALLBACK.OPERATOR),
  CONTACT: esc(process.env.SHOUSHI_CONTACT || LEGAL_FALLBACK.CONTACT),
  DPO: esc(process.env.SHOUSHI_DPO || LEGAL_FALLBACK.DPO),
  COMPLAINT: esc(process.env.SHOUSHI_COMPLAINT || LEGAL_FALLBACK.COMPLAINT),
  ICP: process.env.SHOUSHI_ICP && process.env.SHOUSHI_ICP.trim()
    ? esc(process.env.SHOUSHI_ICP.trim())
    : LEGAL_FALLBACK.ICP
};

function renderLegal(html) {
  return html.replace(/\{\{([A-Z]+)\}\}/g, (m, key) => (key in LEGAL_VARS ? LEGAL_VARS[key] : m));
}

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "connect-src 'self'",
      "frame-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'"
    ].join('; ')
  };
}

function sendHtml(res, status, html, extra = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...securityHeaders(),
    ...extra
  });
  res.end(body);
}

function sendFileAsset(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const data = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    ...securityHeaders()
  });
  res.end(data);
}

function redirect(res, location, extra = {}) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...extra });
  res.end();
}

function safeJoin(base, target) {
  const resolved = path.resolve(base, '.' + path.posix.normalize(target));
  if (!resolved.startsWith(path.resolve(base) + path.sep)) return null;
  return resolved;
}

function readSession(req) {
  const cookies = parseCookies(req);
  const token = cookies.ss_sid || '';
  const row = token ? auth.resolveSession(token) : null;
  return { token, row };
}

function checkCsrf(req, url) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  if (req.headers['x-shoushi-csrf'] !== '1') {
    throw new ApiError(403, 'CSRF_REJECTED', '缺少请求校验头，请刷新页面后重试');
  }
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      host = '';
    }
    if (host && host !== req.headers.host) {
      throw new ApiError(403, 'CROSS_ORIGIN', '跨站请求已被拒绝');
    }
  }
}

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  const { token, row } = readSession(req);

  if (!apiLimiter(`api:${ip}`, 60 * 1000, 300).allowed) {
    return sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } });
  }
  checkCsrf(req, url);

  const isUpload =
    ['/api/files', '/api/public-library'].includes(url.pathname) && req.method === 'POST';
  /* 头像走 JSON base64，需要比默认 1MB 更大的 body（2MB 图 → 约 2.7MB base64） */
  const isAvatar =
    ['/api/me/avatar', '/api/me/avatar/public'].includes(url.pathname) && req.method === 'POST';
  const bodyLimit = isUpload ? storage.MAX_FILE_SIZE + 1024 : isAvatar ? 4 * 1024 * 1024 : 1024 * 1024;
  let raw = Buffer.alloc(0);
  let body = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    raw = await require('./http').readBody(req, bodyLimit);
    if (!isUpload && raw.length) {
      try {
        body = JSON.parse(raw.toString('utf8')) || {};
      } catch {
        throw new ApiError(400, 'INVALID_JSON', '请求体不是合法 JSON');
      }
    }
  }

  const subPath = url.pathname.slice(4) || '/';
  const match = api.compiled
    .map((r) => ({ r, m: r.re.exec(subPath) }))
    .find((x) => x.m && x.r.method === req.method);

  if (!match) throw new ApiError(404, 'NOT_FOUND', '接口不存在');
  const { r, m } = match;
  if (r.needAuth && !row) throw new ApiError(401, 'UNAUTHORIZED', '请先登录');

  const params = {};
  r.keys.forEach((key, i) => {
    params[key] = decodeURIComponent(m[i + 1]);
  });

  const ctx = {
    req,
    res,
    url,
    ip,
    /* 由「本次请求是否真的走 TLS」决定，不是由配置猜。反代后面靠 X-Forwarded-Proto（需显式信任） */
    secure: isSecureReq(req),
    token,
    user: row || null,
    body,
    raw,
    query: url.searchParams,
    params
  };

  const result = await r.handler(ctx);
  if (!result) return; // handler 已自行写入响应
  if (result.raw) {
    const payload = Buffer.from(JSON.stringify(result.body, null, 2), 'utf8');
    res.writeHead(result.status || 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      ...(result.headers || {}),
      ...securityHeaders()
    });
    return res.end(payload);
  }
  sendJson(res, result.status || 200, result.body, { ...(result.headers || {}), ...securityHeaders() });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  applyTransportHeaders(req, res);

  /* 反代部署下的 HTTP → HTTPS 跳转。用 308 保留方法与请求体，307 亦可，302 会丢 POST */
  if (FORCE_HTTPS && !isSecureReq(req)) {
    const host = String(req.headers.host || '').replace(/:[0-9]+$/, '');
    res.writeHead(308, { Location: `https://${host}${req.url}`, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendHtml(
        res,
        405,
        '<!doctype html><meta charset="utf-8"><title>405</title><p style="font-family:sans-serif;padding:40px">方法不允许。</p>'
      );
    }

    const { row } = readSession(req);

    /* 健康检查：不鉴权、不带 Cookie 依赖，只回答「我是谁」 */
    /**
     * 存活探针（v0.6 新增）。
     *
     * 和 /health 分开的原因：反代的健康检查只要知道「进程还在应答」，
     * 而给它一份含用户数、磁盘、备份年龄的 JSON，等于免费对外公布运维细节。
     * 所以 /healthz 永远只说一句话。
     */
    if (pathname === '/healthz') {
      return sendJson(res, 200, { ok: true }, { 'Cache-Control': 'no-store' });
    }

    if (pathname === '/health') {
      const body = {
        app: APP_ID,
        version: VERSION,
        env: IS_PROD ? 'production' : 'development',
        startedAt: STARTED_AT,
        port: PORT,
        /* 探针据此判断「能不能登录」，不用去猜部署配了什么（v0.5） */
        channels: channelStatus()
      };
      /* 生产环境不暴露进程号，本地/受控环境才给，供启动器核对身份 */
      if (!IS_PROD) body.pid = process.pid;

      /**
       * 详细指标只给两种人：本机访问者，或持有 SHOUSHI_METRICS_TOKEN 的监控系统。
       * 默认对外只回「版本 + 通道 + 告警条数」，不泄露用户量、磁盘和备份情况。
       */
      const direct = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const isLocal = direct === '127.0.0.1' || direct === '::1';
      const token = String(req.headers['x-shoushi-metrics'] || url.searchParams.get('token') || '');
      const expected = process.env.SHOUSHI_METRICS_TOKEN || '';
      const allowed = isLocal || (expected && token && token === expected);
      if (allowed) {
        body.metrics = metrics.brief();
      } else {
        body.alerts = metrics.brief().alerts.map((a) => ({ level: a.level, code: a.code }));
      }
      return sendJson(res, 200, body, { 'Cache-Control': 'no-store' });
    }

    if (pathname === '/') {
      return redirect(res, row ? '/today' : '/login');
    }

    if (pathname === '/login') {
      if (row) return redirect(res, '/today');
      return sendHtml(res, 200, renderLegal(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')));
    }

    /* 找回密码页：公开可访问（登录态之外），令牌在 query 里，前端提交给确认接口 */
    if (pathname === '/reset') {
      return sendHtml(res, 200, renderLegal(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')));
    }

    if (APP_ROUTES.has(pathname)) {
      if (!row) return redirect(res, `/login?next=${encodeURIComponent(pathname)}`);
      return sendHtml(res, 200, renderLegal(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')));
    }

    if (pathname === '/legal/terms' || pathname === '/legal/privacy') {
      const file = path.join(PUBLIC_DIR, 'legal', `${pathname.split('/').pop()}.html`);
      if (fs.existsSync(file)) return sendHtml(res, 200, renderLegal(fs.readFileSync(file, 'utf8')));
    }

    const asset = safeJoin(PUBLIC_DIR, pathname);
    if (asset && fs.existsSync(asset) && fs.statSync(asset).isFile()) {
      return sendFileAsset(res, asset);
    }

    return sendHtml(
      res,
      404,
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>页面不存在 · J-Magic</title>
       <body style="margin:0;background:#0e1013;color:#dde1e6;font-family:system-ui,sans-serif">
       <div style="max-width:520px;margin:16vh auto;padding:0 24px">
       <p style="letter-spacing:.3em;color:#8d6a4c;font-size:12px">SHOUSHI · 404</p>
       <h1 style="font-weight:300;letter-spacing:.12em">这里没有记录</h1>
       <p style="color:#858d97;line-height:1.9;font-size:14px">地址可能已失效。<a href="/today" style="color:#cf5449">回到今日执行</a></p>
       </div></body></html>`
    );
  } catch (err) {
    const status = err.status || 500;
    const code = err.code || 'INTERNAL_ERROR';
    if (status >= 500) console.error('[api]', req.method, pathname, err);
    if (pathname.startsWith('/api/')) {
      return sendJson(res, status, {
        error: { code, message: status >= 500 ? '服务器内部错误' : err.message, ...(err.extra || {}) }
      });
    }
    return sendHtml(
      res,
      status,
      `<!doctype html><meta charset="utf-8"><title>出错了</title><p style="font-family:sans-serif;padding:40px">${
        status >= 500 ? '服务器内部错误' : err.message
      }</p>`
    );
  }
}

function writePidFile() {
  try {
    const payload = {
      app: APP_ID,
      version: VERSION,
      pid: process.pid,
      host: HOST,
      port: PORT,
      startedAt: STARTED_AT,
      root: ROOT
    };
    fs.writeFileSync(PID_FILE, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  } catch (err) {
    console.error('[pid] 写入 data/server.pid 失败：', err.message);
  }
}

function removePidFile() {
  try {
    if (!fs.existsSync(PID_FILE)) return;
    const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (data.pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch {
    /* 文件被改过就不动它，避免误删 */
  }
}

/**
 * 启动前先自检：配置矛盾（网关无密钥、生产未开 Secure Cookie）不该等到用户点「获取验证码」
 * 才暴露。fatal 且 strict 时退出码 3，让启动脚本与 systemd 一眼看出是配置问题而不是崩溃。
 */
const PREFLIGHT = runPreflight();
if (PREFLIGHT.shouldAbort) {
  console.error(`\n  J-Magic · 学习执行系统 v${VERSION} 无法启动`);
  console.error(formatReport(PREFLIGHT));
  console.error('\n  以上是「配了但配错」的问题，启动下去只会让用户看到莫名其妙的失败。');
  console.error('  修改环境变量后重试；确实要先跑起来可临时设 SHOUSHI_PREFLIGHT=warn。\n');
  process.exit(3);
}

const server = TLS.enabled
  ? https.createServer({ key: TLS.key, cert: TLS.cert }, handleRequest)
  : http.createServer(handleRequest);

server.requestTimeout = 0;

server.listen(PORT, HOST, () => {
  writePidFile();
  /* 每周学习周报：启动时补齐上一整周，之后每 6 小时再检查一次（周一凌晨会自动补上） */
  try {
    const weekly = api.ensureWeeklyReports();
    if (weekly.generated) console.log(`  [周报] 已自动生成 ${weekly.generated} 份 ${weekly.weekStart} 周报`);
  } catch (err) {
    console.error(`[周报] 自动生成失败：${err.message}`);
  }
  const weeklyTimer = setInterval(() => {
    try {
      api.ensureWeeklyReports();
    } catch (err) {
      console.error(`[周报] 定时任务失败：${err.message}`);
    }
  }, 6 * 3600 * 1000);
  weeklyTimer.unref();
  console.log(`\n  J-Magic · 学习执行系统 v${VERSION}`);
  console.log(`  ${TLS.enabled ? 'https' : 'http'}://${HOST}:${PORT}/login   （环境：${ENV}${TRUST_PROXY ? '，信任反代' : ''}）`);
  console.log(`  数据库：${path.join(DATA_DIR, 'app.db')}`);
  console.log(`  上传目录：${path.join(DATA_DIR, 'uploads')}`);
  console.log(`\n${formatReport(PREFLIGHT)}`);
  console.log(`\n  进程标识：${APP_ID}  pid ${process.pid}  → ${PID_FILE}\n`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  [错误] 端口 ${PORT} 已被占用，服务没有启动。`);
    console.error('  如果是本项目已在运行，直接访问上面那个地址；');
    console.error('  如果是别的程序占着，换端口再试：');
    console.error('    PORT=8790 npm start        （Windows: set PORT=8790 && npm start）\n');
    process.exit(2);
  }
  console.error('[server]', err);
  process.exit(1);
});

setInterval(() => {
  try {
    auth.purgeExpired();
  } catch (err) {
    console.error('[purge]', err.message);
  }
  /* 补丁（4）§4.1：隔离保留到期清理，失败只写审计、不静默丢文件 */
  try {
    const r = api.cleanupQuarantinedLibrary();
    if (r.purged || r.recovered || r.failed) {
      console.log(`[quarantine] 补隔离 ${r.recovered} · 清理 ${r.purged} · 失败 ${r.failed}`);
    }
  } catch (err) {
    console.error('[quarantine]', err.message);
  }
}, 3600 * 1000).unref();

process.on('SIGINT', () => {
  removePidFile();
  server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  removePidFile();
  process.exit(0);
});

process.on('exit', () => removePidFile());
