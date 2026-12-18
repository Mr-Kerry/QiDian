'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let payload = null;
const waiters = [];

ipcRenderer.on('pin:image', (_event, data) => {
  payload = data;
  if (waiters.length) {
    const list = waiters.splice(0);
    for (const cb of list) {
      try { cb(payload); } catch (_) { /* ignore */ }
    }
  }
});

contextBridge.exposeInMainWorld('pinAPI', {
  onImage(cb) {
    if (payload) cb(payload);
    else waiters.push(cb);
  },
  copy: () => ipcRenderer.invoke('pin:copy'),
  save: () => ipcRenderer.invoke('pin:save'),
  close: () => ipcRenderer.invoke('pin:close'),
  getBounds: () => ipcRenderer.invoke('pin:get-bounds'),
  moveTo: (x, y) => ipcRenderer.send('pin:move', { x, y }),
  startDrag: () => ipcRenderer.invoke('pin:start-drag'),
  endDrag: () => ipcRenderer.invoke('pin:end-drag'),
  zoom: (factor, cursorX, cursorY) => ipcRenderer.invoke('pin:zoom', factor, cursorX, cursorY),
  menu: () => ipcRenderer.invoke('pin:menu'),
  cut: () => ipcRenderer.invoke('pin:cut'),
  ocr: () => ipcRenderer.invoke('pin:ocr'),
});
