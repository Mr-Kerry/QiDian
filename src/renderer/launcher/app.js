'use strict';

const api = window.launcherAPI;

const BUILTIN_ICONS = {
  market: 'grid',
  settings: 'settings',
  install: 'download',
  folder: 'folder',
  refresh: 'refresh',
  restart: 'restart',
  quit: 'power',
  calc: 'calc',
  link: 'link',
  app: 'app',
  plugin: 'puzzle',
  camera: 'camera',
};

const state = {
  view: 'search',
  query: '',
  items: [],
  selected: 0,
  data: null,
  market: null,
  settings: null,
  hotkeys: null,
  recordingKey: null,
  recordingHandler: null,
  composing: false,
  searchSeq: 0,
  viewToken: 0,
  settingsSection: 'general',
  toolKeys: '',
  toastTimer: null,
  version: '',
};

let dragDepth = 0;
let fileMenuPaths = [];

function showFileMenu(paths) {
  fileMenuPaths = paths.slice();
  els.fileMenuTitle.textContent = paths.length > 1 ? `${paths.length} 个文件` : '文件操作';
  els.fileMenuPath.textContent = paths.length > 1 ? paths.join('\n') : paths[0];
  els.fileMenu.classList.remove('hidden');
}

function hideFileMenu() {
  els.fileMenu.classList.add('hidden');
  fileMenuPaths = [];
}

function hideDropMask() {
  dragDepth = 0;
  els.dropMask.classList.add('hidden');
}

function refreshCurrentView() {
  if (state.view === 'market') {
    renderMarket();
  } else if (state.view === 'settings') {
    renderSettings();
  } else if (state.view === 'search') {
    if (state.query.trim()) runSearch();
    else renderSearch();
  }
}

const els = {
  body: document.body,
  app: document.getElementById('app'),
  searchBar: document.getElementById('searchBar'),
  viewHead: document.getElementById('viewHead'),
  viewTitle: document.getElementById('viewTitle'),
  viewActions: document.getElementById('viewActions'),
  backBtn: document.getElementById('backBtn'),
  input: document.getElementById('query'),
  hotkey: document.getElementById('hotkeyBadge'),
  content: document.getElementById('content'),
  toast: document.getElementById('toast'),
  dropMask: document.getElementById('dropMask'),
  fileMenu: document.getElementById('fileMenu'),
  fileMenuTitle: document.getElementById('fileMenuTitle'),
  fileMenuPath: document.getElementById('fileMenuPath'),
};

/* ---------------- 工具 ---------------- */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function svgIcon(name, cls = 'icon') {
  const id = BUILTIN_ICONS[name] || name || 'puzzle';
  return `<svg class="${cls}"><use href="#i-${id}"></use></svg>`;
}

function iconMarkup(icon, title, loading = 'lazy') {
  if (icon && String(icon).startsWith('builtin:')) return svgIcon(String(icon).slice(8));
  const letter = String(title || '?').trim().charAt(0).toUpperCase() || '?';
  if (icon) {
    return `<span class="fallback-letter">${esc(letter)}</span><img src="${esc(icon)}" alt="" loading="${loading}" />`;
  }
  return `<span class="fallback-letter">${esc(letter)}</span>`;
}

function toast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle('error', !!isError);
  els.toast.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
}

function groupItems(items) {
  const groups = [];
  const index = new Map();
  for (const item of items) {
    const key = item.group || '结果';
    if (!index.has(key)) {
      index.set(key, { name: key, items: [] });
      groups.push(index.get(key));
    }
    index.get(key).items.push(item);
  }
  return groups;
}

function idleItems() {
  const data = state.data;
  if (!data) return [];
  const items = [];
  const keys = new Set();
  const push = (item) => {
    if (!item || keys.has(item.key)) return;
    keys.add(item.key);
    items.push(item);
  };
  for (const entry of data.recent || []) push(entry);
  for (const entry of data.pluginFeatures || []) push(entry);
  push({
    key: 'builtin:market', kind: 'builtin', action: 'market', group: '快捷入口',
    title: '插件管理', subtitle: '安装、启用、卸载插件', icon: 'builtin:market', tag: '内置',
  });
  push({
    key: 'builtin:settings', kind: 'builtin', action: 'settings', group: '快捷入口',
    title: '设置', subtitle: '快捷键、主题与开机自启', icon: 'builtin:settings', tag: '内置',
  });
  push({
    key: 'builtin:install-file', kind: 'builtin', action: 'install-file', group: '快捷入口',
    title: '从文件安装插件…', subtitle: '支持 .upx / .zip / .asar', icon: 'builtin:install', tag: '内置',
  });
  return items;
}

/* ---------------- 渲染：搜索 ---------------- */
function renderSearch() {
  const q = state.query.trim();
  if (!q) {
    state.items = [];
    state.selected = 0;
    els.content.innerHTML = '';
    fitWindow();
    return;
  }

  if (!state.items.length) {
    els.content.innerHTML = `
      <div class="empty">
        <div class="empty-logo">${svgIcon('search', 'icon')}</div>
        <div class="empty-title">没有找到「${esc(q)}」</div>
        <div class="empty-sub">可以安装新的插件来扩展能力，或者换一个关键词。</div>
        <div class="chips">
          <button class="chip" data-action="open-install">安装插件</button>
          <button class="chip" data-action="view-market">插件管理</button>
          <button class="chip" data-action="clear-query">清空搜索</button>
        </div>
      </div>`;
    fitWindow();
    return;
  }

  const groups = groupItems(state.items);
  const list = els.content;
  const existing = new Map(Array.from(list.children, node => [node.dataset.resultKey, node]));
  let position = 0;
  function place(key, signature, markup) {
    let node = existing.get(key);
    if (!node || node.resultSignature !== signature) {
      const template = document.createElement('template');
      template.innerHTML = markup().trim();
      node = template.content.firstElementChild;
      node.dataset.resultKey = key;
      node.resultSignature = signature;
    }
    const current = list.children[position++];
    if (node !== current) list.insertBefore(node, current || null);
    return node;
  }
  let index = 0;
  for (const group of groups) {
    const label = place('group:' + group.name, group.name, () =>
      `<div class="group-label"><span>${esc(group.name)}</span><span class="count"></span></div>`);
    const count = label.lastElementChild;
    if (count.textContent !== String(group.items.length)) count.textContent = group.items.length;
    for (const item of group.items) {
      const signature = JSON.stringify([item.title, item.subtitle, item.icon, item.tag]);
      const row = place('item:' + (item.key || index), signature, () => renderItem(item, index));
      row.dataset.index = index;
      index += 1;
    }
  }
  while (list.children.length > position) list.lastElementChild.remove();
  els.content.scrollTop = 0;
  applySelection(false);
  fitWindow();
}

