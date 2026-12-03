/**
 * 本地自签证书（v0.6）。
 *
 * 用途：在没有域名、没有 Let's Encrypt 的情况下，把 **HTTPS 与 STARTTLS 这两条代码路径**
 * 真的跑起来一遍。
 *
 * 这不是「假装部署好了」——自签证书浏览器不认，公网也用不了。
 * 但它能证明：TLS 监听、Secure Cookie、HSTS 头、`X-Forwarded-Proto` 判定、
 * SMTP 的 STARTTLS 升级，这些**代码**是对的。真正上线只差一张受信任的证书，
 * 而那张证书由 Caddy / certbot 用真实域名签发，不归本项目管。
 *
 * 依赖系统里的 openssl（Windows 的 Git Bash 自带，macOS/Linux 天生有）。
 * 找不到、或生成失败，就返回 null，调用方据此跳过 TLS 相关断言并**如实报告跳过**，不静默通过。
 *
 * 补丁（1）§5：生成失败**绝不抛异常**。此前 `execFileSync` 裸调用，
 * 在缺 openssl.cnf 的机器上会把整个 `npm test` 进程带崩——
 * 崩在 STARTTLS 之前，后面的断言（连同补丁第一批新增的账号测试）一条都没跑。
 *
 * 某些 Windows 机器需要显式指定 openssl 配置文件：
 *   set OPENSSL_CONF=D:\Anaconda\Library\ssl\openssl.cnf
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIR = path.join(__dirname, '..', 'data', 'tls');

export function opensslAvailable() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 生成（或复用）一对自签证书。
 * @param {{dir?:string, hosts?:string[], force?:boolean}} opts
 * @returns {{keyPath:string, certPath:string, key:string, cert:string, created:boolean}|null}
 */
export function ensureSelfSignedCert(opts = {}) {
  const dir = opts.dir || DEFAULT_DIR;
  const hosts = opts.hosts || ['localhost', '127.0.0.1'];
  const keyPath = path.join(dir, 'dev-key.pem');
  const certPath = path.join(dir, 'dev-cert.pem');

  if (!opts.force && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    try {
      const cert = fs.readFileSync(certPath, 'utf8');
      /* 有效期过半就重签，免得某天测试突然因为证书过期而红 */
      const notAfter = /Not After\s*:\s*(.+)/.exec(
        execFileSync('openssl', ['x509', '-in', certPath, '-noout', '-enddate'], { encoding: 'utf8' })
      )?.[1];
      const stillFresh = notAfter ? Date.parse(notAfter) - Date.now() > 30 * 24 * 3600 * 1000 : false;
      if (stillFresh) {
        return { keyPath, certPath, key: fs.readFileSync(keyPath, 'utf8'), cert, created: false };
      }
    } catch {
      /* 读不出有效期就当它过期，重新签一份 */
    }
  }

  if (!opensslAvailable()) return null;

  try {
    fs.mkdirSync(dir, { recursive: true });
    const san = hosts.map((h) => (/^[\d.]+$/.test(h) ? `IP:${h}` : `DNS:${h}`)).join(',');
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '3650',
        '-subj', `/CN=${hosts[0]}`,
        '-addext', `subjectAltName=${san}`
      ],
      { stdio: 'ignore' }
    );
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      /* Windows 上 chmod 基本无效，失败不致命 */
    }
    return {
      keyPath,
      certPath,
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
      created: true
    };
  } catch (err) {
    /* 生成失败（常见原因：openssl.cnf 缺失或不可读）——返回 null 让调用方跳过，
       而不是把整个测试进程带崩。 */
    console.error(
      `[tls-cert] 自签证书生成失败，已跳过 TLS 相关断言：${err.message}\n` +
        '           如果确认本机有 openssl，可尝试设置 OPENSSL_CONF 指向 openssl.cnf 后重试。'
    );
    return null;
  }
}

/* ---------- CLI ---------- */
if (process.argv[1] && process.argv[1].endsWith('tls-cert.mjs')) {
  const argDir = (() => {
    const i = process.argv.indexOf('--out');
    return i !== -1 ? process.argv[i + 1] : DEFAULT_DIR;
  })();
  if (!opensslAvailable()) {
    console.error('找不到 openssl。Windows 请用 Git Bash 提供的环境，或自行安装 OpenSSL 后把它加进 PATH。');
    process.exit(1);
  }
  const r = ensureSelfSignedCert({ dir: argDir, force: process.argv.includes('--force') });
  console.log(`证书：${r.certPath}`);
  console.log(`私钥：${r.keyPath}`);
  console.log(`状态：${r.created ? '新生成' : '已存在且仍有效，复用'}`);
  console.log('注意：自签证书只用于本地验证，浏览器会提示不受信任，公网请用真实域名 + Caddy/certbot。');
}
