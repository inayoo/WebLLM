'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * webllm from npm keeps itself up to date. A terminal that opens has npm look
 * for a newer version, once an hour at most, and install it: the next `webllm`
 * is the new one. That goes on in a process of its own, so closing the terminal
 * does not leave half an update. `webllm update` does the same at once.
 *
 * Only a copy that `npm install -g` put there is changed, and never with more
 * rights than you have. WEBLLM_NO_UPDATES=1 turns it off. The WebLLM app brings
 * its own webllm, which updates with the app.
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');
const { home } = require('./standalone');

const NAME = 'webllm-cli';
const ROOT = path.join(__dirname, '..');
const EVERY = 60 * 60 * 1000;
const AFTER_FAILURE = 24 * EVERY;
const LOCK_MS = EVERY / 2; // a computer that was turned off meanwhile
const BY_HAND = 'npm install -g ' + NAME + '@latest';

const stateFile = () => path.join(home(), 'update.json');
const lockFile = () => path.join(home(), 'update.lock');
const logFile = () => path.join(home(), 'update.log');

function newer(a, b) {
  const parts = (v) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] > y[i];
}

function mine(root = ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (_) { return {}; }
}
// 'app': the one in the WebLLM app. 'source': a release never ends in .0, so
// this was built by hand, and what npm has under this name may not be from the
// same people. 'npx': fetched for one run.
function origin(pkg = mine(), root = ROOT) {
  if (pkg.name !== NAME) return 'app';
  if (!/^\d+\.\d+\.[1-9]\d*$/.test(pkg.version)) return 'source';
  return /[\\/]_npx[\\/]/.test(root) ? 'npx' : 'npm';
}

// ------------------------------------------------------------------- npm
// The npm of the Node that runs this. Not npm.cmd: that needs a shell.
function npmProgram({ node = process.execPath, platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const cli = path.join('node_modules', 'npm', 'bin', 'npm-cli.js');
  const dir = path.dirname(node);
  const near = platform === 'win32' ? [path.join(dir, cli)] : [path.join(dir, '..', 'lib', cli)];
  if (platform === 'win32') for (const at of String(env.PATH || env.Path || '').split(';')) if (path.isAbsolute(at)) near.push(path.join(at, cli));
  const found = near.find((file) => exists(file));
  if (found) return [node, found];
  return platform === 'win32' ? null : ['npm'];
}
// From the home folder: a project's .npmrc has no say in this.
function npm(args, { timeout = 0 } = {}) {
  const program = npmProgram();
  if (!program) return Promise.resolve({ ok: false, out: '', err: 'npm was not found' });
  return new Promise((resolve) => {
    cp.execFile(program[0], [...program.slice(1), ...args, '--no-update-notifier'], { cwd: os.homedir(), windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, out, err) => resolve({ ok: !error, out: String(out), err: String(err) || (error ? error.message : '') }));
  });
}
function whyNot(err) {
  if (/EBADENGINE/.test(err)) return 'it needs a newer Node than ' + process.version;
  if (/EACCES|EPERM/.test(err)) return 'its files could not be replaced';
  if (/E404/.test(err)) return 'npm does not have it';
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|network/i.test(err)) return 'npm could not be reached';
  const lines = err.split('\n').map((line) => line.replace(/^npm (error|ERR!)\s*/, '').trim()).filter((line) => line && !/^(code|errno|syscall|path) |complete log/i.test(line));
  return (lines[0] || 'npm did not say why').slice(0, 200);
}

/**
 * Looks for a newer version and installs it.
 * @returns {Promise<{state: 'newest'|'updated'|'manual'|'failed', version?: string, how?: string, why?: string}>}
 */
async function update({ root = ROOT, run = npm, onInstall = () => {}, writable = (dir) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (_) { return false; } } } = {}) {
  const now = mine(root).version;
  const [found, global] = await Promise.all([run(['view', NAME + '@latest', 'version', '--json'], { timeout: 60000 }), run(['root', '-g'], { timeout: 60000 })]);
  let version = '';
  try { version = [].concat(JSON.parse(found.out)).pop(); } catch (_) { /* said below */ }
  if (!found.ok || typeof version !== 'string' || !version) log.error('could not look for an update. npm said:\n' + (found.err || found.out).trim().slice(-3000));
  if (!found.ok || typeof version !== 'string' || !version) return { state: 'failed', why: whyNot(found.err) };
  if (!newer(version, now)) return { state: 'newest', version: now };
  const real = (dir) => { try { return fs.realpathSync.native(dir); } catch (_) { return ''; } };
  // From another package manager, or in a project.
  const dir = real(path.dirname(root));
  if (!global.ok || !dir || dir !== real(global.out.trim())) return { state: 'manual', version, how: '' };
  if (!writable(dir)) return { state: 'manual', version, how: 'sudo ' + BY_HAND };
  onInstall(version);
  const done = await run(['install', '-g', NAME + '@' + version, '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund', '--loglevel=error']);
  // What is there now counts, not what npm says.
  if (mine(root).version === version) return { state: 'updated', version };
  log.error('could not install ' + version + '. npm said:\n' + (done.err || done.out).trim().slice(-3000));
  return { state: 'failed', version, why: whyNot(done.err) };
}

