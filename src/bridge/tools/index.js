'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Built-in agent tools. A command whose first word is `llm2shell` is handled
 * here instead of in the shell, so the model uses them through the same code
 * block it uses for commands:
 *
 *   llm2shell help
 *   llm2shell windows
 *   llm2shell screenshot [process name or window title]
 *   llm2shell attach <path> [<path> ...]
 *   llm2shell mcp [<server> [<tool> [<json arguments>]]]
 *
 * Results have the same shape as CommandExecutor results, plus an optional
 * `attachments` list of { name, type, size, data (base64) } that the extension
 * attaches to the chat next to the Markdown report.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Screenshots } = require('./screenshot');
const { McpHub } = require('./mcp');
const { privatePlaces } = require('../privatePlaces');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_FILES = 10;

const TOOL_RE = /^\s*llm2shell(?=\s|$)/i;

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif', svg: 'image/svg+xml',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', avi: 'video/x-msvideo', mkv: 'video/x-matroska',
  md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html', json: 'application/json',
  zip: 'application/zip'
};
// Source and plain-text files go up as text/plain, which chat uploaders accept.
const TEXT_EXTENSIONS = new Set([
  'txt', 'log', 'ini', 'cfg', 'conf', 'toml', 'yaml', 'yml', 'xml', 'env', 'properties',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'py', 'rb', 'php', 'java', 'kt', 'swift',
  'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd',
  'sql', 'r', 'lua', 'pl', 'dart', 'vue', 'svelte', 'gradle', 'dockerfile', 'makefile', 'tsv'
]);

const HELP = [
  'LLM2Shell tools. Put one on its own in a code block; they run on the computer with the browser.',
  '',
  '  llm2shell windows                     List open application windows.',
  '  llm2shell screenshot                  Capture the whole screen and attach it as a PNG.',
  '  llm2shell screenshot <app or title>   Capture one window, e.g. `llm2shell screenshot notepad`.',
  '  llm2shell attach <path> [<path> ...]  Attach files (images, PDF, documents, code) to the result.',
  '  llm2shell show <path> [<path> ...]    Show files to the user in the LLM2Shell desktop app.',
  '  llm2shell start <command>             Run an app that keeps running (server, game, GUI, watcher) in the background;',
  '                                        its output comes back when it stops.',
  '  llm2shell stop <number>               Stop a background app started with llm2shell start.',
  '  llm2shell mcp                         List the configured MCP servers and their tools.',
  '  llm2shell mcp <server>                Show each tool of one server with its input schema.',
  '  llm2shell mcp <server> <tool> <json>  Call a tool, e.g. llm2shell mcp files read_file {"path":"a.txt"}'
].join('\n');

function mimeFor(name) {
  const ext = path.extname(name).slice(1).toLowerCase() || path.basename(name).toLowerCase();
  if (MIME[ext]) return MIME[ext];
  if (TEXT_EXTENSIONS.has(ext)) return 'text/plain';
  return 'application/octet-stream';
}

