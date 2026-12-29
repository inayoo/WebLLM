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
const path = require('path');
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
  const host = createBridgeHost({ dir: profile, getClient: () => bridge });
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
    onIdle: () => app.quit(),
    outdated: () => buildStamp() !== BUILD,
    renew: () => app.quit() // the command starts the new one: it can need a newer browser
  });

  app.on('will-quit', () => {
    service.stop();
    if (bridge) bridge.stop();
    saved.close();
    host.end();
  });
  // Its windows come and go. It ends when nobody has used it for a while.
  app.on('window-all-closed', () => {});

  app.whenReady().then(() => {
    try { webllmHome.setupHome({ source: path.join(__dirname, '..', 'webllm-home') }); } catch (_) { /* set up next start */ }
    bridge = new BridgeClient({ urls: host.urls });
    bridge.on('status', (status) => { if (status.state === 'online' && bridge.hello) saved.tabs(bridge.hello.tabs); });
    bridge.on('message', (msg) => {
      if (msg.type === 'extensions' && bridge.hello && Array.isArray(msg.extensions)) bridge.hello.extensions = msg.extensions;
      if (msg.type === 'tabs') saved.tabs(msg.tabs);
      else if (msg.type === 'chat.update') saved.update(msg);
    });
    bridge.start();
    service.start();
  });
}

// One for all terminals.
if (app.requestSingleInstanceLock()) run(); else app.quit();
