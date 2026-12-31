'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * `webllm` in a terminal: a DeepSeek chat that works in the current folder.
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cut, clean, width, wrap, indent } = require('./text');
const { splitBlocks, renderBlock } = require('./markdown');
const { Screen } = require('./screen');
const { Transcript, seconds } = require('./transcript');
const { Editor, readKeys, imageMark } = require('./editor');
const updates = require('./update');
const log = require('./log');
const osSandbox = require('../src/bridge/osSandbox');
const { OLD, connect, trusted, trust, setting, set, history, remember } = require('./client');
const { fileList, readFiles, isMedia, MAX_BYTES } = require('./files');
const { logo } = require('./logo');
const { whale, COLUMNS, BODY, SPLASH_MS, HOP_MS } = require('./whale');
const { docs, COMMANDS, PROMPTS, command, matching, folders, diff, untilde, unquote } = require('./commands');

const HELP = [
  ['enter', 'send, also while a command runs; while DeepSeek writes, it waits'],
  ['ctrl+j, \\ enter', 'new line'],
  ['esc', 'stop DeepSeek'],
  ['up, down', 'earlier messages; up also takes a queued message back'],
  ['@', 'pick a file of this folder'],
  ['ctrl+v', 'paste, also a picture; alt+v where the terminal does not pass that on'],
  ['!command', 'run a command yourself; DeepSeek sees it with your next message'],
  ['wheel, pgup, pgdn', 'scroll the chat; ctrl+end goes back down'],
  ['drag', 'select; ctrl+c or a right-click copies it'],
  ['right-click', 'paste, when nothing is selected; ctrl+click opens a link'],
  ['ctrl+o', 'show all output of the last command'],
  ['ctrl+l', 'draw the window again'],
  ['ctrl+c twice', 'leave']
];
const PULSE = ['·', '•', '●', '•'];
const MENU_ROWS = 10;
const WHEEL_ROWS = 3;
const CLICK_MS = 400; // two clicks this close are one double click
const BOX_ROWS = 6; // the message box, with the lines around it
const SUMMARY_LINES = 6;
const SLOW_MS = 15000; // no sign of an answer for this long: say so
const STUCK_MS = 60000; // the same while the page says that DeepSeek works
const CLIPBOARD_MS = 5000;
const ASLEEP_MS = 45000; // the whale falls asleep when nothing happens for this long
const BRANCH_MS = 2000;
const UPDATE_MS = 5000; // until it looks for an update of webllm
const QUICK_MS = 50; // between two pictures while it blows or jumps
const EARLIER = /\s*\\?\[Earlier chat\\?\][\s\S]*?(?:\\?\[End of earlier chat\\?\]|$)/;
const MOVED = 'This DeepSeek account does not have the chat above. It goes on in a new one: your next message takes along what was saved of it.';
const DOCS = 'https://github.com/inayoo/WebLLM#7-in-a-terminal';

const tilde = (dir) => {
  const home = os.homedir();
  return dir.toLowerCase() === home.toLowerCase() ? '~' : dir.toLowerCase().startsWith(home.toLowerCase() + path.sep) ? '~' + dir.slice(home.length) : dir;
};
function tokensLeft(used, max) {
  const left = Math.max(0, max - used);
  return count(left) + ' tokens left (' + Math.round(left / max * 100) + '%)';
}
const fileMark = (f) => (f.n ? imageMark(f.n) : '[' + f.name + ']');
// A long folder keeps its end, which tells it apart.
function short(dir, max) {
  const text = tilde(dir);
  if (text.length <= max) return text;
  const tail = text.slice(-(max - 1));
  const at = tail.search(/[\\/]/);
  return '…' + (at > 0 ? tail.slice(at) : tail);
}
function ago(at) {
  const s = (Date.now() - at) / 1000;
  if (s < 90) return 'a moment ago';
  if (s < 5400) return Math.round(s / 60) + ' min ago';
  if (s < 129600) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' days ago';
}
// 950, 12.3K, 1M
function count(n) {
  const [size, unit] = n >= 999500 ? [n / 1e6, 'M'] : n >= 1000 ? [n / 1000, 'K'] : [n, ''];
  return (unit && size < 99.5 ? size.toFixed(1).replace(/\.0$/, '') : Math.round(size)) + unit;
}
function gitBranch(cwd) {
  for (let dir = cwd; ;) {
    let at = path.join(dir, '.git');
    try {
      // In a worktree or submodule .git is a file that says where it is.
      if (fs.statSync(at).isFile()) at = path.resolve(dir, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(at, 'utf8'))[1].trim());
      const head = fs.readFileSync(path.join(at, 'HEAD'), 'utf8').trim();
      return head.startsWith('ref: refs/heads/') ? head.slice(16) : head.slice(0, 7);
    } catch (_) { /* not here */ }
    const up = path.dirname(dir);
    if (up === dir) return '';
    dir = up;
  }
}

class Tui {
  constructor({ input, output, st, options, version }) {
    this.input = input;
    this.st = st;
    this.options = options;
    this.version = version;
    this.cwd = options.cwd;
    this.screen = new Screen(output, { more: (n) => st.dim('  ↓ ' + n + (n === 1 ? ' more line' : ' more lines') + ' · ctrl+end') });
    this.out = output;
    this.script = new Transcript({ st: { ...st, flow: true }, columns: () => this.screen.columns, print: (lines, again) => this.screen.print(lines, again) });
    this.script.cwd = options.cwd;
    this.typed = history();
    this.editor = new Editor(this.typed);
    this.pending = [];       // messages typed before the chat was open
    this.ready = false;      // the chat is open
    this.working = null;     // { at } while DeepSeek works
    this.state = { title: '', switches: [], usage: null, queued: '' };
    this.want = { deepthink: options.think, search: options.search };
    this.need = '';
    this.status = '';
    this.menu = null;        // { items, at, kind }
    this.picker = null;      // a question that takes the place of the message box
    this.ran = [];           // !commands DeepSeek has not heard of yet
    this.chatted = false;
    this.attached = [];      // files for the next message; a picture has its number (n)
    this.images = 0;         // pictures sent in this chat
    this.reading = null;     // the clipboard, while a picture comes from it
    this.log = new Map();    // the chat, for /export
    this.summary = '';       // of the chat before this one
    this.hint = '';
    this.quietSince = 0;     // when DeepSeek last had something to answer
    this.unanswered = false; // your last message got no answer
    this.whale = setting('whale', true) !== false;
    this.began = this.awake = Date.now(); // when something last happened
    this.counted = 0;        // of this turn's tokens, those in DeepSeek's own count
    this.done = new Promise((resolve) => { this.finish = resolve; });
  }

  // Windows does not always say that the window has a new size: asks for it,
  // which emits 'resize' when it has.
  look() { if (typeof this.out._refreshSize === 'function') { try { this.out._refreshSize(); } catch (_) { /* the size stays */ } } }
  // An empty window with what you should know.
  fresh({ notes = false, name = true } = {}) {
    this.screen.clear();
    this.screen.print([], () => (name ? this.welcome(notes) : this.banner(notes)));
    this.screen.redraw();
  }
  // The name in large letters above it, as large as the window has room for.
  welcome(notes = true) {
    const text = this.banner(notes);
    const room = this.screen.height - text.length - BOX_ROWS;
    for (const size of ['large', 'small']) {
      const art = logo(size, this.st).map((l) => '  ' + l);
      if (art.length + 2 <= room && Math.max(...art.map(width)) < this.screen.columns) return ['', ...art, '', ...text];
    }
    return text;
  }
  banner(notes) {
    const st = this.st;
    const max = Math.min(this.script.max, 100);
    const point = (text) => wrap(st.dim(text), max, { first: st.dim('  · '), rest: '    ' });
    const lines = [st.blue(st.bold('◆ WebLLM')) + st.dim(' ' + this.version) + '  DeepSeek in ' + tilde(this.cwd), ...wrap(st.dim('/ for commands · @ for files · ctrl+v for pictures · ! runs a command'), max, { first: '  ', rest: '  ' }), ''];
    if (!notes) return lines;
    return [...lines, '  Good to know',
      ...point('DeepSeek runs commands without asking. ' + (osSandbox.available() ? 'It can write only in this folder: keep your work in git.' : 'It should write only in this folder, but scripts it starts are not checked: keep your work in git.')),
      ...point('A command is stopped after 60 seconds. Servers run in the background.'),
      ...point('It can be wrong, also when it says that something works.'),
      ...point('If DeepSeek wants a sign-in or a check that you are human, a small window opens.'),
      ...point('Agents and scripts: use webllm -p "task". webllm docs tells you how.'),
      ...wrap(st.dim('Guide and known issues: /docs · Build your own: /api · ' + DOCS), max, { first: '  ', rest: '  ' }), ''];
  }