function extensionFor(type) {
  for (const [ext, mime] of Object.entries(MIME)) if (mime === type) return ext;
  if (/^text\//.test(type)) return 'txt';
  return 'bin';
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function safeName(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'file';
}

// Split arguments the way a shell user expects: whitespace separated, with
// '...' or "..." grouping. Backslashes are literal so Windows paths survive.
function splitArgs(text) {
  const args = [];
  let current = '';
  let quote = null;
  let started = false;
  for (const ch of String(text)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) { args.push(current); current = ''; started = false; }
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) throw new Error('An argument has an unclosed ' + quote + ' quote.');
  if (started) args.push(current);
  return args;
}

function result(stdout, extra = {}) {
  return { exitCode: 0, stdout: stdout.endsWith('\n') ? stdout : stdout + '\n', stderr: '', timedOut: false, ...extra };
}

function failure(message, exitCode = 1) {
  return { exitCode, stdout: '', stderr: message.endsWith('\n') ? message : message + '\n', timedOut: false };
}

// "name(path: string, recursive?: boolean)" from a JSON schema.
function signature(tool) {
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const params = Object.keys(props).map((key) => {
    const p = props[key] || {};
    let type = p.type || (p.enum ? 'enum' : p.anyOf ? 'any' : 'value');
    if (Array.isArray(type)) type = type.join('|');
    if (type === 'array' && p.items && p.items.type) type = p.items.type + '[]';
    return key + (required.has(key) ? '' : '?') + ': ' + type;
  });
  return tool.name + '(' + params.join(', ') + ')';
}

// The file itself, wherever a link to it lies.
function isPrivate(file) {
  const fold = (at) => (process.platform === 'linux' ? at : at.toLowerCase());
  const real = (at) => { try { return fs.realpathSync.native(at); } catch (_) { return at; } };
  const at = [fold(file), fold(real(file))];
  return privatePlaces().flatMap((dir) => [fold(dir), fold(real(dir))]).some((dir) => at.some((name) => name === dir || name.startsWith(dir + path.sep)));
}

function firstSentence(text, max = 180) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const end = s.search(/[.!?](\s|$)/);
  const cut = end > 0 ? s.slice(0, end + 1) : s;
  return cut.length > max ? cut.slice(0, max - 1) + '…' : cut;
}

class LocalTools {
  /**
   * @param {object} [options]
   * @param {string} [options.mcpConfigPath] the mcpServers JSON file
   * @param {object} [options.screenshots] a Screenshots instance (tests inject one)
   * @param {object} [options.mcp] an McpHub instance (tests inject one)
   */
  constructor(options = {}) {
    this.screenshots = options.screenshots || new Screenshots();
    this.mcp = options.mcp || new McpHub({ configPath: options.mcpConfigPath });
    this.mcpConfigPath = options.mcpConfigPath || (this.mcp && this.mcp.configPath) || 'mcp.json';
    this.counter = 0;
  }

  static isToolCommand(command) {
    return TOOL_RE.test(String(command || ''));
  }

  /**
   * @param {string} command starting with `llm2shell`
   * @param {{cwd?: string, onData?: Function}} [context]
   */
  async run(command, context = {}) {
    const rest = String(command).replace(TOOL_RE, '').trim();
    const sub = (rest.match(/^\S+/) || [''])[0].toLowerCase();
    const argText = rest.slice(sub.length).trim();
    let res;
    try {
      if (!sub || sub === 'help' || sub === '--help' || sub === '-h') res = result(HELP);
      else if (sub === 'windows') res = await this.windows();
      else if (sub === 'screenshot') res = await this.screenshot(splitArgs(argText).join(' '));
      else if (sub === 'attach') res = this.attach(splitArgs(argText), context.cwd, context.boxed);
      else if (sub === 'show') res = this.show(splitArgs(argText), context.cwd, context.boxed);
      else if (sub === 'mcp') res = await this.mcpCommand(argText);
      else res = failure(`Unknown LLM2Shell tool "${sub}".\n\n${HELP}`, 2);
    } catch (error) {
      res = failure(error.message);
    }
    if (context.onData) {
      if (res.stdout) context.onData(res.stdout, 'stdout');
      if (res.stderr) context.onData(res.stderr, 'stderr');
      for (const file of res.attachments || []) {
        context.onData(`[attachment] ${file.name} (${formatBytes(file.size)})\n`, 'stdout');
      }
      for (const file of res.show || []) {
        context.onData(`[shown in app] ${file.name} (${formatBytes(file.size)})\n`, 'stdout');
      }
    }
    return res;
  }

  async windows() {
    const windows = await this.screenshots.listWindows();
    if (!windows.length) return result('No application windows are open.');
    const lines = windows.map((w) => `- ${w.process || '?'} (pid ${w.pid}): ${w.title}` +
      (w.minimized ? ' [minimized]' : w.width ? ` [${w.width}x${w.height}]` : ''));
    return result('Open windows, front to back:\n' + lines.join('\n') +
      '\n\nCapture one with `llm2shell screenshot <process name or part of the title>`.');
  }

