'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Screenshots for `llm2shell screenshot` and `llm2shell windows`.
 * Windows uses window_capture.ps1 (PrintWindow, so a covered or minimized
 * window is captured as itself). macOS uses `screencapture`; the Terminal or
 * Node process running the bridge needs the Screen Recording permission.
 */

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WINDOWS_SCRIPT = path.join(__dirname, 'window_capture.ps1');

function execFile(file, args, options) {
  return new Promise((resolve) => {
    cp.execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...options },
      (error, stdout, stderr) => resolve({ error, stdout: stdout || '', stderr: stderr || '' }));
  });
}

function lastJsonLine(text) {
  const lines = String(text).trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    try { return JSON.parse(line); } catch (_) { /* keep looking */ }
  }
  return null;
}

function tempPng() {
  return path.join(os.tmpdir(), 'llm2shell-shot-' + crypto.randomBytes(6).toString('hex') + '.png');
}

// Same order as window_capture.ps1: exact process name, exact title, title
// contains, process contains, pid. Windows arrive front to back.
function rankWindows(windows, target) {
  let wanted = String(target).trim().toLowerCase();
  if (wanted.endsWith('.exe')) wanted = wanted.slice(0, -4);
  let best = null;
  let bestRank = 99;
  for (const w of windows) {
    const proc = String(w.process || '').toLowerCase();
    const title = String(w.title || '').toLowerCase();
    let rank = 99;
    if (proc === wanted) rank = 0;
    else if (title === wanted) rank = 1;
    else if (wanted && title.includes(wanted)) rank = 2;
    else if (wanted && proc.includes(wanted)) rank = 3;
    else if (String(w.pid) === wanted) rank = 4;
    if (rank < bestRank) { best = w; bestRank = rank; }
  }
  return best;
}

// ---------------------------------------------------------------- Windows
async function windowsRun(mode, target, out) {
  const env = { ...process.env, LLM2SHELL_CAPTURE_TARGET: target || '', LLM2SHELL_CAPTURE_OUT: out || '' };
  const res = await execFile('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WINDOWS_SCRIPT, '-Mode', mode],
    { env, timeout: 45000 });
  const parsed = lastJsonLine(res.stdout);
  if (parsed) return parsed;
  return { ok: false, error: (res.stderr || res.stdout || (res.error && res.error.message) || 'Window capture failed.').trim() };
}

// ------------------------------------------------------------------ macOS
const MAC_LIST = [
  "ObjC.import('CoreGraphics');",
  'var raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);',
  'var list = ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || [];',
  'JSON.stringify(list.filter(function (w) { return w.kCGWindowLayer === 0; }).map(function (w) {',
  '  var b = w.kCGWindowBounds || {};',
  '  return { id: w.kCGWindowNumber, process: w.kCGWindowOwnerName || "", pid: w.kCGWindowOwnerPID,',
  '    title: w.kCGWindowName || "", width: Math.round(b.Width || 0), height: Math.round(b.Height || 0), minimized: false };',
  '}).filter(function (w) { return w.width >= 40 && w.height >= 40; }));'
].join('\n');

async function macWindows() {
  const res = await execFile('osascript', ['-l', 'JavaScript', '-e', MAC_LIST], { timeout: 20000 });
  const list = lastJsonLine(res.stdout);
  if (!Array.isArray(list)) throw new Error((res.stderr || 'Could not list windows.').trim());
  return list;
}

// macOS gives no reason when the terminal may not look at the screen.
const macWhy = (res) => (res.stderr || res.error.message).trim() + (/could not create image/i.test(res.stderr || '') ? '. The person at this Mac can allow it in System Settings, Privacy & Security, Screen Recording, for the program that webllm runs in' : '');

