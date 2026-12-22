'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { app, shell, protocol } = require('electron');
const { appIndexFile, iconCacheDir } = require('./paths');
const { pinyinIndex } = require('./pinyin');

const INDEX_TTL = 10 * 60 * 1000;
const INDEX_VERSION = 11;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

// 开始菜单快捷方式：直接读文件 + shell.readShortcutLink，不启动 PowerShell
const SKIP_RE = /uninstall|卸载|readme|read me|help|帮助|license|许可协议|website|网站主页|manual|用户手册|changelog|更新日志|release note|发行说明/i;
const TARGET_SKIP_RE = /unins|uninstall|setup\.exe$|update\.exe$/i;

function applistPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'applist.exe')
    : path.join(app.getAppPath(), 'native', 'applist', 'applist.exe');
}

function walkShortcuts(dir, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkShortcuts(full, out);
    } else if (/\.lnk$/i.test(entry.name)) {
      out.push(full);
    }
  }
}

function collectStartMenuApps() {
  const roots = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];
  const files = [];
  for (const root of roots) walkShortcuts(root, files);

  const items = [];
  for (const file of files) {
    const name = path.basename(file, path.extname(file)).trim();
    if (!name || SKIP_RE.test(name)) continue;
    let shortcut = null;
    try {
      shortcut = shell.readShortcutLink(file);
    } catch (_) {
      continue;
    }
    const target = String(shortcut.target || '');
    if (TARGET_SKIP_RE.test(target)) continue;
    items.push({
      name,
      kind: 'lnk',
      launch: file,
      target,
      args: String(shortcut.args || ''),
      description: String(shortcut.description || ''),
      shortcutIcon: expandEnvPath(shortcut.icon),
      shortcutIconIndex: Number(shortcut.iconIndex || 0),
      iconPath: target && !fs.existsSync(target) ? String(shortcut.icon || '') : '',
    });
  }
  return items;
}

function collectDesktopApps() {
  const roots = [];
  try { roots.push(app.getPath('desktop')); } catch (_) { /* ignore */ }
  const publicDesktop = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
  if (!roots.includes(publicDesktop)) roots.push(publicDesktop);

  const items = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(root, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      const name = path.basename(entry.name, ext).trim();
      if (!name || SKIP_RE.test(name)) continue;

      if (ext === '.lnk') {
        let shortcut = null;
        try {
          shortcut = shell.readShortcutLink(full);
        } catch (_) {
          continue;
        }
        const target = String(shortcut.target || '');
        if (TARGET_SKIP_RE.test(target)) continue;
        items.push({
          name,
          kind: 'lnk',
          launch: full,
          target,
          args: String(shortcut.args || ''),
          description: String(shortcut.description || ''),
          shortcutIcon: expandEnvPath(shortcut.icon),
          shortcutIconIndex: Number(shortcut.iconIndex || 0),
          iconPath: target && !fs.existsSync(target) ? String(shortcut.icon || '') : '',
        });
      } else if (ext === '.exe') {
        if (/^(setup|install|unins|update)/i.test(name)) continue;
        items.push({
          name,
          kind: 'lnk',
          launch: full,
          target: full,
          args: '',
          description: '桌面程序',
          iconPath: '',
        });
      }
    }
  }
  return items;
}

function runApplist() {
  return new Promise((resolve) => {
    const exe = applistPath();
    if (!fs.existsSync(exe)) {
      resolve({ ok: false });
      return;
    }
    try {
      fs.mkdirSync(iconCacheDir(), { recursive: true });
    } catch (_) { /* ignore */ }
    execFile(exe, ['--icons', iconCacheDir(), '--size', '96'], {
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout) => {
      if (err) {
        console.error('[apps] applist 失败:', err.message);
        resolve({ ok: false });
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout || '').trim() || '{}');
        resolve(Array.isArray(parsed.items) ? { ok: true, items: parsed.items } : { ok: false });
      } catch (parseErr) {
        console.error('[apps] applist 解析失败:', parseErr.message);
        resolve({ ok: false });
      }
    });
  });
}

