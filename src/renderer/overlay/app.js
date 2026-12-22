'use strict';

const api = window.overlayAPI;
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
const hint = document.getElementById('hint');
const sizeLabel = document.getElementById('size');
const toolbar = document.getElementById('toolbar');

let payload = null;
let img = null;
let scale = 1;
let selection = null;
let dragging = false;
let dragStart = null;

let activePointerId = null;

function toFileURL(filePath) {
  const raw = String(filePath || '');
  if (/^file:\/\//i.test(raw)) return raw;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    const parts = raw.replace(/^[/\\]+/, '').split(/[/\\]+/).map((s) => encodeURIComponent(s));
    return `file://${parts.join('/')}`;
  }
  const parts = raw
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map((s, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(s) ? s : encodeURIComponent(s)));
  return `file:///${parts.join('/')}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

api.onInit((data) => {
  selection = dragStart = null;
  dragging = false;
  payload = data;
  scale = data.width / window.innerWidth;
  canvas.width = data.width;
  canvas.height = data.height;
  img = new Image();
  img.onload = () => {
    draw();
    api.ready();
    hint.style.opacity = '1';
  };
  img.onerror = () => {
    api.ready();
    hint.textContent = '无法加载截图，按 Esc 退出';
  };
  img.src = data.fileURL || toFileURL(data.file);
});

function draw() {
  if (!img) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  if (!selection) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return;
  }

  const { x, y, w, h } = selection;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, canvas.width, canvas.height);
  ctx.rect(x, y, w, h);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
  ctx.fill('evenodd');
  ctx.restore();

  const line = Math.max(1.2, 1.6 * scale);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.lineWidth = line;
  ctx.strokeRect(x + line / 2, y + line / 2, Math.max(0, w - line), Math.max(0, h - line));

  const handle = Math.max(4, 3.5 * scale);
  ctx.fillStyle = '#ffffff';
  const corners = [
    [x, y], [x + w, y], [x, y + h], [x + w, y + h],
  ];
  for (const [cx, cy] of corners) {
    ctx.fillRect(cx - handle, cy - handle, handle * 2, handle * 2);
  }

  ctx.strokeStyle = 'rgba(59, 130, 246, 0.96)';
  ctx.lineWidth = Math.max(1, scale);
  ctx.strokeRect(x, y, w, h);
  layoutChrome();
}

function layoutChrome() {
  if (!selection) {
    hint.classList.remove('hidden');
    hint.style.opacity = '1';
    sizeLabel.classList.add('hidden');
    toolbar.classList.add('hidden');
    return;
  }
  hint.classList.add('hidden');
  const sx = selection.x / scale;
  const sy = selection.y / scale;
  const sw = selection.w / scale;
  const sh = selection.h / scale;
  sizeLabel.textContent = `${Math.round(sw)} × ${Math.round(sh)}`;
  sizeLabel.classList.remove('hidden');
  sizeLabel.style.left = `${clamp(sx, 6, window.innerWidth - 90)}px`;
  sizeLabel.style.top = `${Math.max(6, sy - 26)}px`;

  toolbar.classList.remove('hidden');
  const tbWidth = toolbar.offsetWidth || 240;
  const tbHeight = toolbar.offsetHeight || 38;
  let tx = sx + sw - tbWidth;
  let ty = sy + sh + 10;
  if (ty + tbHeight > window.innerHeight - 10) ty = sy - tbHeight - 10;
  if (ty < 10) ty = sy + 10;
  tx = clamp(tx, 10, window.innerWidth - tbWidth - 10);
  ty = clamp(ty, 8, window.innerHeight - tbHeight - 8);
  toolbar.style.left = `${tx}px`;
  toolbar.style.top = `${ty}px`;
}

function pointFromEvent(event) {
  return {
    x: clamp(event.clientX * scale, 0, canvas.width),
    y: clamp(event.clientY * scale, 0, canvas.height),
  };
}

function normalize(start, end) {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const w = Math.abs(end.x - start.x);
  const h = Math.abs(end.y - start.y);
  return { x, y, w, h };
}

window.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  if (event.target.closest('#toolbar')) return;
  if (!img || selection) return;
  dragging = true;
  dragStart = pointFromEvent(event);
  selection = { x: dragStart.x, y: dragStart.y, w: 0, h: 0 };
  hint.classList.add('hidden');
  sizeLabel.classList.add('hidden');
  toolbar.classList.add('hidden');
  activePointerId = event.pointerId;
  try { document.documentElement.setPointerCapture?.(event.pointerId); } catch (_) { /* ignore */ }
  draw();
});

window.addEventListener('pointermove', (event) => {
  if (!dragging || !dragStart) return;
  const current = pointFromEvent(event);
  selection = normalize(dragStart, current);
  draw();
});

function releaseDrag(cancel = false) {
  if (!dragging) return;
  dragging = false;
  if (activePointerId !== null) {
    try { document.documentElement.releasePointerCapture?.(activePointerId); } catch (_) { /* ignore */ }
    activePointerId = null;
  }
  if (cancel || !selection) {
    selection = null;
    dragStart = null;
    draw();
    return;
  }
  const min = 4 * scale;
  if (selection.w < min || selection.h < min) {
    selection = null;
    draw();
    return;
  }
  draw();
}

window.addEventListener('pointerup', () => releaseDrag(false));
window.addEventListener('pointercancel', () => releaseDrag(true));
window.addEventListener('blur', () => releaseDrag(true));

window.addEventListener('dblclick', (event) => {
  if (event.target.closest('#toolbar')) return;
  if (!selection) return;
  const { x, y } = pointFromEvent(event);
  if (x >= selection.x && x < selection.x + selection.w &&
      y >= selection.y && y < selection.y + selection.h) copy();
});

window.addEventListener('keydown', (event) => {
  const key = event.key.toLowerCase();
  if (key === 'escape') {
    event.preventDefault();
    api.cancel();
    return;
  }
  if (key === 'enter') {
    event.preventDefault();
    if (selection) copy();
    return;
  }
  if (event.ctrlKey && key === 's') {
    event.preventDefault();
    if (selection) save();
  }
});

window.addEventListener('contextmenu', (event) => event.preventDefault());

toolbar.addEventListener('pointerdown', (event) => event.stopPropagation());
toolbar.addEventListener('click', (event) => {
  const button = event.target.closest('[data-act]');
  if (!button) return;
  const act = button.dataset.act;
  if (act === 'copy') copy();
  else if (act === 'save') save();
  else if (act === 'cancel') api.cancel();
});

function exportSelection() {
  if (!selection || !img) return '';
  const { x, y, w, h } = selection;
  const crop = document.createElement('canvas');
  crop.width = Math.max(1, Math.round(w));
  crop.height = Math.max(1, Math.round(h));
  const cctx = crop.getContext('2d');
  cctx.drawImage(img, x, y, w, h, 0, 0, crop.width, crop.height);
  return crop.toDataURL('image/png');
}

function copy() {
  const dataURL = exportSelection();
  if (dataURL) api.copy(dataURL);
}

function save() {
  const dataURL = exportSelection();
  if (dataURL) api.save(dataURL);
}
