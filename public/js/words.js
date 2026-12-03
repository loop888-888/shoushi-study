import { api } from './api.js';
import * as ui from './ui.js';

const STATUS = { new: '未掌握', learning: '学习中', mastered: '已掌握' };
const NEXT = { new: 'learning', learning: 'mastered', mastered: 'new' };

/* 级别文案与服务端词库白名单一致；'manual' 表示手记（非词库导入） */
const LEVEL_LABEL = {
  manual: '手记',
  cet4: '四级',
  cet6: '六级',
  kaoyan: '考研',
  toefl: '托福',
  sat: 'SAT'
};

/* 服务端分页：词条可达数万级，客户端只持有当前页。
   tab：'all' 全部词汇 / 'marked' 生词本（只显示 marked=1，复用同一接口）。 */
const state = {
  tab: 'all',
  q: '',
  level: 'all',
  marked: false,
  page: 1,
  size: 50,
  total: 0,
  pages: 1,
  words: []
};

let library = null; // 词库级别信息（导入面板用）
let importBusy = false;
let searchTimer = null;
let study = null; // GET /api/study/goals：目标 + 今日进度 + 连续统计 + 近 30 天

/* ---------------- 连续学习 ---------------- */

function applyStudy(data) {
  study = data;
  const { goals, today, streak } = data;
  ui.$('#streakCurrent').innerHTML = `${streak.current}<span>天</span>`;
  ui.$('#streakLongest').innerHTML = `${streak.longest}<span>天</span>`;
  ui.$('#streakToday').innerHTML = `${today.reviewed}<span>词</span>`;
  ui.$('#streakGoalLabel').textContent = `今日背诵目标 · 连续 ${goals.streakTarget} 天`;
  ui.$('#streakGoalText').textContent = `${today.reviewed} / ${goals.dailyTarget} 词`;
  ui.$('#streakBar').style.width = `${Math.min(100, Math.round((today.reviewed / goals.dailyTarget) * 100))}%`;

  const badge = ui.$('#streakBadge');
  const btn = ui.$('#streakCheckinBtn');
  const note = ui.$('#streakNote');
  const remain = Math.max(0, goals.dailyTarget - today.reviewed);
  if (today.checkedIn) {
    badge.textContent = '已打卡';
    badge.className = 'badge ok';
    btn.disabled = true;
    btn.textContent = '今天已打卡';
    note.textContent = `今天背了 ${today.checkinReviewed === null ? today.reviewed : today.checkinReviewed} 词并已打卡。当前连续 ${streak.current} 天，距 ${goals.streakTarget} 天目标还差 ${Math.max(0, goals.streakTarget - streak.current)} 天。`;
  } else if (today.hit) {
    badge.textContent = '待打卡';
    badge.className = 'badge';
    btn.disabled = false;
    btn.textContent = '达标，去打卡';
    note.textContent = `今天已背 ${today.reviewed} 词，达到目标；当前连续 ${streak.current} / ${goals.streakTarget} 天。打卡只能自己点——系统不会替你记。`;
  } else {
    badge.textContent = '未达标';
    badge.className = 'badge mute';
    btn.disabled = true;
    btn.textContent = `还差 ${remain} 词`;
    note.textContent = `每天背够 ${goals.dailyTarget} 词才能打卡；当前连续 ${streak.current} / ${goals.streakTarget} 天。中断一天归零，第一版不支持补签。`;
  }
  renderHeat(data.history, today.day);
}

function renderHeat(history, today) {
  const host = ui.$('#streakHistory');
  if (!host) return;
  const goal = study.goals.dailyTarget;
  host.innerHTML = history
    .map((d) => {
      const ratio = goal ? d.reviewed / goal : 0;
      const lv = d.checkedIn ? 'lv4' : d.reviewed === 0 ? 'lv0' : ratio >= 1 ? 'lv3' : ratio >= 0.5 ? 'lv2' : 'lv1';
      const mark = d.checkedIn ? '已打卡' : d.hit ? '达标未打卡' : d.reviewed ? '未达标' : '无记录';
      const label = `${ui.dayLabel(d.day)}：背了 ${d.reviewed} 词（目标 ${d.target}），${mark}`;
      return `<i class="${lv}${d.day === today ? ' today' : ''}" title="${label}" aria-hidden="true"></i>`;
    })
    .join('');
  const hit = history.filter((d) => d.hit).length;
  const checked = history.filter((d) => d.checkedIn).length;
  host.setAttribute('aria-label', `近 ${history.length} 天：达标 ${hit} 天，打卡 ${checked} 天`);
}

