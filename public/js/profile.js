import { api, downloadExport } from './api.js';
import * as ui from './ui.js';
import { QUOTES } from './quotes.js';

let me = null;
let favorites = new Set();
/** 服务端可用的验证码通道（v0.5）。绑定到发不出码的通道没有意义，要提前说明 */
let channels = { phone: true, email: true };

function mask(contact) {
  if (!contact) return '';
  if (contact.includes('@')) {
    const [name, domain] = contact.split('@');
    return `${name.slice(0, 2)}***@${domain}`;
  }
  return `${contact.slice(0, 3)}****${contact.slice(-4)}`;
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour12: false });
}

function renderQuotes() {
  ui.$('#favCount').textContent = `收藏 ${favorites.size}`;
  ui.$('#quoteList').innerHTML = QUOTES.map((q) => {
    const on = favorites.has(q.id);
    return `<li>
      <button class="star ${on ? 'on' : ''}" type="button" data-quote="${q.id}"
        aria-pressed="${on}" aria-label="${on ? '取消收藏' : '收藏'}：${ui.esc(q.text)}">${on ? '★' : '☆'}</button>
      <span class="txt">${ui.esc(q.text)}</span>
    </li>`;
  }).join('');
}

function renderAccount() {
  ui.$('#accId').textContent = me.id;
  ui.$('#accJoined').textContent = fmtDate(me.createdAt);
  const rows = [];

  rows.push(`<div class="bind-row">
    <span class="bind-key">昵称</span>
    <span class="bind-val"><input class="name-input" id="nameInput" maxlength="24" value="${ui.esc(me.name || '')}" aria-label="昵称，1 到 24 个字符"></span>
    <button class="btn sm" type="button" id="nameSave">保存昵称</button>
  </div>`);

  /* 用户名（v0.7 补丁第一批）：字母数字下划线，唯一，不作为登录凭据 */
  rows.push(`<div class="bind-row">
    <span class="bind-key">用户名</span>
    <span class="bind-val">
      ${me.username
        ? `<span class="username-val">${ui.esc(me.username)}</span>`
        : '<span class="badge">未设置</span>'}
      <input class="name-input" id="usernameInput" maxlength="20" value="${ui.esc(me.username || '')}"
        placeholder="字母、数字、下划线，3–20 位" aria-label="用户名，字母数字下划线" style="display:${me.username ? 'none' : 'inline-block'}">
    </span>
    <button class="btn sm" type="button" id="usernameSave">${me.username ? '修改用户名' : '设置用户名'}</button>
  </div>`);

  const bindRow = (channel, label, value) => {
    /* 通道没配置时不给「绑定」按钮：点下去只会拿到 503，白让用户以为是自己填错了 */
    const usable = channels[channel];
    let action;
    if (value) {
      action = '<span class="badge ok">已绑定</span>';
    } else if (usable) {
      action = `<button class="btn sm" type="button" data-bind="${channel}">绑定</button>`;
    } else {
      action = `<span class="badge" title="本站未配置该通道的验证码服务，暂时无法绑定">未开放</span>`;
    }
    rows.push(`<div class="bind-row">
      <span class="bind-key">${label}</span>
      <span class="bind-val">${value ? ui.esc(mask(value)) : '未绑定'}</span>
      ${action}
    </div>`);
  };
  bindRow('phone', '手机号', me.phone);
  bindRow('email', '邮箱', me.email);

  /* 密码（v0.7 补丁第一批） */
  rows.push(`<div class="bind-row">
    <span class="bind-key">登录密码</span>
    <span class="bind-val">${me.hasPassword ? '已设置' : '未设置（仅验证码登录）'}</span>
    <button class="btn sm" type="button" id="passwordSet">${me.hasPassword ? '修改密码' : '设置密码'}</button>
  </div>`);

  rows.push(`<div class="bind-row">
    <span class="bind-key">协议版本</span>
    <span class="bind-val">${ui.esc(me.consentVersion)} · 同意时间 ${fmtDate(me.consentAt)}</span>
  </div>`);
  rows.push(`<div class="bind-row">
    <span class="bind-key">数据存储</span>
    <span class="bind-val">本站服务器 SQLite，文件在私有目录，仅本人登录后可访问</span>
  </div>`);
  ui.$('#bindList').innerHTML = rows.join('');
}

export function render() {
  if (!me) return;
  renderQuotes();
  renderAccount();
  renderAvatar();
  renderPublicAvatar();
}

