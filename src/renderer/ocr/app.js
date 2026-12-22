'use strict';

const $ = (id) => document.getElementById(id);

const els = {
  workspace: $('workspace'),
  inputPane: $('inputPane'),
  splitter: $('splitter'),
  dropZone: $('dropZone'),
  globalDrop: $('globalDrop'),
  previewWrap: $('previewWrap'),
  stage: $('stage'),
  preview: $('preview'),
  boxLayer: $('boxLayer'),
  zoomBadge: $('zoomBadge'),
  zoomLabel: $('zoomLabel'),
  zoomIn: $('zoomIn'),
  zoomOut: $('zoomOut'),
  fitBtn: $('fitBtn'),
  rotateBtn: $('rotateBtn'),
  statsPill: $('statsPill'),
  tabs: $('tabs'),
  result: $('result'),
  emptyState: $('emptyState'),
  emptyText: $('emptyText'),
  loadingOverlay: $('loadingOverlay'),
  tablePane: $('tablePane'),
  table: $('table'),
  tableMeta: $('tableMeta'),
  ignore: $('ignore'),
  copy: $('copy'),
  translate: $('translate'),
  copyTable: $('copyTable'),
  exportExcel: $('exportExcel'),
  exportCsv: $('exportCsv'),
  toggleBoxes: $('toggleBoxes'),
  retry: $('retry'),
  pinTop: $('pinTop'),
  minimize: $('minimize'),
  close: $('close'),
  choose: $('choose'),
  grab: $('grab'),
  pasteImg: $('pasteImg'),
};

const state = {
  dataURL: '',
  text: '',
  lines: [],
  ms: 0,
  error: '',
  tab: 'text',
  noWrap: false,
  loading: false,
  showBoxes: true,
  topmost: false,
  activeBox: -1,
  ocrReqId: 0,
  capturing: false,
  tableRows: null,
};

// ------------------------------------------------------------------ 文本处理（智能中英文断行合并）

