'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  statsPill: $('statsPill'),
  viewer: $('viewer'),
  preview: $('preview'),
  zoomOut: $('zoomOut'),
  zoomIn: $('zoomIn'),
  zoomLabel: $('zoomLabel'),
  footNote: $('footNote'),
  ocrBtn: $('ocrBtn'),
  pinBtn: $('pinBtn'),
  saveBtn: $('saveBtn'),
  copyBtn: $('copyBtn'),
  minimize: $('minimize'),
  close: $('close'),
};

const state = {
  width: 0,
  height: 0,
  fitMode: true,
  scale: 1,
};

function showToast(text) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 1400);
}

function applyZoom() {
  if (!state.width) return;
  if (state.fitMode) {
    els.preview.style.width = '';
    els.preview.style.maxWidth = '100%';
    els.zoomLabel.textContent = '适应宽度';
  } else {
    els.preview.style.maxWidth = 'none';
    els.preview.style.width = `${Math.max(80, Math.round(state.width * state.scale))}px`;
    els.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;
  }
}

window.longshotAPI.onData((data) => {
  state.width = Number(data.width) || 0;
  state.height = Number(data.height) || 0;
  const frames = Number(data.frames) || 0;
  if (data.dataURL) els.preview.src = data.dataURL;
  const parts = [`${state.width} × ${state.height} px`];
  if (frames > 0) parts.push(`${frames} 帧`);
  els.statsPill.textContent = parts.join(' · ');
  if (data.autoSavedPath) {
    els.footNote.textContent = `已复制并自动保存：${data.autoSavedPath}`;
    els.footNote.title = data.autoSavedPath;
  } else {
    els.footNote.textContent = '已自动复制到剪贴板，可直接 Ctrl + V 粘贴';
  }
  state.fitMode = true;
  state.scale = 1;
  applyZoom();
});

els.zoomLabel.addEventListener('click', () => {
  state.fitMode = !state.fitMode;
  if (!state.fitMode) state.scale = 1;
  applyZoom();
});
els.zoomIn.addEventListener('click', () => {
  if (state.fitMode) {
    const curW = els.preview.getBoundingClientRect().width || state.width;
    state.scale = Math.min(3, (curW / Math.max(1, state.width)) * 1.2);
    state.fitMode = false;
  } else {
    state.scale = Math.min(3, state.scale * 1.2);
  }
  applyZoom();
});
els.zoomOut.addEventListener('click', () => {
  if (state.fitMode) {
    const curW = els.preview.getBoundingClientRect().width || state.width;
    state.scale = Math.max(0.2, (curW / Math.max(1, state.width)) / 1.2);
    state.fitMode = false;
  } else {
    state.scale = Math.max(0.2, state.scale / 1.2);
  }
  applyZoom();
});

els.copyBtn.addEventListener('click', async () => {
  const res = await window.longshotAPI.copy();
  if (res && res.ok) showToast('长截图已复制到剪贴板');
});
els.saveBtn.addEventListener('click', async () => {
  const res = await window.longshotAPI.save();
  if (res && res.ok && !res.canceled) showToast(`已保存至 ${res.path}`);
});
els.pinBtn.addEventListener('click', async () => {
  const res = await window.longshotAPI.pin();
  if (res && res.ok) showToast('已贴到桌面');
});
els.ocrBtn.addEventListener('click', async () => {
  await window.longshotAPI.ocr();
});
els.minimize.addEventListener('click', () => window.longshotAPI.minimize());
els.close.addEventListener('click', () => window.longshotAPI.close());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    window.longshotAPI.close();
  } else if (event.ctrlKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    els.saveBtn.click();
  } else if (event.ctrlKey && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    els.copyBtn.click();
  }
});
