'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * ~/.WebLLM: where chats start. Its top level holds only folders:
 *
 * - skills       skills the AI reads before a task that fits one (shipped)
 * - examples     things to try and a project layout (shipped)
 * - preferences  the user's standing preferences for the AI (shipped once)
 * - projects     the AI's work, one folder per project
 *
 * On every start the app copies shipped files that are missing. It never
 * overwrites a file that is there, so the user's changes stay.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME_NAME = '.WebLLM';
const FOLDERS = ['skills', 'examples', 'preferences', 'projects'];

function homeDir(home = os.homedir()) {
  return path.join(home, HOME_NAME);
}

// Copies files from `from` into `to` that `to` does not have yet.
function copyMissing(from, to, copied) {
  let entries = [];
  try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch (_) { return; }
  fs.mkdirSync(to, { recursive: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyMissing(src, dst, copied);
    else if (entry.isFile() && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
      copied.push(dst);
    }
  }
}

/**
 * @param {object} options
 * @param {string} options.source  the app's shipped webllm-home folder
 * @param {string} [options.home]  the user's home folder
 * @returns {{ dir: string, copied: string[] }}
 */
function setupHome({ source, home } = {}) {
  const dir = homeDir(home);
  const copied = [];
  for (const name of FOLDERS) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    if (source) copyMissing(path.join(source, name), path.join(dir, name), copied);
  }
  return { dir, copied };
}

module.exports = { HOME_NAME, FOLDERS, homeDir, setupHome };
