'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * LLM2Shell desktop app (Electron main process).
 *
 * The window shows every Gemini tab that has the LLM2Shell extension as a
 * session: send messages to it, read Gemini's replies as they stream, see
 * screenshots and files the agent produces, and watch the tab's terminal.
 * All traffic goes through the local bridge (npm run start:agentic or
 * npm start); this process holds the connection and the renderer talks to
 * it over IPC.
 */

const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const os = require('os');
const net = require('net');
const { app, BrowserWindow, WebContentsView, session, ipcMain, shell, Notification, nativeImage, Menu, clipboard, ClipboardItem, dialog, screen, safeStorage } = require('electron');
const { BridgeClient, readToken } = require('./bridgeClient');
const windowState = require('./windowState');
const { createAppBrowser, OCCLUSION_SWITCH } = require('./appBrowser');
const { createSavedChats } = require('./savedChats');
const { createAccounts } = require('./accounts');
const { createRemoteAccess } = require('./remoteAccess');
const { buildStamp } = require('./buildStamp');
const webllmHome = require('./webllmHome');
const localAi = require('./localAi');
const { createCliService } = require('./cliService');
const { readClipboard, writeImage } = require('./clipboard');

// Chats inside the app wait in a window off the screen; Windows would report
// it as covered and Chromium would stop drawing it (see appBrowser.js).
if (process.platform === 'win32') app.commandLine.appendSwitch(...OCCLUSION_SWITCH);

const ICON = path.join(__dirname, 'assets', 'icon.png');
const APP_ID = 'com.webllm.app';

// The installed app keeps its token and MCP list in its own data folder (its
// program folder may not be writable); a copy run from source keeps using
// bridge/.token next to the code. Set before the bridge client reads it.
// WEBLLM_PACKAGED=1 runs a source copy the way the installed app runs (for testing).
const PACKAGED = app.isPackaged || process.env.WEBLLM_PACKAGED === '1';
app.setName(PACKAGED ? 'WebLLM' : 'LLM2Shell');
if (PACKAGED) {
  process.env.AWT_TOKEN_FILE = process.env.AWT_TOKEN_FILE || path.join(app.getPath('userData'), 'bridge-token');
  process.env.AWT_MCP_CONFIG = process.env.AWT_MCP_CONFIG || path.join(app.getPath('userData'), 'mcp.json');
}
let win = null;
let bridge = null;
let mediaDir = '';
let bridgeChild = null; // a bridge this app started; stopped when the app quits
// Started by the `webllm` command (cli/) with no window: the app only does the
// command's work, and quits once it has not been used for a while. Opening
// WebLLM meanwhile shows its window.
const BACKGROUND = process.argv.includes('--background');
// The app's files as they were when it started: it may run on while they get newer.
const BUILD = buildStamp();
const outdated = () => buildStamp() !== BUILD;
function startAgain(args) {
  app.relaunch({ args });
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--background')) return;
    if (!win) {
      // Out of sight for the `webllm` command, and older than its files: the
      // window opens in the new version, unless a terminal is still using this one.
      if (outdated() && !cli.busy()) startAgain(process.argv.slice(1).filter((a) => a !== '--background'));
      else if (app.isReady() && bridge) openWindow();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

if (process.platform === 'win32') app.setAppUserModelId(PACKAGED ? APP_ID : 'LLM2Shell');

function toRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Sign-ins you let the app keep. Their passwords never go to the window.
const accounts = createAccounts({
  file: path.join(app.getPath('userData'), 'accounts.json'),
  crypt: safeStorage,
  onChange: () => { appBrowser.accountsChanged(); toRenderer('accounts:changed', accountsNow()); }
});
const accountsNow = () => ({ available: accounts.available(), saving: accounts.saving(), list: accounts.list() });
ipcMain.handle('accounts:get', () => accountsNow());
ipcMain.handle('accounts:saving', (_event, on) => accounts.setSaving(on === true));
ipcMain.handle('accounts:remove', (_event, id) => accounts.remove(String(id || '')));
ipcMain.handle('accounts:signOut', () => appBrowser.signOut('deepseek'));
ipcMain.handle('accounts:fill', (_event, tabId, id) => appBrowser.fill(tabIdOf(tabId), String(id || '')));
// The browser inside the app (the Browser panel). The extension loads from the
// app's own files: the app is not packed into an archive.
const appBrowser = createAppBrowser({
  accounts,
  electron: { session, WebContentsView, BrowserWindow, screen, shell },
  extensionDir: path.join(__dirname, '..', 'browser'),
  getWindow: () => win,
  icon: ICON,
  emit: (state) => toRenderer('appBrowser:state', state),
  // Chats inside the app come back after a restart.
  store: {
    read: () => JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'app-chats.json'), 'utf8')),
    write: (list) => fs.writeFileSync(path.join(app.getPath('userData'), 'app-chats.json'), JSON.stringify(list))
  }
});
// Signing in from your phone (docs/REMOTE_API.md). Off until you turn it on.
let bridgeTabs = [];
const remote = createRemoteAccess({
  file: path.join(app.getPath('userData'), 'remote.json'),
  crypt: safeStorage,
  appBrowser,
  accounts,
  getTabs: () => bridgeTabs.filter((t) => t.browser === 'WebLLM'),
  version: app.getVersion(),
  host: process.env.WEBLLM_REMOTE_HOST || undefined,
  port: Number(process.env.WEBLLM_REMOTE_PORT) || undefined,
  onChange: () => toRenderer('remote:changed', remote.state())
});
ipcMain.handle('remote:get', () => remote.state());
ipcMain.handle('remote:set', (_event, on) => remote.set(on === true));
ipcMain.handle('remote:pair', () => remote.pairing());
ipcMain.handle('remote:remove', (_event, id) => remote.removeDevice(String(id || '')));
// DeepSeek chats are kept in ~/.WebLLM/chats as they happen (savedChats.js).
const savedChats = createSavedChats({
  dir: path.join(process.env.WEBLLM_HOME || webllmHome.homeDir(), 'chats'),
  sites: process.env.WEBLLM_CLI_SITE === 'gemini' ? ['deepseek', 'gemini'] : ['deepseek'] // Gemini only to test the command
});
ipcMain.handle('savedChats:list', () => savedChats.list());
ipcMain.handle('savedChats:get', (_event, id) => savedChats.get(String(id || '')));
ipcMain.handle('savedChats:byUrl', (_event, site, url) => savedChats.byUrl(String(site || ''), url));
ipcMain.handle('savedChats:past', (_event, site, chatId) => savedChats.past(String(site || ''), String(chatId || '')));
ipcMain.handle('savedChats:carry', (_event, id, tabId, reads) => savedChats.carry(String(id || ''), tabIdOf(tabId), reads === true));
ipcMain.handle('savedChats:remove', (_event, id) => savedChats.remove(String(id || '')));
const tabIdOf = (value) => (Number.isInteger(value) && value > 0 ? value : null);
ipcMain.handle('appBrowser:start', () => appBrowser.start());
ipcMain.handle('appBrowser:open', (_event, site, url) => appBrowser.open(String(site || ''), url ? String(url) : undefined));
ipcMain.handle('appBrowser:show', (_event, tabId, bounds) => appBrowser.show(tabIdOf(tabId), bounds));
ipcMain.handle('appBrowser:nav', (_event, tabId, action) => appBrowser.navigate(tabIdOf(tabId), String(action || '')));
ipcMain.handle('appBrowser:close', (_event, tabId) => appBrowser.close(tabIdOf(tabId)));
ipcMain.handle('appBrowser:list', () => appBrowser.list());

