'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Notification,
  screen,
  shell,
} = require('electron');
const { pluginsDir, settingsFile, userDataDir } = require('./paths');
const { isSubsequence } = require('./app-index');
const { pinyinIndex } = require('./pinyin');

const BUILTINS = [
  {
    action: 'market',
    title: '插件管理',
    subtitle: '安装 / 启用 / 卸载插件，支持 .upx、.zip、.asar 与文件夹',
    tag: '内置',
    icon: 'builtin:market',
    keywords: ['插件', '插件管理', '插件市场', '安装插件', '卸载插件', 'market', 'plugin', 'install'],
    group: '内置命令',
  },
  {
    action: 'settings',
    title: '设置',
    subtitle: '快捷键、主题、开机自启与索引',
    tag: '内置',
    icon: 'builtin:settings',
    keywords: ['设置', '偏好', '选项', 'settings', 'preference'],
    group: '内置命令',
  },
  {
    action: 'install-file',
    title: '从文件安装插件…',
    subtitle: '选择 .upx / .zip / .asar 插件包',
    tag: '内置',
    icon: 'builtin:install',
    keywords: ['安装', '插件包', 'upx', 'install', 'asar'],
    group: '内置命令',
  },
  {
    action: 'install-folder',
    title: '从文件夹安装插件…',
    subtitle: '选择一个包含 plugin.json 的目录',
    tag: '内置',
    icon: 'builtin:folder',
    keywords: ['安装', '文件夹', '开发插件', 'folder', 'dev'],
    group: '内置命令',
  },
  {
    action: 'open-plugins',
    title: '打开插件目录',
    subtitle: 'plugins 文件夹',
    tag: '内置',
    icon: 'builtin:folder',
    keywords: ['插件目录', '文件夹', 'plugins', 'folder'],
    group: '内置命令',
  },
  {
    action: 'open-settings-dir',
    title: '打开配置目录',
    subtitle: '设置、缓存与插件数据',
    tag: '内置',
    icon: 'builtin:folder',
    keywords: ['配置', '数据目录', 'userdata', 'config'],
    group: '内置命令',
  },
  {
    action: 'reindex',
    title: '重建应用索引',
    subtitle: '重新扫描开始菜单与 Windows 应用',
    tag: '内置',
    icon: 'builtin:refresh',
    keywords: ['索引', '重建', '扫描', 'reindex', 'refresh', '应用'],
    group: '内置命令',
  },
  {
    action: 'restart',
    title: '重启 启点',
    subtitle: '重新启动应用',
    tag: '内置',
    icon: 'builtin:restart',
    keywords: ['重启', 'restart', 'reload'],
    group: '内置命令',
  },
  {
    action: 'quit',
    title: '退出 启点',
    subtitle: '关闭程序与托盘',
    tag: '内置',
    icon: 'builtin:quit',
    keywords: ['退出', '关闭', 'quit', 'exit'],
    group: '内置命令',
  },
];

function scoreText(query, text) {
  const q = query.toLowerCase();
  const t = String(text || '').toLowerCase();
  if (!q || !t) return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 900 - Math.min(80, t.length - q.length);
  const idx = t.indexOf(q);
  if (idx >= 0) return 780 - Math.min(120, idx);
  if (isSubsequence(q, t)) return 560 - Math.min(120, t.length - q.length);
  return 0;
}

function normalizeQuery(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function scorePinyin(query, text) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 0;
  const py = pinyinIndex(text);
  if (!py.full && !py.initials) return 0;
  if (py.initials === q) return 930;
  if (py.full === q) return 900;
  if (py.initials.startsWith(q)) return 860 - Math.min(80, py.initials.length - q.length);
  if (py.full.startsWith(q)) return 830 - Math.min(80, py.full.length - q.length);
  return 0;
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return app.getPath('home');
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(app.getPath('home'), p.slice(2));
  return p;
}

function looksLikeExpression(text) {
  if (!text || text.length > 200) return false;
  if (!/[0-9]/.test(text)) return false;
  return /^[0-9\s+\-*/%^().]+$/.test(text);
}

