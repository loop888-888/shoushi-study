#!/usr/bin/env node
/**
 * 域名与邮件信誉检查（v0.6）：`npm run domain:check -- 你的域名.com`
 *
 * 为什么需要它：买域名这一步我做不了（要付款、要实名），
 * 但「这个域名到底能不能买」「买完 SPF/DMARC 配没配对」「发出去的验证码会不会进垃圾箱」
 * 是可以查的，而且**必须在填进配置之前查**。
 *
 * 查三类东西：
 *   1. 注册状态：走 RDAP（公开的注册数据协议，不是 whois 爬虫），判断「已注册 / 未注册」
 *   2. 解析状态：A/AAAA/MX/NS/CAA，走 DNS over HTTPS（不依赖本机 53 端口能不能用）
 *   3. 邮件信誉：SPF、DMARC、DKIM（指定选择器时）
 *
 * 一个重要的坦白：**发验证码邮件其实不需要自己的域名**。
 * 用个人邮箱的 SMTP 发信时，SPF/DKIM 由邮箱服务商负责，天然通过。
 * 域名只在两种情况下才必需：自建邮件网关批量发信，或者要让人访问 https://你的域名。
 * 所以这个脚本在结论里会先问「你到底要它干什么」，而不是默认催你买。
 *
 * 参数：
 *   --token <随机串>   同时检查 `_shoushi.<域名>` 的 TXT 是否等于该串（证明域名归你）
 *   --dkim-selector <名>  检查 `<名>._domainkey.<域名>`（常见：default / mail / qq / s1）
 *   --json             机器可读
 */

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i !== -1 ? argv[i + 1] : null;
};
const domainArg = argv.find((a) => !a.startsWith('--') && a.includes('.'));
const wantJson = argv.includes('--json');
const token = argOf('--token');
const dkimSelector = argOf('--dkim-selector');

if (!domainArg) {
  console.log(`
用法：npm run domain:check -- 你的域名.com [--token 随机串] [--dkim-selector default]

先说清楚要不要买（结论会重复一遍）：
  · 只想让**自己和一个朋友**收到验证码 → 不需要域名，用个人邮箱 SMTP（npm run mail:test）
  · 想让别人用 https://域名 访问 → 需要域名 + HTTPS（Caddy 自动签证书）
  · 想批量发信、发件人是 @你的域名 → 需要域名 + SPF/DKIM/DMARC，且要有发信服务商
`);
  process.exit(2);
}

const domain = domainArg.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/* ---------- DoH ---------- */
const DOH = [
  (n, t) => `https://dns.alidns.com/resolve?name=${encodeURIComponent(n)}&type=${t}`,
  (n, t) => `https://doh.pub/dns-query?name=${encodeURIComponent(n)}&type=${t}`
];
const TYPE = { 1: 'A', 2: 'NS', 5: 'CNAME', 15: 'MX', 16: 'TXT', 28: 'AAAA', 257: 'CAA' };

/**
 * 必须带 UA。默认的 undici UA 会被 Cloudflare 直接 403（实测 rdap.org 就是这样），
 * 于是「查不到」会被误读成「这个域名可能没被注册」——一个危险的误判。
 * 带上能说明自己是谁的 UA，是这类公共 API 该有的礼貌，也是能拿到数据的前提。
 */
const HEADERS = {
  'User-Agent': 'shoushi-study-domain-check/0.6 (+https://github.com/local/shoushi)',
  Accept: 'application/rdap+json, application/dns-json, application/json'
};

async function resolve(name, type) {
  for (const build of DOH) {
    try {
      const res = await fetch(build(name, type), { headers: HEADERS, signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const data = await res.json();
      if (data.Status !== 0 && data.Status !== 3) continue;
      const answers = (data.Answer || []).map((a) => ({ type: TYPE[a.type] || a.type, value: String(a.data) }));
      return { ok: true, answers, status: data.Status };
    } catch {
      /* 换下一个 DoH */
    }
  }
  return { ok: false, answers: [], status: null };
}

/* ---------- RDAP ---------- */
async function rdap(domainName) {
  const endpoints = [
    `https://rdap.org/domain/${domainName}`,
    `https://rdap.verisign.com/com/v1/domain/${domainName}`
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000), redirect: 'follow' });
      if (res.status === 404) return { state: 'unregistered' };
      if (res.status === 429) return { state: 'ratelimited' };
      if (!res.ok) continue;
      const data = await res.json();
      if (!data || !data.ldhName) continue;
      const events = (data.events || []).map((e) => `${e.eventAction}=${String(e.eventDate).slice(0, 10)}`);
      const registrar = (data.entities || [])
        .filter((e) => (e.roles || []).includes('registrar'))
        .map((e) => (e.vcardArray?.[1] || []).find((v) => v[0] === 'fn')?.[3])
        .filter(Boolean);
      return {
        state: 'registered',
        status: data.status || [],
        events,
        registrar: registrar[0] || null,
        created: (data.events || []).find((e) => e.eventAction === 'registration')?.eventDate || null,
        expires: (data.events || []).find((e) => e.eventAction === 'expiration')?.eventDate || null
      };
    } catch {
      continue;
    }
  }
  return { state: 'unknown' };
}

/* ---------- 跑检查 ---------- */
const out = { domain, at: new Date().toISOString() };
const lines = [];
const say = (s = '') => lines.push(s);

say('');
say(`  域名检查：${domain}`);
say('');