// ------------------------------------------------------------ local AI
// Qwen4 on this PC (desktop/localAi.js). Installed only when the user asks,
// into a .WebLLM-local folder where they choose; started on demand, stopped
// when idle. ~/.WebLLM/local-ai keeps what is installed, and the chats.
const localRoot = localAi.homeRoot();
let localJob = null; // { variant, dir, store, progress, controller }
// The folder picked last, so a paused install continues in the same place.
const placeFile = path.join(localRoot, 'location.json');
function lastPlace() {
  try { const d = JSON.parse(fs.readFileSync(placeFile, 'utf8')).dir; return typeof d === 'string' && d ? d : ''; } catch (_) { return ''; }
}
function defaultPlace(installed) {
  if (localJob) return localJob.dir;
  if (installed && installed.store) return path.dirname(installed.store);
  return lastPlace() || os.homedir();
}
function placeInfo(dir, variantId, build, installed) {
  const c = localAi.checkLocation({ root: localRoot, dir, variantId, build, installed });
  const gb = (n) => Math.round(n / 1e9 * 10) / 10;
  return { dir, store: c.store, drive: c.drive, freeGB: gb(c.freeBytes), needGB: gb(c.needBytes), enough: c.enough };
}
// Graphics memory of the best card, read once: it sets the context size.
let localVramGB = null;
async function localVram() {
  if (localVramGB === null) {
    const gpu = localAi.assess(await localAi.detectSystem(), null).gpu;
    localVramGB = gpu ? gpu.vramGB : 0;
  }
  return localVramGB;
}
const localServer = localAi.createServer({
  root: localRoot, idleMs: 10 * 60 * 1000, onState: (state) => toRenderer('localAi:state', state),
  context: async () => localAi.contextFor(await localVram())
});
const localChats = new Map(); // reply id -> AbortController
const localChatDir = path.join(localRoot, 'chats');
const chatFile = (id) => path.join(localChatDir, String(id).replace(/[^A-Za-z0-9_-]/g, '') + '.json');
ipcMain.handle('localAi:check', async () => {
  const installed = localAi.readInstalled(localRoot);
  const sys = await localAi.detectSystem();
  const assess = localAi.assess(sys, installed);
  if (localVramGB === null) localVramGB = assess.gpu ? assess.gpu.vramGB : 0;
  return {
    model: localAi.MODEL, root: localRoot, sys, assess, installed,
    store: installed ? localAi.storeOf(localRoot, installed) : '', place: defaultPlace(installed),
    installing: localJob ? { variant: localJob.variant, dir: localJob.dir, progress: localJob.progress } : null,
    running: localServer.running(),
    // The context it starts with on this PC, and, while it runs, its own report.
    context: localAi.contextFor(localVramGB), limits: localServer.limits()
  };
});
// Where a size would go in a folder: the drive's free space and what it needs.
ipcMain.handle('localAi:place', async (_event, dir, variantId) => {
  const installed = localAi.readInstalled(localRoot);
  const plan = localAi.assess(await localAi.detectSystem(), installed);
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return { ok: false, message: 'Choose a folder.' };
  try { return Object.assign({ ok: true }, placeInfo(dir, variantId, plan.build, installed)); } catch (error) { return { ok: false, message: error.message }; }
});
ipcMain.handle('localAi:pickPlace', async (_event, start) => {
  if (!win) return null;
  const options = { title: 'Install location', properties: ['openDirectory', 'createDirectory'] };
  if (typeof start === 'string' && start && fs.existsSync(start)) options.defaultPath = start;
  const result = await dialog.showOpenDialog(win, options);
  return result.canceled || !result.filePaths || !result.filePaths[0] ? null : result.filePaths[0];
});
ipcMain.handle('localAi:install', async (_event, variantId, dir) => {
  if (localJob) return { ok: false, message: 'An install is already running.' };
  const installed = localAi.readInstalled(localRoot);
  const plan = localAi.assess(await localAi.detectSystem(), installed);
  if (!plan.variants.some((v) => v.id === variantId)) return { ok: false, message: 'Unknown size.' };
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return { ok: false, message: 'Choose where to install it.' };
  const place = placeInfo(dir, variantId, plan.build, installed);
  // Nothing is downloaded without room for all of it.
  if (!place.enough) return { ok: false, message: 'Not enough space on ' + place.drive + ': it needs ' + place.needGB + ' GB and ' + place.freeGB + ' GB is free.' };
  try { fs.mkdirSync(place.store, { recursive: true }); } catch (error) { return { ok: false, message: 'Could not make ' + place.store + ': ' + error.message }; }
  fs.mkdirSync(localRoot, { recursive: true });
  fs.writeFileSync(placeFile, JSON.stringify({ dir }));
  localServer.stop();
  const job = { variant: variantId, dir, store: place.store, progress: { phase: 'start', done: 0, total: 0 }, controller: new AbortController() };
  localJob = job;
  let last = 0;
  const tell = (p) => toRenderer('localAi:progress', Object.assign({ variant: variantId, dir }, p));
  localAi.install({
    root: localRoot, store: place.store, variantId, build: plan.build, signal: job.controller.signal,
    onProgress: (p) => {
      job.progress = p;
      const now = Date.now();
      if (p.phase !== 'download' || now - last > 300) { last = now; tell(p); }
    }
  }).then(() => {
    fs.rmSync(placeFile, { force: true });
    tell({ phase: 'done' });
  }, (error) => {
    const stopped = job.controller.signal.aborted;
    tell({ phase: stopped ? 'paused' : 'error', message: stopped ? '' : error.message });
  }).then(() => { if (localJob === job) localJob = null; });
  return { ok: true };
});
// Pause keeps what was downloaded (Install continues it); cancel deletes it.
ipcMain.handle('localAi:cancel', (_event, remove) => {
  const dir = localJob ? localJob.dir : lastPlace();
  if (localJob) localJob.controller.abort();
  if (remove && dir) {
    const installed = localAi.readInstalled(localRoot);
    const store = localAi.storeIn(dir);
    if (installed && localAi.storeOf(localRoot, installed) === store) {
      // The installed size stays; only the new one's files go.
      for (const v of localAi.VARIANTS) {
        if (v.id !== installed.variant) fs.rmSync(path.join(store, 'models', v.id), { recursive: true, force: true });
      }
      fs.rmSync(path.join(store, 'downloads'), { recursive: true, force: true });
    } else localAi.removeFiles(store);
    fs.rmSync(placeFile, { force: true });
  }
  return { ok: true };
});
ipcMain.handle('localAi:remove', () => {
  if (localJob) return { ok: false, message: 'Wait for the install to stop first.' };
  localServer.stop();
  localAi.uninstall(localRoot);
  return { ok: true };
});
ipcMain.handle('localAi:start', () => localServer.start());
// Live use of memory, graphics and paging, while the Environment panel shows it.
const localMonitor = localAi.createMonitor({
  root: localRoot,
  onSample: (usage) => toRenderer('localAi:usage', usage),
  totals: () => ({ totalBytes: os.totalmem(), freeBytes: os.freemem(), vramTotalGB: localVramGB || 0, systemDrive: process.env.SystemDrive || 'C:' })
});
ipcMain.handle('localAi:watch', async (_event, on) => {
  if (!on) { localMonitor.stop(); return { ok: true }; }
  if (process.platform !== 'win32') return { ok: false, message: 'Usage is shown on Windows only.' };
  await localVram();
  localMonitor.start();
  return { ok: true };
});
ipcMain.handle('localAi:stop', () => localServer.stop());
ipcMain.handle('localAi:chat', async (event, id, messages, tools) => {
  const controller = new AbortController();
  localChats.set(id, controller);
  const send = (payload) => { if (!event.sender.isDestroyed()) event.sender.send('localAi:delta', Object.assign({ id }, payload)); };
  try {
    return await localServer.chat({ messages: Array.isArray(messages) ? messages : [], tools: Array.isArray(tools) ? tools : null, signal: controller.signal,
      onText: (text) => send({ text }), onThinking: (thinking) => send({ thinking }), onSpeed: (speed) => send({ speed }) });
  } finally {
    localChats.delete(id);
  }
});
ipcMain.handle('localAi:tokens', (_event, texts) => localServer.tokenize(Array.isArray(texts) ? texts.slice(0, 500) : []));
ipcMain.handle('localAi:abort', (_event, id) => { const c = localChats.get(id); if (c) c.abort(); return { ok: Boolean(c) }; });
// Local chats are kept as files: ~/.WebLLM/local-ai/chats/<id>.json.
ipcMain.handle('localAi:chats', () => {
  try {
    return fs.readdirSync(localChatDir).filter((n) => n.endsWith('.json')).map((n) => {
      try { return JSON.parse(fs.readFileSync(path.join(localChatDir, n), 'utf8')); } catch (_) { return null; }
    }).filter(Boolean);
  } catch (_) { return []; }
});
ipcMain.handle('localAi:saveChat', (_event, chat) => {
  if (!chat || !chat.id) return { ok: false };
  fs.mkdirSync(localChatDir, { recursive: true });
  fs.writeFileSync(chatFile(chat.id), JSON.stringify(chat));
  return { ok: true };
});
ipcMain.handle('localAi:deleteChat', (_event, id) => { fs.rmSync(chatFile(id), { force: true }); return { ok: true }; });

