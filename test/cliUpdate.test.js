import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const updates = require('../cli/update.js');
const { parseArgs } = require('../cli/webllm.js');
const app = require('../package.json');

let dir;
let was;
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-update-')));
  was = process.env.WEBLLM_HOME;
  process.env.WEBLLM_HOME = path.join(dir, 'home');
});
afterEach(() => {
  if (was === undefined) delete process.env.WEBLLM_HOME; else process.env.WEBLLM_HOME = was;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// An installed 0.3.31 and an npm that has `latest`.
function setup(latest, { global, install = 'ok', view } = {}) {
  const root = path.join(dir, 'node_modules', 'webllm-cli');
  const put = (version) => { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'webllm-cli', version })); };
  put('0.3.31');
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'view') return view || { ok: true, out: JSON.stringify(latest), err: '' };
    if (args[0] === 'root') return { ok: true, out: (global || path.dirname(root)) + '\n', err: '' };
    if (install === 'ok') { put(latest); return { ok: true, out: '', err: '' }; }
    return { ok: false, out: '', err: install };
  };
  return { root, run, calls, installs: () => calls.filter((c) => c[0] === 'install') };
}
const pkg = { name: 'webllm-cli', version: '0.3.31' };

describe('webllm from npm updates itself', () => {
  it('knows a newer version', () => {
    expect(updates.newer('0.3.100', '0.3.31')).toBe(true);
    expect(updates.newer('1.0.0', '0.9.9')).toBe(true);
    for (const v of ['0.3.31', '0.3.30', '0.2.99', '0.4.0-beta.1', '--global', '']) expect([v, updates.newer(v, '0.3.31')]).toEqual([v, false]);
  });
  it('leaves the one in the app, one built from source and one from npx alone', async () => {
    expect(updates.origin(app)).toBe('app');
    expect(updates.origin({ name: 'webllm-cli', version: '0.3.0' })).toBe('source');
    expect(updates.origin(pkg, '/home/me/.npm/_npx/12ab/node_modules/webllm-cli')).toBe('npx');
    expect(updates.origin(pkg, '/usr/lib/node_modules/webllm-cli')).toBe('npm');
    const start = () => { throw new Error('it looked'); };
    expect(await updates.background({ pkg: app, env: {}, start })).toBe('');
    expect(await updates.background({ pkg: { ...pkg, version: '0.3.0' }, env: {}, start })).toBe('');
    expect(await updates.background({ pkg, env: { WEBLLM_NO_UPDATES: '1' }, start })).toBe('');
    const said = [];
    expect(await updates.command({ pkg: app, out: (t) => said.push(t), doWork: start })).toBe(0);
    expect(said).toEqual(['This webllm came with the WebLLM app and updates with it.']);
  });
  it('installs exactly the version that it found, without scripts', async () => {
    const it = setup('0.3.32');
    expect(await updates.update(it)).toEqual({ state: 'updated', version: '0.3.32' });
    expect(it.installs()).toHaveLength(1);
    expect(it.installs()[0]).toEqual(expect.arrayContaining(['-g', 'webllm-cli@0.3.32', '--ignore-scripts', '--engine-strict']));
    expect((await updates.update(it)).state).toBe('newest');
  });
  it('never goes back, and tells when npm cannot be reached', async () => {
    const older = setup('0.3.30');
    expect((await updates.update(older)).state).toBe('newest');
    expect(older.installs()).toEqual([]);
    const off = setup('', { view: { ok: false, out: '', err: 'npm error code ENOTFOUND\nnpm error network request failed' } });
    expect(await updates.update(off)).toEqual({ state: 'failed', why: 'npm could not be reached' });
  });
  it('only tells the command where it may not write, or where npm did not put it', async () => {
    const root = setup('0.3.32');
    const result = await updates.update({ ...root, writable: () => false });
    expect(updates.say(result)).toBe('webllm 0.3.32 is out. Update it with: sudo npm install -g webllm-cli@latest');
    const other = setup('0.3.32', { global: dir });
    expect(updates.say(await updates.update(other))).toBe('webllm 0.3.32 is out. Update it the way you installed it.');
    expect([...root.installs(), ...other.installs()]).toEqual([]);
  });
  it('says why an update did not work, and waits a day', async () => {
    const it = setup('0.3.32', { install: 'npm error code EBADENGINE\nnpm error engine Unsupported engine' });
    const result = await updates.work(it);
    expect(result).toMatchObject({ state: 'failed', version: '0.3.32', why: 'it needs a newer Node than ' + process.version });
    expect(JSON.parse(fs.readFileSync(updates.stateFile(), 'utf8')).next).toBeGreaterThan(Date.now() + 23 * 3600000);
    expect(fs.existsSync(updates.lockFile())).toBe(false);
    expect(updates.whyNot('npm error code EUSAGE\nnpm error Something odd')).toBe('Something odd');
  });
  it('runs once at a time', async () => {
    const it = setup('0.3.32');
    fs.mkdirSync(path.dirname(updates.lockFile()), { recursive: true });
    fs.writeFileSync(updates.lockFile(), '1');
    expect(await updates.work(it)).toEqual({ state: 'busy' });
    // One that was left behind does not stop it for ever.
    const old = new Date(Date.now() - 2 * 3600000);
    fs.utimesSync(updates.lockFile(), old, old);
    expect((await updates.work(it)).state).toBe('updated');
  });
  it('looks once an hour, and tells the open terminal', async () => {
    const it = setup('0.3.32');
    let started = 0;
    const start = () => { started += 1; const child = new EventEmitter(); updates.work(it).then(() => child.emit('exit', 0)); return child; };
    expect(await updates.background({ pkg, env: {}, start })).toBe('webllm 0.3.32 is installed. Start webllm again to use it.');
    expect(await updates.background({ pkg, env: {}, start })).toBe('');
    expect(started).toBe(1);
    // Where you have to do it, each terminal says so.
    const state = { state: 'manual', version: '0.3.33', how: 'sudo x', next: Date.now() + 60000 };
    fs.writeFileSync(updates.stateFile(), JSON.stringify(state));
    expect(await updates.background({ pkg, env: {}, start })).toBe('webllm 0.3.33 is out. Update it with: sudo x');
    expect(await updates.background({ pkg: { ...pkg, version: '0.3.33' }, env: {}, start })).toBe('');
    expect(started).toBe(1);
  });
  it('uses npm without a shell', () => {
    const node = path.join(dir, 'node');
    expect(updates.npmProgram({ node, platform: 'linux', exists: () => false })).toEqual(['npm']);
    expect(updates.npmProgram({ node, platform: 'win32', env: { PATH: '.;relative' }, exists: () => true })).toEqual([node, path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]);
    expect(updates.npmProgram({ node, platform: 'win32', env: { PATH: '' }, exists: () => false })).toBe(null);
  });
  it('is a command', () => {
    expect(parseArgs(['update']).update).toBe(true);
    expect(parseArgs(['update', 'the', 'readme'])).toMatchObject({ prompt: 'update the readme' });
  });
});