let fitFrame = null;
function cancelFit() {
  cancelAnimationFrame(fitFrame);
}
function fitWindow() {
  cancelFit();
  fitFrame = requestAnimationFrame(() => {
    if (state.view !== 'search' || state.query !== els.input.value || state.composing) return;
    const list = els.content;
    const last = list.lastElementChild;
    const height = last ? last.getBoundingClientRect().bottom + list.scrollTop + 15 : 68;
    const target = Math.max(68, Math.min(650, Math.ceil(height)));
    if (Math.abs(window.innerHeight - target) > 1) api.resize(target);
  });
}

function renderItem(item, index) {
  const selected = index === state.selected ? ' selected' : '';
  return `
    <div class="item${selected}" data-index="${index}" title="${esc(item.subtitle || item.title)}">
      <div class="item-icon">${iconMarkup(item.icon, item.title, 'eager')}</div>
      <div class="item-main">
        <div class="item-title">${esc(item.title)}</div>
        <div class="item-sub">${esc(item.subtitle || '')}</div>
      </div>
      ${item.tag ? `<div class="item-tag">${esc(item.tag)}</div>` : ''}
    </div>`;
}

function renderEmpty() {
  return `
    <div class="empty">
      <div class="empty-logo">${svgIcon('search', 'icon')}</div>
      <div class="empty-title">开始使用 启点</div>
      <div class="empty-sub">按 <b>Alt + Space</b> 随时唤起。搜索本地应用、插件功能，也可以直接输入算式、网址或文件路径。</div>
      <div class="chips">
        <button class="chip" data-action="view-market">安装插件</button>
        <button class="chip" data-action="view-settings">快捷键设置</button>
        <button class="chip" data-action="try" data-query="截图">试试「截图」</button>
      </div>
    </div>`;
}

function applySelection(scroll = true) {
  const nodes = els.content.querySelectorAll('.item');
  nodes.forEach((node) => node.classList.toggle('selected', Number(node.dataset.index) === state.selected));
  const active = els.content.querySelector('.item.selected');
  if (scroll && active) {
    const list = els.content.getBoundingClientRect();
    const row = active.getBoundingClientRect();
    if (row.top < list.top) els.content.scrollTop += row.top - list.top;
    else if (row.bottom > list.bottom) els.content.scrollTop += row.bottom - list.bottom;
  }
}

/* ---------------- 渲染：插件管理 ---------------- */
function renderMarket() {
  const data = state.market;
  if (!data) {
    els.content.innerHTML = `<div class="empty"><div class="empty-title">正在读取插件…</div></div>`;
    return;
  }
  const installed = data.installed || [];
  const optional = (data.optional || []).filter((p) => !p.installed);
  let html = `
    <div class="market-toolbar">
      <button class="btn primary" data-action="install-file">${svgIcon('plus')}安装插件包</button>
      <button class="btn" data-action="install-folder">${svgIcon('folder')}从文件夹安装</button>
      <button class="btn" data-action="open-dir">${svgIcon('external')}打开目录</button>
      <button class="btn" data-action="refresh">${svgIcon('refresh')}重新扫描</button>
    </div>`;

  if (data.errors && data.errors.length) {
    html += `<div class="market-error">${data.errors.map((e) => `${esc(e.path)}\n${esc(e.error)}`).join('\n\n')}</div>`;
  }

  html += `<div class="section-head"><h2>已安装插件</h2><span class="desc">插件格式 · 文件夹 / .upx / .zip / .asar</span><span class="count">${installed.length}</span></div>`;
  if (!installed.length) {
    html += `<div class="market-note">还没有安装插件。可以把 .upx 插件包拖进这个窗口，或点击「安装插件包」。</div>`;
  }
  for (const plugin of installed) html += renderPluginRow(plugin);

  if (optional.length) {
    html += `<div class="section-head"><h2>推荐插件</h2><span class="desc">随程序附带，可一键安装</span><span class="count">${optional.length}</span></div>`;
    for (const plugin of optional) html += renderOptionalRow(plugin);
  }

  html += `
    <div class="market-note">
      <b>插件兼容说明：</b>支持 <b>plugin.json</b> 结构（features / cmds / preload / main），
      已实现 onPluginEnter、dbStorage、db、screenCapture、shellOpen、copyText 等常用 API。
      插件页面与 preload 均在本机运行，安装前请确认来源可信。
    </div>`;
  els.content.innerHTML = html;
}

function renderPluginRow(plugin) {
  return `
    <div class="plugin-row">
      <div class="plugin-logo">${iconMarkup(plugin.logo, plugin.name)}</div>
      <div class="plugin-info">
        <div class="plugin-name-row">
          <span class="plugin-name">${esc(plugin.name)}</span>
          <span class="version-badge">v${esc(plugin.version)}</span>
          <span class="status-badge ${plugin.enabled ? '' : 'off'}">${plugin.enabled ? '已启用' : '已禁用'}</span>
        </div>
        <div class="plugin-desc">${esc(plugin.description || '暂无描述')}</div>
        <div class="plugin-meta-line">
          <span>${plugin.featureCount} 个功能</span>
          <span>${esc(plugin.author || '未知作者')}</span>
          <span>${plugin.packaged ? 'asar 包' : '目录插件'}</span>
        </div>
      </div>
      <div class="plugin-actions">
        <label class="switch" title="启用 / 禁用">
          <input type="checkbox" data-action="toggle-plugin" data-id="${esc(plugin.id)}" aria-label="启用或禁用 ${esc(plugin.name)}" ${plugin.enabled ? 'checked' : ''} />
          <span></span>
        </label>
        <button class="btn small" data-action="open-plugin" data-id="${esc(plugin.id)}">打开</button>
        <button class="btn small" data-action="open-plugin-folder" data-id="${esc(plugin.id)}" title="打开插件目录">目录</button>
        <button class="btn small danger" data-action="uninstall" data-id="${esc(plugin.id)}">卸载</button>
      </div>
    </div>`;
}

