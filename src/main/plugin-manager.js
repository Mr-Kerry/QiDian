'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const asar = require('@electron/asar');
const { app } = require('electron');
const { pluginsDir, optionalPluginsDir, seedPluginsDir } = require('./paths');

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

function readImageDataUrl(base, rel) {
  if (!rel) return null;
  try {
    const abs = path.resolve(base, rel);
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
    const manifestPath = path.join(base, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      throw Object.assign(new Error('缺少 plugin.json'), { code: 'ENOMANIFEST' });
    }
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object') {
      throw Object.assign(new Error('plugin.json 格式错误'), { code: 'EBADMANIFEST' });
    }
    const id = String(manifest.name || manifest.pluginName || path.basename(base, path.extname(base))).trim();
    const pluginName = String(manifest.pluginName || manifest.name || id).trim();
    const mainRel = String(manifest.main || 'index.html');
    if (!fs.existsSync(path.join(base, mainRel))) {
      throw Object.assign(new Error(`入口文件不存在: ${mainRel}`), { code: 'ENOMAIN' });
    }
    const preloadRel = manifest.preload ? String(manifest.preload) : '';
    const preloadAbs = preloadRel ? path.resolve(base, preloadRel) : '';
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
      }
    }
    return result;
  }

  async materialize(sourcePath) {
    const stat = fs.statSync(sourcePath);
    if (stat.isDirectory()) return { base: sourcePath, cleanup: null };
    const ext = path.extname(sourcePath).toLowerCase();
    if (ext === '.asar') return { base: sourcePath, cleanup: null };
    if (!PKG_EXT.includes(ext)) {
      throw Object.assign(new Error('仅支持文件夹、.upx、.zip、.asar'), { code: 'EBADTYPE' });
    }
    const tempDir = path.join(os.tmpdir(), 'qidian-install', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const zip = new AdmZip(sourcePath);
    zip.extractAllTo(tempDir, true);
    const base = findManifestDir(tempDir, 0);
    if (!base) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw Object.assign(new Error('压缩包内没有找到 plugin.json'), { code: 'ENOMANIFEST' });
    }
    return { base, cleanup: tempDir };
  }

  async install(sourcePath, { force = false } = {}) {
    const material = await this.materialize(sourcePath);
    const cleanupDirs = [];
    if (material.cleanup) cleanupDirs.push(material.cleanup);
    try {
      let base = material.base;
      if (base.toLowerCase().endsWith('.asar')) {
        // qidian 的插件包常见为 asar。直接加载 asar 会在卸载时被 Electron 占用文件句柄，
        // 因此安装时解包成普通目录，运行、更新、卸载都更稳定。
        const extractDir = path.join(os.tmpdir(), 'qidian-install', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-asar`);
        fs.mkdirSync(extractDir, { recursive: true });
        cleanupDirs.push(extractDir);
        asar.extractAll(base, extractDir);
        base = extractDir;
      }
      const meta = this.readManifest(base);
      const existing = this.get(meta.id);
      if (existing && !force) {
        throw Object.assign(new Error(`插件「${existing.name}」已安装`), { code: 'EEXIST' });
      }
      this.ensureDir();
      if (existing) this.removeFiles(existing);
      const safeId = safeFileName(meta.id);
      const target = path.join(this.dir, safeId);
      const staleAsar = path.join(this.dir, `${safeId}.asar`);
      if (rawFs.existsSync(staleAsar)) rawFs.rmSync(staleAsar, { force: true });
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      try {
        fs.cpSync(base, target, { recursive: true });
      } catch (err) {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) { /* ignore */ }
        throw err;
      }
      this.scan();
      const installed = this.get(meta.id);
      if (!installed) throw new Error('安装后无法加载插件');
      return installed;
    } finally {
      for (const dir of cleanupDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    }
  }

  removeFiles(plugin) {
    try {
      if (plugin.base.toLowerCase().endsWith('.asar')) {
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

module.exports = { PluginManager };
