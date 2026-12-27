'use strict';

// For the head of the small window (renderer/need.html): the saved accounts it
// offers, by their emails, and what you click there.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('need', {
  onAccounts: (listener) => ipcRenderer.on('need:accounts', (_event, state) => listener(state)),
  ready: () => ipcRenderer.send('need:ready'),
  fill: (id) => ipcRenderer.send('need:fill', id),
  saving: (on) => ipcRenderer.send('need:saving', on === true)
});
