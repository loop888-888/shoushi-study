import { api } from './api.js';
import { $, $$, esc, toast } from './ui.js';

let loaded = false;
let categories = [];
let currentPost = null;

function avatarHtml(author) {
  if (!author || !author.publicAvatarUrl) return '';
  return `<img src="${esc(author.publicAvatarUrl)}" alt="${esc(author.name)}的公开头像" style="width:26px;height:26px;border-radius:50%;object-fit:cover;vertical-align:middle">`;
}

async function load() {
  const box = $('#discItems');
  if (!box) return;
  box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get('/discussion');
    categories = data.categories || [];
    const select = $('#dpCategory');
    if (select) {
      const keep = select.value;
      select.innerHTML = categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      if (keep) select.value = keep;
    }
    const cats = $('#discCats');
    if (cats) {
      cats.innerHTML = `<button class="chip on" type="button" data-cat="all">全部</button>` +
        categories.map((c) => `<button class="chip" type="button" data-cat="${esc(c.id)}">${esc(c.name)}</button>`).join('');
      $$('[data-cat]', cats).forEach((btn) => {
        btn.addEventListener('click', () => {
          $$('[data-cat]', cats).forEach((b) => b.classList.remove('on'));
          btn.classList.add('on');
          loadPosts(btn.dataset.cat);
        });
      });
    }
    $('#discTotal').textContent = `共 ${data.total} 帖`;
    await loadPosts('all', data.posts);
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

async function loadPosts(category, preset) {
  const box = $('#discItems');
  try {
    const data = preset || (await api.get(`/discussion?category=${encodeURIComponent(category)}`));
    if (!data.posts.length) {
      box.innerHTML = '<p class="tiny muted">还没有帖子。发第一帖吧。</p>';
      return;
    }
    box.innerHTML = data.posts
      .map(
        (p) => `
        <article class="card" style="margin-bottom:10px">
          <div class="card-head">
            <h3 style="margin:0"><button class="link" type="button" data-post="${esc(p.id)}">${esc(p.title)}</button></h3>
            <span class="badge mute">${p.replyCount} 回复</span>
          </div>
          <p class="tiny muted">${avatarHtml(p.author)} ${esc(p.author ? p.author.name : '未知')} · ${esc(p.createdAt)}</p>
          <p class="tiny">${esc(p.excerpt)}</p>
        </article>`
      )
      .join('');
    $$('[data-post]', box).forEach((btn) => btn.addEventListener('click', () => openPost(btn.dataset.post)));
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function openPost(id) {
  try {
    const data = await api.get(`/discussion/posts/${encodeURIComponent(id)}`);
    currentPost = id;
    const detail = $('#discussionDetail');
    detail.hidden = false;
    $('#ddTitle').textContent = data.post.title;
    $('#ddBody').textContent = data.post.body;
    $('#ddBody').style.whiteSpace = 'pre-wrap';
    $('#ddReplies').innerHTML = data.replies.length
      ? data.replies
          .map(
            (r) => `<div class="card" style="margin-bottom:8px">
              <p class="tiny muted">${avatarHtml(r.author)} ${esc(r.author ? r.author.name : '未知')} · ${esc(r.createdAt)}</p>
              <p class="disc-body" style="white-space:pre-wrap">${esc(r.body)}</p>
              <button class="btn sm ghost" type="button" data-report-reply="${esc(r.id)}">举报</button>
            </div>`
          )
          .join('')
      : '<p class="tiny muted">还没有回复。</p>';
    $$('[data-report-reply]', $('#ddReplies')).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const reason = window.prompt('举报原因（至少 2 个字）：');
        if (!reason) return;
        try {
          await api.post(`/discussion/replies/${btn.dataset.reportReply}/report`, { reason });
          toast('已提交举报', 'ok');
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
    detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function createPost() {
  try {
    const result = await api.post('/discussion/posts', {
      title: $('#dpTitle').value.trim(),
      categoryId: $('#dpCategory').value || 'cat-general',
      body: $('#dpBody').value
    });
    $('#dpTitle').value = '';
    $('#dpBody').value = '';
    toast('已发布', 'ok');
    await load();
    await openPost(result.id);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function createReply() {
  if (!currentPost) return toast('请先打开一个帖子', 'err');
  try {
    await api.post(`/discussion/posts/${encodeURIComponent(currentPost)}/replies`, { body: $('#drBody').value });
    $('#drBody').value = '';
    toast('已回复', 'ok');
    await openPost(currentPost);
  } catch (err) {
    toast(err.message, 'err');
  }
}

export function init() {
  if (loaded) return;
  loaded = true;
  $('#dpSubmit').addEventListener('click', createPost);
  $('#drSubmit').addEventListener('click', createReply);
}

export async function enter() {
  if (!loaded) init();
  await load();
  /* 管理处理台的「打开目标」会带 ?post=id，进来后直接展开对应帖子。 */
  const post = new URLSearchParams(location.search).get('post');
  if (post) await openPost(post);
}
