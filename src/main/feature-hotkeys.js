'use strict';

const { globalShortcut } = require('electron');

/**
 * 插件功能级全局快捷键。
 * 设置保存在 settings.featureHotkeys，形如：
 *   { "screenshot:snip": "F1" }
 */
function normalize(acc) {
  return String(acc).trim().toLowerCase().split('+').map(k =>
    ['ctrl', 'cmdorctrl', 'commandorcontrol'].includes(k) ? 'control' : k).sort().join('+');
}

class FeatureHotkeys {
  constructor({ settings, pluginManager, pluginWindows, hideLauncher, prepareCaptureLauncher, finishCaptureLauncher, notify, getMainHotkey }) {
    this.settings = settings;
    this.pluginManager = pluginManager;
    this.pluginWindows = pluginWindows;
    this.hideLauncher = hideLauncher;
    this.prepareCaptureLauncher = prepareCaptureLauncher;
    this.finishCaptureLauncher = finishCaptureLauncher;
    this.notify = notify;
    this.getMainHotkey = getMainHotkey;
    this.registered = new Map();
    this.errors = [];
  }

  key(pluginId, code) {
    return `${pluginId}:${code}`;
  }

  parseKey(key) {
    const raw = String(key || '');
    const plugins = Array.isArray(this.pluginManager?.plugins) ? this.pluginManager.plugins : [];
    const sorted = plugins.slice().sort((a, b) => b.id.length - a.id.length);
    for (const plugin of sorted) {
      const prefix = `${plugin.id}:`;
      if (raw.startsWith(prefix)) return [plugin.id, raw.slice(prefix.length)];
    }
    const index = raw.indexOf(':');
    if (index < 0) return [raw, ''];
    return [raw.slice(0, index), raw.slice(index + 1)];
  }

  feature(pluginId, code) {
    const plugin = this.pluginManager.get(pluginId);
    if (!plugin) return null;
    const feature = plugin.features.find((item) => item.code === code);
    return feature ? { plugin, feature } : null;
  }

  list() {
    const map = this.settings.get('featureHotkeys', {});
    const errorMap = new Map(this.errors.map((item) => [item.key, item.error]));
    const items = [];
    for (const plugin of this.pluginManager.plugins) {
      for (const feature of plugin.features) {
        if (plugin.id === 'screenshot' && feature.code !== 'snip') continue;
        const key = this.key(plugin.id, feature.code);
        items.push({
          key,
          pluginId: plugin.id,
          code: feature.code,
          pluginName: plugin.name,
          title: feature.cmds[0] ? feature.cmds[0].text : feature.explain,
          explain: feature.explain,
          accelerator: map[key] || '',
          enabled: plugin.enabled,
          error: errorMap.get(key) || '',
        });
      }
    }
    return { items, errors: this.errors };
  }

  conflicts(acc) {
    return this.list().items.some(item => item.enabled && normalize(item.accelerator) === normalize(acc));
  }

  registerAll() {
    this.unregisterRegistered();
    this.errors = [];
    const map = this.settings.get('featureHotkeys', {});
    const mainHotkey = normalize(this.getMainHotkey() || '');
    const used = new Set();
    for (const [key, value] of Object.entries(map)) {
      const accelerator = String(value || '').trim();
      if (!accelerator) continue;
      const [pluginId, code] = this.parseKey(key);
      const found = this.feature(pluginId, code);
      if (!found || !found.plugin.enabled) continue;
      if (normalize(accelerator) === mainHotkey) {
        this.errors.push({ key, error: '与启动器主快捷键冲突' });
        continue;
      }
      if (used.has(normalize(accelerator))) {
        this.errors.push({ key, error: '与其它插件快捷键重复' });
        continue;
      }
      let ok = false;
      try {
        ok = globalShortcut.register(accelerator, () => this.invoke(key));
      } catch (_) {
        ok = false;
      }
      if (!ok) {
        this.errors.push({ key, error: `快捷键 ${accelerator} 注册失败，可能被其它程序占用` });
        continue;
      }
      used.add(normalize(accelerator));
      this.registered.set(accelerator, key);
    }
    return this.list();
  }

  unregisterRegistered() {
    for (const accelerator of this.registered.keys()) {
      try { globalShortcut.unregister(accelerator); } catch (_) { /* ignore */ }
    }
    this.registered.clear();
  }

  set(key, accelerator) {
    const [pluginId, code] = this.parseKey(key);
    const found = this.feature(pluginId, code);
    if (!found) return { ok: false, error: '插件功能不存在' };
    const acc = String(accelerator || '').trim();
    if (!acc) return this.clear(key);
    if (normalize(acc) === normalize(this.getMainHotkey() || '')) {
      return { ok: false, error: '不能与启动器主快捷键相同' };
    }
    const map = { ...this.settings.get('featureHotkeys', {}) };
    for (const [otherKey, otherAcc] of Object.entries(map)) {
      if (otherKey !== key && normalize(otherAcc || '') === normalize(acc)) {
        return { ok: false, error: '该快捷键已被其它插件功能占用' };
      }
    }

    for (const [registeredAcc, registeredKey] of [...this.registered.entries()]) {
      if (registeredKey === key) {
        try { globalShortcut.unregister(registeredAcc); } catch (_) { /* ignore */ }
        this.registered.delete(registeredAcc);
      }
    }
    let ok = false;
    try {
      ok = globalShortcut.register(acc, () => this.invoke(key));
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      this.registerAll();
      return { ok: false, error: `快捷键 ${acc} 注册失败，可能被其它程序占用` };
    }
    this.registered.set(acc, key);
    map[key] = acc;
    this.settings.set('featureHotkeys', map);
    this.registerAll();
    return { ok: true, accelerator: acc };
  }

  clear(key) {
    const map = { ...this.settings.get('featureHotkeys', {}) };
    for (const [registeredAcc, registeredKey] of [...this.registered.entries()]) {
      if (registeredKey === key) {
        try { globalShortcut.unregister(registeredAcc); } catch (_) { /* ignore */ }
        this.registered.delete(registeredAcc);
      }
    }
    delete map[key];
    this.settings.set('featureHotkeys', map);
    this.registerAll();
    return { ok: true };
  }

  invoke(key) {
    const [pluginId, code] = this.parseKey(key);
    const found = this.feature(pluginId, code);
    if (!found || !found.plugin.enabled) {
      if (this.notify) this.notify('插件已禁用或不存在');
      return;
    }
    const isScreenshot = found.plugin.id === 'screenshot';
    try {
      // 截图时保留启动器/设置界面，只暂时抑制失焦隐藏；
      // 截图结束后重新聚焦，用户点击外部区域时仍会正常隐藏。
      if (isScreenshot) {
        if (this.prepareCaptureLauncher) this.prepareCaptureLauncher();
      } else if (this.hideLauncher) {
        this.hideLauncher();
      }
      this.pluginWindows.open(found.plugin, found.feature, {
        code,
        type: 'none',
        payload: null,
        from: 'shortcut',
      });
    } catch (err) {
      if (isScreenshot && this.finishCaptureLauncher) this.finishCaptureLauncher();
      if (this.notify) this.notify(`打开插件失败：${err.message}`);
    }
  }
}

module.exports = { FeatureHotkeys };
