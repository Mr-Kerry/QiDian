'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  globalShortcut,
  nativeImage,
  protocol,
  screen,
  shell,
} = require('electron');

const APP_NAME = '启点';
const PROFILE_NAME = 'QiDian';

app.setName(PROFILE_NAME);
app.setAppUserModelId('com.yg.qidian');
process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';

const IS_SELF_TEST = process.argv.includes('--self-test');
let resolvedUserData = '';
if (IS_SELF_TEST) {
  // 自检使用独立配置目录，绝不能修改用户的 settings.json / 插件 / 快捷键
  resolvedUserData = app.isPackaged
    ? path.join(os.tmpdir(), 'qidian-selftest-profile')
    : path.join(__dirname, '..', '..', '.scratch', 'selftest-profile');
} else {
  const appData = app.getPath('appData');
  resolvedUserData = path.join(appData, PROFILE_NAME);
}
try { fs.mkdirSync(resolvedUserData, { recursive: true }); } catch (_) { /* ignore */ }
app.setPath('userData', resolvedUserData);

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'appicon',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

const { JsonStore } = require('./json-store');
const { AppIndex } = require('./app-index');
const { PluginManager } = require('./plugin-manager');
const { PluginWindows } = require('./plugin-window');
const { ScreenCapture } = require('./capture');
const { CaptureHost } = require('./capture-host');
const { FeatureHotkeys } = require('./feature-hotkeys');
const { Updater } = require('./updater');
const { registerIpc } = require('./ipc');
const { assetsDir, settingsFile } = require('./paths');
const { runSelfTest } = require('./selftest');

const START_HIDDEN = process.argv.includes('--hidden');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let settings = null;
let appIndex = null;
let pluginManager = null;
let pluginWindows = null;
let capture = null;
let captureHost = null;
let featureHotkeys = null;
let updater = null;
let launcherWin = null;
let tray = null;
let refreshTrayMenu = () => {};
let hotkeyRegistered = false;
let activeHotkey = '';
let suppressBlur = false;
let suppressBlurForCapture = false;
let launcherShownAt = 0;
let launcherView = 'search';
let launcherViewBeforeCapture = 'search';
let launcherHiddenForCapture = false;
let launcherStickyUntil = 0;
let captureSuppressTimer = null;
let foregroundWatcher = null;
let lastForeground = null;
let launcherFocusedAt = 0;

function focusExePath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'focus.exe')
    : path.join(app.getAppPath(), 'native', 'focus', 'focus.exe');
}

function launcherHandle(win) {
  try {
    const buf = win.getNativeWindowHandle();
    return buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
  } catch (_) {
    return null;
  }
}

// 用原生小工具读真实前台窗口：Electron 的 isFocused 在焦点被系统拒绝时会误报
let watcherRetries = 0;
function restartWatcher() {
  foregroundWatcher = lastForeground = null;
  if (!quitting && watcherRetries < 3) setTimeout(startForegroundWatcher, 500 * 2 ** watcherRetries++);
}

