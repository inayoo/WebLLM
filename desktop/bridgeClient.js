'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The desktop app's connection to the local LLM2Shell bridge. It reads the
 * bridge token from bridge/.token (or AWT_TOKEN), connects as a `desktop`
 * client, reconnects on its own, and turns relay requests into promises.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const DEFAULT_URL = 'ws://127.0.0.1:' + (parseInt(process.env.AWT_PORT, 10) || 8765);
const TOKEN_FILE = path.join(__dirname, '..', 'bridge', '.token');

function readToken(file = process.env.AWT_TOKEN_FILE || TOKEN_FILE) {
  if (process.env.AWT_TOKEN) return process.env.AWT_TOKEN;
  try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) { return ''; }
}

class BridgeClient extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {string} [options.url] bridge WebSocket URL
   * @param {() => string} [options.token] returns the token (read on every connect)
   * @param {number} [options.retryMs] delay before reconnecting
   */
  constructor(options = {}) {
    super();
    this.url = options.url || DEFAULT_URL;
    // Where the bridge may be listening, tried in turn: a connection that
    // never opens moves on to the next one.
    this.urls = options.urls || (() => [this.url]);
    this.attempt = 0;
    this.token = options.token || (() => readToken());
    this.retryMs = options.retryMs || 2000;
    this.ws = null;
    this.status = { state: 'connecting', message: '' };
    this.hello = null;
    this.pending = new Map(); // relayId -> { resolve, timer }
    this.stopped = false;
    this.retryTimer = null;
  }

  setStatus(state, message = '') {
    this.status = { state, message };
    this.emit('status', this.status);
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} }
    this.failPending('The app is closing.');
  }

  connect() {
    if (this.stopped) return;
    const token = this.token();
    if (!token) {
      this.setStatus('no-token', 'No bridge token yet. Start the bridge once so it creates bridge/.token.');
      this.retry();
      return;
    }
    let ws;
    const urls = this.urls().filter(Boolean);
    const url = urls.length ? urls[this.attempt % urls.length] : this.url;
    let opened = false;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      this.attempt++;
      this.setStatus('offline', error.message);
      this.retry();
      return;
    }
    this.ws = ws;
    this.connectedUrl = url;
    ws.on('open', () => { opened = true; ws.send(JSON.stringify({ type: 'hello', token, client: 'desktop' })); });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      this.onMessage(msg);
    });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.hello = null;
      this.failPending('The bridge disconnected.');
      if (!opened) this.attempt++;
      if (this.status.state !== 'auth') this.setStatus('offline', 'The bridge is not running.');
      // Nothing listening there: try the next address soon.
      const next = !opened && urls.length > 1 && this.attempt % urls.length !== 0;
      this.retry(code === 4002 ? this.retryMs * 3 : next ? 250 : this.retryMs);
    });
    ws.on('error', () => { /* close follows */ });
  }

  retry(ms = this.retryMs) {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), ms);
  }

  onMessage(msg) {
    if (msg.type === 'hello.ok') {
      this.hello = msg;
      this.setStatus('online', '');
    } else if (msg.type === 'auth.error') {
      this.setStatus('auth', 'The bridge rejected the token. Restart the desktop app after the bridge creates a new token.');
    } else if (msg.type === 'relay.reply') {
      const waiter = this.pending.get(msg.relayId);
      if (waiter) {
        this.pending.delete(msg.relayId);
        clearTimeout(waiter.timer);
        const { type, relayId, ...result } = msg;
        waiter.resolve(result);
      }
      return;
    }
    this.emit('message', msg);
  }

  failPending(message) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, message });
      this.pending.delete(id);
    }
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hello) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Send a tab.request or browser.request and wait for the extension's answer.
   * Always resolves with { ok, message?, ... }.
   */
  request(msg, timeoutMs = 30000) {
    const relayId = 'd_' + crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      if (!this.send({ ...msg, relayId })) {
        resolve({ ok: false, message: 'The bridge is not connected.' });
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(relayId);
        resolve({ ok: false, message: 'The browser did not answer in time.' });
      }, timeoutMs);
      this.pending.set(relayId, { resolve, timer });
    });
  }
}

module.exports = { BridgeClient, readToken, DEFAULT_URL };
