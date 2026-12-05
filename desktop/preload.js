'use strict';

// The only API the sandboxed renderer gets.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('llm2shell', {
  status: () => ipcRenderer.invoke('bridge:status'),
  send: (msg) => ipcRenderer.invoke('bridge:send', msg),
  request: (msg, timeoutMs) => ipcRenderer.invoke('bridge:request', msg, timeoutMs),
  onStatus: (listener) => ipcRenderer.on('bridge:status', (_event, status) => listener(status)),
  onEvent: (listener) => ipcRenderer.on('bridge:event', (_event, msg) => listener(msg)),
  openMedia: (file) => ipcRenderer.invoke('app:openMedia', file),
  showMedia: (file) => ipcRenderer.invoke('app:showMedia', file),
  imageMenu: (file) => ipcRenderer.invoke('app:imageMenu', file),
  pickFolder: (start) => ipcRenderer.invoke('app:pickFolder', start),
  openFolder: (dir) => ipcRenderer.invoke('app:openFolder', dir),
  revealPath: (p) => ipcRenderer.invoke('app:revealPath', p),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  notify: (title, body) => ipcRenderer.invoke('app:notify', { title, body }),
  flash: () => ipcRenderer.invoke('app:flash'),
  startBridge: (agentic) => ipcRenderer.invoke('app:startBridge', { agentic: agentic === true }),
  restartBridge: (agentic) => ipcRenderer.invoke('app:restartBridge', { agentic: agentic === true }),
  bridgeInfo: () => ipcRenderer.invoke('app:bridgeInfo'),
  stopBridge: () => ipcRenderer.invoke('app:stopBridge'),
  copyToken: () => ipcRenderer.invoke('app:copyToken'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  repoInfo: () => ipcRenderer.invoke('app:repo'),
  updateState: () => ipcRenderer.invoke('update:state'),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdate: (listener) => ipcRenderer.on('update:state', (_event, state) => listener(state)),
  browsers: () => ipcRenderer.invoke('setup:browsers'),
  extensionDir: () => ipcRenderer.invoke('setup:extensionDir'),
  openBrowser: (id) => ipcRenderer.invoke('setup:openBrowser', id),
  copyText: (text) => ipcRenderer.invoke('setup:copy', text),
  showExtension: () => ipcRenderer.invoke('setup:showExtension'),
  dragExtension: () => ipcRenderer.send('setup:dragExtension'),
  webllmBrowserInfo: () => ipcRenderer.invoke('webllmBrowser:info'),
  openWebllmBrowser: (id, opts) => ipcRenderer.invoke('webllmBrowser:open', id, opts || {}),
  hideChatWindow: (marker) => ipcRenderer.invoke('webllmBrowser:hide', marker),
  onBridgeExit: (listener) => ipcRenderer.on('bridge:child', (_event, info) => listener(info))
});
