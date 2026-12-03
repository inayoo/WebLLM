'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Remembers the main window's size, place and maximized state between runs.
 * The state lives in window-state.json in the app's data folder. A saved
 * place that no longer fits any screen (a monitor was unplugged) is dropped,
 * keeping only the size.
 */

const fs = require('fs');

const DEFAULTS = { width: 1440, height: 900 };
const MIN = { width: 980, height: 620 };

function read(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  }
}

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null; }

// The bounds to open with, given what was saved and each display's work area.
function restore(saved, workAreas) {
  const out = { width: DEFAULTS.width, height: DEFAULTS.height, maximized: false };
  if (!saved) return out;
  const width = num(saved.width);
  const height = num(saved.height);
  if (width && height) {
    out.width = Math.max(MIN.width, width);
    out.height = Math.max(MIN.height, height);
  }
  out.maximized = saved.maximized === true;
  const x = num(saved.x);
  const y = num(saved.y);
  if (x === null || y === null) return out;
  // Keep the place only if the title bar lands on a screen.
  const onScreen = (workAreas || []).some((a) =>
    x + out.width - 80 > a.x && x + 80 < a.x + a.width &&
    y >= a.y - 8 && y + 40 <= a.y + a.height);
  if (onScreen) { out.x = x; out.y = y; }
  return out;
}

function capture(win) {
  const b = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
  return { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
}

function write(file, state) {
  try { fs.writeFileSync(file, JSON.stringify(state)); } catch (_) {}
}

// Saves the window's state when it changes (debounced) and when it closes.
function track(win, file) {
  let timer = null;
  const save = () => { if (!win.isDestroyed() && !win.isMinimized()) write(file, capture(win)); };
  const later = () => { clearTimeout(timer); timer = setTimeout(save, 400); };
  ['resize', 'move', 'maximize', 'unmaximize'].forEach((e) => win.on(e, later));
  win.on('close', () => { clearTimeout(timer); save(); });
}

module.exports = { read, restore, capture, write, track, DEFAULTS, MIN };
