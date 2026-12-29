'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Temporary files that tools produce (screenshots, attached files, MCP
 * images, files shown with `llm2shell show`). The desktop app displays them
 * from here. Files live in one folder per day and are pruned after a week.
 *
 *   %TEMP%\LLM2Shell\media\2026-12-01\screenshot-explorer-1.png
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;

function today(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function cleanName(name) {
  const base = path.basename(String(name || 'file')).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/^\.+/, '');
  return base.slice(-120) || 'file';
}

class MediaStore {
  /**
   * @param {object} [options]
   * @param {string} [options.root] folder for media (default %TEMP%/LLM2Shell/media)
   * @param {number} [options.keepDays] prune day folders older than this (default 7)
   */
  constructor(options = {}) {
    this.root = options.root || process.env.AWT_MEDIA_DIR || path.join(os.tmpdir(), 'LLM2Shell', 'media');
    this.keepDays = options.keepDays == null ? 7 : options.keepDays;
  }

  /**
   * Write files to today's folder. Each item is { name, type, data (base64) }
   * or { name, type, text }. Returns [{ name, type, size, path }].
   */
  save(items) {
    const dir = path.join(this.root, today());
    fs.mkdirSync(dir, { recursive: true });
    return (items || []).map((item) => {
      const name = cleanName(item.name);
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      let file = path.join(dir, name);
      for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stem}-${n}${ext}`);
      const data = item.text != null ? Buffer.from(String(item.text), 'utf8') : Buffer.from(String(item.data || ''), 'base64');
      fs.writeFileSync(file, data);
      return { name: path.basename(file), type: item.type || 'application/octet-stream', size: data.length, path: file };
    });
  }

  /**
   * Like save(), but names are content-derived (they include a hash), so the
   * same file sent again reuses today's copy instead of writing another.
   */
  saveStable(items) {
    const dir = path.join(this.root, today());
    fs.mkdirSync(dir, { recursive: true });
    return (items || []).map((item) => {
      const name = cleanName(item.name);
      const file = path.join(dir, name);
      const data = item.text != null ? Buffer.from(String(item.text), 'utf8') : Buffer.from(String(item.data || ''), 'base64');
      let reused = false;
      try { reused = fs.statSync(file).size === data.length; } catch (_) { /* new */ }
      if (!reused) fs.writeFileSync(file, data);
      return { name, type: item.type || 'application/octet-stream', size: data.length, path: file };
    });
  }

  /**
   * Files you attach to a message go to the chat's site, which gives the AI
   * only what is in them. A command needs a file, so they are kept here too.
   * Returns the note for the AI that says where, or ''.
   */
  keepNote(files) {
    const list = (Array.isArray(files) ? files : []).filter((f) => f && f.name && typeof f.data === 'string' && f.data);
    if (!list.length) return '';
    try {
      const saved = this.saveStable(list.map((f) => {
        const ext = path.extname(cleanName(f.name));
        const stem = cleanName(f.name).slice(0, -ext.length || undefined).replace(/[()\s]+/g, '-');
        return { ...f, name: stem + '-' + crypto.createHash('sha1').update(f.data).digest('hex').slice(0, 8) + ext };
      }));
      return '\n\n(WebLLM note: what I attached is also a file on this computer, for your commands. ' + saved.map((file, i) => cleanName(list[i].name).replace(/[()]/g, '-') + ' is ' + file.path).join(' ; ') + ' )';
    } catch (_) { return ''; }
  }

  /** Delete day folders older than keepDays. Returns the number removed. */
  prune(now = Date.now()) {
    let removed = 0;
    let entries = [];
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); } catch (_) { return 0; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
      const time = Date.parse(entry.name + 'T00:00:00');
      if (Number.isNaN(time) || now - time < (this.keepDays + 1) * DAY_MS) continue;
      try { fs.rmSync(path.join(this.root, entry.name), { recursive: true, force: true }); removed++; } catch (_) { /* in use */ }
    }
    return removed;
  }
}

module.exports = MediaStore;