function startForegroundWatcher() {
  if (quitting) return;
  if (process.platform !== 'win32' || foregroundWatcher) return;
  const exe = focusExePath();
  if (!fs.existsSync(exe)) return;
  try {
    foregroundWatcher = spawn(exe, ['--watch'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) {
    return restartWatcher();
  }
  foregroundWatcher.stdout.setEncoding('utf8');
  let pending = '';
  foregroundWatcher.stdout.on('data', (chunk) => {
    pending += chunk;
    let idx = pending.indexOf('\n');
    while (idx >= 0) {
      const line = pending.slice(0, idx).trim();
      pending = pending.slice(idx + 1);
      if (line) {
        try { lastForeground = BigInt(line); } catch (_) { /* ignore */ }
      }
      idx = pending.indexOf('\n');
    }
  });
  foregroundWatcher.on('error', err => console.warn('[focus]', err.message));
  foregroundWatcher.once('close', restartWatcher);
}

function activateLauncher(win) {
  const handle = launcherHandle(win);
  if (handle === null) return;
  const exe = focusExePath();
  if (!fs.existsSync(exe)) return;
  try {
    const child = spawn(exe, ['--activate', handle.toString()], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (_) { /* ignore */ }
}
let launcherVisibleBeforeCapture = false;
let quitting = false;

const DEFAULTS = {
  hotkey: 'Alt+Space',
  theme: 'dark',
  autoStart: false,
  hideOnBlur: true,
  disabledPlugins: [],
  recent: [],
  pluginWindows: {},
  // 截图插件随安装包内置；新装用户默认 F1 即可截图，无需手动再绑快捷键
  featureHotkeys: { 'screenshot:snip': 'F1' },
  updateUrl: '',
  autoSave: false,
  autoSaveDir: '',
  autoSaveTemplate: 'QiDian_%Y%m%d_%H%M%S',
  webSearchEnabled: true,
  webSearchUrl: 'https://www.bing.com/search?q={q}',
  usage: {},
};

function getLauncher() {
  return launcherWin && !launcherWin.isDestroyed() ? launcherWin : null;
}

function positionLauncher() {
  const win = getLauncher();
  if (!win) return;
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const width = Math.min(820, Math.max(680, Math.round(wa.width * 0.52)));
  // getBounds() can round outward at fractional display scales.
  win.launcherWidth = width;
  const height = 68;
  const x = Math.round(wa.x + (wa.width - width) / 2);
  const y = Math.round(wa.y + Math.max(40, wa.height * 0.18));
  win.setBounds({ x, y, width, height }, false);
}

// Clip the fully painted window once. The renderer draws only the border arc.
function shapeLauncher(win) {
  if (process.platform !== 'win32') return;
  const [width, height] = win.getSize();
  const radius = 16;
  const rows = [{ x: 0, y: radius, width, height: height - 2 * radius }];
  for (let y = 0; y < radius; y++) {
    const dy = radius - y - 0.5;
    const x = Math.round(radius - Math.sqrt(radius * radius - dy * dy));
    const row = { x, y, width: width - 2 * x, height: 1 };
    rows.push(row, { ...row, y: height - y - 1 });
  }
  win.setShape(rows);
}

function createLauncher() {
  if (launcherWin && !launcherWin.isDestroyed()) return launcherWin;
  launcherWin = new BrowserWindow({
    width: 780,
    height: 68,
    show: false,
    frame: false,
    transparent: process.platform !== 'win32',
    backgroundColor: process.platform !== 'win32' ? '#00000000'
      : settings.get('theme', 'dark') === 'light' ? '#f5f7fb' : '#14171e',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    title: APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'launcher.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  shapeLauncher(launcherWin);
  launcherWin.on('resize', () => shapeLauncher(launcherWin));
  launcherWin.setMenu(null);
  launcherWin.setMenuBarVisibility(false);
  launcherWin.loadFile(path.join(__dirname, '..', 'renderer', 'launcher', 'index.html'));

  launcherWin.on('blur', () => {
    if (!settings || !settings.get('hideOnBlur', true)) return;
    if (Date.now() < launcherStickyUntil) return;
    if (suppressBlur || suppressBlurForCapture) return;
    if (launcherWin.webContents.isDevToolsOpened()) return;
    if (IS_SELF_TEST) return;
    setTimeout(() => {
      if (!launcherWin || launcherWin.isDestroyed()) return;
      if (!launcherWin.isFocused() && !suppressBlur && !suppressBlurForCapture) launcherWin.hide();
    }, 120);
  });

  launcherWin.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      launcherWin.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  // 隐藏时就清空页面，避免下次 Alt+Space 时在 'shown' 消息处理前先露出上一次的结果。
  launcherWin.on('hide', () => {
    if (!launcherWin || launcherWin.isDestroyed()) return;
    try { launcherWin.webContents.send('launcher:hidden'); } catch (_) { /* ignore */ }
  });

  launcherWin.webContents.on('will-navigate', event => event.preventDefault());
  launcherWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(err => console.warn(err.message));
    return { action: 'deny' };
  });

  launcherWin.on('closed', () => {
    launcherWin = null;
  });

  return launcherWin;
}

function showLauncher(options = {}) {
  const win = createLauncher();
  launcherShownAt = Date.now();
  launcherFocusedAt = 0;
  launcherStickyUntil = 0;
  suppressBlurForCapture = false;
  if (captureSuppressTimer) { clearTimeout(captureSuppressTimer); captureSuppressTimer = null; }
  positionLauncher();
  if (options.view) {
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b);
    const wa = display.workArea;
    const height = Math.min(650, wa.height - 24);
    const y = Math.min(b.y, wa.y + wa.height - height - 8);
    win.setBounds({ x: b.x, y, width: win.launcherWidth, height }, false);
  }
  win.show();
  win.focus();
  activateLauncher(win);
  // 原生激活小工具退出时可能把前台还给上一个窗口，稍后再抢一次焦点
  setTimeout(() => {
    if (!win.isDestroyed() && win.isVisible() && !win.isFocused()) win.focus();
  }, 160);
  setTimeout(() => {
    if (!win.isDestroyed() && win.isVisible() && !win.isFocused()) win.focus();
  }, 420);
  const shownPayload = { view: options.view || 'search' };
  // 首次显示时页面可能还没加载完，直接 send 会丢掉事件，界面就空白一片
  if (win.webContents.isLoadingMainFrame()) {
    if (!win.pendingShown) {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) win.webContents.send('launcher:shown', win.pendingShown);
        win.pendingShown = null;
      });
    }
    win.pendingShown = shownPayload;
  } else {
    win.webContents.send('launcher:shown', shownPayload);
  }
  if (IS_SELF_TEST) return;
  win.setAlwaysOnTop(true, 'floating');
}

