/**
 * 本地 SMTP 测试桩（v0.6）。
 *
 * 用途有两个，都很实在：
 *   1. `npm test` 用它端到端验证 `server/smtp.js`——真的走一遍
 *      CONNECT → EHLO → AUTH → MAIL → RCPT → DATA，而不是 mock 掉 sendMail；
 *   2. `npm run mail:sink` 让人在没有真实邮箱授权码时也能把链路跑通，
 *      看看验证码邮件的实际内容长什么样。
 *
 * 它只实现验证码邮件需要的那部分协议。**不要拿它当生产邮件服务器**：
 * 没有队列、没有重试、没有 DKIM，连正文都只存在内存里。
 *
 * 一个实现细节值得记：socket 上**不能**设 `setEncoding('utf8')`。
 * STARTTLS 之后流里跑的是 TLS 记录（二进制），被 utf8 解码器啃过的字节无法还原，
 * 握手会以 `ERR_SSL_BAD_RECORD_TYPE` 失败。所以这里全程按 Buffer 切行，用到时再解码。
 */

import net from 'node:net';
import tls from 'node:tls';

const CRLF = Buffer.from('\r\n');
const TERMINATOR = Buffer.from('\r\n.\r\n');
const b64decode = (s) => Buffer.from(String(s), 'base64').toString('utf8');

/**
 * @param {object} opts
 * @param {number} [opts.port] 0 表示随机端口
 * @param {string} [opts.user] 期望的用户名；不填则不校验
 * @param {string} [opts.pass] 期望的授权码
 * @param {'ok'|'auth-fail'|'rcpt-reject'|'data-reject'|'greet-421'|'no-starttls'} [opts.mode]
 * @param {{key:string,cert:string}} [opts.tls] 提供则广播并支持 STARTTLS
 */
