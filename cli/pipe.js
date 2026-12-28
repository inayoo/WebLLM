'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Where the `webllm` command and the app meet: a named pipe of this Windows
 * user (a socket file elsewhere). The installed app, a copy run from source
 * and webllm from npm have one each. Messages are JSON, one per line, both ways.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function pipePath({ packaged = false, standalone = false, home = os.homedir(), platform = process.platform } = {}) {
  // Of the one from npm (standalone.js), whose files can be elsewhere.
  const own = standalone ? process.env.WEBLLM_HOME || home : home;
  const id = crypto.createHash('sha1').update(own.toLowerCase() + '|' + (standalone ? 'npm' : packaged ? 'WebLLM' : 'LLM2Shell')).digest('hex').slice(0, 12);
  if (platform === 'win32') return '\\\\.\\pipe\\webllm-' + id;
  // In a folder of yours: in a shared one, somebody else could wait at the
  // name. An address of a socket cannot be long.
  const file = path.join(home, '.WebLLM', 'run', 'webllm-' + id + '.sock');
  return path.isAbsolute(home) && Buffer.byteLength(file) < 100 ? file : path.join(os.tmpdir(), 'webllm-' + id + '.sock');
}
// Before listening: its folder, and nothing left from a crash.
function preparePipe(at) {
  if (process.platform === 'win32') return;
  try { fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 }); } catch (_) { /* listening says so */ }
  try { fs.unlinkSync(at); } catch (_) { /* none left behind */ }
}

// Calls onMessage for every message that arrives on a socket.
function readMessages(socket, onMessage) {
  let rest = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      let msg = null;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      if (msg && typeof msg.type === 'string') onMessage(msg);
    }
  });
}
function writeMessage(socket, msg) {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(msg) + '\n');
}

module.exports = { pipePath, preparePipe, readMessages, writeMessage };
