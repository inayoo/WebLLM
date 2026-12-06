/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Local AI, the parts that need no app state: the result report a local
 * chat's Agentic step sends back (the same Markdown the browser extension
 * sends), the shell block a reply holds, and sizes for people.
 */
(function (root) {
  'use strict';

  var SHELL = /^(bash|sh|shell|zsh|powershell|pwsh|ps1|cmd|bat|batch|console)$/i;

  // The fenced shell blocks in a reply: [{ lang, code }].
  function shellBlocks(markdown) {
    var out = [];
    var re = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g;
    var m;
    while ((m = re.exec(String(markdown || '')))) {
      if (SHELL.test(m[3])) out.push({ lang: m[3].toLowerCase(), code: m[4] });
    }
    return out;
  }

  function fence(text, lang) {
    var runs = String(text).match(/`{3,}/g) || [];
    var size = 3;
    for (var i = 0; i < runs.length; i++) size = Math.max(size, runs[i].length + 1);
    var f = new Array(size + 1).join('`');
    return f + (lang || '') + '\n' + String(text).replace(/\n+$/, '') + '\n' + f;
  }
  function cut(text, max) {
    text = String(text || '');
    return text.length > max ? { text: text.slice(0, max) + '\n[…]', cut: true } : { text: text, cut: false };
  }

  // The report for one command, as the extension writes it for browser chats.
  function report(rec) {
    var lines = ['### LLM2Shell result', ''];
    if (rec.multiple) {
      lines.push('Your reply had ' + rec.multiple + ' shell blocks; none ran.', '', '**Status:** not executed (more than one shell block)', '',
        'Put the whole step in one shell block (join commands with `;` or `&&`), wait for its result, then send the next step.');
      return lines.join('\n');
    }
    if (rec.held) {
      lines.push('**Status:** not executed (held by the safety net)', '', rec.held, '',
        'Avoid changing critical parts of the computer. If it is truly needed, say in plain text what it does and why, then wait.');
      return lines.join('\n');
    }
    var status = rec.sandbox ? 'not allowed (sandbox)' : rec.invalid ? 'not executed (malformed syntax)' : rec.timedOut ? 'timed out'
      : rec.exitCode === 0 ? 'success' : 'failed';
    lines.push('**Status:** ' + status + (rec.exitCode != null && !rec.invalid ? ' · **Exit code:** ' + rec.exitCode : ''));
    if (rec.command) lines.push('', '**Command**', fence(rec.command));
    var stdout = cut(rec.stdout, 10000);
    var stderr = cut(rec.stderr, 4000);
    if (stdout.text.trim()) lines.push('', '**Output**', fence(stdout.text, 'text'));
    if (stderr.text.trim()) lines.push('', rec.exitCode === 0 ? '**Other messages (stderr; the command succeeded)**' : '**Errors (stderr)**', fence(stderr.text, 'text'));
    if (!stdout.text.trim() && !stderr.text.trim() && !rec.invalid) lines.push('', '_The command printed no output._');
    var notes = [];
    if (stdout.cut || stderr.cut) notes.push('Output was truncated by LLM2Shell. Filter it (for example with Select-Object -First, or Select-String) to see more.');
    if (rec.timedOut) notes.push('The command was stopped after the time limit. Avoid interactive or long-running commands.');
    if (notes.length) lines.push('', '_' + notes.join(' ') + '_');
    return lines.join('\n');
  }

  function gb(bytes) { return (bytes / 1e9).toFixed(1) + ' GB'; }

  // "about 7 min left" from bytes done, total and bytes a second.
  function eta(done, total, rate) {
    if (!rate || rate <= 0 || done >= total) return '';
    var s = (total - done) / rate;
    if (s < 120) return 'under 2 min left';
    if (s < 3600) return 'about ' + Math.round(s / 60) + ' min left';
    var h = Math.floor(s / 3600);
    return 'about ' + h + ' h ' + Math.round((s - h * 3600) / 60) + ' min left';
  }

  // Keeps the newest messages that fit in max, always with the first (the
  // briefing). size(message) defaults to its characters.
  function fit(messages, max, size) {
    size = size || function (m) { return String(m.content || '').length; };
    var total = messages.length ? size(messages[0]) : 0;
    var keep = [];
    for (var i = messages.length - 1; i >= 1; i--) {
      total += size(messages[i]);
      if (total > max && keep.length) break;
      keep.unshift(messages[i]);
    }
    if (messages.length) keep.unshift(messages[0]);
    return keep;
  }

  var api = { shellBlocks: shellBlocks, report: report, gb: gb, eta: eta, fit: fit };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebLLMLocal = api;
})(typeof window !== 'undefined' ? window : this);
