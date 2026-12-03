import { api } from './api.js';
import * as ui from './ui.js';
import { quoteOfDay } from './quotes.js';

const QUADS = [
  { key: 'q1', label: '重要且紧急' },
  { key: 'q2', label: '重要不紧急' },
  { key: 'q3', label: '紧急不重要' },
  { key: 'q4', label: '不重要不紧急' }
];

const GOAL_SECONDS = 120 * 60;

let state = { day: null, tasks: [], summary: null, recentSessions: [], series: [] };
let calDays = [];
let loaded = false;
let busy = false;

function taskHtml(task) {
  const tag = task.note ? `<span class="task-tag">#${ui.esc(task.note)}</span>` : '';
  /* 重复任务的实例带 seriesId；标一个「每日」，让人知道删掉它不会影响别的日期 */
  const rep = task.seriesId ? '<span class="task-tag repeat">每日</span>' : '';
  return `<div class="task ${task.done ? 'done' : ''}" data-id="${task.id}" draggable="true">
    <button class="task-check" type="button" role="checkbox" aria-checked="${task.done}" data-act="toggle"
      aria-label="${task.done ? '标记未完成' : '标记完成'}：${ui.esc(task.title)}"></button>
    <div class="task-body">
      <div class="task-title">${ui.esc(task.title)}</div>
      ${tag || rep ? `<div class="task-meta">${rep}${tag}</div>` : ''}
    </div>
    <div class="task-tools">
      <button class="task-move" type="button" data-act="move" aria-haspopup="menu" aria-label="移动「${ui.esc(task.title)}」到其他象限">⇅</button>
      <button class="task-del" type="button" data-act="delete" aria-label="删除「${ui.esc(task.title)}」">×</button>
    </div>
  </div>`;
}

function renderQuads() {
  const host = ui.$('#quadGrid');
  host.innerHTML = QUADS.map((q) => {
    const items = state.tasks.filter((t) => t.priority === q.key);
    return `<section class="quad" data-q="${q.key}" aria-label="${q.label}">
      <div class="quad-head">
        <div class="quad-title"><i aria-hidden="true"></i><span>${q.label}</span></div>
        <span class="quad-count">${items.length} 项</span>
      </div>
      <div class="task-list" data-q="${q.key}">
        ${items.length ? items.map(taskHtml).join('') : '<p class="empty-line">暂无任务</p>'}
      </div>
    </section>`;
  }).join('');
}

function renderOverview() {
  const s = state.summary || {};
  ui.$('#statDone').textContent = `${s.done || 0}/${s.total || 0}`;

  const focus = ui.fmtDuration(s.focusSeconds || 0);
  const focusEl = ui.$('#statFocus');
  focusEl.textContent = focus;
  focusEl.classList.toggle('sm', focus.length > 6);

  ui.$('#statStreak').innerHTML = `${s.learningStreak || 0}<span>天</span>`;

  const minutes = Math.round((s.focusSeconds || 0) / 60);
  ui.$('#goalText').textContent = `${minutes} / 120 分钟`;
  ui.$('#goalBar').style.width = `${Math.min(100, Math.round(((s.focusSeconds || 0) / GOAL_SECONDS) * 100))}%`;

  const badge = ui.$('#checkinBadge');
  const status = ui.$('#checkinStatus');
  const btn = ui.$('#checkinBtn');

  if (!s.total) {
    badge.textContent = '未打卡';
    badge.className = 'badge mute';
    status.textContent = '今天还没有任务。先写下要完成的事。';
    btn.disabled = true;
    btn.textContent = '还没有任务';
  } else if (s.checkedIn) {
    badge.textContent = '已打卡';
    badge.className = 'badge ok';
    status.innerHTML = `今天已完成全部 <b>${s.total}</b> 项任务，打卡记录已写入。连续打卡 <b>${s.checkinStreak || 0}</b> 天。`;
    btn.disabled = true;
    btn.textContent = '今天已打卡';
  } else if (s.allDone) {
    badge.textContent = '待打卡';
    badge.className = 'badge';
    status.innerHTML = `全部 <b>${s.total}</b> 项任务已完成，可以打卡。`;
    btn.disabled = false;
    btn.textContent = '完成打卡';
  } else {
    badge.textContent = '未完成';
    badge.className = 'badge mute';
    status.innerHTML = `还有 <b>${s.total - s.done}</b> 项任务未完成，全部完成后才能打卡。`;
    btn.disabled = true;
    btn.textContent = `还差 ${s.total - s.done} 项`;
  }
  ui.$('#todayTag').textContent = s.checkedIn ? '已打卡' : '今日';
}

