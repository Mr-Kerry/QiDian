'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const asar = require('@electron/asar');
const { app } = require('electron');
const { pluginsDir, optionalPluginsDir, seedPluginsDir, writableTempDir } = require('./paths');

// Electron 的 fs 补丁会把 .asar 当成目录；读写 asar 归档本体必须走 original-fs
let originalFs = null;
try {
  originalFs = require('original-fs');
} catch (_) {
  originalFs = null;
}
const rawFs = originalFs || fs;

const PKG_EXT = ['.upx', '.zip'];
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
};

function safeFileName(name) {
  const cleaned = String(name || 'plugin').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '');
  return cleaned || `plugin-${Date.now()}`;
}

function inside(base, file) {
  const rel = path.relative(base, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function pluginPath(base, rel) {
  const file = path.resolve(base, rel);
  if (path.win32.isAbsolute(rel) || rel.includes(':') || !inside(base, file)) throw new Error('插件路径越界');
  if (!(/\.asar$/i.test(base) && rawFs.statSync(base).isFile())) {
    let parent = file;
    while (!fs.existsSync(parent) && inside(base, parent)) parent = path.dirname(parent);
    if (parent !== path.resolve(base) && !inside(fs.realpathSync(base), fs.realpathSync(parent))) throw new Error('插件链接越界');
  }
  return file;
}

function readImageDataUrl(base, rel) {
  if (!rel) return null;
  try {
    const abs = pluginPath(base, rel);
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    const ext = path.extname(abs).toLowerCase();
    const mime = MIME[ext];
    if (!mime) return null;
    const buf = fs.readFileSync(abs);
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (_) {
    return null;
  }
}

function normalizeCommands(cmds) {
  const out = [];
  const list = Array.isArray(cmds) ? cmds : (typeof cmds === 'string' ? [cmds] : []);
  for (const cmd of list) {
    if (typeof cmd === 'string' && cmd.trim()) {
      out.push({ text: cmd.trim(), type: null });
    } else if (cmd && typeof cmd === 'object') {
      const text = cmd.label || cmd.cmd || cmd.text;
      if (text) out.push({ text: String(text).trim(), type: cmd.type || null });
    }
  }
  return out;
}

class PluginManager {
  constructor({ settings }) {
    this.settings = settings;
    this.dir = pluginsDir();
    this.plugins = [];
    this.errors = [];
    this._seq = 0;
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** 打包后首次启动：把内置插件复制到用户插件目录；版本更高时覆盖更新 */
  seedBundledPlugins() {
    if (!app.isPackaged) return;
    const seed = seedPluginsDir();
    if (!seed || !fs.existsSync(seed)) return;
    this.ensureDir();
    for (const entry of fs.readdirSync(seed, { withFileTypes: true })) {
      const src = path.join(seed, entry.name);
      const dest = path.join(this.dir, entry.name);
      try {
        if (!fs.existsSync(dest)) {
          fs.cpSync(src, dest, { recursive: true });
          continue;
        }
        let srcMeta = null;
        let destMeta = null;
        try { srcMeta = this.readManifest(src); } catch (_) { continue; }
        try { destMeta = this.readManifest(dest); } catch (_) { destMeta = null; }
        if (destMeta && srcMeta.id !== destMeta.id) throw new Error('内置插件目录冲突');
        const needUpdate = !destMeta || compareVersion(srcMeta.version, destMeta.version) > 0;
        if (!needUpdate) continue;

        // 不要先删除整个目录：旧插件可能正在运行或被系统扫描，Windows 会 EBUSY。
        // 直接把新文件覆盖进去，失败也至少保留可用插件。
        fs.cpSync(src, dest, { recursive: true, force: true });
        console.log(`[plugins] 已更新内置插件 ${entry.name}: ${destMeta ? destMeta.version : 'missing'} -> ${srcMeta.version}`);

        // 新版插件不再需要旧资源目录，尽力清理。
        if (!fs.existsSync(path.join(src, 'resources')) && fs.existsSync(path.join(dest, 'resources'))) {
          try { fs.rmSync(path.join(dest, 'resources'), { recursive: true, force: true }); } catch (err) {
            console.warn('[plugins] 旧资源目录暂时无法清理:', err.message);
          }
        }
      } catch (err) {
        console.error('[plugins] 内置插件复制/更新失败:', entry.name, err.message);
      }
    }
  }

  readManifest(base) {
    const manifestPath = pluginPath(base, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      throw Object.assign(new Error('缺少 plugin.json'), { code: 'ENOMANIFEST' });
    }
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw Object.assign(new Error('plugin.json 格式错误'), { code: 'EBADMANIFEST' });
    }
    const id = String(manifest.name || manifest.pluginName || path.basename(base, path.extname(base))).trim();
    if (!id || ['__proto__', 'constructor', 'prototype'].includes(id)) throw new Error('插件 ID 无效');
    for (const icon of [manifest.icon, manifest.logo, ...(Array.isArray(manifest.features) ? manifest.features.map(f => f?.icon) : [])]) {
      if (icon) pluginPath(base, String(icon));
    }
    const pluginName = String(manifest.pluginName || manifest.name || id).trim();
    const mainRel = String(manifest.main || 'index.html');
    if (!fs.existsSync(pluginPath(base, mainRel))) {
      throw Object.assign(new Error(`入口文件不存在: ${mainRel}`), { code: 'ENOMAIN' });
    }
    const preloadRel = manifest.preload ? String(manifest.preload) : '';
    const preloadAbs = preloadRel ? pluginPath(base, preloadRel) : '';
    if (preloadAbs && !fs.existsSync(preloadAbs)) {
      throw Object.assign(new Error(`preload 不存在: ${preloadRel}`), { code: 'ENOPRELOAD' });
    }
    return {
      id,
      pluginName,
      description: String(manifest.description || ''),
      version: String(manifest.version || '1.0.0'),
      author: String(manifest.author || ''),
      homepage: String(manifest.homepage || ''),
      logoRel: manifest.logo ? String(manifest.logo) : '',
      main: mainRel,
      preload: preloadRel,
      preloadAbs,
      width: Number(manifest.width) || 0,
      height: Number(manifest.height) || 0,
      featuresRaw: Array.isArray(manifest.features) ? manifest.features : [],
      manifest,
    };
  }

  makePlugin(base, packaged) {
    const meta = this.readManifest(base);
    const disabled = this.settings.get('disabledPlugins', []);
    const id = meta.id;
    const logo = readImageDataUrl(base, meta.logoRel) || readImageDataUrl(base, 'logo.png');
    const features = meta.featuresRaw
      .filter((f) => f && (f.code || f.cmds))
      .map((f, index) => {
        const code = String(f.code || `feature-${index}`);
        const explain = String(f.explain || meta.pluginName || code);
        const icon = f.icon ? readImageDataUrl(base, String(f.icon)) : null;
        return {
          code,
          explain,
          cmds: normalizeCommands(f.cmds),
          icon: icon || logo,
          mainHide: !!f.mainHide,
          mainPush: !!f.mainPush,
          internal: `plugin:${id}:${code}`,
        };
      });
    const plugin = {
      id,
      name: meta.pluginName,
      description: meta.description,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      logo,
      features,
      base,
      packaged,
      enabled: !disabled.includes(id),
      main: meta.main,
      preload: meta.preload,
      preloadAbs: meta.preloadAbs,
      width: meta.width,
      height: meta.height,
      frame: meta.manifest.frame !== false,
      startHidden: !!meta.manifest.startHidden,
    };
    if (!plugin.features.length) {
      plugin.features.push({
        code: 'main',
        explain: meta.pluginName,
        cmds: [{ text: meta.pluginName, type: null }],
        icon: logo,
        internal: `plugin:${id}:main`,
      });
    }
    return plugin;
  }

  scan() {
    this.ensureDir();
    this._seq += 1;
    const found = [];
    const errors = [];
    const seen = new Set();
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      errors.push({ path: this.dir, error: err.message });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.install-') || /\.removed-\d+$/.test(entry.name)) continue;
      const full = path.join(this.dir, entry.name);
      const isAsar = entry.isFile() && entry.name.toLowerCase().endsWith('.asar');
      const isDir = entry.isDirectory();
      if (!isDir && !isAsar) continue;
      try {
        // 注意：Electron 的 asar 补丁会让 fs.statSync(asar).isFile() 返回 false，
        // 所以 .asar 必须按扩展名判断，不能依赖 stat。
        if (!isAsar) {
          const stat = fs.statSync(full);
          if (!stat.isDirectory()) continue;
        }
        const plugin = this.makePlugin(full, isAsar);
        if (seen.has(plugin.id)) {
          errors.push({ path: full, error: `插件 ID 重复: ${plugin.id}` });
          continue;
        }
        seen.add(plugin.id);
        found.push(plugin);
      } catch (err) {
        errors.push({ path: full, error: err.message });
      }
    }
    this.plugins = found;
    this.errors = errors;
    return this.plugins;
  }

  get(id) {
    return this.plugins.find((p) => p.id === id) || null;
  }

  getFeature(pluginId, code) {
    const plugin = this.get(pluginId);
    if (!plugin) return null;
    return plugin.features.find((f) => f.code === code) || null;
  }

  list() {
    return this.plugins.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      version: p.version,
      author: p.author,
      homepage: p.homepage,
      logo: p.logo,
      enabled: p.enabled,
      featureCount: p.features.length,
      features: p.features.map((f) => ({
        code: f.code,
        explain: f.explain,
        cmds: f.cmds.map((c) => c.text),
      })),
      path: p.base,
      packaged: p.packaged,
    }));
  }

  optionalList() {
    const dir = optionalPluginsDir();
    const result = [];
    if (!fs.existsSync(dir)) return result;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      let material;
      try {
        let base = full;
        let packaged = false;
        if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!PKG_EXT.includes(ext) && ext !== '.asar') continue;
          packaged = true;
        } else if (!entry.isDirectory()) {
          continue;
        }
        material = this.materialize(full);
        base = material.base;
        const meta = this.readManifest(base);
        const installed = !!this.get(meta.id);
        result.push({
          id: meta.id,
          name: meta.pluginName,
          description: meta.description,
          version: meta.version,
          author: meta.author,
          logo: readImageDataUrl(base, meta.logoRel) || readImageDataUrl(base, 'logo.png'),
          featureCount: meta.featuresRaw.length,
          source: full,
          installed,
          bundled: true,
          packaged,
        });
      } catch (err) {
        console.error('[plugins] 可选插件解析失败:', entry.name, err.message);
      } finally {
        if (material?.cleanup) fs.rmSync(material.cleanup, { recursive: true, force: true });
      }
    }
    return result;
  }

  materialize(sourcePath) {
    const stat = rawFs.statSync(sourcePath);
    if (stat.size > 100 * 1024 ** 2) throw new Error('插件包超过 100MB');
    if (stat.isDirectory()) return { base: sourcePath, cleanup: null };
    const ext = path.extname(sourcePath).toLowerCase();
    if (ext !== '.asar' && !PKG_EXT.includes(ext)) {
      throw Object.assign(new Error('仅支持文件夹、.upx、.zip、.asar'), { code: 'EBADTYPE' });
    }
    const tempDir = path.join(writableTempDir('qidian-install'), `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      if (ext === '.asar') {
        validateAsarHeader(sourcePath, stat.size);
        const entries = asar.listPackage(sourcePath);
        if (entries.length > 5000) throw new Error('插件文件过多');
        let size = 0;
        for (const name of entries) {
          const rel = name.slice(1);
          pluginPath(tempDir, rel);
          const entry = asar.statFile(sourcePath, rel, false);
          if (entry.link || entry.unpacked) throw new Error('不支持外部链接或未打包资源');
          if (!entry.files) {
            if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('插件文件大小无效');
            size += entry.size;
            if (size > 300 * 1024 ** 2) throw new Error('插件解压超过 300MB');
          }
        }
        asar.extractAll(sourcePath, tempDir);
        return { base: tempDir, cleanup: tempDir };
      }
      const zip = new AdmZip(sourcePath);
      const entries = zip.getEntries();
      if (entries.length > 5000) throw new Error('插件文件过多');
      let total = 0;
      for (const entry of entries) {
        pluginPath(tempDir, entry.entryName);
        if (!Number.isSafeInteger(entry.header.size) || entry.header.size < 0) throw new Error('插件文件大小无效');
        total += entry.header.size;
        if (total > 300 * 1024 ** 2) throw new Error('插件解压超过 300MB');
      }
      zip.extractAllTo(tempDir, false);
      const base = findManifestDir(tempDir, 0);
      if (!base) throw Object.assign(new Error('压缩包内没有找到 plugin.json'), { code: 'ENOMANIFEST' });
      return { base, cleanup: tempDir };
    } catch (err) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
  }

  async install(sourcePath, { force = false, confirm } = {}) {
    const material = this.materialize(sourcePath);
    const cleanupDirs = [];
    if (material.cleanup) cleanupDirs.push(material.cleanup);
    try {
      const base = material.base;
      const meta = this.readManifest(base);
      const existing = this.get(meta.id);
      if (existing && !force) {
        throw Object.assign(new Error(`插件「${existing.name}」已安装`), { code: 'EEXIST' });
      }
      this.ensureDir();
      const safeId = safeFileName(meta.id);
      if (/[. ]$/.test(safeId) || /\.asar$/i.test(safeId)) throw new Error('插件目录名无效');
      const target = pluginPath(this.dir, safeId);
      const work = fs.mkdtempSync(path.join(this.dir, '.install-'));
      cleanupDirs.push(work);
      const stage = path.join(work, safeId);
      const backup = path.join(work, '.backup');
      fs.cpSync(base, stage, { recursive: true, verbatimSymlinks: true });
      const checked = this.readManifest(stage);
      if (checked.id !== meta.id) throw new Error('插件 ID 发生变化');
      if (checked.preload && confirm && !await confirm(checked)) return null;
      const finalMeta = this.readManifest(stage);
      if (finalMeta.id !== checked.id || finalMeta.preload !== checked.preload) throw new Error('安装期间插件清单发生变化');
      if (this.get(meta.id) !== existing || rawFs.existsSync(target) &&
          (rawFs.lstatSync(target).isSymbolicLink() || this.readManifest(target).id !== meta.id ||
           !existing || path.relative(existing.base, target))) throw new Error('插件目录冲突，请刷新后重试');
      const previous = { plugins: this.plugins, errors: this.errors };
      if (existing) {
        if (rawFs.lstatSync(existing.base).isSymbolicLink() || this.readManifest(existing.base).id !== meta.id) {
          throw new Error('原插件目录已被其它插件占用');
        }
        rawFs.renameSync(existing.base, backup);
      }
      let replaced = false;
      try {
        fs.renameSync(stage, target);
        replaced = true;
        this.scan();
        const installed = this.get(meta.id);
        if (!installed || installed.base !== target) throw new Error('安装后无法加载插件');
        return installed;
      } catch (err) {
        Object.assign(this, previous);
        try {
          if (replaced) fs.renameSync(target, stage);
          if (existing) rawFs.renameSync(backup, existing.base);
        } catch (rollbackError) {
          cleanupDirs.pop();
          throw new Error('回滚失败，已保留备份 ' + work + ' ' + rollbackError.message);
        }
        throw err;
      }
    } finally {
      for (const dir of cleanupDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    }
  }

  removeFiles(plugin) {
    try {
      const isPackagedFile = !!plugin.packaged && rawFs.lstatSync(plugin.base).isFile();
      if (isPackagedFile) {
        try {
          rawFs.rmSync(plugin.base, { force: true });
          return;
        } catch (err) {
          if (err.code === 'EBUSY' || err.code === 'EPERM') {
            const moved = `${plugin.base}.removed-${Date.now()}`;
            try {
              rawFs.renameSync(plugin.base, moved);
              return;
            } catch (_) { /* fall through */ }
            throw new Error('插件文件正被占用，请重启程序后再卸载');
          }
          throw err;
        }
      }
      const stat = fs.statSync(plugin.base);
      if (stat.isDirectory()) fs.rmSync(plugin.base, { recursive: true, force: true });
      else fs.rmSync(plugin.base, { force: true });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  uninstall(id) {
    const plugin = this.get(id);
    if (!plugin) throw new Error('插件不存在');
    this.removeFiles(plugin);
    this.scan();
    return true;
  }

  setEnabled(id, enabled) {
    const plugin = this.get(id);
    if (!plugin) throw new Error('插件不存在');
    const disabled = new Set(this.settings.get('disabledPlugins', []));
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    this.settings.set('disabledPlugins', [...disabled]);
    plugin.enabled = !!enabled;
    return plugin.enabled;
  }
}

function validateAsarHeader(filePath, fileSize) {
  if (fileSize < 16) throw new Error('asar 插件包格式无效');
  const fd = rawFs.openSync(filePath, 'r');
  const head = Buffer.alloc(16);
  try {
    const read = rawFs.readSync(fd, head, 0, 16, 0);
    if (read < 16) throw new Error('asar 插件包头部不完整');
  } finally {
    rawFs.closeSync(fd);
  }
  const sizePicklePayload = head.readUInt32LE(0);
  const headerSize = head.readUInt32LE(4);
  const headerPicklePayload = head.readUInt32LE(8);
  const headerStringLen = head.readUInt32LE(12);
  const maxHeader = Math.min(fileSize - 8, 16 * 1024 * 1024);
  if (sizePicklePayload !== 4 || headerSize < 8 || headerSize > maxHeader ||
      headerPicklePayload < 4 || headerPicklePayload > headerSize - 4 ||
      headerStringLen === 0 || headerStringLen > headerPicklePayload - 4) {
    throw new Error('asar 插件包头部大小无效或超出限制');
  }
}

function findManifestDir(dir, depth) {
  if (depth > 3) return null;
  if (fs.existsSync(path.join(dir, 'plugin.json'))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '__MACOSX' || entry.name === 'node_modules') continue;
    const found = findManifestDir(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function compareVersion(a, b) {
  const pa = String(a || '0').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

module.exports = { PluginManager, inside, pluginPath };