  async screenshot(target) {
    let shot;
    try {
      shot = await this.screenshots.capture(target);
    } catch (error) {
      const list = error.windows && error.windows.length ? '\nOpen windows:\n- ' + error.windows.join('\n- ') : '';
      return failure(error.message + list);
    }
    const { info, png } = shot;
    const label = info.scope === 'window' ? safeName(info.process || target) : 'screen';
    const name = `screenshot-${label}-${++this.counter}.png`;
    const size = info.width ? ` at ${info.width}x${info.height}` : '';
    let text;
    if (info.scope === 'window') {
      text = `Captured the window "${info.title}" (${info.process}, pid ${info.pid})${size} as ${name}.`;
      if (info.restored) text += ' It was minimized, so it was shown without focus for the capture and minimized again.';
      if (info.method === 'screen-region') text += ' The app does not draw off screen, so this is its area of the screen, which can include windows on top of it.';
    } else {
      text = `Captured the whole screen${size} as ${name}.`;
    }
    return result(text, {
      attachments: [{ name, type: 'image/png', size: png.length, data: png.toString('base64') }]
    });
  }

  // Read and check files for attach and show. Returns { files } or { error }.
  readFiles(paths, cwd, verb, boxed) {
    if (!paths.length) return { error: failure(`Name at least one file: llm2shell ${verb} <path> [<path> ...]`, 2) };
    if (paths.length > MAX_FILES) return { error: failure(`Use at most ${MAX_FILES} files at a time.`, 2) };
    const base = cwd || os.homedir();
    const files = [];
    let total = 0;
    for (const raw of paths) {
      const expanded = raw === '~' || /^~[\\/]/.test(raw) ? path.join(os.homedir(), raw.slice(1)) : raw;
      const full = path.resolve(base, expanded);
      let stat;
      try { stat = fs.statSync(full); } catch (_) { return { error: failure(`File not found: ${full}`) }; }
      if (!stat.isFile()) return { error: failure(`Not a file: ${full}`) };
      if (boxed && isPrivate(full)) return { error: failure(`Not allowed: the sandbox is on, and ${full} is where your keys, passwords or sign-ins are. The user can attach it.`) };
      if (stat.size > MAX_FILE_BYTES) return { error: failure(`${full} is ${formatBytes(stat.size)}; the limit is ${formatBytes(MAX_FILE_BYTES)} per file.`) };
      total += stat.size;
      if (total > MAX_TOTAL_BYTES) return { error: failure(`These files total more than ${formatBytes(MAX_TOTAL_BYTES)}. Use fewer at a time.`) };
      const data = fs.readFileSync(full);
      const name = path.basename(full);
      files.push({ name, type: mimeFor(name), size: data.length, data: data.toString('base64'), source: full });
    }
    return { files };
  }

  attach(paths, cwd, boxed) {
    const { files, error } = this.readFiles(paths, cwd, 'attach', boxed);
    if (error) return error;
    const lines = files.map((f) => `- ${f.name} (${formatBytes(f.size)}, ${f.type}) from ${f.source}`);
    const attachments = files.map(({ source, ...file }) => file);
    return result('Attached:\n' + lines.join('\n'), { attachments });
  }

  // Files for the user, not the model: the desktop app shows them as a
  // message from Gemini. The bridge saves them to the media folder.
  show(paths, cwd, boxed) {
    const { files, error } = this.readFiles(paths, cwd, 'show', boxed);
    if (error) return error;
    const lines = files.map((f) => `- ${f.name} (${formatBytes(f.size)})`);
    return result('Shown to the user in the LLM2Shell app:\n' + lines.join('\n'), { show: files });
  }

  // ------------------------------------------------------------------ MCP
  async mcpCommand(argText) {
    const match = argText.match(/^(\S+)?(?:\s+(\S+))?([\s\S]*)$/);
    const serverName = match[1] ? splitArgs(match[1])[0] : '';
    const toolName = match[2] ? splitArgs(match[2])[0] : '';
    if (!serverName) return this.mcpOverview();
    if (!toolName) return this.mcpServerDetail(serverName);
    return this.mcpCall(serverName, toolName, match[3].trim());
  }

  noServersMessage() {
    return `No MCP servers are configured. Add them to ${this.mcpConfigPath} ` +
      '(same "mcpServers" format as Claude Desktop; see bridge/mcp.example.json). The file is read on each use.';
  }

