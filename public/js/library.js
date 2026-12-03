import { api, uploadFile } from './api.js';
import * as ui from './ui.js';

let files = [];
let usage = { used: 0, limit: 1, count: 0, fileLimit: Infinity };
let filter = 'all';
let busy = false;

const KIND_LABEL = { image: 'IMG', pdf: 'PDF', doc: 'DOC', text: 'TXT', other: 'BIN' };

function filtered() {
  if (filter === 'all') return files;
  return files.filter((f) => f.kind === filter);
}

function renderQuota() {
  const pct = Math.min(100, Math.round((usage.used / usage.limit) * 100));
  ui.$('#quotaText').textContent = `${usage.count} 个文件`;
  ui.$('#quotaLabel').textContent = `已用 ${ui.fmtBytes(usage.used)} / ${ui.fmtBytes(usage.limit)}`;
  // 用量极小时也留一条细线，避免看起来像「进度条坏了」
  ui.$('#quotaBar').style.width = usage.used > 0 ? `max(2px, ${pct}%)` : '0';
}

function renderGrid() {
  const host = ui.$('#fileGrid');
  const list = filtered();
  if (!list.length) {
    host.innerHTML = `<p class="empty-line">${files.length ? '这个分类下还没有文件。' : '还没有资料。上传第一份笔记或讲义。'}</p>`;
    return;
  }
  host.innerHTML = list
    .map((f) => {
      const canPreview = f.previewable;
      return `<article class="file-card" data-id="${f.id}">
        <div class="file-top">
          <span class="file-icon" aria-hidden="true">${KIND_LABEL[f.kind] || 'BIN'}</span>
          <div style="min-width:0">
            <div class="file-name">${ui.esc(f.name)}</div>
            <div class="file-meta">${ui.fmtBytes(f.size)} · ${ui.shortDay(f.createdAt ? new Date(f.createdAt).toISOString().slice(0, 10) : '')}
              ${canPreview ? '' : '<span class="file-flag">仅下载</span>'}
            </div>
          </div>
        </div>
        <div class="file-actions">
          ${canPreview ? '<button type="button" data-act="preview">预览</button>' : ''}
          <button type="button" data-act="download">下载</button>
          <button type="button" data-act="delete" class="del">删除</button>
        </div>
      </article>`;
    })
    .join('');
}

export function render() {
  renderQuota();
  renderGrid();
}

async function load() {
  const res = await api.get('/files');
  files = res.files;
  usage = res.usage;
}

async function preview(file) {
  const box = document.createElement('div');
  if (file.kind === 'image') {
    const img = document.createElement('img');
    img.src = file.viewUrl;
    img.alt = file.name;
    box.appendChild(img);
  } else if (file.kind === 'pdf') {
    const frame = document.createElement('iframe');
    frame.src = file.viewUrl;
    frame.title = `${file.name} 预览`;
    box.appendChild(frame);
  } else if (file.kind === 'text') {
    const pre = document.createElement('pre');
    pre.textContent = '正在读取…';
    box.appendChild(pre);
    try {
      const res = await fetch(file.viewUrl, { credentials: 'same-origin' });
      if (!res.ok) throw new Error('读取失败');
      const text = await res.text();
      pre.textContent = text.slice(0, 200000) || '（空文件）';
    } catch {
      pre.textContent = '这个文件暂时读不出来，请直接下载。';
    }
  } else {
    const p = document.createElement('p');
    p.className = 'dialog-text';
    p.textContent = 'Word 文件已保存在服务器上，可以下载后打开；当前版本不提供在线阅读。';
    box.appendChild(p);
    ui.openDialog({ title: file.name, content: box, narrow: true });
    return;
    return;
  }
  ui.openDialog({ title: file.name, content: box });
}

async function remove(file) {
  const ok = await ui.confirmDialog({
    title: '删除文件',
    message: `「${file.name}」会从服务器永久删除，无法恢复。`,
    confirmLabel: '删除',
    danger: true
  });
  if (!ok) return;
  try {
    const res = await api.del(`/files/${file.id}`);
    await load();
    render();
    /* v0.5：服务端说删干净了才说删干净了。
       「从列表消失」和「磁盘上没这个文件了」是两件事，不能混着报。 */
    if (res && res.ok === false) {
      ui.toast(res.message || '文件已从列表移除，但磁盘副本暂时无法删除，稍后会自动重试', 'warn', 8000);
    } else {
      ui.toast('文件已删除');
    }
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}

function uploadStatus(text, pct) {
  let host = ui.$('#uploadStatus');
  if (!host) {
    host = document.createElement('div');
    host.id = 'uploadStatus';
    host.innerHTML = '<p class="tiny" id="uploadLabel" style="margin-top:10px"></p><div class="progress"><i></i></div>';
    ui.$('#dropzone').after(host);
  }
  if (!text) {
    host.remove();
    return;
  }
  ui.$('#uploadLabel').textContent = text;
  host.querySelector('.progress i').style.width = `${pct || 0}%`;
}

async function addFiles(list) {
  const arr = Array.from(list || []);
  if (!arr.length || busy) return;
  busy = true;
  let ok = 0;
  try {
    for (let i = 0; i < arr.length; i += 1) {
      const file = arr[i];
      if (file.size > usage.fileLimit) {
        ui.toast(`「${file.name}」大小不符合服务端配置，已跳过`, 'err');
        continue;
      }
      uploadStatus(`正在上传 ${i + 1}/${arr.length}：${file.name}`, 0);
      try {
        await uploadFile(file, (pct) => uploadStatus(`正在上传 ${i + 1}/${arr.length}：${file.name}`, pct));
        ok += 1;
      } catch (err) {
        ui.toast(`「${file.name}」上传失败：${err.message}`, 'err');
      }
    }
  } finally {
    uploadStatus('');
    busy = false;
    ui.$('#fileInput').value = '';
    if (ok) {
      await load();
      render();
      ui.toast(`已上传 ${ok} 个文件`, 'ok');
    }
  }
}

export function init() {
  const zone = ui.$('#dropzone');
  const input = ui.$('#fileInput');

  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => addFiles(input.files));

  ['dragenter', 'dragover'].forEach((evt) =>
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.add('over');
    })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      if (evt === 'dragleave' && zone.contains(e.relatedTarget)) return;
      zone.classList.remove('over');
    })
  );
  zone.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files) addFiles(e.dataTransfer.files);
  });

  ui.$('#fileFilters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    filter = chip.dataset.type;
    ui.$$('#fileFilters .chip').forEach((c) => {
      c.classList.toggle('on', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    renderGrid();
  });

  ui.$('#fileGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const card = btn.closest('.file-card');
    const file = files.find((f) => f.id === card.dataset.id);
    if (!file) return;
    const act = btn.dataset.act;
    if (act === 'preview') preview(file);
    else if (act === 'download') window.location.assign(file.downloadUrl);
    else if (act === 'delete') remove(file);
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
