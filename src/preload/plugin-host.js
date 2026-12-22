'use strict';

const path = require('path');
const { ipcRenderer, clipboard } = require('electron');
const { PluginStore } = require('./plugin-store');

function readArg(name) {
  const prefix = `--${name}=`;
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return '';
}

const pluginId = readArg('plugin-id') || 'unknown-plugin';
const pluginRoot = readArg('plugin-root') || '';
const pluginPreload = readArg('plugin-preload') || '';
const appVersion = readArg('app-version') || '1.0.0';
const pluginVersion = readArg('plugin-version') || '1.0.0';

let pathMap = {};
try {
  pathMap = JSON.parse(Buffer.from(readArg('plugin-paths') || '', 'base64').toString('utf8') || '{}');
} catch (_) {
  pathMap = {};
}
pathMap.plugin = pluginRoot;

const store = new PluginStore({
  pluginId,
  storageDir: path.join(pathMap.userData || require('os').tmpdir(), 'plugin-storage'),
});

let enterAction = null;
const enterCallbacks = [];
const outCallbacks = [];
const pushCallbacks = [];

function safeCall(fn, payload) {
  try {
    return Promise.resolve(fn(payload)).catch(err => console.error('[plugin]', err));
  } catch (err) {
    console.error('[qidian] 插件回调异常:', err && err.message ? err.message : err);
    return undefined;
  }
}

ipcRenderer.on('qidian:plugin-enter', (_event, action) => {
  enterAction = action || { code: null, type: 'none', payload: null };
  for (const cb of enterCallbacks.slice()) safeCall(cb, enterAction);
});

ipcRenderer.on('qidian:plugin-out', () => {
  for (const cb of outCallbacks.slice()) safeCall(cb, undefined);
});

function call(method, ...args) {
  return ipcRenderer.invoke('qidian:call', pluginId, method, args);
}

const qidian = {
  version: appVersion,
  platform: process.platform,
  isWindows: process.platform === 'win32',
  isMacOS: process.platform === 'darwin',
  isLinux: process.platform === 'linux',
  isDev: () => false,

  onPluginEnter(cb) {
    if (typeof cb !== 'function') return;
    enterCallbacks.push(cb);
    if (enterAction) safeCall(cb, enterAction);
  },
  onPluginOut(cb) {
    if (typeof cb === 'function') outCallbacks.push(cb);
  },
  onMainPush(cb) {
    if (typeof cb === 'function') pushCallbacks.push(cb);
  },
  onPluginReady(cb) {
    if (typeof cb === 'function') setTimeout(() => safeCall(cb, undefined), 0);
  },
  getEnterAction() {
    return enterAction ? JSON.parse(JSON.stringify(enterAction)) : null;
  },
  getWindowType() {
    return 'plugin';
  },

  hideMainWindow() { call('hideMainWindow'); },
  showMainWindow() { call('showMainWindow'); },
  outPlugin() { call('outPlugin'); },
  isDarkColors() {
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (_) { return true; }
  },

  getAppVersion() { return appVersion; },
  getAppName() { return '启点'; },
  getPluginInfo() {
    return { pluginId, version: pluginVersion, root: pluginRoot };
  },
  getPath(name) {
    return pathMap[String(name)] || '';
  },

  shellOpen(target) {
    call('shellOpen', target).catch(() => {});
  },
  shellOpenExternal(url) {
    call('shellOpenExternal', url).catch(() => {});
  },
  shellTrashItem(target) {
    call('shellTrashItem', target).catch(() => {});
  },
  copyText(text) {
    if (typeof text !== 'string') text = String(text ?? '');
    call('copyText', text).catch(() => {});
  },
  copyImage(dataURL) {
    call('copyImage', dataURL).catch(() => {});
  },
  copyFile(files) {
    call('copyFile', files).catch(() => {});
  },
  getCopyedFiles() {
    try {
      const buf = clipboard.readBuffer('FileNameW');
      if (!buf || !buf.length) return [];
      const text = buf.toString('utf16le').replace(/\0+$/g, '');
      return text.split('\0').map((s) => s.replace(/^\0+/, '')).filter(Boolean);
    } catch (_) {
      return [];
    }
  },
  copyAndPaste(text) {
    qidian.hideMainWindowPasteText(text);
  },
  hideMainWindowPasteText(text) {
    qidian.copyText(text);
    setTimeout(() => qidian.hideMainWindow(), 30);
  },
  hideMainWindowPasteImage(dataURL) {
    qidian.copyImage(dataURL);
    setTimeout(() => qidian.hideMainWindow(), 30);
  },
  hideMainWindowPasteFile(files) {
    qidian.copyFile(files);
    setTimeout(() => qidian.hideMainWindow(), 30);
  },

  showNotification(options) {
    call('showNotification', options).catch(() => {});
  },
  screenCapture(callback) {
    const promise = call('screenCapture').catch(() => null);
    if (typeof callback === 'function') promise.then((dataURL) => callback(dataURL));
    return promise;
  },
  getDisplayBounds() {
    return pathMap.__primary || { x: 0, y: 0, width: 1920, height: 1080 };
  },
  getCursorScreenPoint() {
    return pathMap.__cursor || { x: 0, y: 0 };
  },
  getPrimaryDisplay() {
    return qidian.getDisplayBounds();
  },
  getAllDisplays() {
    return Array.isArray(pathMap.__displays) ? pathMap.__displays : [qidian.getDisplayBounds()];
  },

  dbStorage: {
    getItem(key) { return store.getItem(key); },
    setItem(key, value) { return store.setItem(key, value); },
    removeItem(key) { return store.removeItem(key); },
  },
  db: {
    get(id) { return store.dbGet(id); },
    put(doc) { return store.dbPut(doc); },
    remove(doc) { return store.dbRemove(doc); },
    bulkDocs(docs) { return store.dbBulkDocs(docs); },
    allDocs(prefix) { return store.dbAllDocs(prefix); },
    getAttachment(id) { return store.getAttachment(id); },
    postAttachment(id, buffer) { return store.postAttachment(id, buffer); },
    removeAttachment(id) { return store.removeAttachment(id); },
  },

  // 启动器没有向插件转发子输入框，保留同名空实现避免插件报错
  setSubInput() { return true; },
  removeSubInput() { return true; },
  setSubInputValue() { return true; },
  subInputFocus() { return true; },
  subInputBlur() { return true; },
  setExpendHeight() { return true; },
  setHeight() { return true; },
  registerCommand() { return true; },
  removeCommand() { return true; },
};

window.qidian = qidian;
window.__QIDIAN__ = {
  pluginId,
  pluginVersion,
  appVersion,
  root: pluginRoot,
  isLite: true,
};

if (pluginPreload) {
  try {
    require(pluginPreload);
  } catch (err) {
    console.error('[qidian] 插件 preload 加载失败:', err && err.stack ? err.stack : err);
  }
}