function renderOptionalRow(plugin) {
  return `
    <div class="plugin-row">
      <div class="plugin-logo">${iconMarkup(plugin.logo, plugin.name)}</div>
      <div class="plugin-info">
        <div class="plugin-name-row">
          <span class="plugin-name">${esc(plugin.name)}</span>
          <span class="version-badge">v${esc(plugin.version)}</span>
          <span class="status-badge off">未安装</span>
        </div>
        <div class="plugin-desc">${esc(plugin.description || '')}</div>
        <div class="plugin-meta-line"><span>${plugin.featureCount} 个功能</span><span>${esc(plugin.author || '')}</span></div>
      </div>
      <div class="plugin-actions">
        <button class="btn small primary" data-action="install-optional" data-id="${esc(plugin.id)}">安装</button>
      </div>
    </div>`;
}

/* ---------------- 渲染：设置 ---------------- */
function renderHotkeysCard() {
  const hotkeys = state.hotkeys;
  if (!hotkeys) {
    return `
      <div class="settings-card">
        <h2>插件快捷键</h2>
        <div class="settings-note">正在读取插件功能…</div>
      </div>`;
  }
  const items = hotkeys.items || [];
  const rows = items.map((item) => {
    const accel = item.accelerator || '';
    return `
      <div class="hotkey-row ${item.enabled ? '' : 'disabled'}" data-hk-key="${esc(item.key)}">
        <div class="hotkey-info">
          <div class="hotkey-title">${esc(item.title)}${item.enabled ? '' : '<span class="status-badge off">插件已禁用</span>'}</div>
          <div class="hotkey-sub">${esc(item.pluginName)} · ${esc(item.explain)}</div>
          ${item.error ? `<div class="hotkey-error">${esc(item.error)}</div>` : ''}
        </div>
        <div class="hotkey-actions">
          <button class="hotkey-record ${accel ? 'set' : ''} ${state.recordingKey === item.key ? 'recording' : ''}"
            data-action="record-hotkey" data-key="${esc(item.key)}">${state.recordingKey === item.key ? '按下快捷键…' : (accel ? esc(prettyHotkey(accel)) : '点击设置')}</button>
          ${accel ? `<button class="btn small danger" data-action="clear-hotkey" data-key="${esc(item.key)}">清除</button>` : ''}
        </div>
      </div>`;
  }).join('');
  return `
    <div class="settings-card">
      <h2>插件快捷键</h2>
      <div class="settings-note">
        为插件功能绑定全局快捷键，按下后直接打开对应功能。截图可绑定 <b>F1</b>、<b>Alt+1</b> 等；
        除 F1–F12 外，普通按键需要配合 Ctrl / Alt / Shift。
      </div>
      <div class="hotkey-list">
        ${rows || '<div class="settings-note">暂无可设置的功能</div>'}
      </div>
      ${hotkeys.error ? `<div class="market-error">${esc(hotkeys.error)}</div>` : ''}
    </div>`;
}

const SETTINGS_SECTIONS = [
  { id: 'general', label: '通用' },
  { id: 'hotkeys', label: '快捷键' },
  { id: 'plugins', label: '插件' },
  { id: 'about', label: '关于与更新' },
];

function settingsNavHtml(section) {
  return SETTINGS_SECTIONS
    .map((item) => `<button class="settings-nav-item ${item.id === section ? 'active' : ''}" data-settings-section="${item.id}">${item.label}</button>`)
    .join('');
}

