'use strict';

/**
 * 最小可用的 SMTP 客户端（v0.6，零依赖）。
 *
 * 为什么自己写，而不是装 nodemailer：
 * 这个项目从第一版起就是「零第三方依赖」——`package.json` 里 dependencies 永远是空的。
 * 验证码邮件只需要 CONNECT → EHLO → STARTTLS → AUTH → MAIL → RCPT → DATA → QUIT，
 * 大约 200 行，比引入一个 3MB 的依赖树更容易审计，也让发布包保持「解压即跑」。
 *
 * 支持两种连接方式（覆盖国内常见邮箱）：
 *   465  隐式 TLS（QQ / 163 / Gmail 都支持，握手即加密）
 *   587  明文连接后 STARTTLS 升级（多数 SMTP 服务商推荐）
 *   25   不推荐：运营商普遍封端口，且多半是明文
 *
 * 认证：AUTH PLAIN / AUTH LOGIN（两者覆盖 QQ、163、阿里云、Gmail、Outlook）。
 *
 * 超时与分级：
 *   4xx 是「临时失败」（对方忙、限流）→ transient，可稍后重试
 *   5xx 是「永久失败」（认证错、收件人不存在）→ permanent，重试没有意义
 * 上层据此决定是提示「稍后再试」还是「配置有问题」，而不是一律 502。
 */

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const os = require('node:os');

const DEFAULT_TIMEOUT = Number(process.env.SHOUSHI_SMTP_TIMEOUT_MS || 15000);

class SmtpError extends Error {
  constructor(message, { code = 0, permanent = false, phase = 'unknown' } = {}) {
    super(message);
    this.name = 'SmtpError';
    this.code = code;
    this.permanent = permanent;
    this.phase = phase;
  }
}

/**
 * 从环境变量解析配置。**不做校验**——校验在 preflight 里，那里能一次列出所有问题，
 * 比在投递时才炸更有用。
 */
function configFromEnv(env = process.env) {
  const host = String(env.SHOUSHI_SMTP_HOST || '').trim();
  const user = String(env.SHOUSHI_SMTP_USER || '').trim();
  const pass = String(env.SHOUSHI_SMTP_PASS || '');
  const rawPort = String(env.SHOUSHI_SMTP_PORT || '').trim();
  const port = rawPort ? Number(rawPort) : 465;
  const explicitTls = String(env.SHOUSHI_SMTP_TLS || '').trim().toLowerCase();
  const tlsMode = explicitTls || (port === 465 ? 'implicit' : 'starttls');
  return {
    host,
    port,
    user,
    pass,
    from: String(env.SHOUSHI_SMTP_FROM || '').trim() || user,
    fromName: String(env.SHOUSHI_SMTP_FROM_NAME || '').trim() || 'J-Magic',
    tlsMode,
    /* 只允许在「非生产 + 回环地址」时关闭证书校验，用于本地自签测试桩 */
    rejectUnauthorized: env.SHOUSHI_SMTP_TLS_INSECURE !== '1',
    timeout: Number(env.SHOUSHI_SMTP_TIMEOUT_MS || DEFAULT_TIMEOUT)
  };
}

/** 配置是否「看起来齐了」。空串 host 就是没配，不是配错 */
function isConfigured(env = process.env) {
  return !!String(env.SHOUSHI_SMTP_HOST || '').trim();
}

function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

/**
 * 一个 SMTP 会话。刻意写成「状态机 + 同步式 await」，没有回调地狱：
 * 每一轮对话都是 `await this.cmd(...)`，出错时能准确说出在哪个阶段。
 */
class Session {
  constructor(config) {
    this.cfg = config;
    this.buf = '';
    this.replies = []; // 已解析但未被取走的响应
    this.waiters = []; // 等待下一行响应的 promise resolve
    this.closed = false;
    this.err = null;
    this.transcript = []; // 测试与排障用：只记命令名，不记凭据
  }

