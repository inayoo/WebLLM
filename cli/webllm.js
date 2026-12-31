#!/usr/bin/env node
'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * `webllm`: DeepSeek in a terminal, working in the current folder. It uses
 * the WebLLM app (cli/client.js starts it out of sight when it is not open).
 * bin/webllm.cmd runs this file.
 */

// Windows looks for a program in the current folder first. That folder is
// somebody's project: a git.exe in it must not run in place of yours.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const fs = require('fs');
const os = require('os');
const path = require('path');
const tty = require('tty');
const { styles, clean } = require('./text');
const { OLD, connect, trusted, trust } = require('./client');
const { readFiles } = require('./files');
const log = require('./log');
const { docs } = require('./commands');
const { stream } = require('./stream');
const { hasScreen } = require('./standalone');
const { Tui } = require('./tui');
const updates = require('./update');

const VERSION = require('../package.json').version;
const USAGE = `WebLLM ${VERSION}: DeepSeek in your terminal, working in the current folder.

  webllm                     start a chat
  webllm "fix the tests"     start with a task
  webllm -c                  go on with the last chat in this folder
  webllm -r                  pick an earlier chat
  webllm -p "..."            print the answer and exit (also in a pipe)
  webllm login               sign in to DeepSeek
  webllm logout              sign out, to use another account
  webllm update              get the newest version now
  webllm log                 what went wrong, for when something does not work
  webllm docs                the guide: known issues, and how agents use this
  webllm --stream            for programs: build your own harness on DeepSeek
  webllm docs api            how: the harness API, and the one for a phone app

  -p, --print                answer on stdout, then exit
      --json                 with -p: one JSON object with the answer
  -q, --quiet                with -p: no notes on stderr
  -c, --continue             the last chat in this folder
  -r, --resume               choose from the earlier chats
  -f, --file <path>          send a file along (can be repeated)
      --no-think             DeepThink off; it is on by default
      --no-search            web search off; it is on by default
  -C, --cd <folder>          work in this folder
  -y, --yes                  allow commands in this folder without asking
  -h, --help   -v, --version

DeepSeek runs commands by itself and can write only inside the folder, unless
the sandbox is off in WebLLM. When DeepSeek wants you to sign in or to confirm
you are human, a small window opens.
`;
const NOTES = `webllm ${VERSION}: DeepSeek works on this now. It can take many minutes: wait, do not start it again.
- The answer is on stdout. Check the work yourself: DeepSeek can say that something works when it does not.
- A sign-in or a check that you are human opens a window here. Only the person at this computer can do that.
- A command is stopped after 60 seconds. webllm -p -c goes on with this chat.
- Known issues, exit codes and JSON: webllm docs. --quiet hides these notes.`;

function parseArgs(argv) {
  const o = { words: [], files: [], print: false, json: false, resume: null, yes: false, cwd: '' };
  const args = argv.slice();
  const value = (flag) => { if (!args.length) throw new Error(flag + ' needs a value.'); return args.shift(); };
  while (args.length) {
    let arg = args.shift();
    if (arg === '--') { o.words.push(...args); break; }
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(arg);
    if (eq) { arg = eq[1]; args.unshift(eq[2]); }
    switch (arg) {
      case '-p': case '--print': o.print = true; break;
      case '--json': o.json = o.print = true; break;
      case '--stream': o.stream = true; break;
      case '-q': case '--quiet': o.quiet = true; break;
      case '-c': case '--continue': o.resume = 'last'; break;
      case '-r': case '--resume': o.resume = 'pick'; break;
      case '-f': case '--file': o.files.push(value(arg)); break;
      case '--think': o.think = true; break;
      case '--no-think': o.think = false; break;
      case '--search': o.search = true; break;
      case '--no-search': o.search = false; break;
      case '-C': case '--cd': o.cwd = value(arg); break;
      case '-y': case '--yes': o.yes = true; break;
      case '-h': case '--help': o.help = true; break;
      case '-v': case '-V': case '--version': o.version = true; break;
      default:
        if (/^-./.test(arg)) throw new Error('There is no option ' + arg + '. See webllm --help.');
        o.words.push(arg);
    }
  }
  if (o.words.length === 1 && /^(login|logout|help|version|update|docs|logs?)$/i.test(o.words[0])) { o[o.words[0].toLowerCase().replace('logs', 'log')] = true; o.words = []; }
  const page = /^docs (api|harness|phone)$/i.exec(o.words.join(' '));
  if (page) { o.docs = page[1].toLowerCase(); o.words = []; }
  o.prompt = o.words.join(' ').trim();
  return o;
}