export function startSmtpSink(opts = {}) {
  let mode = opts.mode || 'ok';
  const messages = [];
  const commands = [];
  const sockets = new Set();
  const secureContext = opts.tls ? tls.createSecureContext({ key: opts.tls.key, cert: opts.tls.cert }) : null;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);

    let buf = Buffer.alloc(0);
    let inData = false;
    let dataChunks = [];
    let envelope = { from: '', to: [] };
    let authedAs = null;
    let stage = 'command';
    let secure = false;
    let sock = socket;

    if (mode === 'greet-421') {
      socket.end('421 sink busy, try later\r\n');
      return;
    }
    socket.write('220 smtp-sink ESMTP ready\r\n');

    const send = (line) => {
      if (!sock.destroyed) sock.write(line + '\r\n');
    };

    const handleCommand = (line) => {
      commands.push(line.split(' ')[0].split(':')[0]);
      const upper = line.toUpperCase();

      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        /* authMechanisms 可以只广播 LOGIN，用来覆盖「服务端不提供 PLAIN」这条分支 */
        const mechs = opts.authMechanisms || ['PLAIN', 'LOGIN'];
        const caps = ['250-smtp-sink', '250-SIZE 10485760', `250-AUTH ${mechs.join(' ')}`, '250-8BITMIME'];
        if (secureContext && !secure && mode !== 'no-starttls') caps.push('250-STARTTLS');
        caps.push('250 OK');
        sock.write(caps.join('\r\n') + '\r\n');
        return;
      }
      if (upper === 'STARTTLS') {
        if (!secureContext || secure) return send('454 TLS not available');
        send('220 Ready to start TLS');
        /* 必须暂停并摘掉监听：TLS 记录是二进制，交给 utf8 解码器就毁了 */
        sock.pause();
        sock.removeAllListeners('data');
        sock.removeAllListeners('error');
        sock.removeAllListeners('close');
        buf = Buffer.alloc(0);
        secure = true;
        const secured = new tls.TLSSocket(sock, { isServer: true, secureContext });
        sock = secured;
        attach(secured);
        secured.resume();
        return;
      }
      if (upper.startsWith('AUTH PLAIN')) {
        const parts = line.split(' ');
        const token = parts.length > 2 ? parts.slice(2).join(' ') : null;
        if (!token) {
          stage = 'auth-plain';
          return send('334 ');
        }
        const decoded = b64decode(token).split('\0');
        authedAs = decoded[1];
        if (mode === 'auth-fail' || (opts.user && (decoded[1] !== opts.user || decoded[2] !== opts.pass))) {
          return send('535 5.7.8 Authentication credentials invalid');
        }
        return send('235 2.7.0 Authentication successful');
      }
      if (upper === 'AUTH LOGIN') {
        stage = 'auth-user';
        return send('334 VXNlcm5hbWU6');
      }
      if (upper.startsWith('MAIL FROM')) {
        envelope = { from: /<([^>]*)>/.exec(line)?.[1] || '', to: [] };
        return send('250 2.1.0 OK');
      }
      if (upper.startsWith('RCPT TO')) {
        const to = /<([^>]*)>/.exec(line)?.[1] || '';
        if (mode === 'rcpt-reject' || /(^|\W)reject@/.test(to)) return send('550 5.1.1 No such recipient');
        envelope.to.push(to);
        return send('250 2.1.5 OK');
      }
      if (upper === 'DATA') {
        inData = true;
        dataChunks = [];
        return send('354 End data with <CR><LF>.<CR><LF>');
      }
      if (upper === 'QUIT') {
        send('221 2.0.0 Bye');
        sock.end();
        return;
      }
      if (upper === 'RSET') return send('250 OK');
      return send('502 5.5.2 Command not implemented');
    };

    const commitMessage = (rawBuffer) => {
      /* 去点填充：客户端把以 `.` 开头的行写成 `..`，收件端要还原 */
      const text = rawBuffer.toString('utf8').replace(/\r\n\.\./g, '\r\n.');
      messages.push({ ...envelope, raw: text, authedAs, secure });
      envelope = { from: '', to: [] };
    };

    /**
     * 单次数据到来后要「一直推进到推不动为止」。
     * 不能只处理命令行就返回：一个 chunk 里常常同时包含
     * `DATA\r\n<正文>\r\n.\r\n`，只切命令会让正文永远等下一个 chunk。
     */
    function pump() {
      for (;;) {
        if (inData) {
          const idx = buf.indexOf(TERMINATOR);
          if (idx === -1) return;
          dataChunks.push(buf.subarray(0, idx));
          buf = buf.subarray(idx + TERMINATOR.length);
          const raw = Buffer.concat(dataChunks);
          dataChunks = [];
          inData = false;
          commitMessage(raw);
          if (mode === 'data-reject') send('554 5.7.1 Message rejected by policy');
          else send('250 2.0.0 Ok: queued as ' + Math.random().toString(36).slice(2, 10).toUpperCase());
          continue;
        }

        const i = buf.indexOf(CRLF);
        if (i === -1) return;
        const line = buf.subarray(0, i).toString('utf8');
        buf = buf.subarray(i + CRLF.length);

        if (stage === 'auth-user') {
          authedAs = b64decode(line);
          stage = 'auth-pass';
          send('334 UGFzc3dvcmQ6');
          continue;
        }
        if (stage === 'auth-pass') {
          const pass = b64decode(line);
          stage = 'command';
          if (mode === 'auth-fail' || (opts.user && (authedAs !== opts.user || pass !== opts.pass))) {
            send('535 5.7.8 Authentication credentials invalid');
          } else {
            send('235 2.7.0 Authentication successful');
          }
          continue;
        }
        if (stage === 'auth-plain') {
          stage = 'command';
          const decoded = b64decode(line).split('\0');
          authedAs = decoded[1];
          if (mode === 'auth-fail' || (opts.user && (decoded[1] !== opts.user || decoded[2] !== opts.pass))) {
            send('535 5.7.8 Authentication credentials invalid');
          } else {
            send('235 2.7.0 Authentication successful');
          }
          continue;
        }
        handleCommand(line);
      }
    }

    function attach(target) {
      target.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        pump();
      });
      target.on('error', () => {});
      target.on('close', () => {
        sockets.delete(target);
        if (target !== socket) sockets.delete(socket);
      });
    }

    attach(socket);
  });

  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        messages,
        commands,
        setMode: (m) => {
          mode = m;
        },
        close: () =>
          new Promise((done) => {
            sockets.forEach((s) => {
              try {
                s.destroy();
              } catch {
                /* ignore */
              }
            });
            server.close(() => done());
          })
      });
    });
  });
}
