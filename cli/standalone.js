'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * webllm from npm, without the WebLLM app (Windows, macOS and Linux).
 * DeepSeek's page needs a browser. This keeps one of its own, Electron, and
 * runs cli/engine.js in it: out of sight, with a window only for a sign-in.
 *
 * It is downloaded at the first start, not by npm: npm may be run by root, or
 * with install scripts off. All of it is in ~/.WebLLM/cli:
 *
 * - browser/<version>   the browser, checked against Electron's checksums
 * - profile             the sign-in, and what the engine keeps
 * - engine.log          what the browser itself said
 * - engine.json         the engine that runs, or ran last
 * - webllm.log          what went wrong (log.js)
 */

const cp = require('child_process');
const fs = require('fs');
const { createRequire } = require('module');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const log = require('./log');

// WEBLLM_ENGINE=1 runs a copy from source this way (for testing).
const STANDALONE = require('../package.json').name === 'webllm-cli' || process.env.WEBLLM_ENGINE === '1';
const ENGINE = path.join(__dirname, 'engine.js');
const home = () => path.join(process.env.WEBLLM_HOME || path.join(os.homedir(), '.WebLLM'), 'cli');
const logFile = () => path.join(home(), 'engine.log');
const stateFile = () => path.join(home(), 'engine.json');

const BINARY = { win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron', linux: 'electron' };
const HAVE = { win32: ['x64', 'arm64'], darwin: ['x64', 'arm64'], linux: ['x64', 'arm64'] };

// Node for Intel on an Apple chip still gets the browser for that chip.
function cpu(platform = process.platform, arch = process.arch, run = cp.execFileSync) {
  if (platform !== 'darwin' || arch !== 'x64') return arch;
  try { return String(run('sysctl', ['-in', 'sysctl.proc_translated'], { stdio: ['ignore', 'pipe', 'ignore'] })).trim() === '1' ? 'arm64' : arch; } catch (_) { return arch; }
}

// ------------------------------------------------------------ the browser
async function unpack(zip, dir, load) {
  try {
    const { extract } = await load('@electron-internal/extract-zip');
    await extract(zip, { dir });
  } catch (error) {
    // Smart App Control can refuse the unpacker. Windows has one itself.
    if (process.platform !== 'win32') throw error;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    cp.execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', dir], { windowsHide: true, stdio: 'ignore' });
  }
}

/**
 * The browser's program. Downloads it when it is not there yet.
 * @param {(percent: number) => void} [onProgress]
 */
async function browser({ onProgress = () => {}, dir = path.join(home(), 'browser'), platform = process.platform, fetchZip, extract = unpack } = {}) {
  const own = createRequire(require.resolve('electron/package.json'));
  const { version } = own('./package.json');
  const at = path.join(dir, version);
  const exe = path.join(at, BINARY[platform] || '');
  if (BINARY[platform] && fs.existsSync(exe)) return exe;
  const arch = cpu();
  if (!BINARY[platform] || !HAVE[platform].includes(arch)) throw new Error('webllm does not run on this kind of computer (' + platform + ', ' + arch + ').');
  const load = (name) => import(pathToFileURL(own.resolve(name)).href);
  fs.mkdirSync(dir, { recursive: true });
  // Nothing half done is ever at its place, also with two terminals at once.
  const part = fs.mkdtempSync(path.join(dir, 'part-'));
  try {
    const get = fetchZip || (await load('@electron/get')).downloadArtifact;
    const zip = await get({ version, artifactName: 'electron', platform, arch, checksums: own('./checksums.json'), cacheMode: 3, tempDirectory: part,
      downloadOptions: { getProgressCallback: async (p) => { onProgress(Math.floor((p.percent || 0) * 100)); } } });
    const files = path.join(part, 'files');
    await extract(zip, files, load);
    if (!fs.existsSync(path.join(files, BINARY[platform]))) throw new Error('it is not complete');
    try { fs.renameSync(files, at); } catch (error) { if (!fs.existsSync(exe)) throw error; }
  } catch (error) {
    log.error('could not get the browser, Electron ' + version, error);
    const why = (error && error.cause && error.cause.message) || (error && error.message) || error;
    throw new Error('Could not get the browser that webllm needs: ' + why + '. Check your internet connection and try again.');
  } finally {
    fs.rmSync(part, { recursive: true, force: true, maxRetries: 5 });
  }
  // The one before an update. One that still runs cannot be moved: it stays.
  for (const name of fs.readdirSync(dir)) {
    if (name === version || !/^\d+\.\d+\.\d+$/.test(name)) continue;
    const old = path.join(dir, 'part-old-' + name);
    try { fs.renameSync(path.join(dir, name), old); fs.rmSync(old, { recursive: true, force: true }); } catch (_) { /* next time */ }
  }
  return exe;
}

// ------------------------------------------------------------- the engine
// Linux: X11, as only there a window can wait off the screen; Wayland desktops
// have it too. With no screen at all the pages are drawn nowhere.
function flags({ platform = process.platform, env = process.env, screenless = false } = {}) {
  if (platform !== 'linux') return [];
  return ['--ozone-platform=' + (env.DISPLAY && !screenless ? 'x11' : 'headless'), ...(env.WEBLLM_NO_BROWSER_SANDBOX === '1' ? ['--no-sandbox'] : [])];
}
const hasScreen = (platform = process.platform, env = process.env) => platform !== 'linux' || Boolean(env.DISPLAY);

const TRY_AGAIN = 75; // the engine ends with it when it hung at its start

/**
 * Starts the engine.
 * @returns {{ pid: number, over: boolean, why: string, again: boolean }} over:
 *   it ended; why: for a reason that another try does not change
 */
function start(exe, { state = { pid: 0, over: false, why: '', again: false }, screenless = false } = {}) {
  fs.mkdirSync(home(), { recursive: true });
  log.trim(logFile());
  const out = fs.openSync(logFile(), 'a', 0o600);
  const from = fs.fstatSync(out).size;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NoDefaultCurrentDirectoryInExePath; // for the command only (webllm.js)
  const child = cp.spawn(exe, [...flags({ screenless }), ENGINE], { detached: true, stdio: ['ignore', out, out], env, cwd: os.homedir(), windowsHide: true });
  fs.closeSync(out);
  state.pid = child.pid || 0;
  log.info('starts the engine' + (screenless ? ' without a screen' : '') + (child.pid ? ', process ' + child.pid : ''));
  child.on('error', (error) => { log.error('the engine could not be started: ' + exe, error); Object.assign(state, { over: true, why: 'webllm could not start its browser: ' + error.message }); });
  child.on('exit', (code, signal) => {
    if (code === 0) { state.over = true; return; } // it was done, or another one is running already
    let text = '';
    try { text = fs.readFileSync(logFile()).subarray(from).toString('utf8'); } catch (_) { /* no log */ }
    log.error('the engine, process ' + child.pid + ', ended with ' + (signal || 'exit code ' + code) + '. The browser said:\n' + (text.trim().split('\n').slice(-20).join('\n') || '(nothing)'));
    // A screen that is not there any more, as after an ssh session.
    if (!screenless && /Missing X server or \$DISPLAY/.test(text)) { start(exe, { state, screenless: true }); return; }
    // It hung, or crashed: that can go well the next time.
    const again = Boolean(signal) || code === TRY_AGAIN || code > 255;
    Object.assign(state, { over: true, again, why: whyNot(text, exe) });
  });
  child.unref();
  return state;
}

// ------------------------------------------------- the engine that is there
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
// What a process was started with, or '': a number is given out again.
function commandOf(pid) {
  const run = (file, args) => { try { return String(cp.execFileSync(file, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, windowsHide: true })); } catch (_) { return ''; } };
  if (process.platform === 'linux') { try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' '); } catch (_) { return ''; } }
  if (process.platform === 'win32') return run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CommandLine']);
  return run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)]);
}
const isEngine = (pid) => /[\\/]cli[\\/]engine\.js/.test(commandOf(pid));