function settingsSectionHtml(section, s, data, snapLabel) {
  if (section === 'hotkeys') {
    return renderHotkeysCard();
  }
  if (section === 'plugins') {
    const market = state.market;
    if (!market) {
      return `<div class="settings-card"><h2>插件</h2><div class="settings-note">正在读取插件…</div></div>`;
    }
    const installed = market.installed || [];
    const rows = installed.map((plugin) => `
      <div class="field">
        <div class="field-label">${esc(plugin.name)}<small>v${esc(plugin.version || '')} · ${plugin.enabled ? '已启用' : '已禁用'}</small></div>
        <div class="field-control">
          <label class="switch"><input type="checkbox" data-plugin-toggle="${esc(plugin.id)}" aria-label="启用或禁用 ${esc(plugin.name)}" ${plugin.enabled ? 'checked' : ''} /><span></span></label>
          <button class="btn small" data-action="uninstall" data-id="${esc(plugin.id)}">卸载</button>
        </div>
      </div>`).join('');
    return `
    <div class="settings-card">
      <h2>已安装插件</h2>
      ${rows || '<div class="settings-note">还没有安装插件</div>'}
      <div class="field">
        <div class="field-label"></div>
        <div class="field-control">
          <button class="btn small" data-action="install-file">安装插件</button>
          <button class="btn small" data-action="view-market">插件市场</button>
          <button class="btn small" data-action="open-plugins-dir">打开目录</button>
        </div>
      </div>
    </div>`;
  }
  if (section === 'about') {
    return `
    <div class="settings-card">
      <h2>关于</h2>
      <div class="info-list">
        <div class="info-row"><span class="key">版本</span><span class="val">启点 ${esc(data.version || '')}</span></div>
        <div class="info-row"><span class="key">截图插件</span><span class="val">${snapLabel}</span></div>
        <div class="info-row"><span class="key">插件 API</span><span class="val">plugin.json / onPluginEnter / dbStorage / screenCapture</span></div>
      </div>
      <div class="field">
        <div class="field-label">软件更新</div>
        <div class="field-control">
          <button class="btn small" data-action="check-update">检查更新</button>
          <span class="field-hint" id="updateStatus">当前版本 v${esc(data.version || '')}</span>
        </div>
      </div>
    </div>
`;
  }
  return `
    <div class="settings-card">
      <h2>启动与外观</h2>
      <div class="field">
        <div class="field-label">全局快捷键<small>唤起 / 隐藏启动器</small></div>
        <div class="field-control">
          <input type="text" id="setHotkey" aria-label="全局快捷键" value="${esc(s.hotkey || 'Alt+Space')}" spellcheck="false" />
          <button class="btn small" data-action="save-hotkey">保存</button>
          ${data.hotkeyRegistered === false ? `<span class="field-hint" style="color:var(--danger)">注册失败，当前使用 ${esc(prettyHotkey(data.effectiveHotkey || 'Control+Alt+Space'))}</span>` : ''}
        </div>
      </div>
      <div class="field">
        <div class="field-label">主题</div>
        <div class="field-control">
          <select id="setTheme" aria-label="主题">
            <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>深色</option>
            <option value="light" ${s.theme === 'light' ? 'selected' : ''}>浅色</option>
          </select>
        </div>
      </div>
      <div class="field">
        <div class="field-label">失去焦点时隐藏</div>
        <div class="field-control">
          <label class="switch"><input type="checkbox" id="setHideOnBlur" aria-label="失去焦点时隐藏" ${s.hideOnBlur !== false ? 'checked' : ''} /><span></span></label>
        </div>
      </div>
      <div class="field">
        <div class="field-label">开机自动启动<small>登录后驻留托盘</small></div>
        <div class="field-control">
          <label class="switch"><input type="checkbox" id="setAutoStart" aria-label="开机自动启动" ${s.autoStart ? 'checked' : ''} /><span></span></label>
        </div>
      </div>
    </div>
    <div class="settings-card">
      <h2>搜索</h2>
      <div class="field">
        <div class="field-label">网页搜索<small>在结果底部显示浏览器搜索入口</small></div>
        <div class="field-control">
          <label class="switch"><input type="checkbox" id="setWebSearchEnabled" aria-label="网页搜索" ${s.webSearchEnabled !== false ? 'checked' : ''} /><span></span></label>
        </div>
      </div>
      <div class="field ${s.webSearchEnabled === false ? 'field-disabled' : ''}" id="webSearchUrlField">
        <div class="field-label">搜索引擎地址<small>使用浏览器搜索时的网址模板，{q} 为占位符</small></div>
        <div class="field-control">
          <input type="text" id="setWebSearchUrl" aria-label="搜索引擎地址" value="${esc(s.webSearchUrl || 'https://www.bing.com/search?q={q}')}" spellcheck="false" ${s.webSearchEnabled === false ? 'disabled' : ''} />
        </div>
      </div>
    </div>
    <div class="settings-card">
      <h2>截图</h2>
      <div class="field">
        <div class="field-label">自动保存<small>每次截图额外保存一份到本地目录</small></div>
        <div class="field-control">
          <label class="switch"><input type="checkbox" id="setAutoSave" aria-label="自动保存截图" ${s.autoSave ? 'checked' : ''} /><span></span></label>
        </div>
      </div>
      <div class="field">
        <div class="field-label">保存目录<small>留空时默认保存到「图片\\QiDian」</small></div>
        <div class="field-control">
          <input type="text" id="setAutoSaveDir" aria-label="截图自动保存目录" value="${esc(s.autoSaveDir || '')}" placeholder="默认：图片\\QiDian" spellcheck="false" />
          <button class="btn small" data-action="choose-autosave-dir">选择目录</button>
        </div>
      </div>
      <div class="field">
        <div class="field-label">文件名模板<small>支持 %Y %m %d %H %M %S 占位符</small></div>
        <div class="field-control">
          <input type="text" id="setAutoSaveTemplate" aria-label="截图文件名模板" value="${esc(s.autoSaveTemplate || 'QiDian_%Y%m%d_%H%M%S')}" spellcheck="false" />
        </div>
      </div>
      <div class="field">
        <div class="field-label">标注工具快捷键<small>12 个不重复字母（A-Z）</small></div>
        <div class="field-control">
          <input type="text" id="setToolKeys" aria-label="标注工具快捷键" maxlength="12" value="${esc(String(state.toolKeys || 'vrolaphtmben').toUpperCase())}" spellcheck="false" />
          <button class="btn small" data-action="save-tool-keys">保存</button>
        </div>
      </div>
    </div>`;
}

function renderSettings() {
  const s = state.settings || {};
  const data = state.data || {};
  const section = state.settingsSection || 'general';
  const snapPlugin = (data.plugins || []).find((plugin) => plugin.id === 'screenshot');
  const snapLabel = snapPlugin
    ? `v${esc(snapPlugin.version || '')} · 截图 / 贴图 / 离线 OCR`
    : '未安装';
  if (section === 'plugins' && !state.market) {
    els.content.innerHTML = `
      <div class="settings-page">
        <aside class="settings-nav">${settingsNavHtml(section)}</aside>
        <div class="settings-pane"><div class="settings-card"><h2>插件</h2><div class="settings-note">正在读取插件…</div></div></div>
      </div>`;
    if (!state.marketLoading) {
      const token = state.viewToken;
      state.marketLoading = true;
      loadMarket().then(() => {
        state.marketLoading = false;
        if (token === state.viewToken && state.view === 'settings' && state.settingsSection === 'plugins') renderSettings();
      });
    }
    bindSettingsEvents();
    return;
  }
  els.content.innerHTML = `
    <div class="settings-page">
      <aside class="settings-nav">${settingsNavHtml(section)}</aside>
      <div class="settings-pane">${settingsSectionHtml(section, s, data, snapLabel)}</div>
    </div>`;
  bindSettingsEvents();
}

const settingsSaveTimers = new Map();

function clearSettingsSaveTimers() {
  for (const timer of settingsSaveTimers.values()) clearTimeout(timer);
  settingsSaveTimers.clear();
}

async function applySettings(patch) {
  const res = await api.settingsSet(patch);
  if (!res || res.ok === false) {
    toast((res && res.error) || '保存失败', true);
    return false;
  }
  state.settings = { ...(state.settings || {}), ...(res.settings || patch) };
  if (patch.theme) applyTheme(patch.theme);
  return true;
}

