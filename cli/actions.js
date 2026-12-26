'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What a command does, in the words you would use: which files it writes and
 * what changed in them, and what else it runs.
 */

const fs = require('fs');
const path = require('path');

const WRITES = /\b(Set-Content|Out-File|Add-Content)\b([^\n|;]*)/i;
const MAX_FILE = 1024 * 1024;

// The file a Set-Content, Out-File or Add-Content names, if it says it plainly.
function target(args) {
  const words = args.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  const flag = words.findIndex((w) => /^-(literalpath|path|filepath)$/i.test(w));
  let file = flag !== -1 ? words[flag + 1] || '' : '';
  for (let i = 0; !file && i < words.length; i++) {
    if (/^-(nonewline|force|append|passthru|noclobber)$/i.test(words[i])) continue;
    if (words[i].startsWith('-')) i++; else file = words[i];
  }
  file = file.replace(/^(["'])(.*)\1$/, '$2');
  return /[$`*?]/.test(file) ? '' : file;
}

/** The steps of a command: { verb: 'Write', file, text, append } or { verb: 'Run', text }. */
function steps(command) {
  // WebLLM's own word for a server or app that stopped.
  const ended = /^\[background app \d+ (exited|stopped)[^\]]*\] ([\s\S]*)$/.exec(command);
  if (ended) return [{ verb: ended[1] === 'exited' ? 'Ended' : 'Stopped', text: ended[2] }];
  const lines = String(command).split('\n');
  const out = [];
  const run = (line) => {
    const last = out[out.length - 1];
    if (last && last.verb === 'Run') last.text += '\n' + line; else if (line.trim()) out.push({ verb: 'Run', text: line });
  };
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*@(['"])\s*$/.exec(lines[i]);
    const end = open ? lines.findIndex((l, at) => at > i && l.startsWith(open[1] + '@')) : -1;
    if (end !== -1) {
      const how = /^['"]@\s*\|\s*(.*)$/.exec(lines[end]);
      const writes = how && WRITES.exec(how[1]);
      const file = writes && writes.index === 0 ? target(writes[2]) : '';
      if (file) {
        out.push({ verb: 'Write', file, text: lines.slice(i + 1, end).join('\n'), append: /^add/i.test(writes[1]) || /-append\b/i.test(writes[2]) });
        const more = how[1].slice(writes[0].length).replace(/^\s*;\s*/, '');
        if (more.trim()) run(more);
        i = end;
        continue;
      }
      for (; i < end; i++) run(lines[i]);
    }
    run(lines[i]);
  }
  for (const s of out) if (s.verb === 'Run') s.text = s.text.replace(/\s+$/, '');
  // "written" after files were written says nothing new.
  const told = out.some((s) => s.verb === 'Write') ? out.filter((s) => s.verb !== 'Run' || !s.text.split('\n').every((l) => /^\s*(?:(?:Write-Host|Write-Output|echo)\b[^;|]*|["'][^"']*["'])?\s*$/i.test(l))) : out;
  return told.length ? told : out;
}
// Files a command changes in place, such as (Get-Content a) -replace … | Set-Content a.
function changed(command) {
  const files = [];
  for (const s of steps(command)) {
    if (s.verb !== 'Run') continue; // written whole, or not run now
    for (const line of s.text.split(/[\n;]/)) {
      const m = WRITES.exec(line);
      const file = m && target(m[2]);
      if (file && !files.includes(file)) files.push(file);
    }
  }
  return files;
}

function read(file, cwd) {
  try {
    const at = path.resolve(cwd || '.', file);
    const size = fs.statSync(at).size;
    const data = size <= MAX_FILE ? fs.readFileSync(at) : null;
    return data && !data.includes(0) ? data.toString('utf8').replace(/^\ufeff/, '') : null;
  } catch (_) { return undefined; } // not there yet
}
const split = (text) => { const l = String(text).replace(/\r\n?/g, '\n').split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };

/** The lines that differ: { added, removed, lines: [{ sign, at, text }] }. */
function compare(before, after) {
  const a = split(before);
  const b = split(after);
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let tail = 0;
  while (tail < a.length - top && tail < b.length - top && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(top, a.length - tail);
  const y = b.slice(top, b.length - tail);
  const lines = [];
  const less = (i) => lines.push({ sign: '-', at: top + i + 1, text: x[i] });
  const more = (j) => lines.push({ sign: '+', at: top + j + 1, text: y[j] });
  let i = 0;
  let j = 0;
  if (x.length * y.length <= 4e6) {
    // The longest lines both have, in order; the rest changed.
    const w = y.length + 1;
    const len = new Uint32Array((x.length + 1) * w);
    for (let p = x.length - 1; p >= 0; p--) for (let q = y.length - 1; q >= 0; q--) len[p * w + q] = x[p] === y[q] ? len[(p + 1) * w + q + 1] + 1 : Math.max(len[(p + 1) * w + q], len[p * w + q + 1]);
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { i++; j++; } else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) less(i++); else more(j++);
    }
  }
  while (i < x.length) less(i++);
  while (j < y.length) more(j++);
  return { added: lines.filter((l) => l.sign === '+').length, removed: lines.filter((l) => l.sign === '-').length, lines };
}

/**
 * Looks at a command as it starts, while the files are still as they were.
 * @returns {{ steps: object[], after: () => object[] }} after(): the edits
 *   of files it changed in place, once it is done
 */
function follow(command, cwd) {
  const now = new Map();
  const list = steps(command).map((s) => {
    if (s.verb !== 'Write') return s;
    const before = now.has(s.file) ? now.get(s.file) : read(s.file, cwd);
    const text = s.append && before ? before.replace(/\n?$/, '\n') + s.text : s.text;
    now.set(s.file, text);
    if (typeof before !== 'string') return { verb: 'Write', file: s.file, added: split(s.text).length, removed: 0, lines: [] };
    return { verb: 'Edit', file: s.file, ...compare(before, text) };
  });
  const old = changed(command).filter((f) => !now.has(f)).map((f) => [f, read(f, cwd)]);
  return {
    steps: list,
    after: () => old.map(([file, before]) => {
      const text = read(file, cwd);
      if (typeof text !== 'string' || before === null || before === text) return null;
      return before === undefined ? { verb: 'Write', file, added: split(text).length, removed: 0, lines: [] } : { verb: 'Edit', file, ...compare(before, text) };
    }).filter(Boolean)
  };
}

module.exports = { steps, changed, compare, follow };