/** The engines this home knows of: { pid, at }, also ones that have ended. */
function known() {
  const list = [];
  try { const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); if (Number.isInteger(s.pid) && s.pid > 0) list.push({ pid: s.pid, at: Number(s.at) || 0 }); } catch (_) { /* none yet */ }
  // One from before engine.json: the browser's own lock names its process.
  try {
    const lock = path.join(home(), 'profile', 'SingletonLock');
    const pid = Number(/-(\d+)$/.exec(fs.readlinkSync(lock))[1]);
    if (pid > 0 && !list.some((e) => e.pid === pid)) list.push({ pid, at: fs.lstatSync(lock).mtimeMs });
  } catch (_) { /* not on Windows */ }
  return list;
}

/** Ends an engine that does not answer. */
async function end(pid) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!alive(pid)) return true;
    try { process.kill(pid, signal); } catch (_) { /* gone, or not yours */ }
    for (let n = 0; n < 20 && alive(pid); n++) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

// How this Linux installs what the browser needs.
function installLine(which = (name) => ['/usr/bin/', '/bin/', '/sbin/'].some((dir) => fs.existsSync(dir + name)), known = (name) => cp.spawnSync('apt-cache', ['show', name], { stdio: 'ignore' }).status === 0) {
  if (which('apt-get')) { const t64 = known('libasound2t64') ? 't64' : ''; return 'sudo apt-get install libnss3 libgbm1 libgtk-3-0' + t64 + ' libasound2' + t64; }
  if (which('dnf')) return 'sudo dnf install nss mesa-libgbm gtk3 alsa-lib';
  if (which('pacman')) return 'sudo pacman -S nss mesa gtk3 alsa-lib';
  return '';
}

/** Why the engine did not start, from its log, with what helps. */
function whyNot(text, exe, { install = installLine } = {}) {
  const lib = /error while loading shared libraries: ([^:\s]+)/.exec(text);
  if (lib) {
    const line = install();
    return 'webllm’s browser needs a system library that is missing (' + lib[1] + ').' + (line ? ' Install it, then start webllm again:\n  ' + line : ' Install NSS, GTK 3, GBM and ALSA, then start webllm again.');
  }
  if (/Running as root without --no-sandbox/.test(text)) {
    return 'webllm’s browser does not run as root. Use a normal user. In a container that is thrown away you can set WEBLLM_NO_BROWSER_SANDBOX=1, which takes away the wall between web pages and the system.';
  }
  if (/SUID sandbox|setuid sandbox|No usable sandbox/i.test(text)) {
    const box = path.join(path.dirname(exe), 'chrome-sandbox');
    return 'This Linux does not let webllm’s browser wall off web pages. Allow it once, then start webllm again:\n  sudo chown root:root "' + box + '" && sudo chmod 4755 "' + box + '"';
  }
  const last = text.trim().split('\n').filter(Boolean).pop() || '';
  return 'webllm’s browser stopped' + (last ? ': ' + last.slice(0, 300) : '.') + '\nThe log: ' + log.file();
}

module.exports = { STANDALONE, TRY_AGAIN, browser, start, known, alive, isEngine, end, flags, hasScreen, whyNot, installLine, cpu, home, logFile, stateFile };