  async start() {
    this.input.setRawMode(true);
    this.input.resume();
    this.screen.start();
    this.out.write('\x1b[?2004h');
    const feed = readKeys((key) => { this.onKey(key); this.draw(); });
    this.input.on('data', (chunk) => feed(chunk.toString('utf8')));
    // Drawn again once the window has its new size.
    this.out.on('resize', () => {
      clearTimeout(this.resizing);
      this.resizing = setTimeout(() => { this.resizing = null; if (!this.left) { this.screen.redraw(); this.draw(); } }, 80);
    });
    this.branch = gitBranch(this.cwd);
    this.timer = setInterval(() => {
      this.look();
      // It can change outside this window.
      if (Date.now() - (this.lookedAt || 0) >= BRANCH_MS) { this.lookedAt = Date.now(); this.branch = gitBranch(this.cwd); }
      this.draw();
    }, 120);
    this.look();
    this.status = 'Starting';
    clearTimeout(this.resizing);
    this.resizing = null;
    this.fresh({ notes: true });
    this.draw();
    // A chat you pick has its own folder; without one it is this folder.
    if (this.options.resume === 'pick' && await this.resume()) {
      if (this.options.prompt) this.submit(this.options.prompt, this.options.files);
      return this.done;
    }
    if (!trusted(this.cwd)) {
      const connection = await this.link();
      if (!connection) return this.done;
      const answer = await this.trustQuestion(this.cwd);
      if (answer === 'leave') { this.leave(); return this.done; }
      trust(this.cwd);
    }
    if (this.options.prompt) this.submit(this.options.prompt, this.options.files);
    this.open(this.options.resume === 'last' ? 'last' : null);
    return this.done;
  }

  async link() {
    if (this.connection && !this.connection.closed) return this.connection;
    if (!this.linking) {
      this.linking = connect({ onFetch: (percent) => { this.fetching = percent; this.draw(); } }).finally(() => { this.fetching = null; }).then((connection) => {
        this.connection = connection;
        this.update(UPDATE_MS);
        if (connection.old) this.script.note(OLD);
        const less = this.sandboxed() && !this.warned ? osSandbox.missing() : '';
        this.warned = true;
        if (less) this.script.note(less, 'yellow');
        connection.on('message', (msg) => { if (connection === this.connection) { this.onMessage(msg); this.draw(); } });
        connection.on('close', () => {
          if (connection !== this.connection || this.left) return;
          this.ready = false;
          this.opening = false;
          this.status = '';
          this.script.settle();
          log.error('WebLLM closed while this terminal was open');
          this.script.problem('WebLLM closed. Your next message opens this chat again. /log has what went wrong.');
          this.working = null;
          this.draw();
        });
        return connection;
      }).finally(() => { this.linking = null; });
    }
    try { return await this.linking; } catch (error) {
      this.update(0); // that may be what helps
      this.status = '';
      log.error('could not get to WebLLM', error);
      this.script.problem(error.message);
      this.draw();
      return null;
    }
  }
  // Once, and not while the engine still reads the files that it replaces.
  update(wait) {
    if (this.updating) return;
    this.updating = setTimeout(async () => {
      const text = await updates.background();
      if (text && !this.left) { this.script.note(text); this.draw(); }
    }, wait);
    this.updating.unref();
  }
  // The chat you are in, to open it once more.
  here() {
    const s = this.state;
    if (s.saved && (s.carried || !s.url)) return [s.saved, { fresh: Boolean(s.carried) }];
    return [s.url || (this.chattedBefore ? 'last' : null)];
  }
  async open(resume, more = {}) {
    this.ready = false;
    this.opening = true;
    this.status = 'Starting';
    const connection = await this.link();
    if (!connection) { this.opening = false; return; }
    connection.send({ type: 'open', ...more, cwd: this.cwd, agentic: true, resume, think: this.want.deepthink, search: this.want.search });
  }

