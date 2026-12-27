'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * webllm --stream: DeepSeek for a program of your own. JSON, one object per
 * line, from it on stdin and to it on stdout (docs/HARNESS_API.md). What goes
 * over the pipe to the app may change with any version; this does not, or
 * PROTOCOL goes up.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { MAX_BYTES, readFiles } = require('./files');

const PROTOCOL = 1;
const MOST_FILES = 10;

class Refused extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function folderOf(dir, cwd) {
  const at = path.resolve(cwd, dir || '.');
  try {
    const real = fs.realpathSync.native(at);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (_) { /* said below */ }
  throw new Refused('no_folder', 'There is no folder ' + at + '.');
}
function filesOf(list, cwd) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MOST_FILES) throw new Refused('bad_files', 'files is a list of at most ' + MOST_FILES + '.');
  const files = list.map((f) => {
    if (f && typeof f.path === 'string') {
      try { return readFiles([path.resolve(cwd, f.path)])[0]; } catch (error) { throw new Refused('bad_files', error.message); }
    }
    if (f && typeof f.name === 'string' && f.name && typeof f.data === 'string') return { name: path.basename(f.name), type: typeof f.type === 'string' && f.type ? f.type : 'application/octet-stream', data: f.data };
    throw new Refused('bad_files', 'A file has a path, or a name and data (base64).');
  });
  if (files.reduce((n, f) => n + f.data.length * 0.75, 0) > MAX_BYTES) throw new Refused('bad_files', 'The files are too big: together they can have 30 MB.');
  return files;
}
const flag = (value, name) => {
  if (value !== undefined && typeof value !== 'boolean') throw new Refused('bad_request', name + ' is true or false.');
  return value;
};

/**
 * @param {object} options
 * @param {import('stream').Readable} options.input
 * @param {import('stream').Writable} options.output
 * @param {() => Promise<object>} options.connect  to the app (client.js)
 * @param {(dir: string) => boolean} options.trusted  may WebLLM run commands there?
 * @param {string} options.cwd
 * @param {string} options.version
 * @returns {Promise<number>} the exit code
 */