function bindSettingsEvents() {
  els.content.querySelectorAll('[data-settings-section]').forEach((button) => {
    button.addEventListener('click', () => {
      state.settingsSection = button.dataset.settingsSection;
      renderSettings();
    });
  });
  const checkbox = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', async () => {
      const next = !!el.checked;
      const ok = await applySettings({ [key]: next });
      if (!ok) el.checked = !next;
    });
  };
  checkbox('setHideOnBlur', 'hideOnBlur');
  checkbox('setAutoStart', 'autoStart');
  checkbox('setAutoSave', 'autoSave');
  const webSearchToggle = document.getElementById('setWebSearchEnabled');
  if (webSearchToggle) {
    webSearchToggle.addEventListener('change', async () => {
      const enabled = !!webSearchToggle.checked;
      const urlField = document.getElementById('webSearchUrlField');
      const urlInput = document.getElementById('setWebSearchUrl');
      if (urlField) urlField.classList.toggle('field-disabled', !enabled);
      if (urlInput) urlInput.disabled = !enabled;
      const ok = await applySettings({ webSearchEnabled: enabled });
      if (!ok) {
        webSearchToggle.checked = !enabled;
        if (urlField) urlField.classList.toggle('field-disabled', enabled);
        if (urlInput) urlInput.disabled = enabled;
      }
    });
  }
  const themeEl = document.getElementById('setTheme');
  if (themeEl) {
    themeEl.addEventListener('change', async () => {
      const prev = (state.settings && state.settings.theme) || 'dark';
      const next = themeEl.value;
      const ok = await applySettings({ theme: next });
      if (!ok) themeEl.value = prev;
    });
  }
  const textSave = (id, key, fallback) => {
    const el = document.getElementById(id);
    if (!el) return;
    const commit = () => {
      const prevTimer = settingsSaveTimers.get(key);
      if (prevTimer) {
        clearTimeout(prevTimer);
        settingsSaveTimers.delete(key);
      }
      const value = el.value.trim();
      applySettings({ [key]: value || fallback });
    };
    el.addEventListener('input', () => {
      const prevTimer = settingsSaveTimers.get(key);
      if (prevTimer) clearTimeout(prevTimer);
      settingsSaveTimers.set(key, setTimeout(commit, 600));
    });
    el.addEventListener('blur', () => {
      if (settingsSaveTimers.has(key)) commit();
    });
  };
  els.content.querySelectorAll('[data-plugin-toggle]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const id = cb.dataset.pluginToggle;
      const res = await api.marketToggle(id, cb.checked);
      if (!res || res.ok === false) {
        cb.checked = !cb.checked;
        toast((res && res.error) || '操作失败', true);
        return;
      }
      toast(cb.checked ? '已启用' : '已禁用');
      await loadMarket();
      await loadState();
      await loadHotkeys();
      refreshCurrentView();
    });
  });
  textSave('setWebSearchUrl', 'webSearchUrl', 'https://www.bing.com/search?q={q}');
  textSave('setAutoSaveDir', 'autoSaveDir', '');
  textSave('setAutoSaveTemplate', 'autoSaveTemplate', 'QiDian_%Y%m%d_%H%M%S');
}

/* ---------------- 视图切换 ---------------- */
async function setView(view, { focus = true } = {}) {
  cancelSearch();
  hideFileMenu();
  hideDropMask();
  if (state.view === 'settings' && view !== 'settings') {
    stopHotkeyRecording();
    clearSettingsSaveTimers();
  }
  const token = ++state.viewToken;
  state.view = view;
  api.setView(view);
  const isSearch = view === 'search';
  els.searchBar.classList.toggle('hidden', !isSearch);
  els.viewHead.classList.toggle('hidden', isSearch);
  els.viewTitle.textContent = view === 'market' ? '插件管理' : view === 'settings' ? '设置' : '启点';
  els.viewActions.innerHTML = '';
  els.content.scrollTop = 0;
  if (!isSearch) api.resize(650);

  if (view === 'search') {
    if (els.input.value.trim()) await runSearch();
    else renderSearch();
    if (token !== state.viewToken || state.view !== 'search') return;
    if (focus) els.input.focus();
    return;
  }
  if (view === 'market') {
    els.content.innerHTML = `<div class="empty"><div class="empty-title">正在读取插件…</div></div>`;
    await loadMarket();
    if (token !== state.viewToken || state.view !== 'market') return;
    renderMarket();
  } else if (view === 'settings') {
    await loadState();
    if (token !== state.viewToken || state.view !== 'settings') return;
    await loadHotkeys();
    if (token !== state.viewToken || state.view !== 'settings') return;
    state.settings = state.data ? state.data.settings : state.settings;
    renderSettings();
  }
}

async function loadHotkeys() {
  try {
    const res = await api.hotkeysList();
    if (res && res.ok) state.hotkeys = { items: res.items || [], errors: res.errors || [] };
    else state.hotkeys = { items: [], errors: [], error: (res && res.error) || '读取快捷键失败' };
  } catch (err) {
    state.hotkeys = { items: [], errors: [], error: err.message };
  }
}

async function loadState() {
  try {
    const overlay = await api.overlayGetConfig();
    if (overlay && overlay.ok) state.toolKeys = String(overlay.toolKeys || '');
  } catch (_) { /* ignore */ }
  try {
    const res = await api.getState();
    if (res && res.ok) {
      state.data = res.state;
      state.version = res.state.version;
      state.settings = res.state.settings;
      applyTheme(res.state.theme);
      els.hotkey.textContent = prettyHotkey(res.state.hotkey);
      els.hotkey.classList.toggle('warn', res.state.hotkeyRegistered === false);
      if (res.state.hotkeyRegistered === false) {
        els.hotkey.textContent = `${prettyHotkey(res.state.hotkey)} 未生效`;
        els.hotkey.title = `当前使用 ${prettyHotkey(res.state.effectiveHotkey || 'Control+Alt+Space')}`;
      } else {
        els.hotkey.title = '全局快捷键';
      }
    }
  } catch (err) {
    console.error('加载状态失败', err);
  }
}

async function loadMarket() {
  try {
    const res = await api.marketList();
    if (res && res.ok) state.market = res.data;
    else toast((res && res.error) || '读取插件失败', true);
  } catch (err) {
    toast(`读取插件失败：${err.message}`, true);
  }
}

function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  els.body.dataset.theme = value;
}

function prettyHotkey(hotkey) {
  return String(hotkey || '').replace(/\+/g, ' + ');
}