function createWindow() {
  // The window opens at the size and place it had when it last closed.
  const stateFile = path.join(app.getPath('userData'), 'window-state.json');
  let areas = [];
  try { areas = screen.getAllDisplays().map((d) => d.workArea); } catch (_) {}
  const bounds = windowState.restore(windowState.read(stateFile), areas);
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: windowState.MIN.width,
    minHeight: windowState.MIN.height,
    title: 'WebLLM',
    backgroundColor: '#131314',
    icon: fs.existsSync(ICON) ? nativeImage.createFromPath(ICON) : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#c4c7c5', height: 40 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });
  win.once('ready-to-show', () => {
    if (bounds.maximized) win.maximize();
    win.show();
  });
  windowState.track(win, stateFile);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Links from Gemini's replies open in the default browser, never in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });
  win.on('closed', () => { win = null; appBrowser.closeAll(); localServer.stop(); localMonitor.stop(); if (localJob) localJob.controller.abort(); });
}

function startBridge() {
  // The port the app's bridge last took, then the default.
  bridge = new BridgeClient({
    urls: () => {
      let saved = 0;
      try { saved = parseInt(fs.readFileSync(bridgePortFile(), 'utf8'), 10) || 0; } catch (_) {}
      const fallback = parseInt(process.env.AWT_PORT, 10) || 8765;
      return [...new Set([saved, fallback].filter(Boolean))].map((port) => 'ws://127.0.0.1:' + port);
    }
  });
  bridge.on('status', (status) => {
    if (status.state === 'online' && bridge.hello) { mediaDir = bridge.hello.mediaDir || mediaDir; savedChats.tabs(bridge.hello.tabs); bridgeTabs = bridge.hello.tabs || []; } else bridgeTabs = [];
    toRenderer('bridge:status', { ...status, hello: bridge.hello });
  });
  bridge.on('message', (msg) => {
    // Keep the connected browsers current, for a window that reloads.
    if (msg.type === 'extensions' && bridge.hello && Array.isArray(msg.extensions)) bridge.hello.extensions = msg.extensions;
    if (msg.type === 'tabs') { savedChats.tabs(msg.tabs); bridgeTabs = msg.tabs || []; }
    else if (msg.type === 'chat.update') savedChats.update(msg);
    toRenderer('bridge:event', msg);
  });
  bridge.start();
}

