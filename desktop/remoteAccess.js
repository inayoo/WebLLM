'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * An API for your phone: the sign-ins and human checks that wait for you in
 * the app, to do from there (docs/REMOTE_API.md). Off until you turn it on.
 *
 * What keeps it yours: it is always encrypted, with a certificate the phone
 * knows from pairing; a phone pairs with a code that this PC shows, once;
 * only addresses of private networks get an answer; and a page can be seen
 * and used only while it waits for a sign-in or a check, so no chat ever can.
 * What you type goes into the page and is not kept or written down.
 */

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { controlPage } = require('./pageControl');
const { selfSigned, fingerprint } = require('./selfSigned');

const PORT = 8799;
const CODE_MS = 5 * 60000;
const CODE_TRIES = 5;
const MOST_DEVICES = 10;
const MAX_BODY = 16 * 1024;
const LOOK_MS = 400;
const AUTH_MS = 5000;
const PING_MS = 30000;
// A page passes such a state by itself often: only what lasts is for you. And
// after it, a moment until it is certain that it is over.
const LASTS_MS = 800;
const OVER_MS = 1500;
const VIEW = { width: 412, height: 780 };

const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const same = (a, b) => { const [x, y] = [Buffer.from(hash(a)), Buffer.from(hash(b))]; return crypto.timingSafeEqual(x, y); };

// Of this PC, your own network, or a private one such as Tailscale.
const PRIVATE = new net.BlockList();
for (const [at, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]]) PRIVATE.addSubnet(at, bits, 'ipv4');
for (const [at, bits] of [['fc00::', 7], ['fe80::', 10]]) PRIVATE.addSubnet(at, bits, 'ipv6');
PRIVATE.addAddress('::1', 'ipv6');
function isPrivate(address) {
  const at = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const kind = net.isIP(at);
  return Boolean(kind) && PRIVATE.check(at, kind === 4 ? 'ipv4' : 'ipv6');
}

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/**
 * @param {object} options
 * @param {string} options.file  what is kept: on or off, the certificate, the phones
 * @param {object} options.crypt  Electron's safeStorage, for the certificate's key
 * @param {object} options.appBrowser  desktop/appBrowser.js
 * @param {() => object[]} options.getTabs  the bridge's tabs of the app's own browser
 * @param {object} [options.accounts]  the saved sign-ins; a phone gets their emails
 * @param {string} options.version
 * @param {string} [options.host]  127.0.0.1 for this PC only
 * @param {number} [options.port]
 * @param {() => void} [options.onChange]
 */