function hideLauncher() {
  const win = getLauncher();
  if (win) win.hide();
}

function prepareLauncherForCapture() {
  const win = getLauncher();
  const visible = !!win && win.isVisible();
  launcherVisibleBeforeCapture = visible;
  launcherViewBeforeCapture = launcherView;
  // 截图期间不要因为失焦把窗口收掉
  suppressBlurForCapture = true;
  if (captureSuppressTimer) clearTimeout(captureSuppressTimer);
  captureSuppressTimer = setTimeout(() => {
    suppressBlurForCapture = false;
    captureSuppressTimer = null;
  }, 150000);

  launcherHiddenForCapture = false;
  // 只有搜索框需要藏起来（它不该出现在截图里）；设置/插件管理保持原样，
  // 用户明确要求“截图时设置页面不要关掉”。
  if (visible && win && launcherView === 'search') {
    win.hide();
    launcherHiddenForCapture = true;
  }
}

function finishLauncherCapture() {
  suppressBlurForCapture = false;
  if (captureSuppressTimer) { clearTimeout(captureSuppressTimer); captureSuppressTimer = null; }
  const wasHidden = launcherHiddenForCapture;
  launcherHiddenForCapture = false;
  launcherVisibleBeforeCapture = false;
  launcherViewBeforeCapture = 'search';

  if (!wasHidden) {
    // 设置/插件管理在截图期间一直开着：结束后把前台抢回来，
    // 避免刚恢复的失焦监听把它立刻收掉。
    const win = getLauncher();
    if (win && !win.isDestroyed() && win.isVisible()) {
      launcherShownAt = Date.now();
      launcherFocusedAt = 0;
      launcherStickyUntil = Date.now() + 2500;
      win.focus();
      activateLauncher(win);
    }
  }
}

function toggleLauncher() {
  const win = getLauncher();
  // 只要窗口可见，热键就负责收起；不再要求“必须有焦点”，否则失焦后会变成再次显示
  if (win && win.isVisible()) {
    win.hide();
    return;
  }
  showLauncher();
}

function applyHotkey(hotkey) {
  const accelerator = String(hotkey || '').trim();
  const old = activeHotkey;
  if (old && accelerator === old) return { ok: true, hotkey: old };
  let error = '';
  try {
    if (!accelerator || accelerator.split('+').some(key => !key.trim())) error = '快捷键格式无效';
    else if (featureHotkeys?.conflicts(accelerator) || globalShortcut.isRegistered(accelerator)) error = '快捷键冲突';
    else if (!globalShortcut.register(accelerator, toggleLauncher)) error = '快捷键注册失败，可能被其它程序占用';
    else {
      if (old) globalShortcut.unregister(old);
      activeHotkey = accelerator;
    }
  } catch (err) { error = err.message; }
  if (error && !old) {
    const fallback = 'Control+Alt+Space';
    try {
      if (!featureHotkeys?.conflicts(fallback) && globalShortcut.register(fallback, toggleLauncher)) {
        activeHotkey = fallback;
        error += '，已回退到 Ctrl+Alt+Space';
      }
    } catch (_) { /* unavailable */ }
  }
  hotkeyRegistered = !!activeHotkey;
  captureHost?.registerHotkeys();
  featureHotkeys?.registerAll();
  refreshTrayMenu();
  return error ? { ok: false, error } : { ok: true, hotkey: accelerator };
}

function notify(body, title = APP_NAME) {
  try {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  } catch (_) { /* ignore */ }
}