// The `webllm` command in a terminal (cli/webllm.js) reaches the app here.
// The sandbox as last set, in the window or in a terminal.
const sandboxFile = () => path.join(app.getPath('userData'), 'sandbox.json');
const readSandbox = () => { try { const box = JSON.parse(fs.readFileSync(sandboxFile(), 'utf8')); return box && typeof box === 'object' ? box : null; } catch (_) { return null; } };
const cli = createCliService({
  appBrowser,
  getBridge: () => bridge,
  startBridge: () => startBridgeChild(true),
  restartBridge: () => restartBridgeChild(true),
  hasWindow: () => Boolean(win),
  sandbox: () => readSandbox() || { enabled: true, defaultRoot: '' },
  setSandbox: (on) => {
    fs.writeFileSync(sandboxFile(), JSON.stringify({ enabled: on, defaultRoot: (readSandbox() || {}).defaultRoot || '' }));
    if (win) win.webContents.send('sandbox:changed', on);
  },
  saved: savedChats,
  accounts,
  clipboard: () => readClipboard(clipboard),
  chatsFile: () => path.join(app.getPath('userData'), 'cli-chats.json'),
  version: app.getVersion(),
  packaged: PACKAGED,
  onIdle: () => { if (!win) app.quit(); },
  outdated,
  renew: () => startAgain(process.argv.slice(1))
});

// Paths the renderer may open: files in the media folder only.
function insideMedia(file) {
  if (!mediaDir || typeof file !== 'string') return false;
  const relative = path.relative(path.resolve(mediaDir), path.resolve(file));
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

ipcMain.handle('bridge:status', () => ({ ...(bridge ? bridge.status : { state: 'connecting' }), hello: bridge && bridge.hello }));
ipcMain.handle('bridge:send', (_event, msg) => {
  if (!bridge || !msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'sandbox.set') {
    try { fs.writeFileSync(sandboxFile(), JSON.stringify({ enabled: msg.enabled !== false, defaultRoot: String(msg.defaultRoot || '') })); } catch (_) { /* on, as it starts */ }
    cli.refresh();
  }
  return Boolean(bridge.send(msg));
});
ipcMain.handle('sandbox:get', () => { const box = readSandbox(); return box ? box.enabled !== false : null; });
ipcMain.handle('bridge:request', (_event, msg, timeoutMs) => {
  if (!bridge || !msg || !/^(tab|browser)\.request$/.test(msg.type)) return { ok: false, message: 'Not a request.' };
  return bridge.request(msg, Math.min(Number(timeoutMs) || 30000, 180000));
});
ipcMain.handle('app:openMedia', (_event, file) => {
  if (file) return insideMedia(file) ? shell.openPath(file) : 'Not a media file.';
  if (!mediaDir) return 'The media folder is not known yet.';
  fs.mkdirSync(mediaDir, { recursive: true });
  return shell.openPath(mediaDir);
});
ipcMain.handle('app:showMedia', (_event, file) => {
  if (insideMedia(file)) shell.showItemInFolder(file);
});
// Open folder: the user picks the workspace for a chat's terminal.
ipcMain.handle('app:pickFolder', async (_event, start) => {
  if (!win) return null;
  const options = { title: 'Open folder', properties: ['openDirectory', 'createDirectory'] };
  if (typeof start === 'string' && start && fs.existsSync(start)) options.defaultPath = start;
  const result = await dialog.showOpenDialog(win, options);
  if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
  return result.filePaths[0];
});
// Reveal the workspace folder itself (only folders the user opened).
ipcMain.handle('app:openFolder', (_event, dir) => {
  if (typeof dir !== 'string' || !dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch (_) {
    return false;
  }
  shell.openPath(dir);
  return true;
});
// A file or folder path the AI mentioned, clicked in the chat: open the
// folder, or show the file selected in its folder. Never runs or opens a
// file itself. A place that does not exist opens its nearest existing
// folder. Network paths (\\server\share) are refused: opening one can send
// the user's Windows sign-in to that server.
function expandUserPath(raw) {
  let p = String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  p = p.replace(/^~(?=[\\/]|$)/, os.homedir());
  p = p.replace(/^\$HOME(?=[\\/]|$)/i, os.homedir());
  p = p.replace(/%([A-Za-z_][\w()]*)%/g, (all, name) => process.env[name] || all);
  p = p.replace(/\$env:([A-Za-z_]\w*)/gi, (all, name) => process.env[name] || all);
  return p;
}
function revealPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return { ok: false, message: 'That is not a path.' };
  let p = expandUserPath(raw);
  if (/^[\\/]{2}/.test(p)) return { ok: false, message: 'Network paths are not opened from the chat.' };
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(p)) return { ok: false, message: 'That path is for another kind of computer (' + raw + ').' };
    p = p.replace(/\//g, '\\');
  } else if (!p.startsWith('/')) {
    return { ok: false, message: 'That path is for another kind of computer (' + raw + ').' };
  }
  p = path.normalize(p);
  if (p.length > 3) p = p.replace(/[\\/]+$/, '');
  let current = p;
  let missing = false;
  for (;;) {
    try {
      const stat = fs.statSync(current);
      if (stat.isDirectory()) shell.openPath(current);
      else shell.showItemInFolder(current);
      return { ok: true, opened: current, missing };
    } catch (_) {
      const up = path.dirname(current);
      if (up === current) return { ok: false, message: 'That place is not on this computer (' + raw + ').' };
      current = up;
      missing = true;
    }
  }
}
ipcMain.handle('app:revealPath', (_event, raw) => revealPath(raw));

