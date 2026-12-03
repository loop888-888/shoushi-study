import { api } from './api.js';
import * as ui from './ui.js';

/** 登录模式：'code'（验证码）或 'password'（密码） */
let mode = 'code';
let channel = 'email';
let sending = false;
let registration = { mode: 'open', needsInvite: false };
/** 服务端说哪些通道真的能发码（v0.5）。默认都当可用，拿不到 options 时退回旧行为 */
let channels = { phone: true, email: true };

function inviteValue() {
  return ui.$('#loginInvite').value.trim();
}

function applyChannels(next) {
  channels = { phone: !!next.phone, email: !!next.email };
  const tabs = ui.$$('#contactTabs .tab');
  const any = channels.phone || channels.email;

  tabs.forEach((tab) => {
    const kind = tab.dataset.kind;
    const usable = channels[kind];
    tab.hidden = !usable;
    tab.disabled = !usable;
  });

  const maintenance = ui.$('#loginMaintenance');

  if (!any) {
    /* 两个通道都不可用：验证码登录不可用，但仍可用密码登录（如果账号设了密码） */
    if (maintenance) {
      maintenance.hidden = false;
      maintenance.textContent = '验证码通道暂不可用，请使用密码登录；或联系站点所有者确认邮件服务已配置。';
    }
    if (mode === 'code') setMode('password');
    return;
  }

  if (maintenance) maintenance.hidden = true;

  const current = channels[channel] ? channel : channels.email ? 'email' : 'phone';
  setChannel(current);
}

function applyRegistration(next) {
  registration = { ...registration, ...next };
  const inviteField = ui.$('#inviteField');
  const note = ui.$('#registerNote');
  const foot = ui.$('#loginFootNote');
  if (!inviteField || !note || !foot) return;

  inviteField.hidden = !registration.needsInvite;

  if (registration.mode === 'closed') {
    note.hidden = false;
    note.textContent = '当前未开放公开注册：已有账号与白名单联系方式可以登录。需要账号请联系站点所有者。';
    foot.textContent = registration.allowlistConfigured
      ? '关闭注册状态下，已有账号和白名单中的联系方式可以收到验证码。'
      : '关闭注册状态下，只有已存在的账号能收到验证码。';
  } else if (registration.mode === 'invite') {
    note.hidden = false;
    note.textContent = '当前为邀请制：新账号需要邀请码，已有账号可直接登录。';
    foot.textContent = '邀请码由站点所有者发放，可限制次数与有效期；同一手机号与邮箱可绑定到同一账号。';
  } else {
    note.hidden = true;
    foot.textContent = '未注册的号码验证通过后自动创建账号；同一手机号与邮箱可绑定到同一账号。';
  }

  if (registration.channels) applyChannels(registration.channels);
}

