'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const api = {
  search: (query) => ipcRenderer.invoke('launcher:search', query),
  run: (item) => ipcRenderer.invoke('launcher:run', item),
  getState: () => ipcRenderer.invoke('launcher:state'),
  hide: () => ipcRenderer.send('launcher:hide'),
  resize: (height) => ipcRenderer.invoke('launcher:resize', height),
  setView: (view) => ipcRenderer.send('launcher:view', view),

  marketList: () => ipcRenderer.invoke('market:list'),
  marketRefresh: () => ipcRenderer.invoke('market:refresh'),
  marketInstall: (source, force) => ipcRenderer.invoke('market:install', source, force),
  marketInstallOptional: (id) => ipcRenderer.invoke('market:install-optional', id),
  marketUninstall: (id) => ipcRenderer.invoke('market:uninstall', id),
  marketToggle: (id, enabled) => ipcRenderer.invoke('market:toggle', id, enabled),
  installFromFile: () => ipcRenderer.invoke('market:install-from-dialog'),
  installFromFolder: () => ipcRenderer.invoke('market:install-folder-dialog'),
  openPluginsDir: () => ipcRenderer.invoke('market:open-dir'),
  openPluginFolder: (id) => ipcRenderer.invoke('market:open-plugin-folder', id),
  openPlugin: (id, code) => ipcRenderer.invoke('market:open-plugin', id, code),

  chooseAutoSaveDir: () => ipcRenderer.invoke('settings:choose-dir'),
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  openSettingsFile: () => ipcRenderer.invoke('settings:open-file'),
  fileAction: (action, file) => ipcRenderer.invoke('file:action', action, file),

  hotkeysList: () => ipcRenderer.invoke('hotkeys:list'),
  hotkeysSet: (key, accelerator) => ipcRenderer.invoke('hotkeys:set', key, accelerator),
  hotkeysClear: (key) => ipcRenderer.invoke('hotkeys:clear', key),

  overlayGetConfig: () => ipcRenderer.invoke('overlay:get-config'),
  overlaySetToolKeys: (keys) => ipcRenderer.invoke('overlay:set-tool-keys', keys),

  updaterStatus: () => ipcRenderer.invoke('updater:status'),
  updaterSetFeed: (url) => ipcRenderer.invoke('updater:set-feed', url),
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterInstall: () => ipcRenderer.invoke('updater:install'),

  appsRefresh: () => ipcRenderer.invoke('apps:refresh'),
  showInFolder: (id) => ipcRenderer.invoke('apps:show-in-folder', id),
  openPath: (target) => ipcRenderer.invoke('shell:open-path', target),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (_) { return ''; }
  },

  onView: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('launcher:view', listener);
    return () => ipcRenderer.removeListener('launcher:view', listener);
  },
  onRefresh: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('launcher:refresh', listener);
    return () => ipcRenderer.removeListener('launcher:refresh', listener);
  },
  onShown: (cb) => {
    const listener = (_event, payload) => cb(payload || {});
    ipcRenderer.on('launcher:shown', listener);
    return () => ipcRenderer.removeListener('launcher:shown', listener);
  },
  onHidden: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('launcher:hidden', listener);
    return () => ipcRenderer.removeListener('launcher:hidden', listener);
  },
};

contextBridge.exposeInMainWorld('launcherAPI', api);