// Right-click on an image Gemini or a tool produced (media folder only).
ipcMain.handle('app:imageMenu', (_event, file) => {
  if (!win || !insideMedia(file) || !fs.existsSync(file)) return false;
  const menu = Menu.buildFromTemplate([
    {
      label: 'Copy image',
      click: () => {
        const image = nativeImage.createFromPath(file);
        if (!image.isEmpty()) writeImage({ clipboard, ClipboardItem }, image.toPNG()).catch(() => { /* the clipboard is in use */ });
      }
    },
    {
      label: 'Save image as…',
      click: async () => {
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
          defaultPath: path.join(app.getPath('pictures'), path.basename(file)),
          filters: [{ name: 'Images', extensions: [path.extname(file).slice(1) || 'png'] }, { name: 'All files', extensions: ['*'] }]
        });
        if (!canceled && filePath) fs.copyFile(file, filePath, () => {});
      }
    },
    { type: 'separator' },
    { label: 'Open', click: () => shell.openPath(file) },
    { label: 'Show in folder', click: () => shell.showItemInFolder(file) },
    { label: 'Copy file path', click: () => clipboard.writeText(file) }
  ]);
  menu.popup({ window: win });
  return true;
});

ipcMain.handle('app:openExternal', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});
// always: also while the app is in front (a site waits for you). key: the chat
// a click on the notification opens.
ipcMain.handle('app:notify', (_event, { title, body, always, key } = {}) => {
  if (!Notification.isSupported() || (win && win.isFocused() && always !== true)) return false;
  const note = new Notification({ title: String(title || 'LLM2Shell').slice(0, 80), body: String(body || '').slice(0, 240), icon: fs.existsSync(ICON) ? ICON : undefined });
  note.on('click', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    if (key) toRenderer('app:notifyOpen', String(key));
  });
  note.show();
  return true;
});
ipcMain.handle('app:flash', () => {
  if (win && !win.isFocused()) win.flashFrame(true);
});

// Start the bridge from the app when it is not running. Electron's own
// binary runs it as plain Node, so Node does not need to be on PATH.
ipcMain.handle('app:startBridge', (_event, { agentic } = {}) => startBridgeChild(agentic === true));

ipcMain.handle('app:bridgeInfo', () => ({ owned: Boolean(bridgeChild) }));

// Turn off a bridge this app started. One started elsewhere is left alone.
ipcMain.handle('app:stopBridge', async () => {
  if (!bridgeChild) return { ok: false, message: 'This bridge was started outside the app (npm start). Stop it where it runs.' };
  const child = bridgeChild;
  child.stoppedByApp = true;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    endBridge(child);
    setTimeout(() => { try { child.kill(); } catch (_) {} resolve(); }, 3000);
  });
  return { ok: true };
});

// Copy the bridge token for the extension's toolbar popup. The token goes
// straight to the clipboard; the window never sees it.
ipcMain.handle('app:copyToken', () => {
  const token = readToken();
  if (!token) return { ok: false, message: 'There is no token yet. Turn the bridge on once to create it.' };
  clipboard.writeText(token);
  return { ok: true };
});

// Restart a bridge this app started, for example to allow Agentic mode.
ipcMain.handle('app:restartBridge', (_event, { agentic } = {}) => restartBridgeChild(agentic === true));
async function restartBridgeChild(agentic) {
  if (!bridgeChild) return { ok: false, message: 'This app did not start the bridge, so it cannot restart it.' };
  const child = bridgeChild;
  child.stoppedByApp = true;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    endBridge(child);
    setTimeout(() => { try { child.kill(); } catch (_) {} resolve(); }, 3000);
  });
  // Give the port a moment to close before the new bridge binds it.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return startBridgeChild(agentic === true, true);
}

// Port 8765 can be taken by another program (AnkiConnect uses it) or reserved
// by Windows (Hyper-V, WSL and Docker reserve port ranges), so the bridge
// takes the first free port of these. The extension tries the same list.
const BRIDGE_PORTS = [8765, 8766, 8767, 8768, 8769, 18765, 28765];
function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}
async function freeBridgePort() {
  for (const port of BRIDGE_PORTS) if (await portFree(port)) return port;
  return null;
}
// Why a bridge stopped, from the end of its log.
function bridgeFailure(logFile) {
  try {
    const text = fs.readFileSync(logFile, 'utf8').slice(-4000);
    const failed = text.match(/Bridge failed to start: ([^\r\n]+)/g);
    if (failed) return failed[failed.length - 1].replace('Bridge failed to start: ', '').trim();
    const error = text.match(/^\w*Error[^\r\n]*$/gm);
    return error ? error[error.length - 1].trim() : '';
  } catch (_) {
    return '';
  }
}

