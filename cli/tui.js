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
const { cut, clean, width } = require('./text');
const { Screen } = require('./screen');
const { Transcript, seconds } = require('./transcript');
const { Editor, readKeys } = require('./editor');
const { connect, trusted, trust, history, remember } = require('./client');
const { fileList, mentioned, readFiles } = require('./files');

const COMMANDS = [
  { name: 'new', detail: 'Start a new chat' },
  { name: 'resume', detail: 'Go back to an earlier chat in this folder' },
  { name: 'think', detail: 'Turn DeepThink on or off' },
  { name: 'search', detail: 'Turn web search on or off' },
  { name: 'copy', detail: 'Copy the last answer' },
  { name: 'login', detail: 'Open DeepSeek’s sign-in window' },
  { name: 'help', detail: 'Keys and commands' },
  { name: 'exit', detail: 'Leave' }
];
const HELP = [
  ['enter', 'send; while DeepSeek works, queue for its next step'],
  ['ctrl+j, \\ enter', 'new line'],
  ['esc', 'stop DeepSeek'],
  ['up, down', 'earlier messages; up also takes a queued message back'],
  ['@', 'pick a file of this folder'],
  ['!command', 'run a command yourself; DeepSeek sees it with your next message'],
  ['ctrl+o', 'show all output of the last command'],
  ['ctrl+c twice', 'leave']
];
const PULSE = ['·', '•', '●', '•'];
const MENU_ROWS = 8;

