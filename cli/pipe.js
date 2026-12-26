'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Where the `webllm` command and the app meet: a named pipe of this Windows
 * user (a socket file elsewhere). The installed app and a copy run from
 * source have one each. Messages are JSON, one per line, both ways.
 */

const crypto = require('crypto');
const os = require('os');
const path = require('path');

function pipePath({ packaged = false, home = os.homedir(), platform = process.platform } = {}) {
  const id = crypto.createHash('sha1').update(home.toLowerCase() + '|' + (packaged ? 'WebLLM' : 'LLM2Shell')).digest('hex').slice(0, 12);
  return platform === 'win32' ? '\\\\.\\pipe\\webllm-' + id : path.join(os.tmpdir(), 'webllm-' + id + '.sock');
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

module.exports = { pipePath, readMessages, writeMessage };