function createRemoteAccess({ file, crypt, appBrowser, getTabs, accounts, version, host = '0.0.0.0', port = PORT, onChange = () => {}, now = Date.now, times = {} }) {
  let data = null;
  let server = null;
  let sockets = null;
  let timer = null;
  let problem = '';
  let code = null;           // { text, until, tries }
  const seen = new Map();    // tabId -> { kind, at, lastAt, told }
  const live = new Set();    // open sockets: { ws, device, watch }

  // ---------------------------------------------------------------- kept
  function read() {
    if (data) return data;
    let got = null;
    try { got = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* never turned on */ }
    data = { v: 1, on: Boolean(got && got.on === true), key: (got && got.key) || '', cert: (got && got.cert) || '',
      devices: got && Array.isArray(got.devices) ? got.devices.filter((d) => d && d.id && d.hash) : [] };
    return data;
  }
  function write(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
    data = next;
    onChange();
  }
  const available = () => { try { return crypt.isEncryptionAvailable(); } catch (_) { return false; } };
  // This PC's certificate, made once.
  function identity() {
    const { key, cert } = read();
    if (key && cert) {
      try { return { key: crypt.decryptString(Buffer.from(key, 'base64')), cert }; } catch (_) { /* from another PC: a new one, and phones pair again */ }
    }
    const made = selfSigned();
    write({ ...read(), key: crypt.encryptString(made.key).toString('base64'), cert: made.cert, devices: [] });
    return made;
  }

  // ------------------------------------------------- what waits for you
  const kindOf = (page) => page.needs || (getTabs().find((t) => t.tabId === page.tabId) || {}).needs || '';
  const waiting = (page) => { const kind = kindOf(page); return kind === 'signin' || kind === 'human' ? kind : ''; };
  const pageOf = (tabId) => appBrowser.list().find((p) => p.tabId === tabId) || null;
  // Now, not a moment ago: asked before every picture and every tap.
  const isWaiting = (tabId) => { const page = pageOf(tabId); return Boolean(page && waiting(page)); };
  function look() {
    const at = now();
    const pages = appBrowser.list();
    for (const page of pages) {
      const kind = waiting(page);
      const was = seen.get(page.tabId);
      if (kind) seen.set(page.tabId, was && was.kind === kind ? { ...was, lastAt: at } : { kind, at, lastAt: at, told: Boolean(was && was.told) });
    }
    for (const [id, was] of seen) {
      if (at - was.lastAt >= (times.over || OVER_MS) || !pages.some((p) => p.tabId === id)) seen.delete(id);
      else if (at - was.at >= (times.lasts || LASTS_MS)) was.told = true;
    }
    for (const client of live) {
      tell(client);
      if (client.watch && !seen.has(client.watch.id)) { unwatch(client); say(client, { type: 'done' }); }
    }
  }
  function needs() {
    return appBrowser.list().filter((p) => (seen.get(p.tabId) || {}).told).map((p) => ({
      id: String(p.tabId), site: p.site, kind: seen.get(p.tabId).kind, since: new Date(seen.get(p.tabId).at).toISOString(), host: hostOf(p.url), form: p.form === true,
      accounts: p.form && accounts ? accounts.list(p.site).map(({ id, email }) => ({ id, email })) : []
    }));
  }
  const hostOf = (url) => { try { return new URL(url).hostname; } catch (_) { return ''; } };
  function find(id) {
    const need = needs().find((n) => n.id === String(id));
    if (!need || !isWaiting(Number(need.id))) throw new ApiError(404, 'not_waiting', 'That page does not wait for you any more.');
    return need;
  }

  // -------------------------------------------------------------- phones
  function pairing() {
    if (!server) return null;
    code = { text: String(crypto.randomInt(0, 1e8)).padStart(8, '0'), until: now() + CODE_MS, tries: 0 };
    const at = addresses();
    return { code: code.text, port: server.address().port, addresses: at, until: code.until,
      link: 'webllm-pair://' + (at[0] || '127.0.0.1') + ':' + server.address().port + '/?code=' + code.text + '&fingerprint=' + fingerprint(read().cert) + (at.length > 1 ? '&also=' + at.slice(1).join(',') : '') };
  }
  function addresses() {
    if (host !== '0.0.0.0') return [host];
    return Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4' && isPrivate(i.address) && !i.address.startsWith('169.254.')).map((i) => i.address);
  }
  function pair({ code: given, name }) {
    if (!code || now() > code.until) { code = null; throw new ApiError(403, 'no_code', 'There is no pairing code now. Ask WebLLM on the PC for a new one.'); }
    if (!same(given, code.text)) {
      code.tries += 1;
      if (code.tries >= CODE_TRIES) code = null;
      throw new ApiError(403, 'wrong_code', 'That is not the code.');
    }
    code = null;
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id: crypto.randomBytes(6).toString('hex'), name: String(name || '').replace(/[^\P{C}]/gu, '').trim().slice(0, 40) || 'Phone', hash: hash(token), addedAt: now() };
    write({ ...read(), devices: [...read().devices, device].slice(-MOST_DEVICES) });
    return { token, device: { id: device.id, name: device.name } };
  }
  const deviceOf = (token) => (token ? read().devices.find((d) => d.hash === hash(token)) || null : null);
  const bearer = (req) => (/^Bearer (\S+)$/.exec(req.headers.authorization || '') || [])[1] || '';
  function removeDevice(id) {
    if (!read().devices.some((d) => d.id === id)) return false;
    write({ ...read(), devices: read().devices.filter((d) => d.id !== id) });
    for (const client of [...live]) if (client.device && client.device.id === id) client.ws.close(4001, 'removed');
    return true;
  }

  // ---------------------------------------------------------------- HTTP
  function body(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
      req.on('error', reject);
      req.on('end', () => {
        if (size > MAX_BODY) { reject(new ApiError(413, 'too_big', 'That is too much.')); return; }
        try {
          const got = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (!got || typeof got !== 'object') throw new Error();
          resolve(got);
        } catch (_) { reject(new ApiError(400, 'not_json', 'Send JSON.')); }
      });
    });
  }
  async function answer(req) {
    const at = new URL(req.url, 'https://webllm.local').pathname;
    const is = (method, where) => req.method === method && at === where;
    if (is('POST', '/v1/pair')) return pair(await body(req));
    const device = deviceOf(bearer(req));
    if (!device) throw new ApiError(401, 'not_paired', 'Pair this device first.');
    if (is('GET', '/v1/status')) return { name: 'WebLLM', version, device: { id: device.id, name: device.name } };
    if (is('GET', '/v1/needs')) return { needs: needs() };
    if (is('DELETE', '/v1/device')) { removeDevice(device.id); return {}; }
    const fill = /^\/v1\/needs\/(\d+)\/sign-in$/.exec(at);
    if (fill && req.method === 'POST') return signIn(fill[1], await body(req));
    throw new ApiError(404, 'not_found', 'There is nothing here.');
  }
  // Fills in the form as you would; submit presses Enter in it.
  async function signIn(id, { email, password, account, submit }) {
    const need = find(id);
    const tabId = Number(need.id);
    let done;
    if (account) done = await appBrowser.fill(tabId, String(account));
    else if (typeof email === 'string' && email && typeof password === 'string' && password) done = await appBrowser.signIn(tabId, email, password);
    else throw new ApiError(400, 'missing', 'Send an email and a password, or a saved account.');
    if (!done.ok) throw new ApiError(409, 'no_form', done.message);
    if (submit === true) {
      const watching = [...live].find((c) => c.watch && c.watch.id === tabId && c.watch.control);
      const control = watching ? watching.watch.control : await controlPage(appBrowser.contents(tabId), { size: () => appBrowser.size(tabId) });
      try { await control.input({ type: 'key', key: 'Enter' }); } finally { if (!watching) control.stop(); }
    }
    return { filled: true, submitted: submit === true };
  }
  function onRequest(req, res) {
    const reply = (status, value) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    answer(req).then((value) => reply(200, value), (error) => {
      if (error instanceof ApiError) reply(error.status, { error: error.code, message: error.message });
      else reply(500, { error: 'failed', message: 'That did not work.' });
    });
  }

  // -------------------------------------------------------------- live
  const say = (client, msg) => { if (client.ws.readyState === 1) client.ws.send(JSON.stringify(msg)); };
  function tell(client) {
    if (!client.device) return;
    const list = needs();
    const now_ = JSON.stringify(list);
    if (client.told === now_) return;
    client.told = now_;
    say(client, { type: 'needs', needs: list });
  }
  function onSocket(ws, req) {
    const client = { ws, device: null, watch: null, told: '', alive: true };
    live.add(client);
    const hurry = setTimeout(() => ws.close(4001, 'not paired'), times.auth || AUTH_MS);
    const enter = (token) => {
      client.device = deviceOf(token);
      if (!client.device) { ws.close(4001, 'not paired'); return; }
      clearTimeout(hurry);
      say(client, { type: 'hello', version });
      tell(client);
    };
    ws.on('pong', () => { client.alive = true; });
    ws.on('error', () => { /* close follows */ });
    ws.on('close', () => { clearTimeout(hurry); unwatch(client); live.delete(client); });
    // One after the other, so that taps and letters keep their order.
    let line = Promise.resolve();
    ws.on('message', (raw, binary) => {
      let msg = null;
      if (!binary) try { msg = JSON.parse(raw.toString('utf8')); } catch (_) { /* said below */ }
      line = line.then(() => onLive(client, msg, enter)).catch((error) => say(client, { type: 'error', error: error.code || 'failed', message: error instanceof ApiError ? error.message : 'That did not work.' }));
    });
    if (bearer(req)) enter(bearer(req));
  }
  async function onLive(client, msg, enter) {
    if (!msg || typeof msg.type !== 'string') throw new ApiError(400, 'not_json', 'Send JSON with a type.');
    if (!client.device) { if (msg.type === 'auth') enter(String(msg.token || '')); return; }
    if (msg.type === 'watch') { await watch(client, msg); return; }
    if (msg.type === 'unwatch') { unwatch(client); return; }
    if (!client.watch || !client.watch.control) throw new ApiError(409, 'not_watching', 'Watch a page first.');
    if (!isWaiting(client.watch.id)) return; // it is over: the page is a chat now
    if (!await client.watch.control.input(msg)) throw new ApiError(400, 'bad_input', 'That is not something to do in the page.');
  }
  async function watch(client, { id, width, height }) {
    const tabId = Number(find(id).id);
    unwatch(client);
    // The page has one viewer: the last who asked.
    for (const other of live) if (other.watch && other.watch.id === tabId) { unwatch(other); say(other, { type: 'taken' }); }
    const mine = client.watch = { id: tabId, control: null };
    const part = (n, least, most, usual) => (Number.isFinite(n) ? Math.round(Math.min(most, Math.max(least, n))) : usual);
    appBrowser.fit(tabId, { width: part(width, 320, 1200, VIEW.width), height: part(height, 400, 1600, VIEW.height) });
    let shape = '';
    const onFrame = (jpeg) => new Promise((resolve) => {
      if (client.watch !== mine || !isWaiting(tabId) || client.ws.readyState !== 1) { resolve(); return; }
      const size = appBrowser.size(tabId);
      if (shape !== JSON.stringify(size)) { shape = JSON.stringify(size); say(client, { type: 'view', id: String(tabId), ...size }); }
      client.ws.send(jpeg, { binary: true }, () => resolve());
    });
    let control;
    try {
      control = await controlPage(appBrowser.contents(tabId), { size: () => appBrowser.size(tabId), onFrame, onEnd: () => { if (client.watch === mine) { unwatch(client); say(client, { type: 'done' }); } } });
    } catch (_) {
      if (client.watch === mine) client.watch = null;
      appBrowser.fit(tabId, null);
      throw new ApiError(409, 'busy', 'The page cannot be shown now.');
    }
    if (client.watch !== mine) { control.stop(); appBrowser.fit(tabId, null); return; }
    mine.control = control;
  }
  function unwatch(client) {
    const was = client.watch;
    client.watch = null;
    if (!was || !was.control) return;
    was.control.stop();
    appBrowser.fit(was.id, null);
  }

  // ---------------------------------------------------------- on and off
  function listen() {
    return new Promise((resolve) => {
      let pem;
      try { pem = identity(); } catch (_) { problem = 'This computer does not offer encryption.'; resolve(false); return; }
      const mine = https.createServer({ ...pem, minVersion: 'TLSv1.2' }, onRequest);
      mine.requestTimeout = mine.headersTimeout = 15000;
      mine.on('connection', (socket) => { if (!isPrivate(socket.remoteAddress)) socket.destroy(); });
      mine.on('tlsClientError', () => { /* not one of yours */ });
      const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
      mine.on('upgrade', (req, socket, head) => {
        socket.on('error', () => { /* gone */ });
        if (new URL(req.url, 'https://webllm.local').pathname !== '/v1/live' || live.size >= 20) { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, onSocket);
      });
      mine.once('error', (error) => { problem = error.code === 'EADDRINUSE' ? 'Port ' + port + ' is used by another program.' : 'Could not start: ' + error.message; resolve(false); });
      mine.listen(port, host, () => {
        problem = '';
        server = mine;
        sockets = wss;
        look();
        let beat = now();
        timer = setInterval(() => {
          look();
          if (now() - beat < PING_MS) return;
          beat = now();
          for (const client of [...live]) { if (!client.alive) client.ws.terminate(); else { client.alive = false; client.ws.ping(); } }
        }, times.look || LOOK_MS);
        resolve(true);
      });
    });
  }
  function stop() {
    clearInterval(timer);
    code = null;
    for (const client of [...live]) { unwatch(client); client.ws.terminate(); }
    live.clear();
    seen.clear();
    if (sockets) sockets.close();
    if (server) { server.close(); server.closeAllConnections(); }
    server = sockets = timer = null;
  }
  let turning = Promise.resolve();
  function set(on) {
    turning = turning.then(async () => {
      if (on && !available()) problem = 'This computer does not offer encryption.';
      else if (on && !server) { if (await listen()) write({ ...read(), on: true }); }
      else if (!on) { stop(); problem = ''; write({ ...read(), on: false }); }
      onChange();
      return state();
    });
    return turning;
  }
  const state = () => ({ on: Boolean(server), problem, port: server ? server.address().port : port, addresses: server ? addresses() : [],
    devices: read().devices.map(({ id, name, addedAt }) => ({ id, name, addedAt })) });

  return { state, set, pairing, removeDevice, stop, start: () => (read().on ? set(true) : Promise.resolve(state())) };
}

module.exports = { createRemoteAccess, isPrivate };