// The app's program is a window program: Windows gives it no console input
// as stdin, so the keyboard is opened by name.
function keyboard() {
  if (process.stdin && process.stdin.isTTY) return process.stdin;
  if (process.platform !== 'win32' || !process.stdout.isTTY) return null;
  try {
    const fd = fs.openSync('\\\\.\\CONIN$', 'r+');
    return tty.isatty(fd) ? new tty.ReadStream(fd) : null;
  } catch (_) {
    return null;
  }
}
// Without process.stdin, which the app's program does not always get right.
// Node does, and Linux does not let the same input be opened twice. A terminal
// works too, for trying it by hand.
const NODE = !process.versions.electron;
// Node says on Windows that nothing is a pipe, but its number tells.
const isPipe = (kind) => kind.isFIFO() || kind.isSocket() || (kind.mode & 0o170000) === 0o010000;
function stdin() {
  if (NODE) return process.stdin;
  let kind = null;
  try { kind = fs.fstatSync(0); } catch (_) { /* none */ }
  if (kind && kind.isFile()) return fs.createReadStream(null, { fd: 0 });
  if (kind && isPipe(kind)) return new (require('net').Socket)({ fd: 0, readable: true, writable: false });
  return keyboard() || process.stdin;
}
// What is piped in. Some programs leave an open pipe that never says
// anything: with a task given, that is not waited for.
function piped(patient) {
  let kind;
  try { kind = fs.fstatSync(0); } catch (_) { return Promise.resolve(''); }
  if (!kind.isFile() && !isPipe(kind)) return Promise.resolve('');
  return new Promise((resolve) => {
    const input = NODE ? process.stdin : kind.isFile() ? fs.createReadStream(null, { fd: 0 }) : new (require('net').Socket)({ fd: 0, readable: true, writable: false });
    const chunks = [];
    let timer = null;
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8').replace(/^\ufeff/, '')); };
    if (!patient) timer = setTimeout(() => { input.destroy(); done(); }, 3000);
    input.on('data', (chunk) => { clearTimeout(timer); chunks.push(chunk); });
    input.on('end', done);
    input.on('error', done);
  });
}

function look(stream) {
  const color = process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== '0' : Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
  return styles({ color, truecolor: process.platform === 'win32' || /truecolor|24bit/i.test(process.env.COLORTERM || '') });
}

const MOVED = 'This DeepSeek account does not have that chat. It goes on in a new one, with what was saved of it.';
// One answer on stdout; what happens meanwhile on stderr, when you watch.
// Of a download, each tenth.
function steps(say) {
  let last = -10;
  return (percent) => { if (percent >= last + 10) { last = percent - (percent % 10); say(last); } };
}
const fetching = (percent) => 'Getting the browser that webllm needs, once: ' + percent + '%';
async function print(o, cwd) {
  const err = process.stderr;
  const st = look(err);
  const say = (text) => { err.write(text + '\n'); };
  const watch = Boolean(err.isTTY);
  // Nobody watches: another program or an agent runs this.
  if (!watch && !o.quiet) say(NOTES);
  const connection = await connect({ onStart: () => { if (watch) say(st.dim('Starting WebLLM…')); }, onFetch: steps((percent) => { if (!o.quiet) say(st.dim(fetching(percent))); }) });
  if (connection.old && !o.quiet) say(st.dim(OLD));
  const commands = [];
  let running = null;
  let halted = false;
  const result = await new Promise((resolve) => {
    process.on('SIGINT', () => {
      if (halted) { resolve({ ok: false, stopped: true, message: 'Stopped.' }); return; }
      halted = true;
      connection.send({ type: 'stop' });
      setTimeout(() => resolve({ ok: false, stopped: true, message: 'Stopped.' }), 6000);
    });
    connection.on('close', () => { log.error('WebLLM closed during the task'); resolve({ ok: false, message: 'WebLLM closed. The log: ' + log.file() }); });
    connection.on('message', (msg) => {
      switch (msg.type) {
        case 'need': if (msg.need) say(msg.title + ' in the small window that opened. The task goes on after that.'); break;
        case 'opened':
          if (msg.moved && !o.quiet) say(MOVED);
          connection.send({ type: 'send', text: o.prompt, files: o.attached });
          break;
        case 'moved': if (!o.quiet) say(MOVED); break;
        case 'run': running = { command: msg.command, exitCode: null }; commands.push(running); if (watch) say(st.dim('$ ' + clean(msg.command).split('\n')[0])); break;
        case 'ran': if (running) { running.exitCode = msg.exitCode; running.blocked = msg.blocked || undefined; } if (watch && msg.exitCode !== 0) say(st.red('  exit ' + msg.exitCode)); break;
        case 'held': resolve({ ok: false, text: '', message: 'WebLLM held a command because it would ' + msg.reason + ':\n' + msg.command + '\nRun webllm -c to decide about it.' }); break;
        case 'notice': if (watch) say(st.dim(msg.text)); break;
        case 'done': resolve(msg); break;
        case 'error': resolve({ ok: false, message: msg.message }); break;
        default: break;
      }
    });
    connection.send({ type: 'open', cwd, agentic: true, resume: o.resume === 'last' ? 'last' : null, think: o.think, search: o.search });
  });
  const text = result.text || '';
  if (o.json) {
    process.stdout.write(JSON.stringify({ ok: result.ok, answer: text, error: result.ok ? undefined : result.message, commands, seconds: Math.round((result.ms || 0) / 1000) }) + '\n');
  } else {
    if (text) process.stdout.write(text.replace(/\s*$/, '\n'));
    if (!result.ok) say(st.red(result.message));
  }
  connection.end();
  return result.ok ? 0 : result.stopped ? 130 : 1;
}

