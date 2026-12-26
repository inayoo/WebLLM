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
  notify: (title, body, options) => ipcRenderer.invoke('app:notify', { ...(options || {}), title, body }),
  onNotifyOpen: (listener) => ipcRenderer.on('app:notifyOpen', (_event, key) => listener(key)),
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
  appBrowserStart: () => ipcRenderer.invoke('appBrowser:start'),
  appBrowserOpen: (site) => ipcRenderer.invoke('appBrowser:open', site),
  appBrowserShow: (tabId, bounds) => ipcRenderer.invoke('appBrowser:show', tabId, bounds),
  appBrowserNav: (tabId, action) => ipcRenderer.invoke('appBrowser:nav', tabId, action),
  appBrowserClose: (tabId) => ipcRenderer.invoke('appBrowser:close', tabId),
  appBrowserList: () => ipcRenderer.invoke('appBrowser:list'),
  onAppBrowser: (listener) => ipcRenderer.on('appBrowser:state', (_event, state) => listener(state)),
  localAiCheck: () => ipcRenderer.invoke('localAi:check'),
  localAiInstall: (variant, dir) => ipcRenderer.invoke('localAi:install', variant, dir),
  localAiPlace: (dir, variant) => ipcRenderer.invoke('localAi:place', dir, variant),
  localAiPickPlace: (start) => ipcRenderer.invoke('localAi:pickPlace', start),
  localAiCancel: (remove) => ipcRenderer.invoke('localAi:cancel', remove === true),
  localAiRemove: () => ipcRenderer.invoke('localAi:remove'),
  localAiStart: () => ipcRenderer.invoke('localAi:start'),
  localAiStop: () => ipcRenderer.invoke('localAi:stop'),
  localAiWatch: (on) => ipcRenderer.invoke('localAi:watch', on === true),
  localAiChat: (id, messages, tools) => ipcRenderer.invoke('localAi:chat', id, messages, tools),
  localAiTokens: (texts) => ipcRenderer.invoke('localAi:tokens', texts),
  localAiAbort: (id) => ipcRenderer.invoke('localAi:abort', id),
  localAiChats: () => ipcRenderer.invoke('localAi:chats'),
  localAiSaveChat: (chat) => ipcRenderer.invoke('localAi:saveChat', chat),
  localAiDeleteChat: (id) => ipcRenderer.invoke('localAi:deleteChat', id),
  onLocalAi: (listener) => {
    ipcRenderer.on('localAi:progress', (_event, p) => listener('progress', p));
    ipcRenderer.on('localAi:state', (_event, s) => listener('state', s));
    ipcRenderer.on('localAi:delta', (_event, d) => listener('delta', d));
    ipcRenderer.on('localAi:usage', (_event, u) => listener('usage', u));
  },
  onBridgeExit: (listener) => ipcRenderer.on('bridge:child', (_event, info) => listener(info))
});
