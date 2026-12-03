import { api } from './api.js';
import { $, $$, esc, toast, openDialog } from './ui.js';

let loaded = false;

const TYPE_LABELS = {
  library: '公开资料',
  post: '讨论帖',
  reply: '回复'
};

function actionFor(report) {
  if (report.status !== 'open' || report.target.missing) return null;
  if (report.type === 'library' && report.target.status !== 'removed') {
    return ['takedown-library', '下架资料'];
  }
  if (report.type === 'post' && report.target.status !== 'removed') {
    return ['remove-post', '删除帖子'];
  }
  if (report.type === 'reply' && report.target.status !== 'removed') {
    return ['remove-reply', '删除回复'];
  }
  return null;
}

function timeText(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

async function loadReports() {
  const box = $('#adminReports');
  if (!box) return;
  box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get('/admin/reports');
    $('#adminReportCount').textContent = `共 ${data.reports.length} 条`;
    if (!data.reports.length) {
      box.innerHTML = '<p class="tiny muted">当前没有举报。</p>';
      return;
    }
    box.innerHTML = data.reports
      .map((r) => {
        const label = TYPE_LABELS[r.type] || r.type;
        const action = actionFor(r);
        const reporter = r.reporter ? r.reporter.name : '未知用户';
        return `
          <article class="card" style="margin-bottom:10px">
            <div class="card-head">
              <h3 style="margin:0">${esc(label)} · ${esc(r.targetId)}</h3>
              <span class="badge ${r.status === 'open' ? '' : 'mute'}">${esc(r.status === 'open' ? '待处理' : '已处理')}</span>
            </div>
            <p class="tiny">举报原因：${esc(r.reason)}</p>
            <p class="tiny muted">目标摘要：${esc(r.target.summary || '（内容已消失）')}</p>
            <p class="tiny muted">举报人：${esc(reporter)} · ${esc(timeText(r.createdAt))}</p>
            ${r.note ? `<p class="tiny muted">处理备注：${esc(r.note)}</p>` : ''}
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
              ${r.target.url ? `<a class="link" href="${esc(r.target.url)}" target="_blank" rel="noopener">打开目标</a>` : ''}
              ${action ? `<button class="btn sm" type="button" data-resolve="${esc(r.id)}" data-action="${esc(action[0])}">${esc(action[1])}</button>` : ''}
              ${
                (r.type === 'post' || r.type === 'reply') && r.status === 'open' && !r.target.missing
                  ? `<button class="btn sm ghost" type="button" data-force="${esc(r.targetId)}" data-force-type="${esc(r.type)}">强制删除（写理由）</button>`
                  : ''
              }
              ${r.status === 'open' ? `<button class="btn sm ghost" type="button" data-resolve="${esc(r.id)}" data-action="dismiss">忽略举报</button>` : ''}
            </div>
          </article>`;
      })
      .join('');
    $$('[data-resolve]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api.post(`/admin/reports/${encodeURIComponent(btn.dataset.resolve)}/resolve`, {
            action: btn.dataset.action,
            note: ''
          });
          toast('已处理举报', 'ok');
          await loadReports();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

/** 隔离保留区：下架不立即删文件，保留期内管理员可以恢复上架。 */
async function loadLibrary() {
  const box = $('#adminLibrary');
  if (!box) return;
  box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get('/admin/library');
    const note = $('#adminLibraryNote');
    if (note) note.textContent = `下架不立即删文件；默认保留 ${data.retentionDays} 天，期间可恢复上架。`;
    $('#adminLibraryCount').textContent = `${data.items.length} 份`;
    if (!data.items.length) {
      box.innerHTML = '<p class="tiny muted">当前没有隔离中的资料。</p>';
      return;
    }
    box.innerHTML = data.items
      .map((it) => {
        const user = it.uploader || {};
        return `
          <div class="card" style="margin-bottom:8px">
            <p class="tiny"><b>${esc(it.title)}</b> · ${esc(it.id)}</p>
            <p class="tiny muted">上传者：${esc(user.name || '未知用户')} · 下架于 ${esc(timeText(it.removedAt))} · 剩余 ${it.daysLeft} 天</p>
            ${
              it.restorable
                ? `<button class="btn sm ghost" type="button" data-restore="${esc(it.id)}">恢复上架</button>`
                : '<p class="tiny muted">隔离副本不可用，无法恢复（可能已过保留期）。</p>'
            }
          </div>`;
      })
      .join('');
    $$('[data-restore]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api.post(`/admin/library/${encodeURIComponent(btn.dataset.restore)}/restore`);
          toast('已恢复上架', 'ok');
          await Promise.all([loadLibrary(), loadReports()]);
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

async function loadBans() {
  const box = $('#adminBans');
  if (!box) return;
  box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get('/admin/bans');
    $('#adminBanCount').textContent = `${data.bans.length} 人`;
    if (!data.bans.length) {
      box.innerHTML = '<p class="tiny muted">当前没有生效中的禁言。</p>';
      return;
    }
    box.innerHTML = data.bans
      .map((b) => {
        const user = b.user || {};
        return `
          <div class="card" style="margin-bottom:8px">
            <p class="tiny"><b>${esc(user.name || '学习者')}</b> · ${esc(user.id || '')}</p>
            <p class="tiny muted">原因：${esc(b.reason)} · 至 ${esc(timeText(b.untilAt))}</p>
            <button class="btn sm ghost" type="button" data-revoke="${esc(b.id)}">撤销禁言</button>
          </div>`;
      })
      .join('');
    $$('[data-revoke]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api.post(`/admin/bans/${encodeURIComponent(btn.dataset.revoke)}/revoke`);
          toast('已撤销禁言', 'ok');
          await loadBans();
        } catch (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

async function banUser() {
  const userId = $('#banUserId').value.trim();
  const hours = Number($('#banHours').value) || 24;
  const reason = $('#banReason').value.trim();
  if (!userId) return toast('请填写用户 ID', 'err');
  try {
    await api.post('/discussion/bans', { userId, hours, reason });
    $('#banUserId').value = '';
    $('#banReason').value = '';
    toast('已禁言', 'ok');
    await Promise.all([loadBans(), loadUsers()]);
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- 用户列表与强制治理（改善（1）§3.3） ---------------- */

let userQuery = '';
let usersLoaded = false;

function userCard(u) {
  const badges = [
    u.isAdmin ? '<span class="badge mute">管理员</span>' : '',
    u.isSelf ? '<span class="badge mute">你自己</span>' : '',
    u.banned ? '<span class="badge">禁言中</span>' : ''
  ]
    .filter(Boolean)
    .join(' ');
  const canPurge = !u.isAdmin && !u.isSelf;
  return `<div class="admin-user">
    <div class="au-main">
      <p class="tiny"><b>${esc(u.name || '学习者')}</b> ${badges}</p>
      <p class="tiny muted">${esc(u.username ? '@' + u.username : '（无用户名）')} · ${esc(u.email || u.phone || '（无联系方式）')}</p>
      <p class="tiny muted">ID ${esc(u.id)} · 注册于 ${esc(timeText(u.createdAt))}</p>
      <p class="tiny muted">任务 ${u.counts.tasks} · 词条 ${u.counts.words} · 错题 ${u.counts.mistakes} · 文件 ${u.counts.files} · 帖子 ${u.counts.posts}</p>
    </div>
    ${
      canPurge
        ? `<button class="btn sm ghost" type="button" data-purge="${esc(u.id)}">强制注销</button>`
        : '<span class="tiny muted">不可强制注销</span>'
    }
  </div>`;
}

async function loadUsers() {
  const box = $('#adminUsers');
  if (!box) return;
  if (!usersLoaded) box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get(`/admin/users${userQuery ? `?q=${encodeURIComponent(userQuery)}` : ''}`);
    usersLoaded = true;
    $('#adminUserCount').textContent = userQuery ? `匹配 ${data.total} 人` : `共 ${data.total} 人`;
    if (!data.users.length) {
      box.innerHTML = `<p class="tiny muted">${userQuery ? '没有匹配的用户。' : '当前没有用户。'}</p>`;
      return;
    }
    box.innerHTML = data.users.map(userCard).join('');
    $$('[data-purge]', box).forEach((btn) => {
      btn.addEventListener('click', () => purgeUser(btn.dataset.purge, btn));
    });
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

/** 强制注销：必须写理由 + 手输 PURGE。两道门槛都是故意的。 */
function purgeUser(userId, trigger) {
  const box = document.createElement('div');
  box.innerHTML = `
    <p class="dialog-text">这会永久删除该账号的<b>全部数据</b>：任务、词表、错题与附件、上传文件、发言记录、会话。
    删除后不可恢复，也无法通过"找回密码"恢复。</p>
    <label class="tiny" for="purgeReason">理由（写入审计，必填）</label>
    <input id="purgeReason" class="dialog-input" maxlength="200" autocomplete="off" aria-label="强制注销理由">
    <label class="tiny" for="purgeConfirm">输入 <b>PURGE</b> 确认</label>
    <input id="purgeConfirm" class="dialog-input" maxlength="10" autocomplete="off" aria-label="输入 PURGE 确认">`;
  openDialog({
    title: '强制注销账号',
    content: box,
    narrow: true,
    actions: [
      { label: '取消', value: 'cancel' },
      {
        label: '永久删除',
        variant: 'danger',
        onClick: async () => {
          const reason = box.querySelector('#purgeReason').value.trim();
          const word = box.querySelector('#purgeConfirm').value.trim();
          if (!reason) {
            toast('请填写理由', 'err');
            return false;
          }
          if (word !== 'PURGE') {
            toast('请输入 PURGE 以确认', 'err');
            return false;
          }
          if (trigger) trigger.disabled = true;
          try {
            const res = await api.post(`/admin/users/${encodeURIComponent(userId)}/purge`, {
              reason,
              confirm: 'PURGE'
            });
            toast(res.partial ? '账号已删除，但有文件待清理' : '账号与数据已删除', res.partial ? 'info' : 'ok');
            await Promise.all([loadUsers(), loadReports(), loadBans()]);
            return true;
          } catch (err) {
            if (trigger) trigger.disabled = false;
            toast(err.message, 'err');
            return false;
          }
        }
      }
    ]
  });
}

/** 强制删帖/删回复：独立入口，必须写理由，审计里能和举报处理区分开。
 *  改善（2）P1-3：这是**逻辑删除**，文案必须把"内容还在、只是不再展示"说清楚。 */
async function forceRemove(type, id) {
  const box = document.createElement('div');
  box.innerHTML = `
    <p class="dialog-text">该${type === 'post' ? '帖子' : '回复'}会立即从讨论区消失，普通用户不再看到。</p>
    <p class="dialog-text">这是<b>逻辑删除</b>：数据库仍保留原内容、删除时间、理由与操作人，
    用于审计与事后核查，不会物理抹除。如果确实需要彻底清除，请另行走数据库清理流程。</p>
    <label class="tiny" for="removeReason">理由（写入审计，必填）</label>
    <input id="removeReason" class="dialog-input" maxlength="200" autocomplete="off" aria-label="强制删除理由">`;
  const ok = await openDialog({
    title: `强制删除${type === 'post' ? '帖子' : '回复'}（逻辑删除）`,
    content: box,
    narrow: true,
    actions: [
      { label: '取消', value: 'cancel' },
      {
        label: '隐藏并记录',
        variant: 'danger',
        onClick: async () => {
          const reason = box.querySelector('#removeReason').value.trim();
          if (!reason) {
            toast('请填写理由', 'err');
            return false;
          }
          try {
            const res = await api.post(
              `/admin/discussion/${type === 'post' ? 'posts' : 'replies'}/${encodeURIComponent(id)}/remove`,
              { reason }
            );
            toast(res.softDeleted ? '已隐藏，内容与审计仍保留' : '已删除并记入审计', 'ok');
            await loadReports();
            return true;
          } catch (err) {
            toast(err.message, 'err');
            return false;
          }
        }
      }
    ]
  });
  return ok;
}

export function init() {
  if (loaded) return;
  loaded = true;
  const refresh = $('#adminRefresh');
  if (refresh) refresh.addEventListener('click', () => { loadReports(); loadLibrary(); loadBans(); loadUsers(); });
  const submit = $('#banSubmit');
  if (submit) submit.addEventListener('click', banUser);

  const search = $('#adminUserSearch');
  const query = $('#adminUserQuery');
  const doSearch = () => {
    userQuery = query.value.trim();
    usersLoaded = false;
    loadUsers();
  };
  if (search) search.addEventListener('click', doSearch);
  if (query) {
    query.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSearch();
      }
    });
  }

  const reports = $('#adminReports');
  if (reports) {
    reports.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-force]');
      if (!btn) return;
      forceRemove(btn.dataset.forceType, btn.dataset.force);
    });
  }
}

export async function enter() {
  if (!loaded) init();
  const denied = $('#adminDenied');
  try {
    const me = await api.get('/me');
    if (!me.user.isAdmin) {
      if (denied) {
        denied.hidden = false;
        denied.textContent = '只有管理员可以进入处理台。';
      }
      return;
    }
    if (denied) denied.hidden = true;
    await Promise.all([loadReports(), loadLibrary(), loadBans(), loadUsers()]);
  } catch (err) {
    if (denied) {
      denied.hidden = false;
      denied.textContent = err.message || '加载失败';
    }
  }
}