/** 安全四则运算：不 eval，使用调度场算法 */
function calculate(expr) {
  const tokens = [];
  const src = String(expr).replace(/\s+/g, '');
  let i = 0;
  let prevType = 'start';
  while (i < src.length) {
    const ch = src[i];
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const num = Number(src.slice(i, j));
      if (!Number.isFinite(num)) throw new Error('数字无效');
      tokens.push({ type: 'num', value: num });
      prevType = 'num';
      i = j;
      continue;
    }
    if ('+-*/%^'.includes(ch)) {
      const isUnary = (ch === '-' || ch === '+') && (prevType === 'start' || prevType === 'op' || prevType === 'lp');
      if (isUnary) {
        tokens.push({ type: 'op', value: ch === '-' ? 'u-' : 'u+' });
      } else {
        tokens.push({ type: 'op', value: ch });
      }
      prevType = 'op';
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lp', value: ch });
      prevType = 'lp';
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rp', value: ch });
      prevType = 'rp';
      i++;
      continue;
    }
    throw new Error('包含不支持的字符');
  }

  const prec = { 'u-': 4, 'u+': 4, '^': 3, '*': 2, '/': 2, '%': 2, '+': 1, '-': 1 };
  const rightAssoc = new Set(['^', 'u-', 'u+']);
  const output = [];
  const ops = [];
  for (const token of tokens) {
    if (token.type === 'num') { output.push(token.value); continue; }
    if (token.type === 'op') {
      while (ops.length) {
        const top = ops[ops.length - 1];
        if (top === '(') break;
        const p1 = prec[token.value];
        const p2 = prec[top];
        if (p2 > p1 || (p2 === p1 && !rightAssoc.has(token.value))) output.push(ops.pop());
        else break;
      }
      ops.push(token.value);
      continue;
    }
    if (token.type === 'lp') { ops.push('('); continue; }
    if (token.type === 'rp') {
      while (ops.length && ops[ops.length - 1] !== '(') output.push(ops.pop());
      if (!ops.length) throw new Error('括号不匹配');
      ops.pop();
    }
  }
  while (ops.length) {
    const op = ops.pop();
    if (op === '(') throw new Error('括号不匹配');
    output.push(op);
  }

  const stack = [];
  for (const token of output) {
    if (typeof token === 'number') { stack.push(token); continue; }
    if (token === 'u-' || token === 'u+') {
      if (!stack.length) throw new Error('表达式不完整');
      stack.push(token === 'u-' ? -stack.pop() : stack.pop());
      continue;
    }
    if (stack.length < 2) throw new Error('表达式不完整');
    const b = stack.pop();
    const a = stack.pop();
    let value;
    switch (token) {
      case '+': value = a + b; break;
      case '-': value = a - b; break;
      case '*': value = a * b; break;
      case '/': value = a / b; break;
      case '%': value = a % b; break;
      case '^': value = Math.pow(a, b); break;
      default: throw new Error('未知运算符');
    }
    stack.push(value);
  }
  if (stack.length !== 1 || !Number.isFinite(stack[0])) throw new Error('无法计算');
  return stack[0];
}

