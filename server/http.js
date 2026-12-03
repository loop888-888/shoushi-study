'use strict';

const { ApiError } = require('./errors');

const MAX_BODY = 1024 * 1024; // 1 MB；文件上传走由 SHOUSHI_FILE_MAX_BYTES 控制的独立通道

function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(body);
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    const k = pair.slice(0, i).trim();
    if (!k) return;
    try {
      out[k] = decodeURIComponent(pair.slice(i + 1).trim());
    } catch {
      out[k] = pair.slice(i + 1).trim();
    }
  });
  return out;
}

function cookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/'];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${opts.sameSite || 'Lax'}`);
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 取真实客户端 IP。
 *
 * v0.5 无条件相信 X-Forwarded-For——这是个能被客户端随手伪造的头，
 * 于是「按 IP 限流」可以靠每次换一个假 XFF 绕过去，日志里的来源也全是假的。
 *
 * 现在默认只认 TCP 连接的源地址；只有显式 `SHOUSHI_TRUST_PROXY=1`
 * （前面确实有一层自己控制的 Caddy / nginx）时才读 XFF 的最左一段。
 */
function clientIp(req, trustProxy = process.env.SHOUSHI_TRUST_PROXY === '1') {
  const direct = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!trustProxy) return direct || 'unknown';
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (fwd || direct || 'unknown').replace(/^::ffff:/, '');
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = MAX_BODY) {
  const raw = await readBody(req, limit);
  if (!raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new ApiError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
}

/** 简单的内存滑窗，用于 API 级防刷（进程内，单机足够） */
function createLimiter() {
  const hits = new Map();
  return function hit(key, windowMs, max) {
    const t = Date.now();
    const list = (hits.get(key) || []).filter((ts) => t - ts < windowMs);
    list.push(t);
    hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return { allowed: list.length <= max, retryAfter: list.length > max ? windowMs : 0 };
  };
}

module.exports = { MAX_BODY, sendJson, parseCookies, cookie, clientIp, readBody, readJson, createLimiter };