function buildTray() {
  let icon;
  try {
    icon = nativeImage.createFromPath(path.join(assetsDir(), 'tray.png'));
  } catch (_) { /* ignore */ }
  if (!icon || icon.isEmpty()) {
    try { icon = nativeImage.createFromPath(path.join(assetsDir(), 'icon.png')); } catch (_) { /* ignore */ }
  }
  tray = new Tray(icon && !icon.isEmpty() ? icon : nativeImage.createEmpty());
  tray.setToolTip(APP_NAME);
  refreshTrayMenu = () => {
    if (!tray || tray.isDestroyed()) return;
    const effective = activeHotkey || settings.get('hotkey', 'Alt+Space');
    const menu = Menu.buildFromTemplate([
      { label: `打开 ${APP_NAME}  (${effective})`, click: () => showLauncher() },
      { label: '设置', click: () => showLauncher({ view: 'settings' }) },
      { type: 'separator' },
      { label: '检查更新', click: async () => { if (updater) await updater.check({ silent: false }); } },
      {
        label: '贴图管理',
        submenu: (() => {
          const items = captureHost ? captureHost.listPins() : [];
          const sub = [];
          if (items.length) {
            for (const item of items) {
              sub.push({
                label: `贴图 ${item.index}  ${item.width}×${item.height} @${item.x},${item.y}`,
                click: () => captureHost.closePin(item.id),
              });
            }
            sub.push({ type: 'separator' });
          } else {
            sub.push({ label: '当前没有贴图', enabled: false });
            sub.push({ type: 'separator' });
          }
          sub.push({ label: '显示所有贴图', click: () => captureHost.showAllPins() });
          sub.push({ label: '隐藏所有贴图', click: () => captureHost.hideAllPins() });
          sub.push({ label: '取消所有贴图穿透', click: () => captureHost.disableAllPinClickThrough() });
          sub.push({ label: '关闭所有贴图', click: () => captureHost.closeAllPins() });
          return sub;
        })(),
      },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
  };
  refreshTrayMenu();
  tray.on('click', toggleLauncher);
  tray.on('double-click', () => showLauncher());
  return tray;
}

async function bootstrap() {
  Menu.setApplicationMenu(null);
  settings = new JsonStore(settingsFile(), DEFAULTS);

  appIndex = new AppIndex();
  appIndex.registerProtocol();
  appIndex.load();
  appIndex.startWatching();

  pluginManager = new PluginManager({ settings });
  pluginManager.seedBundledPlugins();
  pluginManager.scan();

  pluginWindows = new PluginWindows({
    settings,
    onChanged: () => {
      if (quitting || IS_SELF_TEST) return;
      const plugin = pluginManager.plugins.find((item) => item.id === 'screenshot');
      if (!plugin || !plugin.enabled) return;
      // 截图窗口关闭后立即在后台预热一个隐藏窗口，下次快捷键仍然很快
      setTimeout(() => {
        if (!quitting) pluginWindows.preloadPlugin(plugin);
      }, 50);
    },
  });
  capture = new ScreenCapture();
  captureHost = new CaptureHost({
    onPinsChanged: () => refreshTrayMenu(),
    onCaptureFinished: finishLauncherCapture,
    nativeOverlay: !IS_SELF_TEST,
    nativePin: !IS_SELF_TEST,
    settings,
    fallbackCapture: IS_SELF_TEST ? null : capture,
    isScreenshotSender: (event) => pluginWindows.getPluginIdByWebContents(event.sender) === 'screenshot',
  });
  captureHost.register();
  try { captureHost.cleanupTempFiles(); } catch (_) { /* ignore */ }
  updater = new Updater({ settings, notify });
  featureHotkeys = new FeatureHotkeys({
    settings,
    pluginManager,
    pluginWindows,
    hideLauncher,
    prepareCaptureLauncher: prepareLauncherForCapture,
    finishCaptureLauncher: finishLauncherCapture,
    notify,
    getMainHotkey: () => activeHotkey || settings.get('hotkey', 'Alt+Space'),
  });
  // 预加载截图插件页面，按快捷键时直接进入抓屏，省掉创建/加载窗口的时间
  // 启动后静默检查更新（只有配置了更新地址才生效）
  if (!IS_SELF_TEST && updater && updater.feed()) {
    setTimeout(() => { updater.check({ silent: true }).catch(() => {}); }, 6000);
  }
  const screenshotPlugin = pluginManager.plugins.find((plugin) => plugin.id === 'screenshot');
  if (!IS_SELF_TEST && screenshotPlugin) pluginWindows.preloadPlugin(screenshotPlugin);

  if (!IS_SELF_TEST) {
    // 首次抓屏/首次显示全屏覆盖层会初始化 DWM 与抓屏后端，提前预热掉第一次闪帧
    setTimeout(() => {
      captureHost.warmCapture().catch(() => {});
    }, 1800);
  }

  createLauncher();
  buildTray();

  const relaunchApp = async () => {
    quitting = true;
    globalShortcut.unregisterAll();
    try { if (foregroundWatcher) foregroundWatcher.kill(); } catch (_) { /* ignore */ }
    foregroundWatcher = null;
    if (captureHost) {
      try { await captureHost.closeAllPins(true); } catch (_) { /* ignore */ }
      try { captureHost.closeRapidOcr(); } catch (_) { /* ignore */ }
    }
    if (pluginWindows) {
      try { pluginWindows.closeAll(); } catch (_) { /* ignore */ }
    }
    app.relaunch();
    app.exit(0);
  };

  registerIpc({
    settings,
    pluginManager,
    pluginWindows,
    appIndex,
    capture,
    captureHost,
    featureHotkeys,
    updater,
    getLauncher,
    showLauncher,
    hideLauncher,
    notify,
    applyHotkey,
    relaunchApp,
    isHotkeyRegistered: () => hotkeyRegistered,
    getActiveHotkey: () => activeHotkey,
    suppressBlur: (value) => { suppressBlur = !!value; },
    setLauncherView: (view) => { launcherView = String(view || 'search'); },
  });

  const hotkeyResult = applyHotkey(settings.get('hotkey', 'Alt+Space'));
  if (!hotkeyResult.ok) {
    console.error('[hotkey]', hotkeyResult.error);
    setTimeout(() => notify(hotkeyResult.error, '快捷键注册失败'), 1200);
  }

  // 失焦隐藏兜底：有些情况下 Windows 不发 blur（例如焦点被系统对话框拿走又还回来），
  // 用轮询兜住，保证搜索框不会一直挂在最上层关不掉。
  setInterval(() => {
    if (!launcherWin || launcherWin.isDestroyed() || !launcherWin.isVisible()) return;
    if (Date.now() < launcherStickyUntil) return;
    if (!settings.get('hideOnBlur', true)) return;
    if (suppressBlur || suppressBlurForCapture) return;
    if (launcherWin.webContents.isDevToolsOpened()) return;

    const handle = launcherHandle(launcherWin);
    if (lastForeground !== null && handle !== null && lastForeground === handle) {
      launcherFocusedAt = Date.now();
      return;
    }
    if (Date.now() - launcherShownAt < 1200) return;

    if (launcherWin.isFocused()) {
      launcherFocusedAt = Date.now();
      return;
    }
    if (lastForeground === null || handle === null) return;
    const lostFocus = launcherFocusedAt > 0 && Date.now() - launcherFocusedAt > 250;
    const neverFocused = launcherFocusedAt === 0 && Date.now() - launcherShownAt > 3000;
    if (lostFocus || neverFocused) launcherWin.hide();
  }, 300);

  startForegroundWatcher();

  appIndex.ensureFresh().then((items) => {
    const win = getLauncher();
    if (win) win.webContents.send('launcher:refresh');
    console.log(`[apps] 已加载 ${items.length} 个应用`);
  }).catch((err) => console.error('[apps]', err.message));

  if (IS_SELF_TEST) {
    await runSelfTest({
      app,
      showLauncher,
      launcherWin: getLauncher(),
      pluginManager,
      pluginWindows,
      appIndex,
      capture,
      captureHost,
      featureHotkeys,
      updater,
      appRoot: path.join(__dirname, '..', '..'),
    });
    return;
  }

  if (!START_HIDDEN) {
    launcherWin.webContents.once('did-finish-load', () => {
      setTimeout(() => showLauncher(), 60);
    });
  }
}

if (gotLock) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--hidden')) return;
    showLauncher();
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[boot] 启动失败:', err);
    app.exit(1);
  });

  app.on('window-all-closed', (event) => {
    // 常驻托盘，不因窗口全部关闭而退出
    if (quitting) app.quit();
  });

  app.on('before-quit', event => {
    if (quitting) return;
    quitting = true;
    globalShortcut.unregisterAll();
    if (captureHost) {
      const pending = captureHost.closeAllPins(true);
      if (pending?.then) {
        event.preventDefault();
        pending.finally(() => app.quit());
      }
      captureHost.closeRapidOcr();
    }
    if (pluginWindows) pluginWindows.closeAll();
  });

  app.on('will-quit', () => {
    try { if (foregroundWatcher) foregroundWatcher.kill(); } catch (_) { /* ignore */ }
    foregroundWatcher = null;
    globalShortcut.unregisterAll();
  });

  app.on('activate', () => {
    showLauncher();
  });
}
