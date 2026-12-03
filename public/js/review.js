import { api, uploadFile } from './api.js';
import * as ui from './ui.js';

let mistakes = [];
let cat = 'all';
/* 已经上传、但还没挂到错题上的文件（选完即传，避免提交时再等一次网络） */
let pending = [];
let uploading = 0;

const MAX_ATTACH = 5;

/**
 * 有没有「已经上传但还没保存到错题」的附件（改善（2）P1-2）。
 *
 * 附件是选完即传，所以用户选完文件、没点「保存」就刷新或切走时，
 * 文件已经进了个人文件库，却没有任何错题引用。这里只负责**提示**：
 * 不自动删除（用户可能还想用这份文件），离开后它仍留在「资料与文件」里。
 */
export function unsavedCount() {
  return pending.length;
}

function hasUnsaved() {
  return pending.length > 0 || uploading > 0;
}

const KIND_ICON = { image: '图', pdf: 'PDF', doc: '文档', text: '文本', other: '文件' };

function sizeText(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function attachLinks(list) {
  if (!list || !list.length) return '';
  return `<div class="attach-list">${list
    .map(
      (f) => `<span class="attach-item">
        <span class="attach-kind">${ui.esc(KIND_ICON[f.kind] || '文件')}</span>
        <a class="link" href="${f.viewUrl}" target="_blank" rel="noopener">${ui.esc(f.name)}</a>
        <span class="tiny muted">${sizeText(f.size)}</span>
        <a class="attach-mini" href="${f.downloadUrl}" download>下载</a>
        <button class="attach-mini" type="button" data-act="detach" data-file="${ui.esc(f.id)}"
          aria-label="移除附件 ${ui.esc(f.name)}">移除</button>
      </span>`
    )
    .join('')}</div>`;
}

function renderPending() {
  const box = ui.$('#mistakePending');
  if (!box) return;
  const busy = uploading > 0;
  const items = pending
    .map(
      (f) => `<span class="attach-item">
        <span class="attach-kind">${ui.esc(KIND_ICON[f.kind] || '文件')}</span>
        <span>${ui.esc(f.name)}</span>
        <span class="tiny muted">${sizeText(f.size)}</span>
        <button class="attach-mini" type="button" data-act="drop-pending" data-file="${ui.esc(f.id)}"
          aria-label="取消附件 ${ui.esc(f.name)}">取消</button>
      </span>`
    )
    .join('');
  box.innerHTML = `${items}${busy ? '<span class="tiny muted">正在上传…</span>' : ''}`;
  box.hidden = !pending.length && !busy;
  const hint = ui.$('#mistakeFilesHint');
  if (hint) {
    hint.textContent =
      pending.length >= MAX_ATTACH
        ? `已选满 ${MAX_ATTACH} 个附件，要换就先取消一个`
        : `照片 / PDF / Word / 文本 / xlsx，最多 ${MAX_ATTACH} 个，算在账号存储配额里；没保存就离开时，附件仍会留在「资料与文件」`;
  }
}

export function render() {
  ui.$('#mistakeCount').textContent = `${mistakes.length} 题`;
  const list = cat === 'all' ? mistakes : mistakes.filter((m) => m.category === cat);
  const host = ui.$('#mistakeList');
  if (!list.length) {
    host.innerHTML = `<p class="empty-line">${
      mistakes.length ? '这个分类下还没有记录。' : '还没有错题记录。写下错因，比抄题更有用。'
    }</p>`;
    return;
  }
  host.innerHTML = list
    .map((m) => {
      const date = new Date(m.createdAt).toISOString().slice(5, 10).replace('-', '/');
      return `<article class="mistake-item" data-id="${m.id}">
        <div class="mi-head">
          <span class="mi-cat">${ui.esc(m.category)}</span>
          <span class="mi-date">${date}</span>
          <button class="mi-del" type="button" data-act="delete" aria-label="删除这条错题记录">删除</button>
        </div>
        <p class="mi-q">${ui.esc(m.question)}</p>
        ${m.cause ? `<p class="mi-cause">${ui.esc(m.cause)}</p>` : ''}
        ${attachLinks(m.attachments)}
      </article>`;
    })
    .join('');
}

async function load() {
  const res = await api.get('/mistakes');
  mistakes = res.mistakes;
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const room = MAX_ATTACH - pending.length;
  if (room <= 0) {
    ui.toast(`一条错题最多 ${MAX_ATTACH} 个附件`, 'err');
    return;
  }
  const picked = files.slice(0, room);
  if (files.length > room) ui.toast(`只添加了前 ${room} 个，最多 ${MAX_ATTACH} 个附件`, 'err');
  uploading += picked.length;
  renderPending();
  for (const file of picked) {
    try {
      const data = await uploadFile(file);
      pending.push(data.file);
    } catch (err) {
      ui.toast(`${file.name}：${err.message}`, 'err');
    } finally {
      uploading -= 1;
      renderPending();
    }
  }
}

async function dropPending(fileId) {
  pending = pending.filter((f) => f.id !== fileId);
  renderPending();
  /* 取消的附件不会挂到错题上，留在文件库里就是垃圾，直接删掉；
     删失败不打扰用户——文件仍然可以在「资料与文件」里手动删。 */
  try {
    await api.del(`/files/${encodeURIComponent(fileId)}`);
  } catch {
    /* 忽略 */
  }
}

export function init() {
  /* 刷新 / 关标签页前，若有已上传未保存的附件，让浏览器确认一次。
     注意：现代浏览器只显示自己的通用文案，这里设置 returnValue 只是为了触发拦截。 */
  window.addEventListener('beforeunload', (e) => {
    if (!hasUnsaved()) return;
    e.preventDefault();
    e.returnValue = '';
  });

  ui.$('#mistakeFiles').addEventListener('change', async (e) => {
    const input = e.target;
    await addFiles(input.files);
    input.value = '';
  });

  ui.$('#mistakePending').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act="drop-pending"]');
    if (!btn) return;
    btn.disabled = true;
    await dropPending(btn.dataset.file);
  });

  ui.$('#mistakeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const qEl = ui.$('#mistakeQuestion');
    const causeEl = ui.$('#mistakeCause');
    const question = qEl.value.trim();
    if (!question) {
      ui.toast('先写下题目或知识点摘要', 'err');
      qEl.focus();
      return;
    }
    if (uploading > 0) {
      ui.toast('附件还在上传，稍等一下', 'err');
      return;
    }
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      await api.post('/mistakes', {
        category: ui.$('#mistakeCat').value,
        question,
        cause: causeEl.value.trim(),
        fileIds: pending.map((f) => f.id)
      });
      qEl.value = '';
      causeEl.value = '';
      pending = [];
      renderPending();
      qEl.focus();
      await load();
      render();
    } catch (err) {
      ui.toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  ui.$('#mistakeFilters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    cat = chip.dataset.cat;
    ui.$$('#mistakeFilters .chip').forEach((c) => {
      c.classList.toggle('on', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    render();
  });

  ui.$('#mistakeList').addEventListener('click', async (e) => {
    const card = e.target.closest('.mistake-item');
    if (!card) return;
    const mistake = mistakes.find((m) => m.id === card.dataset.id);
    const detach = e.target.closest('button[data-act="detach"]');
    if (detach) {
      detach.disabled = true;
      try {
        await api.del(`/mistakes/${encodeURIComponent(card.dataset.id)}/files/${encodeURIComponent(detach.dataset.file)}`);
        await load();
        render();
        ui.toast('附件已移除');
      } catch (err) {
        ui.toast(err.message, 'err');
        detach.disabled = false;
      }
      return;
    }
    const btn = e.target.closest('button[data-act="delete"]');
    if (!btn) return;
    /* 带附件的错题会连附件一起删掉，先说清楚再动手 */
    const count = mistake && mistake.attachments ? mistake.attachments.length : 0;
    if (count && !window.confirm(`这条错题有 ${count} 个附件，删除后附件也会一起删掉，继续？`)) return;
    btn.disabled = true;
    try {
      const res = await api.del(`/mistakes/${encodeURIComponent(card.dataset.id)}`);
      await load();
      render();
      if (res && res.partial) {
        ui.toast('记录已删除，但有附件暂时没删掉，系统会继续重试', 'err');
      } else {
        ui.toast('记录已删除');
      }
    } catch (err) {
      ui.toast(err.message, 'err');
      btn.disabled = false;
    }
  });
}

export async function enter() {
  try {
    await load();
    render();
    renderPending();
  } catch (err) {
    ui.toast(err.message, 'err');
  }
}
