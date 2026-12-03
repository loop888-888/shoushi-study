import { api } from './api.js';
import { $, fmtDuration } from './ui.js';

let loaded = false;

export async function refresh() {
  const el = $('#topbarWhisper');
  if (!el) return;
  try {
    const b = await api.get('/today/banner');
    el.textContent = `今日已学 ${fmtDuration(b.focusSeconds)} · 完成 ${b.done} 项 · 还剩 ${b.remaining} 项`;
    el.setAttribute('aria-live', 'polite');
  } catch {
    el.textContent = '今日提示暂不可用';
  }
}

export function init() {
  if (loaded) return;
  loaded = true;
  window.addEventListener('shoushi:tasks', refresh);
  window.addEventListener('shoushi:timer', refresh);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  setInterval(refresh, 60 * 1000);
}

export async function enter() {
  if (!loaded) init();
  await refresh();
}