// -------------------------------------------------------- one at a time
function lock() {
  fs.mkdirSync(home(), { recursive: true });
  for (let again = false; ; again = true) {
    try { fs.writeFileSync(lockFile(), String(process.pid), { flag: 'wx' }); return true; } catch (error) {
      if (error.code !== 'EEXIST' || again) return false;
    }
    try { if (Date.now() - fs.statSync(lockFile()).mtimeMs < LOCK_MS) return false; fs.rmSync(lockFile()); } catch (_) { /* just gone */ }
  }
}
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {}; } catch (_) { return {}; } };

/** The same, one at a time, and what came of it is kept. */
async function work(options) {
  if (!lock()) return { state: 'busy' };
  try {
    const result = await update(options);
    log.write(result.state === 'failed' ? 'error' : 'info', 'update: ' + [result.state, result.version, result.why].filter(Boolean).join(', '));
    const wait = result.state === 'failed' && result.version ? AFTER_FAILURE : EVERY;
    fs.writeFileSync(stateFile(), JSON.stringify({ ...result, next: Date.now() + wait }));
    fs.writeFileSync(logFile(), new Date().toISOString() + ' ' + JSON.stringify(result) + '\n');
    return result;
  } finally { try { fs.rmSync(lockFile()); } catch (_) { /* gone */ } }
}

/** What to tell about a result, or ''. */
function say({ state, version, how, why } = {}) {
  if (state === 'updated') return 'webllm ' + version + ' is installed. Start webllm again to use it.';
  if (state === 'manual') return 'webllm ' + version + ' is out. ' + (how ? 'Update it with: ' + how : 'Update it the way you installed it.');
  if (state === 'failed' && version) return 'Could not update to webllm ' + version + ': ' + why + '. To try again: webllm update';
  return '';
}

/** For a terminal that is open: looks when it is time. Gives what to tell. */
function background({ pkg = mine(), env = process.env, start = () => cp.spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() }) } = {}) {
  if (env.WEBLLM_NO_UPDATES === '1' || origin(pkg) !== 'npm') return Promise.resolve('');
  const state = readState();
  const wait = state.next - Date.now();
  if (wait > 0 && wait <= AFTER_FAILURE) return Promise.resolve(state.state === 'manual' && newer(state.version, pkg.version) ? say(state) : '');
  return new Promise((resolve) => {
    const child = start();
    child.on('error', () => resolve(''));
    child.on('exit', (code) => resolve(code === 0 ? say(readState()) : ''));
    if (child.unref) child.unref();
  });
}

/** `webllm update`. */
async function command({ out = console.log, err = console.error, pkg = mine(), doWork = work } = {}) {
  const from = origin(pkg);
  if (from === 'app') { out('This webllm came with the WebLLM app and updates with it.'); return 0; }
  if (from === 'source') { out('This webllm was built from source. Build it again to update it.'); return 0; }
  if (from === 'npx') { out('This webllm was fetched by npx, for one run.'); return 0; }
  const result = await doWork({ onInstall: (version) => out('Updating webllm ' + pkg.version + ' to ' + version + '…') });
  if (result.state === 'newest') { out('webllm ' + pkg.version + ' is the newest.'); return 0; }
  if (result.state === 'busy') { err('Another webllm is updating it now.'); return 1; }
  if (result.state === 'failed' && !result.version) { err('Could not look for an update: ' + result.why + '.'); return 1; }
  if (result.state === 'updated') { out('webllm ' + result.version + ' is installed.'); return 0; }
  err(result.state === 'failed' ? 'Could not update to webllm ' + result.version + ': ' + result.why + '.' : say(result));
  return 1;
}

if (require.main === module) {
  log.open('updater');
  work().then((result) => process.exit(result.state === 'busy' ? 1 : 0), (error) => { log.error('the update failed', error); process.exit(1); });
}

module.exports = { newer, origin, npmProgram, whyNot, update, work, background, command, say, stateFile, lockFile };
