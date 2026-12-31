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
const log = require('./log');
const standalone = require('./standalone');

const START_MS = 60000; // an app that is just updating or starting takes a while
const RENEW_MS = 15000;
const STUCK_MS = 30000; // an engine that does not answer by then never will
const HELLO_MS = 30000;
const ENDING_MS = 5000; // and one that was there before is ending, or hangs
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

/**
 * Gets to the engine of webllm from npm, and starts it when none is there. Two
 * must never overlap: on a Mac, one that starts while another is still ending
 * hangs for good, and is in the way of every one after it.
 * @param {string} at
 * @param {{ onFetch?: (percent: number) => void, before?: { pid: number, at: number }[], engine?: object, times?: { stuck?: number, ending?: number, start?: number } }} options
 *   before: engines that were there a moment ago
 */
async function reach(at, { onFetch = () => {}, before = [], engine = standalone, times = {} } = {}) {
  const { stuck = STUCK_MS, ending = ENDING_MS, start = START_MS } = times;
  const exe = await engine.browser({ onProgress: onFetch });
  const ours = new Map(); // process: whether it is an engine
  const first = new Map(); // process: since when we wait for it
  let child = null;
  let failures = 0;
  let next = 0; // when to start one
  let until = Date.now() + start;
  for (;;) {
    const socket = await tryConnect(at);
    if (socket) return socket;
    const there = [...before, ...engine.known()].find(({ pid }) => {
      if (pid === process.pid || !engine.alive(pid)) return false;
      if (!ours.has(pid)) ours.set(pid, engine.isEngine(pid));
      return ours.get(pid);
    });
    const now = Date.now();
    if (there) {
      if (!first.has(there.pid)) first.set(there.pid, now);
      if (now - first.get(there.pid) > ending && now - there.at > stuck) {
        log.error('the engine, process ' + there.pid + ', runs since ' + new Date(there.at).toISOString() + ' and does not answer. It is ended.');
        if (!await engine.end(there.pid)) throw new Error('An older webllm hangs and could not be ended (process ' + there.pid + '). End it, then start webllm again.');
        until = Date.now() + start;
      }
    } else if (child && child.over) {
      if (child.why && (!child.again || ++failures >= 3)) throw new Error(child.why);
      child = null; // another one was there, which must have ended since
      next = now + 1000;
    } else if (!child && now >= next) child = engine.start(exe);
    if (Date.now() > until) {
      log.error('no answer from the engine after ' + Math.round(start / 1000) + ' seconds at ' + at + (there ? ', process ' + there.pid + ' is there' : ', no process is there'));
      throw new Error('webllm did not start. The log: ' + log.file());
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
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
  let before = [];
  let renewed = false;
  for (let gone = 0; ;) {
    if (!socket && app.standalone && !launch) {
      if (onStart) onStart();
      socket = await reach(at, { onFetch, before });
    } else if (!socket) {
      if (onStart) onStart();
      // An app that starts again does so by itself. Ours is for when it does not.
      let start = Date.now() + (renewed ? RENEW_MS : 0);
      const until = Date.now() + START_MS;
      while (!socket && Date.now() < until) {
        if (Date.now() >= start) {
          log.info('starts the WebLLM app');
          if (launch) launch(app); else startApp(app);
          start = Infinity;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        socket = await tryConnect(at);
      }
      if (!socket) { log.error('the WebLLM app did not answer at ' + at); throw new Error('WebLLM did not start. Open it once, then try again. The log: ' + log.file()); }
    }
    if (app.standalone) before = standalone.known();
    const connection = new Connection(socket);
    let timer = null;
    const answer = Promise.race([connection.next('hello', 'renew'), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('WebLLM does not answer. The log: ' + log.file())), HELLO_MS); })]);
    connection.send({ type: 'hello', screen: app.standalone ? standalone.hasScreen() : undefined });
    let hello;
    try { hello = await answer; } catch (error) {
      log.warn(connection.closed ? 'it went away before it said hello' : 'it took the connection and says nothing');
      const hangs = !connection.closed;
      connection.socket.destroy();
      // It was just ending, or it hangs. More than that is a fault.
      if (!app.standalone || ++gone > 3) throw error;
      if (hangs) for (const { pid } of before) if (standalone.alive(pid) && standalone.isEngine(pid)) await standalone.end(pid);
      socket = null;
      continue;
    } finally { clearTimeout(timer); }
    if (hello.type === 'hello') {
      // One from before it could tell does not say.
      connection.hello = hello;
      connection.old = hello.old !== false;
      return connection;
    }
    log.info('what runs is older than its files: it starts again');
    connection.socket.destroy();
    socket = null;
    if (renewed) throw new Error('WebLLM is being updated. Try again in a moment.');
    renewed = true;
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

module.exports = { OLD, connect, reach, program, trusted, trust, setting, set, history, remember, inside };
