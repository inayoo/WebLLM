'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 WorkBuddy AI
 * Licensed under the GNU GPL v3 or later; see LICENSE.
 *
 * LLM2Shell Bridge
 * ----------------
 * A local WebSocket service that executes shell commands on behalf of the
 * browser extension. It binds to 127.0.0.1 only, requires a token handshake,
 * and rejects connections whose Origin is a normal web page (so arbitrary
 * websites cannot drive your shell).
 *
 * Protocol (JSON):
 *   client -> bridge : hello {token}
 *                      run {reqId, command, sessionId, lang}
 *                      run.auto {reqId, command, sessionId, lang}  (read-only allowlist)
 *                      run.any {reqId, command, sessionId, lang}   (Agentic mode: any command;
 *                                                                   only when the bridge was
 *                                                                   started with --agentic)
 *                      A run or run.any command whose first word is `llm2shell` is a built-in
 *                      tool (screenshot, attach, mcp, ...; see src/bridge/tools) instead of a
 *                      shell command. Its result may carry attachments.
 *                      session.create {reqId, name, cwd}
 *                      session.list {reqId}
 *                      session.kill {reqId, sessionId}
 *                      ping {reqId}
 *                      sandbox.set {reqId, enabled, defaultRoot}  (desktop app only)
 *   bridge -> client : hello.ok {version, sessions, allowAnyCommand}
 *                      run.started {reqId, sessionId, command, startTime}
 *                      output {reqId, sessionId, stream, data}
 *                      result {reqId, sessionId, command, exitCode, stdout, stderr,
 *                              status, startTime, endTime,
 *                              attachments?: [{name, type, size, data (base64)}]}
 *                      sessions {reqId, sessions}
 *                      session.created / session.killed
 *                      error {reqId, message}
 *                      auth.error {message}
 */

const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const CommandExecutor = require('../src/bridge/commandExecutor');
const SessionStore = require('../src/bridge/sessionStore');
const FolderWrites = require('../src/bridge/folderWrites');
const LocalTools = require('../src/bridge/tools');
const MediaStore = require('../src/bridge/mediaStore');
const safetyNet = require('../src/bridge/safetyNet');
const sandbox = require('../src/bridge/sandbox');
const { BackgroundApps } = require('../src/bridge/backgroundApps');
const gitInfo = require('../src/bridge/gitInfo');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8765;
const VERSION = (() => {
  try { return require('../package.json').version; } catch (_) { return '0.0.0'; }
})();

// The installed app keeps the token in its own data folder (AWT_TOKEN_FILE),
// since its program folder may not be writable.
function tokenFile() {
  return process.env.AWT_TOKEN_FILE || path.join(__dirname, '.token');
}

function loadToken() {
  if (process.env.AWT_TOKEN) return process.env.AWT_TOKEN;
  try {
    const t = fs.readFileSync(tokenFile(), 'utf8').trim();
    if (t) return t;
  } catch (_) {
    /* not created yet */
  }
  const t = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
    fs.writeFileSync(tokenFile(), t, 'utf8');
  } catch (_) {
    /* read-only fs is fine, token still returned */
  }
  return t;
}

/**
 * Start the Bridge.
 * @returns {Promise<{server, wss, token, host, port, sessions, close}>}
 */
