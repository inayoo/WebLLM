'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Tells one state of the app's own files from another. The app can run on
 * without a window for the `webllm` command while its files get newer (an
 * update, or your changes to the source): it compares the stamp from its start
 * with the one now, and starts again when they differ.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PARTS = ['package.json', 'desktop', 'cli', 'browser', 'bridge', 'src'];

function buildStamp(root = path.join(__dirname, '..')) {
  const hash = crypto.createHash('sha1');
  const add = (file) => {
    let stat;
    try { stat = fs.statSync(file); } catch (_) { return; }
    if (!stat.isDirectory()) { hash.update(path.relative(root, file) + '|' + stat.size + '|' + Math.round(stat.mtimeMs) + '\n'); return; }
    let names = [];
    try { names = fs.readdirSync(file).sort(); } catch (_) { /* gone meanwhile */ }
    for (const name of names) if (name !== 'node_modules' && !name.startsWith('.')) add(path.join(file, name));
  };
  for (const part of PARTS) add(path.join(root, part));
  // npm gives every file the same date, and two versions can be equally long.
  try { hash.update(fs.readFileSync(path.join(root, 'package.json'))); } catch (_) { /* none */ }
  return hash.digest('hex');
}

module.exports = { buildStamp };
