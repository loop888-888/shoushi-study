/** 通用 UI 工具：选择器、格式化、Toast、原生 dialog 封装。 */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/* ---------------- 时间与体积 ---------------- */

export function fmtDuration(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${h} 小时 ${mm} 分` : `${h} 小时`;
}

export function fmtMinutes(seconds) {
  const sec = Math.max(0, Number(seconds) || 0);
  if (sec === 0) return { value: '0', unit: '分钟' };
  const minutes = Math.round(sec / 60);
  if (minutes < 1) return { value: '<1', unit: '分钟' };
  if (minutes < 60) return { value: String(minutes), unit: '分钟' };
  const hours = (minutes / 60).toFixed(1).replace(/\.0$/, '');
  return { value: hours, unit: '小时' };
}

export function hms(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

export function clockText(date = new Date()) {
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function dayLabel(day) {
  const [, m, d] = String(day).split('-');
  return `${Number(m)} 月 ${Number(d)} 日`;
}

export function shortDay(day) {
  const [, m, d] = String(day).split('-');
  return `${Number(m)}/${Number(d)}`;
}

export const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/* ---------------- Toast ---------------- */

export function toast(message, type = 'info', ms = 3000) {
  const host = $('#toasts');
  if (!host) return;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  host.appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 320);
  }, ms);
}

/* ---------------- 原生 dialog ---------------- */

const dlg = () => $('#appDialog');

/**
 * openDialog({title, content, actions, narrow}) -> Promise<value>
 * content 可以是 Node，也可以是受控的 HTML 字符串。
 * 原生 <dialog>.showModal() 自带焦点锁定与 Esc 关闭。
 */
export function openDialog({ title, content, actions = [], narrow = false }) {
  const d = dlg();
  const body = $('#dialogBody');
  if (!d || !body) return Promise.resolve(null);

  $('#dialogTitle').textContent = title || '提示';
  body.textContent = '';
  const actionsHost = document.createElement('div');
  actionsHost.className = 'dialog-actions';

  if (typeof content === 'string') body.innerHTML = content;
  else if (content) body.appendChild(content);

  actions.forEach((action) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${action.variant || ''}`.trim();
    btn.textContent = action.label;
    btn.addEventListener('click', async () => {
      if (typeof action.onClick === 'function') {
        btn.disabled = true;
        try {
          const result = await action.onClick();
          if (result === false) return;
        } catch {
          return;
        } finally {
          btn.disabled = false;
        }
      }
      d.close(action.value === undefined ? action.label : action.value);
    });
    actionsHost.appendChild(btn);
  });
  if (actions.length) body.appendChild(actionsHost);

  d.classList.toggle('dialog-narrow', !!narrow);
  d.returnValue = '';

  // 原生 dialog 已有模态语义，这里再补一层 Tab 循环，避免焦点跑到浏览器地址栏
  const focusables = () =>
    Array.from(d.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')).filter(
      (el) => !el.disabled && el.offsetParent !== null
    );
  const onTab = (e) => {
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  d.addEventListener('keydown', onTab);

  return new Promise((resolve) => {
    const onClose = () => {
      d.removeEventListener('close', onClose);
      d.removeEventListener('keydown', onTab);
      resolve(d.returnValue || 'cancel');
    };
    d.addEventListener('close', onClose);
    d.showModal();
  });
}

export function closeDialog(value = 'cancel') {
  const d = dlg();
  if (d && d.open) d.close(value);
}

export function confirmDialog({ title = '确认', message, confirmLabel = '确认', cancelLabel = '取消', danger = false }) {
  const p = document.createElement('p');
  p.className = 'dialog-text';
  p.textContent = message;
  return openDialog({
    title,
    content: p,
    narrow: true,
    actions: [
      { label: cancelLabel, value: 'cancel' },
      { label: confirmLabel, value: 'confirm', variant: danger ? 'danger' : 'primary' }
    ]
  }).then((v) => v === 'confirm');
}

/* ---------------- 小工具 ---------------- */

export function levelOf(seconds) {
  if (!seconds) return 'lv0';
  if (seconds < 10 * 60) return 'lv1';
  if (seconds < 30 * 60) return 'lv2';
  if (seconds < 60 * 60) return 'lv3';
  return 'lv4';
}

/** 在按下 Esc 或点击外部时关闭的浮动菜单 */
export function popupMenu(anchor, items, { label = '选择' } = {}) {
  document.querySelectorAll('.task-move-menu').forEach((n) => n.remove());
  const menu = document.createElement('div');
  menu.className = 'task-move-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);

  items.forEach((item) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = item.label;
    b.addEventListener('click', () => {
      cleanup();
      item.onSelect();
    });
    menu.appendChild(b);
  });

  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const left = Math.min(rect.left, window.innerWidth - width - 12);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${rect.bottom + 4}px`;

  const cleanup = () => {
    menu.remove();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('mousedown', onDocDown, true);
    window.removeEventListener('resize', cleanup);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      cleanup();
      anchor.focus();
    }
  };
  const onDocDown = (e) => {
    if (!menu.contains(e.target) && e.target !== anchor) cleanup();
  };
  setTimeout(() => {
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDocDown, true);
    window.addEventListener('resize', cleanup);
    const first = menu.querySelector('button');
    if (first) first.focus();
  }, 0);

  return cleanup;
}