  // ---------------------------------------------------------- from the app
  onMessage(msg) {
    const script = this.script;
    this.awake = Date.now();
    switch (msg.type) {
      case 'status': this.status = msg.text; break;
      case 'sandbox': this.state.sandbox = msg.on; this.flash(msg.on ? 'Sandbox on: commands write only in this folder, and cannot use SSH or your keys' : 'Sandbox off: commands can write anywhere and use SSH'); break;
      case 'need': this.need = msg.need ? msg.title : ''; break;
      case 'opened':
        this.ready = true;
        this.opening = false;
        this.status = '';
        if (msg.history.length && !this.quiet) this.showHistory(msg);
        if (msg.moved) script.note(MOVED);
        this.quiet = false;
        this.flushPending();
        break;
      case 'state':
        if (msg.usage && msg.usage.tokens !== (this.state.usage || {}).tokens) this.counted = script.tokens();
        this.state = msg;
        if (!msg.foreign) this.asked = '';
        this.out.write('\x1b]0;' + clean(msg.title && this.chatted ? msg.title : 'WebLLM').replace(/\n/g, ' ').slice(0, 80) + '\x07');
        break;
      case 'sent': this.quietSince = Date.now(); if (this.working) this.working.sent = true; break;
      case 'delivered':
        if (!this.queuedText) break;
        script.user(this.queuedText);
        this.queuedText = '';
        this.queuedFiles = [];
        this.quietSince = Date.now();
        break;
      case 'moved': script.note(msg.saved ? MOVED : 'This DeepSeek account does not have the chat above. Your next message starts a new one.'); break;
      case 'reply':
        if (msg.markdown || msg.thinking) this.quietSince = 0;
        if (this.compacting) break;
        script.reply(msg);
        if (msg.markdown) this.log.set(msg.id, { role: 'DeepSeek', text: msg.markdown });
        break;
      case 'run': this.quietSince = 0; script.started(msg); break;
      case 'output': script.output(msg); break;
      case 'ran': this.quietSince = Date.now(); script.ran(msg); break;
      // Said already by the command itself.
      case 'notice': if (!/^Sandbox: |^Agentic mode did not run/.test(msg.text)) script.note(msg.text, msg.level === 'warn' ? 'yellow' : 'dim'); break;
      case 'held': this.held = msg; script.held(); break;
      case 'done': this.turnDone(msg); break;
      case 'signedin': script.note('You are signed in to DeepSeek.'); break;
      case 'signedout': script.note('Signed out of DeepSeek. Your chats stay saved on this PC.'); break;
      case 'accounts': if (this.onAccounts) { this.onAccounts(msg); this.onAccounts = null; } break;
      case 'chats': if (this.onChats) this.onChats(msg.chats); break;
      case 'error':
        this.opening = false;
        this.status = '';
        this.need = '';
        this.working = null;
        this.compacting = false;
        this.quiet = false;
        this.quietSince = 0;
        if (this.pending.length) this.takeBack();
        script.problem(msg.message);
        break;
      default: break;
    }
  }
  showHistory(msg) {
    const st = this.st;
    const turns = msg.history.map((m) => (m.role === 'user' ? { ...m, markdown: m.markdown.replace(EARLIER, '') } : m)).filter((m) => m.markdown.trim());
    // From the last two messages of yours; not the instructions and results.
    const own = (m) => m.role === 'user' && !/^(LLM2Shell |Not (allowed|executed): |### LLM2Shell)/.test(m.markdown) && m.markdown.trim();
    const task = (t) => { const m = /\\?\[Part 1: my task\\?\]\s*([\s\S]*?)\s*\\?\[Part 2: system prompt\\?\]/.exec(t); return m ? m[1] : t; };
    const mine = turns.map((m, i) => (own(m) ? i : -1)).filter((i) => i !== -1);
    this.chatted = true;
    // New pictures count on from those of the chat.
    for (const m of turns.filter(own)) for (const [, n] of m.markdown.matchAll(/\\?\[image (\d+)\\?\]/g)) this.images = Math.max(this.images, Math.min(Number(n), 9999));
    turns.forEach((m, i) => { if (m.role !== 'user' || own(m)) this.log.set('h' + i, { role: m.role === 'user' ? 'You' : 'DeepSeek', text: m.role === 'user' ? task(m.markdown) : m.markdown }); });
    // The page can start further down than your task.
    if (!mine.length && msg.task) this.script.user(msg.task);
    const agentic = this.script.agentic;
    this.script.agentic = false; // its commands ran before: show them as text
    turns.slice(mine.length ? mine[Math.max(0, mine.length - 2)] : -2).forEach((m, i) => {
      if (m.role === 'user') { if (own(m)) this.script.user(task(m.markdown).replace(/\s*\(WebLLM(?: note)?: [^)]*\)/g, '')); } else this.script.reply({ id: 'h' + i, markdown: m.markdown, done: true });
    });
    const answer = this.script.answer;
    this.script.reset();
    this.script.answer = answer;
    this.script.agentic = agentic;
  }
  turnDone(msg) {
    if (!this.working) return;
    const script = this.script;
    const held = this.held;
    this.held = null;
    script.over(msg.text);
    this.queuedText = '';
    this.queuedFiles = [];
    this.quietSince = this.counted = 0;
    this.branch = gitBranch(this.cwd);
    this.working = null;
    this.need = '';
    if (msg.ok) this.play('hop');
    if (this.compacting) { this.compacted(msg); return; }
    if (msg.stopped) script.note('Stopped.');
    else if (!msg.ok) {
      this.unanswered = !msg.text && msg.code !== 'need';
      if (msg.code === 'foreign') { this.asked = ''; this.unanswered = false; } else if (msg.code !== 'silent' || !this.unanswered) script.problem(msg.message || 'DeepSeek did not answer.');
    }
    else if (msg.commands || msg.ms > 20000) script.note('Worked for ' + seconds(msg.ms));
    const next = this.next;
    this.next = null;
    if (held && held.command) this.heldQuestion(held);
    else if (next && msg.ok) this.command(...next);
  }

