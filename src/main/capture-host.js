'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
} = require('electron');
const { screenshotTempDir, rapidOcrDir } = require('./paths');
const { NativeOverlay } = require('./native-overlay');


function longshotPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'longshot.exe')
    : path.join(app.getAppPath(), 'native', 'longshot', 'longshot.exe');
}

function pinWindowPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'pin-window.exe')
    : path.join(app.getAppPath(), 'native', 'pin-window', 'pin-window.exe');
}


function loadBmpImage(file) {
  try {
    const raw = Buffer.isBuffer(file) ? file : fs.readFileSync(file);
    if (raw.length < 54 || raw.toString('ascii', 0, 2) !== 'BM') return null;
    const offset = raw.readUInt32LE(10);
    const width = raw.readInt32LE(18);
    const height = Math.abs(raw.readInt32LE(22));
    const depth = raw.readUInt16LE(28);
    const compression = raw.readUInt32LE(30);
    const stride = Math.ceil(width * depth / 32) * 4;
    if (width <= 0 || !height || ![24, 32].includes(depth) || ![0, 3].includes(compression) || offset + stride * height > raw.length) return null;
    const bottomUp = raw.readInt32LE(22) > 0;
    let preserveAlpha = false;
    if (depth === 32) {
      for (let y = 0; y < height && !preserveAlpha; y++) {
        const row = offset + y * stride;
        for (let x = 0; x < width; x++) {
          if (raw[row + x * 4 + 3] !== 0) { preserveAlpha = true; break; }
        }
      }
    }
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const row = offset + (bottomUp ? height - 1 - y : y) * stride;
      for (let x = 0; x < width; x++) {
        const src = row + x * (depth / 8);
        const dest = (y * width + x) * 4;
        pixels[dest] = raw[src];
        pixels[dest + 1] = raw[src + 1];
        pixels[dest + 2] = raw[src + 2];
        pixels[dest + 3] = preserveAlpha ? raw[src + 3] : 255;
      }
    }
    return nativeImage.createFromBitmap(pixels, { width, height });
  } catch (_) {
    return null;
  }
}