async function loadStudy() {
  applyStudy(await api.get('/study/goals'));
}

/** 背过一个词后只更新今日这一格，不重拉整份状态（连续天数不会因为一次点击改变） */
function applyReview(today) {
  if (!study) return;
  study.today.reviewed = today.reviewed;
  study.today.target = today.target;
  study.today.hit = today.hit;
  const cell = study.history.find((d) => d.day === today.day);
  if (cell) {
    cell.reviewed = today.reviewed;
    cell.target = today.target;
    cell.hit = today.hit;
  }
  applyStudy(study);
}

function goalDialog() {
  if (!study) return;
  const box = document.createElement('div');
  box.innerHTML = `
    <p class="dialog-text">目标随时可改，改完立即生效；已经打过的卡不会被改写。第一版不支持补签，中断一天连续天数归零。</p>
    <label class="field"><span class="label">每日背诵目标（词）</span>
      <div class="field-line"><input id="goalDaily" type="number" min="1" max="500" step="1" inputmode="numeric" value="${study.goals.dailyTarget}" aria-label="每日背诵目标，单位词"></div>
    </label>
    <label class="field"><span class="label">连续打卡目标（天）</span>
      <div class="field-line"><input id="goalStreak" type="number" min="1" max="365" step="1" inputmode="numeric" value="${study.goals.streakTarget}" aria-label="连续打卡目标，单位天"></div>
    </label>`;
  const actions = [
    {
      label: '保存',
      variant: 'primary',
      onClick: async () => {
        const dailyTarget = Number(box.querySelector('#goalDaily').value);
        const streakTarget = Number(box.querySelector('#goalStreak').value);
        if (!Number.isInteger(dailyTarget) || dailyTarget < 1 || dailyTarget > 500) {
          ui.toast('每日目标需为 1–500 的整数', 'err');
          return false;
        }
        if (!Number.isInteger(streakTarget) || streakTarget < 1 || streakTarget > 365) {
          ui.toast('连续目标需为 1–365 的整数', 'err');
          return false;
        }
        const res = await api.put('/study/goals', { dailyTarget, streakTarget }).catch((err) => {
          ui.toast(err.message, 'err');
          return null;
        });
        if (!res) return false;
        applyStudy(res);
        ui.toast('目标已更新');
        return true;
      }
    }
  ];
  ui.openDialog({ title: '调整学习目标', content: box, actions, narrow: true });
}

/* ---------------- 词表 ---------------- */

function buildQuery() {
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.level !== 'all') p.set('level', state.level);
  if (state.marked) p.set('marked', '1');
  if (state.statusFilter) p.set('status', state.statusFilter);
  p.set('page', String(state.page));
  p.set('size', String(state.size));
  return p.toString();
}

/** 切换入口：生词本等价于 marked=1 的服务端筛选，其余筛选条件保留 */
function applyTab(tab) {
  state.tab = tab === 'marked' ? 'marked' : 'all';
  state.marked = state.tab === 'marked';
  state.page = 1;
  syncTabs();
}