function calendarHtml(days, today) {
  if (!days.length) return '';
  const first = days[0].day;
  const [y, m, d] = first.split('-').map(Number);
  const lead = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  const header = ['一', '二', '三', '四', '五', '六', '日']
    .map((w) => `<span class="cal-wd" aria-hidden="true">${w}</span>`)
    .join('');
  const blanks = Array.from({ length: lead }, () => '<span></span>').join('');
  const cells = days
    .map((item) => {
      const cls = `${ui.levelOf(item.seconds)}${item.day === today ? ' today' : ''}`;
      return `<i class="${cls}" title="${ui.shortDay(item.day)} · ${ui.fmtDuration(item.seconds)}"></i>`;
    })
    .join('');
  return header + blanks + cells;
}

const MODE_LABEL = { up: '正计时', down: '倒计时', pomo: '番茄钟' };

function renderTimeline() {
  const list = (state.recentSessions || []).filter((s) => s.day === state.day).slice(0, 4);
  ui.$('#todaySessionCount').textContent = `${list.length} 条`;
  const host = ui.$('#todayRecords');
  if (!list.length) {
    host.innerHTML =
      '<li><span class="empty-line">今天还没有计时记录。<a class="link" href="/focus" data-route="timer">去专注计时</a></span></li>';
    return;
  }
  host.innerHTML = list
    .map((s) => {
      const time = new Date(s.endedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      return `<li>
        <div class="rec-left">
          <span class="rec-mode">${MODE_LABEL[s.mode] || '计时'}</span>
          <span class="rec-time">${time}</span>
        </div>
        <span class="rec-len">${ui.fmtDuration(s.seconds)}</span>
      </li>`;
    })
    .join('');
}

function renderCalendar() {
  const today = state.day;
  const html = calendarHtml(calDays, today);
  ui.$('#calMini').innerHTML = html;
  ui.$('#calBig').innerHTML = html;

  const active = calDays.filter((d) => d.seconds > 0).length;
  const total = calDays.reduce((acc, d) => acc + d.seconds, 0);
  ui.$('#calSummary').textContent = `${active} 天有记录`;
  ui.$('#calSummary2').textContent = `${active} 天 · ${ui.fmtDuration(total)}`;
}

function renderSeries() {
  const card = ui.$('#seriesCard');
  if (!card) return;
  const items = (state.series || []).filter((s) => !s.cancelled);
  card.hidden = items.length === 0;
  if (!items.length) return;
  ui.$('#seriesCount').textContent = state.seriesLimit
    ? `${state.seriesActive} / ${state.seriesLimit} 个`
    : `${state.seriesActive} 个`;
  ui.$('#seriesList').innerHTML = items
    .map((s) => {
      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      const stateText = s.active ? '进行中' : s.startDay > state.day ? '未开始' : '已结束 · 不占名额';
      return `<div class="series-item${s.active ? '' : ' off'}">
        <div class="si-title">
          <span>${ui.esc(s.title)}</span>
          <span class="badge ${s.active ? '' : 'mute'}">${stateText}</span>
        </div>
        <div class="si-bar" role="img" aria-label="已完成 ${s.done} / ${s.total} 天"><i style="width:${pct}%"></i></div>
        <div class="si-meta">
          <span>${ui.esc(s.startDay)} → ${ui.esc(s.endDay)} · 共 ${s.days} 天</span>
          <span>完成 ${s.done}/${s.total}</span>
          <button class="si-cancel" type="button" data-series="${ui.esc(s.id)}">取消这个系列</button>
        </div>
      </div>`;
    })
    .join('');
}

export function render() {
  if (!loaded) return;
  ui.$('#todayDate').textContent = ui.dayLabel(state.day);
  const weekday = new Date(`${state.day}T00:00:00+08:00`).toLocaleDateString('zh-CN', { weekday: 'long' });
  ui.$('#todaySub').textContent = `${ui.dayLabel(state.day)} · ${weekday} · 共 ${state.summary.total} 项，已完成 ${state.summary.done} 项`;
  ui.$('#whisperText').textContent = quoteOfDay(state.day).text;
  ui.$('#topbarWhisper').textContent =
    state.summary.total > 0
      ? `今日 ${state.summary.total} 项，尚余 ${state.summary.total - state.summary.done} 项。`
      : '今日尚未写下任务。';
  renderQuads();
  renderOverview();
  renderSeries();
  renderTimeline();
  renderCalendar();
}

async function load() {
  const [today, stats, series] = await Promise.all([
    api.get('/today'),
    api.get('/stats?days=28'),
    api.get('/tasks/series')
  ]);
  state = {
    ...today,
    series: series.series || [],
    /* 改善（2）P2-2：上限由服务端给，前端只用来提前提示，最终仍以服务端校验为准 */
    seriesLimit: series.limit || null,
    seriesActive: series.activeCount || 0
  };
  calDays = stats.days;
  loaded = true;
}

export async function refresh() {
  await load();
  render();
}

async function toggleTask(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task || busy) return;
  busy = true;
  try {
    const res = await api.patch(`/tasks/${id}`, { done: !task.done });
    await refresh();
    if (res.checkinRevoked) {
      ui.toast('已撤销今日打卡：有任务重新变为未完成', 'info', 5200);
    }
  } catch (err) {
    ui.toast(err.message, 'err');
  } finally {
    busy = false;
  }
}