async function macRun(mode, target, out) {
  try {
    if (mode === 'list') return { ok: true, windows: await macWindows() };
    if (!target) {
      const res = await execFile('screencapture', ['-x', '-t', 'png', out], { timeout: 30000 });
      if (res.error) return { ok: false, error: macWhy(res) };
      return { ok: true, scope: 'screen' };
    }
    const windows = await macWindows();
    const win = rankWindows(windows, target);
    if (!win) {
      return { ok: false, error: `No open window matches '${target}'.`,
        windows: windows.slice(0, 25).map((w) => `${w.process}: ${w.title}`) };
    }
    const res = await execFile('screencapture', ['-x', '-o', '-t', 'png', '-l' + win.id, out], { timeout: 30000 });
    if (res.error) return { ok: false, error: macWhy(res) };
    return { ok: true, scope: 'window', method: 'window', process: win.process, pid: win.pid, title: win.title,
      width: win.width, height: win.height };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// ------------------------------------------------------------------ Linux
// The whole screen, with what the desktop has for it. The last ones only know
// X11: on Wayland their picture is black, and they do not say so.
const X11_ONLY = ['scrot', 'maim', 'import'];
const LINUX_SHOTS = [
  ['grim', (out) => [out]], // Wayland: Sway, Hyprland
  ['gnome-screenshot', (out) => ['-f', out]],
  ['spectacle', (out) => ['-b', '-n', '-f', '-o', out]], // KDE
  ['scrot', (out) => ['-z', out]],
  ['maim', (out) => [out]],
  ['import', (out) => ['-window', 'root', out]] // ImageMagick
];
async function linuxRun(mode, target, out, { env = process.env, run = execFile, wrote = (file) => { try { return fs.statSync(file).size > 0; } catch (_) { return false; } } } = {}) {
  if (mode === 'list' || target) return { ok: false, error: 'On Linux only the whole screen can be captured: use llm2shell screenshot without a name.' };
  const usable = LINUX_SHOTS.filter(([program]) => !(env.WAYLAND_DISPLAY && X11_ONLY.includes(program)));
  let why = '';
  for (const [program, args] of usable) {
    const res = await run(program, args(out), { timeout: 20000 });
    if (!res.error && wrote(out)) return { ok: true, scope: 'screen' };
    if (!res.error || res.error.code !== 'ENOENT') why = why || program + ': ' + (res.stderr || (res.error && res.error.message) || 'it made no picture').trim().split('\n')[0];
  }
  return { ok: false, error: why || 'No program for screenshots of this desktop is installed. One of these does it: ' + usable.map(([name]) => name).filter((name) => name !== 'import').join(', ') + '.' };
}

/**
 * Platform runner: (mode, target, outFile) => Promise<object>.
 * Tests inject their own.
 */
function defaultRunner(platform = process.platform) {
  if (platform === 'win32') return windowsRun;
  if (platform === 'darwin') return macRun;
  if (platform === 'linux') return linuxRun;
  return async () => ({ ok: false, error: 'Screenshots are supported on Windows, macOS and Linux.' });
}

class Screenshots {
  constructor({ runner } = {}) {
    this.runner = runner || defaultRunner();
  }

  async listWindows() {
    const res = await this.runner('list', '', '');
    if (!res.ok) throw new Error(res.error || 'Could not list windows.');
    return res.windows || [];
  }

  /**
   * Capture the screen, or one window when `target` is set.
   * Resolves { info, png } where png is a Buffer.
   */
  async capture(target) {
    const out = tempPng();
    try {
      const info = await this.runner('capture', target || '', out);
      if (!info.ok) {
        const error = new Error(info.error || 'Screenshot failed.');
        error.windows = info.windows;
        throw error;
      }
      const png = fs.readFileSync(out);
      if (!info.width && png.length >= 24 && png.toString('ascii', 12, 16) === 'IHDR') {
        info.width = png.readUInt32BE(16);
        info.height = png.readUInt32BE(20);
      }
      return { info, png };
    } finally {
      try { fs.unlinkSync(out); } catch (_) { /* never written */ }
    }
  }
}

module.exports = { Screenshots, rankWindows, linuxRun };
