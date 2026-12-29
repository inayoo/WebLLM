'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A project's .git/config can name programs that git runs, also when you use
 * git yourself later, outside the sandbox. A command in the sandbox may change
 * that file (a remote, a branch), but not add such a program: guard() reads it
 * before the command, and what it returns puts it back after.
 */

const fs = require('fs');
const path = require('path');
const { gitFolders } = require('./osSandbox');

const PROGRAM = /^(core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand|attributesfile|worktree)|sequence\.editor|pager\..+|alias\..+|include\.path|includeif\..+|credential(\..+)?\.helper|filter\..+\.(clean|smudge|process)|diff\.external|diff\..+\.(command|textconv)|merge\..+\.driver|(diff|merge)tool\..+\.(cmd|path)|gpg\.(.+\.)?program|gpg\.ssh\.defaultkeycommand|remote\..+\.(uploadpack|receivepack|vcs|proxy)|ssh\.variant|uploadpack\.packobjectshook|url\..+\.(insteadof|pushinsteadof)|interactive\.difffilter|browser\..+\.(cmd|path)|man\..+\.(cmd|path)|trailer\..+\.(command|cmd)|submodule\..+\.update|instaweb\..+|sendemail\..+|guitool\..+\.cmd|protocol\..*allow)$/i;

/** The settings of a git config that name a program or another file: "name=value". */
function programs(text) {
  const out = [];
  let section = '';
  const lines = String(text || '').replace(/\\\r?\n/g, '').split(/\r?\n/);
  for (let line of lines) {
    const head = /^\s*\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (head) { section = head[1] + (head[2] === undefined ? '' : '.' + head[2]); line = line.slice(head[0].length); }
    const set = /^\s*([A-Za-z][\w-]*)\s*(?:=\s*(.*?))?\s*$/.exec(line);
    if (!set) continue;
    const name = section + '.' + set[1];
    if (!PROGRAM.test(name)) continue;
    // husky, which `npm install` sets up: its folder is part of the project.
    if (/^core\.hookspath$/i.test(name) && /^"?\.husky(\/_)?"?$/.test(set[2] || '')) continue;
    if (/^protocol\.|^submodule\..*\.update$/i.test(name) && !/always|!/.test(set[2] || '')) continue;
    out.push(name.toLowerCase() + '=' + (set[2] === undefined ? '' : set[2]));
  }
  return out;
}

const read = (file) => { try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null; } catch (_) { return null; } };

/**
 * @param {string} dir  where the command starts
 * @returns {() => string[]}  after the command: puts back what it may not change, and says what that was
 */
function guard(dir) {
  const files = [];
  for (const git of gitFolders(dir)) for (const name of ['config', 'config.worktree']) {
    const file = path.join(git, name);
    files.push({ file, text: read(file) });
  }
  return () => {
    const back = [];
    for (const { file, text } of files) {
      const now = read(file);
      if (now === text || (now === null && text === null)) continue;
      const had = programs(text);
      const added = programs(now).filter((line) => !had.includes(line));
      if (!added.length) continue;
      try {
        // Not through a link that the command may have left there.
        fs.rmSync(file, { force: true });
        if (text !== null) fs.writeFileSync(file, text, { flag: 'wx' });
        back.push(...added.map((line) => line.split('=')[0]));
      } catch (_) { /* gone with its folder */ }
    }
    return [...new Set(back)];
  };
}

module.exports = { guard, programs };