  // ------------------------------------------------------------- questions
  ask(title, items, at = 0, most = 0) {
    return new Promise((resolve) => { this.picker = { title, items, at, most, resolve }; this.draw(); });
  }
  // On or off, with the cursor on what it is not now. Null: as it was.
  async choose(name, about, on, words) {
    if (/^(on|off)$/i.test(words)) return /^on$/i.test(words) === on ? null : !on;
    const value = await this.ask([this.st.bold(name), this.st.dim(about)],
      [{ label: 'On', detail: on ? 'now' : '', value: true }, { label: 'Off', detail: on ? '' : 'now', value: false }], on ? 1 : 0);
    return value === on ? null : value;
  }
  isOn(id) { const s = this.state.switches.find((i) => i.id === id); return s ? s.on === true : this.want[id] !== false; }
  // A word below the box, not in the chat.
  flash(text) {
    this.hint = text;
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { this.hint = ''; this.draw(); }, 4000);
  }
  // As WebLLM has it now; before the chat is open, as it was at the start.
  sandboxed() { return (typeof this.state.sandbox === 'boolean' ? this.state.sandbox : !(this.connection && this.connection.hello.sandbox === false)); }
  trustQuestion(dir, start = true) {
    const sandbox = this.sandboxed();
    const whole = dir.toLowerCase() === os.homedir().toLowerCase() || path.dirname(dir) === dir;
    return this.ask([this.st.bold('Let DeepSeek work in ' + tilde(dir) + '?'),
      this.st.dim('It runs commands on this PC by itself, without asking each time.'),
      this.st[sandbox ? 'dim' : 'yellow'](sandbox ? 'They can write only inside this folder' + (whole ? ', which is a very big one: everything in it.' : '.') : 'The sandbox is off in WebLLM, so they can change any of your files.')],
    [{ label: 'Yes, work here', value: 'yes' }, { label: start ? 'Leave' : 'No', value: 'leave' }]).then((v) => v || 'leave');
  }
  // Asks once for a folder that has not been allowed yet.
  async allowed(dir) {
    if (trusted(dir)) return true;
    if (!await this.link() || await this.trustQuestion(dir, false) !== 'yes') return false;
    trust(dir);
    return true;
  }
  // A message in this chat was not sent from this PC.
  async foreignQuestion() {
    const text = this.asked = this.state.foreign;
    const max = Math.min(this.screen.columns - 1, 100) - 4;
    const answer = await this.ask([this.st.yellow(this.st.bold('Someone else may have written in this chat')), ...wrap('“' + clean(text) + '”', max),
      ...wrap(this.st.dim('This message was not sent from this PC, so nothing runs here now. If it was not you, change your DeepSeek password and start a new chat.'), max)],
    [{ label: 'Start a new chat', value: 'new' }, { label: 'It was me, go on here', value: 'trust' }]);
    if (answer === 'new') this.command('new');
    else if (answer === 'trust' && this.connection) { this.state.foreign = ''; this.connection.send({ type: 'trust' }); }
    this.draw();
  }
  async heldQuestion(held) {
    const lines = held.command.split('\n');
    const answer = await this.ask([this.st.bold('Run this command?'), this.st.yellow('It would ' + held.reason + ', so WebLLM held it.'),
      ...lines.slice(0, 8).map((l) => '  ' + clean(l)), ...(lines.length > 8 ? [this.st.dim('  … ' + (lines.length - 8) + ' more lines')] : [])],
    [{ label: 'No', value: 'no' }, { label: 'Run it', value: 'yes' }]);
    if (answer !== 'yes') { this.script.note('Not run.'); return; }
    this.working = { at: Date.now() };
    this.connection.send({ type: 'run', command: held.command, lang: held.lang });
  }

  // -------------------------------------------------------------- messages
  submit(text, files, shown = text) {
    this.play('splash');
    const before = this.summary ? 'Where we are, summed up from our earlier chat:\n\n' + this.summary + '\n\nMy next message:\n\n' : '';
    this.summary = '';
    const own = before + (this.ran.length ? this.ran.map((r) => 'I ran `' + r.command + '` in ' + this.cwd + ':\n```\n' + r.output + '\n```').join('\n\n') + '\n\n' : '');
    this.ran = [];
    this.chatted = true;
    const message = { text: own + text, name: shown, files: [...(files || []), ...this.attached] };
    this.images = Math.max(this.images, ...message.files.map((f) => f.n || 0));
    this.attached = [];
    this.again = { text, files: message.files, shown };
    this.log.set('y' + this.log.size, { role: 'You', text: shown });
    if (this.working && this.ready) {
      this.post(message);
      this.queuedText = [this.queuedText, shown].filter(Boolean).join('\n\n');
      this.queuedFiles = [...(this.queuedFiles || []), ...message.files];
      this.state.queued = this.queuedText;
      return;
    }
    // The text names its pictures itself.
    const others = message.files.filter((f) => !f.n || !shown.includes(imageMark(f.n)));
    this.script.user(shown + (others.length ? '\n' + others.map(fileMark).join(' ') : ''));
    if (this.ready) this.deliver(message);
    else {
      this.pending.push(message);
      this.working = this.working || { at: Date.now() };
      if (!this.opening && this.started) this.open(...this.here());
    }
    this.started = true;
  }
  deliver(message) {
    this.chattedBefore = true;
    this.unanswered = false;
    this.quietSince = 0;
    this.working = { at: Date.now() };
    this.post(message);
  }
  post(message) { this.connection.send({ type: 'send', ...message, files: message.files.map(({ name, type, data }) => ({ name, type, data })) }); }
  // Text and files that did not go, in the message box again.
  putBack(text, files) {
    this.editor.set(text, files.filter((f) => f.n));
    const kept = this.editor.images;
    this.attached = files.filter((f) => !kept.includes(f));
  }
  takeBack() {
    this.putBack(this.pending.map((p) => p.text).join('\n\n'), this.pending.flatMap((p) => p.files));
    this.pending = [];
  }

  // -------------------------------------------------------------- pictures
  addImage({ type, data }) {
    const { images } = this.editor;
    if ([...this.attached, ...images, { data }].reduce((n, f) => n + f.data.length * 0.75, 0) > MAX_BYTES) { this.script.note('The files are too big: together they can have 30 MB.', 'yellow'); return; }
    const n = 1 + Math.max(this.images, ...[...this.attached, ...images].map((f) => f.n || 0));
    this.editor.image({ n, name: 'image-' + n + '.' + (/^image\/(png|jpeg|gif|webp)$/.exec(type) || [0, 'png'])[1].replace('jpeg', 'jpg'), type, data });
    this.findMenu();
  }
  attach(file) {
    try {
      const [read] = readFiles([file]);
      if (read.type.startsWith('image/')) this.addImage(read); else this.attached.push(read);
    } catch (error) { this.script.note(error.message, 'yellow'); }
  }
  // The terminal gives a program only text, so the app reads the picture. One
  // after the other; Enter waits for them.
  pasteImage() {
    const work = (this.reading || Promise.resolve()).then(() => this.fromClipboard()).catch(() => this.flash('Could not read the clipboard'))
      .then(() => { if (this.reading === work) this.reading = null; this.draw(); });
    this.reading = work;
    return work;
  }
  async fromClipboard() {
    const connection = await this.link();
    if (!connection) return;
    let timer = null;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('late')), CLIPBOARD_MS); });
    const answer = connection.next('clipboard');
    connection.send({ type: 'clipboard' });
    let got;
    try { got = await Promise.race([answer, late]); } finally { clearTimeout(timer); }
    if (this.left) return;
    if (got.error) this.flash('Could not read the clipboard: ' + clean(got.error));
    else if (got.image) this.addImage({ type: 'image/png', data: got.image });
    else if (got.file && isMedia(got.file)) this.attach(got.file);
    else if (got.text) { this.editor.paste(got.text.replace(/\r\n?/g, '\n')); this.findMenu(); }
    else this.flash('There is no picture on the clipboard');
  }
  flushPending() {
    const list = this.pending;
    this.pending = [];
    if (list.length) this.deliver({ text: list.map((m) => m.text).join('\n\n'), name: list[0].name, files: list.flatMap((m) => m.files) });
  }
  enter() {
    const editor = this.editor;
    if (this.reading) { this.reading.then(() => { this.enter(); this.findMenu(); this.draw(); }); return; }
    const text = editor.full.trim();
    if (!text) return;
    if (editor.parts[editor.at - 1] === '\\') { editor.key({ name: 'backspace' }); editor.insert('\n'); return; }
    const words = editor.words.trim();
    this.attached.push(...editor.images);
    editor.clear();
    if (words && this.typed[this.typed.length - 1] !== words) { this.typed.push(words); remember(this.typed); }
    editor.back = this.typed.length;
    // "/usr/bin is missing" is a message; "/thikn" is a slip.
    const typed = /^\/([a-z]+)(?:\s+([\s\S]+))?$/i.exec(text);
    if (typed && (command(typed[1].toLowerCase()) || !typed[2])) { this.command(typed[1].toLowerCase(), typed[2]); return; }
    if (/^!\s*\S/.test(text)) { this.shell(text.replace(/^!\s*/, '')); return; }
    this.submit(text);
  }

  // Leaves this chat behind, for a new or an earlier one.
  leaveChat({ name = false } = {}) {
    this.images = 0;
    this.script.reset();
    this.log = new Map();
    this.ran = [];
    this.again = null;
    this.chatted = this.chattedBefore = false;
    this.unanswered = false;
    this.state = { title: '', switches: this.state.switches, usage: null, queued: '', sandbox: this.state.sandbox, max: this.state.max };
    this.fresh({ name });
  }
  compacted(msg) {
    this.compacting = false;
    if (!msg.ok || !msg.text) { this.script.note(msg.stopped ? 'Stopped. The chat is as it was.' : 'Could not sum up the chat: ' + (msg.message || 'DeepSeek did not answer.'), 'yellow'); return; }
    const id = this.state.saved;
    this.leaveChat();
    if (!id) this.summary = msg.text;
    const { script, st } = this;
    script.note('A new chat. Your next message takes along this summary' + (id ? ' and the end of the last one:' : ' of the last one:'));
    script.put(() => {
      const lines = splitBlocks(msg.text).flatMap((b) => [...renderBlock(b, script.max - 2, script.st), '']);
      const more = lines.length - SUMMARY_LINES;
      return [...lines.slice(0, SUMMARY_LINES).map((l) => indent('  ', l)), ...(more > 1 ? [st.dim('  … ' + more + ' more lines')] : []), ''];
    });
    if (!id) { this.open(null); return; }
    // The same chat goes on, in a new one on DeepSeek.
    this.quiet = true;
    this.open(id, { fresh: true, summary: msg.text });
  }
  // Back to an earlier chat of any folder, and to that folder. False: you did not.
  async resume() {
    const connection = await this.link();
    if (!connection) return false;
    const chats = await new Promise((resolve) => { this.onChats = resolve; connection.send({ type: 'chats' }); });
    if (!chats.length) { this.flash('There is no earlier chat yet'); this.draw(); return false; }
    const room = Math.max(16, Math.min(44, Math.floor(this.screen.columns * 0.35)));
    const chat = await this.ask([this.st.bold('Go back to')], chats.map((c) => ({ label: (c.task || c.title || 'Untitled').split('\n')[0], detail: (c.cwd ? short(c.cwd, room) : '').padEnd(room + 2) + ago(c.at), value: c })), 0, this.screen.columns - room - 22);
    if (!chat) return false;
    let dir = this.cwd;
    let gone = '';
    if (chat.cwd) try { dir = fs.realpathSync.native(chat.cwd); if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch (_) { dir = this.cwd; gone = chat.cwd; }
    if (!await this.allowed(dir)) return false;
    this.cwd = this.script.cwd = dir;
    this.branch = gitBranch(dir);
    this.summary = '';
    this.leaveChat();
    if (gone) this.script.note('Its folder ' + tilde(gone) + ' is no longer there. DeepSeek works in ' + tilde(dir) + '.', 'yellow');
    this.chattedBefore = true;
    this.open(chat.url);
    return true;
  }
  async command(typed, words = '') {
    const script = this.script;
    const known = command(typed);
    const name = known ? known.name : typed;
    const rest = unquote(words);
    if (known && known.needs && !rest) { this.editor.set('/' + name + ' '); this.findMenu(); return; }
    const busy = () => { if (this.working) this.flash('Wait for DeepSeek, or press esc to stop it first'); return Boolean(this.working); };
    // These wait until DeepSeek is done.
    const later = () => { if (this.working) { this.next = [name, words]; this.flash('/' + name + ' comes when DeepSeek is done'); } return Boolean(this.working); };
    switch (name) {
      case 'new':
        if (busy()) return;
        this.summary = '';
        this.leaveChat({ name: true });
        this.open(null);
        return;
      case 'compact':
        if (later()) return;
        if (!this.chattedBefore || !this.ready) { script.note('There is nothing to sum up yet.'); return; }
        this.compacting = true;
        this.deliver({ text: PROMPTS.compact(rest), files: [] });
        return;
      case 'init': case 'review':
        if (later()) return;
        this.submit(name === 'init' ? PROMPTS.init : PROMPTS.review(rest), [], '/' + name + (rest ? ' ' + rest : ''));
        return;
      case 'diff': {
        const found = await diff(this.cwd, this.st);
        if (found.note) script.note(found.note);
        else script.put(() => [...found.lines.flatMap((l) => wrap(l, script.max, { first: '  ', rest: '    ', mark: true })), '']);
        this.draw();
        return;
      }
      case 'attach':
        this.attach(path.resolve(this.cwd, untilde(rest.replace(/^@/, ''))));
        return;
      case 'cd': {
        if (busy()) return;
        let dir = path.resolve(this.cwd, untilde(rest));
        try { dir = fs.realpathSync.native(dir); if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch (_) { script.note('There is no folder ' + dir + '.', 'yellow'); return; }
        if (dir === this.cwd) { script.note('You are there already.'); return; }
        if (!await this.allowed(dir)) { script.note('Still in ' + tilde(this.cwd) + '.'); return; }
        this.cwd = script.cwd = dir;
        this.branch = gitBranch(dir);
        this.summary = '';
        this.leaveChat({ name: true });
        this.open(null);
        return;
      }
      case 'retry':
        if (busy()) return;
        if (!this.again) { script.note('You have not sent anything yet.'); return; }
        this.submit(this.again.text, this.again.files, this.again.shown);
        return;
      case 'apps': {
        const apps = this.state.apps || [];
        if (!apps.length) { script.note('Nothing runs in the background.'); return; }
        const id = await this.ask([this.st.bold('Running in the background'), this.st.dim('They stop when you leave this chat.')],
          [...apps.map((a) => ({ label: 'Stop ' + clean(a.command).split('\n')[0], detail: a.startedAt ? 'started ' + ago(a.startedAt) : '', value: a.id })), { label: 'Leave them running', value: null }]);
        if (id != null) this.connection.send({ type: 'stopapp', id });
        return;
      }
      case 'export': {
        if (!this.log.size) { script.note('There is nothing to save yet.'); return; }
        const day = new Date();
        const two = (n) => String(n).padStart(2, '0');
        const file = path.resolve(this.cwd, untilde(rest) || 'chat-' + day.getFullYear() + two(day.getMonth() + 1) + two(day.getDate()) + '-' + two(day.getHours()) + two(day.getMinutes()) + '.md');
        const text = '# ' + clean(this.state.title || 'DeepSeek chat') + '\n\n' + [...this.log.values()].map((m) => '## ' + m.role + '\n\n' + m.text.trim() + '\n').join('\n');
        try { fs.writeFileSync(file, text, { flag: 'wx' }); script.note('Saved as ' + file); } catch (error) { script.note(error.code === 'EEXIST' ? file + ' is there already. Give another name: /export name.md' : 'Could not save ' + file + '.', 'yellow'); }
        return;
      }
      case 'open':
        if (!/^https:\/\/[\w.-]+\/[\w/.-]*$/.test(this.state.url || '')) { script.note('This chat has no address yet. Send a message first.'); return; }
        browse(this.state.url);
        script.note('Opened in your browser. It shows the chat if you are signed in there.');
        return;
      case 'docs': case 'api': {
        const text = docs(/^(api|harness|phone)$/i.test(rest) ? rest.toLowerCase() : name === 'api' ? 'api' : 'guide');
        script.put(() => [...splitBlocks(text).flatMap((b) => [...renderBlock(b, script.max - 2, script.st).map((l) => indent('  ', l)), '']), '']);
        return;
      }
      case 'log': {
        const text = log.read(40);
        script.put(() => [...(clean(text) || 'Nothing yet.').split('\n').flatMap((l) => wrap(this.st.dim(l), script.max, { first: '  ', rest: '    ', mark: true })), '', '  ' + log.file(), '']);
        return;
      }
      case 'pwd': script.note(this.cwd + (this.branch ? ' (' + this.branch + ')' : '')); return;
      case 'status': {
        const s = this.state;
        const on = (id) => (this.isOn(id) ? 'on' : 'off');
        const rows = [['Chat', s.title && this.chatted ? s.title : 'New chat'], ['Folder', this.cwd + (this.branch ? ' (' + this.branch + ')' : '')],
          ['Sandbox', this.sandboxed() ? 'on, commands write only in this folder, without SSH and your keys' + (process.platform !== 'win32' && osSandbox.available() ? '; ' + (process.platform === 'darwin' ? 'macOS' : 'Linux') + ' sees to it' : '') : 'off, commands can write anywhere'],
          ['DeepThink', on('deepthink')], ['Search', on('search')],
          ['Context', s.usage && s.usage.max ? count(s.usage.tokens) + ' of ' + count(s.usage.max) + ' tokens used, ' + tokensLeft(s.usage.tokens, s.usage.max) : 'empty'], ['WebLLM', this.version]];
        this.screen.print([...rows.map(([k, v]) => '  ' + this.st.dim(k.padEnd(11)) + clean(v)), '']);
        return;
      }
      case 'resume': {
        if (busy()) return;
        await this.resume();
        return;
      }
      case 'whale': {
        const on = await this.choose('Whale', 'It shows what DeepSeek does, and sleeps when there is nothing to do.', this.whale, rest);
        if (on !== null) { this.whale = on; set('whale', on); this.screen.redraw(); this.draw(); }
        return;
      }
      case 'think': case 'search': {
        const id = name === 'think' ? 'deepthink' : 'search';
        if (busy()) return;
        const on = name === 'think' ? await this.choose('DeepThink', 'DeepSeek thinks before it answers: better at hard tasks, and slower.', this.isOn(id), rest)
          : await this.choose('Search', 'DeepSeek looks things up on the web before it answers.', this.isOn(id), rest);
        if (on === null) return;
        this.want[id] = on;
        const now = this.state.switches.find((s) => s.id === id);
        if (now) now.on = on; // the page says so in a moment
        if (this.ready) this.connection.send({ type: 'switch', id, on });
        this.draw();
        return;
      }
      // For all chats, so also while DeepSeek works: its next command heeds it.
      case 'sandbox': {
        const on = this.sandboxed();
        let next = /^(on|off)$/i.test(rest) ? /^on$/i.test(rest) : null;
        if (next === null) {
          const max = Math.min(this.screen.columns - 1, 100) - 4;
          next = await this.ask([this.st.bold('Sandbox'), ...wrap(this.st.dim(on ? 'DeepSeek’s commands can write only in this folder and the temp folder, and cannot use SSH, your keys or your accounts. Without the sandbox they can do all that and change or delete any file you can, in every chat. What would harm ' + ({ win32: 'Windows', darwin: 'macOS' }[process.platform] || 'the system') + ' itself is still held for you.'
            : 'DeepSeek’s commands can change or delete any file you can, in every chat. They can also use SSH, your keys and your accounts. With the sandbox they can write only in the chat’s folder and the temp folder.'), max)],
          on ? [{ label: 'Keep it on', value: true }, { label: 'Turn it off', value: false }] : [{ label: 'Turn it on', value: true }, { label: 'Leave it off', value: false }]);
        }
        if (next === null || next === on) return;
        const connection = await this.link();
        if (connection) connection.send({ type: 'sandbox', on: next });
        return;
      }
      case 'copy': {
        if (!script.answer) { script.note('There is no answer yet.'); return; }
        const ok = await copy(script.answer, this.out);
        script.note(ok ? 'Copied.' : 'Could not copy.');
        this.draw();
        return;
      }
      case 'accounts': {
        const connection = await this.link();
        if (!connection) return;
        const { accounts } = await new Promise((resolve) => { this.onAccounts = resolve; connection.send({ type: 'accounts' }); });
        if (!accounts.length) { this.flash('No account is saved. The sign-in window has a switch for it'); this.draw(); return; }
        const id = await this.ask([this.st.bold('Saved accounts'), this.st.dim('The sign-in window fills in the one you click there.')],
          [{ label: 'Keep them all', value: null }, ...accounts.map((a) => ({ label: 'Forget ' + clean(a.email), value: a.id }))]);
        if (id) { connection.send({ type: 'forget', id }); this.flash('Forgotten'); this.draw(); }
        return;
      }
      case 'logout': {
        if (this.working) { this.flash('Wait for the answer, or press esc first'); this.draw(); return; }
        const connection = await this.link();
        if (connection) connection.send({ type: 'logout' });
        return;
      }
      case 'login':
        if (this.ready) this.connection.send({ type: 'login' });
        else if (!this.opening) this.open(...this.here());
        return;
      case 'help': {
        const pad = (s) => s + ' '.repeat(Math.max(1, 18 - width(s)));
        this.screen.print(['', ...COMMANDS.map((c) => '  ' + this.st.blue(pad('/' + c.name)) + this.st.dim(c.detail)), '',
          ...HELP.map(([k, d]) => '  ' + pad(k) + this.st.dim(d)), '']);
        return;
      }
      case 'exit': this.leave(); return;
      default: script.note('There is no /' + name + '. Type / to see the commands.', 'yellow');
    }
  }
  // !command: you run it here; DeepSeek hears of it with your next message.
  shell(command) {
    if (this.working || this.script.run) { this.flash('Wait for DeepSeek, or press esc to stop it first'); return; }
    const win = process.platform === 'win32';
    const id = 'own';
    this.script.started({ id, command, cwd: this.cwd });
    const at = Date.now();
    const child = win
      ? cp.spawn('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command], { cwd: this.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : cp.spawn('/bin/sh', ['-c', command], { cwd: this.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.own = child;
    let output = '';
    const add = (d) => { output += d.toString('utf8'); this.script.output({ id, data: d.toString('utf8') }); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const over = (code) => {
      if (this.own !== child) return;
      this.own = null;
      this.script.ran({ id, exitCode: code, ms: Date.now() - at, status: code == null ? 'stopped' : '' });
      this.branch = gitBranch(this.cwd);
      this.ran.push({ command, output: clean(output).trim().slice(-20000) });
      this.draw();
    };
    child.on('error', (error) => { add(Buffer.from(error.message)); over(1); });
    child.on('close', over);
  }

  // ------------------------------------------------------------------ keys
  onKey(key) {
    if (this.left) return;
    if (this.mood() === 'sleep') this.play('hop'); // you woke it up
    this.awake = Date.now();
    if (key.name === 'wheel') { this.screen.scroll(key.by * WHEEL_ROWS); return; }
    if (key.name === 'press' || key.name === 'drag' || key.name === 'release') { this.mouse(key); return; }
    if (this.screen.selected && key.name === 'interrupt') { this.hint = ''; this.copySelected(); return; }
    this.screen.selected = null;
    if (key.name === 'pageup' || key.name === 'pagedown') { this.screen.page(key.name === 'pageup' ? -1 : 1); return; }
    if (key.name === 'first' || key.name === 'last') { this.screen[key.name](); return; }
    if (key.name !== 'interrupt') this.hint = '';
    if (key.name === 'redraw') { this.screen.redraw(); return; }
    if (this.picker) { this.pickerKey(key); return; }
    if (key.name === 'interrupt') {
      if (this.editor.parts.length) { this.editor.clear(); this.menu = null; return; }
      if (this.stopWork()) return;
      if (this.hint === 'ctrl+c again to leave') { this.leave(); return; }
      this.flash('ctrl+c again to leave');
      return;
    }
    if (key.name === 'eof') { if (!this.editor.parts.length) this.leave(); return; }
    if (key.name === 'enter' || key.name === 'expand') this.screen.last(); // to see what comes of it
    if (key.name === 'expand') { if (!this.script.expand()) this.flash('No command has run yet'); return; }
    const menu = this.menu;
    if (menu) {
      const n = menu.items.length;
      if (key.name === 'up') { menu.at = (menu.at + n - 1) % n; return; }
      if (key.name === 'down') { menu.at = (menu.at + 1) % n; return; }
      if (key.name === 'escape') { this.menu = null; this.noMenu = this.editor.text; return; }
      if (key.name === 'tab' || key.name === 'enter') { this.pick(menu, key.name); return; }
    }
    if (key.name === 'escape') { if (!this.stopWork()) this.editor.clear(); return; }
    if (key.name === 'enter') { this.enter(); this.findMenu(); return; }
    if (key.name === 'up' && this.state.queued && !this.editor.parts.length) {
      this.putBack(this.queuedText || this.state.queued, [...this.attached, ...(this.queuedFiles || [])]);
      this.state.queued = this.queuedText = '';
      this.queuedFiles = [];
      this.connection.send({ type: 'unqueue' });
      return;
    }
    // Terminals paste nothing when there is a picture on the clipboard.
    if (key.name === 'pasteimage' || (key.name === 'paste' && !key.text)) { this.pasteImage(); return; }
    // A picture or PDF dropped on the window arrives as its path.
    if (key.name === 'paste' && isMedia(unquote(key.text))) { this.attach(unquote(key.text)); return; }
    if (key.name === 'backspace' && !this.editor.parts.length && this.attached.length) { this.attached.pop(); return; }
    this.wrote = Date.now(); // the whale looks at it
    this.editor.key(key, this.boxWidth());
    this.findMenu();
  }
  // The terminal leaves the mouse to this window: what it did itself is here.
  mouse({ name, button, x, y, ctrl }) {
    const screen = this.screen;
    // A click on the whale makes it blow.
    const at = this.pet;
    if (at && name === 'press' && button === 0 && x > at.col && y >= at.row && y < at.row + BODY && x < at.col + COLUMNS) { this.play('splash'); return; }
    if (button === 2) {
      if (name !== 'press') return;
      if (screen.selected) this.copySelected(); else if (!this.picker) this.pasteImage();
      return;
    }
    if (button !== 0) return;
    if (name === 'press') {
      const link = ctrl ? /^[(<["']*(https?:\/\/[^\s<>"']+?)[)\]>"'.,;:!?]*$/i.exec(screen.word(x, y)) : null;
      if (link) { browse(link[1]); return; }
      const last = this.click;
      const again = last && Date.now() - last.at < CLICK_MS && last.x === x && last.y === y;
      this.click = { at: Date.now(), x, y, count: again ? last.count % 3 + 1 : 1 };
      screen.press(x, y, this.click.count);
    } else if (name === 'drag') screen.drag(x, y);
    else if (screen.release()) this.flash('ctrl+c copies it');
  }
  // Only when you ask for it: selecting leaves the clipboard as it is.
  copySelected() {
    const text = this.screen.text();
    this.screen.selected = null;
    if (text) copy(text, this.out).then((ok) => { if (this.left) return; this.flash(ok ? 'Copied' : 'Could not copy'); this.draw(); });
  }
  stopWork() {
    if (this.own) { const child = this.own; if (process.platform === 'win32') cp.spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill()); else { try { process.kill(-child.pid); } catch (_) { child.kill(); } } return true; }
    if (!this.working) return false;
    if (this.ready) {
      if (this.working.stopping) return true;
      this.working.stopping = true;
      this.connection.send({ type: 'stop' });
    } else {
      this.takeBack();
      this.working = null;
    }
    return true;
  }
  pickerKey(key) {
    const p = this.picker;
    const n = p.items.length;
    const close = (value) => { this.picker = null; p.resolve(value); };
    if (key.name === 'up') p.at = (p.at + n - 1) % n;
    else if (key.name === 'down') p.at = (p.at + 1) % n;
    else if (key.name === 'enter') close(p.items[p.at].value);
    else if (key.name === 'escape' || key.name === 'interrupt') close(null);
    else if (key.name === 'text' && /^[1-9]$/.test(key.text) && p.items[Number(key.text) - 1]) close(p.items[Number(key.text) - 1].value);
  }

  // The list under the box: commands after "/", files after "@".
  findMenu() {
    const text = this.editor.text;
    if (text === this.noMenu) return;
    this.noMenu = null;
    const before = this.editor.parts.slice(0, this.editor.at).join('');
    const slash = /^\/([a-z]*)$/i.exec(text);
    if (slash) {
      const items = matching(slash[1]).map((c) => ({ label: '/' + c.name + (c.args ? ' <' + c.args + '>' : ''), detail: c.detail, value: c.name, args: c.args, needs: c.needs }));
      this.menu = items.length ? { kind: 'command', items, at: 0 } : null;
      return;
    }
    const dir = /^\/cd\s+(.*)$/i.exec(text);
    if (dir) {
      const items = folders(dir[1], this.cwd).map((f) => ({ label: f, value: f }));
      this.menu = items.length ? { kind: 'folder', items, at: 0 } : null;
      return;
    }
    const file = /^\/attach\s+@?([^\s]*)$/i.exec(text);
    if (file) {
      const items = fileList(this.cwd, () => { this.findMenu(); this.draw(); }).find(file[1]).map((f) => ({ label: f, value: f }));
      this.menu = items.length ? { kind: 'attach', items, at: 0 } : null;
      return;
    }
    const at = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (at) {
      const items = fileList(this.cwd, () => { this.findMenu(); this.draw(); }).find(at[1]).map((f) => ({ label: f, value: f }));
      this.menu = items.length ? { kind: 'file', items, at: 0, length: at[1].length + 1 } : null;
      return;
    }
    this.menu = null;
  }
  pick(menu, how) {
    const item = menu.items[menu.at];
    this.menu = null;
    if (menu.kind === 'command') {
      if (item.needs || (how === 'tab' && item.args)) { this.editor.set('/' + item.value + ' '); this.findMenu(); return; }
      if (how === 'tab') { this.editor.set('/' + item.value); this.noMenu = '/' + item.value; return; }
      this.editor.clear();
      this.command(item.value);
      return;
    }
    if (menu.kind === 'folder' || menu.kind === 'attach') {
      const name = menu.kind === 'folder' ? 'cd' : 'attach';
      if (how === 'tab') { this.editor.set('/' + name + ' ' + item.value); this.findMenu(); return; }
      this.editor.clear();
      this.command(name, item.value);
      return;
    }
    this.editor.remove(this.editor.at - menu.length, this.editor.at);
    this.editor.insert('@' + (/\s/.test(item.value) ? '"' + item.value + '"' : item.value) + ' ');
  }

  // --------------------------------------------------------------- drawing
  boxWidth() { return Math.max(10, this.screen.columns - 6); }
  list(items, at, keys, most = 0) {
    const st = this.st;
    const room = Math.max(3, Math.min(MENU_ROWS, this.screen.height - 9));
    const from = Math.max(0, Math.min(at - Math.floor(room / 2), items.length - room));
    const shown = items.slice(from, from + room);
    const col = Math.min(most ? Math.max(20, most) : Math.max(48, Math.min(90, this.screen.columns - 24)), Math.max(...items.map((i) => width(i.label))) + 3);
    const foot = keys ? [st.dim('    ' + (items.length > room ? at + 1 + ' of ' + items.length + ' · ' : '') + keys)] : [];
    return shown.map((item, i) => {
      const on = from + i === at;
      const label = item.detail ? cut(clean(item.label), col - 2) : clean(item.label);
      const line = label + (item.detail ? ' '.repeat(Math.max(1, col - width(label))) + item.detail : '');
      return on ? st.blue('  › ' + line) : st.dim('    ') + label + st.dim(line.slice(label.length));
    }).concat(foot);
  }
  statusLine() {
    const st = this.st;
    const pulse = PULSE[Math.floor(Date.now() / 240) % PULSE.length];
    if (this.fetching != null) return st.blue(pulse + ' Getting the browser that webllm needs, once: ' + this.fetching + '%');
    if (this.compacting && this.working && !this.need) return st.blue(pulse + ' Summing up the chat…') + st.dim('  ' + seconds(Date.now() - this.working.at) + ' · esc to stop');
    if (this.need) return st.yellow('● ' + this.need + ' in the small window') + st.dim(this.working ? ' to go on' : '');
    if (this.state.foreign) return st.yellow('● Blocked: a message here was not sent from this PC.') + st.dim(' /new starts a new chat');
    const waited = this.working && !this.working.stopping && this.quietSince && !this.script.run ? Date.now() - this.quietSince : 0;
    if (waited >= (this.state.busy ? STUCK_MS : SLOW_MS)) return st.yellow('● ' + (this.script.sizes.size ? 'DeepSeek has the result, but has not gone on yet' : 'Sent, but DeepSeek has not started to answer')) + st.dim('  ' + seconds(waited) + ' · esc to stop');
    const what = this.working && this.working.stopping ? 'Stopping' : this.opening ? this.status || 'Opening DeepSeek' : this.working ? this.script.doing() || (this.ready && !this.working.sent ? 'Sending' : 'Waiting for DeepSeek') : this.own ? 'Running' : '';
    if (!what) return this.unanswered ? st.yellow('● Your last message got no answer.') + st.dim(' /retry sends it again') : '';
    const tokens = this.script.tokens();
    return st.blue(pulse + ' ' + what + '…') + (this.working ? st.dim('  ' + seconds(Date.now() - this.working.at) + (tokens ? ' · ↓ ' + count(tokens) + ' tokens' : '') + ' · esc to stop') : this.own ? st.dim('  esc to stop') : '');
  }
  // Who has to do something now, for the line below the box.
  turn() {
    if (this.need || this.state.foreign || (!this.working && this.unanswered)) return ['waiting for you', 'yellow'];
    if (this.opening && !this.working) return ['starting', 'blue'];
    if (this.own || (this.working && (!this.ready || this.script.run || this.state.turn === 'app'))) return ['waiting for WebLLM', 'green'];
    return this.working ? ['waiting for DeepSeek', 'blue'] : ['idle', 'dim'];
  }
  // The same as the whale shows it.
  mood() {
    const [whose] = this.turn();
    if (whose === 'waiting for you') return 'alert';
    if (whose === 'idle') return Date.now() - this.awake > ASLEEP_MS ? 'sleep' : 'idle';
    if (whose === 'waiting for WebLLM') return 'wait';
    return whose === 'starting' || /^Writing/.test(this.script.doing()) ? 'swim' : 'think';
  }
  // Something it does once: 'splash' or 'hop'. That takes more pictures than usual.
  play(what) {
    this.once = { what, at: Date.now() };
    clearInterval(this.quick);
    if (!this.whale || !this.timer || this.left) return;
    this.quick = setInterval(() => {
      if (Date.now() - this.once.at > (what === 'hop' ? HOP_MS : SPLASH_MS)) clearInterval(this.quick);
      this.draw();
    }, QUICK_MS);
  }
  // A small window has no room for the whale.
  roomy() { return this.whale && this.screen.columns >= 80 && this.screen.height >= 18; }
  // What happens now, below the chat, and the whale on the right end of the box.
  // The chat goes around it, with some space between them.
  scene(status, on, below) {
    this.pet = null;
    const foot = status ? [...wrap(status, this.script.max, { mark: true }), ''] : [];
    if (!this.roomy()) return { foot, pet: null };
    const col = this.boxWidth() + 5 - COLUMNS;
    const now = Date.now();
    const once = this.once ? { [this.once.what]: now - this.once.at } : {};
    const rows = whale(this.mood(), now - this.began, this.st, { ...once, left: now - (this.wrote || 0) < 1500 });
    if (!this.menu && this.screen.top === null) this.pet = { col, row: this.screen.height - below + on - BODY };
    return { foot, pet: { rows, col, on, tall: BODY + 1 } };
  }
  // How things are set, and how much room the chat has. A narrow window leaves out
  // what matters least.
  footer() {
    const { st, state: s, script } = this;
    const room = this.screen.columns - 3;
    const part = (keep, text, color = 'dim') => ({ keep, text, color });
    const known = (id) => s.switches.some((x) => x.id === id) || typeof this.want[id] === 'boolean';
    // What is on is there, and what is off is not: a narrow window drops the rest first.
    const set = (keep, id, name) => (known(id) && this.isOn(id) ? [part(keep, name, 'blue')] : []);
    // DeepSeek counts when an answer is done; until then the rest is estimated.
    const more = this.working ? Math.max(0, script.tokens() - this.counted) : 0;
    const used = (s.usage ? s.usage.tokens : 0) + more;
    const max = (s.usage && s.usage.max) || s.max || 0;
    // Who has to do something is on the right, below the end of the box.
    const whose = part(12, '● ' + this.turn()[0], this.turn()[1]);
    const parts = this.hint ? [part(13, cut(this.hint, room), 'yellow'), whose] : [whose, ...set(9, 'deepthink', 'DeepThink'), ...set(8, 'search', 'Search'), ...(this.sandboxed() ? [part(10, 'sandbox', 'yellow')] : []),
      ...(this.branch ? [part(7, 'git:' + this.branch)] : []),
      // A site that gives no count: then only what is coming in.
      ...(!s.usage && !more && this.chattedBefore ? [] : [part(6, (more ? '~' : '') + (max ? tokensLeft(used, max) : count(used) + ' tokens'))]),
      ...(max && used / max >= 0.8 ? [part(13, '/compact makes room')] : []),
      ...((s.apps || []).length ? [part(2, s.apps.length + ' running · /apps')] : [])];
    while (parts.length > 1 && width(parts.map((p) => p.text).join(' · ')) + 2 > room) parts.splice(parts.indexOf(parts.reduce((least, p) => (p.keep < least.keep ? p : least))), 1);
    const left = parts.filter((p) => p !== whose);
    const line = '  ' + left.map((p) => st[p.color](p.text)).join(st.dim(' · '));
    if (left.length === parts.length) return line;
    return line + ' '.repeat(Math.max(left.length ? 2 : 0, this.boxWidth() + 5 - width(line) - width(whose.text))) + st[whose.color](whose.text);
  }
  draw() {
    if (this.left || this.resizing) return;
    if (this.state.foreign && this.asked !== this.state.foreign && !this.picker && !this.working && this.ready) { this.foreignQuestion(); return; }
    const st = this.st;
    const lines = [];
    if (this.picker) {
      const p = this.picker;
      const max = this.screen.columns - 2;
      lines.push(...p.title.flatMap((l) => wrap(l, max, { first: '  ', rest: '  ' })), '', ...this.list(p.items, p.at, '', p.most), '', st.dim('  ↑↓ choose · enter to take it · esc to cancel'));
      this.screen.frame({ lower: lines });
      return;
    }
    const inner = this.boxWidth();
    const { rows, cursor } = this.editor.layout(inner);
    const most = Math.max(3, Math.floor(this.screen.height / 3));
    const from = Math.max(0, Math.min(cursor.row - most + 1, rows.length - most));
    const shownRows = rows.slice(from, from + most);
    const status = this.statusLine();
    // The list lies on the chat, so the box stays where it is.
    const over = this.menu ? ['', ...this.list(this.menu.items, this.menu.at, '↑↓ choose · tab complete · enter ' + (this.menu.kind === 'command' ? 'run' : 'take'))] : [];
    const free = inner - 28 - (this.roomy() ? COLUMNS + 2 : 0);
    if (this.attached.length) lines.push(cut(st.dim('  ' + this.attached.map(fileMark).join(' ')), free) + st.dim('  backspace removes'));
    if (this.state.queued) lines.push(cut(st.dim('› ' + clean(this.state.queued).split('\n')[0]), free) + st.dim('  waits for DeepSeek · ↑ to edit'), '');
    const edge = st[this.working ? 'dim' : 'blue'];
    lines.push(edge('╭' + '─'.repeat(inner + 4) + '╮'));
    const top = lines.length;
    shownRows.forEach((row, i) => {
      const first = i === 0 && from === 0;
      const empty = first && rows.length === 1 && !row;
      const words = empty && !this.chatted ? st.dim('Ask DeepSeek, or give it a task') : row;
      lines.push(edge('│ ') + (first ? st.blue('› ') : '  ') + words + ' '.repeat(Math.max(0, inner - width(words))) + edge(' │'));
    });
    lines.push(edge('╰' + '─'.repeat(inner + 4) + '╯'), this.footer());
    const { foot, pet } = this.scene(status, top - 1, lines.length);
    const upper = [...this.script.live(this.screen.height - lines.length - foot.length), ...foot];
    this.screen.frame({ upper, over, lower: lines, pet, cursor: { row: top + cursor.row - from, col: 4 + cursor.col } });
  }

  leave() {
    if (this.left) return;
    this.script.settle();
    this.left = true;
    clearInterval(this.timer);
    clearInterval(this.quick);
    this.screen.end();
    if (this.own) this.stopWork();
    for (const app of this.state.apps || []) this.out.write(this.st.dim('  Stopped ' + clean(app.command).split('\n')[0]) + '\n');
    if (this.chattedBefore) this.out.write(this.st.dim('  webllm -c goes on with this chat') + '\n');
    this.out.write('\x1b[?2004l\x1b]0;\x07');
    try { this.input.setRawMode(false); } catch (_) { /* already gone */ }
    this.input.pause();
    if (this.connection) this.connection.end();
    this.finish(0);
  }
}

function browse(url) {
  const [exe, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  cp.spawn(exe, args, { stdio: 'ignore', detached: true }).on('error', () => { /* no browser */ }).unref();
}
// On Linux the program for it depends on the desktop, and may be missing. Then
// the terminal is asked to do it, which also works over ssh.
async function copy(text, out) {
  if (process.platform === 'win32') return copyWith('clip.exe', [], Buffer.from('\ufeff' + text, 'utf16le'));
  if (process.platform === 'darwin') return copyWith('pbcopy', [], Buffer.from(text), { ...process.env, LC_ALL: 'en_US.UTF-8' }); // else accents can break
  if (process.env.WAYLAND_DISPLAY && await copyWith('wl-copy', [], Buffer.from(text))) return true;
  if (process.env.DISPLAY && await copyWith('xclip', ['-selection', 'clipboard'], Buffer.from(text))) return true;
  out.write('\x1b]52;c;' + Buffer.from(text).toString('base64') + '\x07');
  return true;
}
function copyWith(exe, args, data, env = process.env) {
  return new Promise((resolve) => {
    const child = cp.spawn(exe, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, env });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.on('error', () => { /* close says so */ });
    child.stdin.end(data);
  });
}

module.exports = { Tui, gitBranch };