async function load() {
  const [meRes, favRes, optRes] = await Promise.all([
    api.get('/me'),
    api.get('/favorites'),
    /* 拿不到就按「都可用」处理：这只是界面提示，服务端仍会兜底 */
    api.get('/auth/options').catch(() => null)
  ]);
  me = meRes.user;
  favorites = new Set(favRes.favorites);
  if (optRes && optRes.channels) {
    channels = { phone: !!optRes.channels.phone, email: !!optRes.channels.email };
  }
}

function bindDialog(channel) {
  const label = channel === 'phone' ? '手机号' : '邮箱';
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="dialog-text">绑定后可用${label}登录同一账号。验证码 5 分钟内有效。</p>
    <label class="field" style="margin-top:14px">
      <span class="label">${label}</span>
      <div class="field-line">
        <input id="bindContact" autocomplete="${channel === 'phone' ? 'tel' : 'email'}"
          placeholder="${channel === 'phone' ? '11 位手机号' : 'name@example.com'}">
      </div>
    </label>
    <label class="field">
      <span class="label">验证码</span>
      <div class="field-line">
        <input id="bindCode" inputmode="numeric" maxlength="6" placeholder="6 位数字" autocomplete="one-time-code">
        <button class="btn ghost sm" type="button" id="bindSend">获取验证码</button>
      </div>
    </label>
    <p class="error" id="bindError" role="alert"></p>
    <p class="tiny" id="bindDev" hidden></p>`;

  const dialog = ui.openDialog({
    title: `绑定${label}`,
    content: wrap,
    narrow: true,
    actions: [
      { label: '取消', value: 'cancel' },
      {
        label: '确认绑定',
        value: 'bind',
        variant: 'primary',
        onClick: async () => {
          const contact = wrap.querySelector('#bindContact').value.trim();
          const code = wrap.querySelector('#bindCode').value.trim();
          const errEl = wrap.querySelector('#bindError');
          errEl.textContent = '';
          try {
            const res = await api.post('/auth/bind', { channel, contact, code });
            me = res.user;
            renderAccount();
            ui.toast('绑定成功', 'ok');
            return true;
          } catch (err) {
            errEl.textContent = err.message;
            return false;
          }
        }
      }
    ]
  });

  wrap.querySelector('#bindSend').addEventListener('click', async () => {
    const btn = wrap.querySelector('#bindSend');
    const contact = wrap.querySelector('#bindContact').value.trim();
    const errEl = wrap.querySelector('#bindError');
    errEl.textContent = '';
    btn.disabled = true;
    try {
      const res = await api.post('/auth/bind/code', { channel, contact });
      if (res.devCode) {
        const dev = wrap.querySelector('#bindDev');
        dev.hidden = false;
        dev.textContent = `开发投递：验证码 ${res.devCode}`;
      }
      ui.toast('验证码已发送', 'ok');
      let left = res.resendAfter || 60;
      const timer = setInterval(() => {
        left -= 1;
        btn.textContent = left > 0 ? `${left} 秒后重发` : '获取验证码';
        if (left <= 0) {
          clearInterval(timer);
          btn.disabled = false;
        }
      }, 1000);
      btn.textContent = `${left} 秒后重发`;
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false;
    }
  });

  return dialog;
}

/* ---------------- 头像裁剪（v0.7 补丁第一批） ---------------- */

/** 把 File 读成 dataURL */
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('读取文件失败'));
    fr.readAsDataURL(file);
  });
}

/** 用 Canvas 把图片裁成正方形（取中心）并缩放到 256×256，输出 PNG dataURL */
function cropToAvatar(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const size = Math.min(img.naturalWidth, img.naturalHeight);
      const sx = (img.naturalWidth - size) / 2;
      const sy = (img.naturalHeight - size) / 2;
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const c = canvas.getContext('2d');
      c.drawImage(img, sx, sy, size, size, 0, 0, 256, 256);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('图片无法解析'));
    img.src = dataUrl;
  });
}

async function uploadAvatar() {
  const input = ui.$('#avatarFileInput');
  input.value = '';
  input.click();
}

async function handleAvatarFile(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
    ui.toast('仅支持 PNG / JPEG / WebP', 'err');
    return;
  }
  try {
    const dataUrl = await readAsDataURL(file);
    const cropped = await cropToAvatar(dataUrl);
    await api.post('/me/avatar', { avatar: cropped });
    /* 刷新 me 并重画头像 */
    const meRes = await api.get('/me');
    me = meRes.user;
    window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
    renderAccount();
    renderAvatar();
    ui.toast('头像已更新', 'ok');
  } catch (err) {
    ui.toast(err.message || '头像上传失败', 'err');
  }
}

function renderAvatar() {
  const el = ui.$('#profileAvatar');
  if (!el || !me) return;
  if (me.avatarFileId) {
    el.innerHTML = `<img src="/api/users/${me.id}/avatar" alt="我的私有头像" style="width:100%;height:100%;border-radius:50%;object-fit:cover">`;
  } else {
    el.textContent = (me.name || '学').trim().slice(0, 1);
  }
}

/** 公开头像：与私有头像分开读取，讨论区/资料库只引用这一张 */
function renderPublicAvatar() {
  const el = ui.$('#publicAvatar');
  if (!el || !me) return;
  if (me.publicAvatarFileId) {
    el.innerHTML = `<img src="/api/users/${me.id}/avatar/public" alt="我的公开头像" style="width:100%;height:100%;border-radius:50%;object-fit:cover">`;
  } else {
    el.textContent = (me.name || '公').trim().slice(0, 1);
  }
}

async function handlePublicAvatarFile(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
    ui.toast('仅支持 PNG / JPEG / WebP', 'err');
    return;
  }
  try {
    const dataUrl = await readAsDataURL(file);
    const cropped = await cropToAvatar(dataUrl);
    await api.post('/me/avatar/public', { avatar: cropped });
    const meRes = await api.get('/me');
    me = meRes.user;
    window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
    renderAccount();
    renderAvatar();
    renderPublicAvatar();
    ui.toast('公开头像已更新', 'ok');
  } catch (err) {
    ui.toast(err.message || '公开头像上传失败', 'err');
  }
}

async function resetPublicAvatar() {
  try {
    await api.del('/me/avatar/public');
    const meRes = await api.get('/me');
    me = meRes.user;
    window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
    renderAccount();
    renderAvatar();
    renderPublicAvatar();
    ui.toast('已恢复默认公开头像', 'ok');
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

async function resetAvatar() {
  try {
    await api.del('/me/avatar');
    const meRes = await api.get('/me');
    me = meRes.user;
    window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
    renderAccount();
    renderAvatar();
    ui.toast('已恢复默认头像', 'ok');
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

/* ---------------- 用户名（v0.7 补丁第一批） ---------------- */

async function saveUsername() {
  const input = ui.$('#usernameInput');
  const val = input.value.trim();
  if (!val) {
    ui.toast('用户名不能为空', 'err');
    input.focus();
    return;
  }
  try {
    const res = await api.patch('/me/username', { username: val });
    me = res.user;
    window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
    renderAccount();
    ui.toast('用户名已更新');
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

/* ---------------- 设置 / 修改密码（v0.7 补丁第一批） ---------------- */

async function setPassword() {
  const hasPassword = me.hasPassword;
  const wrap = document.createElement('div');
  const oldField = hasPassword
    ? `<label class="field" style="margin-top:14px">
        <span class="label">当前密码</span>
        <div class="field-line"><input id="oldPassword" type="password" autocomplete="current-password" placeholder="请输入当前密码"></div>
      </label>`
    : '';
  wrap.innerHTML = `
    <p class="dialog-text">${hasPassword ? '修改登录密码。修改后其他设备的登录会失效。' : '设置登录密码后，可用邮箱/手机号 + 密码登录。'}</p>
    ${oldField}
    <label class="field">
      <span class="label">新密码</span>
      <div class="field-line"><input id="newPassword" type="password" autocomplete="new-password" placeholder="至少 8 位，不能全数字或全字母"></div>
    </label>
    <label class="field">
      <span class="label">确认新密码</span>
      <div class="field-line"><input id="newPassword2" type="password" autocomplete="new-password" placeholder="再输入一次"></div>
    </label>
    <p class="error" id="pwdError" role="alert"></p>`;

  await ui.openDialog({
    title: hasPassword ? '修改密码' : '设置密码',
    content: wrap,
    narrow: true,
    actions: [
      { label: '取消', value: 'cancel' },
      {
        label: '保存',
        value: 'save',
        variant: 'primary',
        onClick: async () => {
          const errEl = wrap.querySelector('#pwdError');
          errEl.textContent = '';
          const oldPwd = wrap.querySelector('#oldPassword')?.value || '';
          const pwd = wrap.querySelector('#newPassword').value;
          const pwd2 = wrap.querySelector('#newPassword2').value;
          if (pwd.length < 8) {
            errEl.textContent = '密码至少 8 位';
            return false;
          }
          if (pwd !== pwd2) {
            errEl.textContent = '两次输入的密码不一致';
            return false;
          }
          try {
            const res = await api.post('/me/password', { oldPassword: oldPwd, password: pwd });
            me = await (await api.get('/me')).user;
            window.dispatchEvent(new CustomEvent('shoushi:user', { detail: me }));
            renderAccount();
            ui.toast(res.message || '密码已更新', 'ok');
            return true;
          } catch (err) {
            errEl.textContent = err.message;
            return false;
          }
        }
      }
    ]
  });
}

async function deleteAccount() {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p class="dialog-text">注销会删除服务器上的全部学习数据与上传文件，无法恢复。若只想换设备，直接登录即可。</p>
    <label class="field" style="margin-top:14px">
      <span class="label">输入 DELETE 确认</span>
      <div class="field-line"><input id="deleteConfirm" autocomplete="off" placeholder="DELETE"></div>
    </label>
    <p class="error" id="deleteError" role="alert"></p>`;

  await ui.openDialog({
    title: '注销账号',
    content: wrap,
    narrow: true,
    actions: [
      { label: '取消', value: 'cancel' },
      {
        label: '永久删除',
        value: 'delete',
        variant: 'danger',
        onClick: async () => {
          const value = wrap.querySelector('#deleteConfirm').value.trim();
          const errEl = wrap.querySelector('#deleteError');
          errEl.textContent = '';
          try {
            const res = await api.del('/me', { confirm: value });
            /* 两种「没删干净」，不能混着报（v0.6）：
               1. stage === 'database'：账号还在，只是文件删了。绝不能跳转 /login——
                  会话还在，跳过去会被重定向回 /today，用户以为「删了又登回来了」。
               2. 其余 ok:false：账号确实删了，只是有文件删不掉，进待清理队列。 */
            if (res && res.ok === false && res.stage === 'database') {
              errEl.textContent = res.message || '账号删除未完成，你的账号仍然存在，请稍后重试。';
              return false;
            }
            if (res && res.ok === false) {
              const n = (res.pending || []).length;
              sessionStorage.setItem(
                'shoushi.deletedPartial',
                `账号已注销，但有 ${n} 个文件暂时未能删除，已进入待清理队列，系统会自动重试。`
              );
            }
            location.assign('/login');
            return true;
          } catch (err) {
            errEl.textContent = err.message;
            return false;
          }
        }
      }
    ]
  });
}