/* ---------------- 搜索 ---------------- */
let searchTimer = null;
function cancelSearch() {
  clearTimeout(searchTimer);
  cancelFit();
  state.searchSeq++;
}
function scheduleSearch() {
  cancelSearch();
  if (state.composing) return;
  searchTimer = setTimeout(runSearch, els.input.value.trim() ? 110 : 0);
}

async function runSearch() {
  cancelSearch();
  const token = state.searchSeq;
  const query = els.input.value;
  if (!query.trim()) {
    state.query = query;
    state.items = [];
    state.selected = 0;
    renderSearch();
    return;
  }
  const res = await api.search(query);
  if (token !== state.searchSeq || state.view !== 'search' || query !== els.input.value) return;
  state.query = query;
  if (res && res.ok) {
    state.items = res.results || [];
    state.selected = 0;
  } else {
    state.items = [];
    toast((res && res.error) || '搜索失败', true);
  }
  renderSearch();
  return true;
}

async function runItem(item) {
  if (!item) return;
  try {
    const res = await api.run(item);
    if (!res) return;
    if (res.ok === false) {
      toast(res.error || '执行失败', true);
      return;
    }
    if (res.toast) toast(res.toast);
    if (res.view) await setView(res.view);
    if (res.hide) {
      state.query = '';
      els.input.value = '';
      state.items = [];
      renderSearch();
      api.hide();
    }
  } catch (err) {
    toast(`执行失败：${err.message}`, true);
  }
}