async function collectUwpApps(takenNames) {
  const result = await runApplist();
  if (!result.ok) return null;
  const raw = result.items;
  const items = [];
  for (const entry of raw) {
    const name = String(entry.name || '').trim();
    const aumid = String(entry.aumid || '').trim();
    if (!name || !aumid || SKIP_RE.test(name)) continue;
    if (aumid.includes(':\\') || aumid.includes('/')) continue;
    if (takenNames.has(name.toLowerCase())) continue;  // 开始菜单里已有同名快捷方式
    items.push({
      name,
      kind: 'uwp',
      launch: aumid,
      target: '',
      args: '',
      description: 'Windows 应用',
      iconPath: String(entry.icon || ''),
    });
  }
  return items;
}
function hashId(input) {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 14);
}

function encodeIconPath(p, index = 0) {
  if (!p) return '';
  // ?v= 仅用于打掉 Chromium 旧图标缓存；协议处理只读 pathname
  return `appicon://icon/${Buffer.from(p, 'utf8').toString('base64url')}?v=${INDEX_VERSION}&i=${index}`;
}

function expandEnvPath(input) {
  return String(input || '').replace(/%([^%]+)%/g, (whole, name) => {
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === String(name).toLowerCase());
    return key ? process.env[key] : whole;
  });
}

