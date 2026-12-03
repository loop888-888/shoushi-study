import { api } from './api.js';
import { $, esc, fmtDuration, toast } from './ui.js';

let loaded = false;

function weekValue() {
  const v = $('#weekStart').value.trim();
  return v || null;
}

function render(report) {
  const box = $('#weekReport');
  if (!report) {
    box.innerHTML = '<p class="tiny muted">该周还没有周报。</p>';
    $('#weekRate').textContent = '—';
    return;
  }
  $('#weekRate').textContent = `完成率 ${report.completionRate}%`;
  $('#weekTitle').textContent = `${report.weekStart} 起 · 学习周报`;
  const t = report.totals || {};
  const rows = (report.days || [])
    .map(
      (d) => `<tr>
        <td>${esc(d.day)}</td>
        <td>${esc(fmtDuration(d.focusSeconds))}</td>
        <td>${d.taskDone} / ${d.taskTotal}</td>
        <td>${d.completionRate}%</td>
        <td>${d.newWords}</td>
        <td>${d.mistakes}</td>
        <td>${d.posts} / ${d.replies}</td>
      </tr>`
    )
    .join('');
  box.innerHTML = `
    <p class="tiny muted">时区 ${esc(report.timezone)} · 生成于 ${new Date(report.generatedAt).toLocaleString('zh-CN')}</p>
    <div class="stat-cards" style="margin:12px 0">
      <div class="card stat-card"><div class="stat-label">总专注</div><div class="stat-big" style="font-size:20px">${esc(fmtDuration(t.focusSeconds || 0))}</div></div>
      <div class="card stat-card"><div class="stat-label">完成任务</div><div class="stat-big" style="font-size:20px">${t.taskDone || 0}<span> / ${t.taskTotal || 0}</span></div></div>
      <div class="card stat-card"><div class="stat-label">新增词汇</div><div class="stat-big" style="font-size:20px">${t.newWords || 0}</div></div>
      <div class="card stat-card"><div class="stat-label">讨论参与</div><div class="stat-big" style="font-size:20px">${t.posts || 0}<span> 帖 / ${t.replies || 0} 回复</span></div></div>
    </div>
    <div style="overflow-x:auto">
      <table class="table">
        <thead><tr><th>日期</th><th>学习时长</th><th>任务</th><th>完成率</th><th>新词</th><th>错题</th><th>帖子 / 回复</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7">本周没有记录。</td></tr>'}</tbody>
      </table>
    </div>`;
}

async function load() {
  const week = weekValue();
  try {
    const data = await api.get(`/weekly-reports${week ? `?week=${encodeURIComponent(week)}` : ''}`);
    render(data.report);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function generate() {
  try {
    const week = weekValue();
    const data = await api.post('/weekly-reports/generate', week ? { week } : {});
    if (week) $('#weekStart').value = data.weekStart;
    render(data.report);
    toast('周报已生成', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

export function init() {
  if (loaded) return;
  loaded = true;
  $('#weekLoad').addEventListener('click', load);
  $('#weekGenerate').addEventListener('click', generate);
  $('#weekExport').addEventListener('click', () => {
    const week = weekValue();
    if (!week) return toast('请先选择周起始日期', 'err');
    window.location.assign(`/api/weekly-reports/${encodeURIComponent(week)}/export`);
  });
}

export async function enter() {
  if (!loaded) init();
  await load();
}
