'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let initPayload = null;
let initCallback = null;

ipcRenderer.on('overlay:init', (_event, payload) => {
  initPayload = payload;
  if (initCallback) {
    const cb = initCallback;
    initCallback = null;
    cb(payload);
  }
});

contextBridge.exposeInMainWorld('overlayAPI', {
  onInit: (cb) => {
    if (initPayload) cb(initPayload);
    else initCallback = cb;
  },
  ready: () => ipcRenderer.send('overlay:ready'),
  copy: (dataURL) => ipcRenderer.send('overlay:action', { action: 'copy', dataURL }),
  save: (dataURL) => ipcRenderer.send('overlay:action', { action: 'save', dataURL }),
  cancel: () => ipcRenderer.send('overlay:action', { action: 'cancel' }),
});
