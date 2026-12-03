import { api, uploadTo } from './api.js';
import { $, $$, esc, toast } from './ui.js';

let loaded = false;
let meId = null;

function avatarHtml(author) {
  if (!author || !author.publicAvatarUrl) return '';
  return `<img src="${esc(author.publicAvatarUrl)}" alt="${esc(author.name)}的公开头像" style="width:28px;height:28px;border-radius:50%;object-fit:cover;vertical-align:middle">`;
}

async function load() {
  const q = $('#plSearch') ? $('#plSearch').value.trim() : '';
  const category = $('#plCategory') ? $('#plCategory').value : 'all';
  const box = $('#plItems');
  if (!box) return;
  box.innerHTML = '<p class="tiny muted">正在加载…</p>';
  try {
    const data = await api.get(`/public-library?q=${encodeURIComponent(q)}&category=${encodeURIComponent(category)}`);
    $('#plTotal').textContent = `共 ${data.total} 份`;
    if (!data.items.length) {
      box.innerHTML = '<p class="tiny muted">没有匹配的公开资料。私有文件不会出现在搜索结果里。</p>';
      return;
    }
    box.innerHTML = data.items
      .map(
        (item) => `
        <article class="card" style="margin-bottom:10px">
          <div class="card-head">
            <h3 style="margin:0">${esc(item.title)}</h3>
            <span class="badge mute">${esc(item.category)} · ${item.downloads} 次下载</span>
          </div>
          <p class="tiny muted">${esc(item.summary || '（无简介）')}</p>
          <p class="tiny">上传者：${avatarHtml(item.uploader)} ${esc(item.uploader ? item.uploader.name : '未知')}${
            item.uploader && item.uploader.username ? ` · @${esc(item.uploader.username)}` : ''
          }</p>
          ${item.tags.length ? `<p class="tiny">标签：${item.tags.map((t) => esc(t)).join('、')}</p>` : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn sm" type="button" data-download="${esc(item.id)}">下载</button>
            <button class="btn sm ghost" type="button" data-report="${esc(item.id)}">举报</button>
            ${item.uploader && item.uploader.id === meId ? `<button class="btn sm ghost" type="button" data-remove="${esc(item.id)}">删除</button>` : ''}
          </div>
        </article>`
      )
      .join('');
    $$('[data-download]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const detail = await api.get(`/public-library/${btn.dataset.download}`);
          window.location.assign(detail.item.downloadUrl);
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
    $$('[data-report]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const reason = window.prompt('举报原因（至少 2 个字）：');
        if (!reason) return;
        try {
          await api.post(`/public-library/${btn.dataset.report}/report`, { reason });
          toast('已提交举报', 'ok');
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
    $$('[data-remove]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!window.confirm('删除后这份资料不再公开，下载链接立即失效。确定删除？')) return;
        try {
          await api.del(`/public-library/${btn.dataset.remove}`);
          toast('已删除', 'ok');
          await load();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
  } catch (err) {
    box.innerHTML = '<p class="tiny muted">加载失败。</p>';
    toast(err.message, 'err');
  }
}

async function upload() {
  const file = $('#plFile') && $('#plFile').files[0];
  if (!file) return toast('请先选择文件', 'err');
  const headers = {
    'X-Title': encodeURIComponent($('#plTitle').value.trim() || file.name),
    'X-Summary': encodeURIComponent($('#plSummary').value.trim()),
    'X-Category': encodeURIComponent($('#plCategory').value === 'all' ? 'other' : $('#plCategory').value),
    'X-Tags': encodeURIComponent($('#plTags').value.trim()),
    'X-Source': encodeURIComponent($('#plSource').value.trim())
  };
  try {
    await uploadTo('/public-library', file, headers);
    toast('已上传到公开资料库', 'ok');
    $('#plTitle').value = '';
    $('#plSummary').value = '';
    $('#plTags').value = '';
    $('#plSource').value = '';
    $('#plFile').value = '';
    await load();
  } catch (err) {
    toast(err.message, 'err');
  }
}

export function init() {
  if (loaded) return;
  loaded = true;
  const search = $('#plSearchBtn');
  if (search) search.addEventListener('click', load);
  const input = $('#plSearch');
  if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') load(); });
  const up = $('#plUploadBtn');
  if (up) up.addEventListener('click', upload);
}

export async function enter() {
  if (!loaded) init();
  const me = await api.get('/me');
  meId = me.user.id;
  await load();
}
