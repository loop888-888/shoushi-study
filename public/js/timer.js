import { api } from './api.js';
import * as ui from './ui.js';

const MODE_LABEL = { up: '正计时', down: '倒计时', pomo: '番茄钟' };
const BREAK_SECONDS = 5 * 60;

let timer = { mode: 'up', phase: 'focus', running: false, startedAt: null, accumulated: 0, elapsed: 0, target: null };
let summary = null;
let recent = [];
let calDays = [];
let selectedMinutes = 25;
let busy = false;
let autoLock = false;
let interval = null;

const view = () => document.querySelector('[data-view="timer"]');
const isVisible = () => {
  const v = view();
  return v && !v.hidden && !document.hidden;
};

function localElapsed() {
  const base = Number(timer.accumulated) || 0;
  if (timer.running && timer.startedAt) {
    return Math.max(0, base + (Date.now() - timer.startedAt) / 1000);
  }
  return Math.max(0, base);
}

function displaySeconds() {
  const elapsed = localElapsed();
  if (timer.mode !== 'up' && timer.target) {
    return Math.max(0, timer.target - elapsed);
  }
  return elapsed;
}

function paintTimer() {
  const elapsed = localElapsed();
  const shown = displaySeconds();
  ui.$('#timerDigits').textContent = ui.hms(shown);
  ui.$('#timerCard').classList.toggle('running', timer.running);

  const label = ui.$('#timerLabel');
  if (timer.mode === 'pomo' && timer.phase === 'break') {
    label.textContent = timer.running ? '休息中' : '休息已暂停';
  } else if (timer.running) {
    label.textContent = '计时中';
  } else if (elapsed > 0) {
    label.textContent = '已暂停';
  } else {
    label.textContent = '等待开始';
  }

  const phase = ui.$('#timerPhase');
  phase.hidden = timer.mode !== 'pomo';
  phase.textContent = timer.phase === 'break' ? '休息' : '专注';

  ui.$('#timerSetup').hidden = timer.mode === 'up';

  const startBtn = ui.$('#timerStart');
  startBtn.textContent = timer.running ? '暂停' : elapsed > 0 ? '继续' : '开始';
  ui.$('#timerEnd').disabled = elapsed < 1;
  ui.$$('.mode').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === timer.mode);
    b.setAttribute('aria-pressed', String(b.dataset.mode === timer.mode));
    b.disabled = timer.running || elapsed > 0;
  });

  ui.$$('#minuteChips .chip').forEach((chip) => {
    chip.classList.toggle('on', Number(chip.dataset.min) === selectedMinutes);
    chip.disabled = timer.running || elapsed > 0;
  });
  ui.$('#customMin').disabled = timer.running || elapsed > 0;
  ui.$('#customMin').value = selectedMinutes;

  ui.$('#sessionLen').textContent = ui.fmtDuration(elapsed);
  const todayTotal = (summary?.focusSeconds || 0) + (elapsed >= 1 ? Math.floor(elapsed) : 0);
  ui.$('#todayFocus').textContent = ui.fmtDuration(todayTotal);
  ui.$('#timerStreak').textContent = `${summary?.learningStreak || 0} 天`;
  ui.$('#timerToday').textContent = `今日 ${ui.fmtDuration(todayTotal)}`;
}