function registerIpc(ctx) {
  const { settings, pluginManager, pluginWindows, appIndex, capture, getLauncher, showLauncher, hideLauncher, notify, featureHotkeys, updater } = ctx;

  const refreshFeatureHotkeys = () => {
    if (!featureHotkeys) return;
    try { featureHotkeys.registerAll(); } catch (err) { console.error('[hotkey] 刷新插件快捷键失败:', err.message); }
  };

  const isLauncherSender = event => {
    const win = getLauncher();
    return win && !win.isDestroyed() && event.sender === win.webContents &&
      (!event.senderFrame || event.senderFrame === win.webContents.mainFrame);
  };
  const openWeb = url => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('仅支持 HTTP/HTTPS 地址');
    return shell.openExternal(new URL(url).href);
  };
  async function withDialog(fn) {
    ctx.suppressBlur(true);
    try { return await fn(); } finally { ctx.suppressBlur(false); }
  }

  async function installPlugin(source, force) {
    const { optionalPluginsDir, seedPluginsDir } = require('./paths');
    const { inside } = require('./plugin-manager');
    const confirm = async meta => {
      const file = fs.realpathSync(source);
      if ([optionalPluginsDir(), seedPluginsDir()].some(dir => fs.existsSync(dir) && inside(fs.realpathSync(dir), file))) return true;
      const answer = await dialog.showMessageBox(getLauncher(), {
        type: 'warning', title: '安装插件', message: '该插件包含本地脚本（preload），可访问本机系统资源，仅安装你信任的来源',
        detail: meta.pluginName + '\n' + file, buttons: ['取消', '安装'], defaultId: 0, cancelId: 0,
      });
      return answer.response === 1;
    };
    const plugin = await pluginManager.install(source, { force, confirm });
    if (plugin && force) pluginWindows.close(plugin.id);
    return plugin;
  }

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        if (!isLauncherSender(event)) return { ok: false, error: '无权调用该接口' };
        return await fn(event, ...args);
      } catch (err) {
        console.error(`[ipc] ${channel}:`, err.message);
        return { ok: false, error: err.message, code: err.code || '' };
      }
    });
  };

  const send = (channel, payload) => {
    const win = getLauncher();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  const rootPath = () => app.getAppPath();

  function recentEntry(item) {
    if (item.kind === 'plugin') {
      return { kind: 'plugin', pluginId: item.pluginId, code: item.code, at: Date.now() };
    }
    if (item.kind === 'app') {
      return { kind: 'app', appId: item.appId, at: Date.now() };
    }
    return null;
  }

  function remember(item) {
    const entry = recentEntry(item);
    if (!entry) return;
    const list = settings.get('recent', []).filter((x) => !(x.kind === entry.kind && (entry.kind === 'plugin' ? x.pluginId === entry.pluginId && x.code === entry.code : x.appId === entry.appId)));
    list.unshift(entry);
    settings.set('recent', list.slice(0, 30));
  }

  function bumpUsage(key) {
    if (!key) return;
    const map = { ...(settings.get('usage', {}) || {}) };
    const entry = map[key] || { count: 0, last: 0 };
    entry.count = (entry.count || 0) + 1;
    entry.last = Date.now();
    map[key] = entry;
    const keys = Object.keys(map);
    if (keys.length > 300) {
      keys.sort((a, b) => (map[a].last || 0) - (map[b].last || 0));
      for (const old of keys.slice(0, keys.length - 300)) delete map[old];
    }
    settings.set('usage', map);
  }

  function usageBoost(key) {
    const map = settings.get('usage', {}) || {};
    const entry = map[key];
    if (!entry) return 0;
    const days = (Date.now() - (entry.last || 0)) / 86400000;
    const recency = days < 1 ? 18 : days < 7 ? 8 : 0;
    return Math.min(60, (entry.count || 0) * 3) + recency;
  }

  function resolveRecent() {
    const out = [];
    for (const entry of settings.get('recent', [])) {
      if (entry.kind === 'plugin') {
        const plugin = pluginManager.get(entry.pluginId);
        if (!plugin || !plugin.enabled) continue;
        const feature = plugin.features.find((f) => f.code === entry.code) || plugin.features[0];
        if (!feature) continue;
        out.push({
          key: `recent:plugin:${plugin.id}:${feature.code}`,
          kind: 'plugin',
          pluginId: plugin.id,
          code: feature.code,
          title: feature.cmds[0] ? feature.cmds[0].text : feature.explain,
          subtitle: `${plugin.name} · ${feature.explain}`,
          icon: feature.icon || plugin.logo || 'builtin:plugin',
          tag: '最近',
          group: '最近使用',
        });
      } else if (entry.kind === 'app') {
        const appItem = appIndex.getById(entry.appId);
        if (!appItem) continue;
        out.push({
          key: `recent:app:${appItem.id}`,
          kind: 'app',
          appId: appItem.id,
          title: appItem.name,
          subtitle: appItem.kind === 'uwp' ? 'Windows 应用' : '本地应用',
          icon: appItem.icon || 'builtin:app',
          tag: '最近',
          group: '最近使用',
        });
      }
      if (out.length >= 6) break;
    }
    return out;
  }

  function pluginItems() {
    const items = [];
    for (const plugin of pluginManager.plugins) {
      if (!plugin.enabled) continue;
      for (const feature of plugin.features) {
        items.push({
          key: `plugin:${plugin.id}:${feature.code}`,
          kind: 'plugin',
          pluginId: plugin.id,
          code: feature.code,
          title: feature.cmds[0] ? feature.cmds[0].text : feature.explain,
          subtitle: feature.explain,
          icon: feature.icon || plugin.logo || 'builtin:plugin',
          tag: plugin.name,
          group: '插件功能',
        });
      }
    }
    return items;
  }

  function builtinItem(def) {
    return {
      key: `builtin:${def.action}`,
      kind: 'builtin',
      action: def.action,
      title: def.title,
      subtitle: def.subtitle,
      icon: def.icon,
      tag: def.tag,
      group: def.group,
      keywords: def.keywords,
    };
  }

  function search(query) {
    const q = normalizeQuery(query);
    const results = [];
    if (!q) return results;
    if (!appIndex.items.length) appIndex.refresh().catch(() => {});

    // 计算器
    if (looksLikeExpression(q)) {
      try {
        const value = calculate(q);
        const display = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(10)));
        results.push({
          key: `calc:${q}`,
          kind: 'builtin',
          action: 'copy',
          payload: display,
          title: display,
          subtitle: `${q} = ${display} · Enter 复制结果`,
          icon: 'builtin:calc',
          tag: '计算器',
          group: '计算器',
        });
      } catch (_) { /* 不是有效表达式 */ }
    }

    // 网址
    if (/^https?:\/\/[^\s]+$/i.test(q)) {
      results.push({
        key: `url:${q}`,
        kind: 'builtin',
        action: 'open-url',
        payload: q,
        title: '打开网址',
        subtitle: q,
        icon: 'builtin:link',
        tag: '网址',
        group: '打开',
      });
    }

    // 本地路径
    const maybePath = expandHome(q.replace(/^["']|["']$/g, ''));
    if ((/^[a-zA-Z]:[\\/]/.test(maybePath) || maybePath.startsWith('\\\\') || maybePath.startsWith('/')) && fs.existsSync(maybePath)) {
      results.push({
        key: `path:${maybePath}`,
        kind: 'builtin',
        action: 'open-path',
        payload: maybePath,
        title: '打开路径',
        subtitle: maybePath,
        icon: 'builtin:folder',
        tag: '路径',
        group: '打开',
      });
    }

    // 插件功能
    const pluginScores = [];
    const seenFeatures = new Set();
    for (const plugin of pluginManager.plugins) {
      if (!plugin.enabled) continue;
      for (const feature of plugin.features) {
        let best = 0;
        let bestText = '';
        let payload = null;
        for (const cmd of feature.cmds) {
          const text = cmd.text;
          let score = Math.max(scoreText(q, text), scorePinyin(q, text));
          let extra = null;
          if (!score) {
            const lower = q.toLowerCase();
            const cmdLower = text.toLowerCase();
            if (lower.startsWith(`${cmdLower} `) && lower.length > cmdLower.length + 1) {
              score = 940;
              extra = q.slice(text.length).trim();
            }
          }
          if (score > best) {
            best = score;
            bestText = text;
            payload = extra;
          }
        }
        if (!best) best = Math.max(0, scoreText(q, feature.explain) - 80, scorePinyin(q, feature.explain) - 100);
        if (!best) best = Math.max(0, scoreText(q, plugin.name) - 150, scorePinyin(q, plugin.name) - 160);
        if (!best || seenFeatures.has(`${plugin.id}:${feature.code}`)) continue;
        seenFeatures.add(`${plugin.id}:${feature.code}`);
        pluginScores.push({ plugin, feature, score: best, text: bestText || feature.cmds[0]?.text || feature.explain, payload });
      }
    }
    for (const entry of pluginScores) {
      entry.score += usageBoost(`plugin:${entry.plugin.id}:${entry.feature.code}`);
    }
    pluginScores.sort((a, b) => b.score - a.score);
    for (const entry of pluginScores.slice(0, 12)) {
      const primary = entry.feature.cmds[0] ? entry.feature.cmds[0].text : entry.text;
      const matchNote = entry.text && entry.text !== primary ? ` · 匹配「${entry.text}」` : '';
      results.push({
        key: `plugin:${entry.plugin.id}:${entry.feature.code}`,
        kind: 'plugin',
        pluginId: entry.plugin.id,
        code: entry.feature.code,
        payload: entry.payload,
        title: entry.payload ? `${primary} “${truncate(entry.payload, 28)}”` : primary,
        subtitle: `${entry.plugin.name} · ${entry.feature.explain}${matchNote}`,
        icon: entry.feature.icon || entry.plugin.logo || 'builtin:plugin',
        tag: entry.plugin.name,
        group: '插件功能',
      });
    }

    // 内置命令
    const builtinScores = BUILTINS.map((def) => {
      let best = 0;
      for (const keyword of [def.title, ...def.keywords]) best = Math.max(best, scoreText(q, keyword));
      if (best > 0) best += usageBoost(`builtin:${def.action}`);
      return { def, score: best };
    })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    for (const { def } of builtinScores) results.push(builtinItem(def));

    // 本地应用：使用频率高的排前面
    const appMatches = appIndex.search(q, 12).map((appItem) => ({
      appItem,
      boost: usageBoost(`app:${appItem.id}`),
    }));
    appMatches.sort((a, b) => b.boost - a.boost);
    for (const { appItem } of appMatches.slice(0, 8)) {
      results.push({
        key: `app:${appItem.id}`,
        kind: 'app',
        appId: appItem.id,
        title: appItem.name,
        subtitle: appItem.kind === 'uwp' ? 'Windows 应用' : shortenPath(appItem.launch),
        icon: appItem.icon || 'builtin:app',
        tag: '应用',
        group: '本地应用',
        launch: appItem.launch,
        appKind: appItem.kind,
      });
    }

    // 网页搜索：仅在设置开启时显示，本地没有强匹配时也能直接搜
    if (settings.get('webSearchEnabled', true) !== false && q.length >= 2 && !/^https?:\/\//i.test(q) && !/[\\/:]/.test(q)) {
      results.push({
        key: `web:${q}`,
        kind: 'builtin',
        action: 'open-web-search',
        payload: q,
        title: `搜索“${truncate(q, 24)}”`,
        subtitle: '用浏览器搜索',
        icon: 'builtin:link',
        tag: '网页搜索',
        group: '网页搜索',
      });
    }

    return results.slice(0, 40);
  }

  handle('launcher:state', () => {
    // 每次打开搜索框都检查一次索引新鲜度（两段式刷新，第一阶段很快）
    appIndex.ensureFresh().catch(() => {});
    return {
      ok: true,
      state: {
        recent: resolveRecent(),
        plugins: pluginManager.list(),
        pluginFeatures: pluginItems().slice(0, 18),
        hotkey: settings.get('hotkey', 'Alt+Space'),
        theme: settings.get('theme', 'dark'),
        settings: publicSettings(),
        version: app.getVersion(),
        platform: process.platform,
        appCount: appIndex.items.length,
        hotkeyRegistered: ctx.isHotkeyRegistered ? ctx.isHotkeyRegistered() : true,
        effectiveHotkey: ctx.getActiveHotkey ? ctx.getActiveHotkey() : settings.get('hotkey', 'Alt+Space'),
        pluginsDir: pluginsDir(),
        dataDir: userDataDir(),
      },
    };
  });

  handle('launcher:search', (event, query) => {
    return { ok: true, results: search(query) };
  });

  handle('launcher:run', async (event, item) => {
    if (!item || !item.kind) return { ok: false, error: '无效条目' };
    if (item.key) bumpUsage(item.key);
    if (item.kind === 'plugin') {
      const plugin = pluginManager.get(item.pluginId);
      if (!plugin) return { ok: false, error: '插件不存在' };
      if (!plugin.enabled) return { ok: false, error: '插件已禁用' };
      const feature = plugin.features.find((f) => f.code === item.code) || null;
      pluginWindows.open(plugin, feature, { code: item.code, type: item.payload ? 'text' : 'none', payload: item.payload || null, from: 'launcher' });
      remember(item);
      hideLauncher();
      return { ok: true, hide: true };
    }
    if (item.kind === 'app') {
      // 索引可能在第一次刷新后重建，旧结果的 id 会失效：按名称兜底
      let appItem = appIndex.getById(item.appId) || appIndex.findByName(item.title);
      if (!appItem && item.launch) {
        appItem = {
          name: item.title || '',
          kind: item.appKind === 'uwp' ? 'uwp' : 'lnk',
          launch: item.launch,
          target: item.launch,
        };
      }
      if (!appItem) return { ok: false, error: '应用不存在，请重新搜索' };
      const result = await appIndex.launch(appItem);
      if (result.ok) {
        remember(item);
        hideLauncher();
      }
      return result;
    }
    if (item.kind === 'builtin') {
      switch (item.action) {
        case 'market':
          send('launcher:view', { view: 'market' });
          return { ok: true, view: 'market' };
        case 'settings':
          send('launcher:view', { view: 'settings' });
          return { ok: true, view: 'settings' };
        case 'install-file':
          return await installFromDialog('file');
        case 'install-folder':
          return await installFromDialog('folder');
        case 'open-plugins':
          hideLauncher();
          await shell.openPath(pluginManager.dir);
          return { ok: true, hide: true };
        case 'open-settings-dir':
          hideLauncher();
          await shell.openPath(userDataDir());
          return { ok: true, hide: true };
        case 'reindex':
          appIndex.refresh().then((items) => {
            notify(`应用索引已更新：${items.length} 个`);
            send('launcher:refresh');
          });
          return { ok: true, toast: '正在重建应用索引…' };
        case 'restart':
          if (typeof ctx.relaunchApp === 'function') {
            await ctx.relaunchApp();
          } else {
            await ctx.captureHost?.closeAllPins(true);
            ctx.captureHost?.closeRapidOcr?.();
            pluginWindows.closeAll();
            app.relaunch();
            app.exit(0);
          }
          return { ok: true };
        case 'quit':
          app.quit();
          return { ok: true };
        case 'copy':
          clipboard.writeText(String(item.payload || ''));
          setTimeout(() => hideLauncher(), 450);
          return { ok: true, toast: `已复制：${item.payload}` };
        case 'open-url':
          await openWeb(item.payload);
          hideLauncher();
          return { ok: true, hide: true };
        case 'open-web-search': {
          if (settings.get('webSearchEnabled', true) === false) {
            return { ok: false, error: '网页搜索已在设置中关闭' };
          }
          const template = settings.get('webSearchUrl', 'https://www.bing.com/search?q={q}') || 'https://www.bing.com/search?q={q}';
          const url = template.includes('{q}')
            ? template.replace(/\{q\}/g, encodeURIComponent(String(item.payload || '')))
            : template + encodeURIComponent(String(item.payload || ''));
          await openWeb(url);
          hideLauncher();
          return { ok: true, hide: true };
        }
        case 'open-path': {
          const errMsg = await shell.openPath(item.payload);
          if (errMsg) return { ok: false, error: errMsg };
          hideLauncher();
          return { ok: true, hide: true };
        }
        default:
          return { ok: false, error: '未知内置命令' };
      }
    }
    return { ok: false, error: '未知条目类型' };
  });

  ipcMain.on('launcher:view', (_event, view) => {
    if (isLauncherSender(_event) && typeof view === 'string' && view) ctx.setLauncherView(view);
  });

  ipcMain.on('launcher:hide', event => isLauncherSender(event) && hideLauncher());
  handle('launcher:hide-sync', () => {
    hideLauncher();
    return { ok: true };
  });

  handle('launcher:resize', (event, height) => {
    const win = getLauncher();
    if (!win || win.isDestroyed()) return { ok: false };
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b);
    const wa = display.workArea;
    const h = Math.max(64, Math.min(680, Number(height) || 84, wa.height - 24));
    const y = Math.min(b.y, wa.y + wa.height - h - 8);
    if (b.height !== h || b.y !== y) {
      win.setBounds({ x: b.x, y, width: win.launcherWidth || b.width, height: h }, false);
    }
    return { ok: true };
  });

  handle('market:list', () => ({
    ok: true,
    data: {
      installed: pluginManager.list(),
      optional: pluginManager.optionalList(),
      errors: pluginManager.errors,
      pluginsDir: pluginManager.dir,
      dataDir: userDataDir(),
    },
  }));

  handle('market:refresh', () => {
    pluginManager.scan();
    refreshFeatureHotkeys();
    send('launcher:refresh');
    return { ok: true, data: { installed: pluginManager.list(), optional: pluginManager.optionalList(), errors: pluginManager.errors } };
  });

  handle('market:install', async (event, source, force) => {
    const plugin = await withDialog(() => installPlugin(source, !!force));
    if (!plugin) return { ok: true, canceled: true };
    refreshFeatureHotkeys();
    send('launcher:refresh');
    return { ok: true, plugin: { id: plugin.id, name: plugin.name, version: plugin.version } };
  });

  handle('market:install-optional', async (event, id) => {
    const entry = pluginManager.optionalList().find((x) => x.id === id);
    if (!entry) return { ok: false, error: '推荐插件不存在' };
    const plugin = await withDialog(() => installPlugin(entry.source, true));
    if (!plugin) return { ok: true, canceled: true };
    refreshFeatureHotkeys();
    send('launcher:refresh');
    return { ok: true, plugin: { id: plugin.id, name: plugin.name } };
  });

  handle('market:uninstall', async (event, id) => {
    const plugin = pluginManager.get(id);
    if (!plugin) return { ok: false, error: '插件不存在' };
    const win = getLauncher();
    ctx.suppressBlur(true);
    let response = 0;
    try {
      const confirmed = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '卸载插件',
        message: `确定卸载「${plugin.name}」？`,
        detail: '插件文件会被删除，插件数据仍保留在配置目录。',
        buttons: ['取消', '卸载'],
        defaultId: 0,
        cancelId: 0,
      });
      response = confirmed.response;
    } finally {
      ctx.suppressBlur(false);
    }
    if (response !== 1) return { ok: true, canceled: true };
    pluginWindows.close(id);
    pluginManager.uninstall(id);
    refreshFeatureHotkeys();
    send('launcher:refresh');
    return { ok: true };
  });

  handle('market:toggle', (event, id, enabled) => {
    const value = pluginManager.setEnabled(id, !!enabled);
    if (!value) pluginWindows.close(id);
    refreshFeatureHotkeys();
    send('launcher:refresh');
    return { ok: true, enabled: value };
  });

  handle('market:install-from-dialog', async () => installFromDialog('file'));
  handle('market:install-folder-dialog', async () => installFromDialog('folder'));

  handle('market:open-dir', async () => {
    await shell.openPath(pluginManager.dir);
    return { ok: true };
  });

  handle('market:open-plugin-folder', async (event, id) => {
    const plugin = pluginManager.get(id);
    if (!plugin) return { ok: false, error: '插件不存在' };
    if (plugin.packaged) shell.showItemInFolder(plugin.base);
    else await shell.openPath(plugin.base);
    return { ok: true };
  });
  handle('market:open-plugin', (event, id, code) => {
    const plugin = pluginManager.get(id);
    if (!plugin) return { ok: false, error: '插件不存在' };
    pluginWindows.openById(id, code || null, { code: code || null, type: 'none', payload: null, from: 'market' }, pluginManager);
    hideLauncher();
    return { ok: true };
  });

  handle('settings:get', () => ({ ok: true, settings: publicSettings() }));

  handle('hotkeys:list', () => {
    if (!featureHotkeys) return { ok: false, items: [], errors: [], error: '快捷键管理器未初始化' };
    const data = featureHotkeys.list();
    return { ok: true, items: data.items, errors: data.errors };
  });

  handle('hotkeys:set', (event, key, accelerator) => {
    if (!featureHotkeys) return { ok: false, error: '快捷键管理器未初始化' };
    const result = featureHotkeys.set(key, accelerator);
    send('launcher:refresh');
    return result;
  });

  handle('hotkeys:clear', (event, key) => {
    if (!featureHotkeys) return { ok: false, error: '快捷键管理器未初始化' };
    const result = featureHotkeys.clear(key);
    send('launcher:refresh');
    return result;
  });

  const DEFAULT_OVERLAY_TOOL_KEYS = 'vrolaphtmben';
  const overlayConfigFile = () => path.join(userDataDir(), 'overlay.json');
  const readOverlayConfig = () => {
    try {
      const file = overlayConfigFile();
      if (!fs.existsSync(file)) return {};
      return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (_) {
      return {};
    }
  };
  handle('overlay:get-config', () => {
    const config = readOverlayConfig();
    const raw = typeof config.toolKeys === 'string' ? config.toolKeys.toLowerCase().replace(/[^a-z]/g, '') : '';
    const keys = (raw.length === 12 && new Set(raw).size === 12 && !/[cwg]/.test(raw)) ? raw : DEFAULT_OVERLAY_TOOL_KEYS;
    return { ok: true, toolKeys: keys, config };
  });
  handle('overlay:set-tool-keys', (event, value) => {
    const letters = String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
    if (letters.length !== 12) return { ok: false, error: '需要 12 个字母（A-Z）' };
    if (new Set(letters).size !== 12) return { ok: false, error: '12 个字母不能重复' };
    if (/[CWG]/.test(letters)) return { ok: false, error: '不能使用保留快捷键 C、W、G' };
    const file = overlayConfigFile();
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const config = { ...readOverlayConfig(), toolKeys: letters.toLowerCase() };
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
      return { ok: true, toolKeys: config.toolKeys };
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
      return { ok: false, error: err.message };
    }
  });

  handle('updater:status', () => ({
    ok: true,
    version: app.getVersion(),
    feed: updater ? updater.feed() : '',
    last: updater ? updater.last : null,
  }));

  handle('updater:set-feed', (event, url) => (updater ? updater.setFeed(url) : { ok: false, error: '更新器未初始化' }));

  handle('updater:check', () => (updater ? updater.check({ silent: false }) : { ok: false, error: '更新器未初始化' }));

  handle('updater:install', async (event) => {
    if (!updater) return { ok: false, error: '更新器未初始化' };
    const info = (updater.last && updater.last.hasUpdate) ? updater.last : await updater.check({ silent: true });
    if (info?.error) return info;
    if (!info || !info.ok || !info.hasUpdate) return { ok: false, error: '已是最新版本' };
    const win = BrowserWindow.fromWebContents(event.sender);
    const answer = await withDialog(() => dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['立即安装', '稍后'],
      defaultId: 0,
      cancelId: 1,
      title: '发现新版本',
      message: `发现新版本 ${info.latest}，是否下载并安装？`,
      detail: info.notes || '',
    }));
    if (answer.response !== 0) return { ok: true, canceled: true };
    if (updater.last !== info) return { ok: false, error: '更新信息已变更，请重新检查' };
    await updater.download(info);
    return updater.install();
  });

  handle('settings:choose-dir', () => withDialog(async () => {
    const result = await dialog.showOpenDialog(getLauncher(), { properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? { ok: true, canceled: true } : { ok: true, dir: result.filePaths[0] };
  }));

  handle('settings:set', (event, patch) => {
    if (!patch || typeof patch !== 'object') return { ok: false, error: '参数错误' };
    const allowed = ['hotkey', 'theme', 'autoStart', 'hideOnBlur', 'showAtLogin', 'autoSave', 'autoSaveDir', 'autoSaveTemplate', 'webSearchEnabled', 'webSearchUrl'];
    const clean = {};
    for (const key of allowed) if (key in patch) clean[key] = patch[key];
    if ('webSearchEnabled' in clean) clean.webSearchEnabled = !!clean.webSearchEnabled;
    if ('hotkey' in clean) {
      const result = ctx.applyHotkey(String(clean.hotkey || '').trim());
      if (!result.ok) return result;
    }
    if ('autoStart' in clean) {
      if (!app.isPackaged) {
        return { ok: false, error: '开发模式下不写入开机自启，打包后生效' };
      }
      try {
        const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
        app.setLoginItemSettings({ openAtLogin: !!clean.autoStart, path: exePath, args: ['--hidden'] });
      } catch (err) {
        return { ok: false, error: `设置开机自启失败: ${err.message}` };
      }
    }
    settings.assign(clean);
    return { ok: true, settings: publicSettings() };
  });

  handle('settings:open-file', async () => {
    await shell.showItemInFolder(settingsFile());
    return { ok: true };
  });

  handle('apps:refresh', async () => {
    const items = await appIndex.refresh();
    send('launcher:refresh');
    return { ok: true, count: items.length };
  });

  handle('apps:show-in-folder', (event, id) => {
    const appItem = appIndex.getById(id);
    if (!appItem) return { ok: false, error: '应用不存在' };
    if (appItem.kind === 'lnk') shell.showItemInFolder(appItem.launch);
    else shell.openExternal(`shell:AppsFolder\\${appItem.launch}`);
    return { ok: true };
  });

  handle('shell:open-path', async (event, target) => {
    const errMsg = await shell.openPath(String(target || ''));
    return errMsg ? { ok: false, error: errMsg } : { ok: true };
  });

  handle('file:action', async (event, action, target) => {
    const file = String(target || '');
    if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
    if (action === 'open') {
      const errMsg = await shell.openPath(file);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    }
    if (action === 'reveal') {
      shell.showItemInFolder(file);
      return { ok: true };
    }
    if (action === 'copy-path') {
      clipboard.writeText(file);
      return { ok: true };
    }
    return { ok: false, error: '未知操作' };
  });

  ipcMain.handle('qidian:call', async (event, _claimedId, method, args) => {
    const pluginId = pluginWindows.getPluginIdByWebContents(event.sender);
    if (!pluginId) return { ok: false, error: '无权调用该接口' };
    const safeArgs = Array.isArray(args) ? args : [];
    try {
      switch (method) {
        case 'copyText':
          clipboard.writeText(String(safeArgs[0] ?? ''));
          return true;
        case 'copyImage': {
          const dataURL = String(safeArgs[0] || '');
          if (!/^data:image\//.test(dataURL)) return false;
          clipboard.writeImage(require('electron').nativeImage.createFromDataURL(dataURL));
          return true;
        }
        case 'copyFile': {
          const files = (Array.isArray(safeArgs[0]) ? safeArgs[0] : [safeArgs[0]]).filter(Boolean).map(String);
          if (!files.length) return false;
          clipboard.writeBuffer('FileNameW', Buffer.from(`${files.join('\0')}\0\0`, 'utf16le'));
          return true;
        }
        case 'shellOpen': {
          const target = String(safeArgs[0] || '');
          if (/^https?:\/\//i.test(target)) { await shell.openExternal(target); return true; }
          if (!fs.existsSync(target)) return false;
          const errMsg = await shell.openPath(target);
          if (errMsg) throw new Error(errMsg);
          return true;
        }
        case 'shellOpenExternal':
          await openWeb(safeArgs[0]);
          return true;
        case 'shellTrashItem': {
          const file = String(safeArgs[0] || '');
          if (!path.isAbsolute(file) || !fs.existsSync(file)) return false;
          const answer = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
            type: 'warning', message: '确定移入回收站？', detail: path.resolve(file),
            buttons: ['取消', '移入回收站'], defaultId: 0, cancelId: 0,
          });
          if (answer.response !== 1) return false;
          await shell.trashItem(file);
          return true;
        }
        case 'hideMainWindow':
          hideLauncher();
          return true;
        case 'showMainWindow':
          showLauncher();
          return true;
        case 'outPlugin': {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (win && !win.isDestroyed()) win.close();
          return true;
        }
        case 'showNotification': {
          const opts = safeArgs[0];
          const title = typeof opts === 'string' ? '启点' : (opts && opts.title) || '启点';
          const body = typeof opts === 'string' ? opts : (opts && opts.body) || '';
          if (Notification.isSupported()) new Notification({ title, body, silent: false }).show();
          return true;
        }
        case 'getDisplayBounds':
          return screen.getPrimaryDisplay().bounds;
        case 'getAllDisplays':
          return screen.getAllDisplays().map((d) => d.bounds);
        case 'getCursorScreenPoint':
          return screen.getCursorScreenPoint();
        case 'screenCapture': {
          const pluginWin = BrowserWindow.fromWebContents(event.sender);
          try {
            const result = await capture.capture({
              hideWindow: () => { if (pluginWin && !pluginWin.isDestroyed()) pluginWin.hide(); },
            });
            return result ? result.dataURL : null;
          } finally {
            if (pluginWin && !pluginWin.isDestroyed()) {
              pluginWin.show();
              pluginWin.focus();
            }
          }
        }
        case 'captureFullScreen': {
          const pluginWin = BrowserWindow.fromWebContents(event.sender);
          try {
            const result = await capture.captureFull({
              hideWindow: () => { if (pluginWin && !pluginWin.isDestroyed()) pluginWin.hide(); },
            });
            return result ? result.dataURL : null;
          } finally {
            if (pluginWin && !pluginWin.isDestroyed()) {
              pluginWin.show();
              pluginWin.focus();
            }
          }
        }
        case 'setExpendHeight':
          return true;
        default:
          return null;
      }
    } catch (err) {
      console.error(`[qidian:call] ${pluginId}.${method}:`, err.message);
      throw new Error(err.message);
    }
  });

  function publicSettings() {
    return {
      hotkey: settings.get('hotkey', 'Alt+Space'),
      theme: settings.get('theme', 'dark'),
      autoStart: settings.get('autoStart', false),
      hideOnBlur: settings.get('hideOnBlur', true),
      autoSave: settings.get('autoSave', false),
      autoSaveDir: settings.get('autoSaveDir', ''),
      autoSaveTemplate: settings.get('autoSaveTemplate', 'QiDian_%Y%m%d_%H%M%S'),
      webSearchEnabled: settings.get('webSearchEnabled', true) !== false,
      webSearchUrl: settings.get('webSearchUrl', 'https://www.bing.com/search?q={q}'),
    };
  }

  async function installFromDialog(kind) {
    const win = getLauncher();
    ctx.suppressBlur(true);
    try {
      const filters = kind === 'file'
        ? [{ name: '插件包', extensions: ['upx', 'zip', 'asar'] }, { name: '所有文件', extensions: ['*'] }]
        : undefined;
      const result = await dialog.showOpenDialog(win, {
        title: kind === 'file' ? '选择插件包' : '选择插件文件夹',
        properties: kind === 'file' ? ['openFile'] : ['openDirectory'],
        filters,
      });
      if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true };
      const source = result.filePaths[0];
      try {
        const plugin = await installPlugin(source, false);
        if (!plugin) return { ok: true, canceled: true };
        refreshFeatureHotkeys();
        send('launcher:refresh');
        return { ok: true, plugin: { id: plugin.id, name: plugin.name, version: plugin.version }, toast: `已安装：${plugin.name}` };
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const confirm = await dialog.showMessageBox(win, {
          type: 'question',
          title: '插件已存在',
          message: '同名插件已经安装，是否覆盖？',
          buttons: ['取消', '覆盖安装'],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirm.response !== 1) return { ok: true, canceled: true };
        const plugin = await installPlugin(source, true);
        if (!plugin) return { ok: true, canceled: true };
        refreshFeatureHotkeys();
        send('launcher:refresh');
        return { ok: true, plugin: { id: plugin.id, name: plugin.name, version: plugin.version }, toast: `已覆盖安装：${plugin.name}` };
      }
    } finally {
      ctx.suppressBlur(false);
    }
  }
}

function truncate(text, len) {
  const s = String(text);
  return s.length > len ? `${s.slice(0, len)}…` : s;
}

function shortenPath(p) {
  const s = String(p || '');
  if (s.length <= 58) return s;
  return `${s.slice(0, 24)}…${s.slice(-30)}`;
}

module.exports = { registerIpc, calculate, BUILTINS };
