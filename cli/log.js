'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What went wrong, and what led to it: ~/.WebLLM/cli/webllm.log. The terminal,
 * the engine behind it, the updater and the app all write to it, a line at a
 * time, so that it is also there after a crash. `webllm log` shows it.
 *
 * It is for showing to others: no chats, and no tokens, addresses of chats or
 * email addresses. The one before it is webllm.log.1. Writing never fails a
 * program, and nothing is written until a program calls open().
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX = 1024 * 1024;
const LONG = 6000; // of one entry
const folder = () => path.join(process.env.WEBLLM_HOME || path.join(os.homedir(), '.WebLLM'), 'cli');
const file = () => path.join(folder(), 'webllm.log');

let who = '';
let last = '';
let again = 0;

function hide(text) {
  const home = os.homedir();
  return String(text)
    .split(home).join('~')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/(\b(?:https?|wss?):\/\/[^\s?#"')]+)[?#][^\s"')]*/g, '$1')
    .replace(/\b(token|password|secret|authorization|cookie)(["']?\s*[:=]\s*["']?)[^\s"',;]{5,}/gi, '$1$2<hidden>')
    .replace(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{30,}(?![\w-])/gi, '<id>')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
// What an error says, where it was, and what caused it.
function tell(error) {
  const parts = [];
  for (let e = error, n = 0; e && n < 4; e = e.cause, n++) {
    const more = ['code', 'errno', 'syscall', 'path'].filter((k) => e[k] != null && typeof e[k] !== 'object').map((k) => k + '=' + e[k]).join(' ');
    parts.push((n ? 'caused by ' : '') + (e.stack || (e.message ? (e.name || 'Error') + ': ' + e.message : String(e))) + (more ? '\n(' + more + ')' : ''));
  }
  return parts.join('\n');
}

/** A log that grew too long becomes the one before it. */
function trim(at, max = MAX) {
  try { if (fs.statSync(at).size > max) fs.renameSync(at, at + '.1'); } catch (_) { /* none yet, or another program just did */ }
}
function put(text) {
  const at = file();
  try {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    trim(at);
    fs.appendFileSync(at, text, { mode: 0o600 });
  } catch (_) { /* a full disk, or a folder that is not yours */ }
}

/**
 * @param {'info'|'warn'|'error'} level
 * @param {string} text
 * @param {any} [error]
 */
function write(level, text, error) {
  if (!who) return;
  try {
    let entry = hide(text + (error ? '\n' + tell(error) : ''));
    if (entry.length > LONG) entry = entry.slice(0, LONG) + ' …';
    entry = level.toUpperCase().padEnd(5) + ' ' + entry.trimEnd().replace(/\n/g, '\n    ');
    const start = new Date().toISOString() + ' ' + process.pid + ' ' + who + ' ';
    // The same over and over is said once, with how often.
    if (entry === last) { again += 1; if (again % 100) return; }
    const before = again ? start + 'INFO  the line before, ' + again + ' more times\n' : '';
    if (entry !== last) { again = 0; last = entry; }
    put(before + start + entry + '\n');
  } catch (_) { /* never the reason that something fails */ }
}

const info = (text) => write('info', text);
const warn = (text, error) => write('warn', text, error);
const error = (text, why) => write('error', text, why);

/** This program writes from now on. Errors that nothing caught are in it too. */
function open(name) {
  if (!who) {
    process.on('uncaughtExceptionMonitor', (why, origin) => error('stopped by an error that nothing caught (' + origin + ')', why));
    process.on('exit', (code) => { if (again) { const n = again; again = 0; put(new Date().toISOString() + ' ' + process.pid + ' ' + who + ' INFO  the line before, ' + n + ' more times\n'); } if (code) write('warn', 'ends with exit code ' + code); });
  }
  who = name;
}

/** The end of the log, with the one before it when it is new. */
function read(lines = 200) {
  const text = [file() + '.1', file()].map((at) => { try { return fs.readFileSync(at, 'utf8'); } catch (_) { return ''; } }).join('');
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

module.exports = { open, info, warn, error, write, read, trim, hide, file };