const CJK_TAIL_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]$/;
const CJK_HEAD_RE = /^[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;

function smartUnwrap(text) {
  const rawLines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!rawLines.length) return '';
  let out = rawLines[0];
  for (let i = 1; i < rawLines.length; i += 1) {
    const next = rawLines[i];
    if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(next)) {
      out = out.slice(0, -1) + next;
    } else if (CJK_TAIL_RE.test(out) && CJK_HEAD_RE.test(next)) {
      out += next;
    } else {
      out += ' ' + next;
    }
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

function displayText() {
  if (!state.noWrap) return state.text;
  return smartUnwrap(state.text);
}

// ------------------------------------------------------------------ 渲染与状态同步

function hasContent() {
  if (state.tab === 'table') return !!els.table.querySelector('tr');
  return !!displayText().trim();
}

function refreshStats() {
  els.statsPill.classList.remove('loading', 'error');
  if (state.loading) {
    els.statsPill.textContent = '识别中…';
    els.statsPill.classList.add('loading');
    return;
  }
  if (state.error) {
    els.statsPill.textContent = '识别异常';
    els.statsPill.classList.add('error');
    return;
  }
  if (!state.dataURL) {
    els.statsPill.textContent = '拖入或粘贴图片';
    return;
  }
  const txt = displayText();
  const chars = txt.replace(/\s+/g, '').length;
  const lineCount = txt.trim() ? txt.split(/\r?\n/).filter((l) => l.trim()).length : 0;
  if (!chars) {
    els.statsPill.textContent = state.ms ? `未检测到文字 · ${state.ms}ms` : '未检测到文字';
    return;
  }
  const parts = [`${lineCount} 行`, `${chars} 字`];
  if (state.ms > 0) parts.push(`${state.ms}ms`);
  els.statsPill.textContent = parts.join(' · ');
}

function refreshEmpty() {
  const show = !state.loading && !hasContent();
  els.emptyState.hidden = !show;
  if (state.error) {
    els.emptyText.textContent = state.error;
  } else if (state.dataURL) {
    els.emptyText.textContent = state.tab === 'table'
      ? '未识别到有效表格内容，可尝试旋转图片或切换文字识别'
      : '图片中未检测到文字，可尝试旋转或重新识别';
  } else {
    els.emptyText.textContent = state.tab === 'table' ? 'OCR 表格识别结果' : 'OCR 文字识别结果';
  }
}

function refreshButtons() {
  const text = displayText().trim();
  const rows = els.table.querySelectorAll('tr');
  const hasTable = rows.length > 0;
  const isText = state.tab === 'text';
  const isTable = state.tab === 'table';

  els.ignore.hidden = !isText;
  els.tableMeta.hidden = !isTable || !hasTable;
  if (isTable && hasTable) {
    const colCount = rows[0] ? rows[0].querySelectorAll('td').length : 0;
    els.tableMeta.textContent = `${rows.length} 行 × ${colCount} 列 · 点击单元格可编辑`;
  }

  els.copy.hidden = !isText;
  els.translate.hidden = !isText;
  els.copyTable.hidden = !isTable;
  els.exportExcel.hidden = !isTable;
  els.exportCsv.hidden = !isTable;

  els.copy.disabled = !text || state.loading;
  els.translate.disabled = !text || state.loading;
  els.copyTable.disabled = !hasTable || state.loading;
  els.exportExcel.disabled = !hasTable || state.loading;
  els.exportCsv.disabled = !hasTable || state.loading;
  els.retry.classList.toggle('spinning', state.loading);
  els.retry.disabled = !state.dataURL || state.loading;
  els.choose.disabled = state.loading;
  els.grab.disabled = state.loading;
  els.pasteImg.disabled = state.loading;
  els.rotateBtn.disabled = !state.dataURL || state.loading;
  els.ignore.setAttribute('aria-checked', String(!!state.noWrap));
  els.toggleBoxes.classList.toggle('active', state.showBoxes);
  els.boxLayer.classList.toggle('hidden-boxes', !state.showBoxes);
}

function renderBoxes() {
  els.boxLayer.innerHTML = '';
  if (!state.lines.length || !els.preview.naturalWidth) return;
  const frag = document.createDocumentFragment();
  state.lines.forEach((line, index) => {
    const x = Number(line.x) || 0;
    const y = Number(line.y) || 0;
    const w = Number(line.w) || 0;
    const h = Number(line.h) || 0;
    if (w <= 0 || h <= 0) return;
    const div = document.createElement('div');
    div.className = `ocr-box${index === state.activeBox ? ' active' : ''}`;
    div.style.left = `${x}px`;
    div.style.top = `${y}px`;
    div.style.width = `${w}px`;
    div.style.height = `${h}px`;
    div.dataset.index = String(index);
    div.title = `${line.text || ''}\n点击定位文本 · 右键直接复制该行`;
    frag.appendChild(div);
  });
  els.boxLayer.appendChild(frag);
}

function render() {
  els.loadingOverlay.hidden = !state.loading;
  els.result.value = displayText();
  els.result.hidden = state.tab !== 'text';
  els.tablePane.hidden = state.tab !== 'table';
  els.previewWrap.hidden = !state.dataURL;
  els.dropZone.hidden = !!state.dataURL;
  if (state.dataURL && els.preview.getAttribute('src') !== state.dataURL) {
    els.preview.src = state.dataURL;
  }
  renderBoxes();
  refreshStats();
  refreshEmpty();
  refreshButtons();
}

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

// ------------------------------------------------------------------ 数据接入

function resetResult() {
  state.text = '';
  state.lines = [];
  state.ms = 0;
  state.error = '';
  state.activeBox = -1;
  state.noWrap = false;
  state.tableRows = null;
  els.ignore.classList.remove('on');
  els.ignore.setAttribute('aria-checked', 'false');
  els.table.innerHTML = '';
}

function applyData(data) {
  if (data && data.captureLoading) {
    // 仅响应当前在途的「屏幕截图」loading 推送，不递增 ocrReqId，避免把随后的 invoke 最终结果丢弃
    if (!state.capturing) return;
  } else {
    state.ocrReqId += 1;
  }
  const incomingURL = String(data.dataURL || '');
  const sameImage = incomingURL && incomingURL === state.dataURL;
  if (incomingURL) state.dataURL = incomingURL;
  state.loading = !!data.loading;
  if (!sameImage) resetResult();
  state.text = String(data.text || '');
  state.lines = Array.isArray(data.lines) ? data.lines : [];
  state.ms = Number(data.ms) || 0;
  state.error = data.error ? String(data.error) : '';
  state.activeBox = -1;
  state.tableRows = null;
  els.table.innerHTML = '';
  if (state.tab === 'table' && !state.loading) buildTable(false);
  render();
}

window.ocr.onData(applyData);

async function applyImage(dataURL) {
  state.ocrReqId += 1;
  state.dataURL = dataURL;
  state.loading = false;
  resetResult();
  render();
  await rerun();
}

async function rerun() {
  if (!state.dataURL || state.loading) return;
  const reqId = ++state.ocrReqId;
  state.loading = true;
  state.error = '';
  render();
  try {
    const res = await window.ocr.rerun(state.dataURL);
    if (reqId !== state.ocrReqId) return;
    if (res && res.ok) {
      state.text = String(res.text || '');
      state.lines = Array.isArray(res.lines) ? res.lines : [];
      state.ms = Number(res.ms) || 0;
      state.error = '';
      state.activeBox = -1;
      state.tableRows = null;
      els.table.innerHTML = '';
      if (state.tab === 'table') buildTable(false);
    } else if (res && res.error) {
      state.error = res.error;
      showToast(res.error);
    }
  } catch (err) {
    if (reqId !== state.ocrReqId) return;
    state.error = '识别失败';
    showToast('识别失败');
  }
  if (reqId !== state.ocrReqId) return;
  state.loading = false;
  render();
}

// ------------------------------------------------------------------ 图片缩放 / 平移 / 旋转

const view = {
  scale: 1,
  tx: 0,
  ty: 0,
  fit: 1,
  userZoomed: false,
  dragging: false,
  startX: 0,
  startY: 0,
  originX: 0,
  originY: 0,
};

function applyView() {
  els.stage.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
  els.zoomLabel.textContent = `${Math.round(view.scale * 100)}%`;
}

function clampView() {
  const wrap = els.previewWrap;
  const img = els.preview;
  if (!img.naturalWidth) return;
  const w = img.naturalWidth * view.scale;
  const h = img.naturalHeight * view.scale;
  const margin = 48;
  if (w <= wrap.clientWidth) view.tx = (wrap.clientWidth - w) / 2;
  else view.tx = Math.min(wrap.clientWidth - margin, Math.max(margin - w, view.tx));
  if (h <= wrap.clientHeight) view.ty = (wrap.clientHeight - h) / 2;
  else view.ty = Math.min(wrap.clientHeight - margin, Math.max(margin - h, view.ty));
}

function fitView() {
  const wrap = els.previewWrap;
  const img = els.preview;
  if (!wrap.clientWidth || !img.naturalWidth) return;
  const padX = 32;
  const padY = 64;
  const fit = Math.min(
    (wrap.clientWidth - padX) / img.naturalWidth,
    (wrap.clientHeight - padY) / img.naturalHeight,
    1,
  );
  view.fit = Math.max(0.05, fit || 1);
  view.scale = view.fit;
  view.tx = (wrap.clientWidth - img.naturalWidth * view.scale) / 2;
  view.ty = (wrap.clientHeight - img.naturalHeight * view.scale) / 2 - 12;
  view.userZoomed = false;
  clampView();
  applyView();
}

let zoomBadgeTimer = null;
function showZoomBadge() {
  els.zoomBadge.hidden = false;
  els.zoomBadge.textContent = `${Math.round(view.scale * 100)}%`;
  els.zoomBadge.classList.add('show');
  clearTimeout(zoomBadgeTimer);
  zoomBadgeTimer = setTimeout(() => els.zoomBadge.classList.remove('show'), 900);
}

function zoomAt(clientX, clientY, factor) {
  const rect = els.previewWrap.getBoundingClientRect();
  const cx = clientX - rect.left;
  const cy = clientY - rect.top;
  const next = Math.min(8, Math.max(0.05, view.scale * factor));
  if (Math.abs(next - view.scale) < 1e-6) return;
  view.tx = cx - (cx - view.tx) * (next / view.scale);
  view.ty = cy - (cy - view.ty) * (next / view.scale);
  view.scale = next;
  view.userZoomed = Math.abs(view.scale - view.fit) > 1e-6;
  clampView();
  applyView();
  showZoomBadge();
}

function zoomCenter(factor) {
  const rect = els.previewWrap.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

async function rotateImageCW() {
  if (!state.dataURL || !els.preview.naturalWidth || state.loading) return;
  const img = els.preview;
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalHeight;
  canvas.height = img.naturalWidth;
  const ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  const rotated = canvas.toDataURL('image/png');
  await applyImage(rotated);
}

els.preview.addEventListener('load', () => {
  fitView();
  renderBoxes();
});

els.previewWrap.addEventListener('wheel', (event) => {
  if (!state.dataURL) return;
  event.preventDefault();
  const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
  zoomAt(event.clientX, event.clientY, Math.min(1.25, Math.max(0.8, Math.exp(-delta * 0.0015))));
}, { passive: false });

els.previewWrap.addEventListener('mousedown', (event) => {
  if (!state.dataURL || event.button !== 0) return;
  if (event.target.closest('.canvas-tools') || event.target.closest('.ocr-box')) return;
  view.dragging = true;
  view.startX = event.clientX;
  view.startY = event.clientY;
  view.originX = view.tx;
  view.originY = view.ty;
  els.previewWrap.classList.add('grabbing');
  event.preventDefault();
});

window.addEventListener('mousemove', (event) => {
  if (!view.dragging) return;
  view.tx = view.originX + (event.clientX - view.startX);
  view.ty = view.originY + (event.clientY - view.startY);
  clampView();
  applyView();
});

window.addEventListener('mouseup', () => {
  if (!view.dragging) return;
  view.dragging = false;
  els.previewWrap.classList.remove('grabbing');
});

els.previewWrap.addEventListener('dblclick', (event) => {
  if (!state.dataURL || event.target.closest('.canvas-tools')) return;
  if (Math.abs(view.scale - 1) > 0.01) {
    const rect = els.previewWrap.getBoundingClientRect();
    const cx = event.clientX - rect.left;
    const cy = event.clientY - rect.top;
    view.tx = cx - (cx - view.tx) * (1 / view.scale);
    view.ty = cy - (cy - view.ty) * (1 / view.scale);
    view.scale = 1;
    view.userZoomed = Math.abs(view.fit - 1) > 1e-6;
    clampView();
    applyView();
    showZoomBadge();
  } else {
    fitView();
    showZoomBadge();
  }
});

// 点击图片上的识别框 -> 在右侧定位并高亮该行；右键 -> 直接复制该行
els.boxLayer.addEventListener('click', (event) => {
  const box = event.target.closest('.ocr-box');
  if (!box) return;
  event.stopPropagation();
  const idx = Number(box.dataset.index);
  const line = state.lines[idx];
  if (!line) return;
  state.activeBox = idx;
  for (const node of els.boxLayer.querySelectorAll('.ocr-box')) {
    node.classList.toggle('active', node === box);
  }
  const needle = String(line.text || '').trim();
  if (!needle) return;
  if (state.tab === 'text') {
    const pos = els.result.value.indexOf(needle);
    if (pos >= 0) {
      els.result.focus();
      els.result.setSelectionRange(pos, pos + needle.length);
    }
  } else {
    for (const td of els.table.querySelectorAll('td')) {
      if ((td.textContent || '').includes(needle)) {
        td.scrollIntoView({ block: 'nearest' });
        td.classList.add('flash');
        setTimeout(() => td.classList.remove('flash'), 900);
        break;
      }
    }
  }
});

els.boxLayer.addEventListener('contextmenu', async (event) => {
  const box = event.target.closest('.ocr-box');
  if (!box) return;
  event.preventDefault();
  event.stopPropagation();
  const line = state.lines[Number(box.dataset.index)];
  if (line && line.text) {
    await window.ocr.copy(line.text);
    showToast('已复制该行文本');
  }
});

els.zoomIn.addEventListener('click', () => zoomCenter(1.22));
els.zoomOut.addEventListener('click', () => zoomCenter(1 / 1.22));
els.fitBtn.addEventListener('click', () => { fitView(); showZoomBadge(); });
els.zoomLabel.addEventListener('click', () => {
  if (Math.abs(view.scale - 1) > 0.01) {
    const rect = els.previewWrap.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / view.scale);
  } else {
    fitView();
    showZoomBadge();
  }
});
els.rotateBtn.addEventListener('click', () => rotateImageCW());

// ------------------------------------------------------------------ 可拖拽分栏

let splitRatio = 0.48;
function clampSplitRatio(desired) {
  const rect = els.workspace.getBoundingClientRect();
  const w = Math.max(1, rect.width);
  const minLeft = 260;
  const minRight = 320;
  const maxRatio = Math.max(0.28, Math.min(0.72, (w - minRight - 4) / w));
  const minRatio = Math.min(maxRatio, Math.max(0.28, minLeft / w));
  return Math.min(maxRatio, Math.max(minRatio, desired));
}

let splitDragging = false;
els.splitter.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  splitDragging = true;
  els.splitter.classList.add('dragging');
  document.body.style.cursor = 'col-resize';
  event.preventDefault();
});
window.addEventListener('mousemove', (event) => {
  if (!splitDragging) return;
  const rect = els.workspace.getBoundingClientRect();
  splitRatio = clampSplitRatio((event.clientX - rect.left) / Math.max(1, rect.width));
  els.inputPane.style.flexBasis = `${(splitRatio * 100).toFixed(2)}%`;
  if (!view.userZoomed) fitView();
  else { clampView(); applyView(); }
});
window.addEventListener('mouseup', () => {
  if (!splitDragging) return;
  splitDragging = false;
  els.splitter.classList.remove('dragging');
  document.body.style.cursor = '';
});
els.splitter.addEventListener('dblclick', () => {
  splitRatio = clampSplitRatio(0.48);
  els.inputPane.style.flexBasis = `${(splitRatio * 100).toFixed(2)}%`;
  if (!view.userZoomed) fitView();
});

