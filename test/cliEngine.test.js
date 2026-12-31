/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * How a terminal gets to the engine of webllm from npm, and the log.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { reach } = require('../cli/client.js');
const standalone = require('../cli/standalone.js');
const log = require('../cli/log.js');

let dir;
let home;
const done = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-engine-'));
  home = process.env.WEBLLM_HOME;
  process.env.WEBLLM_HOME = dir;
});
afterEach(async () => {
  for (const undo of done.splice(0)) await undo();
  if (home === undefined) delete process.env.WEBLLM_HOME; else process.env.WEBLLM_HOME = home;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('getting to the engine', () => {
  // Engines without processes: what is there, and what a start brings.
  function world({ there = [], onStart }) {
    const at = process.platform === 'win32' ? '\\\\.\\pipe\\webllm-reach-' + process.pid + '-' + Math.random() : path.join(dir, Math.random().toString(36).slice(2, 8) + '.sock');
    const w = { at, there: new Set(there.map((e) => e.pid)), list: there, starts: 0, ended: [], overlap: false };
    w.listen = () => { const server = net.createServer(); server.listen(at); done.push(() => new Promise((r) => server.close(r))); };
    w.engine = {
      browser: async () => 'electron', known: () => w.list, alive: (pid) => w.there.has(pid), isEngine: (pid) => pid !== 99,
      end: async (pid) => { w.ended.push(pid); w.there.delete(pid); return true; },
      start: () => { w.starts += 1; if ([...w.there].some((pid) => pid !== 99)) w.overlap = true; return onStart(w); }
    };
    w.reach = async (options) => { const socket = await reach(at, { engine: w.engine, ...options }); socket.destroy(); return socket; };
    return w;
  }
  const good = (w) => { setTimeout(w.listen, 50); return { over: false }; };

  it('starts one when none is there', async () => {
    const w = world({ onStart: good });
    await w.reach();
    expect(w.starts).toBe(1);
  });
  it('waits until the one before has ended', async () => {
    const w = world({ there: [{ pid: 7, at: Date.now() - 1e6 }], onStart: good });
    setTimeout(() => w.there.delete(7), 700);
    await w.reach({ before: [{ pid: 7, at: 0 }] });
    expect(w).toMatchObject({ starts: 1, ended: [], overlap: false });
  });
  it('waits for one that another terminal just started', async () => {
    const w = world({ there: [{ pid: 7, at: Date.now() }], onStart: good });
    setTimeout(w.listen, 500);
    await w.reach();
    expect(w).toMatchObject({ starts: 0, ended: [] });
  });
  it('ends one that hangs, and starts another', async () => {
    const w = world({ there: [{ pid: 7, at: Date.now() - 1e6 }], onStart: good });
    await w.reach({ times: { ending: 300 } });
    expect(w).toMatchObject({ starts: 1, ended: [7], overlap: false });
  });
  it('leaves a process alone that is no engine but has its number', async () => {
    const w = world({ there: [{ pid: 99, at: 0 }], onStart: good });
    await w.reach({ times: { ending: 0, stuck: 0 } });
    expect(w).toMatchObject({ starts: 1, ended: [] });
  });
  it('tries again after a crash, but not without end, and says a reason that stays at once', async () => {
    const w = world({ onStart: (w2) => (w2.starts < 3 ? { over: true, again: true, why: 'crashed' } : good(w2)) });
    await w.reach();
    expect(w.starts).toBe(3);
    const bad = world({ onStart: () => ({ over: true, again: true, why: 'crashed' }) });
    await expect(bad.reach()).rejects.toThrow('crashed');
    expect(bad.starts).toBe(3);
    const missing = world({ onStart: () => ({ over: true, again: false, why: 'a library is missing' }) });
    await expect(missing.reach()).rejects.toThrow('a library is missing');
    expect(missing.starts).toBe(1);
  });
  it('gives up when nothing answers, and names the log', async () => {
    const w = world({ onStart: () => ({ over: false }) });
    await expect(w.reach({ times: { start: 400 } })).rejects.toThrow(log.file());
  });
});

describe('the engine that is there', () => {
  it('is known by its own file and by the lock of the browser', () => {
    expect(standalone.known()).toEqual([]);
    fs.mkdirSync(path.join(dir, 'cli', 'profile'), { recursive: true });
    fs.writeFileSync(standalone.stateFile(), '{ broken');
    expect(standalone.known()).toEqual([]);
    fs.writeFileSync(standalone.stateFile(), JSON.stringify({ pid: 12, at: 34 }));
    expect(standalone.known()).toEqual([{ pid: 12, at: 34 }]);
    if (process.platform === 'win32') return;
    fs.symlinkSync('my-mac.local-56', path.join(dir, 'cli', 'profile', 'SingletonLock'));
    expect(standalone.known().map((e) => e.pid)).toEqual([12, 56]);
  });
  it('is told from other programs, and can be ended', async () => {
    fs.mkdirSync(path.join(dir, 'cli'));
    const file = path.join(dir, 'cli', 'engine.js');
    fs.writeFileSync(file, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("on");');
    const child = cp.spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    expect(standalone.isEngine(child.pid)).toBe(true);
    expect(standalone.isEngine(process.pid)).toBe(false);
    expect(await standalone.end(child.pid)).toBe(true); // though it does not want to
    expect(standalone.alive(child.pid)).toBe(false);
  }, 20000);
});

describe('the log', () => {
  const run = (code) => cp.spawnSync(process.execPath, ['-e', 'const log = require(' + JSON.stringify(path.resolve('cli/log.js')) + ');' + code], { encoding: 'utf8', env: { ...process.env, WEBLLM_HOME: dir } });
  const text = () => fs.readFileSync(log.file(), 'utf8');

  it('has what nothing caught, where it was and what caused it', () => {
    const { status, stderr } = run('log.open("engine"); log.info("one"); setTimeout(() => { throw new Error("broke", { cause: Object.assign(new Error("disk"), { code: "ENOSPC" }) }); }, 1);');
    expect(status).toBe(1);
    expect(stderr).toContain('broke'); // still said as before
    expect(text()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z \d+ engine INFO  one\n/);
    expect(text()).toMatch(/engine ERROR stopped by an error that nothing caught \(uncaughtException\)\n {4}Error: broke\n {4,}at /);
    expect(text()).toMatch(/caused by Error: disk[\s\S]*code=ENOSPC/);
    expect(text()).toContain('WARN  ends with exit code 1');
    if (process.platform !== 'win32') expect(fs.statSync(log.file()).mode & 0o777).toBe(0o600);
    run('log.open("engine"); Promise.reject(new Error("no one waited"));');
    expect(text()).toMatch(/\(unhandledRejection\)\n {4}Error: no one waited/);
  });
  it('writes nothing for a program that did not open it', () => {
    run('log.error("x");');
    expect(fs.existsSync(log.file())).toBe(false);
  });
  it('says a line that comes over and over once, with how often', () => {
    run('log.open("t"); for (let i = 0; i < 50; i++) log.warn("offline"); log.info("next"); for (let i = 0; i < 3; i++) log.warn("bye");');
    expect(text().split('\n').map((l) => l.replace(/^\S+ \d+ /, ''))).toEqual(['t WARN  offline', 't INFO  the line before, 49 more times', 't INFO  next', 't WARN  bye', 't INFO  the line before, 2 more times', '']);
  });
  it('keeps out who you are and what opens your accounts', () => {
    const id = '0a1b2c3d-1111-2222-3333-444455556666';
    const out = log.hide(['at ' + os.homedir() + '/x', 'me.you+1' + '@mail.example.com', 'https://chat.deepseek.com/a/chat/s/' + id + '?token=abc', 'token: s3cr3t', '"password":"hunter2"', 'Error: 9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'a\x1b[31mb'].join('\n'));
    for (const secret of [os.homedir(), 'example', id, 'abc', 's3cr3t', 'hunter2', '9f8e7d6c', '\x1b']) expect(out).not.toContain(secret);
    expect(out).toContain('https://chat.deepseek.com/a/chat/s/<id>');
    expect(log.hide('the bridge is no-token: No bridge token yet')).toBe('the bridge is no-token: No bridge token yet');
    // What helps to find a fault stays.
    const plain = 'Error: connect ECONNREFUSED 127.0.0.1:8765 at Object.<anonymous> (/x/node_modules/webllm-cli/desktop/bridgeClient.js:12:3)';
    expect(log.hide(plain)).toBe(plain);
  });
  it('does not grow without end, and goes on where it cannot write', () => {
    fs.mkdirSync(path.join(dir, 'cli'));
    fs.writeFileSync(log.file(), 'old\n'.repeat(300000));
    run('log.open("t"); log.info("new");');
    expect(text()).toMatch(/INFO  new\n$/);
    expect(text().length).toBeLessThan(100);
    expect(fs.statSync(log.file() + '.1').size).toBe(1200000);
    expect(log.read(2).split('\n')).toEqual(['old', expect.stringContaining('new')]);
    fs.rmSync(path.join(dir, 'cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'cli'), 'in the way');
    const { status, stdout } = run('log.open("t"); log.error("x", new Error("y")); console.log("on");');
    expect([status, stdout.trim()]).toEqual([0, 'on']);
  });
});