/* ---------------- 事件 ---------------- */
function bindEvents() {
  els.content.addEventListener('load', event => {
    if (event.target.matches('.item-icon img')) event.target.classList.add('loaded');
  }, true);
  els.content.addEventListener('error', event => {
    if (event.target.matches('.item-icon img')) event.target.remove();
  }, true);
  els.input.addEventListener('input', () => scheduleSearch());
  els.input.addEventListener('compositionstart', () => { state.composing = true; cancelSearch(); });
  els.input.addEventListener('compositionend', () => { state.composing = false; scheduleSearch(); });

  document.addEventListener('keydown', (event) => {
    const key = event.key;
    if (event.ctrlKey && key.toLowerCase() === 'k') {
      event.preventDefault();
      setView('market');
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      if (!els.fileMenu.classList.contains('hidden')) { hideFileMenu(); return; }
      if (!els.dropMask.classList.contains('hidden')) { hideDropMask(); return; }
      if (state.view !== 'search') { setView('search'); return; }
      if (els.input.value) { els.input.value = ''; state.query = ''; runSearch(); return; }
      api.hide();
      return;
    }
    if (state.view !== 'search') return;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (!state.items.length) return;
      event.preventDefault();
      const delta = key === 'ArrowDown' ? 1 : -1;
      state.selected = (state.selected + delta + state.items.length) % state.items.length;
      applySelection();
      return;
    }
    if (key === 'Enter') {
      if (state.composing || event.isComposing) return;
      if (state.query !== els.input.value) {
        event.preventDefault();
        runSearch().then(applied => {
          if (applied) runItem(state.items[0]);
        });
        return;
      }
      if (state.items.length) {
        event.preventDefault();
        runItem(state.items[state.selected]);
      }
    }
  });

  els.content.addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      if (action === 'view-market') { setView('market'); return; }
      if (action === 'view-settings') { setView('settings'); return; }
      if (action === 'clear-query') { els.input.value = ''; state.query = ''; runSearch(); els.input.focus(); return; }
      if (action === 'try') { els.input.value = actionEl.dataset.query || ''; runSearch(); return; }
      if (action === 'open-install') { await installFromFile(); return; }
      if (action === 'install-file') { await installFromFile(); return; }
      if (action === 'install-folder') { await installFromFolder(); return; }
      if (action === 'refresh') { await refreshMarket(); return; }
      if (action === 'open-dir') { await api.openPluginsDir(); toast('已打开插件目录'); return; }
      if (action === 'open-plugins-dir') { await api.openPluginsDir(); return; }
      if (action === 'open-data-dir') { await api.openPath((state.data || {}).dataDir || ''); return; }
      if (action === 'install-optional') { await installOptional(actionEl.dataset.id); return; }
      if (action === 'uninstall') { await uninstallPlugin(actionEl.dataset.id); return; }
      if (action === 'open-plugin-folder') { await api.openPluginFolder(actionEl.dataset.id); return; }
      if (action === 'open-plugin') { await api.openPlugin(actionEl.dataset.id, null); return; }
      if (action === 'reindex') {
        toast('正在重新索引应用…');
        const res = await api.appsRefresh();
        if (res && res.ok) { toast(`索引完成：${res.count} 个应用`); await loadState(); renderSettings(); }
        else toast((res && res.error) || '索引失败', true);
        return;
      }
      if (action === 'save-hotkey') { await saveSettings({ hotkeyOnly: true }); return; }
      if (action === 'choose-autosave-dir') {
        const res = await api.chooseAutoSaveDir();
        if (!res || res.canceled) return;
        if (res.ok === false) { toast(res.error || '选择目录失败', true); return; }
        const dir = String(res.dir || '').trim();
        const ok = await applySettings({ autoSaveDir: dir });
        if (ok) {
          const input = document.getElementById('setAutoSaveDir');
          if (input) input.value = dir;
          toast('已更新自动保存目录');
        }
        return;
      }
      if (action === 'save-tool-keys') {
        const input = document.getElementById('setToolKeys');
        const value = input ? input.value.trim() : '';
        const res = await api.overlaySetToolKeys(value);
        if (res && res.ok) {
          state.toolKeys = String(res.toolKeys || '');
          if (input) input.value = state.toolKeys.toUpperCase();
          toast('标注工具快捷键已保存');
        } else {
          toast((res && res.error) || '保存快捷键失败', true);
        }
        return;
      }
      if (action === 'check-update') {
        const status = document.getElementById('updateStatus');
        if (status) status.textContent = '正在检查更新…';
        const res = await api.updaterCheck();
        if (!res || res.ok === false) {
          const msg = (res && res.error) || '检查失败';
          if (status) status.textContent = msg;
          toast(msg, true); return;
        }
        if (status) {
          status.textContent = res.hasUpdate
            ? `发现新版本 ${res.latest}（当前 ${res.current}），正在准备下载…`
            : `已是最新版本 ${res.current}`;
        }
        if (res.hasUpdate) {
          const install = await api.updaterInstall();
          if (install && install.canceled) {
            if (status) status.textContent = `已取消更新（新版本 ${res.latest}）`;
          } else if (install && install.ok) {
            toast('正在安装更新…');
          } else if (install && install.error) {
            if (status) status.textContent = install.error;
            toast(install.error, true);
          }
        }
        return;
      }
      if (action === 'record-hotkey') { startHotkeyRecording(actionEl.dataset.key); return; }
      if (action === 'clear-hotkey') { await clearHotkey(actionEl.dataset.key); return; }
      return;
    }
    const itemEl = event.target.closest('.item');
    if (itemEl) {
      const index = Number(itemEl.dataset.index);
      if (Number.isFinite(index)) {
        state.selected = index;
        applySelection();
        runItem(state.items[index]);
      }
    }
  });

  els.content.addEventListener('change', async (event) => {
    const input = event.target.closest('input[data-action="toggle-plugin"]');
    if (!input) return;
    const res = await api.marketToggle(input.dataset.id, input.checked);
    if (res && res.ok === false) {
      toast(res.error || '操作失败', true);
      input.checked = !input.checked;
      return;
    }
    toast(input.checked ? '插件已启用' : '插件已禁用');
    await loadMarket();
    await loadState();
    await loadHotkeys();
    refreshCurrentView();
  });

  els.backBtn.addEventListener('click', () => setView('search'));

  api.onView((payload) => {
    if (payload && payload.view) setView(payload.view);
  });
  api.onRefresh(async () => {
    await loadState();
    if (state.view === 'market') {
      await loadMarket();
      renderMarket();
    } else if (state.view === 'settings') {
      await loadHotkeys();
      renderSettings();
    } else if (state.view === 'search') {
      if (state.query.trim()) await runSearch();
      else renderSearch();
    }
  });
  api.onShown(async (payload) => {
    stopHotkeyRecording();
    hideFileMenu();
    hideDropMask();
    // 每次唤起都从干净状态开始：取消待执行/在途的旧搜索并立即清空旧结果，
    // 不能等 loadState() 回来再清（否则旧结果会先露出来，甚至被迟到响应写回）。
    cancelSearch();
    state.composing = false;
    els.input.value = '';
    state.query = '';
    state.items = [];
    state.selected = 0;
    const view = payload && payload.view ? payload.view : 'search';
    await setView(view);
    await loadState();
    if (view === 'search') requestAnimationFrame(() => els.input.focus());
  });
  api.onHidden(() => {
    cancelSearch();
    clearSettingsSaveTimers();
    hideFileMenu();
    hideDropMask();
    state.composing = false;
    stopHotkeyRecording();
    els.input.value = '';
    state.query = '';
    state.items = [];
    state.selected = 0;
    els.content.innerHTML = '';
  });

  // 拖放安装
  els.fileMenu.addEventListener('click', async (event) => {
    if (event.target === els.fileMenu) {
      hideFileMenu();
      return;
    }
    const button = event.target.closest('[data-file-action]');
    if (!button) return;
    const action = button.dataset.fileAction;
    const targets = fileMenuPaths.slice();
    hideFileMenu();
    if (action === 'cancel') return;
    let failed = 0;
    for (const target of targets) {
      const res = await api.fileAction(action, target);
      if (!res || res.ok === false) failed += 1;
    }
    if (action === 'copy-path' && !failed) toast('已复制路径');
    else if (action === 'reveal' && !failed) toast('已在资源管理器中定位');
    else if (failed) toast('操作失败', true);
  });

  window.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth += 1;
    els.dropMask.classList.remove('hidden');
  });
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) els.dropMask.classList.add('hidden');
  });
  window.addEventListener('drop', async (event) => {
    event.preventDefault();
    hideDropMask();
    const dtItems = Array.from((event.dataTransfer && event.dataTransfer.items) || []);
    const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
    const entries = files.map((file, idx) => {
      const filePath = api.getPathForFile(file);
      let isDir = false;
      try {
        const entry = dtItems[idx] && dtItems[idx].webkitGetAsEntry ? dtItems[idx].webkitGetAsEntry() : null;
        isDir = !!(entry && entry.isDirectory);
      } catch (_) {
        isDir = !file.type && file.size === 0 && !/\.[a-z0-9]{1,8}$/i.test(file.name || '');
      }
      return { path: filePath, isDir };
    }).filter((item) => item.path);
    if (!entries.length) { toast('没有识别到有效的文件路径', true); return; }

    const pluginPackages = entries.filter((e) => !e.isDir && /\.(upx|zip|asar)$/i.test(e.path)).map((e) => e.path);
    const dirCandidates = entries.filter((e) => e.isDir).map((e) => e.path);
    const otherFiles = entries.filter((e) => !e.isDir && !/\.(upx|zip|asar)$/i.test(e.path)).map((e) => e.path);
    let installedAny = false;

    for (const source of pluginPackages) {
      const res = await api.marketInstall(source, false);
      if (res && res.canceled) continue;
      if (res && res.ok) {
        toast(`已安装：${res.plugin.name}`);
        installedAny = true;
      } else if (res && res.code === 'EEXIST') {
        toast('该插件已安装，请先在插件管理中卸载', true);
      } else {
        toast((res && res.error) || '安装失败', true);
      }
    }
    for (const dir of dirCandidates) {
      const res = await api.marketInstall(dir, false);
      if (res && res.canceled) continue;
      if (res && res.ok) {
        toast(`已安装：${res.plugin.name}`);
        installedAny = true;
      } else if (res && (res.code === 'ENOMANIFEST' || res.code === 'EBADTYPE')) {
        otherFiles.push(dir);
      } else if (res && res.code === 'EEXIST') {
        toast('该插件已安装，请先在插件管理中卸载', true);
      } else {
        toast((res && res.error) || '安装失败', true);
      }
    }
    if (installedAny) {
      await loadMarket();
      await loadState();
      await loadHotkeys();
      refreshCurrentView();
    }
    if (otherFiles.length) showFileMenu(otherFiles);
  });
}