const WEBLLM_BROWSER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>WebLLM browser</title>
<style>
  body { margin: 0; background: #131314; color: #e3e3e3; font: 15px/1.55 system-ui, sans-serif; }
  main { max-width: 620px; margin: 56px auto; padding: 0 24px; }
  h1 { font-size: 26px; font-weight: 500; margin: 0 0 8px; }
  p, li { color: #c4c7c5; }
  .muted { color: #8e918f; font-size: 13.5px; }
  ol { padding-left: 22px; } li { margin-bottom: 10px; }
  a { color: #a8c7fa; }
  code { background: #252628; padding: 2px 6px; border-radius: 6px; }
</style></head><body><main>
<h1>WebLLM browser</h1>
<p>WebLLM opens new chats in this browser, each in its own window moved off the screen. It is a separate profile, started so that hidden pages keep working.</p>
<ol>
  <li>Sign in to the AIs you use: <a href="https://gemini.google.com/app">Gemini</a>, <a href="https://chatgpt.com/">ChatGPT</a>, <a href="https://claude.ai/new">Claude</a>, <a href="https://chat.deepseek.com/">DeepSeek</a>.</li>
  <li>Add the WebLLM extension: paste the extensions address the app copied into the address bar, turn on Developer mode, and drag the WebLLM folder from the app onto that page.</li>
  <li>Go back to WebLLM. Settings, under Browsers, says Ready when the extension is connected.</li>
</ol>
<p class="muted">You can keep this window open or close it. To look at a chat, open it from WebLLM.</p>
</main></body></html>`;

function createBridgeServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const port = options.port == null ? DEFAULT_PORT : options.port;
  const token = options.token || loadToken();
  const executor = options.executor || new CommandExecutor();
  const sessions = options.sessions || new SessionStore();
  const folderWrites = new FolderWrites();
  const tools = options.tools || new LocalTools({
    mcpConfigPath: options.mcpConfigPath || process.env.AWT_MCP_CONFIG || path.join(__dirname, 'mcp.json')
  });
  const media = options.media || new MediaStore();
  try { media.prune(); } catch (_) { /* best effort */ }

  // ------------------------------------------------------------ client hub
  // Each authenticated socket is a client. The extension reports its Gemini
  // tabs; the desktop app sees them, sends requests to one tab, and receives
  // every tab's chat updates and terminal events. A tab is addressed by
  // "<extension client id>:<tab id>" so two browsers never collide.
  const clients = new Set();
  const relays = new Map(); // relayId -> desktop client
  let nextClientId = 1;

  const desktops = () => [...clients].filter((c) => c.role === 'desktop');
  const extensions = () => [...clients].filter((c) => c.role === 'extension');
  function broadcastDesktops(obj, except) {
    const text = JSON.stringify(obj);
    for (const c of desktops()) if (c !== except) c.sendRaw(text);
  }
  // Apps the AI started with `llm2shell start`. The desktop app lists them
  // and can stop them; when one stops, its tab gets the output for the AI.
  const apps = options.apps || new BackgroundApps({
    executor,
    onChange: () => broadcastDesktops({ type: 'apps', apps: apps.list() }),
    onDone: (app, res) => {
      const owner = [...clients].find((c) => c.id === app.clientId);
      const done = { type: 'background.done', tabId: app.tabId, app: { id: app.id, command: app.command, cwd: app.cwd }, ...res };
      if (owner && owner.role === 'extension') owner.sendRaw(JSON.stringify(done));
      if (app.key) {
        const reqId = 'app' + app.id + '-done';
        const ev = (event) => broadcastDesktops({ type: 'term', key: app.key, source: 'agentic', event: { ...event, reqId } });
        const why = res.stoppedByUser ? 'stopped from WebLLM' : 'exited';
        ev({ type: 'run.started', reqId, command: '[background app ' + app.id + ' ' + why + '] ' + app.command, startTime: new Date(app.startedAt).toISOString(), cwd: app.cwd });
        if (res.stdout) ev({ type: 'output', reqId, stream: 'stdout', data: res.stdout });
        if (res.stderr) ev({ type: 'output', reqId, stream: 'stderr', data: res.stderr });
        ev({ type: 'result', reqId, command: app.command, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, status: res.exitCode === 0 ? 'success' : 'failed', endTime: new Date().toISOString() });
      }
    }
  });

  function tabList() {
    const list = [];
    for (const c of extensions()) {
      for (const tab of c.tabs.values()) list.push({ ...tab, key: `${c.id}:${tab.tabId}`, browser: c.browser });
    }
    return list;
  }
  // The desktop app shows which browsers have the extension connected.
  function extensionList() {
    return extensions().map((c) => ({ clientId: c.id, browser: c.browser || 'Browser', ...(c.mark ? { mark: c.mark } : {}) }));
  }
  function announceExtensions() {
    broadcastDesktops({ type: 'extensions', extensions: extensionList() });
  }
  // Pairing: for a short time the desktop app asks for, an extension that has
  // no token (or a rejected one) may ask for it instead of having it pasted.
  // Only sockets from an extension origin can pair.
  let pairingUntil = 0;
  // Extensions read Gemini's images and pages only while a desktop app listens.
  function announceDesktops() {
    const text = JSON.stringify({ type: 'desktops', count: desktops().length });
    for (const c of extensions()) c.sendRaw(text);
  }
  function parseKey(key) {
    const match = /^(\d+):(\d+)$/.exec(String(key || ''));
    if (!match) return null;
    const ext = extensions().find((c) => c.id === Number(match[1]));
    return ext ? { ext, tabId: Number(match[2]) } : null;
  }
  // Agentic mode lets the AI page run any command without a click. It is
  // opt-in on the bridge itself so the extension alone cannot turn it on.
  const allowAnyCommand = options.allowAnyCommand === true;
  // Sandbox: commands the AI runs on its own may write only inside their
  // chat's folder (or the default folder) and the temp folder. On unless
  // turned off; the desktop app sends the user's choice.
  const sandboxState = {
    enabled: options.sandbox !== undefined ? options.sandbox !== false : process.env.AWT_SANDBOX !== '0',
    defaultRoot: ''
  };
  const builtInRoot = options.sandboxRoot || process.env.AWT_SANDBOX_ROOT || path.join(os.homedir(), 'LLM2Shell', 'projects');
  sandboxState.defaultRoot = builtInRoot;

  // Chats without a folder of their own share the first session. With
  // `useDefaultFolder` (the bridge the app or npm starts) it starts in the
  // default folder instead of the home folder, and follows it when the
  // user picks another one in Settings.
  const sharedSession = sessions.list()[0] ? sessions.get(sessions.list()[0].id) : null;
  function moveSharedSession(dir, from) {
    if (!options.useDefaultFolder || !sharedSession || sharedSession.type !== 'local') return;
    const was = path.resolve(sharedSession.cwd || '');
    const movable = [os.homedir(), from].filter(Boolean).map((p) => path.resolve(p).toLowerCase());
    if (movable.indexOf(was.toLowerCase()) === -1) return; // it was moved on purpose (cd)
    try {
      fs.mkdirSync(dir, { recursive: true });
      sharedSession.cwd = dir;
    } catch (_) { /* keep where it was */ }
  }
  moveSharedSession(builtInRoot, null);

  const server = http.createServer((req, res) => {
    // The page the WebLLM browser opens with: how to set it up.
    if (req.method === 'GET' && /^\/webllm-browser\/?(\?|$)/.test(req.url || '')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Frame-Options': 'DENY' });
      res.end(WEBLLM_BROWSER_PAGE);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`LLM2Shell bridge ${VERSION}\nStatus: running\nSessions: ${sessions.list().length}\n`);
  });

  // Large enough for files the desktop app attaches to a Gemini message.
  const wss = new WebSocketServer({ server, maxPayload: 48 * 1024 * 1024 });
  // A listen error (port in use, reserved by Windows) reaches the HTTP server,
  // which rejects the start below; the WebSocket server re-emits it and would
  // otherwise crash the process with an unhandled 'error' event.
  wss.on('error', () => {});

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin || '';
    // Allow extension origins and no-Origin clients (CLI/tests); reject web pages.
    if (origin && !/^(chrome-extension|moz-extension):\/\//i.test(origin)) {
      ws.close(4003, 'forbidden origin');
      return;
    }

    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) ws.close(4001, 'auth timeout');
    }, 5000);

    const sendRaw = (text) => {
      try {
        ws.send(text);
      } catch (_) {
        /* socket closed */
      }
    };
    const send = (obj) => sendRaw(JSON.stringify(obj));
    const client = { id: nextClientId++, ws, role: 'other', browser: '', tabs: new Map(), send, sendRaw };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (_) {
        return;
      }

      if (!authed) {
        if (msg.type === 'pair') {
          if (Date.now() < pairingUntil && /^(chrome-extension|moz-extension):\/\//i.test(origin)) {
            send({ type: 'pair.ok', token });
          } else {
            send({ type: 'pair.denied', message: 'Open the WebLLM app to connect this browser.' });
            ws.close(4004, 'not pairing');
          }
          return;
        }
        if (msg.type === 'hello' && msg.token === token) {
          authed = true;
          clearTimeout(authTimer);
          if (msg.client === 'desktop' || msg.client === 'extension') client.role = msg.client;
          client.browser = String(msg.browser || '').slice(0, 40);
          // The WebLLM browser's extension carries the mark the app gave it.
          if (typeof msg.mark === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.mark)) client.mark = msg.mark;
          clients.add(client);
          send({
            type: 'hello.ok', version: VERSION, sessions: sessions.list(), allowAnyCommand, sandbox: { ...sandboxState }, clientId: client.id,
            ...(client.role === 'desktop' ? { tabs: tabList(), mediaDir: media.root, extensions: extensionList(), apps: apps.list() } : {}),
            ...(client.role === 'extension' ? { desktops: desktops().length } : {})
          });
          if (client.role === 'desktop') announceDesktops();
          if (client.role === 'extension') announceExtensions();
        } else {
          send({ type: 'auth.error', message: 'invalid token' });
          ws.close(4002, 'unauthorized');
        }
        return;
      }

      handleMessage(msg).catch((err) => send({ type: 'error', reqId: msg.reqId, message: err.message }));
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (!clients.delete(client)) return;
      if (client.role === 'extension') {
        for (const [relayId, desktop] of relays) {
          if (desktop.pendingExt && desktop.pendingExt.get(relayId) === client) {
            relays.delete(relayId);
            desktop.send({ type: 'relay.reply', relayId, ok: false, message: 'The browser disconnected.' });
          }
        }
        if (client.tabs.size) broadcastDesktops({ type: 'tabs', tabs: tabList() });
        announceExtensions();
      } else if (client.role === 'desktop') {
        for (const [relayId, desktop] of relays) if (desktop === client) relays.delete(relayId);
        announceDesktops();
      }
    });

    // Forward a desktop request to the extension that owns the tab.
    function relay(ext, relayId, message) {
      relays.set(relayId, client);
      client.pendingExt = client.pendingExt || new Map();
      client.pendingExt.set(relayId, ext);
      ext.send({ ...message, relayId });
    }

    async function handleMessage(msg) {
      const reqId = msg.reqId || 'r_' + Date.now();

      switch (msg.type) {
        case 'ping':
          send({ type: 'pong', reqId });
          return;

        // ---------------------------------------------- extension -> desktop
        case 'tabs.state':
          if (client.role !== 'extension') return;
          client.tabs = new Map((Array.isArray(msg.tabs) ? msg.tabs : [])
            .filter((tab) => tab && Number.isInteger(tab.tabId))
            .map((tab) => [tab.tabId, tab]));
          broadcastDesktops({ type: 'tabs', tabs: tabList() });
          return;

        case 'chat.update':
          if (client.role !== 'extension' || !Number.isInteger(msg.tabId)) return;
          broadcastDesktops({ type: 'chat.update', key: `${client.id}:${msg.tabId}`, reset: msg.reset === true,
            chatId: msg.chatId, messages: msg.messages || [], busy: msg.busy === true });
          return;

        case 'tab.notice':
          if (client.role !== 'extension' || !Number.isInteger(msg.tabId)) return;
          broadcastDesktops({ type: 'notice', key: `${client.id}:${msg.tabId}`,
            level: msg.level === 'warn' ? 'warn' : 'info', text: String(msg.text || '').slice(0, 500) });
          return;

        // Generated images and interactive pages from a Gemini reply.
        case 'media.put': {
          if (client.role !== 'extension' || !Number.isInteger(msg.tabId) || !Array.isArray(msg.items)) return;
          const items = msg.items
            .filter((item) => item && (item.kind === 'image' || item.kind === 'html') && typeof item.name === 'string')
            .slice(0, 20);
          if (!items.length) return;
          let files;
          try {
            files = media.saveStable(items).map((file, i) => ({
              ...file,
              kind: items[i].kind,
              title: String(items[i].title || '').slice(0, 200),
              // The app shows a page's source next to its preview.
              ...(items[i].kind === 'html' ? { text: String(items[i].text || '').slice(0, 300000) } : {})
            }));
          } catch (error) {
            return;
          }
          broadcastDesktops({ type: 'chat.media', key: `${client.id}:${msg.tabId}`, chatId: msg.chatId, messageId: msg.messageId, files });
          return;
        }

        case 'relay.reply': {
          const desktop = relays.get(msg.relayId);
          if (!desktop) return;
          relays.delete(msg.relayId);
          if (desktop.pendingExt) desktop.pendingExt.delete(msg.relayId);
          desktop.send({ ...msg, type: 'relay.reply' });
          return;
        }

        // ---------------------------------------------- desktop -> extension
        case 'tabs.list':
          send({ type: 'tabs', reqId, tabs: tabList() });
          return;

        case 'tab.request': {
          if (client.role !== 'desktop') return;
          const target = parseKey(msg.key);
          if (!target) {
            send({ type: 'relay.reply', relayId: msg.relayId, ok: false, message: 'That chat’s browser tab is no longer open.' });
            return;
          }
          relay(target.ext, msg.relayId, { type: 'tab.request', tabId: target.tabId, action: msg.action, payload: msg.payload || {} });
          return;
        }

        // The desktop app opens (or closes) the pairing window while it sets up
        // a browser. At most five minutes.
        case 'pair.start':
        case 'pair.stop': {
          if (client.role !== 'desktop') return;
          const seconds = Math.min(Math.max(Number(msg.seconds) || 120, 1), 300);
          pairingUntil = msg.type === 'pair.start' ? Date.now() + seconds * 1000 : 0;
          send({ type: 'pair.state', reqId, open: pairingUntil > Date.now(), until: pairingUntil });
          return;
        }

        // Reload the extension in every connected browser (after an update).
        case 'extension.reload': {
          if (client.role !== 'desktop') return;
          // All connected browsers, or the one named (the WebLLM browser).
          const targets = msg.clientId ? extensions().filter((c) => c.id === msg.clientId) : extensions();
          for (const ext of targets) ext.send({ type: 'extension.reload' });
          send({ type: 'extension.reloading', reqId, count: targets.length });
          return;
        }

        case 'browser.request': {
          if (client.role !== 'desktop') return;
          const ext = extensions().find((c) => c.id === msg.clientId) || extensions()[0];
          if (!ext) {
            send({ type: 'relay.reply', relayId: msg.relayId, ok: false, message: 'No browser with the WebLLM extension is connected.' });
            return;
          }
          relay(ext, msg.relayId, { type: 'browser.request', action: msg.action, payload: msg.payload || {} });
          return;
        }

        case 'folder.status':
        case 'folder.configure':
        case 'folder.write': {
          let result;
          try {
            if (msg.type === 'folder.status') result = await folderWrites.status(msg.details === true);
            else if (msg.type === 'folder.configure') result = await folderWrites.configure(msg.directory);
            else result = await folderWrites.write(msg.scope, msg.request);
          } catch (error) {
            result = { ok: false, message: error.message };
          }
          send({ type: 'folder.result', reqId, ...result });
          return;
        }

        case 'session.create': {
          if (msg.sessionType === 'ssh') {
            if (!msg.host) {
              send({ type: 'error', reqId, message: 'SSH requires a host (or an ~/.ssh/config alias)' });
              return;
            }
            let s;
            try {
              s = sessions.createSSH({
                name: msg.name,
                host: msg.host,
                port: msg.port,
                username: msg.username,
                password: msg.password,
                identityFile: msg.identityFile,
                privateKey: msg.privateKey,
                passphrase: msg.passphrase,
                cwd: msg.cwd
              });
            } catch (err) {
              send({ type: 'error', reqId, message: 'SSH session rejected: ' + err.message });
              return;
            }
            if (!s.username) {
              sessions.kill(s.id);
              send({
                type: 'error',
                reqId,
                message:
                  'SSH needs a username. "' + msg.host + '" is not an alias in ~/.ssh/config, ' +
                  'so fill in the user field (or type the alias exactly as in `ssh <alias>`).'
              });
              return;
            }
            try {
              await sessions.connect(s.id);
              send({ type: 'session.created', reqId, session: sessions.publicInfo(s.id) });
            } catch (err) {
              sessions.kill(s.id);
              send({ type: 'error', reqId, message: 'SSH connect failed: ' + err.message });
            }
            return;
          }
          let cwd;
          if (msg.cwd) {
            cwd = path.resolve(String(msg.cwd));
            let isDir = false;
            try { isDir = fs.statSync(cwd).isDirectory(); } catch (_) { isDir = false; }
            if (!isDir) {
              send({ type: 'error', reqId, message: 'That folder does not exist: ' + cwd });
              return;
            }
          }
          const s = sessions.create(msg.name, cwd);
          send({ type: 'session.created', reqId, session: sessions.publicInfo(s.id) });
          return;
        }

        case 'sandbox.set': {
          if (client.role !== 'desktop') {
            send({ type: 'error', reqId, message: 'Only the desktop app can change the sandbox.' });
            return;
          }
          if (typeof msg.enabled === 'boolean') sandboxState.enabled = msg.enabled;
          if (typeof msg.defaultRoot === 'string') {
            const before = sandboxState.defaultRoot;
            sandboxState.defaultRoot = msg.defaultRoot.trim() ? path.resolve(msg.defaultRoot.trim()) : builtInRoot;
            if (sandboxState.defaultRoot !== before) moveSharedSession(sandboxState.defaultRoot, before);
          }
          send({ type: 'sandbox', reqId, ...sandboxState });
          return;
        }

        case 'session.list':
          send({ type: 'sessions', reqId, sessions: sessions.list() });
          return;

        // The Environment panel: stop a background app, read and switch git.
        case 'app.stop':
          if (client.role !== 'desktop') { send({ type: 'error', reqId, message: 'Only the desktop app can stop apps.' }); return; }
          send({ type: 'app.stopping', reqId, ok: apps.stop(msg.id) });
          return;
        case 'git.info':
          if (client.role !== 'desktop') { send({ type: 'error', reqId, message: 'Only the desktop app reads git.' }); return; }
          send({ type: 'git.info', reqId, info: await gitInfo.info(typeof msg.cwd === 'string' ? msg.cwd : '') });
          return;
        case 'git.switch': {
          if (client.role !== 'desktop') { send({ type: 'error', reqId, message: 'Only the desktop app switches branches.' }); return; }
          const switched = await gitInfo.switchBranch(typeof msg.cwd === 'string' ? msg.cwd : '', String(msg.branch || ''));
          send({ type: 'git.switched', reqId, ...switched });
          return;
        }

        case 'session.kill':
          sessions.kill(msg.sessionId);
          send({ type: 'session.killed', reqId, sessionId: msg.sessionId });
          return;

        case 'run':
        case 'run.auto':
        case 'run.any': {
          let command = String(msg.command || '');
          // `llm2shell start <command>`: an app that keeps running goes to the
          // background. The command inside gets the usual safety checks.
          const startMatch = msg.type !== 'run.auto' && command.match(/^\s*llm2shell\s+start\s+([\s\S]+)$/i);
          const background = Boolean(startMatch);
          if (background) command = startMatch[1].trim();
          // `llm2shell stop <number>`: the AI stops an app it started.
          const stopMatch = msg.type !== 'run.auto' && command.match(/^\s*llm2shell\s+stop\s+(\d+)\s*$/i);
          const automatic = msg.type === 'run.auto';
          if (msg.type === 'run.any' && !allowAnyCommand) {
            send({
              type: 'error',
              reqId,
              message: 'Agentic mode is disabled. Restart the bridge with `npm run start:agentic` to allow it.'
            });
            return;
          }
          if (!command.trim()) {
            send({ type: 'error', reqId, message: 'empty command' });
            return;
          }
          let sessionId = msg.sessionId;
          if (!sessionId) {
            const first = sessions.list()[0];
            sessionId = first ? first.id : null;
          }

          const session = sessions.get(sessionId);
          if (automatic && (!session || session.type !== 'local')) {
            send({ type: 'error', reqId, message: 'Auto-run requires a local session.' });
            return;
          }
          // Built-in tools act on this computer even in an SSH session. The
          // read-only allowlist never reaches them.
          const builtIn = !automatic && LocalTools.isToolCommand(command);
          // A plain cd moves the chat's folder here. It is not run again in
          // the shell, which would start from the new folder ("cd test" would
          // become test\test and fail although the move worked). A cd to a
          // folder that does not exist still runs, so the shell reports it.
          const movedTo = !automatic && !builtIn && !background && sessions.applyCd(sessionId, command) &&
            !(session && session.type === 'ssh');
          const cwd = session && session.type === 'ssh' ? os.homedir() : sessions.resolveCwd(sessionId);
          const startTime = new Date().toISOString();

          // Safety net: a command the AI would run on its own that changes a
          // critical part of the computer is held for the user to run by hand.
          // Reading, listing and scanning anything runs.
          if (msg.type !== 'run' && !builtIn) {
            const remote = Boolean(session && session.type === 'ssh');
            const held = safetyNet.check(command, remote ? { platform: 'linux', home: '~' } : { cwd });
            if (held) {
              send({
                type: 'error', reqId, held: true, reason: held.reason, line: held.line, command,
                message: 'WebLLM held a command for you: it would ' + held.reason + '. Nothing ran. ' +
                  'Reading, listing and scanning anything is fine; only changes to critical parts of the computer are held. ' +
                  'If you meant it, press Run on its code block to run it yourself.'
              });
              return;
            }
          }

          // Sandbox: a command the AI runs on its own that writes outside its
          // folder does not run. The AI gets a result that says why.
          if (msg.type !== 'run' && !builtIn && sandboxState.enabled && (!session || session.type === 'local')) {
            const root = (session && session.root) || sandboxState.defaultRoot;
            const hit = sandbox.check(command, { cwd, root });
            if (hit) {
              const why = hit.target
                ? 'This command writes to ' + hit.target + ', which is outside.'
                : 'This command ' + hit.reason.replace(/^it /, '') + '.';
              const text = 'Not allowed: the sandbox is on, so commands may only write inside ' + root +
                ' and the temp folder. ' + why +
                ' Nothing ran. Work inside that folder, or ask the user to turn off the sandbox in WebLLM.\n';
              const blockedResult = {
                type: 'result', reqId, sessionId, command, exitCode: -1, stdout: '', stderr: text,
                timedOut: false, invalid: false, status: 'blocked', sandbox: true, sandboxRoot: root,
                reason: hit.reason, startTime, endTime: startTime
              };
              const key0 = client.role === 'desktop'
                ? (typeof msg.key === 'string' ? msg.key : null)
                : (Number.isInteger(msg.tabId) ? `${client.id}:${msg.tabId}` : null);
              const src0 = msg.type === 'run.any' ? 'agentic' : 'auto';
              if (client.role !== 'desktop') send(blockedResult);
              const ev = (event) => {
                if (key0) broadcastDesktops({ type: 'term', key: key0, source: src0, event: { ...event, reqId } });
              };
              ev({ type: 'run.started', reqId, sessionId, command, startTime, cwd });
              ev({ type: 'output', reqId, sessionId, stream: 'stderr', data: text });
              ev(blockedResult);
              return;
            }
          }

          // The tab this run belongs to, so the desktop app can show it in
          // that session's terminal. `source` says who started it.
          const key = client.role === 'desktop'
            ? (typeof msg.key === 'string' ? msg.key : null)
            : (Number.isInteger(msg.tabId) ? `${client.id}:${msg.tabId}` : null);
          const source = client.role === 'desktop' ? 'desktop' : msg.type === 'run' ? 'manual' : msg.type === 'run.any' ? 'agentic' : 'auto';
          // Desktop clients get every event as a `term` event tagged with
          // the tab key, including the runs they started themselves.
          const fromDesktop = client.role === 'desktop';
          const reply = (event) => { if (!fromDesktop) send(event); };
          const mirror = (event) => {
            if (key) broadcastDesktops({ type: 'term', key, source, event: { ...event, reqId } });
            else if (fromDesktop) send({ type: 'term', key: null, source, event: { ...event, reqId } });
          };

          const started = { type: 'run.started', reqId, sessionId, command, startTime };
          reply(started);
          mirror({ ...started, cwd });

          const onData = (data, stream) => {
            const chunk = { type: 'output', reqId, sessionId, stream: stream || 'stdout', data };
            reply(chunk);
            mirror(chunk);
          };

          let res;
          if (movedTo) {
            res = { exitCode: 0, stdout: 'Now in ' + cwd + '\n', stderr: '' };
            onData(res.stdout, 'stdout');
          } else if (stopMatch) {
            const id = Number(stopMatch[1]);
            const known = apps.list().some((a) => a.id === id);
            if (known) apps.stop(id);
            res = known
              ? { exitCode: 0, stdout: 'Stopping background app ' + id + '. Its output comes back to you once it has stopped.\n', stderr: '' }
              : { exitCode: 1, stdout: '', stderr: 'No background app ' + id + ' is running.\n' };
            onData(res.stdout || res.stderr, res.stdout ? 'stdout' : 'stderr');
          } else if (background && session && session.type === 'ssh') {
            res = { exitCode: 1, stdout: '', stderr: 'Background apps run on this computer only. Select a local session.\n' };
            onData(res.stderr, 'stderr');
          } else if (background && apps.list().some((a) => a.command === command && a.cwd === cwd && a.key === key)) {
            // The same app is already running for this chat: never twice.
            const same = apps.list().find((a) => a.command === command && a.cwd === cwd && a.key === key);
            res = { exitCode: 0, stdout: 'Background app ' + same.id + ' is already running this command, so it was not started again. Stop it first with llm2shell stop ' + same.id + ' if you want a fresh start.\n', stderr: '' };
            onData(res.stdout, 'stdout');
          } else if (background) {
            const app = apps.start({ command, cwd, key, tabId: Number.isInteger(msg.tabId) ? msg.tabId : null, clientId: client.role === 'extension' ? client.id : null });
            res = {
              exitCode: 0,
              stdout: 'Started in the background as app ' + app.id + ': ' + command + '\n' +
                'It keeps running in its own hidden terminal. Its output and exit code come back to you when it stops, ' +
                'when it exits or the user stops it in WebLLM. Do not wait for it or start it again.\n',
              stderr: ''
            };
            onData(res.stdout, 'stdout');
          } else if (builtIn) {
            res = await tools.run(command, { cwd, onData });
          } else if (session && session.type === 'ssh') {
            // Persistent SSH connection: reuse it instead of re-running `ssh`.
            res = await sessions.execSSH(sessionId, command, { onData });
          } else {
            res = await executor.run({ command, cwd, onData, automatic });
          }

          // Files a tool produced go to the media folder for the desktop app.
          // `attachments` also go back to the page to attach for Gemini;
          // `show` files are only for the user.
          let saved = [];
          let shown = [];
          try {
            if (res.attachments && res.attachments.length) saved = media.save(res.attachments);
            if (res.show && res.show.length) {
              // Text files carry a preview, since the app's sandboxed page
              // cannot read files from disk.
              shown = media.save(res.show).map((file, i) => {
                const source = res.show[i];
                if (!/^text\/|^application\/json$/.test(source.type || '')) return file;
                return { ...file, preview: Buffer.from(String(source.data || ''), 'base64').toString('utf8').slice(0, 100000) };
              });
            }
          } catch (error) {
            onData(`[LLM2Shell] Could not save files to ${media.root}: ${error.message}\n`, 'stderr');
          }
          let stdout = res.stdout;
          if (shown.length && !desktops().length) {
            stdout += 'Note: the LLM2Shell desktop app is not open, so the user did not see these files.\n';
          }

          const resultMessage = {
            type: 'result',
            reqId,
            sessionId,
            command,
            exitCode: res.exitCode,
            stdout,
            stderr: res.stderr,
            timedOut: !!res.timedOut,
            invalid: !!res.invalid,
            status: res.exitCode === 0 ? 'success' : 'failed',
            startTime,
            endTime: new Date().toISOString()
          };
          reply({
            ...resultMessage,
            ...(res.attachments && res.attachments.length ? { attachments: res.attachments } : {})
          });
          mirror({ ...resultMessage, media: saved, shown });
          return;
        }

        default:
          send({ type: 'error', reqId, message: 'unknown message type: ' + msg.type });
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        wss,
        token,
        host,
        port: addr.port,
        sessions,
        close: async () => {
          await new Promise((r) => {
            for (const client of wss.clients) {
              try { client.terminate(); } catch (_) {}
            }
            wss.close(() => server.close(() => r()));
          });
          tools.close();
          apps.stopAll();
          await folderWrites.configure('');
        }
      });
    });
  });
}

if (require.main === module) {
  const port = parseInt(process.env.AWT_PORT, 10) || DEFAULT_PORT;
  // --allow-any-command and AWT_ALLOW_ANY_COMMAND are the older names.
  const allowAnyCommand =
    process.argv.includes('--agentic') || process.argv.includes('--allow-any-command') ||
    process.env.AWT_AGENTIC === '1' || process.env.AWT_ALLOW_ANY_COMMAND === '1';
  const bridge = createBridgeServer({ port, allowAnyCommand, useDefaultFolder: true });
  // Stop MCP servers with the bridge.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      bridge.then((b) => b.close()).finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
  bridge
    .then(({ port: actual, token }) => {
      console.log('');
      console.log('  LLM2Shell Bridge');
      console.log('  ----------------');
      console.log(`  Listening : ws://127.0.0.1:${actual}`);
      console.log(`  Token     : ${token}`);
      console.log('');
      console.log('  Next: click WebLLM in your browser’s toolbar and paste the token.');
      console.log('  Keep this window open while you use ChatGPT / Gemini / Claude.');
      console.log('');
      if (allowAnyCommand) {
        console.log('  WARNING: Agentic mode is allowed. When you turn it on in a chat,');
        console.log('  every shell block the AI writes runs on this machine without a click.');
        console.log('');
      }
      const mcpFile = process.env.AWT_MCP_CONFIG || path.join(__dirname, 'mcp.json');
      console.log(`  MCP config: ${mcpFile}${fs.existsSync(mcpFile) ? '' : ' (not created yet)'}`);
      console.log('');
    })
    .catch((err) => {
      console.error('Bridge failed to start:', err.message);
      process.exit(1);
    });
}

module.exports = { createBridgeServer, loadToken, VERSION, DEFAULT_PORT, DEFAULT_HOST };
