'use strict';

const img = document.getElementById('image');

window.pinAPI.onImage((payload) => {
  if (payload && payload.dataURL) img.src = payload.dataURL;
});

img.addEventListener('dblclick', () => window.pinAPI.close());

/* 拖动：由主进程轮询系统鼠标位置移动窗口，只改位置，不改尺寸 */
img.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  document.body.classList.add('dragging');
  window.pinAPI.startDrag();
  try { img.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
});
const endDrag = () => {
  document.body.classList.remove('dragging');
  window.pinAPI.endDrag();
};
img.addEventListener('pointerup', endDrag);
img.addEventListener('pointercancel', endDrag);
img.addEventListener('lostpointercapture', endDrag);

/* 滚轮围绕鼠标位置缩放 */
window.addEventListener('wheel', (event) => {
  event.preventDefault();
  const factor = Math.max(0.8, Math.min(1.25, Math.exp(-event.deltaY * 0.0015)));
  window.pinAPI.zoom(factor, event.screenX, event.screenY);
}, { passive: false });

/* 右键菜单 */
window.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  window.pinAPI.menu();
});

/* 快捷键 */
window.addEventListener('keydown', (event) => {
  const ctrl = event.ctrlKey || event.metaKey;
  if (event.key === 'Escape') {
    window.pinAPI.close();
    return;
  }
  if (!ctrl) return;
  const key = event.key.toLowerCase();
  if (key === 'c') { event.preventDefault(); window.pinAPI.copy(); }
  else if (key === 'x') { event.preventDefault(); window.pinAPI.cut(); }
  else if (key === 's') { event.preventDefault(); window.pinAPI.save(); }
  else if (key === 'o') { event.preventDefault(); window.pinAPI.ocr(); }
});