async function login() {
  const st = look(process.stdout);
  const connection = await connect({ onStart: () => console.log(st.dim('Starting WebLLM…')), onFetch: steps((percent) => console.log(st.dim(fetching(percent)))) });
  connection.send({ type: 'login' });
  const code = await new Promise((resolve) => {
    connection.on('close', () => { console.error('WebLLM closed.'); resolve(1); });
    connection.on('message', (msg) => {
      if (msg.type === 'need' && msg.need) console.log(msg.title + ' in the small window that opened.');
      if (msg.type === 'signedin') { console.log(st.green('You are signed in to DeepSeek.')); resolve(0); }
      if (msg.type === 'error') { console.error(msg.code === 'need' && hasScreen() ? 'Not signed in.' : msg.message); resolve(1); }
    });
  });
  connection.end();
  return code;
}

async function logout() {
  const st = look(process.stdout);
  const connection = await connect({ onStart: () => console.log(st.dim('Starting WebLLM…')), onFetch: steps((percent) => console.log(st.dim(fetching(percent)))) });
  if (connection.old) { console.error(OLD); connection.end(); return 1; }
  connection.send({ type: 'logout' });
  let said;
  try { said = await connection.next('signedout', 'error'); } catch (error) { console.error(error.message); return 1; }
  connection.end();
  if (said.type === 'error') { console.error(said.message); return 1; }
  console.log('Signed out of DeepSeek. The next webllm asks you to sign in.');
  return 0;
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) { process.stdout.write(USAGE); return 0; }
  if (o.version) { console.log(VERSION); return 0; }
  if (o.docs) { process.stdout.write(docs(o.docs === true ? 'guide' : o.docs)); return 0; }
  if (o.log) {
    const text = log.read();
    if (process.stderr.isTTY) console.error(log.file() + '\n');
    console.log(text || 'Nothing yet.');
    return 0;
  }
  log.info('webllm ' + VERSION + ' starts (' + (o.update ? 'update' : o.login ? 'login' : o.logout ? 'logout' : o.stream ? '--stream' : o.print ? '-p' : 'terminal') + '), Node ' + process.versions.node + ', ' + process.platform + ' ' + os.release() + ' ' + process.arch + (process.env.TERM_PROGRAM ? ', ' + process.env.TERM_PROGRAM : ''));
  if (o.update) return updates.command();
  if (o.login) return login();
  if (o.logout) return logout();
  let cwd = path.resolve(o.cwd || '.');
  try { cwd = fs.realpathSync.native(cwd); if (!fs.statSync(cwd).isDirectory()) throw new Error(); } catch (_) { throw new Error('There is no folder ' + cwd + '.'); }
  if (o.stream) {
    if (o.prompt || o.files.length || o.resume || o.print) throw new Error('--stream takes what to do from stdin. See webllm docs harness.');
    if (o.yes) trust(cwd);
    return stream({ input: stdin(), output: process.stdout, connect: () => connect(), trusted, cwd, version: VERSION });
  }
  o.attached = readFiles(o.files.map((f) => path.resolve(f)));
  if (o.yes) trust(cwd);
  const keys = o.print ? null : keyboard();
  const extra = keys && process.stdin && process.stdin.isTTY ? '' : (await piped(!o.prompt && !keys)).trim();
  if (extra) o.prompt = o.prompt ? o.prompt + '\n\n' + extra : extra;
  if (o.print || extra || !keys || !process.stdout.isTTY) {
    if (!o.prompt && !o.files.length) throw new Error('Say what to ask: webllm -p "...". See webllm --help.');
    if (o.resume === 'pick') throw new Error('-r needs a terminal. Use -c for the last chat.');
    if (!trusted(cwd)) throw new Error('DeepSeek may not run commands in ' + cwd + ' yet. Add --yes to allow it.');
    return print(o, cwd);
  }
  const tui = new Tui({ input: keys, output: process.stdout, st: look(process.stdout), version: VERSION,
    options: { cwd, resume: o.resume, think: o.think, search: o.search, prompt: o.prompt, files: o.attached } });
  // Also when it fails, and before the terminal shows why.
  const undo = () => { try { tui.screen.restore(); process.stdout.write('\x1b[?25h\x1b[?2004l'); } catch (_) { /* gone */ } };
  process.on('exit', undo);
  process.on('uncaughtExceptionMonitor', undo);
  try { return await tui.start(); } finally { undo(); }
}

if (require.main === module) {
  log.open('terminal');
  main(process.argv.slice(2)).then((code) => {
    // Let what was written go out first.
    process.exitCode = code;
    process.stdout.write('', () => process.exit(code));
  }, (error) => {
    log.error('webllm stopped', error);
    console.error(error.message);
    process.exit(2);
  });
}

module.exports = { parseArgs, main };