async function moveTask(id, priority) {
  const labels = Object.fromEntries(QUADS.map((q) => [q.key, q.label]));
  busy = true;
  try {
    await api.patch(`/tasks/${id}`, { priority });
    await refresh();
    ui.toast(`已移到「${labels[priority]}」`, 'ok');
  } catch (err) {
    ui.toast(err.message, 'err');
  } finally {
    busy = false;
  }
}

async function deleteTask(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  const ok = await ui.confirmDialog({
    title: '删除任务',
    message: `「${task.title}」会被删除，且不可恢复。已完成状态与顺延记录一并消失。`,
    confirmLabel: '删除',
    danger: true
  });
  if (!ok) return;
  busy = true;
  try {
    const res = await api.del(`/tasks/${id}`);
    await refresh();
    ui.toast(res.checkinRevoked ? '任务已删除，今日打卡已随之撤销' : '任务已删除');
  } catch (err) {
    ui.toast(err.message, 'err');
  } finally {
    busy = false;
  }
}

export function init() {
  const grid = ui.$('#quadGrid');

  grid.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const card = btn.closest('.task');
    if (!card) return;
    const id = card.dataset.id;
    const act = btn.dataset.act;

    if (act === 'toggle') {
      await toggleTask(id);
    } else if (act === 'delete') {
      await deleteTask(id);
    } else if (act === 'move') {
      const current = card.closest('.quad')?.dataset.q;
      const items = QUADS.filter((q) => q.key !== current).map((q) => ({
        label: q.label,
        onSelect: () => moveTask(id, q.key)
      }));
      ui.popupMenu(btn, items, { label: '移动到象限' });
    }
  });

  // 桌面端拖拽：仅作为增强，移动端与键盘用户用「⇅」菜单
  grid.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.task');
    if (!card) return;
    e.dataTransfer.setData('text/plain', card.dataset.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  grid.addEventListener('dragend', (e) => {
    const card = e.target.closest('.task');
    if (card) card.classList.remove('dragging');
    ui.$$('.quad').forEach((q) => q.classList.remove('drag'));
  });
  grid.addEventListener('dragover', (e) => {
    const quad = e.target.closest('.quad');
    if (!quad) return;
    e.preventDefault();
    ui.$$('.quad').forEach((q) => q.classList.toggle('drag', q === quad));
  });
  grid.addEventListener('drop', async (e) => {
    const quad = e.target.closest('.quad');
    if (!quad) return;
    e.preventDefault();
    quad.classList.remove('drag');
    const id = e.dataTransfer.getData('text/plain');
    const task = state.tasks.find((t) => t.id === id);
    if (!task || task.priority === quad.dataset.q) return;
    await moveTask(id, quad.dataset.q);
  });

  ui.$('#taskForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const titleEl = ui.$('#taskTitle');
    const tagEl = ui.$('#taskTag');
    const title = titleEl.value.trim();
    if (!title) {
      ui.toast('先写下要做的事', 'err');
      titleEl.focus();
      return;
    }
    const repeatEl = ui.$('#taskRepeat');
    const repeat = !!(repeatEl && repeatEl.checked);
    const days = Math.max(1, Math.min(90, Number(ui.$('#taskRepeatDays').value) || 30));
    /* 提前拦一次，省得填完才被服务端拒；服务端仍会再校验一遍（并发时以它为准） */
    if (repeat && state.seriesLimit && state.seriesActive >= state.seriesLimit) {
      ui.toast(
        `已有 ${state.seriesActive} 个进行中或未开始的重复任务，最多 ${state.seriesLimit} 个。先取消一个再建。`,
        'err',
        5200
      );
      return;
    }
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const payload = {
        title,
        note: tagEl.value.trim(),
        priority: ui.$('#taskQuad').value
      };
      const res = repeat
        ? await api.post('/tasks/series', { ...payload, days })
        : await api.post('/tasks', payload);
      titleEl.value = '';
      tagEl.value = '';
      titleEl.focus();
      await refresh();
      if (repeat) {
        ui.toast(`已创建连续 ${days} 天的任务，今天起每天一条`, 'ok', 4200);
      }
      if (res.checkinRevoked) {
        ui.toast('已撤销今日打卡：新增了未完成任务', 'info', 5200);
      }
    } catch (err) {
      ui.toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* 重复开关：勾上才显示天数，避免平时多一个看不懂的输入框 */
  const repeatEl = ui.$('#taskRepeat');
  const daysEl = ui.$('#taskRepeatDays');
  const hintEl = ui.$('#repeatHint');
  const hintDays = ui.$('#repeatHintDays');
  const syncRepeat = () => {
    const on = repeatEl.checked;
    daysEl.hidden = !on;
    hintEl.hidden = !on;
    hintDays.textContent = String(Math.max(1, Math.min(90, Number(daysEl.value) || 30)));
  };
  repeatEl.addEventListener('change', syncRepeat);
  daysEl.addEventListener('input', syncRepeat);
  syncRepeat();

  ui.$('#seriesList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-series]');
    if (!btn) return;
    const item = (state.series || []).find((s) => s.id === btn.dataset.series);
    const ok = await ui.confirmDialog({
      title: '取消重复任务',
      message: `「${item ? item.title : '这个系列'}」今天及以后还没完成的任务会被删除，已完成的记录保留。`,
      confirmLabel: '取消系列',
      danger: true
    });
    if (!ok) return;
    btn.disabled = true;
    try {
      const res = await api.del(`/tasks/series/${encodeURIComponent(btn.dataset.series)}`);
      await refresh();
      ui.toast(res.removed ? `已取消，移除 ${res.removed} 条未完成任务` : '已取消');
    } catch (err) {
      ui.toast(err.message, 'err');
      btn.disabled = false;
    }
  });

  ui.$('#checkinBtn').addEventListener('click', async () => {
    const btn = ui.$('#checkinBtn');
    btn.disabled = true;
    try {
      const res = await api.post('/checkin');
      await refresh();
      ui.toast(res.already ? '今天已经打过卡' : '打卡完成，记录已写入', 'ok');
    } catch (err) {
      ui.toast(err.message, 'err');
      btn.disabled = false;
    }
  });

  ui.$('#carryBtn').addEventListener('click', async () => {
    const btn = ui.$('#carryBtn');
    btn.disabled = true;
    try {
      const res = await api.post('/tasks/carry-over');
      await refresh();
      ui.toast(res.moved ? `已顺延 ${res.moved} 项未完成任务` : '没有需要顺延的任务', res.moved ? 'ok' : 'info');
    } catch (err) {
      ui.toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  // 剪贴板粘贴图片，直接进入资料库
  document.addEventListener('paste', async (e) => {
    if (location.pathname !== '/today') return;
    const items = Array.from(e.clipboardData?.items || []);
    const image = items.find((i) => i.type.startsWith('image/'));
    if (!image) return;
    const file = image.getAsFile();
    if (!file) return;
    const { uploadFile } = await import('./api.js');
    ui.toast('正在上传粘贴的图片…');
    try {
      await uploadFile(file);
      ui.toast('图片已保存到学习资料', 'ok');
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });
}

export async function enter() {
  try {
    await refresh();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

export function setCalendar(days) {
  calDays = days;
}
