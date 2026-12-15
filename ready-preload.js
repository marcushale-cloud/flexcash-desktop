// The "Getting ready" screen (ready.html): gets the steps from the app and sends back the buttons pressed.
'use strict';
const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('fxReady', {
  on: (fn) => {
    ipcRenderer.on('ready-state', (_e, s) => fn('state', s));
    ipcRenderer.on('ready-leave', () => fn('leave'));
    ipcRenderer.on('ready-reset', () => fn('reset'));
  },
  act: (id) => ipcRenderer.send('ready-act', String(id)),
  win: (what) => (what === 'menu' ? ipcRenderer.send('fx-menu') : ipcRenderer.send('fx-win', String(what))),
});