  async mcpOverview() {
    const { names } = this.mcp.serverNames();
    if (!names.length) return result(this.noServersMessage());
    const sections = await Promise.all(names.map(async (name) => {
      try {
        const server = this.mcp.get(name);
        const tools = await server.listTools();
        const lines = tools.map((t) => `- ${signature(t)}${t.description ? ' — ' + firstSentence(t.description) : ''}`);
        return `## ${name} (${server.kind}, ${tools.length} tool${tools.length === 1 ? '' : 's'})\n${lines.join('\n') || '(no tools)'}`;
      } catch (error) {
        return `## ${name}\nUnavailable: ${error.message}`;
      }
    }));
    return result('MCP servers. A trailing ? marks an optional argument. ' +
      'Run `llm2shell mcp <server>` for full schemas.\n\n' + sections.join('\n\n'));
  }

  async mcpServerDetail(name) {
    const server = this.mcp.get(name);
    const tools = await server.listTools();
    const parts = tools.map((t) => [
      `## ${t.name}`,
      t.description ? String(t.description).trim() : '',
      'Input schema:',
      JSON.stringify(t.inputSchema || {}, null, 2)
    ].filter(Boolean).join('\n'));
    return result(`MCP server "${name}" (${server.kind}), ${tools.length} tools.\n` +
      `Call one with: llm2shell mcp ${name} <tool> {"arg":"value"}\n\n` + parts.join('\n\n'));
  }

  async mcpCall(serverName, toolName, argText) {
    let json = argText;
    // Accept the JSON bare or wrapped in single quotes, as a shell user would.
    if (json.length > 1 && json.startsWith("'") && json.endsWith("'")) json = json.slice(1, -1);
    let args = {};
    if (json) {
      try {
        args = JSON.parse(json);
      } catch (error) {
        return failure(`The arguments are not valid JSON: ${error.message}\nUse: llm2shell mcp ${serverName} ${toolName} {"name":"value"}`, 2);
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) return failure('The arguments must be one JSON object.', 2);
    }
    const server = this.mcp.get(serverName);
    const reply = await server.callTool(toolName, args);
    return this.formatToolResult(serverName, toolName, reply || {});
  }

  formatToolResult(serverName, toolName, reply) {
    const texts = [];
    const attachments = [];
    const addFile = (data, type, hint) => {
      const buffer = Buffer.from(String(data || ''), 'base64');
      const name = `mcp-${safeName(serverName)}-${safeName(hint || toolName)}-${++this.counter}.${extensionFor(type || '')}`;
      attachments.push({ name, type: type || 'application/octet-stream', size: buffer.length, data: buffer.toString('base64') });
      texts.push(`[${type || 'file'} attached as ${name}]`);
    };
    for (const item of reply.content || []) {
      if (!item) continue;
      if (item.type === 'text') texts.push(item.text);
      else if (item.type === 'image' || item.type === 'audio') addFile(item.data, item.mimeType, item.type);
      else if (item.type === 'resource' && item.resource) {
        const r = item.resource;
        if (typeof r.text === 'string') texts.push(`Resource ${r.uri || ''}:\n${r.text}`);
        else if (r.blob) addFile(r.blob, r.mimeType, path.basename(String(r.uri || 'resource')));
      } else if (item.type === 'resource_link') {
        texts.push(`Resource link: ${item.name || ''} ${item.uri || ''}`.trim());
      }
    }
    if (!texts.length && reply.structuredContent) texts.push(JSON.stringify(reply.structuredContent, null, 2));
    const body = texts.join('\n\n') || '(the tool returned no content)';
    if (reply.isError) return { ...failure(`MCP tool ${serverName}/${toolName} reported an error:\n${body}`), attachments };
    return result(body, attachments.length ? { attachments } : {});
  }

  close() {
    if (this.mcp) this.mcp.close();
  }
}

module.exports = LocalTools;
module.exports.splitArgs = splitArgs;
module.exports.mimeFor = mimeFor;
module.exports.HELP = HELP;
