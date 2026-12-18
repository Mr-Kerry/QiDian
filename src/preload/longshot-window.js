'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('longshotAPI', {
  onData: (callback) => {
    ipcRenderer.on('longshot:data', (_event, data) => callback(data || {}));
  },
  copy: () => ipcRenderer.invoke('longshot:copy'),
  save: () => ipcRenderer.invoke('longshot:save'),
  pin: () => ipcRenderer.invoke('longshot:pin'),
  ocr: () => ipcRenderer.invoke('longshot:ocr'),
  minimize: () => ipcRenderer.invoke('longshot:minimize'),
  close: () => ipcRenderer.invoke('longshot:close'),
});
