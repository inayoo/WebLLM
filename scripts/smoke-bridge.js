'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Installer smoke test: connect to a running bridge, sign in with the token
 * from the given file, and run one command through it.
 * Exits 0 when it all works, 1 otherwise.
 *
 * Usage: node scripts/smoke-bridge.js <token file> [port]
 */

const fs = require('fs');
const WebSocket = require('ws');

const tokenFile = process.argv[2];
const port = Number(process.argv[3]) || 8765;

function fail(message) {
  console.error('smoke: ' + message);
  process.exit(1);
}

let token = '';
for (let i = 0; i < 50 && !token; i++) {
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (_) { /* not written yet */ }
  if (!token) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}
if (!token) fail('no token in ' + tokenFile);

const ws = new WebSocket('ws://127.0.0.1:' + port);
const timer = setTimeout(() => fail('timed out'), 30000);
ws.on('error', (error) => fail('cannot connect: ' + error.message));
// A plain client (not 'desktop') gets the run's result back directly.
ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, client: 'smoke-test' })));
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'auth.error') fail('token rejected');
  if (msg.type === 'hello.ok') {
    console.log('smoke: signed in to bridge ' + msg.version);
    ws.send(JSON.stringify({ type: 'run', reqId: 'smoke', command: 'echo webllm-ok', lang: 'powershell' }));
  }
  if (msg.reqId === 'smoke' && msg.type === 'result') {
    clearTimeout(timer);
    const out = String(msg.stdout || msg.output || '');
    if (msg.exitCode !== 0 && !/webllm-ok/.test(out)) fail('command failed: ' + JSON.stringify(msg).slice(0, 300));
    console.log('smoke: ran a command, exit ' + msg.exitCode);
    ws.close();
    process.exit(0);
  }
  if (msg.reqId === 'smoke' && msg.type === 'error') fail('bridge error: ' + msg.message);
});
