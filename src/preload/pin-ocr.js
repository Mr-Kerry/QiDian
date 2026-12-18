'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let initial = null;
const initWaiters = [];
const resultWaiters = [];
const errorWaiters = [];

ipcRenderer.on('pin-ocr:init', (_event, data) => {
  initial = data;
  const list = initWaiters.splice(0);
  for (const cb of list) { try { cb(data); } catch (_) { /* ignore */ } }
});
ipcRenderer.on('pin-ocr:result', (_event, data) => {
  const list = resultWaiters.splice(0);
  for (const cb of list) { try { cb(data); } catch (_) { /* ignore */ } }
});
ipcRenderer.on('pin-ocr:error', (_event, message) => {
  const list = errorWaiters.splice(0);
  for (const cb of list) { try { cb(message); } catch (_) { /* ignore */ } }
});

contextBridge.exposeInMainWorld('pinOcr', {
  onInit(cb) {
    if (initial) cb(initial);
    else initWaiters.push(cb);
  },
  onResult(cb) { resultWaiters.push(cb); },
  onError(cb) { errorWaiters.push(cb); },
  copy: (text) => ipcRenderer.invoke('pin-ocr:copy', text),
  close: () => ipcRenderer.invoke('pin-ocr:close'),
});
