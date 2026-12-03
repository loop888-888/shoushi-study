import { api } from './api.js';
import * as ui from './ui.js';

/**
 * 找回密码（v0.7 补丁第一批）。
 * 两个步骤：
 *   1. 无 token：显示「输入邮箱申请重置」
 *   2. 有 ?token=：显示「设置新密码」，提交给 /auth/password/reset/confirm
 */

function showRequest() {
  ui.$('#resetRequestForm').hidden = false;
  ui.$('#resetConfirmForm').hidden = true;
}

function showConfirm() {
  ui.$('#resetRequestForm').hidden = true;
  ui.$('#resetConfirmForm').hidden = false;
}

export function showReset() {
  ui.$('#resetView').hidden = false;
  document.title = '重置密码 · J-Magic';
  init();
}

let inited = false;

function init() {
  if (inited) return;
  inited = true;

  const token = new URLSearchParams(location.search).get('token');
  if (token) {
    showConfirm();
    ui.$('#resetPassword').focus();
  } else {
    showRequest();
    ui.$('#resetEmail').focus();
  }

  ui.$('#resetRequestForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = ui.$('#resetSendBtn');
    const email = ui.$('#resetEmail').value.trim();
    const errEl = ui.$('#resetError');
    errEl.textContent = '';
    if (!email) {
      errEl.textContent = '请输入邮箱';
      ui.$('#resetEmail').focus();
      return;
    }
    btn.disabled = true;
    btn.textContent = '发送中…';
    try {
      const res = await api.post('/auth/password/reset', { email });
      ui.$('#resetSentNote').hidden = false;
      errEl.textContent = '';
      ui.toast(res.message || '已发送', 'ok', 5000);
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false;
      btn.textContent = '发送重置邮件';
    }
  });

  ui.$('#resetConfirmForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = ui.$('#resetConfirmBtn');
    const pwd = ui.$('#resetPassword').value;
    const pwd2 = ui.$('#resetPassword2').value;
    const errEl = ui.$('#resetConfirmError');
    errEl.textContent = '';

    if (pwd.length < 8) {
      errEl.textContent = '密码至少 8 位';
      ui.$('#resetPassword').focus();
      return;
    }
    if (pwd !== pwd2) {
      errEl.textContent = '两次输入的密码不一致';
      ui.$('#resetPassword2').focus();
      return;
    }
    const token = new URLSearchParams(location.search).get('token');
    if (!token) {
      errEl.textContent = '缺少重置令牌，请从邮件里的链接进入';
      return;
    }
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const res = await api.post('/auth/password/reset/confirm', { token, password: pwd });
      ui.toast(res.message || '密码已重置', 'ok', 5000);
      /* 重置成功，跳回登录页（用密码登录） */
      setTimeout(() => location.assign('/login'), 1200);
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false;
      btn.textContent = '设置新密码';
    }
  });
}
