'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The command's side of the pipe to the app: connects, and starts the app
 * without a window when it is not running.
 */

const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { pipePath, readMessages, writeMessage } = require('./pipe');
const standalone = require('./standalone');

const START_MS = 60000; // an app that is just updating or starting takes a while
const RENEW_MS = 15000;
const AGAIN_MS = 3000;
// It cannot start again while something else uses it.
const OLD = 'An older WebLLM is still running, so this terminal uses it too. Close WebLLM’s window and your other webllm terminals, then start webllm again.';

// This file runs in the app's own program (ELECTRON_RUN_AS_NODE), or in Node
// from the source folder.
function program() {
  if (standalone.STANDALONE) return { standalone: true };
  const exe = process.execPath;
  const root = path.join(__dirname, '..');
  if (/^webllm(\.exe)?$/i.test(path.basename(exe))) return { exe, args: [], packaged: true };
  const packaged = process.env.WEBLLM_PACKAGED === '1';
  const electron = process.versions.electron ? exe : require('electron');
  return { exe: electron, args: [path.join(root, 'desktop', 'main.js')], packaged };
}

function startApp({ exe, args }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NoDefaultCurrentDirectoryInExePath; // for this command only (webllm.js)
  const child = cp.spawn(exe, [...args, '--background'], { detached: true, stdio: 'ignore', env, cwd: os.homedir(), windowsHide: true });
  child.on('error', () => { /* the wait below says so */ });
  child.unref();
}

function tryConnect(at) {
  return new Promise((resolve) => {
    const socket = net.connect(at);
    socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', () => { socket.destroy(); resolve(null); });
  });
}

/** Emits 'message' for what the app says, and 'close'. */
class Connection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    readMessages(socket, (msg) => this.emit('message', msg));
    socket.on('error', () => { /* close follows */ });
    socket.on('close', () => { this.closed = true; this.emit('close'); });
  }
  send(msg) { writeMessage(this.socket, msg); }
  // The first message of one of these types.
  next(...types) {
    return new Promise((resolve, reject) => {
      const done = (fn, value) => { this.off('message', onMessage); this.off('close', onClose); fn(value); };
      const onMessage = (msg) => { if (types.includes(msg.type)) done(resolve, msg); };
      const onClose = () => done(reject, new Error('WebLLM closed.'));
      this.on('message', onMessage);
      this.on('close', onClose);
    });
  }
  end() { this.socket.end(); }
}

// Starts the one from npm, after getting its browser the first time.
async function startStandalone({ onFetch, fail }) {
  standalone.start(await standalone.browser({ onProgress: onFetch }), fail);
}

/**
 * @param {object} [options]
 * @param {() => void} [options.onStart]  it was not running
 * @param {(percent: number) => void} [options.onFetch]  from npm: its browser is downloaded, once
 */
async function connect({ onStart, onFetch = () => {}, pipe, launch } = {}) {
  const app = program();
  const at = pipe || process.env.WEBLLM_PIPE || pipePath(app);
  let socket = await tryConnect(at);
  for (let renewed = false; ; renewed = true) {
    if (!socket) {
      if (onStart) onStart();
      // An app that starts again does so by itself. Ours is for when it does not.
      // The one from npm does not, and refuses ours until it has ended.
      let start = Date.now() + (renewed && !app.standalone ? RENEW_MS : 0);
      let until = Date.now() + START_MS;
      let failed = '';
      while (!socket && !failed && Date.now() < until) {
        if (Date.now() >= start) {
          if (launch) launch(app);
          else if (app.standalone) { await startStandalone({ onFetch, fail: (why) => { failed = why; } }); until = Date.now() + START_MS; }
          else startApp(app);
          start = renewed && app.standalone ? Date.now() + AGAIN_MS : Infinity;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        socket = await tryConnect(at);
      }
      if (!socket) throw new Error(failed || (app.standalone ? 'webllm did not start. Its log: ' + standalone.logFile() : 'WebLLM did not start. Open it once, then try again.'));
    }
    const connection = new Connection(socket);
    const answer = connection.next('hello', 'renew');
    connection.send({ type: 'hello', screen: app.standalone ? standalone.hasScreen() : undefined });
    const hello = await answer;
    if (hello.type === 'hello') {
      // One from before it could tell does not say.
      connection.hello = hello;
      connection.old = hello.old !== false;
      return connection;
    }
    connection.socket.destroy();
    socket = null;
    if (renewed) throw new Error('WebLLM is being updated. Try again in a moment.');
  }
}

// ------------------------------------------------- what this command keeps
// ~/.WebLLM/cli.json: the folders you let DeepSeek work in. cli-history.json:
// what you typed, for the up key.
const home = () => path.join(process.env.WEBLLM_HOME || path.join(os.homedir(), '.WebLLM'));
function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(home(), name), 'utf8')) || fallback; } catch (_) { return fallback; }
}
function writeJson(name, value) {
  try {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(path.join(home(), name), JSON.stringify(value, null, 1));
  } catch (_) { /* asked again next time */ }
}
const inside = (dir, root) => {
  const fold = (at) => (process.platform === 'linux' ? at : at.toLowerCase()); // there Work and work are two folders
  const rel = path.relative(fold(root), fold(dir));
  return !rel || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const trusted = (dir) => (readJson('cli.json', {}).trusted || []).some((root) => inside(dir, root));
function trust(dir) {
  const saved = readJson('cli.json', {});
  if (!trusted(dir)) writeJson('cli.json', { ...saved, trusted: [...(saved.trusted || []), dir] });
}
// How you set this command: { whale: false }.
const setting = (name, fallback) => { const saved = readJson('cli.json', {}); return saved[name] === undefined ? fallback : saved[name]; };
function set(name, value) { writeJson('cli.json', { ...readJson('cli.json', {}), [name]: value }); }
const history = () => readJson('cli-history.json', []).filter((t) => typeof t === 'string');
function remember(list) { writeJson('cli-history.json', list.slice(-300)); }

module.exports = { OLD, connect, program, trusted, trust, setting, set, history, remember, inside };
