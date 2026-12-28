'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Tries the installed `webllm` from npm: starts it, opens a chat in its hidden
 * browser and has a command run in a new folder. With Gemini, which answers
 * without a sign-in; nothing goes to DeepSeek. Exits 1 when it does not work.
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-try-')));
const work = path.join(root, 'work');
const home = path.join(root, 'home');
fs.mkdirSync(work);
const env = { ...process.env, WEBLLM_HOME: home, WEBLLM_CLI_SITE: 'gemini' };
const webllm = (args, input) => cp.spawnSync('webllm ' + args, { cwd: work, env, shell: true, encoding: 'utf8', input, timeout: 240000 });

function log(name) {
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'cli', name), 'utf8'); } catch (_) { return; }
  console.log('--- ' + name + '\n' + text.split('\n').filter((l) => !/Token/.test(l)).slice(-25).join('\n'));
}
function fail(why) {
  console.error('FAILED: ' + why);
  log('engine.log');
  log(path.join('profile', 'bridge.log'));
  process.exit(1);
}

if (webllm('-p hi').status !== 2) fail('commands were not refused in a folder that nobody allowed');
// The browser, the bridge, the extension and the page: `opened` needs them all.
const opened = webllm('--stream', '{"type":"open"}\n');
console.log(opened.stdout.trim());
if (!/"type":"opened"/.test(opened.stdout)) fail('no chat opened: ' + opened.stderr);
// A model can always decline, so more than once.
const file = path.join(work, 'hello.txt');
for (let tries = 0; tries < 3 && !fs.existsSync(file); tries++) {
  const told = webllm('-p --json --quiet --yes "Create a file hello.txt that holds the word hello, using one shell command. Then say done."');
  console.log(told.stdout.trim() || told.stderr.trim());
}
if (!fs.existsSync(file)) fail('no command ran');
console.log('webllm works here (' + process.platform + ', ' + process.arch + ').');