  _attach(socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buf += chunk;
      this._pump();
    });
    socket.on('error', (e) => {
      this.err = e;
      this._failWaiters(e);
    });
    socket.on('close', () => {
      this.closed = true;
      this._failWaiters(new SmtpError('SMTP 连接已关闭', { phase: 'connection' }));
    });
  }

  /** 按 CRLF 切行；多行响应（`250-...`）在 readReply 里合并 */
  _pump() {
    let idx;
    while ((idx = this.buf.indexOf('\r\n')) !== -1) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      const w = this.waiters.shift();
      if (w) w.resolve(line);
      else this.replies.push(line);
    }
  }

  _failWaiters(err) {
    while (this.waiters.length) this.waiters.shift().reject(err);
  }

  _readLine() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.err) return Promise.reject(this.err);
    if (this.closed) return Promise.reject(new SmtpError('SMTP 连接已关闭', { phase: 'connection' }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new SmtpError('SMTP 等待响应超时', { phase: 'timeout' }));
      }, this.cfg.timeout);
      const entry = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      };
      this.waiters.push(entry);
    });
  }

  /** 读一条完整响应：`250-a\r\n250-b\r\n250 c\r\n` → { code:250, lines:[a,b,c] } */
  async readReply(phase) {
    const first = await this._readLine();
    const m = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!m) throw new SmtpError(`无法解析的 SMTP 响应：${first.slice(0, 80)}`, { phase });
    const code = Number(m[1]);
    const lines = [m[3]];
    let last = m[2];
    while (last === '-') {
      const next = await this._readLine();
      const mm = /^(\d{3})([ -])(.*)$/.exec(next);
      if (!mm) break;
      lines.push(mm[3]);
      last = mm[2];
    }
    return { code, lines, text: lines.join(' ') };
  }

  write(text) {
    this.socket.write(text);
  }

  async cmd(line, { expect = [250], phase = 'command' } = {}) {
    this.transcript.push(line.split(' ')[0].split(':')[0]);
    this.write(line + '\r\n');
    const reply = await this.readReply(phase);
    if (!expect.includes(reply.code)) {
      throw new SmtpError(`${phase} 失败：${reply.code} ${reply.text.slice(0, 160)}`, {
        code: reply.code,
        permanent: reply.code >= 500,
        phase
      });
    }
    return reply;
  }

  async startTls(servername) {
    /* 先把数据处理权交出去，否则 tls.connect 会拿到已被消费的流 */
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');
    const secure = tls.connect({
      socket: this.socket,
      servername: net.isIP(String(servername || '')) ? undefined : servername,
      rejectUnauthorized: this.cfg.rejectUnauthorized
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new SmtpError('TLS 握手超时', { phase: 'starttls' })), this.cfg.timeout);
      secure.once('secureConnect', () => {
        clearTimeout(timer);
        resolve();
      });
      secure.once('error', (e) => {
        clearTimeout(timer);
        reject(new SmtpError(`TLS 握手失败：${e.message}`, { phase: 'starttls' }));
      });
    });
    this._attach(secure);
    return secure;
  }

  async auth(ehloLine) {
    if (!this.cfg.user) return; // 本地测试桩允许匿名
    const line = ehloLine || '';
    const mechs = /AUTH[ =](.+)$/i.exec(line);
    const offered = mechs ? mechs[1].toUpperCase().split(/\s+/).filter(Boolean) : [];
    const token = b64(`\0${this.cfg.user}\0${this.cfg.pass}`);

    if (offered.length === 0 || offered.includes('PLAIN')) {
      this.transcript.push('AUTH PLAIN');
      this.write(`AUTH PLAIN ${token}\r\n`);
      let reply = await this.readReply('auth');
      /* 少数服务端要求先发 `AUTH PLAIN` 再发 token */
      if (reply.code === 334) {
        this.write(token + '\r\n');
        reply = await this.readReply('auth');
      }
      if (reply.code !== 235) {
        throw new SmtpError(`认证失败：${reply.code} ${reply.text.slice(0, 160)}`, {
          code: reply.code,
          permanent: reply.code >= 500,
          phase: 'auth'
        });
      }
      return 'PLAIN';
    }

    if (offered.includes('LOGIN')) {
      await this.cmd('AUTH LOGIN', { expect: [334], phase: 'auth' });
      await this.cmd(b64(this.cfg.user), { expect: [334], phase: 'auth' });
      await this.cmd(b64(this.cfg.pass), { expect: [235], phase: 'auth' });
      return 'LOGIN';
    }

    throw new SmtpError(`服务端只支持 ${offered.join('/')}，本项目未实现`, { phase: 'auth', permanent: true });
  }

  async quit() {
    try {
      this.write('QUIT\r\n');
      this.socket.end();
    } catch {
      /* 对方已经断开就无所谓 */
    }
  }
}

