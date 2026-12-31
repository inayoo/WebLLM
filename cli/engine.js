'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What runs behind webllm from npm (Electron's main program). It has the parts
 * of the app that the terminal needs, and none of its window: the browser with
 * the extension in it, the bridge that runs commands, and the service that
 * terminals connect to. cli/standalone.js starts it, and it ends by itself a
 * while after the last terminal.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');
log.open('engine');
const { app, BrowserWindow, WebContentsView, session, screen, shell, clipboard, safeStorage } = require('electron');
const { createAppBrowser, OCCLUSION_SWITCH } = require('../desktop/appBrowser');
const { createAccounts } = require('../desktop/accounts');
const { createBridgeHost } = require('../desktop/bridgeHost');
const { BridgeClient, readToken } = require('../desktop/bridgeClient');
const { buildStamp } = require('../desktop/buildStamp');
const { createCliService } = require('../desktop/cliService');
const { readClipboard } = require('../desktop/clipboard');
const { createSavedChats } = require('../desktop/savedChats');
const webllmHome = require('../desktop/webllmHome');
const standalone = require('./standalone');

app.commandLine.appendSwitch(...OCCLUSION_SWITCH);
app.setName('WebLLM');
const home = standalone.home();
const profile = path.join(home, 'profile');
fs.mkdirSync(profile, { recursive: true });
// It holds your sign-in and your chats. Other users of this computer have no
// business there.
if (process.platform !== 'win32') { try { fs.chmodSync(path.dirname(home), 0o700); fs.chmodSync(home, 0o700); } catch (_) { /* somebody else's folder */ } }
app.setPath('userData', profile);
// Before the bridge client reads them.
process.env.AWT_TOKEN_FILE = process.env.AWT_TOKEN_FILE || path.join(profile, 'bridge-token');
process.env.AWT_MCP_CONFIG = process.env.AWT_MCP_CONFIG || path.join(home, 'mcp.json');

const screenless = app.commandLine.getSwitchValue('ozone-platform') === 'headless';
const BUILD = buildStamp();
const { version } = require('../package.json');
const HANG_MS = 25000;
const QUIT_MS = 8000;

// ------------------------------------------------------------- its own log
// Without these, Electron shows an error that nothing caught in a window.
process.on('uncaughtException', () => {}); // log.js has written it
process.on('unhandledRejection', (error) => log.error('a promise that nothing waited for failed', error));
app.on('render-process-gone', (_event, contents, details) => {
  let page = '';
  try { page = new URL(contents.getURL()).hostname; } catch (_) { /* gone with it */ }
  log.error('the page' + (page ? ' of ' + page : '') + ' stopped: ' + details.reason + ' (' + details.exitCode + ')');
});
app.on('child-process-gone', (_event, details) => { if (details.reason !== 'clean-exit') log.error('a part of the browser stopped: ' + [details.type, details.name, details.reason, details.exitCode].filter((x) => x != null && x !== '').join(', ')); });

// Which engine runs, for the terminals (standalone.js). One that said nothing
// at its end crashed.
let state = { pid: process.pid, at: Date.now(), version };
function mark(more) {
  state = { ...state, ...more };
  try { fs.writeFileSync(standalone.stateFile(), JSON.stringify(state)); } catch (error) { log.warn('could not write ' + standalone.stateFile(), error); }
}
function lookBack() {
  let was = null;
  try { was = JSON.parse(fs.readFileSync(standalone.stateFile(), 'utf8')); } catch (_) { return; }
  if (!was || was.ended || was.pid === process.pid) return;
  let report = '';
  if (process.platform === 'darwin') {
    try {
      const dir = path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports');
      report = fs.readdirSync(dir).filter((name) => /^Electron.*\.ips$/.test(name) && fs.statSync(path.join(dir, name)).mtimeMs > was.at).sort().pop() || '';
      if (report) report = ' macOS wrote ' + path.join(dir, report) + ' at that time.';
    } catch (_) { /* not readable */ }
  }
  log.warn('the engine before this one (process ' + was.pid + ', ' + was.version + ', from ' + new Date(was.at).toISOString() + ') did not end by itself: it crashed, was ended, or the computer went off.' + report);
}