function syncTabs() {
  /* roving tabindex：选中的入口 tabindex=0，另一个 -1；
     键盘焦点用方向键在两者间移动，Tab 键只停一次（标准 tablist 行为） */
  ui.$$('.view-tab').forEach((t) => {
    const on = t.dataset.tab === state.tab;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
}

async function load() {
  const res = await api.get(`/words?${buildQuery()}`);
  state.words = res.words;
  state.total = res.total;
  state.page = res.page;
  state.pages = res.pages;
  if (state.page > state.pages) {
    state.page = state.pages;
    return load();
  }
}

export function render() {
  /* 词条数标题随入口变化：全部显示总词数，生词本显示已标记词数（均随当前筛选） */
  ui.$('#wordCount').textContent = state.tab === 'marked'
    ? `已标记 ${state.total} 词`
    : `${state.total} 词`;
  const host = ui.$('#wordList');
  if (!state.words.length) {
    host.innerHTML = `<p class="empty-line" style="padding:18px">${
      state.total
        ? '这一页没有匹配的词条。'
        : state.tab === 'marked'
          ? '还没有标记为不会的词。在全部词汇里点「不会」，它就会出现在这里。'
          : '还没有词。记下今天的生词，或从词库导入。'
    }</p>`;
    renderPager();
    return;
  }
  host.innerHTML = state.words
    .map((w) => {
      const levelTag = w.level
        ? `<span class="word-level">${ui.esc(LEVEL_LABEL[w.level] || w.level)}</span>`
        : '';
      /* 音标只做展示；没有音标就不渲染任何括号（覆盖率约 92%，缺的都是派生词与英式拼写） */
      const ipa = w.phonetic ? `<span class="word-phonetic">${ui.esc(w.phonetic)}</span>` : '';
      return `<div class="word-row${w.marked ? ' marked' : ''}" data-id="${w.id}">
        <span class="word-term">${ui.esc(w.term)}${ipa}${levelTag}</span>
        <span class="word-meaning">${ui.esc(w.meaning || '—')}</span>
        <button class="word-status ${w.status}" type="button" data-act="status"
          aria-label="「${ui.esc(w.term)}」当前${STATUS[w.status]}，点击切换状态">${STATUS[w.status]}</button>
        <div class="word-tools">
          <button type="button" data-act="review" class="word-review${w.reviewedToday ? ' done' : ''}"
            aria-pressed="${String(!!w.reviewedToday)}"
            aria-label="「${ui.esc(w.term)}」${w.reviewedToday ? '今天已背过，点击不会重复计数' : '记为今天背过'}">${w.reviewedToday ? '已背 ✓' : '背过'}</button>
          <button type="button" data-act="marked" class="word-marked${w.marked ? ' on' : ''}"
            aria-pressed="${String(!!w.marked)}"
            aria-label="「${ui.esc(w.term)}」${w.marked ? '已标记为不会，点击取消' : '标记为不会'}">${w.marked ? '不会 ✓' : '不会'}</button>
          <button type="button" data-act="delete" class="del" aria-label="删除「${ui.esc(w.term)}」">删除</button>
        </div>
      </div>`;
    })
    .join('');
  renderPager();
}

function renderPager() {
  const host = ui.$('#wordPager');
  if (!host) return;
  if (state.pages <= 1) {
    host.innerHTML = '';
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.innerHTML = `
    <button type="button" data-page="prev" ${state.page <= 1 ? 'disabled' : ''} aria-label="上一页">上一页</button>
    <span class="pager-info">第 ${state.page} / ${state.pages} 页 · 共 ${state.total} 词</span>
    <button type="button" data-page="next" ${state.page >= state.pages ? 'disabled' : ''} aria-label="下一页">下一页</button>`;
}

function syncFilterChips() {
  /* 级别与状态筛选在两个入口下都可用（生词本里可以继续按级别/状态过滤） */
  ui.$$('#wordFilters .chip').forEach((c) => {
    let on = false;
    if ('level' in c.dataset) on = c.dataset.level === state.level;
    else if ('status' in c.dataset) on = (c.dataset.status || 'all') === (state.statusFilter || 'all');
    c.classList.toggle('on', on);
    c.setAttribute('aria-pressed', String(on));
  });
}

function importPanel() {
  if (importBusy) return;
  const box = document.createElement('div');
  const levels = library && library.levels ? library.levels : [];
  box.innerHTML = `
    <p class="dialog-text">从随项目打包的词库导入带中文释义的词条。重复导入不会产生重复数据；词条会带上音标，没有音标的词条不显示括号。</p>
    <div class="import-levels">
      ${levels
        .map(
          (l) => `<label class="import-level"><input type="checkbox" value="${l.id}" checked>
            <span>${ui.esc(l.name)}</span><span class="tiny">${l.count.toLocaleString('zh-CN')} 行 · 去重后 ${l.unique.toLocaleString('zh-CN')} 条${l.withPhonetic !== undefined ? ` · 带音标 ${l.withPhonetic.toLocaleString('zh-CN')}` : ''}${l.imported ? ` · 已导入 ${l.imported.toLocaleString('zh-CN')}` : ''}</span></label>`
        )
        .join('')}
    </div>
    <p class="tiny" id="importStatus" style="margin-top:10px">释义来自 KyleBing/english-vocabulary（BSD 3-Clause），音标来自 ipa-dict（MIT）；两者都登记在素材台账。</p>`;
  const actions = [
    {
      label: '导入',
      variant: 'primary',
      onClick: async () => {
        const checked = Array.from(box.querySelectorAll('input[type=checkbox]:checked')).map((c) => c.value);
        if (!checked.length) {
          ui.toast('至少勾选一个级别', 'err');
          return;
        }
        importBusy = true;
        ui.$('#importStatus').textContent = '正在导入…词库越大耗时越长，请勿关闭窗口。';
        try {
          const res = await api.post('/words/import', { levels: checked });
          const lines = res.results
            .filter((r) => r.error)
            .map((r) => `${r.level}：${r.error}`);
          ui.toast(`导入完成：新增 ${res.imported.toLocaleString('zh-CN')} 条${res.skipped ? `，跳过重复 ${res.skipped.toLocaleString('zh-CN')} 条` : ''}`, 'ok', 5000);
          if (lines.length) ui.toast(lines.join('；'), 'warn', 6000);
          ui.closeDialog();
          applyTab('all');
          state.level = 'all';
          await load();
          render();
          syncFilterChips();
        } catch (err) {
          ui.$('#importStatus').textContent = err.message;
        } finally {
          importBusy = false;
        }
      }
    }
  ];
  ui.openDialog({ title: '导入词库', content: box, actions });
}

async function loadLibrary() {
  if (library) return;
  try {
    library = await api.get('/words/library');
  } catch {
    library = { levels: [] };
  }
}

export function init() {
  ui.$('#wordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const termEl = ui.$('#wordTerm');
    const ipaEl = ui.$('#wordPhonetic');
    const meaningEl = ui.$('#wordMeaning');
    const term = termEl.value.trim();
    if (!term) {
      ui.toast('先输入词条', 'err');
      termEl.focus();
      return;
    }
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const res = await api.post('/words', {
        term,
        phonetic: ipaEl.value.trim(),
        meaning: meaningEl.value.trim()
      });
      termEl.value = '';
      ipaEl.value = '';
      meaningEl.value = '';
      termEl.focus();
      /* 没填音标时后端会查随包词典，查到了就告诉用户一声，避免以为没生效 */
      if (res && res.word && res.word.phonetic && res.word.phoneticSource === 'dictionary') {
        ui.toast(`已添加，音标自动补为 ${res.word.phonetic}`);
      }
      /* 新词是未标记状态，切回全部词汇让用户看到它 */
      applyTab('all');
      state.level = 'all';
      state.statusFilter = '';
      state.q = '';
      ui.$('#wordSearch').value = '';
      await load();
      render();
      syncFilterChips();
    } catch (err) {
      ui.toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* 搜索走服务端（LIKE + ESCAPE），300ms 防抖避免每键一发 */
  ui.$('#wordSearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      state.q = e.target.value.trim();
      state.page = 1;
      try {
        await load();
        render();
      } catch (err) {
        ui.toast(err.message, 'err');
      }
    }, 300);
  });

  /* 级别/状态筛选在两个入口下都可叠加；"不会的词"入口由标签页控制 */
  ui.$('#wordFilters').addEventListener('click', async (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if ('level' in chip.dataset) {
      /* 再点一次已选中的级别 = 取消筛选，回到全部来源 */
      state.level = state.level === chip.dataset.level ? 'all' : chip.dataset.level;
    } else if ('status' in chip.dataset) {
      const next = chip.dataset.status;
      state.statusFilter = state.statusFilter === next || next === 'all' ? '' : next;
    }
    state.page = 1;
    syncFilterChips();
    try {
      await load();
      render();
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });

  /* 入口切换：全部词汇 / 生词本（生词本 = marked=1，复用同一接口） */
  async function switchTab(tab) {
    if (state.tab === tab) return;
    applyTab(tab);
    try {
      await load();
      render();
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  }

  ui.$$('.view-tab').forEach((t) => {
    t.addEventListener('click', () => switchTab(t.dataset.tab));
  });

  /* 标准 tablist 键盘行为：←/→（以及 ↑/↓）在入口间移动，Home/End 到首尾；
     焦点跟随选中，方向键即切换，不需要再按回车 */
  ui.$('.view-tabs').addEventListener('keydown', (e) => {
    const tabs = ui.$$('.view-tab');
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    tabs[next].focus();
    switchTab(tabs[next].dataset.tab);
  });

  /* 掌握状态仍在前端三态轮换（当前页数据足够），marked 走专门接口 */
  ui.$('#wordList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const row = btn.closest('.word-row');
    const word = state.words.find((w) => w.id === row.dataset.id);
    if (!word) return;

    if (btn.dataset.act === 'status') {
      try {
        await api.patch(`/words/${word.id}`, { status: NEXT[word.status] });
        word.status = NEXT[word.status];
        render();
      } catch (err) {
        ui.toast(err.message, 'err');
      }
    } else if (btn.dataset.act === 'review') {
      try {
        const res = await api.post(`/words/${word.id}/review`);
        if (res.alreadyReviewed) {
          ui.toast('这个词今天已经计过一次了');
        }
        word.reviewedToday = true;
        render();
        applyReview(res.today);
      } catch (err) {
        ui.toast(err.message, 'err');
      }
    } else if (btn.dataset.act === 'marked') {
      try {
        await api.patch(`/words/${word.id}/marked`, { marked: !word.marked });
        /* 生词本里取消标记后该词必须立即消失（包括取消最后一个时回到空状态），
           所以统一按服务端数据重拉，不做本地改动 */
        await load();
        render();
      } catch (err) {
        ui.toast(err.message, 'err');
      }
    } else if (btn.dataset.act === 'delete') {
      try {
        await api.del(`/words/${word.id}`);
        await load();
        render();
        ui.toast('词条已删除');
      } catch (err) {
        ui.toast(err.message, 'err');
      }
    }
  });

  ui.$('#wordPager').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.page === 'prev' && state.page > 1) state.page -= 1;
    if (btn.dataset.page === 'next' && state.page < state.pages) state.page += 1;
    try {
      await load();
      render();
      ui.$('#wordList').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      ui.toast(err.message, 'err');
    }
  });

  ui.$('#importWordsBtn').addEventListener('click', () => {
    loadLibrary().then(importPanel);
  });

  ui.$('#streakGoalBtn').addEventListener('click', goalDialog);

  ui.$('#streakCheckinBtn').addEventListener('click', async () => {
    const btn = ui.$('#streakCheckinBtn');
    btn.disabled = true;
    try {
      const res = await api.post('/study/checkin');
      applyStudy(res);
      ui.toast(res.already ? '今天已经打过卡了' : `打卡成功，连续 ${res.streak.current} 天`, 'ok');
    } catch (err) {
      ui.toast(err.message, 'err');
      btn.disabled = false;
      try {
        await loadStudy();
      } catch {
        /* 刷新失败就保留当前显示，用户可手动刷新页面 */
      }
    }
  });
}

export async function enter() {
  loadLibrary();
  const studyTask = loadStudy().catch((err) => ui.toast(err.message, 'err'));
  try {
    await load();
    render();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
  await studyTask;
}