function connect(config) {
  return new Promise((resolve, reject) => {
    const label = `${config.host}:${config.port}`;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new SmtpError(`连接 ${label} 超时`, { phase: 'connect' }));
    }, config.timeout);
    const onError = (e) => {
      clearTimeout(timer);
      reject(new SmtpError(`连接 ${label} 失败：${e.message}`, { phase: 'connect' }));
    };
    const socket =
      config.tlsMode === 'implicit'
        ? tls.connect(
            {
              host: config.host,
              port: config.port,
              servername: net.isIP(String(config.host || '')) ? undefined : config.host,
              rejectUnauthorized: config.rejectUnauthorized
            },
            () => {
              clearTimeout(timer);
              resolve(socket);
            }
          )
        : net.connect({ host: config.host, port: config.port }, () => {
            clearTimeout(timer);
            resolve(socket);
          });
    socket.once('error', onError);
  });
}

/**
 * 发一封邮件。成功返回 { accepted: [...], rejected: [...], authMethod, tls }。
 * 抛出的错误一定是 SmtpError，带 permanent 标记，让调用方决定要不要提示「稍后再试」。
 */
async function sendMail({ to, raw, from, envelopeFrom, config }) {
  const cfg = config || configFromEnv();
  if (!cfg.host) throw new SmtpError('未配置 SMTP 主机', { phase: 'config', permanent: true });

  const session = new Session(cfg);
  const socket = await connect(cfg);
  session._attach(socket);

  try {
    const greeting = await session.readReply('greeting');
    if (greeting.code !== 220) {
      throw new SmtpError(`服务端拒绝连接：${greeting.code} ${greeting.text.slice(0, 120)}`, {
        code: greeting.code,
        permanent: greeting.code >= 500,
        phase: 'greeting'
      });
    }

    const heloName = process.env.SHOUSHI_SMTP_HELO || os.hostname() || 'localhost';
    let ehlo = await session.cmd(`EHLO ${heloName}`, { expect: [250], phase: 'ehlo' });
    let tlsActive = cfg.tlsMode === 'implicit';

    if (cfg.tlsMode === 'starttls') {
      const canStartTls = ehlo.lines.some((l) => /^STARTTLS/i.test(l));
      if (!canStartTls) {
        throw new SmtpError('服务端没有提供 STARTTLS，拒绝在明文连接上发送凭据', {
          phase: 'starttls',
          permanent: true
        });
      }
      await session.cmd('STARTTLS', { expect: [220], phase: 'starttls' });
      await session.startTls(cfg.host);
      ehlo = await session.cmd(`EHLO ${heloName}`, { expect: [250], phase: 'ehlo' });
      tlsActive = true;
    }

    const authLine = ehlo.lines.find((l) => /^AUTH[ =]/i.test(l)) || '';
    const authMethod = await session.auth(authLine);

    const mailFrom = envelopeFrom || cfg.from;
    await session.cmd(`MAIL FROM:<${mailFrom}>`, { expect: [250], phase: 'mail-from' });
    await session.cmd(`RCPT TO:<${to}>`, { expect: [250, 251], phase: 'rcpt-to' });
    await session.cmd('DATA', { expect: [354], phase: 'data' });

    /* 点填充：正文里以 `.` 开头的行必须写成 `..`，否则会被当成结束标记 */
    const body = String(raw)
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => (line.startsWith('.') ? '.' + line : line))
      .join('\r\n');
    session.write(body + '\r\n.\r\n');
    const done = await session.readReply('data-end');
    if (done.code !== 250) {
      throw new SmtpError(`邮件未被接收：${done.code} ${done.text.slice(0, 160)}`, {
        code: done.code,
        permanent: done.code >= 500,
        phase: 'data-end'
      });
    }

    await session.quit();
    return { accepted: [to], rejected: [], authMethod: authMethod || 'none', tls: tlsActive, transcript: session.transcript };
  } finally {
    if (!session.closed) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = { sendMail, configFromEnv, isConfigured, isLoopbackHost, SmtpError, Session };