window.addEventListener('resize', () => {
  splitRatio = clampSplitRatio(splitRatio);
  els.inputPane.style.flexBasis = `${(splitRatio * 100).toFixed(2)}%`;
  if (!view.userZoomed) fitView();
});

// ------------------------------------------------------------------ 智能表格重建（中心对齐行聚类 + 区间投影列聚类）

function renderTableFromRows(rows) {
  els.table.innerHTML = '';
  if (!Array.isArray(rows) || !rows.length) return false;
  const frag = document.createDocumentFragment();
  rows.forEach((cells, rowIdx) => {
    const tr = document.createElement('tr');
    cells.forEach((value, colIdx) => {
      const td = document.createElement('td');
      td.contentEditable = 'true';
      td.spellcheck = false;
      td.dataset.row = String(rowIdx);
      td.dataset.col = String(colIdx);
      td.textContent = value;
      tr.appendChild(td);
    });
    frag.appendChild(tr);
  });
  els.table.appendChild(frag);
  return true;
}

function computeTableRowsFromLines() {
  const blocks = state.lines
    .map((line) => ({
      text: String(line.text || '').trim(),
      x: Number(line.x) || 0,
      y: Number(line.y) || 0,
      w: Number(line.w) || 0,
      h: Number(line.h) || 16,
    }))
    .filter((block) => block.text);
  if (!blocks.length) return [];

  const heights = blocks.map((b) => b.h).sort((a, b) => a - b);
  const lineH = Math.max(8, heights[Math.floor(heights.length / 2)] || 16);

  // 1) 按垂直中心聚成视觉行，避免同一行字号略不同被拆成两行
  const rows = [];
  for (const block of blocks.slice().sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x)) {
    const cy = block.y + block.h / 2;
    let row = rows.find((item) => Math.abs(item.cy - cy) <= Math.max(6, Math.min(item.h, block.h) * 0.58));
    if (!row) {
      row = { cy, h: block.h, cells: [] };
      rows.push(row);
    } else {
      row.cy = (row.cy * row.cells.length + cy) / (row.cells.length + 1);
      row.h = Math.max(row.h, block.h);
    }
    row.cells.push(block);
  }
  rows.sort((a, b) => a.cy - b.cy);

  // 2) 行内相邻词块合并为一个单元格（仅合并词间小缝隙，不吞并相邻列）
  for (const row of rows) {
    row.cells.sort((a, b) => a.x - b.x);
    const merged = [];
    for (const cell of row.cells) {
      const last = merged[merged.length - 1];
      if (last && cell.x - (last.x + last.w) < lineH * 0.72) {
        const joiner = (CJK_TAIL_RE.test(last.text) && CJK_HEAD_RE.test(cell.text)) ? '' : ' ';
        last.text += joiner + cell.text;
        last.w = Math.max(last.x + last.w, cell.x + cell.w) - last.x;
      } else {
        merged.push({ ...cell });
      }
    }
    row.cells = merged;
  }

  // 3) 水平区间投影聚类列：优先用多列行中的普通单元格定义列边界，避免跨列宽标题把多列粘连成一列
  const multiRows = rows.filter((r) => r.cells.length > 1);
  const sourceRows = multiRows.length ? multiRows : rows;
  const minX = Math.min(...rows.flatMap((r) => r.cells.map((c) => c.x)));
  const maxX = Math.max(...rows.flatMap((r) => r.cells.map((c) => c.x + Math.max(4, c.w))));
  const tableWidth = Math.max(1, maxX - minX);
  let seedCells = [];
  for (const row of sourceRows) {
    for (const cell of row.cells) {
      const w = Math.max(4, cell.w);
      seedCells.push({ left: cell.x, right: cell.x + w, width: w });
    }
  }
  if (multiRows.length) {
    const nonSpanning = seedCells.filter((s) => s.width <= tableWidth * 0.65);
    if (nonSpanning.length) seedCells = nonSpanning;
  }
  seedCells.sort((a, b) => a.left - b.left || a.right - b.right);
  const colGap = Math.max(6, lineH * 0.45);
  const columns = [];
  for (const span of seedCells) {
    const last = columns[columns.length - 1];
    if (last && span.left <= last.right + colGap) {
      last.right = Math.max(last.right, span.right);
      last.center = (last.left + last.right) / 2;
    } else {
      columns.push({ left: span.left, right: span.right, center: (span.left + span.right) / 2 });
    }
  }
  if (!columns.length) return [];

  // 4) 每格落入水平重叠最大（或左边界/中心最近）的列
  const out = [];
  for (const row of rows) {
    const cells = new Array(columns.length).fill('');
    for (const cell of row.cells) {
      const cLeft = cell.x;
      const cRight = cell.x + Math.max(4, cell.w);
      const cMid = (cLeft + cRight) / 2;
      const spansMultiple = columns.filter((col) => Math.min(cRight, col.right) - Math.max(cLeft, col.left) > 0).length > 1;
      let best = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < columns.length; i += 1) {
        const overlap = Math.max(0, Math.min(cRight, columns[i].right) - Math.max(cLeft, columns[i].left));
        const score = spansMultiple
          ? (overlap > 0 ? -Math.abs(columns[i].left - cLeft) : -1e6 - Math.abs(columns[i].left - cLeft))
          : (overlap > 0 ? overlap * 1000 - Math.abs(columns[i].center - cMid) : -Math.abs(columns[i].center - cMid));
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      }
      cells[best] = cells[best] ? `${cells[best]} ${cell.text}` : cell.text;
    }
    if (cells.some((v) => v)) out.push(cells);
  }
  return out;
}