async function installFromFile() {
  const res = await api.installFromFile();
  await handleInstallResult(res);
}
async function installFromFolder() {
  const res = await api.installFromFolder();
  await handleInstallResult(res);
}
async function handleInstallResult(res) {
  if (!res) return;
  if (res.canceled) return;
  if (res.ok) {
    toast(res.toast || `已安装：${res.plugin ? res.plugin.name : ''}`);
    await loadMarket();
    await loadState();
    await loadHotkeys();
    refreshCurrentView();
  } else {
    toast(res.error || '安装失败', true);
  }
}

async function installOptional(id) {
  const res = await api.marketInstallOptional(id);
  if (res && res.canceled) return;
  if (res && res.ok) {
    toast(`已安装：${res.plugin.name}`);
  } else {
    toast((res && res.error) || '安装失败', true);
  }
  await loadMarket();
  await loadState();
  await loadHotkeys();
  refreshCurrentView();
}

async function uninstallPlugin(id) {
  const res = await api.marketUninstall(id);
  if (res && res.canceled) return;
  if (res && res.ok) toast('插件已卸载');
  else if (res && res.ok === false) toast(res.error || '卸载失败', true);
  await loadMarket();
  await loadState();
  await loadHotkeys();
  refreshCurrentView();
}

async function refreshMarket() {
  const res = await api.marketRefresh();
  if (res && res.ok) state.market = { ...(state.market || {}), ...res.data, pluginsDir: (state.market || {}).pluginsDir };
  await loadMarket();
  renderMarket();
  toast('插件列表已刷新');
}

async function saveSettings({ hotkeyOnly }) {
  const patch = {};
  if (hotkeyOnly) {
    patch.hotkey = document.getElementById('setHotkey').value.trim();
  } else {
    patch.hotkey = document.getElementById('setHotkey').value.trim();
    patch.theme = document.getElementById('setTheme').value;
    patch.hideOnBlur = document.getElementById('setHideOnBlur').checked;
    patch.autoStart = document.getElementById('setAutoStart').checked;
    const autoSaveEl = document.getElementById('setAutoSave');
    if (autoSaveEl) patch.autoSave = !!autoSaveEl.checked;
    const dirEl = document.getElementById('setAutoSaveDir');
    if (dirEl) patch.autoSaveDir = dirEl.value.trim();
    const webEnabledEl = document.getElementById('setWebSearchEnabled');
    if (webEnabledEl) patch.webSearchEnabled = !!webEnabledEl.checked;
    const webEl = document.getElementById('setWebSearchUrl');
    if (webEl) patch.webSearchUrl = webEl.value.trim() || 'https://www.bing.com/search?q={q}';
    const tplEl = document.getElementById('setAutoSaveTemplate');
    if (tplEl) patch.autoSaveTemplate = tplEl.value.trim() || 'QiDian_%Y%m%d_%H%M%S';
  }
  const res = await api.settingsSet(patch);
  if (res && res.ok) {
    toast('设置已保存');
    await loadState();
    await loadHotkeys();
    if (state.view === 'settings') renderSettings();
  } else {
    toast((res && res.error) || '保存失败', true);
  }
}

function acceleratorFromEvent(event) {
  let key = event.key;
  if (!key || ['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock'].includes(key)) return '';
  if (key === 'Escape') return '';
  if (key === ' ') key = 'Space';
  if (key === 'ArrowUp') key = 'Up';
  if (key === 'ArrowDown') key = 'Down';
  if (key === 'ArrowLeft') key = 'Left';
  if (key === 'ArrowRight') key = 'Right';
  const named = ['Space', 'Enter', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Up', 'Down', 'Left', 'Right'];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) {
    // F1–F24 可以单独使用
  } else if (key.length === 1 && /[a-z0-9]/i.test(key)) {
    key = key.toUpperCase();
  } else if (!named.includes(key)) {
    return '';
  }
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Ctrl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (!modifiers.length && !/^F\d{1,2}$/.test(key)) return '';
  return [...modifiers, key].join('+');
}

function stopHotkeyRecording() {
  if (state.recordingHandler) {
    document.removeEventListener('keydown', state.recordingHandler, true);
    state.recordingHandler = null;
  }
  state.recordingKey = null;
}

function startHotkeyRecording(key) {
  stopHotkeyRecording();
  state.recordingKey = key;
  const button = Array.from(els.content.querySelectorAll('[data-action="record-hotkey"]')).find((el) => el.dataset.key === key);
  if (button) {
    button.classList.add('recording');
    button.textContent = '按下快捷键…';
  }
  state.recordingHandler = async (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      stopHotkeyRecording();
      renderSettings();
      return;
    }
    const accelerator = acceleratorFromEvent(event);
    if (!accelerator) {
      event.preventDefault();
      event.stopPropagation();
      if (!['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) {
        toast('请使用 F1–F12，或带 Ctrl / Alt / Shift 的组合键', true);
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    stopHotkeyRecording();
    const res = await api.hotkeysSet(key, accelerator);
    if (res && res.ok) toast(`已绑定：${prettyHotkey(res.accelerator || accelerator)}`);
    else toast((res && res.error) || '设置快捷键失败', true);
    await loadHotkeys();
    if (state.view === 'settings') renderSettings();
  };
  document.addEventListener('keydown', state.recordingHandler, true);
}

async function clearHotkey(key) {
  stopHotkeyRecording();
  const res = await api.hotkeysClear(key);
  if (res && res.ok) toast('快捷键已清除');
  else toast((res && res.error) || '清除失败', true);
  await loadHotkeys();
  if (state.view === 'settings') renderSettings();
}

/* ---------------- 初始化 ---------------- */
async function init() {
  document.body.classList.toggle('native-corners', navigator.platform.startsWith('Win'));
  bindEvents();
  await loadState();
  applyTheme(state.settings ? state.settings.theme : 'dark');
  await setView('search');
  requestAnimationFrame(() => els.input.focus());
}

window.__test = {
  get version() { return state.version; },
  setQuery(query) {
    els.input.value = String(query || '');
    state.query = els.input.value;
    return runSearch();
  },
  async setView(view) {
    await setView(view);
    return view;
  },
  async refresh() {
    await loadState();
    if (state.view === 'market') { await loadMarket(); renderMarket(); }
    else if (state.view === 'settings') { await loadHotkeys(); renderSettings(); }
    else renderSearch();
  },
};

init();