function run() {
  // No icon in the Dock for something out of sight. A window can still open.
  if (process.platform === 'darwin') app.setActivationPolicy('accessory');

  let bridge = null;
  const accounts = createAccounts({ file: path.join(profile, 'accounts.json'), crypt: safeStorage, onChange: () => appBrowser.accountsChanged() });
  const appBrowser = createAppBrowser({
    accounts,
    electron: { session, WebContentsView, BrowserWindow, screen, shell },
    extensionDir: path.join(__dirname, '..', 'browser'),
    getWindow: () => null,
    icon: path.join(__dirname, '..', 'desktop', 'assets', 'icon.png'),
    emit: () => {}
  });
  const saved = createSavedChats({
    dir: path.join(process.env.WEBLLM_HOME || webllmHome.homeDir(), 'chats'),
    sites: process.env.WEBLLM_CLI_SITE === 'gemini' ? ['deepseek', 'gemini'] : ['deepseek'] // Gemini only to test the command
  });
  const host = createBridgeHost({
    dir: profile,
    getClient: () => bridge,
    onExit: ({ code, reason, stopped }) => { if (stopped) log.info('the bridge was stopped'); else log.error('the bridge ended' + (code == null ? '' : ' with exit code ' + code) + (reason ? ': ' + reason : '')); }
  });
  const sandboxFile = path.join(profile, 'sandbox.json');
  const readSandbox = () => { try { return { defaultRoot: '', ...JSON.parse(fs.readFileSync(sandboxFile, 'utf8')) }; } catch (_) { return { enabled: true, defaultRoot: '' }; } };
  const service = createCliService({
    appBrowser,
    getBridge: () => bridge,
    startBridge: () => host.start(true),
    restartBridge: () => host.restart(true),
    introduce: () => appBrowser.introduce({ token: readToken(), port: Number(new URL(bridge.connectedUrl).port) }),
    hasWindow: () => false,
    screenless: () => screenless,
    sandbox: readSandbox,
    setSandbox: (on) => fs.writeFileSync(sandboxFile, JSON.stringify({ ...readSandbox(), enabled: on })),
    saved,
    accounts,
    clipboard: () => readClipboard(clipboard),
    chatsFile: () => path.join(profile, 'cli-chats.json'),
    version,
    pipe: process.env.WEBLLM_PIPE || require('./pipe').pipePath({ standalone: true }),
    log: log.write,
    onUnreachable: () => app.quit(),
    onIdle: () => { log.info('nobody uses it any more'); app.quit(); },
    outdated: () => buildStamp() !== BUILD,
    renew: () => app.quit() // the command starts the new one: it can need a newer browser
  });

  // One that hangs at its start, or while it ends, is in the way of the next.
  const hang = setTimeout(() => {
    log.error('hangs: it was not ready after ' + HANG_MS / 1000 + ' seconds');
    mark({ ended: Date.now() });
    process.reallyExit(standalone.TRY_AGAIN);
  }, HANG_MS);
  let leaving = false;
  app.on('before-quit', () => {
    if (leaving) return;
    leaving = true;
    setTimeout(() => { log.error('hangs: it did not end in ' + QUIT_MS / 1000 + ' seconds'); mark({ ended: Date.now() }); process.reallyExit(1); }, QUIT_MS);
  });
  app.on('will-quit', () => {
    log.info('ends');
    mark({ ended: Date.now() });
    service.stop();
    if (bridge) bridge.stop();
    saved.close();
    host.end();
  });
  // Its windows come and go. It ends when nobody has used it for a while.
  app.on('window-all-closed', () => {});

  app.whenReady().then(() => {
    clearTimeout(hang);
    log.info('is ready after ' + (Date.now() - state.at) + ' ms');
    try { webllmHome.setupHome({ source: path.join(__dirname, '..', 'webllm-home') }); } catch (error) { log.warn('could not set up ~/.WebLLM', error); }
    bridge = new BridgeClient({ urls: host.urls });
    let said = 'offline'; // what it is before a chat needs it
    bridge.on('status', (status) => { if (status.state !== said) { said = status.state; log.info('the bridge is ' + status.state + (status.state !== 'online' && status.message ? ': ' + status.message : '')); } if (status.state === 'online' && bridge.hello) saved.tabs(bridge.hello.tabs); });
    bridge.on('message', (msg) => {
      if (msg.type === 'extensions' && bridge.hello && Array.isArray(msg.extensions)) bridge.hello.extensions = msg.extensions;
      if (msg.type === 'tabs') saved.tabs(msg.tabs);
      else if (msg.type === 'chat.update') saved.update(msg);
    });
    bridge.start();
    service.start();
  }).catch((error) => { log.error('could not start', error); app.quit(); });
}

// One for all terminals.
if (app.requestSingleInstanceLock()) {
  lookBack();
  mark({});
  log.info('webllm ' + version + ' starts, Electron ' + process.versions.electron + ', ' + process.platform + ' ' + os.release() + ' ' + process.arch + (screenless ? ', no screen' : ''));
  run();
} else {
  log.info('another engine is there already');
  app.quit();
}
