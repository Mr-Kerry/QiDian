'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ocr', {
  onData: (callback) => {
    ipcRenderer.on('ocr:data', (_event, data) => callback(data || {}));
  },
  copy: (text) => ipcRenderer.invoke('ocr:copy', String(text || '')),
  close: () => ipcRenderer.invoke('ocr:close'),
  minimize: () => ipcRenderer.invoke('ocr:minimize'),
  toggleTopmost: () => ipcRenderer.invoke('ocr:toggle-topmost'),
  chooseImage: () => ipcRenderer.invoke('ocr:choose-image'),
  readClipboardImage: () => ipcRenderer.invoke('ocr:read-clipboard-image'),
  translate: (text) => ipcRenderer.invoke('ocr:translate', String(text || '')),
  exportCsv: (rows) => ipcRenderer.invoke('ocr:export-csv', rows),
  exportExcel: (rows) => ipcRenderer.invoke('ocr:export-excel', rows),
  rerun: (dataURL, lang) => ipcRenderer.invoke('ocr:rerun', String(dataURL || ''), String(lang || 'auto')),
  capture: () => ipcRenderer.invoke('ocr:capture'),
});
