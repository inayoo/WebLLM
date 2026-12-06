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

  // Where a reply starts repeating itself without end (the same chunk of 12
  // to 300 characters six or more times at its end), or -1.
  function repeatsFrom(text) {
    text = String(text || '');
    var tail = text.slice(-4000);
    var m = /([\s\S]{12,300}?)\1{5,}$/.exec(tail);
    // A ruler of one character (----, ====) is not a loop.
    var chars = {};
    m && m[1].replace(/\s/g, '').split('').forEach(function (c) { chars[c] = true; });
    if (!m || Object.keys(chars).length < 3) return -1;
    return text.length - tail.length + m.index + m[1].length; // keep the first one
  }

  // ---------------------------------------------------------------- tools
  // Agentic mode gives the model native tools. Each becomes one command for
  // the bridge, which runs it with the same safety net, sandbox and Terminal
  // panel as a shell block.
  function fn(name, description, properties, required) {
    return { type: 'function', function: { name: name, description: description,
      parameters: { type: 'object', properties: properties, required: required || [] } } };
  }
  var TOOLS = [
    fn('run_command', 'Run one complete Windows PowerShell 5.1 command on the user\'s computer, in a fresh non-interactive shell stopped after about 60 seconds. Returns the status, exit code, output and errors.',
      { command: { type: 'string', description: 'The command. Chain steps with ; (PowerShell 5.1 has no && or ||).' } }, ['command']),
    fn('start_app', 'Start something that keeps running (a dev or web server, an app, a watcher) in its own hidden terminal. Returns at once with its number; its output comes later, when it stops.',
      { command: { type: 'string', description: 'The command that starts it, for example npm run dev.' } }, ['command']),
    fn('stop_app', 'Stop a background app started with start_app. Its output then comes back.',
      { number: { type: 'integer', description: 'The number start_app gave.' } }, ['number']),
    fn('show_files', 'Show files to the user in the WebLLM app, under your reply. You only get a confirmation.',
      { paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths, or paths relative to the current folder.' } }, ['paths']),
    fn('mcp', 'Use the MCP servers the user set up. No server: lists them. Server only: shows its tools and their input. Server and tool: calls it.',
      { server: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object', description: 'The tool\'s input.' } })
  ];

  // The bridge command for a tool call: { command } or { error }.
  function toolCommand(name, argumentsJson) {
    var a;
    try { a = typeof argumentsJson === 'string' ? JSON.parse(argumentsJson || '{}') : (argumentsJson || {}); }
    catch (e) { return { error: 'The arguments of ' + name + ' are not valid JSON: ' + e.message }; }
    var text = function (v) { return typeof v === 'string' ? v.trim() : ''; };
    var quote = function (p) { return '"' + String(p).replace(/"/g, '') + '"'; };
    switch (name) {
      case 'run_command':
        return text(a.command) ? { command: text(a.command) } : { error: 'run_command needs a command.' };
      case 'start_app':
        return text(a.command) ? { command: 'llm2shell start ' + text(a.command) } : { error: 'start_app needs a command.' };
      case 'stop_app':
        return /^\d+$/.test(String(a.number)) ? { command: 'llm2shell stop ' + a.number } : { error: 'stop_app needs the app\'s number.' };
      case 'show_files': {
        var paths = (Array.isArray(a.paths) ? a.paths : [a.paths]).filter(function (p) { return typeof p === 'string' && p.trim(); });
        return paths.length ? { command: 'llm2shell show ' + paths.map(quote).join(' ') } : { error: 'show_files needs paths.' };
      }
      case 'mcp': {
        var cmd = 'llm2shell mcp';
        if (text(a.server)) cmd += ' ' + quote(text(a.server));
        if (text(a.server) && text(a.tool)) cmd += ' ' + quote(text(a.tool)) + ' ' + JSON.stringify(a.arguments && typeof a.arguments === 'object' ? a.arguments : {});
        return { command: cmd };
      }
      default:
        return { error: 'There is no tool named ' + name + '. Use run_command, start_app, stop_app, show_files or mcp.' };
    }
  }

  var api = { shellBlocks: shellBlocks, report: report, gb: gb, eta: eta, fit: fit, repeatsFrom: repeatsFrom, TOOLS: TOOLS, toolCommand: toolCommand };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebLLMLocal = api;
})(typeof window !== 'undefined' ? window : this);
