'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A small MCP client for `llm2shell mcp`. It reads the same `mcpServers`
 * format as Claude Desktop and other MCP hosts:
 *
 *   { "mcpServers": {
 *       "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/work"] },
 *       "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." } } } }
 *
 * stdio servers are started on first use and kept running until the bridge
 * stops. HTTP servers use the Streamable HTTP transport (JSON or SSE replies).
 */

const cp = require('child_process');
const fs = require('fs');

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'llm2shell', version: '0.2.2' };
const START_TIMEOUT_MS = 90000; // `npx -y` may download the server first
const LIST_TIMEOUT_MS = 30000;
const CALL_TIMEOUT_MS = 120000;

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(what + ' timed out after ' + Math.round(ms / 1000) + 's.')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function rpcError(error) {
  const message = (error && error.message) || 'MCP error';
  return new Error(error && error.code != null ? `${message} (code ${error.code})` : message);
}

// cmd.exe quoting for one argument. Used only to start stdio servers on
// Windows, where `npx` and friends are .cmd scripts that need a shell.
function quoteWindowsArg(arg) {
  const s = String(arg);
  if (s && !/[\s"&|<>^()%!,;=]/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

// ------------------------------------------------------------------ stdio
class StdioConnection {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderrTail = '';
    this.child = null;
    this.exited = false;
  }

  start() {
    const { command, args = [], env = {}, cwd } = this.config;
    const options = {
      cwd: cwd || undefined,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    };
    if (process.platform === 'win32') {
      const line = [command, ...args].map(quoteWindowsArg).join(' ');
      this.child = cp.spawn(line, { ...options, shell: true });
    } else {
      this.child = cp.spawn(command, args, options);
    }
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    const fail = (reason) => {
      if (this.exited) return;
      this.exited = true;
      const tail = this.stderrTail.trim();
      const error = new Error(reason + (tail ? '\n' + tail : ''));
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
    };
    this.child.on('error', (error) => fail('Could not start the server: ' + error.message));
    this.child.on('exit', (code) => fail('The server exited' + (code != null ? ' with code ' + code : '') + '.'));
    this.child.stdin.on('error', () => {});
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch (_) { continue; } // servers may log to stdout
      this.onMessage(message);
    }
  }

  onMessage(message) {
    if (message.id != null && message.method) {
      // A request from the server. Answer the ones a minimal client can.
      if (message.method === 'ping') this.write({ jsonrpc: '2.0', id: message.id, result: {} });
      else if (message.method === 'roots/list') this.write({ jsonrpc: '2.0', id: message.id, result: { roots: [] } });
      else this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported by LLM2Shell' } });
      return;
    }
    if (message.id == null) return; // notifications (logging, progress, list_changed)
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(rpcError(message.error));
    else waiter.resolve(message.result);
  }

  write(message) {
    if (this.exited) return;
    try { this.child.stdin.write(JSON.stringify(message) + '\n'); } catch (_) { /* exited */ }
  }

  request(method, params) {
    if (this.exited) return Promise.reject(new Error('The server is not running.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
    return Promise.resolve();
  }

  close() {
    if (!this.child || this.exited) return;
    this.exited = true;
    for (const { reject } of this.pending.values()) reject(new Error('The bridge stopped the server.'));
    this.pending.clear();
    try { this.child.stdin.end(); } catch (_) {}
    if (process.platform === 'win32' && this.child.pid) {
      // The shell wrapper's children (node, python) need the whole tree.
      try { cp.spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) {}
    } else {
      try { this.child.kill(); } catch (_) {}
    }
  }
}

// ------------------------------------------------------------------- HTTP
class HttpConnection {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.nextId = 1;
    this.sessionId = null;
    this.protocolVersion = null;
  }

  start() {}

  headers() {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.config.headers || {})
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    return headers;
  }

  async post(body, wantId) {
    const res = await fetch(this.config.url, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) });
    const sessionId = res.headers.get('mcp-session-id');
    if (sessionId) this.sessionId = sessionId;
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 500);
      throw new Error(`HTTP ${res.status} ${res.statusText}${text ? ': ' + text : ''}`);
    }
    if (wantId == null) return null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('text/event-stream')) return this.readEvents(res, wantId);
    const payload = await res.json();
    const messages = Array.isArray(payload) ? payload : [payload];
    const match = messages.find((m) => m && m.id === wantId);
    if (!match) throw new Error('The server did not answer the request.');
    return match;
  }

  async readEvents(res, wantId) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const event = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
          if (!data) continue;
          let message;
          try { message = JSON.parse(data); } catch (_) { continue; }
          if (message && message.id === wantId && !message.method) return message;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    throw new Error('The server closed the stream without answering.');
  }

  async request(method, params) {
    const id = this.nextId++;
    const message = await this.post({ jsonrpc: '2.0', id, method, params }, id);
    if (message.error) throw rpcError(message.error);
    return message.result;
  }

  async notify(method, params) {
    await this.post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, null);
  }

  close() {
    if (!this.sessionId) return;
    fetch(this.config.url, { method: 'DELETE', headers: this.headers() }).catch(() => {});
    this.sessionId = null;
  }
}