function computeTableRowsFromText() {
  const rows = displayText().split(/\r?\n/).filter((line) => line.trim());
  if (!rows.length) return [];
  const parsed = rows.map((line) => {
    const cols = line.split(/\t| {2,}/).map((v) => v.trim()).filter(Boolean);
    return cols.length ? cols : [line];
  });
  const maxCols = Math.max(...parsed.map((r) => r.length));
  return parsed.map((cols) => Array.from({ length: maxCols }, (_, i) => cols[i] || ''));
}

function buildTable(shouldRender = true) {
  if (!state.tableRows || !state.tableRows.length) {
    const fromLines = computeTableRowsFromLines();
    state.tableRows = fromLines.length ? fromLines : computeTableRowsFromText();
  }
  renderTableFromRows(state.tableRows);
  if (shouldRender) render();
}

// ------------------------------------------------------------------ 交互事件

els.table.addEventListener('input', (event) => {
  const td = event.target.closest('td');
  if (!td || !state.tableRows) return;
  const r = Number(td.dataset.row);
  const c = Number(td.dataset.col);
  if (Number.isInteger(r) && Number.isInteger(c) && state.tableRows[r]) {
    state.tableRows[r][c] = td.textContent || '';
  }
});

els.tabs.addEventListener('click', (event) => {
  const button = event.target.closest('.tab');
  if (!button || button.dataset.tab === state.tab) return;
  state.tab = button.dataset.tab;
  for (const tab of els.tabs.querySelectorAll('.tab')) {
    const active = tab === button;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  if (state.tab === 'table' && !state.loading) buildTable(false);
  render();
});

els.result.addEventListener('input', () => {
  state.text = els.result.value;
  if (state.noWrap) {
    state.noWrap = false;
    els.ignore.classList.remove('on');
  }
  refreshStats();
  refreshEmpty();
  refreshButtons();
});

els.ignore.addEventListener('click', () => {
  state.noWrap = !state.noWrap;
  els.ignore.classList.toggle('on', state.noWrap);
  render();
});

els.toggleBoxes.addEventListener('click', () => {
  state.showBoxes = !state.showBoxes;
  els.toggleBoxes.classList.toggle('active', state.showBoxes);
  els.boxLayer.classList.toggle('hidden-boxes', !state.showBoxes);
});

els.retry.addEventListener('click', () => rerun());
els.minimize.addEventListener('click', () => window.ocr.minimize());
els.close.addEventListener('click', () => window.ocr.close());

els.pinTop.addEventListener('click', async () => {
  const res = await window.ocr.toggleTopmost();
  if (res && res.ok) {
    state.topmost = !!res.topmost;
    els.pinTop.classList.toggle('active', state.topmost);
    showToast(state.topmost ? '已开启窗口置顶' : '已取消窗口置顶');
  }
});

const copyResetTimers = new WeakMap();
function flashCopyButton(btn, label) {
  if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
  btn.innerHTML = `<svg class="ico" viewBox="0 0 20 20"><path d="m4.5 10.5 3.6 3.6 7.4-7.6" /></svg>${label}`;
  clearTimeout(copyResetTimers.get(btn));
  copyResetTimers.set(btn, setTimeout(() => {
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }, 1200));
}

els.copy.addEventListener('click', async () => {
  const text = displayText();
  if (!text.trim()) return;
  await window.ocr.copy(text);
  flashCopyButton(els.copy, '已复制');
  showToast('内容已复制到剪贴板');
});

els.translate.addEventListener('click', () => {
  const text = displayText();
  if (!text.trim()) return;
  window.ocr.translate(text);
});

function tableRows() {
  const rows = [];
  for (const tr of els.table.querySelectorAll('tr')) {
    rows.push([...tr.querySelectorAll('td')].map((td) => (td.textContent || '').trim()));
  }
  return rows;
}

els.copyTable.addEventListener('click', async () => {
  const rows = tableRows();
  if (!rows.length) return;
  await window.ocr.copy(rows.map((row) => row.join('\t')).join('\n'));
  flashCopyButton(els.copyTable, '已复制');
  showToast('表格已复制（可直接粘贴至 Excel）');
});

els.exportExcel.addEventListener('click', async () => {
  const rows = tableRows();
  if (!rows.length) return;
  const res = await window.ocr.exportExcel(rows);
  if (res && res.ok) showToast('已导出 Excel');
});

els.exportCsv.addEventListener('click', async () => {
  const rows = tableRows();
  if (!rows.length) return;
  const res = await window.ocr.exportCsv(rows);
  if (res && res.ok) showToast('已导出 CSV');
});

els.choose.addEventListener('click', async () => {
  if (state.loading) return;
  const picked = await window.ocr.chooseImage();
  if (picked && picked.ok && picked.dataURL) await applyImage(picked.dataURL);
});

els.pasteImg.addEventListener('click', async () => {
  if (state.loading) return;
  const res = await window.ocr.readClipboardImage();
  if (res && res.ok && res.dataURL) {
    await applyImage(res.dataURL);
  } else {
    showToast((res && res.error) || '剪贴板中没有图片');
  }
});

els.grab.addEventListener('click', async () => {
  if (state.loading || state.capturing) return;
  const reqId = ++state.ocrReqId;
  state.capturing = true;
  try {
    const res = await window.ocr.capture();
    state.capturing = false;
    if (reqId !== state.ocrReqId) return;
    if (!res) {
      if (state.loading) { state.loading = false; render(); }
      return;
    }
    if (!res.ok) {
      state.loading = false;
      if (!res.canceled) {
        state.error = res.error || '截图失败';
        showToast(state.error);
      }
      render();
      return;
    }
    if (res.handled) {
      state.loading = false;
      render();
      return;
    }
    state.dataURL = String(res.dataURL || state.dataURL);
    state.loading = false;
    resetResult();
    state.text = String(res.text || '');
    state.lines = Array.isArray(res.lines) ? res.lines : [];
    state.ms = Number(res.ms) || 0;
    if (state.tab === 'table') buildTable(false);
    render();
  } catch (err) {
    state.capturing = false;
    if (reqId !== state.ocrReqId) return;
    state.loading = false;
    state.error = '截图识别失败';
    showToast(state.error);
    render();
  }
});

// 全窗口拖放图片支持（即使已有图片也可以直接拖新图替换）
function readFile(file) {
  if (state.loading) return;
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result !== 'string') return;
    const raw = reader.result;
    const isBmp = /^data:image\/(?:x-ms-bmp|x-bmp|bmp);/i.test(raw) || /\.bmp$/i.test(file.name || '');
    if (!isBmp) {
      applyImage(raw);
      return;
    }
    const normalized = raw.replace(/^data:image\/(?:x-ms-bmp|x-bmp);/i, 'data:image/bmp;');
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        applyImage(canvas.toDataURL('image/png'));
      } catch (_) {
        applyImage(normalized);
      }
    };
    img.onerror = () => applyImage(normalized);
    img.src = normalized;
  };
  reader.readAsDataURL(file);
}