function paintRecent() {
  ui.$('#sessionCount').textContent = `${recent.length} 条`;
  const host = ui.$('#recordList');
  if (!recent.length) {
    host.innerHTML = '<li><span class="empty-line">还没有记录。完成一次计时后会自动写入。</span></li>';
    return;
  }
  host.innerHTML = recent
    .map((s) => {
      const time = new Date(s.endedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      return `<li>
        <div class="rec-left">
          <span class="rec-mode">${MODE_LABEL[s.mode] || '计时'}</span>
          <span class="rec-time">${ui.shortDay(s.day)} ${time}</span>
        </div>
        <span class="rec-len">${ui.fmtDuration(s.seconds)}</span>
      </li>`;
    })
    .join('');
}

function paintCalendar() {
  const host = ui.$('#calBig');
  if (!calDays.length) {
    host.innerHTML = '';
    return;
  }
  const active = calDays.filter((d) => d.seconds > 0).length;
  const total = calDays.reduce((acc, d) => acc + d.seconds, 0);
  ui.$('#calSummary2').textContent = `${active} 天 · ${ui.fmtDuration(total)}`;

  const today = calDays[calDays.length - 1]?.day;
  const first = calDays[0].day;
  const [y, m, d] = first.split('-').map(Number);
  const lead = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  const header = ['一', '二', '三', '四', '五', '六', '日']
    .map((w) => `<span class="cal-wd" aria-hidden="true">${w}</span>`)
    .join('');
  host.innerHTML =
    header +
    Array.from({ length: lead }, () => '<span></span>').join('') +
    calDays
      .map((item) => {
        const cls = `${ui.levelOf(item.seconds)}${item.day === today ? ' today' : ''}`;
        return `<i class="${cls}" title="${ui.shortDay(item.day)} · ${ui.fmtDuration(item.seconds)}"></i>`;
      })
      .join('');
}

export function render() {
  paintTimer();
  paintRecent();
  paintCalendar();
}

async function load() {
  const [today, stats] = await Promise.all([api.get('/today'), api.get('/stats?days=28')]);
  timer = today.timer;
  summary = today.summary;
  recent = today.recentSessions;
  calDays = stats.days;
}

async function applyTimer(next) {
  timer = next;
  paintTimer();
}

async function finish(auto = false) {
  if (busy) return;
  busy = true;
  autoLock = true;
  const modeBefore = timer.mode;
  const targetBefore = timer.target;
  try {
    const res = await api.post('/timer/finish', { auto });

    if (res.break) {
      if (auto) {
        await api.post('/timer/start', { mode: 'pomo', phase: 'focus', target: selectedMinutes * 60 });
        ui.toast('休息结束，进入下一轮专注', 'ok');
      } else {
        await api.post('/timer/prepare', { mode: 'pomo', phase: 'focus', target: selectedMinutes * 60 });
        ui.toast('休息已结束', 'ok');
      }
    } else if (res.discarded) {
      if (modeBefore !== 'up') {
        await api.post('/timer/prepare', {
          mode: modeBefore,
          phase: 'focus',
          target: targetBefore || selectedMinutes * 60
        });
      }
      ui.toast('不足 5 秒，未记录');
    } else {
      ui.toast(`已记录 ${ui.fmtDuration(res.seconds)}`, 'ok');
      if (modeBefore === 'pomo' && auto) {
        await api.post('/timer/start', { mode: 'pomo', phase: 'break', target: BREAK_SECONDS });
        ui.toast('专注结束，休息 5 分钟', 'ok');
      } else if (modeBefore !== 'up') {
        await api.post('/timer/prepare', {
          mode: modeBefore,
          phase: 'focus',
          target: targetBefore || selectedMinutes * 60
        });
      }
    }

    await load();
    if (timer.mode !== 'up' && timer.phase === 'focus' && timer.target) {
      selectedMinutes = Math.round(timer.target / 60);
    }
    render();
  } catch (err) {
    ui.toast(err.message, 'err');
  } finally {
    busy = false;
    autoLock = false;
  }
}

function checkAutoComplete() {
  if (autoLock || busy) return;
  if (!timer.target || timer.mode === 'up') return;
  if (localElapsed() < timer.target) return;
  autoLock = true;
  finish(true);
}

export function init() {
  ui.$('#modeTabs').addEventListener('click', async (e) => {
    const btn = e.target.closest('.mode');
    if (!btn || btn.disabled) return;
    const mode = btn.dataset.mode;
    if (mode === timer.mode) return;
    timer = { ...timer, mode, phase: 'focus', target: mode === 'up' ? null : selectedMinutes * 60 };
    paintTimer();
  });

  ui.$('#minuteChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip || chip.disabled) return;
    selectedMinutes = Number(chip.dataset.min);
    if (timer.mode !== 'up') timer.target = selectedMinutes * 60;
    paintTimer();
  });

  ui.$('#customMin').addEventListener('change', (e) => {
    const v = Math.min(180, Math.max(1, Math.round(Number(e.target.value) || 25)));
    selectedMinutes = v;
    if (timer.mode !== 'up') timer.target = v * 60;
    paintTimer();
  });

  ui.$('#timerStart').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try {
      if (timer.running) {
        const res = await api.post('/timer/pause');
        await applyTimer(res.timer);
      } else if (localElapsed() > 0) {
        const res = await api.post('/timer/resume');
        await applyTimer(res.timer);
      } else {
        const res = await api.post('/timer/start', {
          mode: timer.mode,
          phase: 'focus',
          target: timer.mode === 'up' ? null : selectedMinutes * 60
        });
        await applyTimer(res.timer);
      }
    } catch (err) {
      ui.toast(err.message, 'err');
    } finally {
      busy = false;
    }
  });

  ui.$('#timerEnd').addEventListener('click', async () => {
    if (localElapsed() < 1) return;
    await finish(false);
  });

  ui.$('#timerReset').addEventListener('click', async () => {
    const elapsed = Math.round(localElapsed());
    const ok = await ui.confirmDialog({
      title: '重置计时',
      message: elapsed > 0 ? `当前已计时 ${ui.fmtDuration(elapsed)}，重置后这段时间不会写入记录。` : '确定要重置当前计时吗？',
      confirmLabel: '重置',
      danger: true
    });
    if (!ok) return;
    try {
      const res = await api.post('/timer/reset', { confirm: true });
      await applyTimer(res.timer);
      await load();
      render();
      ui.toast('计时已重置');
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });

  interval = setInterval(() => {
    if (!isVisible()) return;
    paintTimer();
    checkAutoComplete();
  }, 500);
}

export async function enter() {
  try {
    await load();
    if (timer.mode !== 'up' && timer.target) {
      selectedMinutes = Math.round(timer.target / 60);
    }
    if (timer.running) ui.toast('计时已从上次继续', 'ok');
    render();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

export function stop() {
  if (interval) {
    clearInterval(interval);
    interval = null;
  }
}