let bridgeStarting = false;
async function startBridgeChild(agentic, restarting) {
  if (bridgeChild || bridgeStarting) return { ok: false, message: 'The bridge is already starting.' };
  if (!restarting && bridge && bridge.status.state === 'online') return { ok: false, message: 'The bridge is already running.' };
  bridgeStarting = true;
  try {
    const script = path.join(__dirname, '..', 'bridge', 'server.js');
    const logFile = path.join(app.getPath('userData'), 'bridge.log');
    const port = await freeBridgePort();
    if (!port) return { ok: false, message: 'No free port for the bridge: ports ' + BRIDGE_PORTS.join(', ') + ' are all in use or reserved by Windows.' };
    let log;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      log = fs.openSync(logFile, 'a');
    } catch (error) {
      return { ok: false, message: 'Could not open ' + logFile + ': ' + error.message };
    }
    const child = cp.spawn(process.execPath, [script].concat(agentic === true ? ['--agentic'] : []), {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AWT_PORT: String(port) },
      // The channel lets the bridge shut down cleanly (stopping the apps the
      // AI started), and tells it when the app is gone.
      stdio: ['ignore', log, log, 'ipc'],
      windowsHide: true
    });
    bridgeChild = child;
    child.on('exit', (code) => {
      if (bridgeChild === child) bridgeChild = null;
      try { fs.closeSync(log); } catch (_) {}
      const reason = code ? bridgeFailure(logFile) : '';
      toRenderer('bridge:child', { running: false, code, log: logFile, reason, stopped: child.stoppedByApp === true });
    });
    // The app's own client connects to that port from now on.
    try { fs.writeFileSync(bridgePortFile(), String(port)); } catch (_) {}
    if (bridge) { bridge.attempt = 0; bridge.retry(400); }
    return { ok: true, log: logFile, port };
  } finally {
    bridgeStarting = false;
  }
}
// Ask the bridge to shut down: it stops the apps the AI started, then exits.
// Killing it outright on Windows skips that and leaves them running.
function endBridge(child) {
  try {
    if (child.connected) { child.send({ type: 'shutdown' }); return; }
  } catch (_) {}
  try { child.kill(); } catch (_) {}
}
function bridgePortFile() {
  return path.join(app.getPath('userData'), 'bridge-port');
}

// ------------------------------------------------------------ onboarding
// Chromium browsers installed for this user, from the Windows list of
// browsers (StartMenuInternet) plus the usual per-user install folders.
const BROWSER_KINDS = [
  { id: 'chrome', name: 'Google Chrome', exe: /\\chrome\.exe$/i, scheme: 'chrome' },
  { id: 'edge', name: 'Microsoft Edge', exe: /\\msedge\.exe$/i, scheme: 'edge' },
  { id: 'brave', name: 'Brave', exe: /\\brave\.exe$/i, scheme: 'brave' },
  { id: 'vivaldi', name: 'Vivaldi', exe: /\\vivaldi\.exe$/i, scheme: 'vivaldi' },
  { id: 'operagx', name: 'Opera GX', exe: /Opera GX.*\\(opera|launcher)\.exe$/i, scheme: 'opera' },
  { id: 'opera', name: 'Opera', exe: /\\Opera\\(opera|launcher)\.exe$/i, scheme: 'opera' }
];

function registryBrowserPaths() {
  const found = [];
  for (const hive of ['HKCU', 'HKLM']) {
    let out = '';
    try {
      out = cp.execFileSync('reg', ['query', hive + '\\SOFTWARE\\Clients\\StartMenuInternet', '/s'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    } catch (_) { continue; }
    let key = '';
    for (const line of out.split(/\r?\n/)) {
      if (/^HKEY_/.test(line)) { key = line; continue; }
      const value = /^\s+\(Default\)\s+REG_\w+\s+(.+)$/.exec(line);
      if (value && /\\shell\\open\\command$/i.test(key)) {
        const exe = /^"([^"]+)"|^(\S+\.exe)/i.exec(value[1].trim());
        if (exe) found.push(exe[1] || exe[2]);
      }
    }
  }
  return found;
}