const tilde = (dir) => {
  const home = os.homedir();
  return dir.toLowerCase() === home.toLowerCase() ? '~' : dir.toLowerCase().startsWith(home.toLowerCase() + path.sep) ? '~' + dir.slice(home.length) : dir;
};
function ago(at) {
  const s = (Date.now() - at) / 1000;
  if (s < 90) return 'just now';
  if (s < 5400) return Math.round(s / 60) + ' min ago';
  if (s < 129600) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' days ago';
}
function gitBranch(cwd) {
  for (let dir = cwd; ;) {
    try {
      const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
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
    this.screen = new Screen(output);
    this.out = output;
    this.script = new Transcript({ st, columns: () => this.screen.columns, print: (lines) => this.screen.print(lines) });
    this.script.agentic = options.agentic;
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
    this.hint = '';
    this.done = new Promise((resolve) => { this.finish = resolve; });
  }

  async start() {
    const st = this.st;
    this.input.setRawMode(true);
    this.input.resume();
    this.out.write('\x1b[?2004h');
    const feed = readKeys((key) => { this.onKey(key); this.draw(); });
    this.input.on('data', (chunk) => feed(chunk.toString('utf8')));
    this.out.on('resize', () => this.draw());
    this.branch = gitBranch(this.cwd);
    this.timer = setInterval(() => this.draw(), 120);
    this.status = 'Starting';
    this.draw();
    if (this.options.agentic && !trusted(this.cwd)) {
      const connection = await this.link();
      if (!connection) return this.done;
      const answer = await this.trustQuestion(connection.hello.sandbox !== false);
      if (answer === 'leave') { this.leave(); return this.done; }
      if (answer === 'chat') this.options.agentic = this.script.agentic = false; else trust(this.cwd);
    }
    this.screen.print([st.blue(st.bold('◆ WebLLM')) + st.dim('  DeepSeek in ' + tilde(this.cwd)),
      st.dim(this.options.agentic ? '  It runs commands itself. /help lists the keys.' : '  Chat only: it runs no commands. /help lists the keys.'), '']);
    if (this.options.prompt) this.submit(this.options.prompt, this.options.files);
    this.open(this.options.resume === 'last' ? 'last' : null);
    if (this.options.resume === 'pick') this.command('resume');
    return this.done;
  }

  async link() {
    if (this.connection && !this.connection.closed) return this.connection;
    if (!this.linking) {
      this.linking = connect().then((connection) => {
        this.connection = connection;
        connection.on('message', (msg) => { if (connection === this.connection) { this.onMessage(msg); this.draw(); } });
        connection.on('close', () => {
          if (connection !== this.connection || this.left) return;
          this.ready = false;
          this.opening = false;
          this.status = '';
          this.script.settle();
          this.script.problem('WebLLM closed. Your next message opens this chat again.');
          this.working = null;
          this.draw();
        });
        return connection;
      }).finally(() => { this.linking = null; });
    }
    try { return await this.linking; } catch (error) {
      this.status = '';
      this.script.problem(error.message);
      this.draw();
      return null;
    }
  }
  async open(resume) {
    this.ready = false;
    this.opening = true;
    this.status = 'Starting';
    const connection = await this.link();
    if (!connection) { this.opening = false; return; }
    this.last = resume;
    connection.send({ type: 'open', cwd: this.cwd, agentic: this.options.agentic, resume, think: this.want.deepthink, search: this.want.search });
  }

  // ---------------------------------------------------------- from the app
  onMessage(msg) {
    const script = this.script;
    switch (msg.type) {
      case 'status': this.status = msg.text; break;
      case 'need': this.need = msg.need ? msg.title : ''; break;
      case 'opened':
        this.ready = true;
        this.opening = false;
        this.status = '';
        script.agentic = msg.agentic;
        if (msg.history.length) this.showHistory(msg);
        this.flushPending();
        break;
      case 'state':
        this.state = msg;
        this.out.write('\x1b]0;' + clean(msg.title && this.chatted ? msg.title : 'WebLLM').replace(/\n/g, ' ').slice(0, 80) + '\x07');
        break;
      case 'reply': script.reply(msg); break;
      case 'run': script.started(msg); break;
      case 'output': script.output(msg); break;
      case 'ran': script.ran(msg); break;
      // Said already by the command itself.
      case 'notice': if (!/^Sandbox: |^Agentic mode did not run/.test(msg.text)) script.note(msg.text, msg.level === 'warn' ? 'yellow' : 'dim'); break;
      case 'held': this.held = msg; script.held(); break;
      case 'done': this.turnDone(msg); break;
      case 'signedin': script.note('You are signed in to DeepSeek.'); break;
      case 'chats': if (this.onChats) this.onChats(msg.chats); break;
      case 'error':
        this.opening = false;
        this.status = '';
        this.need = '';
        this.working = null;
        if (this.pending.length) this.editor.set(this.pending.map((p) => p.text).join('\n\n'));
        this.pending = [];
        script.problem(msg.message);
        break;
      default: break;
    }
  }
  showHistory(msg) {
    const st = this.st;
    const turns = msg.history.filter((m) => m.markdown.trim());
    // From the last two messages of yours; not the instructions and results.
    const own = (m) => m.role === 'user' && !/^(LLM2Shell |Not (allowed|executed): |### LLM2Shell)/.test(m.markdown) && m.markdown.trim();
    const task = (t) => { const m = /\\?\[Part 1: my task\\?\]\s*([\s\S]*?)\s*\\?\[Part 2: system prompt\\?\]/.exec(t); return m ? m[1] : t; };
    const mine = turns.map((m, i) => (own(m) ? i : -1)).filter((i) => i !== -1);
    this.chatted = true;
    this.screen.print([st.dim('  ' + (msg.title || 'Earlier chat')), '']);
    const agentic = this.script.agentic;
    this.script.agentic = false; // its commands ran before: show them as text
    turns.slice(mine.length ? mine[Math.max(0, mine.length - 2)] : -2).forEach((m, i) => {
      if (m.role === 'user') { if (own(m)) this.script.user(task(m.markdown).replace(/\s*\(WebLLM[^)]*\)/g, '')); } else this.script.reply({ id: 'h' + i, markdown: m.markdown, done: true });
    });
    const answer = this.script.answer;
    this.script.reset();
    this.script.answer = answer;
    this.script.agentic = agentic;
  }
  turnDone(msg) {
    const script = this.script;
    const held = this.held;
    this.held = null;
    script.over(msg.text);
    this.working = null;
    this.need = '';
    if (msg.stopped) script.note('Stopped.');
    else if (!msg.ok) script.problem(msg.message || 'DeepSeek did not answer.');
    else if (msg.commands || msg.ms > 20000) script.note('Worked for ' + seconds(msg.ms));
    if (held && held.command) this.heldQuestion(held);
  }

  // ------------------------------------------------------------- questions
  ask(title, items, at = 0) {
    return new Promise((resolve) => { this.picker = { title, items, at, resolve }; this.draw(); });
  }
  trustQuestion(sandbox) {
    const whole = this.cwd.toLowerCase() === os.homedir().toLowerCase() || path.dirname(this.cwd) === this.cwd;
    return this.ask([this.st.bold('Let DeepSeek work in ' + tilde(this.cwd) + '?'),
      this.st.dim('It runs commands on this PC by itself, without asking each time.'),
      this.st[sandbox ? 'dim' : 'yellow'](sandbox ? 'They can write only inside this folder' + (whole ? ', which is a very big one: everything in it.' : '.') : 'The sandbox is off in WebLLM, so they can change any of your files.')],
    [{ label: 'Yes, work here', value: 'yes' }, { label: 'No commands, only chat', value: 'chat' }, { label: 'Leave', value: 'leave' }]).then((v) => v || 'leave');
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
  submit(text, files) {
    const own = this.ran.length ? this.ran.map((r) => 'I ran `' + r.command + '` in ' + this.cwd + ':\n```\n' + r.output + '\n```').join('\n\n') + '\n\n' : '';
    this.ran = [];
    this.chatted = true;
    // DeepSeek reads the files you name itself; without commands they go along.
    const named = this.script.agentic ? [] : mentioned(text, this.cwd);
    let read = [];
    try { read = readFiles(named); } catch (error) { this.script.note(error.message, 'yellow'); }
    const message = { text: own + text, files: [...(files || []), ...read] };
    if (this.working && this.ready) { this.connection.send({ type: 'send', ...message }); this.state.queued = text; this.queuedText = text; return; }
    this.script.user(text);
    if (this.ready) this.deliver(message);
    else {
      this.pending.push(message);
      this.working = this.working || { at: Date.now() };
      if (!this.opening && this.started) this.open(this.chattedBefore ? 'last' : null);
    }
    this.started = true;
  }
  deliver(message) {
    this.chattedBefore = true;
    this.working = { at: Date.now() };
    this.connection.send({ type: 'send', ...message });
  }
  flushPending() {
    const list = this.pending;
    this.pending = [];
    if (list.length) this.deliver({ text: list.map((m) => m.text).join('\n\n'), files: list.flatMap((m) => m.files) });
  }
  enter() {
    const editor = this.editor;
    const text = editor.full.trim();
    if (!text) return;
    if (editor.parts[editor.at - 1] === '\\') { editor.key({ name: 'backspace' }); editor.insert('\n'); return; }
    editor.clear();
    if (this.typed[this.typed.length - 1] !== text) { this.typed.push(text); remember(this.typed); }
    editor.back = this.typed.length;
    const command = /^\/([a-z]+)\s*$/i.exec(text);
    if (command) { this.command(command[1].toLowerCase()); return; }
    if (/^!\s*\S/.test(text)) { this.shell(text.replace(/^!\s*/, '')); return; }
    this.submit(text);
  }

  async command(name) {
    const script = this.script;
    const busy = () => { if (this.working) script.note('Wait for DeepSeek, or press esc to stop it first.', 'yellow'); return Boolean(this.working); };
    switch (name) {
      case 'new': case 'clear':
        if (busy()) return;
        script.reset();
        this.chatted = this.chattedBefore = false;
        this.screen.print([this.st.dim('─'.repeat(Math.min(40, this.screen.columns - 1))), '']);
        this.open(null);
        return;
      case 'resume': {
        if (busy()) return;
        const connection = await this.link();
        if (!connection) return;
        const chats = await new Promise((resolve) => { this.onChats = resolve; connection.send({ type: 'chats', cwd: this.cwd }); });
        if (!chats.length) { script.note('There is no earlier chat in this folder.'); return; }
        const url = await this.ask([this.st.bold('Go back to')], chats.slice(0, 50).map((c) => ({ label: c.title || 'Untitled', detail: ago(c.at), value: c.url })));
        if (!url) return;
        script.reset();
        this.chattedBefore = true;
        this.open(url);
        return;
      }
      case 'think': case 'search': {
        const id = name === 'think' ? 'deepthink' : 'search';
        const label = name === 'think' ? 'DeepThink' : 'Search';
        if (busy()) return;
        const now = this.state.switches.find((s) => s.id === id);
        const on = !(now ? now.on : this.want[id]);
        this.want[id] = on;
        if (this.ready) this.connection.send({ type: 'switch', id, on });
        script.note(label + (on ? ' on' : ' off'));
        return;
      }
      case 'copy': {
        if (!script.answer) { script.note('There is no answer yet.'); return; }
        const ok = await copy(script.answer);
        script.note(ok ? 'Copied.' : 'Could not copy.');
        this.draw();
        return;
      }
      case 'login':
        if (this.ready) this.connection.send({ type: 'login' });
        else if (!this.opening) this.open(this.chattedBefore ? 'last' : null);
        return;
      case 'help': {
        const pad = (s) => s + ' '.repeat(Math.max(1, 18 - width(s)));
        this.screen.print([...COMMANDS.map((c) => '  ' + this.st.blue(pad('/' + c.name)) + this.st.dim(c.detail)), '',
          ...HELP.map(([k, d]) => '  ' + pad(k) + this.st.dim(d)), '']);
        return;
      }
      case 'exit': case 'quit': this.leave(); return;
      default: script.note('There is no /' + name + '. Type / to see the commands.', 'yellow');
    }
  }
  // !command: you run it here; DeepSeek hears of it with your next message.
  shell(command) {
    if (this.working || this.script.run) { this.script.note('Wait for DeepSeek, or press esc to stop it first.', 'yellow'); return; }
    const win = process.platform === 'win32';
    const id = 'own';
    this.script.started({ id, command });
    const at = Date.now();
    const child = win
      ? cp.spawn('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command], { cwd: this.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : cp.spawn('/bin/sh', ['-c', command], { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    this.own = child;
    let output = '';
    const add = (d) => { output += d.toString('utf8'); this.script.output({ id, data: d.toString('utf8') }); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const over = (code) => {
      if (this.own !== child) return;
      this.own = null;
      this.script.ran({ id, exitCode: code, ms: Date.now() - at, status: code == null ? 'stopped' : '' });
      this.ran.push({ command, output: clean(output).trim().slice(-20000) });
      this.draw();
    };
    child.on('error', (error) => { add(Buffer.from(error.message)); over(1); });
    child.on('close', over);
  }

  // ------------------------------------------------------------------ keys
  onKey(key) {
    if (this.left) return;
    if (key.name !== 'interrupt') this.hint = '';
    if (key.name === 'redraw') { this.screen.clear(); return; }
    if (this.picker) { this.pickerKey(key); return; }
    if (key.name === 'interrupt') {
      if (this.editor.parts.length) { this.editor.clear(); this.menu = null; return; }
      if (this.stopWork()) return;
      if (this.hint === 'ctrl+c again to leave') { this.leave(); return; }
      this.hint = 'ctrl+c again to leave';
      clearTimeout(this.hintTimer);
      this.hintTimer = setTimeout(() => { this.hint = ''; }, 2000);
      return;
    }
    if (key.name === 'eof') { if (!this.editor.parts.length) this.leave(); return; }
    if (key.name === 'expand') { if (!this.script.expand()) this.hint = 'no command has run yet'; return; }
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
      this.editor.set(this.queuedText || this.state.queued);
      this.state.queued = '';
      this.connection.send({ type: 'unqueue' });
      return;
    }
    this.editor.key(key, this.boxWidth());
    this.findMenu();
  }
  stopWork() {
    if (this.own) { const child = this.own; if (process.platform === 'win32') cp.spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill()); else child.kill(); return true; }
    if (!this.working) return false;
    if (this.ready) {
      if (this.working.stopping) return true;
      this.working.stopping = true;
      this.connection.send({ type: 'stop' });
    } else {
      this.editor.set(this.pending.map((p) => p.text).join('\n\n'));
      this.pending = [];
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
      const items = COMMANDS.filter((c) => c.name.startsWith(slash[1].toLowerCase())).map((c) => ({ label: '/' + c.name, detail: c.detail, value: c.name }));
      this.menu = items.length ? { kind: 'command', items, at: 0 } : null;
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
      if (how === 'tab') { this.editor.set('/' + item.value); this.noMenu = '/' + item.value; return; }
      this.editor.clear();
      this.command(item.value);
      return;
    }
    this.editor.remove(this.editor.at - menu.length, this.editor.at);
    this.editor.insert('@' + (/\s/.test(item.value) ? '"' + item.value + '"' : item.value) + ' ');
  }

  // --------------------------------------------------------------- drawing
  boxWidth() { return Math.max(10, Math.min(this.screen.columns - 1, 120) - 6); }
  list(items, at) {
    const st = this.st;
    const from = Math.max(0, Math.min(at - Math.floor(MENU_ROWS / 2), items.length - MENU_ROWS));
    const shown = items.slice(from, from + MENU_ROWS);
    const col = Math.min(48, Math.max(...shown.map((i) => width(i.label))) + 3);
    return shown.map((item, i) => {
      const on = from + i === at;
      const label = item.detail ? cut(clean(item.label), col - 2) : clean(item.label);
      const line = label + (item.detail ? ' '.repeat(Math.max(1, col - width(label))) + item.detail : '');
      return on ? st.blue('  › ' + line) : st.dim('    ') + label + st.dim(line.slice(label.length));
    });
  }
  statusLine() {
    const st = this.st;
    const pulse = PULSE[Math.floor(Date.now() / 240) % PULSE.length];
    if (this.need) return st.yellow('● ' + this.need + ' in the small window') + st.dim(this.working ? ' to go on' : '');
    const what = this.working && this.working.stopping ? 'Stopping' : this.opening ? this.status || 'Opening DeepSeek' : this.working ? this.script.doing() || 'Waiting for DeepSeek' : this.own ? 'Running' : '';
    if (!what) return '';
    return st.blue(pulse + ' ' + what + '…') + (this.working ? st.dim('  ' + seconds(Date.now() - this.working.at) + ' · esc to stop') : this.own ? st.dim('  esc to stop') : '');
  }
  footer() {
    const s = this.state;
    const on = (id, label) => { const x = s.switches.find((i) => i.id === id); return (x ? x.on : this.want[id]) ? label : ''; };
    const used = s.usage && s.usage.max ? Math.round(s.usage.tokens / s.usage.max * 100) : 0;
    const parts = [this.hint, this.branch, on('deepthink', 'DeepThink'), on('search', 'Search'), this.script.agentic ? '' : 'chat only', used ? 'context ' + used + '%' : ''];
    return this.st.dim('  ' + (parts.filter(Boolean).join(' · ') || '/ for commands'));
  }
  draw() {
    if (this.left) return;
    const st = this.st;
    const lines = [];
    if (this.picker) {
      const p = this.picker;
      const max = this.screen.columns - 2;
      lines.push(...p.title.map((l) => cut('  ' + l, max)), '', ...this.list(p.items, p.at), '', st.dim('  enter to choose · esc to cancel'));
      this.screen.live(lines);
      return;
    }
    const inner = this.boxWidth();
    const { rows, cursor } = this.editor.layout(inner);
    const most = Math.max(3, Math.floor(this.screen.height / 3));
    const from = Math.max(0, Math.min(cursor.row - most + 1, rows.length - most));
    const shownRows = rows.slice(from, from + most);
    const status = this.statusLine();
    const below = this.menu ? this.list(this.menu.items, this.menu.at) : [this.footer()];
    const fixed = shownRows.length + 2 + below.length + (status ? 2 : 0) + (this.state.queued ? 2 : 0);
    lines.push(...this.script.live(this.screen.height - fixed - 3));
    if (status) lines.push(status, '');
    if (this.state.queued) lines.push(cut(st.dim('› ' + clean(this.state.queued).split('\n')[0]), inner) + st.dim('  queued · ↑ to edit'), '');
    const edge = st[this.working ? 'dim' : 'blue'];
    lines.push(edge('╭' + '─'.repeat(inner + 4) + '╮'));
    const top = lines.length;
    shownRows.forEach((row, i) => {
      const first = i === 0 && from === 0;
      const empty = first && rows.length === 1 && !row;
      const words = empty && !this.chatted ? st.dim('Ask DeepSeek, or give it a task') : row;
      lines.push(edge('│ ') + (first ? st.blue('› ') : '  ') + words + ' '.repeat(Math.max(0, inner - width(words))) + edge(' │'));
    });
    lines.push(edge('╰' + '─'.repeat(inner + 4) + '╯'), ...below);
    this.screen.live(lines, { row: top + cursor.row - from, col: 4 + cursor.col });
  }

  leave() {
    if (this.left) return;
    this.script.settle();
    this.left = true;
    clearInterval(this.timer);
    this.screen.end();
    if (this.own) this.own.kill();
    if (this.chattedBefore) this.out.write(this.st.dim('  webllm -c goes on with this chat') + '\n');
    this.out.write('\x1b[?2004l\x1b]0;\x07');
    try { this.input.setRawMode(false); } catch (_) { /* already gone */ }
    this.input.pause();
    if (this.connection) this.connection.end();
    this.finish(0);
  }
}

function copy(text) {
  const [exe, data] = process.platform === 'win32' ? ['clip.exe', Buffer.from('\ufeff' + text, 'utf16le')] : [process.platform === 'darwin' ? 'pbcopy' : 'xclip', Buffer.from(text)];
  return new Promise((resolve) => {
    const child = cp.spawn(exe, exe === 'xclip' ? ['-selection', 'clipboard'] : [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.on('error', () => { /* close says so */ });
    child.stdin.end(data);
  });
}

module.exports = { Tui, COMMANDS };
