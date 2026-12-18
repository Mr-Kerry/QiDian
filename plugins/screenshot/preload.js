'use strict';

const { ipcRenderer } = require('electron');

window.screenshot = {
  begin: () => ipcRenderer.invoke('screenshot:begin'),
};
