'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Files for a message: the ones to pick from after "@", and the ones that go
 * along with it.
 */

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_FILES = 20000;
const MAX_BYTES = 30 * 1024 * 1024; // of all files of a message, as the bridge takes them
const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'target']);
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  json: 'application/json', html: 'text/html', css: 'text/css', csv: 'text/csv', md: 'text/markdown', zip: 'application/zip' };

function walk(root) {
  const out = [];
  const queue = [''];
  while (queue.length && out.length < MAX_FILES) {
    const at = queue.shift();
    let items = [];
    try { items = fs.readdirSync(path.join(root, at), { withFileTypes: true }); } catch (_) { continue; }
    for (const item of items) {
      const rel = at ? at + '/' + item.name : item.name;
      if (item.isDirectory()) { if (!SKIP.has(item.name) && !item.name.startsWith('.')) queue.push(rel); } else out.push(rel);
    }
    if (queue.length > 2000) break; // a whole drive: what is near is enough
  }
  return out;
}

const lists = new Map();
// The files of a folder: git's list when it is a repository. onLoad runs once
// they are read.
function fileList(root, onLoad) {
  let list = lists.get(root);
  if (!list || Date.now() - list.at > 15000) {
    const old = list ? list.files : [];
    list = { at: Date.now(), files: old, find: (query, max = 40) => find(list.files, query, max) };
    lists.set(root, list);
    cp.execFile('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, out) => {
      list.files = error ? walk(root) : out.split('\n').filter(Boolean).slice(0, MAX_FILES);
      if (onLoad) onLoad();
    });
  }
  return list;
}
// Files whose name starts with the words come first, then those with it
// somewhere, then those with its letters in order.
function find(files, query, max) {
  const q = query.toLowerCase().replace(/\\/g, '/');
  const scored = [];
  for (const file of files) {
    const f = file.toLowerCase();
    const name = f.slice(f.lastIndexOf('/') + 1);
    let score = -1;
    if (!q) score = f.split('/').length;
    else if (name.startsWith(q)) score = 0;
    else if (f.startsWith(q)) score = 1;
    else if (name.includes(q)) score = 2;
    else if (f.includes(q)) score = 3;
    else {
      let i = 0;
      for (const c of f) if (c === q[i]) i++;
      if (i === q.length) score = 9;
    }
    if (score >= 0) scored.push([score, file.length, file]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : 1)).slice(0, max).map((s) => s[2]);
}

// The files a message names with "@".
function mentioned(text, root) {
  const out = [];
  for (const m of String(text).matchAll(/(?:^|\s)@(?:"([^"]+)"|(\S+))/g)) {
    const file = path.resolve(root, m[1] || m[2]);
    try { if (fs.statSync(file).isFile() && !out.includes(file)) out.push(file); } catch (_) { /* not a file: just words */ }
  }
  return out;
}

function readFiles(paths) {
  let total = 0;
  return paths.map((file) => {
    let data;
    try { data = fs.readFileSync(file); } catch (error) { throw new Error(error.code === 'ENOENT' ? 'There is no file ' + file + '.' : 'Could not read ' + file + '.'); }
    total += data.length;
    if (total > MAX_BYTES) throw new Error('The files are too big: together they can have 30 MB.');
    const type = TYPES[path.extname(file).slice(1).toLowerCase()] || 'text/plain';
    return { name: path.basename(file), type, data: data.toString('base64') };
  });
}

// A picture or PDF, by its full path.
function isMedia(file) {
  if (!/^(?:[a-z]:[\\/]|\/|\\\\)[^\n]*\.(?:png|jpe?g|gif|webp|pdf)$/i.test(file)) return false;
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

module.exports = { fileList, find, mentioned, readFiles, isMedia, MAX_BYTES };
