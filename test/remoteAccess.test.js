import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRemoteAccess, isPrivate } from '../desktop/remoteAccess.js';

// Stand-ins: the system's encryption, and the app's browser with one page.
const crypt = { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from('enc:' + Buffer.from(t).toString('hex')), decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let dir;
const stops = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-remote-')); });
afterEach(() => { stops.splice(0).forEach((fn) => fn()); fs.rmSync(dir, { recursive: true, force: true }); });

async function setup({ page = {}, on = true } = {}) {
  const pages = [{ tabId: 7, site: 'deepseek', url: 'https://chat.deepseek.com/sign_in', needs: 'signin', form: true, ...page }, { tabId: 8, site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc', needs: '', form: false }];
  const log = { commands: [], filled: [], fits: [] };
  const bug = Object.assign(new EventEmitter(), {
    attach: () => { if (log.attached) throw new Error('in use'); log.attached = true; }, detach: () => { log.attached = false; },
    sendCommand: async (method, params) => { log.commands.push([method, params]); }
  });
  const clock = { at: Date.now() };
  const tabs = [];
  const appBrowser = {
    list: () => pages, contents: () => ({ debugger: bug, isDestroyed: () => false }), size: () => ({ width: 400, height: 800 }), fit: (id, to) => log.fits.push([id, to]),
    signIn: async (id, email, password) => { log.filled.push([id, email, password]); return { ok: true }; }, fill: async (id, account) => { log.filled.push([id, account]); return account === 'one' ? { ok: true } : { ok: false, message: 'No such account.' }; }
  };
  const make = () => createRemoteAccess({ file: path.join(dir, 'remote.json'), crypt, appBrowser, getTabs: () => tabs, version: '1', host: '127.0.0.1', port: 0,
    accounts: { list: () => [{ id: 'one', email: 'a@example.com' }] }, now: () => clock.at + (Date.now() - clock.start), times: { look: 15, lasts: 30, over: 40, auth: 150 } });
  clock.start = Date.now();
  const remote = make();
  stops.push(() => remote.stop());
  if (on) { await remote.set(true); await wait(80); } // until the page has waited long enough
  const call = (method, at, { token, body, raw } = {}) => new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port: remote.state().port, path: at, method, rejectUnauthorized: false, agent: false, headers: token ? { authorization: 'Bearer ' + token } : {} }, (res) => {
      const print = res.socket.getPeerCertificate().fingerprint256;
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, print, headers: res.headers, ...JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(raw || (body ? JSON.stringify(body) : undefined));
  });
  const paired = async (name = 'Phone') => (await call('POST', '/v1/pair', { body: { code: remote.pairing().code, name } })).token;
  const live = async (token) => {
    const ws = new WebSocket('wss://127.0.0.1:' + remote.state().port + '/v1/live', { rejectUnauthorized: false });
    const got = [];
    const frames = [];
    ws.on('message', (d, binary) => { if (binary) frames.push(d); else got.push(JSON.parse(d)); });
    const closed = new Promise((r) => ws.once('close', r));
    await new Promise((r, no) => { ws.once('open', r); ws.once('error', no); });
    const say = (m) => ws.send(JSON.stringify(m));
    if (token) say({ type: 'auth', token });
    const until = async (type) => { for (const end = Date.now() + 2000; Date.now() < end; await wait(5)) { const m = got.find((x) => x.type === type); if (m) return m; } throw new Error('no ' + type + ' in ' + JSON.stringify(got)); };
    return { ws, got, frames, say, until, closed };
  };
  const frame = (text) => bug.emit('message', {}, 'Page.screencastFrame', { data: Buffer.from(text).toString('base64'), sessionId: 1 });
  return { remote, make, pages, tabs, log, bug, clock, call, paired, live, frame };
}

describe('the API for a phone', () => {
  it('answers private networks only', () => {
    for (const at of ['127.0.0.1', '::1', '::ffff:192.168.1.5', '10.1.2.3', '100.101.1.1', 'fe80::1%eth0']) expect(isPrivate(at)).toBe(true);
    for (const at of ['203.0.113.5', '::ffff:203.0.113.5', '198.51.100.7', '2001:db8::1', '', undefined]) expect(isPrivate(at)).toBe(false);
  });

  it('is off until you turn it on, and stays as you left it', async () => {
    const t = await setup({ on: false });
    expect((await t.remote.start()).on).toBe(false);
    expect(t.remote.pairing()).toBeNull();
    await t.remote.set(true);
    const token = await t.paired();
    const { print } = await t.call('GET', '/v1/status', { token });
    t.remote.stop();
    // The next start: the same certificate and phones.
    const again = t.make();
    stops.push(() => again.stop());
    expect(await again.start()).toMatchObject({ on: true, devices: [{ name: 'Phone' }] });
    expect(again.pairing().link).toContain('fingerprint=' + print.replace(/:/g, '').toLowerCase());
    expect((await again.set(false)).on).toBe(false);
    const file = fs.readFileSync(path.join(dir, 'remote.json'), 'utf8');
    expect(file).not.toContain(token);
    expect(file).not.toContain('PRIVATE KEY');
  });

  it('pairs with a code that works once, not for long, and not after wrong tries', async () => {
    const t = await setup();
    const pair = (code) => t.call('POST', '/v1/pair', { body: { code, name: 'x' } });
    expect(await pair('00000000')).toMatchObject({ status: 403, error: 'no_code' });
    const { code } = t.remote.pairing();
    const wrong = code === '11111111' ? '22222222' : '11111111';
    expect(await pair(wrong)).toMatchObject({ status: 403, error: 'wrong_code' });
    expect((await pair(code)).token).toMatch(/^[\w-]{43}$/);
    expect(await pair(code)).toMatchObject({ error: 'no_code' });
    const next = t.remote.pairing().code;
    for (let i = 0; i < 5; i++) await pair(next === wrong ? '33333333' : wrong);
    expect(await pair(next)).toMatchObject({ error: 'no_code' });
    const late = t.remote.pairing().code;
    t.clock.at += 6 * 60000;
    expect(await pair(late)).toMatchObject({ error: 'no_code' });
  });

  it('shows what waits to a paired phone only, and never a chat', async () => {
    const t = await setup();
    for (const [method, at] of [['GET', '/v1/status'], ['GET', '/v1/needs'], ['POST', '/v1/needs/7/sign-in'], ['DELETE', '/v1/device'], ['GET', '/nope']]) {
      expect(await t.call(method, at, { token: 'made-up' })).toMatchObject({ status: 401, error: 'not_paired' });
    }
    const token = await t.paired();
    await wait(80);
    const reply = await t.call('GET', '/v1/needs', { token });
    expect(reply.needs).toEqual([{ id: '7', site: 'deepseek', kind: 'signin', since: expect.any(String), host: 'chat.deepseek.com', form: true, accounts: [{ id: 'one', email: 'a@example.com' }] }]);
    expect(reply.headers['access-control-allow-origin']).toBeUndefined();
    const c = await t.live(token);
    await c.until('needs');
    c.say({ type: 'watch', id: '8' });
    expect(await c.until('error')).toMatchObject({ error: 'not_waiting' });
    expect(t.log.commands).toEqual([]);
    // A check that shows inside the chat's page: the extension tells.
    t.tabs.push({ tabId: 8, needs: 'human' });
    await wait(100);
    expect((await t.call('GET', '/v1/needs', { token })).needs.map((n) => [n.id, n.kind])).toEqual([['7', 'signin'], ['8', 'human']]);
    expect(await t.call('POST', '/v1/needs/7/sign-in', { token, raw: 'x'.repeat(20000) })).toMatchObject({ status: 413 });
    expect(await t.call('POST', '/v1/needs/7/sign-in', { token, raw: '{' })).toMatchObject({ status: 400 });
  });

  it('fills in the sign-in form, and presses Enter when asked', async () => {
    const t = await setup();
    const token = await t.paired();
    await wait(80);
    const send = (body, id = 7) => t.call('POST', '/v1/needs/' + id + '/sign-in', { token, body });
    expect(await send({ email: 'me@example.com', password: 'pw' })).toMatchObject({ status: 200, filled: true, submitted: false });
    expect(t.log.commands).toEqual([]);
    expect(await send({ account: 'one', submit: true })).toMatchObject({ status: 200, submitted: true });
    expect(t.log.filled).toEqual([[7, 'me@example.com', 'pw'], [7, 'one']]);
    expect(t.log.commands.filter(([m]) => m === 'Input.dispatchKeyEvent').map(([, p]) => p.type)).toEqual(['keyDown', 'keyUp']);
    expect(t.log.attached).toBe(false);
    expect(await send({ account: 'two' })).toMatchObject({ status: 409, message: 'No such account.' });
    expect(await send({ email: 'me@example.com' })).toMatchObject({ status: 400 });
    expect(await send({ email: 'a', password: 'b' }, 8)).toMatchObject({ status: 404, error: 'not_waiting' });
  });

  it('shows the page and passes on taps, until it no longer waits', async () => {
    const t = await setup();
    const c = await t.live(await t.paired());
    await c.until('needs');
    c.say({ type: 'tap', x: 0.5, y: 0.5 });
    expect(await c.until('error')).toMatchObject({ error: 'not_watching' });
    c.say({ type: 'watch', id: '7', width: 390, height: 9999 });
    await wait(40);
    expect(t.log.fits).toEqual([[7, { width: 390, height: 1600 }]]);
    t.frame('one');
    expect(await c.until('view')).toEqual({ type: 'view', id: '7', width: 400, height: 800 });
    t.log.commands.length = 0;
    c.say({ type: 'tap', x: 0.5, y: 0.25 });
    c.say({ type: 'text', text: 'hi' });
    c.say({ type: 'key', key: 'constructor' });
    await wait(40);
    expect(c.frames.map(String)).toEqual(['one']);
    expect(t.log.commands.filter(([m]) => /^Input/.test(m)).map(([m, p]) => [m, p.type || p.text, p.x, p.y])).toEqual([
      ['Input.dispatchMouseEvent', 'mouseMoved', 200, 200], ['Input.dispatchMouseEvent', 'mousePressed', 200, 200], ['Input.dispatchMouseEvent', 'mouseReleased', 200, 200], ['Input.insertText', 'hi', undefined, undefined]
    ]);
    expect(c.got.at(-1)).toMatchObject({ error: 'bad_input' });
    // Signed in: from this moment nothing is shown or passed on.
    t.pages[0].needs = '';
    t.log.commands.length = 0;
    t.frame('a chat');
    c.say({ type: 'tap', x: 0.5, y: 0.5 });
    await c.until('done');
    expect(c.frames).toHaveLength(1);
    expect(t.log.commands.filter(([m]) => /^Input/.test(m))).toEqual([]);
    expect(t.log.fits.at(-1)).toEqual([7, null]);
    expect(t.log.attached).toBe(false);
  });

  it('has one viewer for a page, and cuts off a phone you remove or that does not pair', async () => {
    const t = await setup();
    const token = await t.paired('One');
    const a = await t.live(token);
    const b = await t.live(await t.paired('Two'));
    await a.until('needs');
    a.say({ type: 'watch', id: '7' });
    await wait(40);
    await b.until('needs');
    b.say({ type: 'watch', id: '7' });
    await a.until('taken');
    const one = t.remote.state().devices.find((d) => d.name === 'One');
    expect(t.remote.removeDevice(one.id)).toBe(true);
    expect(await a.closed).toBe(4001);
    expect(await t.call('GET', '/v1/needs', { token })).toMatchObject({ status: 401 });
    expect(await (await t.live()).closed).toBe(4001);
    expect(await (await t.live('made-up')).closed).toBe(4001);
    expect(b.ws.readyState).toBe(1);
  });
});