async function stream({ input, output, connect, trusted, cwd, version }) {
  const say = (msg) => { if (!output.destroyed) output.write(JSON.stringify(msg) + '\n'); };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  // What comes in while the app starts waits here.
  const early = [];
  let onLine = (line) => early.push(line);
  let ended = false;
  let onEnd = () => {};
  lines.on('line', (line) => onLine(line));
  lines.on('close', () => { ended = true; onEnd(); });
  output.on('error', () => lines.close()); // nobody reads any more

  let app;
  try { app = await connect(); } catch (error) {
    say({ type: 'error', error: 'no_app', message: error.message });
    return 1;
  }

  return new Promise((resolve) => {
    let phase = 'none';     // none, opening, open, working
    let chat = null;        // { folder, commands }
    let id;                 // of the request that is being done
    let held = null;
    let over = false;
    let asking = 0;         // lists of chats on their way
    let lists = Promise.resolve();
    const waiting = [];     // requests that came while a chat opens
    const tag = (msg, of = id) => (of === undefined ? msg : { ...msg, id: of });

    const leave = (code) => {
      if (over) return;
      over = true;
      lines.close();
      app.end();
      if (output.destroyed) resolve(code); else output.write('', () => resolve(code)); // once all of it is out
    };
    // The harness closed stdin: what it asked for is still done.
    const maybeLeave = () => { if (ended && !waiting.length && !asking && (phase === 'none' || phase === 'open')) leave(0); };
    const refuse = (error, of) => say(tag({ type: 'error', error: error.code || 'failed', message: error.message }, of));
    const settle = (next) => {
      phase = next;
      id = undefined;
      while (waiting.length && phase !== 'opening') handle(waiting.shift());
      maybeLeave();
    };

    const requests = {
      open(msg) {
        if (phase === 'working') throw new Refused('busy', 'DeepSeek is still answering. Send stop first.');
        const folder = folderOf(msg.folder, cwd);
        const commands = msg.commands === undefined ? 'harness' : msg.commands;
        if (commands !== 'harness' && commands !== 'webllm') throw new Refused('bad_request', 'commands is "harness" or "webllm".');
        if (commands === 'webllm' && !trusted(folder)) throw new Refused('not_allowed', 'DeepSeek may not run commands in ' + folder + ' yet. The person at this computer allows it with webllm in that folder, or with --yes.');
        if (msg.instructions !== undefined && typeof msg.instructions !== 'string') throw new Refused('bad_request', 'instructions is text.');
        if (msg.chat !== undefined && (typeof msg.chat !== 'string' || !msg.chat)) throw new Refused('bad_request', 'chat is "last" or the id of a chat.');
        const think = flag(msg.think, 'think');
        const search = flag(msg.search, 'search');
        phase = 'opening';
        id = msg.id;
        held = null;
        chat = { folder, commands };
        app.send({ type: 'open', cwd: folder, agentic: commands === 'webllm', resume: msg.chat || null, think, search, instructions: msg.instructions || '' });
      },
      send(msg) {
        if (phase === 'working') throw new Refused('busy', 'DeepSeek is still answering. Wait for done, or send stop.');
        if (phase !== 'open') throw new Refused('not_open', 'Open a chat first.');
        if (msg.text !== undefined && typeof msg.text !== 'string') throw new Refused('bad_request', 'text is text.');
        const files = filesOf(msg.files, chat.folder);
        const text = msg.text || '';
        if (!text.trim() && !files.length) throw new Refused('bad_request', 'The message is empty.');
        phase = 'working';
        id = msg.id;
        held = null;
        app.send({ type: 'send', text, name: text, files });
      },
      stop() { if (phase === 'working') app.send({ type: 'stop' }); },
      set(msg) {
        if (phase !== 'open') throw new Refused(phase === 'working' ? 'busy' : 'not_open', phase === 'working' ? 'DeepSeek is still answering.' : 'Open a chat first.');
        const think = flag(msg.think, 'think');
        const search = flag(msg.search, 'search');
        if (think !== undefined) app.send({ type: 'switch', id: 'deepthink', on: think });
        if (search !== undefined) app.send({ type: 'switch', id: 'search', on: search });
      },
      allow(msg) {
        if (!held || phase !== 'open') throw new Refused('nothing_held', 'No command waits for your decision.');
        phase = 'working';
        id = msg.id;
        app.send({ type: 'run', command: held.command, lang: held.lang });
        held = null;
      },
      // One list at a time: they do not say what they are the answer to.
      chats(msg) {
        const where = msg.folder === undefined ? {} : { cwd: folderOf(msg.folder, cwd) };
        asking++;
        const answer = lists.then(async () => {
          const found = app.next('chats');
          app.send({ type: 'chats', ...where });
          return tell(await found);
        }).finally(() => { asking--; });
        lists = answer.catch(() => {});
        lists.then(maybeLeave);
        return answer;
        function tell({ chats }) { say(tag({ type: 'chats', chats: chats.map((c) => ({ id: c.id || c.url, title: c.title || '', task: c.task || '', folder: c.cwd || '', at: new Date(c.at || 0).toISOString() })) }, msg.id)); }
      },
      close() { leave(0); }
    };
    function handle(msg) {
      try {
        const done = requests[msg.type](msg);
        if (done) done.catch((error) => { if (!over) refuse(error, msg.id); });
      } catch (error) { refuse(error, msg.id); }
    }
    onLine = (line) => {
      if (over || !line.trim()) return;
      let msg = null;
      try { msg = JSON.parse(line.replace(/^\ufeff/, '')); } catch (_) { /* said below */ }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { refuse(new Refused('bad_json', 'Each line is one JSON object.')); return; }
      if (!Object.hasOwn(requests, msg.type)) { refuse(new Refused('bad_request', 'There is no request ' + JSON.stringify(msg.type) + '.'), msg.id); return; }
      // Open and send can come together: send waits for the chat.
      if (phase === 'opening' && msg.type !== 'close' && msg.type !== 'chats') waiting.push(msg); else handle(msg);
    };

    const fromApp = {
      opened: (m) => {
        say(tag({ type: 'opened', folder: chat.folder, commands: chat.commands, moved: m.moved === true,
          messages: m.history.map((h) => ({ role: h.role === 'user' ? 'user' : 'assistant', text: h.markdown })) }));
        settle('open');
      },
      state: (m) => {
        const on = (name) => { const s = m.switches.find((x) => x.id === name); return s ? s.on === true : null; };
        say({ type: 'state', chat: m.saved || m.url || '', title: m.title || '', url: m.url || '', think: on('deepthink'), search: on('search'), tokens: { used: m.usage ? m.usage.tokens : null, max: (m.usage && m.usage.max) || m.max || null } });
      },
      need: (m) => say({ type: 'need', kind: m.need || '', message: m.need ? m.title : '' }),
      notice: (m) => say({ type: 'notice', level: m.level === 'warn' ? 'warn' : 'info', message: m.text }),
      moved: () => say({ type: 'moved' }),
      sent: () => say(tag({ type: 'sent' })),
      reply: (m) => say(tag({ type: 'reply', message: m.id, text: m.markdown, thinking: m.thinking || '', done: m.done === true })),
      run: (m) => say({ type: 'command', command: m.command, run: m.id }),
      output: (m) => say({ type: 'output', run: m.id, data: m.data }),
      ran: (m) => say({ type: 'result', run: m.id, exitCode: m.exitCode, ms: m.ms, blocked: m.blocked === true, timedOut: m.timedOut === true, reason: m.reason || '' }),
      held: (m) => { held = { command: m.command, lang: m.lang }; say({ type: 'held', command: m.command, reason: m.reason }); },
      done: (m) => {
        if (phase !== 'working') return;
        say(tag({ type: 'done', ok: m.ok === true, text: m.text || '', stopped: m.stopped === true, commands: m.commands || 0, ms: m.ms || 0, ...(m.ok ? {} : { error: m.stopped ? 'stopped' : m.code || 'failed', message: m.message || '' }) }));
        settle('open');
      },
      error: (m) => {
        const code = m.code || 'failed';
        if (phase === 'working') { say(tag({ type: 'done', ok: false, text: '', stopped: false, commands: 0, ms: 0, error: code, message: m.message })); settle('open'); return; }
        say(tag({ type: 'error', error: code, message: m.message }));
        if (phase === 'opening') { chat = null; settle('none'); }
      }
    };
    app.on('message', (m) => { if (!over && Object.hasOwn(fromApp, m.type)) fromApp[m.type](m); });
    app.on('close', () => { if (!over) { refuse(new Refused('closed', 'WebLLM closed.')); leave(1); } });

    say({ type: 'hello', protocol: PROTOCOL, version, sandbox: app.hello.sandbox !== false });
    if (app.old) say({ type: 'notice', level: 'warn', message: 'An older WebLLM is still running. Close its window and its terminals, then start again.' });
    onEnd = maybeLeave;
    early.splice(0).forEach((line) => onLine(line));
    maybeLeave();
  });
}

module.exports = { stream, PROTOCOL };
