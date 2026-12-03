import { api } from './api.js';
import * as ui from './ui.js';

const QUAD_LABEL = { q1: '重要且紧急', q2: '重要不紧急', q3: '紧急不重要', q4: '不重要不紧急' };
const MODE_LABEL = { up: '正计时', down: '倒计时', pomo: '番茄钟' };

let days = 7;
let data = null;
let rates = null;

function renderCards() {
  const total = data.totalSeconds;
  const m = ui.fmtMinutes(total);
  ui.$('#rangeFocusLabel').textContent = days === 7 ? '近 7 天专注' : '近 30 天专注';
  ui.$('#rangeFocus').innerHTML = `${m.value}<span>${m.unit}</span>`;
  ui.$('#rangeFocusNote').textContent = `共 ${data.sessions.count} 条记录，平均每次 ${
    data.sessions.count ? ui.fmtDuration(Math.round(total / data.sessions.count)) : '0 秒'
  }`;

  ui.$('#doneRate').innerHTML = `${data.task.rate}<span>%</span>`;
  ui.$('#doneNote').textContent = `任务 ${data.task.done}/${data.task.total} 项完成`;

  ui.$('#statStreak2').innerHTML = `${data.streaks.learning}<span>天</span>`;
  ui.$('#learningNote').textContent = `最长连续 ${data.streaks.learningLongest} 天 · 有学习记录即计入`;

  ui.$('#statCheckin').innerHTML = `${data.streaks.checkinDays}<span>天</span>`;
  ui.$('#checkinNote').textContent = `累计 ${data.streaks.checkinDays} 天 · 最长连续 ${data.streaks.checkinLongest} 天`;

  const active = data.days.filter((d) => d.seconds > 0).length;
  ui.$('#chartTotal').textContent = `有记录 ${active} 天`;
}

function renderChart() {
  const max = Math.max(1, ...data.days.map((d) => d.seconds));
  const step = days > 10 ? 3 : 1;
  ui.$('#barChart').innerHTML = data.days
    .map((d, i) => {
      const h = Math.round((d.seconds / max) * 100);
      const value = ui.fmtMinutes(d.seconds);
      const unit = value.unit === '小时' ? '小时' : '分';
      const showLabel = i % step === 0 || i === data.days.length - 1;
      const tip = `${ui.dayLabel(d.day)} · ${ui.fmtDuration(d.seconds)}`;
      return `<div class="barcol ${i === data.days.length - 1 ? 'today' : ''}" title="${tip}">
        <span class="bar-val${d.seconds ? '' : ' zero'}">${
          d.seconds ? `${value.value}<em>${unit}</em>` : '—'
        }</span>
        <div class="bar-track"><div class="bar-fill" style="height:${d.seconds ? Math.max(3, h) : 0}%"></div></div>
        <span class="bar-day">${showLabel ? ui.shortDay(d.day) : ''}</span>
      </div>`;
    })
    .join('');
}

function renderQuad() {
  const total = Object.values(data.priority).reduce((a, b) => a + b, 0);
  ui.$('#quadTotal').textContent = `${total} 项`;
  const max = Math.max(1, ...Object.values(data.priority));
  ui.$('#quadDist').innerHTML = Object.keys(QUAD_LABEL)
    .map((key) => {
      const count = data.priority[key] || 0;
      return `<div class="qd-row" data-q="${key}">
        <span class="qd-name">${QUAD_LABEL[key]}</span>
        <span class="qd-track"><i class="qd-fill" style="width:${Math.round((count / max) * 100)}%"></i></span>
        <span class="qd-val">${count} 项</span>
      </div>`;
    })
    .join('');
}

function renderMix() {
  const rows = [];
  const total = data.sessions.count;
  data.sessions.byMode.forEach((m) => {
    rows.push([MODE_LABEL[m.mode] || '计时', `${m.count} 次 · ${ui.fmtDuration(m.seconds)}`]);
  });
  rows.push(['平均单次', data.sessions.count ? ui.fmtDuration(data.sessions.averageSeconds) : '—']);
  rows.push(['打卡天数', `${data.streaks.checkinDays} 天`]);
  rows.push(['统计区间', `${ui.shortDay(data.range.from)} – ${ui.shortDay(data.range.to)}`]);
  ui.$('#mixList').innerHTML = rows
    .map(([k, v]) => `<div class="mix-row"><span class="mix-k">${k}</span><span class="mix-v">${v}</span></div>`)
    .join('');
  if (!total) {
    ui.$('#mixList').insertAdjacentHTML(
      'afterbegin',
      '<p class="tiny" style="margin-bottom:8px">这个区间还没有计时记录。</p>'
    );
  }
}

function renderRates() {
  if (!rates) return;
  const set = (key, value) => {
    const el = ui.$(`#rate${key}`);
    const note = ui.$(`#rate${key}Note`);
    if (!el) return;
    el.innerHTML = `${value.rate}<span>%</span>`;
    if (note) {
      note.textContent = value.empty
        ? `暂无任务（分母 0，显示 0%）`
        : `完成 ${value.done}/${value.total} 项`;
    }
  };
  set('Today', rates.today);
  set('Week', rates.week);
  set('Month', rates.month);
}

export function render() {
  if (!data) return;
  renderCards();
  renderRates();
  renderChart();
  renderQuad();
  renderMix();
}

async function load() {
  const [statsData, rateData] = await Promise.all([
    api.get(`/stats?days=${days}`),
    api.get('/stats/rates')
  ]);
  data = statsData;
  rates = rateData;
}

export function init() {
  ui.$('#rangeChips').addEventListener('click', async (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    days = Number(chip.dataset.days);
    ui.$$('#rangeChips .chip').forEach((c) => {
      c.classList.toggle('on', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    try {
      await load();
      render();
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });
}

export async function enter() {
  try {
    await load();
    render();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}
