'use strict';

const { fileURLToPath } = require('url');
const { pluginPath } = require('./plugin-manager');
const path = require('path');
const { BrowserWindow, shell, nativeImage } = require('electron');

class PluginWindows {
  constructor({ settings, onChanged }) {
    this.settings = settings;
    this.onChanged = onChanged;
    this.owners = new Map();
    this.wins = new Map();
    this.preload = path.join(__dirname, '..', 'preload', 'plugin-host.js');
  }

  getPluginIdByWebContents(wc) {
    return this.owners.get(wc.id);
  }

  buildPaths() {
    const { app, screen } = require('electron');
    const map = {};
    for (const name of ['home', 'appData', 'userData', 'temp', 'exe', 'desktop', 'documents', 'downloads', 'pictures', 'music', 'videos', 'logs']) {
      try { map[name] = app.getPath(name); } catch (_) { /* ignore */ }
    }
    map.appPath = app.getAppPath();
    try {
      map.__displays = screen.getAllDisplays().map((d) => d.bounds);
      map.__primary = screen.getPrimaryDisplay().bounds;
      map.__cursor = screen.getCursorScreenPoint();
    } catch (_) { /* ignore */ }
    return map;
  }

  createWindow(plugin, hideUntilReady = false) {
    const entry = pluginPath(plugin.base, plugin.main);
    const savedAll = this.settings.get('pluginWindows', {}) || {};
    const saved = plugin.startHidden ? {} : (savedAll[plugin.id] || {});
    const width = Math.max(420, saved.width || plugin.width || 1040);
    const height = Math.max(320, saved.height || plugin.height || 720);
    const args = [
      `--plugin-id=${plugin.id}`,
      `--plugin-root=${plugin.base}`,
      `--plugin-preload=${plugin.preloadAbs || ''}`,
      `--plugin-paths=${Buffer.from(JSON.stringify(this.buildPaths()), 'utf8').toString('base64')}`,
      `--plugin-version=${plugin.version || '1.0.0'}`,
      `--app-version=${require('electron').app.getVersion()}`,
    ];
    const icon = plugin.logo ? nativeImage.createFromDataURL(plugin.logo) : undefined;
    const win = new BrowserWindow({
      width,
      height,
      x: Number.isFinite(saved.x) ? saved.x : undefined,
      y: Number.isFinite(saved.y) ? saved.y : undefined,
      minWidth: 420,
      minHeight: 320,
      show: false,
      frame: plugin.frame !== false,
      resizable: !plugin.startHidden,
      thickFrame: !plugin.startHidden,
      hasShadow: !plugin.startHidden,
      title: plugin.name,
      icon: icon && !icon.isEmpty() ? icon : undefined,
      backgroundColor: '#1e1f24',
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.preload,
        additionalArguments: args,
        contextIsolation: false,
        sandbox: false,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    win.setMenu(null);
    win.setMenuBarVisibility(false);

    const wcId = win.webContents.id;
    win.webContents.once('destroyed', () => this.owners.delete(wcId));
    this.owners.set(wcId, plugin.id);
    const guard = (event, url) => {
      try {
        const file = fileURLToPath(url);
        pluginPath(plugin.base, path.relative(plugin.base, file));
      } catch {
        event.preventDefault();
      }
    };
    win.webContents.on('will-navigate', guard);
    win.webContents.on('will-redirect', guard);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(err => console.warn(err.message));
      return { action: 'deny' };
    });

    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      if (key === 'f12' || (input.control && input.shift && key === 'i')) {
        win.webContents.toggleDevTools();
        event.preventDefault();
      }
      if (input.control && key === 'r' && !input.shift) {
        win.webContents.reload();
        event.preventDefault();
      }
    });

    win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      if (level >= 2) {
        console.error(`[plugin:${plugin.id}] ${message} (${sourceId}:${line})`);
      }
    });
    win.webContents.on('preload-error', (_event, preloadPath, error) => {
      console.error(`[plugin:${plugin.id}] preload 失败 ${preloadPath}: ${error.message}`);
    });

    win.once('ready-to-show', () => {
      if (hideUntilReady) return;
      win.show();
      win.focus();
    });

    win.on('close', () => {
      if (!plugin.startHidden) {
        try {
          const bounds = win.getBounds();
          const all = { ...(this.settings.get('pluginWindows', {}) || {}), [plugin.id]: bounds };
          this.settings.set('pluginWindows', all);
        } catch (_) { /* ignore */ }
      }
      try { win.webContents.send('qidian:plugin-out'); } catch (_) { /* ignore */ }
    });

    win.on('closed', () => {
      this.owners.delete(wcId);
      if (this.wins.get(plugin.id) === win) this.wins.delete(plugin.id);
      if (this.onChanged) this.onChanged();
    });

    win.loadFile(entry).catch((err) => {
      console.error('[plugin] 页面加载失败:', entry, err.message);
      if (!win.isDestroyed()) return win.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderError(plugin, err.message))}`);
    });

    this.wins.set(plugin.id, win);
    return win;
  }

  preloadPlugin(plugin) {
    if (!plugin || !plugin.enabled || !plugin.startHidden) return null;
    if (this.wins.has(plugin.id)) return this.wins.get(plugin.id);
    return this.createWindow(plugin, true);
  }

  prewarmOverlay(plugin, bounds) {
    const win = this.preloadPlugin(plugin);
    if (!win || win.isDestroyed() || !bounds) return;
    try {
      const original = win.getBounds();
      win.setSkipTaskbar(true);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setBounds(bounds, false);
      win.setOpacity(0);
      win.showInactive();
      setTimeout(() => {
        if (win.isDestroyed()) return;
        win.hide();
        win.setAlwaysOnTop(false);
        win.setSkipTaskbar(false);
        win.setOpacity(1);
        win.setBounds(original, false);
      }, 150);
    } catch (_) { /* ignore */ }
  }

  open(plugin, feature, action) {
    if (!plugin) throw new Error('插件不存在');
    if (!plugin.enabled) throw new Error('插件已禁用');
    const actionCode = action && action.code ? action.code : null;
    const hideUntilReady = !!plugin.startHidden && actionCode !== 'ocr-file' && actionCode !== '__test';
    let win = this.wins.get(plugin.id);
    if (!win || win.isDestroyed()) {
      win = this.createWindow(plugin, hideUntilReady);
    }
    const payload = {
      code: action && action.code ? action.code : (feature ? feature.code : null),
      type: (action && action.type) || 'none',
      payload: action ? action.payload : null,
      option: (action && action.option) || {},
      from: (action && action.from) || 'launcher',
    };
    const send = () => {
      if (win.isDestroyed()) return;
      win.webContents.send('qidian:plugin-enter', payload);
    };
    if (win.webContents.isLoading() || win.webContents.isLoadingMainFrame()) {
      if (!win.pendingEnter) {
        win.webContents.once('did-finish-load', () => {
          const pending = win.pendingEnter;
          win.pendingEnter = null;
          pending?.();
        });
      }
      win.pendingEnter = send;
    } else {
      send();
    }
    if (win.isMinimized()) win.restore();
    if (!hideUntilReady) {
      win.show();
      win.focus();
    }
    return win;
  }

  openById(id, featureCode, action, manager) {
    const plugin = manager.get(id);
    if (!plugin) throw new Error('插件不存在');
    const feature = featureCode ? plugin.features.find((f) => f.code === featureCode) : null;
    return this.open(plugin, feature, action);
  }

  close(id) {
    const win = this.wins.get(id);
    if (win && !win.isDestroyed()) win.destroy();
  }

  closeAll() {
    for (const win of this.wins.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    this.wins.clear();
  }

  has(id) {
    const win = this.wins.get(id);
    return !!win && !win.isDestroyed();
  }
}

function renderError(plugin, message) {
  const escape = value => String(value || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1e1f24;color:#e6e6ea;font-family:"Microsoft YaHei UI",sans-serif}
  .box{max-width:560px;padding:32px;border:1px solid #3a3b45;border-radius:16px;background:#26272e}
  h1{font-size:18px;margin:0 0 12px}code{display:block;margin-top:12px;padding:12px;border-radius:8px;background:#16171b;color:#ff9f9f;word-break:break-all}
  </style></head><body><div class="box"><h1>插件页面加载失败：${escape(plugin.name)}</h1><p>入口：${escape(plugin.main)}</p><code>${escape(message)}</code></div></body></html>`;
}

module.exports = { PluginWindows };
