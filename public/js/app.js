import { api, downloadExport } from './api.js';
import * as ui from './ui.js';
import { showLogin } from './auth.js';
import { showReset } from './reset.js';
import * as today from './today.js';
import * as timer from './timer.js';
import * as library from './library.js';
import * as words from './words.js';
import * as review from './review.js';
import * as stats from './stats.js';
import * as profile from './profile.js';
import * as publicLibrary from './publicLibrary.js';
import * as discussion from './discussion.js';
import * as weekly from './weekly.js';
import * as admin from './admin.js';
import * as banner from './banner.js';

const ROUTES = {
  '/today': { key: 'today', title: '今日执行' },
  '/focus': { key: 'timer', title: '专注计时' },
  '/library': { key: 'files', title: '学习资料' },
  '/vocabulary': { key: 'words', title: '个人词汇' },
  '/review': { key: 'mistakes', title: '错题复盘' },
  '/stats': { key: 'stats', title: '学习统计' },
  '/profile': { key: 'character', title: '角色档案' },
  '/public-library': { key: 'publicLibrary', title: '公开资料库' },
  '/discussion': { key: 'discussion', title: '讨论区' },
  '/weekly': { key: 'weekly', title: '学习周报' },
  '/admin': { key: 'admin', title: '管理处理台' }
};

const MODULES = {
  today,
  timer,
  files: library,
  words,
  mistakes: review,
  stats,
  character: profile,
  publicLibrary,
  discussion,
  weekly,
  admin,
  banner
};

let currentPath = null;

function masked(contact) {
  if (!contact) return '未绑定';
  if (contact.includes('@')) {
    const [name, domain] = contact.split('@');
    return `${name.slice(0, 2)}***@${domain}`;
  }
  return `${contact.slice(0, 3)}****${contact.slice(-4)}`;
}

function paintUser(user) {
  ui.$('#userName').textContent = user.name || '学习者';
  ui.$('#userContact').textContent = user.phone ? masked(user.phone) : masked(user.email);
  const avatarEl = ui.$('#userAvatar');
  if (user.avatarFileId) {
    avatarEl.innerHTML = `<img src="/api/users/${user.id}/avatar" alt="头像" style="width:100%;height:100%;border-radius:50%;object-fit:cover">`;
  } else {
    avatarEl.textContent = (user.name || '学').trim().slice(0, 1);
  }
  const navAdmin = ui.$('#navAdmin');
  if (navAdmin) navAdmin.hidden = !user.isAdmin;
  profile.setUser(user);
}

function activate(path, { push = false } = {}) {
  const route = ROUTES[path] || ROUTES['/today'];
  if (!push && path === currentPath) return;
  /* 离开复盘页前，若还有「已上传但没保存到错题」的附件，先确认（改善（2）P1-2）。
     只在主动点导航时拦；浏览器后退不拦——URL 已经变了，硬拦会把用户困在原地。
     无论用户选哪个，文件都不会被删：它已经在个人文件库里。 */
  if (push && currentPath !== path && review.unsavedCount() > 0) {
    const n = review.unsavedCount();
    const ok = window.confirm(
      `还有 ${n} 个附件已经上传但没保存到错题。\n离开后它们会留在「资料与文件」里，不会丢失。确定离开？`
    );
    if (!ok) return false;
  }
  currentPath = path;

  if (push) history.pushState({ path }, '', path);

  document.querySelectorAll('.view').forEach((section) => {
    section.hidden = section.dataset.view !== route.key;
  });
  document.querySelectorAll('.nav-item').forEach((link) => {
    const on = link.dataset.route === route.key;
    link.classList.toggle('on', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  ui.$('#topbarTitle').textContent = route.title;
  document.title = `${route.title} · J-Magic`;
  window.scrollTo({ top: 0, behavior: 'auto' });

  const mod = MODULES[route.key];
  if (mod && typeof mod.enter === 'function') {
    Promise.resolve(mod.enter()).catch((err) => ui.toast(err.message, 'err'));
  }
}

function bootClock() {
  const tick = () => {
    ui.$('#clock').textContent = ui.clockText();
  };
  tick();
  setInterval(tick, 20000);
}

async function boot() {
  if (location.pathname === '/login') {
    showLogin();
    return;
  }

  if (location.pathname === '/reset') {
    showReset();
    return;
  }

  ui.$('#appView').hidden = false;

  let me;
  try {
    me = await api.get('/me');
  } catch (err) {
    if (err.status !== 401) {
      document.body.insertAdjacentHTML(
        'afterbegin',
        `<div style="padding:20px;font-size:13px;color:#e0847b;border-bottom:1px solid rgba(178,60,52,.4)">
           无法连接服务端：${ui.esc(err.message)}。请确认 <code>node server/server.js</code> 正在运行。
         </div>`
      );
    }
    return;
  }

  paintUser(me.user);

  [today, timer, library, words, review, stats, profile, publicLibrary, discussion, weekly, banner].forEach(
    (mod) => {
      if (mod && typeof mod.init === 'function') mod.init();
    }
  );
  banner.refresh();

  document.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-route]');
    if (!link) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    const href = link.getAttribute('href');
    if (!ROUTES[href]) return;
    e.preventDefault();
    activate(href, { push: true });
  });

  window.addEventListener('popstate', () => {
    activate(location.pathname, { push: false });
  });

  const doLogout = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* 即使请求失败也回到登录页 */
    }
    location.assign('/login');
  };
  for (const id of ['#logoutBtn', '#logoutBtn2']) {
    const btn = ui.$(id);
    if (btn) btn.addEventListener('click', doLogout);
  }

  ui.$('#exportBtn').addEventListener('click', (e) => {
    e.preventDefault();
    downloadExport();
  });

  // 账号页改昵称后，重画侧边栏
  window.addEventListener('shoushi:user', (e) => {
    if (e.detail) paintUser(e.detail);
  });

  activate(ROUTES[location.pathname] ? location.pathname : '/today', { push: false });
  bootClock();
}

boot();