function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function expandCaptureTemplate(template, now = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return String(template || 'QiDian_%Y%m%d_%H%M%S')
    .replace(/%Y/g, String(now.getFullYear()))
    .replace(/%m/g, pad(now.getMonth() + 1))
    .replace(/%d/g, pad(now.getDate()))
    .replace(/%H/g, pad(now.getHours()))
    .replace(/%M/g, pad(now.getMinutes()))
    .replace(/%S/g, pad(now.getSeconds()))
    .replace(/%s/g, String(now.getTime()))
    .replace(/[<>:"/\\|?*]/g, '_');
}

/** 同名文件已在（同一秒多次截图）时追加 _1、_2…，不覆盖已有截图 */
function uniqueFilePath(file) {
  const ext = path.extname(file);
  const base = file.slice(0, file.length - ext.length);
  let candidate = file;
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${base}_${index}${ext}`;
    index += 1;
  }
  return candidate;
}

function parseDataURL(dataURL) {
  const match = /^data:image\/(png|jpeg|jpg|webp|bmp|x-ms-bmp|x-bmp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataURL || ''));
  if (!match) throw new Error('无效的图片数据');
  const mime = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], 'base64');
  const image = (/bmp/.test(mime) && loadBmpImage(buffer)) || nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) throw new Error('图片解析失败');
  return image;
}

function writeTempPng(prefix, buffer) {
  fs.mkdirSync(screenshotTempDir(), { recursive: true });
  const file = path.join(screenshotTempDir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
  fs.writeFileSync(file, buffer);
  return file;
}

function safeCell(value) {
  const text = String(value ?? '');
  return /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
}

function cleanOcrLine(line) {
  let text = String(line || '').replace(/[\u00a0\u3000]/g, ' ');
  let prev;
  do {
    prev = text;
    text = text.replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1');
  } while (text !== prev);
  // 只修字形相近的固定误识别；不要动正常句式（例如"应用程序打不开"不能被改写）
  text = text.replace(/应用裎序/g, '应用程序');
  return text
    .replace(/\s+([，。！？；：、）】》」』])/g, '$1')
    .replace(/([（【《「『，。！？；：、])\s+/g, '$1')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function filterOcrNoise(lines, imageSize = {}) {
  const kept = [];
  let removed = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = cleanOcrLine(line && line.text);
    if (!text) continue;
    // OCR 经常把图标/箭头/复选框识别成单个符号，这类结果直接丢弃
    if (/^[\uFFFD\u25A1\u25A0-\u25FF\u2600-\u27BF]+$/u.test(text)) {
      removed += 1;
      continue;
    }
    const w = Number(line.w) || 0;
    const h = Number(line.h) || 0;
    kept.push({
      ...line,
      text,
      x: Number(line.x) || 0,
      y: Number(line.y) || 0,
      w,
      h,
    });
  }
  return { lines: kept, removed };
}

/**
 * 按 OCR 行框还原版面：
 * - 垂直中心相近的行合并为同一视觉行，并严格按垂直位置排序
 * - 同一行内按字高自适应判断列间距（避免宽图吞列、窄图误分列）
 * - 多行文章里明显大于行距的垂直间隔自动保留段落空行
 */
function formatOcrLayout(lines) {
  const items = (Array.isArray(lines) ? lines : [])
    .map((line) => ({
      text: cleanOcrLine(line && line.text),
      x: Number(line && line.x) || 0,
      y: Number(line && line.y) || 0,
      w: Number(line && line.w) || 0,
      h: Number(line && line.h) || 0,
    }))
    .filter((line) => line.text);
  if (!items.length) return '';
  if (items.length === 1) return items[0].text;

  const validHeights = items.map((l) => l.h).filter((h) => h > 0).sort((a, b) => a - b);
  const medH = validHeights.length ? validHeights[Math.floor(validHeights.length / 2)] : 18;

  const rows = [];
  const sorted = items.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  for (const item of sorted) {
    const ih = Math.max(1, item.h || medH);
    const center = item.y + ih / 2;
    let row = null;
    for (const candidate of rows) {
      const tolerance = Math.max(7, Math.min(Math.max(1, candidate.h), ih) * 0.65);
      if (Math.abs(candidate.center - center) <= tolerance) {
        row = candidate;
        break;
      }
    }
    if (!row) {
      row = { center, top: item.y, bottom: item.y + ih, h: ih, items: [] };
      rows.push(row);
    } else {
      row.center = (row.center * row.items.length + center) / (row.items.length + 1);
      row.top = Math.min(row.top, item.y);
      row.bottom = Math.max(row.bottom, item.y + ih);
      row.h = Math.max(row.h, ih);
    }
    row.items.push(item);
  }

  rows.sort((a, b) => a.center - b.center);

  const output = [];
  let prevRow = null;
  for (const row of rows) {
    const ordered = row.items.slice().sort((a, b) => a.x - b.x);
    const gapThreshold = Math.max(18, Math.min(88, Math.max(medH, row.h) * 1.9));
    let line = ordered[0].text;
    let previous = ordered[0];
    for (let i = 1; i < ordered.length; i += 1) {
      const item = ordered[i];
      const gap = item.x - (previous.x + previous.w);
      let separator = ' ';
      if (gap > gapThreshold) separator = '\t';
      else if (/[\u3400-\u9fff，。！？；：、）】》」』]$/.test(previous.text) && /^[\u3400-\u9fff（【《「『]/.test(item.text)) separator = '';
      line += `${separator}${item.text}`;
      previous = item;
    }
    if (line.trim()) {
      if (prevRow && rows.length >= 3) {
        const vGap = row.top - prevRow.bottom;
        if (vGap > Math.max(18, medH * 1.35)) output.push('');
      }
      output.push(line);
      prevRow = row;
    }
  }
  return output.join('\n');
}

function scoreText(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  const digits = (s.match(/[0-9]/g) || []).length;
  const bad = (s.match(/[\ufffd\u25a1]/g) || []).length;
  return cjk * 3 + latin * 1.2 + digits * 0.8 - bad * 8;
}

function hasCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

function otsuThreshold(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

function percentile(hist, total, ratio) {
  let acc = 0;
  const target = total * ratio;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

function lineVerticalMatch(a, b) {
  const ac = (a.y || 0) + (a.h || 0) / 2;
  const bc = (b.y || 0) + (b.h || 0) / 2;
  const tolerance = Math.max(10, Math.min(a.h || 20, b.h || 20) * 0.8);
  if (Math.abs(ac - bc) > tolerance) return false;
  const left = Math.max(a.x || 0, b.x || 0);
  const right = Math.min((a.x || 0) + (a.w || 0), (b.x || 0) + (b.w || 0));
  return right - left > Math.min(a.w || 1, b.w || 1) * 0.15;
}

function mergeOcr(base, englishCandidates) {
  const baseLines = Array.isArray(base.lines) ? base.lines : [];
  const candidates = (Array.isArray(englishCandidates) ? englishCandidates : [englishCandidates])
    .filter((item) => item && item.ok && Array.isArray(item.lines) && item.lines.length);
  const primary = candidates[0] || null;
  if (!baseLines.length) {
    if (!primary) return { text: '', lines: [], langs: [] };
    const lines = primary.lines.map((l) => ({ ...l, text: cleanOcrLine(l.text) }));
    return { text: formatOcrLayout(lines), lines, langs: [primary.lang].filter(Boolean) };
  }
  if (!candidates.length) {
    const lines = baseLines.map((l) => ({ ...l, text: cleanOcrLine(l.text) }));
    return { text: formatOcrLayout(lines), lines, langs: [base.lang].filter(Boolean) };
  }
  const baseHasCjk = baseLines.some((l) => hasCjk(l.text));
  if (!baseHasCjk && primary && scoreText(primary.text) > scoreText(base.text) * 1.1) {
    const lines = primary.lines.map((l) => ({ ...l, text: cleanOcrLine(l.text) }));
    return { text: formatOcrLayout(lines), lines, langs: [primary.lang].filter(Boolean) };
  }
  const usedLangs = new Set([base.lang].filter(Boolean));
  const lines = baseLines.map((line) => {
    const baseText = cleanOcrLine(line.text);
    if (hasCjk(baseText)) return { ...line, text: baseText };
    const baseAlnum = (baseText.match(/[A-Za-z0-9]/g) || []).length;
    for (const candidate of candidates) {
      const match = candidate.lines.find((item) => lineVerticalMatch(line, item));
      if (!match) continue;
      const enText = cleanOcrLine(match.text);
      if (!enText) continue;
      const enAlnum = (enText.match(/[A-Za-z0-9]/g) || []).length;
      if (baseAlnum === 0 || enAlnum >= Math.max(1, Math.round(baseAlnum * 0.7))) {
        if (candidate.lang) usedLangs.add(candidate.lang);
        return { ...line, text: enText };
      }
    }
    return { ...line, text: baseText };
  });
  return {
    text: formatOcrLayout(lines),
    lines,
    langs: [...usedLangs],
  };
}

class CaptureHost {
  constructor({ onCaptureFinished, nativeOverlay = true, nativePin = true, settings = null, onPinsChanged = null, fallbackCapture = null, isScreenshotSender = null } = {}) {
    this.onCaptureFinished = onCaptureFinished;
    this.settings = settings;
    this.onPinsChanged = onPinsChanged;
    this.isScreenshotSender = typeof isScreenshotSender === 'function' ? isScreenshotSender : null;
    this.pins = new Map();
    this.seq = 0;
    this.pinIpcRegistered = false;
    this.capturing = false;
    this.ocrWebWin = null;
    this.ocrSessionId = 0;
    this.longshotWin = null;
    this.longshotState = null;
    this.nativeOverlay = nativeOverlay ? new NativeOverlay() : null;
    this.nativePin = nativePin;
    this.fallbackCapture = fallbackCapture;
    this.rapidProcess = null;
    this.rapidReady = false;
    this.rapidInit = null;
    this.rapidBuffer = '';
    this.rapidQueue = [];
    this.rapidInflight = null;
  }

  /** 预热抓屏后端（主进程启动后调用一次），失败不影响正常使用 */
  warmCapture() {
    if (this.warmDone) return Promise.resolve({ ok: true, skipped: true });
    this.warmDone = true;
    if (!this.nativeOverlay || typeof this.nativeOverlay.warm !== 'function') {
      return Promise.resolve({ ok: false, skipped: true });
    }
    return this.nativeOverlay.warm();
  }

  register() {
    const safe = (fn, guard = null) => async (event, ...args) => {
      try {
        if (guard && !guard(event)) return { ok: false, error: '无权调用该接口' };
        return await fn(event, ...args);
      } catch (err) {
        console.error('[screenshot]', err.message);
        return { ok: false, error: err.message };
      }
    };
    const isScreenshot = (event) => !!(this.isScreenshotSender && this.isScreenshotSender(event));
    const isOcr = (event) => !!(this.ocrWebWin && !this.ocrWebWin.isDestroyed() && event.sender === this.ocrWebWin.webContents);
    const isLongshot = (event) => !!(this.longshotWin && !this.longshotWin.isDestroyed() && event.sender === this.longshotWin.webContents);

    ipcMain.handle('screenshot:begin', safe((event) => this.begin(event), isScreenshot));
    ipcMain.handle('screenshot:copy', safe((event, dataURL) => this.copy(dataURL), isScreenshot));
    ipcMain.handle('screenshot:save', safe((event, dataURL) => this.save(event, dataURL), isScreenshot));
    ipcMain.handle('screenshot:pin', safe((event, dataURL, bounds) => this.pin(dataURL, bounds), isScreenshot));
    ipcMain.handle('screenshot:ocr', safe((event, dataURL) => this.ocrDataURL(dataURL), isScreenshot));
    ipcMain.handle('screenshot:ocr-window', safe((event, dataURL) => this.ocrToNativeWindow(dataURL), isScreenshot));
    ipcMain.handle('screenshot:choose-image', safe((event) => this.chooseImage(event), isScreenshot));
    ipcMain.handle('screenshot:ocr-file', safe((event, file) => this.ocrFile(file), isScreenshot));
    ipcMain.handle('ocr:copy', safe((event, text) => {
      clipboard.writeText(String(text || ''));
      return { ok: true };
    }, isOcr));
    ipcMain.handle('ocr:close', safe((event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.close();
      return { ok: true };
    }, isOcr));
    ipcMain.handle('ocr:minimize', safe((event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.minimize();
      return { ok: true };
    }, isOcr));
    ipcMain.handle('ocr:toggle-topmost', safe((event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return { ok: false };
      const next = !win.isAlwaysOnTop();
      win.setAlwaysOnTop(next, 'floating');
      return { ok: true, topmost: next };
    }, isOcr));
    ipcMain.handle('ocr:read-clipboard-image', safe(() => {
      const image = clipboard.readImage();
      if (!image || image.isEmpty()) return { ok: false, empty: true, error: '剪贴板中没有图片' };
      return { ok: true, dataURL: image.toDataURL() };
    }, isOcr));
    ipcMain.handle('longshot:copy', safe(() => {
      if (!this.longshotState || !this.longshotState.dataURL) return { ok: false, error: '没有可复制的长截图' };
      return this.copy(this.longshotState.dataURL);
    }, isLongshot));
    ipcMain.handle('longshot:save', safe(async (event) => {
      if (!this.longshotState || !this.longshotState.dataURL) return { ok: false, error: '没有可保存的长截图' };
      return this.save(event, this.longshotState.dataURL);
    }, isLongshot));
    ipcMain.handle('longshot:pin', safe(() => {
      if (!this.longshotState || !this.longshotState.dataURL) return { ok: false, error: '没有可贴图的长截图' };
      const st = this.longshotState;
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const wa = display.workArea;
      const maxH = Math.max(200, Math.round(wa.height * 0.82));
      const maxW = Math.max(200, Math.round(wa.width * 0.72));
      const ratio = Math.min(1, maxW / Math.max(1, st.width), maxH / Math.max(1, st.height));
      const w = Math.max(120, Math.round(st.width * ratio));
      const h = Math.max(80, Math.round(st.height * ratio));
      const bounds = {
        x: Math.round(wa.x + (wa.width - w) / 2),
        y: Math.round(wa.y + (wa.height - h) / 2),
        width: w,
        height: h,
      };
      return this.pin(st.dataURL, bounds);
    }, isLongshot));
    ipcMain.handle('longshot:ocr', safe(async () => {
      if (!this.longshotState || !this.longshotState.dataURL) return { ok: false, error: '没有可识别的长截图' };
      return this.ocrToNativeWindow(this.longshotState.dataURL);
    }, isLongshot));
    ipcMain.handle('longshot:minimize', safe((event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.minimize();
      return { ok: true };
    }, isLongshot));
    ipcMain.handle('longshot:close', safe((event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.close();
      return { ok: true };
    }, isLongshot));
    ipcMain.handle('ocr:translate', safe(async (event, text) => {
      const value = String(text || '').trim();
      if (!value) return { ok: false };
      const url = `https://translate.google.com/?sl=auto&tl=zh-CN&text=${encodeURIComponent(value.slice(0, 4000))}`;
      await shell.openExternal(url);
      return { ok: true };
    }, isOcr));
    ipcMain.handle('ocr:export-csv', safe(async (event, rows) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showSaveDialog(win, {
        title: '导出表格 CSV',
        defaultPath: 'qidian-ocr.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (result.canceled || !result.filePath) return { ok: false };
      const data = (Array.isArray(rows) ? rows : []).map((row) => (Array.isArray(row) ? row : [])
        .map((cell) => `"${safeCell(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      fs.writeFileSync(result.filePath, `\uFEFF${data}`, 'utf8');
      return { ok: true, path: result.filePath };
    }, isOcr));

    ipcMain.handle('ocr:rerun', safe((event, dataURL) => {
      this.ocrSessionId += 1;
      return this.ocrDataURL(dataURL);
    }, isOcr));
    ipcMain.handle('ocr:capture', safe(event => this.ocrCapture(event), isOcr));
    ipcMain.handle('ocr:export-excel', safe(async (event, rows) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showSaveDialog(win, {
        title: '导出 Excel',
        defaultPath: 'qidian-ocr.xls',
        filters: [{ name: 'Excel', extensions: ['xls'] }],
      });
      if (result.canceled || !result.filePath) return { ok: false };
      const esc = (value) => safeCell(value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const body = (Array.isArray(rows) ? rows : []).map((row) => `<tr>${(Array.isArray(row) ? row : [])
        .map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('');
      const html = `<!doctype html><meta charset="utf-8"><table border="1">${body}</table>`;
      fs.writeFileSync(result.filePath, `\uFEFF${html}`, 'utf8');
      return { ok: true, path: result.filePath };
    }, isOcr));
    ipcMain.handle('ocr:choose-image', safe((event) => this.chooseImage(event), isOcr));
    this.registerPinIpc(safe);
    this.registerHotkeys();
  }

  registerHotkeys() {
    this.clickThroughHotkeyOk = false;
    for (const [key, action] of [
      ['CommandOrControl+Alt+P', () => this.pinFromClipboard()],
      ['CommandOrControl+Alt+T', () => this.pinCommand('clickthrough')],
    ]) {
      try {
        let ok = globalShortcut.isRegistered(key);
        if (!ok) {
          ok = globalShortcut.register(key, () => {
            Promise.resolve().then(action).catch(err => console.error('[pin]', err.message));
          });
        }
        if (key === 'CommandOrControl+Alt+T') this.clickThroughHotkeyOk = !!ok;
        if (!ok) console.warn(`[pin] 快捷键注册失败: ${key}`);
      } catch (err) { console.warn('[pin]', err.message); }
    }
  }

  async withCapture(action) {
    if (this.capturing) return { ok: false, error: '正在截图' };
    this.capturing = true;
    try {
      return await action();
    } catch (err) {
      try { new Notification({ title: '截图失败', body: err.message }).show(); } catch {}
      return { ok: false, error: err.message };
    } finally {
      this.capturing = false;
      try { this.onCaptureFinished?.(); } catch {}
    }
  }

  begin(event) { return this.withCapture(() => this.selectCapture(event)); }

  async handleAction(event, action, image, bounds, physical) {
    let result;
    switch (action) {
      case 'copy': clipboard.writeImage(image); break;
      case 'save': result = await this.save(event, image.toDataURL()); break;
      case 'ocr': result = await this.ocrToNativeWindow(image.toDataURL()); break;
      case 'pin': result = await this.pin(image.toDataURL(), bounds, physical); break;
      case 'long': result = await this.longCapture(physical); break;
      default: throw new Error('未知截图操作');
    }
    if (result?.error) throw new Error(result.error);
    return { ok: true, handled: true, action, ...result };
  }

  async selectCapture(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) throw new Error('插件窗口不存在');
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const wasVisible = win.isVisible();
    win.hide();
    // 预加载/复用窗口本来就是隐藏的，不需要等待；可见时留一帧让桌面刷新
    if (wasVisible) await sleep(120);

    // 先走原生选区覆盖层：截屏和选区都在原生窗口完成，避免 Electron 全屏覆盖层
    let image = null;
    let preSelected = false;
    let selectionBounds = null;
    let selectionPhysical = null;
    let nativeError = null;
    let selected;
    try { selected = await this.nativeOverlay?.select(); }
    catch (err) { nativeError = err; }
    if (selected && selected.canceled) {
      return { ok: false, canceled: true };
    }
    if (selected && selected.ok && selected.path) {
      const loaded = loadBmpImage(selected.path);
      try { fs.rmSync(selected.path, { force: true }); } catch (_) { /* ignore */ }
      if (loaded && !loaded.isEmpty()) {
        image = loaded;
        preSelected = true;
        if (selected.action !== 'save' && selected.action !== 'long') {
          this.autoSaveCapture(image);
        }
        // 原生覆盖层返回的是物理像素选区，钉图窗口按 1:1 贴回原位
        selectionPhysical = {
          x: Math.round(selected.left),
          y: Math.round(selected.top),
          width: Math.max(1, Math.round(selected.width)),
          height: Math.max(1, Math.round(selected.height)),
        };
        try {
          const start = screen.screenToDipPoint({ x: selected.left, y: selected.top });
          const end = screen.screenToDipPoint({
            x: selected.left + selected.width,
            y: selected.top + selected.height,
          });
          selectionBounds = {
            x: Math.round(start.x),
            y: Math.round(start.y),
            width: Math.max(1, Math.round(end.x - start.x)),
            height: Math.max(1, Math.round(end.y - start.y)),
          };
        } catch (_) {
          const scale = display.scaleFactor || 1;
          selectionBounds = {
            x: Math.round(display.bounds.x + (selected.left - display.bounds.x * scale) / scale),
            y: Math.round(display.bounds.y + (selected.top - display.bounds.y * scale) / scale),
            width: Math.max(1, Math.round(selected.width / scale)),
            height: Math.max(1, Math.round(selected.height / scale)),
          };
        }
        if (selected.action) return this.handleAction(event, selected.action, image, selectionBounds, selectionPhysical);
      }
    }

    if (!image) {
      // 原生覆盖层不可用（组件缺失、被杀软拦截、启动失败）时退回 Electron 选区，
      // 不再让 F1 静默失败。ScreenCapture 自己完成复制/另存动作。
      let fallbackResult;
      if (this.fallbackCapture && typeof this.fallbackCapture.capture === 'function') {
        try {
          fallbackResult = await this.fallbackCapture.capture();
          if (fallbackResult && fallbackResult.dataURL) {
            const fallbackImage = nativeImage.createFromDataURL(fallbackResult.dataURL);
            if (!fallbackImage.isEmpty()) {
              win.hide();
              return { ok: true, handled: true, fallback: true, action: fallbackResult.action || 'copy' };
            }
          }
        } catch (err) {
          console.error('[capture-host] fallback capture failed:', err.message);
        }
      }
      if (fallbackResult === null) {
        return { ok: false, canceled: true };
      }
      const reason = nativeError?.message;
      throw new Error(nativeError ? `原生选区失败：${reason}` : '原生选区没有返回截图');
    }
    // 先在隐藏状态把窗口铺到目标屏幕，让插件按正确视口解码和绘制，
    // 等绘制完成后再显示，避免 Kiosk 先亮起一帧空画面。
    try {
      win.setMenuBarVisibility(false);
      win.setResizable(true);
      win.setBounds(selectionBounds || display.bounds, false);
      await sleep(30);
    } catch (_) { /* ignore */ }
    const size = image.getSize();
    return {
      ok: true,
      dataURL: image.toDataURL(),
      width: size.width,
      height: size.height,
      preSelected,
      scaleFactor: display.scaleFactor,
      bounds: selectionBounds || display.bounds,
    };
  }

  /** 自动保存：开启后每次截图都落盘一份 PNG，文件名按模板生成 */
  autoSaveCapture(image) {
    if (!this.settings || !image) return null;
    if (!this.settings.get('autoSave', false)) return null;
    try {
      const pictures = app.getPath('pictures');
      const dir = String(this.settings.get('autoSaveDir', '') || '').trim() || path.join(pictures, 'QiDian');
      fs.mkdirSync(dir, { recursive: true });
      const template = String(this.settings.get('autoSaveTemplate', '') || 'QiDian_%Y%m%d_%H%M%S');
      const name = expandCaptureTemplate(template);
      const file = uniqueFilePath(path.join(dir, /\.(png|jpe?g)$/i.test(name) ? name : `${name}.png`));
      const jpeg = /\.jpe?g$/i.test(file);
      fs.writeFileSync(file, jpeg ? image.toJPEG(92) : image.toPNG());
      return file;
    } catch (err) {
      console.error('[capture] 自动保存失败:', err.message);
      return null;
    }
  }

  pinCommand(command) {
    let sent = 0;
    for (const { proc, win } of this.pins.values()) {
      if (win && !win.isDestroyed()) {
        if (['show', 'hide', 'close'].includes(command)) { win[command](); sent++; }
        else if (command === 'unclickthrough') { win.setIgnoreMouseEvents(false); sent++; }
        continue;
      }
      try {
        if (proc.stdin && !proc.killed) {
          proc.stdin.write(command + '\n');
          sent += 1;
        }
      } catch (_) { /* ignore */ }
    }
    return sent;
  }

  hideAllPins() { return { ok: true, count: this.pinCommand('hide') }; }

  showAllPins() { return { ok: true, count: this.pinCommand('show') }; }

  disableAllPinClickThrough() { return { ok: true, count: this.pinCommand('unclickthrough') }; }

  closeAllPins(force = false) {
    const count = this.pinCommand('close');
    const processes = [...this.pins.values()].map(entry => entry.proc).filter(proc => proc && !proc.killed);
    if (!force || !processes.length) return { ok: true, count };
    return new Promise(resolve => {
      setTimeout(() => {
        for (const proc of processes) {
          try { if (this.pins.has(proc) && !proc.killed) proc.kill(); } catch {}
        }
        resolve({ ok: true, count });
      }, 250);
    });
  }

  listPins() {
    const items = [];
    let index = 0;
    for (const entry of this.pins.values()) {
      index += 1;
      items.push({
        index,
        id: entry.id,
        pid: entry.proc && entry.proc.pid,
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
        alive: entry.win ? !entry.win.isDestroyed() : !entry.proc.killed,
      });
    }
    return items;
  }

  closePin(id) {
    for (const entry of this.pins.values()) {
      if (entry.id !== Number(id)) continue;
      try {
        if (entry.win && !entry.win.isDestroyed()) entry.win.close();
        if (entry.proc && entry.proc.stdin) entry.proc.stdin.write('close\n');
      } catch (_) { /* ignore */ }
      return { ok: true };
    }
    return { ok: false, error: '没有这个贴图' };
  }


  /** 长截图：按选区反复截屏 + 滚动，拼接成一张长图 */
  async longCapture(rect) {
    const exe = longshotPath();
    if (!rect || !fs.existsSync(exe)) throw new Error('长截图组件不存在');
    let tempDir = screenshotTempDir();
    try {
      fs.mkdirSync(tempDir, { recursive: true });
      const probe = path.join(tempDir, require('crypto').randomUUID());
      fs.writeFileSync(probe, '', { flag: 'wx' });
      fs.unlinkSync(probe);
    } catch {
      tempDir = path.join(os.homedir(), 'AppData', 'LocalLow', 'QiDian', 'Temp');
      fs.mkdirSync(tempDir, { recursive: true });
    }
    const tempFile = path.join(tempDir, `long-${Date.now()}.png`);
    const args = [
      '--x', String(Math.round(rect.x)),
      '--y', String(Math.round(rect.y)),
      '--w', String(Math.round(rect.width)),
      '--h', String(Math.round(rect.height)),
      '--out', tempFile,
      '--step', '2',
      '--max', '60000',
    ];
    const result = await new Promise((resolve, reject) => {
      let output = '';
      let proc;
      try {
        proc = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) { /* ignore */ }
        reject(new Error('长截图超时'));
      }, 180000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => { output += chunk; });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
      proc.on('close', () => {
        clearTimeout(timer);
        const line = output.split(/\r?\n/).filter((item) => item.trim().startsWith('{')).pop();
        if (!line) { reject(new Error('长截图没有返回结果')); return; }
        try { resolve(JSON.parse(line)); } catch (err) { reject(err); }
      });
    });
    if (result && result.canceled) {
      try { fs.rmSync(tempFile, { force: true }); } catch (_) { /* ignore */ }
      return { ok: false, canceled: true };
    }
    if (!result || !result.ok) throw new Error((result && result.error) || '长截图失败');

    const outputFile = result.path || tempFile;
    let dataURL = '';
    let saved = '';
    let autoSaved = false;
    let saveFailed = false;
    try {
      const image = nativeImage.createFromPath(outputFile);
      if (image.isEmpty()) throw new Error('长截图解码失败');
      dataURL = image.toDataURL();
      saved = this.autoSaveCapture(image) || '';
      autoSaved = !!saved;
      saveFailed = !autoSaved && this.settings?.get('autoSave', false);
      try {
        clipboard.writeImage(image);
        if (clipboard.readImage().isEmpty()) throw new Error('剪贴板为空');
      } catch (err) { throw new Error('长截图复制失败：' + err.message); }
    } finally {
      for (const file of new Set([tempFile, outputFile])) {
        try { fs.rmSync(file, { force: true }); } catch {}
      }
    }
    if (saveFailed) throw new Error('长截图已复制，但自动保存失败');
    if (dataURL) {
      this.showLongshotPreviewWindow({
        dataURL,
        width: result.width,
        height: result.height,
        frames: result.frames || 0,
        autoSavedPath: autoSaved ? saved : '',
      });
    }
    try {
      new Notification({
        title: result.partial ? '已保存部分拼接结果' : '长截图完成',
        body: autoSaved
          ? `${result.width}×${result.height}，已复制并保存到 ${saved}`
          : `${result.width}×${result.height}，已复制到剪贴板`,
      }).show();
    } catch (_) { /* ignore */ }
    return { ok: true, path: saved, width: result.width, height: result.height };
  }

  showLongshotPreviewWindow(payload) {
    try {
      if (this.longshotWin && !this.longshotWin.isDestroyed()) {
        this.longshotWin.close();
      }
      this.longshotState = payload;
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const wa = display.workArea;
      const width = Math.min(920, Math.max(660, Math.round(wa.width * 0.56)));
      const height = Math.min(820, Math.max(560, Math.round(wa.height * 0.82)));
      const win = new BrowserWindow({
        width,
        height,
        minWidth: 560,
        minHeight: 440,
        frame: false,
        show: false,
        backgroundColor: '#f2f5fa',
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, '..', 'preload', 'longshot-window.js'),
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      this.longshotWin = win;
      win.on('closed', () => {
        if (this.longshotWin === win) {
          this.longshotWin = null;
          this.longshotState = null;
        }
      });
      win.loadFile(path.join(__dirname, '..', 'renderer', 'longshot', 'index.html'));
      win.webContents.once('did-finish-load', () => {
        if (win.isDestroyed()) return;
        win.webContents.send('longshot:data', payload);
        win.show();
        win.focus();
      });
      return { ok: true };
    } catch (err) {
      console.error('[longshot] 预览窗启动失败:', err.message);
      return { ok: false, error: err.message };
    }
  }

  copy(dataURL) {
    const image = parseDataURL(dataURL);
    clipboard.writeImage(image);
    return { ok: true, width: image.getSize().width, height: image.getSize().height };
  }

  async save(event, dataURL) {
    const image = parseDataURL(dataURL);
    const win = BrowserWindow.fromWebContents(event.sender);
    let defaultPath = `截图_${stamp()}.png`;
    try { defaultPath = path.join(app.getPath('pictures'), defaultPath); } catch (_) { /* ignore */ }
    const parent = win && !win.isDestroyed() && win.isVisible() ? win : null;
    const wasTop = !!parent && parent.isAlwaysOnTop();
    if (wasTop) parent.setAlwaysOnTop(false);
    try {
      const options = {
        title: '保存截图',
        defaultPath,
        filters: [
          { name: 'PNG 图片', extensions: ['png'] },
          { name: 'JPEG 图片', extensions: ['jpg', 'jpeg'] },
        ],
      };
      const result = parent
        ? await dialog.showSaveDialog(parent, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      const ext = path.extname(result.filePath).toLowerCase();
      const buffer = (ext === '.jpg' || ext === '.jpeg') ? image.toJPEG(92) : image.toPNG();
      fs.writeFileSync(result.filePath, buffer);
      return { ok: true, path: result.filePath };
    } finally {
      if (wasTop && parent && !parent.isDestroyed()) parent.setAlwaysOnTop(true, 'floating');
    }
  }

  pinFromClipboard() {
    const image = clipboard.readImage();
    if (!image || image.isEmpty()) return { ok: false, empty: true };
    const size = image.getSize();
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const width = Math.min(760, Math.max(80, size.width));
    const height = Math.max(60, Math.round(width * size.height / Math.max(1, size.width)));
    const bounds = {
      x: Math.round(display.bounds.x + (display.bounds.width - width) / 2),
      y: Math.round(display.bounds.y + (display.bounds.height - height) / 2),
      width,
      height,
    };
    return this.pin(image.toDataURL(), bounds);
  }

  /** 启动时清理遗留的截图临时文件（崩溃/强杀留下的 bmp、png） */
  cleanupTempFiles(maxAgeMs = 6 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const active = new Set([...this.pins.values()].map(entry => entry.file));
    const removeOld = (file) => {
      if (active.has(file)) return;
      try {
        const stat = fs.statSync(file);
        if (stat.isFile() && stat.mtimeMs < cutoff) fs.rmSync(file, { force: true });
      } catch (_) { /* ignore */ }
    };
    try {
      const dir = screenshotTempDir();
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (/^(rapid|shot|long|pin)-.*\.(png|bmp)$/i.test(name)) removeOld(path.join(dir, name));
        }
      }
    } catch (_) { /* ignore */ }
    const cleanNative = (temp) => {
      for (const name of fs.readdirSync(temp)) {
        if (/^qidian-(native|long)-.*\.(bmp|png)$/i.test(name)) removeOld(path.join(temp, name));
      }
    };
    try { cleanNative(os.tmpdir()); } catch (_) { /* ignore */ }
    try {
      cleanNative(path.join(app.getPath('appData'), '..', 'LocalLow', 'QiDian', 'Temp'));
    } catch (_) { /* ignore */ }
  }

  toPhysicalBounds(bounds) {
    if (!bounds) return null;
    try {
      const x = Math.round(Number(bounds.x) || 0);
      const y = Math.round(Number(bounds.y) || 0);
      const width = Math.max(0, Math.round(Number(bounds.width) || 0));
      const height = Math.max(0, Math.round(Number(bounds.height) || 0));
      const start = screen.dipToScreenPoint({ x, y });
      const end = screen.dipToScreenPoint({ x: x + width, y: y + height });
      return {
        x: Math.round(start.x),
        y: Math.round(start.y),
        width: Math.max(1, Math.round(end.x - start.x)),
        height: Math.max(1, Math.round(end.y - start.y)),
      };
    } catch (_) {
      return null;
    }
  }

  async pin(dataURL, bounds, physicalBounds) {
    const id = ++this.seq;
    const image = parseDataURL(dataURL);
    const b = bounds || {};
    const width = Math.max(80, Math.min(4000, Math.round(Number(b.width) || 320)));
    const height = Math.max(60, Math.min(4000, Math.round(Number(b.height) || 200)));
    const file = writeTempPng('pin', image.toPNG());
    if (this.nativePin) {
      try {
        const physical = physicalBounds || this.toPhysicalBounds(b);
        const args = [file];
        if (physical) {
          args.push(String(physical.x), String(physical.y), String(physical.width), String(physical.height));
        }
        const proc = spawn(pinWindowPath(), args, {
          cwd: path.dirname(pinWindowPath()),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        const cleanup = () => {
          const removed = this.pins.delete(proc);
          try { fs.rmSync(file, { force: true }); } catch (_) { /* retry on close */ }
          if (removed && this.onPinsChanged) this.onPinsChanged();
        };
        proc.stdin?.on('error', err => console.warn('[pin]', err.message));
        await new Promise((resolve, reject) => {
          proc.once('spawn', resolve);
          proc.once('error', reject);
        });
        proc.once('close', cleanup);
        this.pins.set(proc, {
          id, proc,
          file,
          x: args.length > 1 ? Number(args[1]) : 0,
          y: args.length > 2 ? Number(args[2]) : 0,
          width: args.length > 3 ? Number(args[3]) : 0,
          height: args.length > 4 ? Number(args[4]) : 0,
        });
        if (this.onPinsChanged) this.onPinsChanged();
        let buffer = '';
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const line of lines) {
            let action;
            try { action = JSON.parse(line); } catch (_) { continue; }
            if (action.action === 'ocr') {
              // 贴图窗口发出动作后就会关闭并删除临时文件，这里先把图片读进内存
              const pinImage = nativeImage.createFromPath(file);
              const pinURL = pinImage.isEmpty() ? '' : pinImage.toDataURL();
              if (!pinURL) {
                this.showOcrWebWindow('', 'OCR 失败：图片读取失败', []);
                continue;
              }
              this.ocrToNativeWindow(pinURL).catch((err) => {
                this.showOcrWebWindow(pinURL, '', [], { error: `OCR 失败：${err.message}` });
              });
            }
          }
        });
        return { ok: true, native: true, id };
      } catch (err) {
        console.warn('[pin] 使用 Electron 贴图', err.message);
      }
    }
    const pin = new BrowserWindow({
      x: Math.round(Number(b.x) || 0),
      y: Math.round(Number(b.y) || 0),
      width,
      height,
      frame: false,
      resizable: false,
      thickFrame: false,
      hasShadow: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      backgroundColor: '#0b0c10',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'pin.js'),
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    pin.setAlwaysOnTop(true, 'floating');
    const actual = pin.getBounds();
    const entry = {
      id, x: actual.x, y: actual.y, width, height,
      win: pin,
      file,
      dataURL,
      aspect: actual.width / Math.max(1, actual.height),
      imageWidth: image.getSize().width,
      imageHeight: image.getSize().height,
      baseWidth: actual.width,
      baseHeight: actual.height,
      programmaticResize: false,
      dragTimer: null,
    };
    const lockSize = (w, h) => {
      entry.baseWidth = w;
      entry.baseHeight = h;
      try {
        pin.setMinimumSize(w, h);
        pin.setMaximumSize(w, h);
      } catch (_) { /* ignore */ }
    };
    lockSize(entry.baseWidth, entry.baseHeight);
    pin.on('will-resize', (event) => {
      if (!entry.programmaticResize) event.preventDefault();
    });
    pin.on('resize', () => {
      if (entry.programmaticResize || pin.isDestroyed()) return;
      const current = pin.getBounds();
      if (current.width !== entry.baseWidth || current.height !== entry.baseHeight) {
        entry.programmaticResize = true;
        try {
          pin.setBounds({ x: current.x, y: current.y, width: entry.baseWidth, height: entry.baseHeight }, false);
        } catch (_) { /* ignore */ }
        entry.programmaticResize = false;
      }
    });
    this.pins.set(pin.id, entry);
    this.onPinsChanged?.();
    pin.webContents.once('did-finish-load', () => {
      pin.webContents.send('pin:image', { dataURL });
      pin.show();
      pin.focus();
    });
    pin.on('closed', () => {
      if (entry.dragTimer) clearInterval(entry.dragTimer);
      this.pins.delete(pin.id);
      this.onPinsChanged?.();
      try { fs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
    });
    pin.loadFile(path.join(__dirname, '..', 'renderer', 'pin', 'index.html')).catch((err) => {
      console.error('[pin] 加载失败:', err.message);
      pin.destroy();
    });
    return { ok: true, id, windowId: pin.id, bounds: pin.getBounds() };
  }

  registerPinIpc(safe) {
    if (this.pinIpcRegistered) return;
    this.pinIpcRegistered = true;
    const find = (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return null;
      return this.pins.get(win.id) || null;
    };
    ipcMain.handle('pin:copy', safe((event) => {
      const entry = find(event);
      if (!entry) return { ok: false };
      clipboard.writeImage(nativeImage.createFromDataURL(entry.dataURL));
      return { ok: true };
    }));
    ipcMain.handle('pin:save', safe(async (event) => {
      const entry = find(event);
      if (!entry) return { ok: false };
      return this.save(event, entry.dataURL);
    }));
    ipcMain.handle('pin:close', safe((event) => {
      const entry = find(event);
      if (entry && !entry.win.isDestroyed()) entry.win.close();
      return { ok: true };
    }));
    ipcMain.handle('pin:zoom', safe((event, factor, cursorX, cursorY) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      return this.zoomPin(entry, factor, cursorX, cursorY);
    }));
    ipcMain.handle('pin:get-bounds', safe((event) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      return { ok: true, bounds: entry.win.getBounds() };
    }));
    ipcMain.on('pin:move', (event, position) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return;
      const x = Math.round(Number(position && position.x));
      const y = Math.round(Number(position && position.y));
      if (Number.isFinite(x) && Number.isFinite(y)) entry.win.setPosition(x, y);
    });
    ipcMain.handle('pin:start-drag', safe((event) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      const win = entry.win;
      if (entry.dragTimer) clearInterval(entry.dragTimer);
      const startCursor = screen.getCursorScreenPoint();
      const startBounds = win.getBounds();
      // 主进程轮询鼠标位置来移动窗口，避免 Win10 下 renderer screenX 受 DPI 影响，
      // 也彻底绕开 Windows 原生拖动/缩放边框。
      entry.dragTimer = setInterval(() => {
        if (win.isDestroyed()) return;
        const cursor = screen.getCursorScreenPoint();
        const x = Math.round(startBounds.x + cursor.x - startCursor.x);
        const y = Math.round(startBounds.y + cursor.y - startCursor.y);
        // 每一步都显式带上固定宽高，防止 Win10 在移动时偷偷改尺寸
        win.setBounds({ x, y, width: entry.baseWidth, height: entry.baseHeight }, false);
      }, 10);
      return { ok: true };
    }));
    ipcMain.handle('pin:end-drag', safe((event) => {
      const entry = find(event);
      if (entry && entry.dragTimer) {
        clearInterval(entry.dragTimer);
        entry.dragTimer = null;
      }
      return { ok: true };
    }));
    ipcMain.handle('pin:menu', safe((event) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      this.openPinMenu(entry);
      return { ok: true };
    }));
    ipcMain.handle('pin:cut', safe((event) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      this.copyEntry(entry);
      entry.win.close();
      return { ok: true };
    }));
    ipcMain.handle('pin:ocr', safe((event) => {
      const entry = find(event);
      if (!entry || entry.win.isDestroyed()) return { ok: false };
      this.openPinOcr(entry);
      return { ok: true };
    }));

  }

  copyEntry(entry) {
    if (!entry || entry.win.isDestroyed()) return { ok: false };
    clipboard.writeImage(nativeImage.createFromDataURL(entry.dataURL));
    return { ok: true };
  }

  openPinMenu(entry) {
    const win = entry.win;
    const template = [
      {
        label: '复制',
        accelerator: 'CommandOrControl+C',
        click: () => this.copyEntry(entry),
      },
      {
        label: '剪切',
        accelerator: 'CommandOrControl+X',
        click: () => {
          this.copyEntry(entry);
          if (!win.isDestroyed()) win.close();
        },
      },
      { type: 'separator' },
      {
        label: 'OCR 识别',
        accelerator: 'CommandOrControl+O',
        click: () => this.openPinOcr(entry),
      },
      { type: 'separator' },
      {
        label: '保存为 PNG…',
        accelerator: 'CommandOrControl+S',
        click: () => {
          this.save({ sender: win.webContents }, entry.dataURL).catch((err) => {
            console.error('[pin] 保存失败:', err.message);
          });
        },
      },
      {
        label: '关闭',
        accelerator: 'Esc',
        click: () => {
          if (!win.isDestroyed()) win.close();
        },
      },
    ];
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  zoomPin(entry, factor, cursorX, cursorY) {
    const win = entry.win;
    if (!win || win.isDestroyed()) return { ok: false };
    let f = Number(factor);
    if (f === 1) f = 1.15;
    else if (f === -1) f = 1 / 1.15;
    if (!Number.isFinite(f) || f <= 0) f = 1;
    f = Math.max(0.5, Math.min(2, f));
    const b = win.getBounds();
    let width = Math.round(b.width * f);
    width = Math.max(120, Math.min(4000, width));
    const aspect = entry.aspect || (b.width / b.height) || 1;
    let height = Math.round(width / aspect);
    if (height > 4000) {
      height = 4000;
      width = Math.round(height * aspect);
    }
    if (height < 60) {
      height = 60;
      width = Math.round(height * aspect);
    }
    const scale = width / b.width;
    const ax = Number.isFinite(cursorX) ? cursorX : b.x + b.width / 2;
    const ay = Number.isFinite(cursorY) ? cursorY : b.y + b.height / 2;
    const x = Math.round(ax - (ax - b.x) * scale);
    const y = Math.round(ay - (ay - b.y) * scale);
    entry.programmaticResize = true;
    try {
      // 先放开尺寸限制，程序化缩放后再把尺寸重新锁死
      win.setMaximumSize(4000, 4000);
      win.setMinimumSize(120, 60);
      win.setBounds({ x, y, width, height });
      entry.baseWidth = width;
      entry.baseHeight = height;
      win.setMinimumSize(width, height);
      win.setMaximumSize(width, height);
    } finally {
      entry.programmaticResize = false;
    }
    return { ok: true, bounds: win.getBounds() };
  }

  showOcrWebWindow(dataURL, text, lines = [], options = {}) {
    try {
      const payload = {
        dataURL: String(dataURL || ''),
        text: String(text || ''),
        lines: Array.isArray(lines) ? lines : [],
        loading: !!options.loading,
        ms: Number(options.ms) || 0,
        error: options.error ? String(options.error) : '',
      };
      if (options.reuse && this.ocrWebWin && !this.ocrWebWin.isDestroyed()) {
        if (!this.ocrWebWin.webContents.isLoadingMainFrame()) {
          this.ocrWebWin.webContents.send('ocr:data', payload);
        } else {
          this.ocrWebWin.pendingOcr = payload;
        }
        return { ok: true, web: true, reused: true };
      }
      if (this.ocrWebWin && !this.ocrWebWin.isDestroyed()) {
        this.ocrWebWin.close();
      }
      const win = new BrowserWindow({
        width: 1020,
        height: 660,
        minWidth: 820,
        minHeight: 520,
        frame: false,
        show: false,
        backgroundColor: '#f2f5fa',
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, '..', 'preload', 'ocr-window.js'),
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      this.ocrWebWin = win;
      win.pendingOcr = payload;
      win.on('closed', () => {
        if (this.ocrWebWin === win) this.ocrWebWin = null;
      });
      win.loadFile(path.join(__dirname, '..', 'renderer', 'ocr', 'index.html'));
      win.webContents.once('did-finish-load', () => {
        if (win.isDestroyed()) return;
        win.webContents.send('ocr:data', win.pendingOcr);
        win.pendingOcr = null;
        win.show();
        win.focus();
      });
      return { ok: true, web: true };
    } catch (err) {
      console.error('[ocr] WebView OCR 窗口启动失败:', err.message);
      return { ok: false, error: err.message };
    }
  }

  showNativeOcrWindow(dataURL, text, prefix = 'ocr', lines = [], options = {}) {
    return this.showOcrWebWindow(dataURL, text, lines, options);
  }

  async ocrToNativeWindow(dataURL) {
    // 立即弹出 OCR 窗口显示截图与识别中状态，消除首次启动 RapidOCR 时的黑屏/干等感
    const sessionId = ++this.ocrSessionId;
    const opened = this.showNativeOcrWindow(dataURL, '', 'screenshot-ocr', [], { loading: true });
    this.ocrDataURL(dataURL).then((result) => {
      if (this.ocrSessionId !== sessionId) return;
      if (!this.ocrWebWin || this.ocrWebWin.isDestroyed()) return;
      this.showOcrWebWindow(
        dataURL,
        String((result && result.text) || ''),
        Array.isArray(result && result.lines) ? result.lines : [],
        { reuse: true, loading: false, ms: (result && result.ms) || 0 },
      );
    }).catch((err) => {
      if (this.ocrSessionId !== sessionId) return;
      if (!this.ocrWebWin || this.ocrWebWin.isDestroyed()) return;
      this.showOcrWebWindow(dataURL, '', [], {
        reuse: true,
        loading: false,
        error: `OCR 失败：${err.message}`,
      });
    });
    return opened;
  }

  async openPinOcr(entry) {
    if (!entry || entry.win.isDestroyed()) return;
    await this.ocrToNativeWindow(entry.dataURL);
  }

  ensureRapidOcr() {
    if (this.rapidProcess && this.rapidReady && !this.rapidProcess.killed) return Promise.resolve();
    if (this.rapidInit) return this.rapidInit;
    const dir = rapidOcrDir();
    const exe = path.join(dir, 'RapidOCR-json.exe');
    if (!fs.existsSync(exe)) return Promise.reject(new Error('RapidOCR 组件不存在'));
    const threads = Math.max(2, Math.min(8, Math.floor((os.cpus().length || 4) / 2)));
    const args = [
      '--models=models',
      '--det=ch_PP-OCRv4_det_infer.onnx',
      '--cls=ch_ppocr_mobile_v2.0_cls_infer.onnx',
      '--rec=rec_ch_PP-OCRv4_infer.onnx',
      '--keys=dict_chinese.txt',
      '--padding=50',
      '--maxSideLen=2048',
      '--boxScoreThresh=0.45',
      '--boxThresh=0.25',
      '--unClipRatio=1.7',
      '--doAngle=1',
      '--mostAngle=1',
      `--numThread=${threads}`,
    ];
    this.rapidInit = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let proc = null;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      try {
        proc = spawn(exe, args, {
          cwd: dir,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        this.rapidInit = null;
        finish(err);
        return;
      }
      this.rapidProcess = proc;
      this.rapidReady = false;
      this.rapidBuffer = '';
      const isCurrent = () => this.rapidProcess === proc;
      timer = setTimeout(() => {
        if (this.rapidProcess === proc) {
          this.rapidProcess = null;
          this.rapidReady = false;
          this.rapidInit = null;
          this.rapidBuffer = '';
          try { proc.kill(); } catch (_) { /* ignore */ }
        }
        finish(new Error('RapidOCR 初始化超时'));
      }, 20000);
      const handleLine = (line) => {
        if (!line) return;
        if (!isCurrent()) return;   // 旧进程退出的迟到输出，不能影响新进程
        if (!this.rapidReady && line.includes('OCR init completed')) {
          this.rapidReady = true;
          finish();
          return;
        }
        if (!line.startsWith('{')) return;
        let parsed;
        try { parsed = JSON.parse(line); } catch (_) { return; }
        const pending = this.rapidInflight;
        if (!pending) return;
        this.rapidInflight = null;
        clearTimeout(pending.timer);
        if (parsed && parsed.code === 100 && Array.isArray(parsed.data)) pending.resolve(parsed.data);
        else if (parsed && parsed.code === 101) pending.resolve([]); // 101 = 图片中未检测到文字，属于正常空结果
        else pending.reject(new Error((parsed && parsed.msg) || 'RapidOCR 识别失败'));
        this.pumpRapid();
      };
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        if (!isCurrent()) return;
        this.rapidBuffer += chunk;
        const lines = this.rapidBuffer.split(/\r?\n/);
        this.rapidBuffer = lines.pop() || '';
        for (const line of lines) handleLine(line.trim());
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        if (!isCurrent()) return;
        const text = String(chunk || '').trim();
        if (text) console.error('[rapidocr]', text.slice(0, 500));
      });
      const failAll = (err) => {
        if (!isCurrent()) return;
        this.rapidReady = false;
        this.rapidProcess = null;
        this.rapidInit = null;
        this.rapidBuffer = '';
        finish(err);
        const inflight = this.rapidInflight;
        this.rapidInflight = null;
        if (inflight) { clearTimeout(inflight.timer); inflight.reject(err); }
        for (const item of this.rapidQueue.splice(0)) item.reject(err);
      };
      proc.stdin.on('error', err => {
        if (!isCurrent()) return;
        failAll(err);
        try { proc.kill(); } catch {}
      });
      proc.on('error', (err) => { if (isCurrent()) failAll(err); });
      // 进程正常退出也视为失效：不复位的话下次会往死管道里写
      proc.on('exit', (code) => { if (isCurrent()) failAll(new Error(`RapidOCR 已退出 (${code})`)); });
    });
    return this.rapidInit;
  }

  async rapidOcrFile(file) {
    await this.ensureRapidOcr();
    return new Promise((resolve, reject) => {
      this.rapidQueue.push({ file, resolve, reject, timer: null });
      this.pumpRapid();
    });
  }

  // 一次只发一个请求：RapidOCR-json 不返回请求 id，串行发送才不会错位。
  pumpRapid() {
    if (this.rapidInflight || !this.rapidQueue.length) return;
    const proc = this.rapidProcess;
    if (!proc || proc.killed) {
      const err = new Error('RapidOCR 未启动');
      for (const item of this.rapidQueue.splice(0)) item.reject(err);
      return;
    }
    const isCurrent = () => this.rapidProcess === proc;
    const item = this.rapidQueue.shift();
    this.rapidInflight = item;
    item.timer = setTimeout(() => {
      // 超时说明子进程卡住：直接杀掉重建，避免迟到的响应配错请求
      this.resetRapidOcr(new Error('RapidOCR 识别超时'));
    }, 20000);
    try {
      proc.stdin.write(`${JSON.stringify({ image_path: item.file })}\n`, (err) => {
        if (err && isCurrent() && this.rapidInflight === item) this.resetRapidOcr(err);
      });
    } catch (err) {
      this.resetRapidOcr(err);
    }
  }

  resetRapidOcr(reason) {
    const failure = reason instanceof Error ? reason : new Error(String(reason || 'RapidOCR 失败'));
    const inflight = this.rapidInflight;
    this.rapidInflight = null;
    if (inflight) { clearTimeout(inflight.timer); inflight.reject(failure); }
    for (const item of this.rapidQueue.splice(0)) item.reject(failure);
    if (this.rapidProcess && !this.rapidProcess.killed) {
      try { this.rapidProcess.kill(); } catch (_) { /* ignore */ }
    }
    this.rapidProcess = null;
    this.rapidReady = false;
    this.rapidInit = null;
    this.rapidBuffer = '';
  }

  async rapidOcrImage(image) {
    const origSize = image.getSize();
    const origW = Number(origSize && origSize.width) || 0;
    const origH = Number(origSize && origSize.height) || 0;
    // 对小尺寸截屏（单行文字、小按钮、弹窗小字）自动 2x 放大，显著提升 PP-OCRv4 检出率
    let scale = 1;
    let ocrSource = image;
    if (origW > 0 && origH > 0 && (origW < 420 || origH < 120) && Math.max(origW, origH) * 2 <= 2048) {
      scale = 2;
      ocrSource = image.resize({ width: origW * 2, height: origH * 2, quality: 'best' });
    }
    const file = writeTempPng('rapid', ocrSource.toPNG());
    try {
      const data = await this.rapidOcrFile(file);
      const lines = data.map((item) => {
        const box = Array.isArray(item.box) ? item.box : [];
        const xs = box.map((p) => (Number(p[0]) || 0) / scale);
        const ys = box.map((p) => (Number(p[1]) || 0) / scale);
        const x = xs.length ? Math.min(...xs) : 0;
        const y = ys.length ? Math.min(...ys) : 0;
        const w = xs.length ? Math.max(...xs) - x : 0;
        const h = ys.length ? Math.max(...ys) - y : 0;
        return {
          text: cleanOcrLine(item.text),
          x, y, w, h,
          score: Number(item.score) || 0,
        };
      }).filter((line) => line.text && line.score >= 0.35);
      const filtered = filterOcrNoise(lines, origSize);
      return {
        ok: true,
        text: formatOcrLayout(filtered.lines),
        lines: filtered.lines,
        filtered: filtered.removed,
        lang: 'RapidOCR PP-OCRv4',
        engines: ['rapidocr'],
        variant: scale > 1 ? 'rapidocr-v4-2x' : 'rapidocr-v4',
        passes: 1,
        ms: 0,
      };
    } finally {
      try { fs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
    }
  }

  closeRapidOcr() {
    this.resetRapidOcr(new Error('RapidOCR 已关闭'));
  }

  async ocrImage(image) {
    const started = Date.now();
    const result = await this.rapidOcrImage(image);
    result.ms = Date.now() - started;
    return result;
  }

  async ocrDataURL(dataURL) {
    const image = parseDataURL(dataURL);
    // RapidOCR 的 PP-OCRv4 中英混排模型同时覆盖中英文，没有多语言/公式模型可选
    return this.ocrImage(image);
  }

  // OCR 窗口里的「屏幕截图」：直接复用原生覆盖层框选，再把结果识别出来
  ocrCapture(event) { return this.withCapture(() => this.selectOcr(event)); }

  async selectOcr(event) {
    this.ocrSessionId += 1;
    if (!this.nativeOverlay) throw new Error('原生选区不可用');
    const win = BrowserWindow.fromWebContents(event.sender);
    const wasVisible = !!win && !win.isDestroyed() && win.isVisible();
    if (wasVisible) win.hide();
    await sleep(120);
    let selected = null;
    try {
      selected = await this.nativeOverlay.select();
    } finally {
      if (wasVisible && win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    }
    if (!selected || selected.canceled || !selected.path) return { ok: false, canceled: true };
    let image = null;
    try {
      image = loadBmpImage(selected.path);
    } finally {
      try { fs.rmSync(selected.path, { force: true }); } catch (_) { /* ignore */ }
    }
    if (!image || image.isEmpty()) return { ok: false, error: '截图失败' };
    if (selected.action !== 'ocr') {
      const physical = { x: selected.left, y: selected.top, width: selected.width, height: selected.height };
      const bounds = selected.action === 'pin' ? screen.screenToDipRect?.(null, physical) || physical : null;
      if (!['save', 'long'].includes(selected.action)) this.autoSaveCapture(image);
      return this.handleAction(event, selected.action, image, bounds, physical);
    }
    this.autoSaveCapture(image);
    const dataURL = image.toDataURL();
    if (win && !win.isDestroyed()) {
      win.webContents.send('ocr:data', { dataURL, text: '', lines: [], loading: true, ms: 0, error: '', captureLoading: true });
    }
    try {
      const result = await this.ocrDataURL(dataURL);
      return {
        ok: true,
        dataURL,
        text: String((result && result.text) || ''),
        lines: Array.isArray(result && result.lines) ? result.lines : [],
        ms: (result && result.ms) || 0,
      };
    } catch (err) {
      return { ok: false, dataURL, error: err && err.message ? err.message : 'OCR 识别失败' };
    }
  }

  async chooseImage(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: '选择要识别的图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
    });
    if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true };
    const file = result.filePaths[0];
    const stat = fs.statSync(file);
    if (stat.size > 30 * 1024 * 1024) throw new Error('图片超过 30 MB');
    const image = (/\.bmp$/i.test(file) && loadBmpImage(file)) || nativeImage.createFromPath(file);
    if (!image || image.isEmpty()) throw new Error('无法读取该图片');
    return { ok: true, path: file, dataURL: image.toDataURL(), width: image.getSize().width, height: image.getSize().height };
  }

  async ocrFile(file) {
    if (!file || !fs.existsSync(file)) throw new Error('图片文件不存在');
    const image = (/\.bmp$/i.test(file) && loadBmpImage(file)) || nativeImage.createFromPath(file);
    if (!image || image.isEmpty()) throw new Error('无法读取该图片');
    return this.ocrImage(image);
  }
}

module.exports = { CaptureHost };