function isStandaloneIconFile(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 4) return false;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(8);
    let n = 0;
    try { n = fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    if (n >= 4 && head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0) return true; // ICO/CUR
    if (n >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return true; // PNG
    if (n >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true; // JPEG
    if (n >= 2 && head[0] === 0x42 && head[1] === 0x4d) return true; // BMP
    if (n >= 4 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return true; // GIF
    return false;
  } catch (_) {
    return false;
  }
}

function sniffIconMime(head) {
  if (head.length >= 4 && head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0) return 'image/x-icon';
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
  if (head.length >= 4 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return 'image/gif';
  return '';
}

function decorateApp(item) {
  const name = String(item.name || '');
  const pinyin = pinyinIndex(name);
  let iconSource = '';
  let iconIndex = 0;
  if (item.kind === 'lnk') {
    // 优先使用快捷方式自己的图标（安装器生成的 ProductIcon 等）；有些程序的
    // exe 本身没有图标资源，读 target 只能拿到 Windows 默认窗口图标（如 CC Switch）。
    if (item.shortcutIcon && fs.existsSync(item.shortcutIcon)) {
      iconSource = item.shortcutIcon;
      iconIndex = isStandaloneIconFile(item.shortcutIcon) ? 0 : Number(item.shortcutIconIndex || 0);
    }
    else if (item.target && fs.existsSync(item.target)) iconSource = item.target;
    else if (item.iconPath) iconSource = item.iconPath;
    else if (item.launch) iconSource = item.launch;
  } else if (item.kind === 'uwp') {
    iconSource = item.iconPath || '';
  }
  return {
    ...item,
    name,
    iconPath: iconSource,
    iconIndex,
    icon: iconSource ? encodeIconPath(iconSource, iconIndex) : '',
    pyFull: pinyin.full,
    pyInitials: pinyin.initials,
    search: `${name} ${path.basename(item.target || '')}`.toLowerCase(),
  };
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
    throw err;
  }
}

function validPng(buf) {
  return buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47;
}

function insideDir(base, file) {
  const rel = path.relative(base, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function inCache(file) {
  return insideDir(iconCacheDir(), file);
}

class AppIndex {
  constructor() {
    this.items = [];
    this.loadedAt = 0;
    this.refreshing = null;
    this.iconMemo = new Map();
    this.iconPending = new Map();
    this.protocolReady = false;
    this.uwpItems = [];
    this.quickAt = 0;
    this.uwpAt = 0;
    this.quickRefreshing = null;
    this.refreshGen = 0;
    this.iconWorkers = 0;
    this.iconQueue = [];
    this.watchers = [];
    this.watchTimer = null;
  }

  /** 注册自定义图标协议：appicon://icon/<base64url(path)> */
  registerProtocol() {
    if (this.protocolReady) return;
    protocol.handle('appicon', async (request) => {
      try {
        const url = new URL(request.url);
        const b64 = url.pathname.replace(/^\/+/, '');
        if (!b64) return new Response('', { status: 404 });
        const file = Buffer.from(b64, 'base64url').toString('utf8');
        if (!path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
          return new Response('', { status: 403 });
        }
        const fromCache = inCache(file);
        const matched = fromCache ? null : this.items.find(item => item.iconPath && !path.relative(item.iconPath, file));
        if (!fromCache && !matched) {
          return new Response('', { status: 403 });
        }
        if (!fs.existsSync(file)) return new Response('', { status: 404 });
        if (fs.lstatSync(file).isSymbolicLink()) return new Response('', { status: 403 });
        const realFile = fs.realpathSync(file);
        if (fromCache) {
          const realCache = fs.realpathSync(iconCacheDir());
          if (!insideDir(realCache, realFile)) return new Response('', { status: 403 });
        } else if (path.relative(fs.realpathSync(matched.iconPath), realFile)) {
          return new Response('', { status: 403 });
        }
        const iconIndex = Number(url.searchParams.get('i') || 0) || 0;
        const ext = path.extname(file).toLowerCase();
        if (IMAGE_MIME[ext] && fs.existsSync(file)) {
          return new Response(fs.readFileSync(file), {
            status: 200,
            headers: { 'content-type': IMAGE_MIME[ext], 'cache-control': 'max-age=86400' },
          });
        }
        // 无扩展名的图标文件（例如 MSI 的 ProductIcon）按文件头识别
        if (!IMAGE_MIME[ext] && fs.existsSync(file) &&
            !['.exe', '.dll', '.ocx', '.cpl', '.msc', '.lnk', '.url'].includes(ext)) {
          try {
            const fd = fs.openSync(file, 'r');
            const head = Buffer.alloc(8);
            let n = 0;
            try { n = fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
            const mime = sniffIconMime(head.subarray(0, n));
            if (mime) {
              return new Response(fs.readFileSync(file), {
                status: 200,
                headers: { 'content-type': mime, 'cache-control': 'max-age=86400' },
              });
            }
          } catch (_) { /* fall through to getFileIcon */ }
        }
        const png = await this.getIcon(file, iconIndex);
        if (!png) return new Response('', { status: 404 });
        return new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png', 'cache-control': 'max-age=86400' },
        });
      } catch (err) {
        return new Response('', { status: 500 });
      }
    });
    this.protocolReady = true;
  }

  async getIcon(file, index = 0) {
    if (!file || !fs.existsSync(file)) return null;
    const key = crypto.createHash('sha1').update(`${file}|${index}|${INDEX_VERSION}`).digest('hex');
    if (this.iconMemo.has(key)) return this.iconMemo.get(key);
    if (!this.iconPending.has(key)) {
      const pending = this.loadIcon(file, index, key).finally(() => this.iconPending.delete(key));
      this.iconPending.set(key, pending);
    }
    return this.iconPending.get(key);
  }

  async loadIcon(file, index, key) {
    const cacheFile = path.join(iconCacheDir(), `${key}.png`);
    try {
      if (fs.existsSync(cacheFile)) {
        const buf = fs.readFileSync(cacheFile);
        if (!validPng(buf)) throw new Error('图标缓存损坏');
        this.iconMemo.set(key, buf);
        return buf;
      }
    } catch (_) { /* ignore */ }

    // Electron 的 app.getFileIcon 在 Windows 上会把不少带图标的 exe 返回为
    // 通用窗口图标（DeepSeek / Excel / 启点 / Clash Verge 等）。改用原生
    // applist.exe 调 PrivateExtractIconsW，按 shortcut 的 iconIndex 精确取图。
    let nativePng = await this.extractIconNative(file, key, index);
    // 少数 Windows 工具主 exe 没有图标资源（如 Application Verifier），
    // 真实图标在旁边的 *UI.dll 里。
    if (!nativePng && path.extname(file).toLowerCase() === '.exe') {
      const stem = file.slice(0, -4);
      const candidates = [`${stem}UI.dll`, `${stem}UI.exe`];
      // SysWOW64 里经常没有伴随的 UI 资源 DLL，但同工具的 System32 版本有
      if (path.dirname(file).toLowerCase().endsWith(`${path.sep}syswow64`)) {
        const systemDir = path.join(path.dirname(path.dirname(file)), 'System32');
        candidates.push(path.join(systemDir, `${path.basename(stem)}UI.dll`));
      }
      for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        nativePng = await this.extractIconNative(candidate, key, 0);
        if (nativePng) break;
      }
    }
    if (nativePng) {
      this.iconMemo.set(key, nativePng);
      return nativePng;
    }
    try {
      const image = await app.getFileIcon(file, { size: 'normal' });
      if (image && !image.isEmpty()) {
        const png = image.toPNG();
        fs.mkdirSync(iconCacheDir(), { recursive: true });
        atomicWrite(cacheFile, png);
        this.iconMemo.set(key, png);
        return png;
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  async extractIconNative(file, key, index) {
    if (this.iconWorkers >= 4) await new Promise(resolve => this.iconQueue.push(resolve));
    else this.iconWorkers++;
    try { return await this.runIconWorker(file, key, index); }
    finally {
      const next = this.iconQueue.shift();
      if (next) next();
      else this.iconWorkers--;
    }
  }

  runIconWorker(file, key, index) {
    return new Promise((resolve) => {
      const exe = applistPath();
      if (!fs.existsSync(exe)) { resolve(null); return; }
      const cacheFile = path.join(iconCacheDir(), `${key}.png`);
      try { fs.mkdirSync(iconCacheDir(), { recursive: true }); } catch (_) { /* ignore */ }
      const tmp = cacheFile + '.' + process.pid + '.tmp';
      execFile(exe, [
        '--icon-file', file,
        '--icon-index', String(index),
        '--icon-out', tmp,
        '--size', '96',
      ], { windowsHide: true, timeout: 8000 }, (err) => {
        try {
          if (err) return resolve(null);
          const buf = fs.readFileSync(tmp);
          if (!validPng(buf)) return resolve(null);
          fs.renameSync(tmp, cacheFile);
          resolve(buf);
        } catch { resolve(null); }
        finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
      });
    });
  }

  load() {
    try {
      if (fs.existsSync(appIndexFile())) {
        const data = JSON.parse(fs.readFileSync(appIndexFile(), 'utf8'));
        if (Array.isArray(data.items)) {
          this.items = data.items.map((item) => decorateApp(item));
          this.loadedAt = data.version === INDEX_VERSION ? (data.at || 0) : 0;
          this.uwpItems = Array.isArray(data.uwp) ? data.uwp : [];
          this.quickAt = this.loadedAt;
          // 旧缓存没有 uwp 字段时强制补一次 UWP 枚举
          this.uwpAt = Number(data.uwpAt) || 0;
        }
      }
    } catch (err) {
      console.error('[apps] 索引缓存损坏:', err.message);
    }
    return this.items;
  }

  /** 只重扫开始菜单 + 桌面，保留已缓存的 UWP 项 */
  refreshQuick() {
    if (this.refreshing) return this.refreshing;
    if (!this.quickRefreshing) {
      this.quickRefreshing = this.scanApps(false).finally(() => { this.quickRefreshing = null; });
    }
    return this.quickRefreshing;
  }

  /** 开始菜单/桌面/公共桌面有变化时自动重扫，新装应用几秒内可见 */
  startWatching() {
    if (this.watchers.length) return;
    const roots = [
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      (() => { try { return app.getPath('desktop'); } catch (_) { return ''; } })(),
      path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
    ].filter(Boolean);
    for (const dir of roots) {
      try {
        const watcher = fs.watch(dir, { recursive: true, persistent: false }, () => this.scheduleQuickRefresh());
        watcher.on('error', () => {});
        this.watchers.push(watcher);
      } catch (_) { /* 某些目录不支持递归监听，忽略 */ }
    }
  }

  scheduleQuickRefresh() {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      this.refreshQuick().catch(() => {});
    }, 700);
    if (this.watchTimer.unref) this.watchTimer.unref();
  }

  async ensureFresh() {
    const now = Date.now();
    if (!this.items.length) {
      await this.refreshQuick();
      this.refresh().catch(() => {});
      return this.items;
    }
    if (now - this.quickAt > 30000) this.refreshQuick().catch(() => {});
    if (now - this.uwpAt > 30 * 60 * 1000) this.refresh().catch(() => {});
    return this.items;
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (this.quickRefreshing || Promise.resolve())
      .then(() => this.scanApps(true)).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async scanApps(full) {
    const gen = ++this.refreshGen;
    const build = (entries) => {
      const seen = new Set();
      const items = [];
      for (const entry of entries) {
        const name = String(entry.name || '').trim();
        const launch = String(entry.launch || '');
        if (!name || !launch) continue;
        const keyTarget = String(entry.kind === 'uwp' ? launch : (entry.target || launch)).toLowerCase();
        const dedupe = `${name.toLowerCase()}|${keyTarget}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        items.push(decorateApp({
          id: hashId(dedupe),
          name,
          kind: entry.kind === 'uwp' ? 'uwp' : 'lnk',
          launch,
          target: entry.target || '',
          args: entry.args || '',
          description: entry.description || (entry.kind === 'uwp' ? 'Windows 应用' : ''),
          iconPath: entry.iconPath || '',
          shortcutIcon: entry.shortcutIcon || '',
          shortcutIconIndex: Number(entry.shortcutIconIndex || 0),
        }));
      }
      items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
      return items;
    };
    const save = (items) => {
      this.items = items;
      this.loadedAt = Date.now();
      try {
        atomicWrite(appIndexFile(), JSON.stringify({ version: INDEX_VERSION, at: this.loadedAt, items, uwp: this.uwpItems, uwpAt: this.uwpAt }));
      } catch (_) { /* ignore */ }
    };

    try {
      // 第一阶段：开始菜单 + 桌面，同步完成，保证冷启动也能立刻搜到
      const quick = collectStartMenuApps().concat(collectDesktopApps());
      const quickItems = build(quick.concat(this.uwpItems));
      save(quickItems);
      this.quickAt = Date.now();

      if (!full) return this.items;
      // 第二阶段：UWP 应用（需要调用 applist.exe，可能较慢）
      const taken = new Set(quick.map((item) => item.name.toLowerCase()));
      const uwpItems = await collectUwpApps(taken);
      if (!uwpItems || gen !== this.refreshGen) return this.items;
      this.uwpItems = uwpItems;
      this.uwpAt = Date.now();
      save(build(quick.concat(uwpItems)));
    } catch (err) {
      console.error('[apps] 索引刷新失败:', err.message);
    }
    return this.items;
  }
  search(query, limit = 8) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const scored = [];
    for (const item of this.items) {
      const name = item.name.toLowerCase();
      let score = 0;
      if (name === q) score = 1000;
      else if (name.startsWith(q)) score = 900 - name.length;
      else if (name.includes(q)) score = 780 - name.indexOf(q);
      else {
        const pyFull = item.pyFull || '';
        const pyInitials = item.pyInitials || '';
        if (pyInitials && pyInitials === q) score = 920;
        else if (pyFull && pyFull === q) score = 900;
        else if (pyInitials && pyInitials.startsWith(q)) score = 860 - Math.min(80, pyInitials.length - q.length);
        else if (pyFull && pyFull.startsWith(q)) score = 830 - Math.min(80, pyFull.length - q.length);
        else if (item.search.includes(q)) score = 620;
        else if (q.length >= 3 && isSubsequence(q, name)) score = 500 - (name.length - q.length);
      }
      if (score > 0) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, 'zh-Hans-CN'));
    const seenNames = new Set();
    const unique = [];
    for (const entry of scored) {
      const key = entry.item.name.trim().toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      unique.push(entry);
    }
    return unique.slice(0, limit).map((s) => s.item);
  }

  getById(id) {
    return this.items.find((x) => x.id === id) || null;
  }

  findByName(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    return this.items.find((x) => String(x.name || '').toLowerCase() === key) ||
      this.items.find((x) => String(x.name || '').toLowerCase().includes(key)) || null;
  }

  async launch(item) {
    if (!item) return { ok: false, error: '应用不存在' };
    try {
      if (item.kind === 'uwp') {
        const child = spawn('explorer.exe', [`shell:AppsFolder\\${item.launch}`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        return new Promise(resolve => {
          child.once('error', err => resolve({ ok: false, error: err.message }));
          child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
        });
      }
      const errMsg = await shell.openPath(item.launch);
      if (errMsg) return { ok: false, error: errMsg };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

function isSubsequence(needle, haystack) {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

module.exports = { AppIndex, isSubsequence };