// ---------------------------------------------------------------- clients
class McpServer {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.kind = config.url ? 'http' : 'stdio';
    this.connection = config.url ? new HttpConnection(name, config) : new StdioConnection(name, config);
    this.ready = null;
    this.tools = null;
  }

  connect() {
    if (!this.ready) {
      this.ready = (async () => {
        this.connection.start();
        const init = await withTimeout(this.connection.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO
        }), START_TIMEOUT_MS, `Starting MCP server "${this.name}"`);
        if (this.connection instanceof HttpConnection) this.connection.protocolVersion = init.protocolVersion || PROTOCOL_VERSION;
        await this.connection.notify('notifications/initialized');
        return init;
      })();
      this.ready.catch(() => { this.connection.close(); });
    }
    return this.ready;
  }

  get alive() {
    return !(this.connection instanceof StdioConnection && this.connection.exited);
  }

  async listTools() {
    await this.connect();
    const tools = [];
    let cursor;
    do {
      const page = await withTimeout(this.connection.request('tools/list', cursor ? { cursor } : {}),
        LIST_TIMEOUT_MS, `Listing tools of "${this.name}"`);
      tools.push(...(page.tools || []));
      cursor = page.nextCursor;
    } while (cursor);
    this.tools = tools;
    return tools;
  }

  async callTool(name, args) {
    await this.connect();
    return withTimeout(this.connection.request('tools/call', { name, arguments: args || {} }),
      CALL_TIMEOUT_MS, `MCP tool "${this.name}/${name}"`);
  }

  close() {
    this.connection.close();
  }
}

class McpHub {
  constructor({ configPath } = {}) {
    this.configPath = configPath;
    this.servers = new Map(); // name -> { key, server }
  }

  readConfig() {
    if (!this.configPath || !fs.existsSync(this.configPath)) return null;
    let parsed;
    try {
      // Windows PowerShell and Notepad may save the file with a BOM.
      parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8').replace(/^﻿/, ''));
    } catch (error) {
      throw new Error(`Could not read ${this.configPath}: ${error.message}`);
    }
    const servers = parsed && (parsed.mcpServers || parsed.servers);
    if (!servers || typeof servers !== 'object') throw new Error(`${this.configPath} has no "mcpServers" object.`);
    return servers;
  }

  // The config is read on every use, so edits apply without a bridge
  // restart. A server whose entry changed, or that exited, is restarted.
  serverNames() {
    const config = this.readConfig() || {};
    const names = Object.keys(config).filter((name) => config[name] && config[name].disabled !== true);
    for (const [name, entry] of this.servers) {
      if (!names.includes(name)) { entry.server.close(); this.servers.delete(name); }
    }
    return { config, names };
  }

  get(name) {
    const { config, names } = this.serverNames();
    if (!names.includes(name)) {
      const error = new Error(names.length
        ? `No MCP server named "${name}". Configured: ${names.join(', ')}.`
        : 'No MCP servers are configured.');
      error.unknownServer = true;
      throw error;
    }
    const entry = config[name];
    if (!entry.url && !entry.command) throw new Error(`MCP server "${name}" needs a "command" or a "url".`);
    if (entry.type === 'sse') throw new Error(`MCP server "${name}" uses the old SSE transport, which LLM2Shell does not support.`);
    const key = JSON.stringify(entry);
    const existing = this.servers.get(name);
    if (existing && existing.key === key && existing.server.alive) return existing.server;
    if (existing) existing.server.close();
    const server = new McpServer(name, entry);
    this.servers.set(name, { key, server });
    return server;
  }

  close() {
    for (const { server } of this.servers.values()) server.close();
    this.servers.clear();
  }
}

module.exports = { McpHub, McpServer, quoteWindowsArg };