function detectBrowsers() {
  if (process.platform !== 'win32') return [];
  const local = process.env.LOCALAPPDATA || '';
  const programs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const guesses = [
    path.join(local, 'Programs', 'Opera GX', 'opera.exe'),
    path.join(local, 'Programs', 'Opera', 'opera.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(local, 'Vivaldi', 'Application', 'vivaldi.exe'),
    ...programs.map((p) => path.join(p, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...programs.map((p) => path.join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ...programs.map((p) => path.join(p, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'))
  ];
  const list = [];
  for (const exe of registryBrowserPaths().concat(guesses)) {
    const kind = BROWSER_KINDS.find((k) => k.exe.test(exe));
    if (!kind || list.some((b) => b.id === kind.id)) continue;
    try { if (!fs.statSync(exe).isFile()) continue; } catch (_) { continue; }
    list.push({ id: kind.id, name: kind.name, exe, extensionsUrl: kind.scheme + '://extensions' });
  }
  return list;
}

// The extension is loaded "unpacked" from a folder that stays put across app
// updates; each start refreshes its files from the app.
function extensionDir() {
  return path.join(app.getPath('userData'), 'browser-extension');
}
function syncExtension() {
  const source = path.join(__dirname, '..', 'browser');
  const target = extensionDir();
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(source, target, { recursive: true, force: true });
  return target;
}

ipcMain.handle('app:info', () => ({ packaged: PACKAGED, version: app.getVersion(), platform: process.platform, home: os.homedir(), webllmHome: webllmHome.homeDir() }));

// The GitHub card in Settings: public numbers for the repository. The page
// cannot fetch (its Content-Security-Policy allows no connections).
let repoCache = null;
ipcMain.handle('app:repo', async () => {
  if (repoCache && Date.now() - repoCache.at < 10 * 60 * 1000) return repoCache.info;
  try {
    const { net: electronNet } = require('electron');
    const res = await electronNet.fetch('https://api.github.com/repos/inayoo/WebLLM', {
      headers: { 'User-Agent': 'WebLLM-desktop', Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) return { ok: false, message: 'GitHub answered ' + res.status };
    const r = await res.json();
    const info = {
      ok: true, name: r.full_name, description: r.description || '', stars: r.stargazers_count, forks: r.forks_count,
      issues: r.open_issues_count, watchers: r.subscribers_count, license: r.license && r.license.spdx_id, pushedAt: r.pushed_at, url: r.html_url
    };
    repoCache = { at: Date.now(), info };
    return info;
  } catch (error) {
    return { ok: false, message: error.message };
  }
});
// Each browser with its own icon, read from its program file.
ipcMain.handle('setup:browsers', async () => {
  const list = detectBrowsers();
  await Promise.all(list.map(async (browser) => {
    try {
      const icon = await app.getFileIcon(browser.exe, { size: 'large' });
      if (icon && !icon.isEmpty()) browser.icon = icon.toDataURL();
    } catch (_) { /* the letter badge stands in */ }
  }));
  return list;
});
ipcMain.handle('setup:extensionDir', () => {
  try { return { ok: true, dir: syncExtension() }; } catch (error) { return { ok: false, message: 'Could not prepare the extension folder: ' + error.message }; }
});
// Bring the browser forward and put its extensions page address on the
// clipboard: browsers do not open their own pages from outside.
ipcMain.handle('setup:openBrowser', (_event, id) => {
  const browser = detectBrowsers().find((b) => b.id === id);
  if (!browser) return { ok: false, message: 'That browser was not found.' };
  clipboard.writeText(browser.extensionsUrl);
  try {
    const child = cp.spawn(browser.exe, [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (error) {
    return { ok: false, message: 'Could not open ' + browser.name + ': ' + error.message };
  }
  return { ok: true, url: browser.extensionsUrl };
});
ipcMain.handle('setup:copy', (_event, text) => { clipboard.writeText(String(text || '').slice(0, 2000)); return true; });
ipcMain.handle('setup:showExtension', () => { shell.openPath(extensionDir()); return true; });
// Drag the extension folder out of the app onto the browser's extensions page.
ipcMain.on('setup:dragExtension', (event) => {
  const dir = extensionDir();
  if (!fs.existsSync(dir)) return;
  const icon = fs.existsSync(ICON) ? nativeImage.createFromPath(ICON).resize({ width: 48, height: 48 }) : nativeImage.createEmpty();
  event.sender.startDrag({ file: dir, icon });
});

// ------------------------------------------------------------- updates
// The installed app checks GitHub Releases for a newer version, downloads it
// in the background, and installs it on restart (or when the app closes).
// A source copy never updates itself.
let autoUpdater = null;
let updateState = { state: 'idle' };
let checkForUpdates = null; // set up when the installed app runs
let lastUpdateCheck = 0;
function logUpdate(text) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), new Date().toISOString() + ' ' + text + '\n'); } catch (_) {}
}
function setUpdateState(next) {
  updateState = { ...updateState, ...next };
  if (next.state !== 'downloading') logUpdate(next.state + (next.version ? ' ' + next.version : '') + (next.message ? ' ' + next.message : ''));
  toRenderer('update:state', updateState);
}
function setupUpdates() {
  if (!app.isPackaged || process.env.WEBLLM_NO_UPDATES === '1') return;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    logUpdate('updater unavailable ' + error.message);
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpdateState({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => setUpdateState({ state: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => setUpdateState({ state: 'current', version: app.getVersion() }));
  autoUpdater.on('download-progress', (progress) => setUpdateState({ state: 'downloading', percent: Math.round(progress.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => setUpdateState({ state: 'ready', version: info.version }));
  autoUpdater.on('error', (error) => setUpdateState({ state: 'error', message: String(error && error.message || error).slice(0, 300) }));
  // At start, every 30 minutes, when the window comes back to the front after
  // 10 minutes, and when the user asks, so a new release reaches an app that
  // stays open.
  checkForUpdates = () => {
    if (updateState.state === 'ready' || updateState.state === 'downloading') return Promise.resolve(updateState);
    lastUpdateCheck = Date.now();
    return autoUpdater.checkForUpdates().then(() => updateState, (error) => {
      setUpdateState({ state: 'error', message: String(error && error.message || error).slice(0, 300) });
      return updateState;
    });
  };
  setTimeout(checkForUpdates, 8000);
  setInterval(checkForUpdates, 30 * 60 * 1000);
  app.on('browser-window-focus', () => { if (Date.now() - lastUpdateCheck > 10 * 60 * 1000) checkForUpdates(); });
}
ipcMain.handle('update:state', () => updateState);
// "Check for updates": the result as a state (current, downloading, ready,
// error), or unavailable in a copy run from source.
ipcMain.handle('update:check', async () => {
  if (!checkForUpdates) return { state: 'unavailable', version: app.getVersion() };
  return { ...(await checkForUpdates()), version: updateState.version || app.getVersion() };
});
// While the installer replaces the app's files, a small window of its own
// (desktop/update-window.ps1, copied to temp) shows the update and closes
// when the new version's window is on screen.
//
// It is started through WMI (Win32_Process.Create), not as a child: Node
// puts its children in a job that ends with the app, and a detached
// PowerShell has no console and exits before running anything. A process
// WMI creates belongs to neither, so it outlives the app. The short-lived
// launcher is a child; the window is not.
function updateWindowCommand(version, file, log) {
  const quote = (s) => '"' + String(s).replace(/"/g, '') + '"';
  const line = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + quote(file) +
    ' -Version ' + quote(version || '') + ' -AppPid ' + process.pid + ' -LogFile ' + quote(log);
  const ps = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  return [
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ' + ps(line) + '; ProcessStartupInformation = $si }',
    'Write-Output ("rc=" + $r.ReturnValue + " pid=" + $r.ProcessId)'
  ].join('; ');
}

function showUpdateWindow(version) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const source = fs.readFileSync(path.join(__dirname, 'update-window.ps1'), 'utf8');
      const file = path.join(os.tmpdir(), 'webllm-update-window.ps1');
      fs.writeFileSync(file, '﻿' + source, 'utf8');
      const log = path.join(app.getPath('userData'), 'update.log');
      cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', updateWindowCommand(version, file, log)],
        { windowsHide: true, timeout: 8000 }, (error, stdout) => {
          const out = String(stdout || '').trim();
          logUpdate('update window ' + (error ? 'failed ' + error.message : out));
          resolve(!error && /rc=0/.test(out));
        });
    } catch (error) {
      logUpdate('update window failed ' + error.message);
      resolve(false);
    }
  });
}

ipcMain.handle('update:install', () => {
  if (!autoUpdater || updateState.state !== 'ready') return false;
  logUpdate('install ' + (updateState.version || ''));
  // Silent install, then start the new version, once the update window is
  // up (or could not start).
  showUpdateWindow(updateState.version).then(() => {
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 400);
  });
  return true;
});

app.on('will-quit', () => {
  cli.stop();
  remote.stop();
  if (bridge) bridge.stop();
  savedChats.close();
  if (bridgeChild) endBridge(bridgeChild);
});

// At launch the installed app first looks for an update in a small window of
// its own. A new version is downloaded and installed, and the app restarts in
// it; with none (or offline, or slow) the app opens as usual.
const STARTUP_CHECK_MS = 10000;     // longest wait for "is there an update?"
const STARTUP_DOWNLOAD_MS = 300000; // longest wait for a download to finish
function startupUpdate() {
  if (!app.isPackaged || process.env.WEBLLM_NO_UPDATES === '1') return Promise.resolve(null);
  let updater;
  try { ({ autoUpdater: updater } = require('electron-updater')); } catch (error) {
    logUpdate('startup check skipped: ' + error.message);
    return Promise.resolve(null);
  }
  const splash = new BrowserWindow({
    width: 440, height: 300, frame: false, resizable: false, maximizable: false, fullscreenable: false,
    transparent: true, backgroundColor: '#00000000', show: false, center: true, skipTaskbar: false,
    title: 'WebLLM', icon: fs.existsSync(ICON) ? nativeImage.createFromPath(ICON) : undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  splash.once('ready-to-show', () => splash.show());
  splash.loadFile(path.join(__dirname, 'renderer', 'startup.html'));
  const paint = (state) => {
    if (splash.isDestroyed()) return;
    splash.webContents.executeJavaScript('window.show && window.show(' + JSON.stringify(state) + ')').catch(() => {});
  };
  splash.webContents.once('did-finish-load', () => paint({ left: 'Version ' + app.getVersion() }));

  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const handlers = {};
    const finish = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      Object.keys(handlers).forEach((name) => updater.removeListener(name, handlers[name]));
      logUpdate('startup check: ' + why);
      resolve(splash);
    };
    const wait = (ms, why) => { clearTimeout(timer); timer = setTimeout(() => finish(why), ms); };
    handlers['update-not-available'] = () => finish('up to date');
    handlers.error = (error) => finish('error ' + String(error && error.message || error).slice(0, 200));
    handlers['update-available'] = (info) => {
      wait(STARTUP_DOWNLOAD_MS, 'download took too long');
      paint({ title: 'Updating WebLLM', detail: 'Downloading version ' + info.version + '. WebLLM opens in the new version when it is done.', percent: 0, right: 'Version ' + info.version });
    };
    handlers['download-progress'] = (progress) => {
      wait(STARTUP_DOWNLOAD_MS, 'download took too long');
      paint({ percent: Math.round(progress.percent || 0), right: Math.round(progress.percent || 0) + '%' });
    };
    handlers['update-downloaded'] = (info) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      paint({ title: 'Installing the update', detail: 'WebLLM restarts in version ' + info.version + ' in a moment.', percent: null, right: '' });
      logUpdate('startup install ' + info.version);
      // The install window takes over while the files are replaced.
      showUpdateWindow(info.version).then(() => setTimeout(() => updater.quitAndInstall(true, true), 400));
    };
    Object.keys(handlers).forEach((name) => updater.on(name, handlers[name]));
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    wait(STARTUP_CHECK_MS, 'no answer in time');
    updater.checkForUpdates().catch((error) => finish('error ' + String(error && error.message || error).slice(0, 200)));
  });
}

function launch(splash) {
  // ~/.WebLLM: where chats start, with the skills, examples and preferences.
  try { webllmHome.setupHome({ source: path.join(__dirname, '..', 'webllm-home') }); } catch (_) { /* set up next start */ }
  if (BACKGROUND) {
    startBridge();
    cli.start();
    return;
  }
  createWindow();
  startBridge();
  cli.start();
  appBrowser.restore().catch(() => { /* opened again by hand */ });
  setupUpdates();
  // The main window first, then the check window goes: with no window at all
  // for a moment, the app would quit.
  if (splash && !splash.isDestroyed()) win.once('ready-to-show', () => { if (!splash.isDestroyed()) splash.destroy(); });
}

// The window, in an app the `webllm` command had started without one.
function openWindow() {
  createWindow();
  appBrowser.restore().catch(() => { /* opened again by hand */ });
  if (!checkForUpdates) setupUpdates();
}

app.whenReady().then(() => {
  remote.start().catch(() => { /* the setting says so */ });
  // An update brings a new extension too: refresh its folder on every start.
  if (PACKAGED) { try { syncExtension(); } catch (_) { /* set up later */ } }
  if (BACKGROUND) launch(null);
  else startupUpdate().then(launch, () => launch(null));
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => {
  if (cli.busy()) return; // a `webllm` in a terminal still works; it quits after that
  if (bridge) bridge.stop();
  app.quit();
});