function setChannel(next) {
  /* 不可用的通道不让进 */
  if (!channels[next]) return;
  channel = next;
  ui.$$('#contactTabs .tab').forEach((tab) => {
    const on = tab.dataset.kind === next;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  const phone = next === 'phone';
  ui.$('#loginPrefix').hidden = !phone;
  ui.$('#contactLabel').textContent = phone ? '手机号' : '邮箱';
  const input = ui.$('#loginContact');
  input.type = phone ? 'text' : 'email';
  input.inputMode = phone ? 'tel' : 'email';
  input.autocomplete = phone ? 'tel' : 'email';
  input.placeholder = phone ? '请输入 11 位手机号' : 'name@example.com';
  ui.$('#loginError').textContent = '';
  ui.$('#devBox').hidden = true;
}

/** 切换登录模式：验证码 / 密码 */
function setMode(next) {
  mode = next;
  ui.$$('#loginTabs .tab').forEach((tab) => {
    const on = tab.dataset.kind === next;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  const isCode = next === 'code';
  ui.$('#codeFields').hidden = !isCode;
  ui.$('#passwordFields').hidden = isCode;
  ui.$('#loginError').textContent = '';
  const inviteField = ui.$('#inviteField');
  if (!isCode) inviteField.hidden = true;
  else inviteField.hidden = !registration.needsInvite;
  const submit = ui.$('#loginSubmit');
  submit.textContent = isCode ? '登录 / 注册' : '登录';
  if (isCode) ui.$('#loginContact').focus();
  else ui.$('#loginIdentifier').focus();
}

function error(message) {
  ui.$('#loginError').textContent = message || '';
}

function countdown(btn, seconds) {
  let left = seconds;
  btn.disabled = true;
  btn.textContent = `${left} 秒后重发`;
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(timer);
      btn.disabled = false;
      btn.textContent = '获取验证码';
    } else {
      btn.textContent = `${left} 秒后重发`;
    }
  }, 1000);
}

function safeNext() {
  const next = new URLSearchParams(location.search).get('next');
  if (!next || !next.startsWith('/') || next.startsWith('//')) return '/today';
  return next;
}

export function showLogin() {
  ui.$('#loginView').hidden = false;
  document.title = '登录 · J-Magic';
  ui.$('#loginContact').focus();
  init();
}

let inited = false;

function init() {
  if (inited) return;
  inited = true;

  api
    .get('/auth/options')
    .then(applyRegistration)
    .catch(() => {
      /* 拿不到策略就按开放注册显示，服务端仍会兜底校验 */
    });

  /* 注销时若有文件删不掉，profile 会把提示放在 sessionStorage，这里接力显示一次 */
  const partial = sessionStorage.getItem('shoushi.deletedPartial');
  if (partial) {
    sessionStorage.removeItem('shoushi.deletedPartial');
    ui.toast(partial, 'warn', 8000);
  }

  /* 主标签：验证码 / 密码 */
  ui.$$('#loginTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => setMode(tab.dataset.kind));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const next = mode === 'code' ? 'password' : 'code';
      setMode(next);
      ui.$(`#tab-${next}`).focus();
    });
  });

  /* 子标签：验证码接收方式（邮箱 / 手机号） */
  ui.$$('#contactTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => setChannel(tab.dataset.kind));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const usable = ['email', 'phone'].filter((k) => channels[k]);
      if (usable.length < 2) return;
      const next = channel === 'email' ? 'phone' : 'email';
      setChannel(next);
      ui.$(`#tab-${next}`).focus();
    });
  });

  ui.$('#sendCode').addEventListener('click', async () => {
    if (sending) return;
    const btn = ui.$('#sendCode');
    const contact = ui.$('#loginContact').value.trim();
    error('');
    if (!contact) {
      error(channel === 'phone' ? '请先输入手机号' : '请先输入邮箱');
      ui.$('#loginContact').focus();
      return;
    }
    sending = true;
    btn.disabled = true;
    btn.textContent = '发送中…';
    try {
      const res = await api.post('/auth/code', { channel, contact, invite: inviteValue() || undefined });
      if (res.devCode) {
        ui.$('#devBox').hidden = false;
        ui.$('#devCode').textContent = res.devCode;
      }
      ui.toast(res.message || '验证码已发送', 'ok', 4200);
      countdown(btn, res.resendAfter || 60);
      ui.$('#loginCode').focus();
    } catch (err) {
      error(err.message);
      btn.disabled = false;
      btn.textContent = '获取验证码';
      if (/^INVITE_|^REGISTRATION_/.test(err.code || '') && !ui.$('#inviteField').hidden) {
        ui.$('#loginInvite').focus();
      }
    } finally {
      sending = false;
    }
  });

  ui.$('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = ui.$('#loginSubmit');
    error('');

    if (mode === 'password') {
      /* 密码登录 */
      const identifier = ui.$('#loginIdentifier').value.trim();
      const password = ui.$('#loginPassword').value;
      if (!identifier) return error('请输入邮箱或手机号');
      if (!password) return error('请输入密码');
      btn.disabled = true;
      btn.textContent = '登录中…';
      try {
        await api.post('/auth/password/login', { identifier, password });
        location.assign(safeNext());
      } catch (err) {
        error(err.message);
        btn.disabled = false;
        btn.textContent = '登录';
        if (err.code === 'INVALID_CREDENTIALS') ui.$('#loginPassword').focus();
        else ui.$('#loginIdentifier').focus();
      }
      return;
    }

    /* 验证码登录 */
    const contact = ui.$('#loginContact').value.trim();
    const code = ui.$('#loginCode').value.trim();

    if (!contact) return error(channel === 'phone' ? '请输入手机号' : '请输入邮箱');
    if (!/^\d{6}$/.test(code)) return error('请输入 6 位验证码');
    if (!ui.$('#consentBox').checked) return error('请先阅读并同意用户协议与隐私政策');

    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      await api.post('/auth/login', {
        channel,
        contact,
        code,
        consent: true,
        invite: inviteValue() || undefined
      });
      location.assign(safeNext());
    } catch (err) {
      error(err.message);
      btn.disabled = false;
      btn.textContent = '登录 / 注册';
      if (err.code === 'CONSENT_REQUIRED') ui.$('#consentBox').focus();
      else if (/^INVITE_/.test(err.code || '')) ui.$('#loginInvite').focus();
      else ui.$('#loginCode').focus();
    }
  });
}