export function init() {
  ui.$('#quoteList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-quote]');
    if (!btn) return;
    try {
      const res = await api.post(`/favorites/${btn.dataset.quote}`, {});
      if (res.favorited) favorites.add(btn.dataset.quote);
      else favorites.delete(btn.dataset.quote);
      renderQuotes();
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });

  ui.$('#bindList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-bind]');
    if (btn) {
      bindDialog(btn.dataset.bind);
      return;
    }
    if (e.target.closest('#nameSave')) {
      const input = ui.$('#nameInput');
      const name = input.value.trim();
      if (!name) {
        ui.toast('昵称不能为空', 'err');
        input.focus();
        return;
      }
      try {
        const res = await api.patch('/me', { name });
        me = res.user;
        window.dispatchEvent(new CustomEvent('shoushi:user', { detail: res.user }));
        ui.toast('昵称已更新');
      } catch (err) {
        ui.toast(err.message, 'err');
      }
      return;
    }
    if (e.target.closest('#usernameSave')) {
      saveUsername();
      return;
    }
    if (e.target.closest('#passwordSet')) {
      setPassword();
      return;
    }
  });

  ui.$('#avatarUpload').addEventListener('click', () => uploadAvatar());
  ui.$('#avatarReset').addEventListener('click', () => resetAvatar());
  ui.$('#avatarFileInput').addEventListener('change', (e) => {
    handleAvatarFile(e.target.files && e.target.files[0]);
  });

  ui.$('#publicAvatarUpload').addEventListener('click', () => {
    const input = ui.$('#publicAvatarFileInput');
    input.value = '';
    input.click();
  });
  ui.$('#publicAvatarReset').addEventListener('click', () => resetPublicAvatar());
  ui.$('#publicAvatarFileInput').addEventListener('change', (e) => {
    handlePublicAvatarFile(e.target.files && e.target.files[0]);
  });

  ui.$('#exportBtn2').addEventListener('click', () => downloadExport());
  ui.$('#deleteAccount').addEventListener('click', () => deleteAccount());
}

export async function enter() {
  try {
    await load();
    render();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

export function setUser(user) {
  me = user;
}