const reg = await rdap(domain);
if (reg.state === 'unregistered') {
  say('  注册状态：未注册 —— 可以购买');
} else if (reg.state === 'registered') {
  say(`  注册状态：已被注册${reg.registrar ? `（注册商 ${reg.registrar}）` : ''}`);
  if (reg.created) say(`    注册时间：${String(reg.created).slice(0, 10)}`);
  if (reg.expires) say(`    到期时间：${String(reg.expires).slice(0, 10)}   ← 只有到期后才可能重新注册`);
  if (reg.status?.length) say(`    状态码：${reg.status.join(', ')}`);
  say('    → 这个域名不能直接用。换一个，或者接受「用个人邮箱发信，不需要域名」。');
} else if (reg.state === 'ratelimited') {
  say('  注册状态：查询被限流，稍后再试（或直接去注册商页面查）');
} else {
  say('  注册状态：查不到（RDAP 可能不覆盖这个后缀）——请到注册商页面确认');
}
out.registration = reg;

const [a, aaaa, mx, ns, txt, dmarcTxt, caa] = await Promise.all([
  resolve(domain, 'A'),
  resolve(domain, 'AAAA'),
  resolve(domain, 'MX'),
  resolve(domain, 'NS'),
  resolve(domain, 'TXT'),
  resolve(`_dmarc.${domain}`, 'TXT'),
  resolve(domain, 'CAA')
]);

if (!a.ok && !mx.ok) {
  say('');
  say('  解析：DoH 查询失败（网络受限）。可以带 --json 再试，或跳过这一步。');
} else {
  say('');
  say('  解析');
  const v4 = a.answers.filter((x) => x.type === 'A').map((x) => x.value);
  const v6 = aaaa.answers.filter((x) => x.type === 'AAAA').map((x) => x.value);
  const mxs = mx.answers.filter((x) => x.type === 'MX').map((x) => x.value);
  const nss = ns.answers.filter((x) => x.type === 'NS').map((x) => x.value);
  say(`    A      ${v4.length ? v4.join(', ') : '（无）'}`);
  if (v6.length) say(`    AAAA   ${v6.join(', ')}`);
  say(`    MX     ${mxs.length ? mxs.join(' | ') : '（无，收不到邮件）'}`);
  say(`    NS     ${nss.length ? nss.join(', ') : '（无）'}`);
  out.dns = { A: v4, AAAA: v6, MX: mxs, NS: nss };
}

/* SPF / DMARC */
const txts = txt.answers
  .filter((x) => x.type === 'TXT')
  .map((x) => x.value.replace(/^"|"$/g, '').replace(/"\s*"/g, ''));
const spf = txts.find((t) => /^v=spf1\b/i.test(t)) || null;
const dmarcs = dmarcTxt.answers
  .filter((x) => x.type === 'TXT')
  .map((x) => x.value.replace(/^"|"$/g, '').replace(/"\s*"/g, ''));
const dmarc = dmarcs.find((t) => /^v=DMARC1\b/i.test(t)) || null;
const caaRecs = caa.answers.filter((x) => x.type === 'CAA').map((x) => x.value);

say('');
say('  邮件信誉');
say(`    SPF    ${spf || '（没有）'}`);
say(`    DMARC  ${dmarc || '（没有）'}`);
if (caaRecs.length) say(`    CAA    ${caaRecs.join(' | ')}`);

if (dkimSelector) {
  const dkim = await resolve(`${dkimSelector}._domainkey.${domain}`, 'TXT');
  const rec = dkim.answers
    .filter((x) => x.type === 'TXT')
    .map((x) => x.value.replace(/"/g, ''))
    .join('');
  say(`    DKIM   ${rec ? `${dkimSelector}：已配置（${rec.slice(0, 40)}…）` : `${dkimSelector}：没有记录`}`);
  out.dkim = { selector: dkimSelector, present: !!rec };
}

if (token) {
  const verify = await resolve(`_shoushi.${domain}`, 'TXT');
  const found = verify.answers
    .filter((x) => x.type === 'TXT')
    .some((x) => x.value.includes(token));
  say('');
  say(`  归属验证：${found ? '✓ 找到匹配的 TXT 记录，域名确实由你控制' : `× 没找到 _shoushi.${domain} = ${token}`}`);
  if (!found) say(`    去 DNS 加一条 TXT：_shoushi → ${token}，等生效后再查一次`);
  out.tokenVerified = found;
}

/* ---------- 结论 ---------- */
say('');
say('  结论');
if (reg.state === 'registered') {
  say('    · 这个域名不属于你，不能写进任何配置。');
  say('    · 如果只是为了收验证码：不需要域名，用个人邮箱 SMTP 即可（npm run mail:test）。');
} else if (reg.state === 'unregistered') {
  say('    · 可以买。买完先做两件事：设 NS 指向你的 DNS 服务商；加一条 _shoushi TXT 做归属验证。');
  say('    · 想用 HTTPS：Caddy 一条配置就能自动签证书（见 deploy/Caddyfile）。');
  say('    · 想用它发信：还要配 SPF / DKIM / DMARC，否则验证码大概率进垃圾箱。');
}
if (reg.state === 'registered' && (spf || dmarc)) {
  say('    · 提醒：SPF/DMARC 存在不代表你能用——那可能是域主自己的邮件配置。');
}
if (reg.state === 'unknown' || reg.state === 'ratelimited') {
  say('    · 注册状态没查到，所以「能不能买」这一步必须有你去注册商页面确认。');
  say('    · 不要因为这里没报「已注册」就默认可以买——**未知不等于可用**。');
}

if (wantJson) {
  console.log(JSON.stringify({ ...out, spf, dmarc, caa: caaRecs }, null, 2));
} else {
  console.log(lines.join('\n'));
  console.log('');
}
