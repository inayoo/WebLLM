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
const { app, BrowserWindow, ipcMain, shell, Notification, nativeImage, Menu, clipboard, dialog } = require('electron');
const { BridgeClient, readToken } = require('./bridgeClient');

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

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

if (process.platform === 'win32') app.setAppUserModelId(PACKAGED ? APP_ID : 'LLM2Shell');

function toRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 620,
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
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Links from Gemini's replies open in the default browser, never in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });
  win.on('closed', () => { win = null; });
}

function startBridge() {
  bridge = new BridgeClient();
  bridge.on('status', (status) => {
    if (status.state === 'online' && bridge.hello) mediaDir = bridge.hello.mediaDir || mediaDir;
    toRenderer('bridge:status', { ...status, hello: bridge.hello });
  });
  bridge.on('message', (msg) => toRenderer('bridge:event', msg));
  bridge.start();
}

// Paths the renderer may open: files in the media folder only.
function insideMedia(file) {
  if (!mediaDir || typeof file !== 'string') return false;
  const relative = path.relative(path.resolve(mediaDir), path.resolve(file));
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

ipcMain.handle('bridge:status', () => ({ ...(bridge ? bridge.status : { state: 'connecting' }), hello: bridge && bridge.hello }));
ipcMain.handle('bridge:send', (_event, msg) => Boolean(bridge && msg && typeof msg.type === 'string' && bridge.send(msg)));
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
// Right-click on an image Gemini or a tool produced (media folder only).
ipcMain.handle('app:imageMenu', (_event, file) => {
  if (!win || !insideMedia(file) || !fs.existsSync(file)) return false;
  const menu = Menu.buildFromTemplate([
    {
      label: 'Copy image',
      click: () => {
        const image = nativeImage.createFromPath(file);
        if (!image.isEmpty()) clipboard.writeImage(image);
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
ipcMain.handle('app:notify', (_event, { title, body } = {}) => {
  if (!Notification.isSupported() || (win && win.isFocused())) return false;
  const note = new Notification({ title: String(title || 'LLM2Shell').slice(0, 80), body: String(body || '').slice(0, 240), icon: fs.existsSync(ICON) ? ICON : undefined });
  note.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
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
    try { child.kill(); } catch (_) { resolve(); }
    setTimeout(resolve, 3000);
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
ipcMain.handle('app:restartBridge', async (_event, { agentic } = {}) => {
  if (!bridgeChild) return { ok: false, message: 'This app did not start the bridge, so it cannot restart it.' };
  const child = bridgeChild;
  child.stoppedByApp = true;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    try { child.kill(); } catch (_) { resolve(); }
    setTimeout(resolve, 3000);
  });
  // Give the port a moment to close before the new bridge binds it.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return startBridgeChild(agentic === true, true);
});

function startBridgeChild(agentic, restarting) {
  if (bridgeChild) return { ok: false, message: 'The bridge is already starting.' };
  if (!restarting && bridge && bridge.status.state === 'online') return { ok: false, message: 'The bridge is already running.' };
  const script = path.join(__dirname, '..', 'bridge', 'server.js');
  const logFile = path.join(app.getPath('userData'), 'bridge.log');
  let log;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    log = fs.openSync(logFile, 'a');
  } catch (error) {
    return { ok: false, message: 'Could not open ' + logFile + ': ' + error.message };
  }
  const child = cp.spawn(process.execPath, [script].concat(agentic === true ? ['--agentic'] : []), {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', log, log],
    windowsHide: true
  });
  bridgeChild = child;
  child.on('exit', (code) => {
    if (bridgeChild === child) bridgeChild = null;
    try { fs.closeSync(log); } catch (_) {}
    toRenderer('bridge:child', { running: false, code, log: logFile, stopped: child.stoppedByApp === true });
  });
  if (bridge) bridge.retry(400);
  return { ok: true, log: logFile };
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

ipcMain.handle('app:info', () => ({ packaged: PACKAGED, version: app.getVersion(), platform: process.platform }));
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
  const check = () => { autoUpdater.checkForUpdates().catch(() => {}); };
  setTimeout(check, 8000);
  setInterval(check, 4 * 60 * 60 * 1000);
}
ipcMain.handle('update:state', () => updateState);
ipcMain.handle('update:install', () => {
  if (!autoUpdater || updateState.state !== 'ready') return false;
  // Silent install, then start the new version.
  setImmediate(() => autoUpdater.quitAndInstall(true, true));
  return true;
});

app.on('will-quit', () => {
  if (bridgeChild) { try { bridgeChild.kill(); } catch (_) {} }
});

app.whenReady().then(() => {
  // An update brings a new extension too: refresh its folder on every start.
  if (PACKAGED) { try { syncExtension(); } catch (_) { /* set up later */ } }
  createWindow();
  startBridge();
  setupUpdates();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => {
  if (bridge) bridge.stop();
  app.quit();
});