let dragDepth = 0;
document.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  els.globalDrop.hidden = false;
  els.dropZone.classList.add('drag');
});
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    els.globalDrop.hidden = true;
    els.dropZone.classList.remove('drag');
  }
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  els.globalDrop.hidden = true;
  els.dropZone.classList.remove('drag');
  const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
  if (file && (/^image\//.test(file.type) || /\.(png|jpe?g|webp|bmp)$/i.test(file.name))) {
    readFile(file);
  }
});

document.addEventListener('paste', (event) => {
  const items = event.clipboardData && event.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        event.preventDefault();
        readFile(file);
        return;
      }
    }
  }
});

// 快捷键：Esc 关闭、Ctrl+R 重新识别、Ctrl+0 自适应、Ctrl+=/- 缩放
document.addEventListener('keydown', (event) => {
  const key = event.key;
  if (key === 'Escape') {
    event.preventDefault();
    window.ocr.close();
    return;
  }
  if (event.ctrlKey && !event.altKey) {
    const lower = key.toLowerCase();
    if (lower === 'r') {
      event.preventDefault();
      if (!state.loading) rerun();
    } else if (key === '0' && state.dataURL) {
      event.preventDefault();
      fitView();
      showZoomBadge();
    } else if ((key === '=' || key === '+') && state.dataURL) {
      event.preventDefault();
      zoomCenter(1.22);
    } else if (key === '-' && state.dataURL) {
      event.preventDefault();
      zoomCenter(1 / 1.22);
    }
  }
});

render();
