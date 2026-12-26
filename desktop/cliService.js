'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The app's side of the `webllm` command (cli/). A terminal connects over a
 * pipe and gets a DeepSeek chat of its own: a page in the app's browser, out
 * of sight, driven through the bridge the way the app's window drives its
 * chats. When the page needs you (a sign-in, a human check) it opens in a
 * small window, and goes away once that is done.
 *
 * From the terminal: hello, open, login, send, queue, unqueue, stop, run,
 * switch, chats. To it: hello, status, need, opened, state, reply, run,
 * output, ran, notice, held, done, error, chats.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { pipePath, readMessages, writeMessage } = require('../cli/pipe');

// The command talks to DeepSeek only. WEBLLM_CLI_SITE is for testing it
// without sending DeepSeek anything.
const SITE = process.env.WEBLLM_CLI_SITE === 'gemini' ? 'gemini' : 'deepseek';
const NAME = SITE === 'gemini' ? 'Gemini' : 'DeepSeek';
const APP_BROWSER = 'WebLLM'; // what the app's own extension calls its browser
const IDLE_MS = 10 * 60 * 1000; // an app without a window stays this long after the last command
const TICK_MS = 250;
const SETTLE_MS = 1500;      // quiet this long after an answer: it is the last one
const COMMAND_MS = 15000;    // the same for an answer with a command, which should have run
const NO_ANSWER_MS = 90000;
const PROBLEM_MS = 20000;    // an error on the page that stays this long ends the turn
// Sites pass through their sign-in address, and Cloudflare's check often
// passes by itself: only what stays opens the window.
const NEED_MS = { signin: 800, human: 800, page: 5000 };
const NEED_TITLES = { signin: 'Sign in to ' + NAME, human: 'Confirm you are human' };
const SHELL_FENCE = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:bash|sh|zsh|shell|powershell|pwsh|ps1|cmd|bat|batch)\b/im;
const TOOL_CALL = /<[^>\n]{0,40}(?:tool|invoke|function)/i;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const indexOf = (id) => Number(String(id).slice(1)) || 0;
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * @param {object} deps
 * @param {object} deps.appBrowser   desktop/appBrowser.js
 * @param {() => object} deps.getBridge  the app's BridgeClient
 * @param {() => Promise} deps.startBridge  starts a bridge that allows Agentic mode
 * @param {() => Promise} deps.restartBridge
 * @param {() => boolean} deps.hasWindow
 * @param {() => object} deps.sandbox  { enabled, defaultRoot } as last set in the window
 * @param {() => string} deps.chatsFile  where the chats started here are listed
 * @param {() => void} deps.onIdle
 */
function createCliService(deps) {
  const { appBrowser, getBridge, version, times = {} } = deps;
  const settleMs = times.settle || SETTLE_MS;
  const chats = new Set();
  const calls = new Map(); // reqId -> resolve
  let tabs = [];
  let extensions = [];
  let apps = [];
  let server = null;
  let idleTimer = null;

  // ------------------------------------------------------------- bridge
  function onBridge(msg) {
    const call = msg.reqId && calls.get(msg.reqId);
    if (call) { calls.delete(msg.reqId); call(msg); return; }
    if (msg.type === 'tabs') tabs = msg.tabs || [];
    else if (msg.type === 'extensions') extensions = msg.extensions || [];
    else if (msg.type === 'apps') { apps = msg.apps || []; for (const chat of chats) chat.report(); }
    for (const chat of chats) chat.onBridge(msg);
  }
  function onStatus() {
    const hello = getBridge().hello;
    tabs = (hello && hello.tabs) || [];
    extensions = (hello && hello.extensions) || [];
    apps = (hello && hello.apps) || [];
  }
  const online = () => getBridge().status.state === 'online' && Boolean(getBridge().hello);
  const appExtension = () => extensions.find((e) => e.browser === APP_BROWSER) || null;
  function bridgeCall(msg, ms = 10000) {
    const reqId = 'cli_' + crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      const done = (reply) => { clearTimeout(timer); calls.delete(reqId); resolve(reply); };
      const timer = setTimeout(() => done({ type: 'error', message: 'The bridge did not answer.' }), ms);
      calls.set(reqId, done);
      if (!getBridge().send({ ...msg, reqId })) done({ type: 'error', message: 'The bridge is not connected.' });
    });
  }
  // Waits until test() is true. While paused() is, the time does not count.
  async function until(test, ms, paused) {
    let left = ms;
    for (;;) {
      if (test()) return true;
      if (left <= 0) return false;
      await wait(100);
      if (!paused || !paused()) left -= 100;
    }
  }

  // One start at a time, also with several terminals.
  let starting = null;
  function ensureBridge(agentic) {
    if (!starting) starting = bringUp(agentic).finally(() => { starting = null; });
    return starting;
  }
  async function bringUp(agentic) {
    let fresh = false;
    // The window turns the bridge on as it opens; without one nobody else does.
    if (!await until(online, times.online || (deps.hasWindow() ? 1500 : 400))) {
      const reply = await deps.startBridge();
      if (!reply.ok && !/already/i.test(reply.message || '')) throw new Error(reply.message);
      if (!await until(online, 20000)) throw new Error('The bridge did not start.');
      fresh = true;
    } else if (agentic && !getBridge().hello.allowAnyCommand) {
      // The app turned the bridge on without Agentic mode.
      if (tabs.some((t) => t.busy || t.working)) throw new Error('Another chat in WebLLM is working. Try again when it is done.');
      const reply = await deps.restartBridge();
      if (!reply.ok) throw new Error(reply.message || 'The bridge does not allow Agentic mode.');
      await until(() => !online(), 3000);
      if (!await until(() => online() && getBridge().hello.allowAnyCommand, 20000)) throw new Error('The bridge did not restart.');
      fresh = true;
    }
    // Without the window, nothing else tells a new bridge about the sandbox.
    if (fresh && !deps.hasWindow()) {
      const box = deps.sandbox();
      await bridgeCall({ type: 'sandbox.set', enabled: box.enabled !== false, defaultRoot: box.defaultRoot || '' });
    }
  }

  // -------------------------------------------------------- earlier chats
  function readChats() {
    try { const list = JSON.parse(fs.readFileSync(deps.chatsFile(), 'utf8')); return Array.isArray(list) ? list : []; } catch (_) { return []; }
  }
  function noteChat(entry) {
    const list = readChats().filter((c) => c && c.url !== entry.url);
    list.unshift(entry);
    try { fs.writeFileSync(deps.chatsFile(), JSON.stringify(list.slice(0, 200))); } catch (_) { /* resumed from DeepSeek's site instead */ }
  }
  const chatsIn = (cwd) => readChats().filter((c) => c && c.url && c.cwd && samePath(c.cwd, cwd));

  // -------------------------------------------------------- one terminal
  class Chat {
    constructor(send) {
      this.send = send;
      this.tabId = null;
      this.messages = new Map();
      this.runs = new Map();   // reqId -> { at }
      this.turn = null;
      this.need = '';          // what the page wants of you now, once it has lasted
      this.needSeen = { kind: '', at: 0 };
      this.away = false;       // you closed the small window
      this.closed = false;
      this.agentic = true;
      this.sent = '';          // the last state sent, so only changes go out
      this.wasQueued = false;
    }

    page() { return this.tabId == null ? null : appBrowser.list().find((p) => p.tabId === this.tabId) || null; }
    // Its key changes when the extension reconnects; its page does not.
    tab() { return this.tabId == null ? null : tabs.find((t) => t.tabId === this.tabId && t.browser === APP_BROWSER) || null; }
    newest() {
      let last = null;
      for (const m of this.messages.values()) if (!last || indexOf(m.id) > indexOf(last.id)) last = m;
      return last;
    }
    fail(message, code) { this.send({ type: 'error', message, code: code || '' }); }

    // A request to the page, tried again while it is loading or waits for you.
    async ask(action, payload, ms = 15000) {
      for (let tries = 0; ;) {
        const tab = this.tab();
        const reply = tab ? await getBridge().request({ type: 'tab.request', key: tab.key, action, payload: payload || {} }, ms)
          : { ok: false, message: NAME + '’s page is not connected.' };
        if (reply.ok || this.closed) return reply;
        if (this.wants()) {
          await until(() => !this.wants() || this.away || this.closed, 1000, () => true);
          if (this.away) return { ok: false, message: this.needText(), code: 'need' };
          tries = 0;
        } else if (++tries >= 12 || !/not found|not connected|disconnected|no longer open|did not answer/i.test(reply.message || '')) return reply;
        await wait(700);
      }
    }

    // ------------------------------------------- when the page needs you
    wants() {
      const page = this.page();
      if (page && page.needs) return page.needs;
      const tab = this.tab();
      return (tab && tab.needs) || '';
    }
    needText() { return NAME + (this.wants() === 'human' ? ' needs you to confirm you are human' : ' needs you to sign in') + '. Type /login, or run webllm login, to open it again.'; }
    checkNeed() {
      const kind = this.wants();
      const now = Date.now();
      if (kind !== this.needSeen.kind) this.needSeen = { kind, at: now };
      const lasted = now - this.needSeen.at;
      if (!kind) {
        if (this.need && lasted >= (times.needOver || SETTLE_MS)) {
          this.need = '';
          this.away = false;
          appBrowser.closePopup(this.tabId);
          this.send({ type: 'need', need: '' });
        }
        return;
      }
      const page = this.page();
      const hold = times.need || (kind === 'human' && page && page.needs ? NEED_MS.page : NEED_MS[kind]);
      if (this.away || lasted < hold) return;
      if (this.need === kind && page && page.popup) return;
      this.need = kind;
      if (page && page.popup) appBrowser.closePopup(this.tabId); // for its new title
      appBrowser.popup(this.tabId, NEED_TITLES[kind], () => {
        this.away = true;
        this.send({ type: 'need', need: '' });
        if (this.turn) this.finish({ ok: false, message: this.needText(), code: 'need' });
      });
      this.send({ type: 'need', need: kind, title: NEED_TITLES[kind] });
    }

    // ------------------------------------------------------------ opening
    // Opens the page and waits until its message box is there.
    async openPage(url, agentic) {
      this.send({ type: 'status', text: 'Opening ' + NAME });
      await ensureBridge(agentic);
      const started = await appBrowser.start();
      if (!started.ok) throw new Error(started.message);
      if (!appExtension()) getBridge().send({ type: 'pair.start', seconds: 120, reqId: 'cli_pair' });
      if (this.closed) return;
      const opened = await appBrowser.open(SITE, url, { own: true });
      if (!opened.ok) throw new Error(opened.message);
      this.tabId = opened.tabId;
      this.timer = setInterval(() => this.tick(), times.tick || TICK_MS);
      const ready = () => { const tab = this.tab(); return Boolean(tab && tab.connected !== false && tab.ready && !this.wants()); };
      const ok = await until(() => ready() || this.away || this.closed, times.open || 45000, () => Boolean(this.wants()));
      if (this.closed) return;
      if (this.away) { const error = new Error(this.needText()); error.code = 'need'; throw error; }
      if (!ok) {
        const tab = this.tab();
        throw new Error((tab && tab.problem) || (tab ? NAME + '’s page did not load.' : 'The page did not connect to WebLLM. Check your internet connection and try again.'));
      }
    }

    async open({ cwd, agentic, resume, think, search, mode: wanted }) {
      let from = null;
      if (resume) {
        from = resume === 'last' ? chatsIn(cwd)[0] : readChats().find((c) => c.url === resume);
        if (!from) throw new Error('There is no earlier chat in this folder.');
        if ([...chats].some((c) => c !== this && c.page() && c.page().url === from.url)) throw new Error('That chat is open in another terminal.');
      }
      this.cwd = cwd;
      this.agentic = from && !wanted ? from.agentic !== false : agentic !== false;
      // A chat that was only a chat has not been told how commands work.
      this.task = from ? from.task : '';
      this.untold = Boolean(from) && from.agentic === false && this.agentic;
      await this.openPage(from ? from.url : undefined, this.agentic);
      if (this.closed) return;
      if (!deps.hasWindow()) await this.ask('prefs', { resultsAsText: true });
      if (this.agentic) {
        // A terminal session that starts in the folder; the sandbox keeps writes in it.
        const reply = await bridgeCall({ type: 'session.create', name: path.basename(cwd) || cwd, cwd });
        if (!reply.session) throw new Error(reply.message || 'Could not open ' + cwd + '.');
        this.session = reply.session.id;
        const took = await this.ask('session', { sessionId: this.session, session: reply.session, workspace: reply.session.cwd });
        if (!took.ok) throw new Error(took.message);
      }
      if (from) {
        await this.ask('history');
        await until(() => this.messages.size > 0 || this.closed, times.open || 15000);
        if (this.closed) return;
        if (!this.messages.size) throw new Error(NAME + ' did not load that chat. It may have been deleted. Start a new one with webllm.');
        await wait(times.need || 700); // the rest of a long chat
      }
      for (const [id, on] of [['deepthink', think], ['search', search]]) if (typeof on === 'boolean') await this.flip(id, on);
      const mode = await this.ask('agentic', { on: this.agentic });
      if (!mode.ok) throw new Error(mode.message || 'Could not turn on Agentic mode.');
      this.opened = true;
      const history = [...this.messages.values()].sort((a, b) => indexOf(a.id) - indexOf(b.id))
        .map((m) => ({ role: m.role, markdown: m.markdown }));
      this.send({ type: 'opened', agentic: this.agentic, history, title: from ? from.title : '', task: this.task || '' });
      this.report(true);
    }

    async flip(id, on) {
      const reply = await this.ask('switch', { id, on }, 8000);
      if (!reply.ok) this.send({ type: 'notice', level: 'warn', text: reply.message || NAME + ' did not change ' + id + '.' });
      this.report();
      return reply.ok;
    }

    // -------------------------------------------------------------- turns
    begin() {
      const last = this.newest();
      this.turn = { base: last ? indexOf(last.id) : -1, at: Date.now(), idle: 0, waiting: Date.now(), trouble: 0, sending: true, commands: 0 };
      this.away = false;
      return this.turn;
    }
    finish(result) {
      const turn = this.turn;
      if (!turn) return;
      this.turn = null;
      const last = this.newest();
      const text = last && last.role === 'model' && indexOf(last.id) > turn.base ? last.markdown : '';
      this.send({ type: 'done', ok: true, text, commands: turn.commands, ms: Date.now() - turn.at, ...result });
    }
    async message({ text, files, name }) {
      if (!this.opened) { this.fail('The chat is not open yet.'); return; }
      if (this.turn) { this.queue({ text, files }); return; }
      const turn = this.begin();
      const list = Array.isArray(files) ? files : [];
      const first = !this.messages.size;
      if (first) this.task = String(name || text || '').trim().slice(0, 200);
      const brief = this.agentic && (first || this.untold);
      this.untold = false;
      const reply = await this.ask('send', { text: String(text || '') + (brief ? this.projectNotes() : ''), files: list, wait: true, brief }, list.length ? 150000 : 60000);
      turn.sending = false;
      turn.waiting = Date.now();
      if (this.turn === turn && !reply.ok) this.finish({ ok: false, message: reply.message || NAME + ' did not take the message.', code: reply.code || '' });
      else if (reply.ok && reply.message) this.send({ type: 'notice', level: 'warn', text: reply.message });
    }
    // A folder can have notes on its project (webllm's /init writes them).
    projectNotes() {
      const name = ['AGENTS.md', 'CLAUDE.md'].find((n) => { try { return fs.statSync(path.join(this.cwd, n)).isFile(); } catch (_) { return false; } });
      return name ? '\n\n(WebLLM: read ' + name + ' in this folder first. It has notes on this project.)' : '';
    }
    async queue({ text, files }) {
      const reply = await this.ask('queue', { text: String(text || ''), files: files || [] });
      if (!reply.ok) this.send({ type: 'notice', level: 'warn', text: reply.message || 'Could not queue the message.' });
      this.report();
    }
    // You let a command run that the safety net held. Its result goes to the AI.
    async run({ command, lang }) {
      if (this.turn || !this.opened) return;
      const turn = this.begin();
      const reply = await this.ask('run', { command: String(command || ''), lang: String(lang || '') });
      turn.sending = false;
      if (!reply.ok) this.finish({ ok: false, message: reply.message });
    }
    async stop() {
      const tab = this.tab();
      if (tab && tab.queued) await this.ask('unqueue');
      await this.ask('stop', {}, 5000);
      this.finish({ ok: false, stopped: true, message: 'Stopped.' });
    }

    // Is the answer complete, or stuck? Looked at a few times a second.
    tick() {
      if (this.closed) return;
      const page = this.page();
      if (!page) {
        if (this.turn) this.finish({ ok: false, message: NAME + '’s page was closed.' });
        return;
      }
      this.checkNeed();
      const turn = this.turn;
      if (!turn || turn.sending) return;
      const now = Date.now();
      const tab = this.tab();
      if (this.wants()) { turn.idle = 0; turn.waiting = now; turn.trouble = 0; return; }
      if (tab && (tab.busy || tab.working || tab.queued || this.runs.size)) { turn.idle = 0; turn.waiting = now; turn.trouble = 0; return; }
      if (!turn.idle) turn.idle = now;
      const last = this.newest();
      if (tab && last && last.role === 'model' && last.done && indexOf(last.id) > turn.base) {
        const asked = this.agentic && !turn.held && (SHELL_FENCE.test(last.markdown) || TOOL_CALL.test(last.markdown));
        if (now - turn.idle >= (asked ? times.command || COMMAND_MS : settleMs)) this.finish();
        return;
      }
      if (tab && tab.problem) {
        if (!turn.trouble) turn.trouble = now;
        if (now - turn.trouble >= (times.problem || PROBLEM_MS)) this.finish({ ok: false, message: tab.problem });
      } else turn.trouble = 0;
      if (this.turn && now - turn.waiting >= (times.answer || NO_ANSWER_MS)) this.finish({ ok: false, message: NAME + ' has not answered.' });
    }

    // ------------------------------------------------- what the page says
    onBridge(msg) {
      if (msg.type === 'tabs') { this.report(); return; }
      const tab = this.tab();
      if (!tab || msg.key !== tab.key) return;
      if (msg.type === 'chat.update') this.onUpdate(msg);
      else if (msg.type === 'term') this.onTerm(msg.event || {});
      else if (msg.type === 'notice') {
        const held = /^WebLLM held a command for you: it would ([\s\S]*?)\. Nothing ran\./.exec(msg.text || '');
        if (held && this.turn) {
          this.turn.held = true;
          this.send({ type: 'held', reason: held[1], ...this.lastCommand() });
        } else this.send({ type: 'notice', level: msg.level, text: msg.text });
      }
    }
    lastCommand() {
      const last = this.newest();
      const m = last && /^[ \t]*(`{3,}|~{3,})[ \t]*(\w+)[^\n]*\n([\s\S]*?)^[ \t]*\1/m.exec(last.markdown || '');
      return m ? { lang: m[2], command: m[3].replace(/\n$/, '') } : { lang: '', command: '' };
    }
    onUpdate(msg) {
      if (msg.reset) this.messages = new Map();
      for (const m of msg.messages || []) {
        const was = this.messages.get(m.id);
        const now = { id: m.id, role: m.role, markdown: m.markdown || '', done: m.done !== false, thinking: m.thinking || '', thinkSecs: m.thinkSecs };
        this.messages.set(m.id, now);
        if (!this.turn || m.role !== 'model' || indexOf(m.id) <= this.turn.base) continue;
        if (was && was.markdown === now.markdown && was.done === now.done && was.thinking === now.thinking) continue;
        this.send({ type: 'reply', id: m.id, markdown: now.markdown, done: now.done, thinking: now.thinking, thinkSecs: now.thinkSecs });
      }
      if (this.turn) { this.turn.idle = 0; this.turn.waiting = Date.now(); }
    }
    onTerm(ev) {
      if (ev.type === 'run.started') {
        this.runs.set(ev.reqId, { at: Date.now() });
        if (this.turn) this.turn.commands++;
        this.send({ type: 'run', id: ev.reqId, command: ev.command, cwd: ev.cwd });
      } else if (ev.type === 'output') {
        this.send({ type: 'output', id: ev.reqId, data: String(ev.data || '').slice(0, 200000) });
      } else if (ev.type === 'result') {
        const run = this.runs.get(ev.reqId);
        this.runs.delete(ev.reqId);
        this.send({ type: 'ran', id: ev.reqId, exitCode: ev.exitCode, status: ev.status, ms: run ? Date.now() - run.at : 0,
          blocked: ev.sandbox === true, reason: ev.reason || '', timedOut: ev.timedOut === true,
          files: (ev.shown || []).map((f) => f.path).filter(Boolean) });
      }
    }
    // The chat's name, switches and size; and the chat for /resume.
    report(force) {
      const tab = this.tab();
      if (!tab || !this.opened) return;
      if (this.wasQueued && !tab.queued && this.turn) this.turn.idle = Date.now() + 5000; // on its way
      this.wasQueued = Boolean(tab.queued);
      const state = { title: tab.title || '', switches: tab.switches || [], usage: tab.usage || null, queued: tab.queued ? tab.queued.text : '', url: /\/a\/chat\/s\/|\/app\/\w/.test(tab.url || '') ? tab.url : '',
        apps: apps.filter((a) => a.key === tab.key).map((a) => ({ id: a.id, command: String(a.command || '').slice(0, 300), startedAt: a.startedAt })) };
      const json = JSON.stringify(state);
      if (json === this.sent && !force) return;
      this.sent = json;
      this.send({ type: 'state', ...state });
      if (state.url) noteChat({ url: tab.url, title: tab.title || '', task: this.task || '', cwd: this.cwd, agentic: this.agentic, at: Date.now() });
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      clearInterval(this.timer);
      const tab = this.tab();
      if (tab) {
        if (this.turn) getBridge().request({ type: 'tab.request', key: tab.key, action: 'stop', payload: {} }, 2000);
        // What the AI left running goes with its chat.
        for (const app of apps) if (app.key === tab.key) getBridge().send({ type: 'app.stop', id: app.id, reqId: 'cli_stop' });
      }
      if (this.session) getBridge().send({ type: 'session.kill', sessionId: this.session, reqId: 'cli_kill' });
      const tabId = this.tabId;
      // A moment for the page to take the stop.
      if (tabId != null) setTimeout(() => appBrowser.close(tabId), this.turn ? 400 : 0);
    }
  }

  // ---------------------------------------------------------- the pipe
  function connect(socket) {
    clearTimeout(idleTimer);
    let chat = new Chat((msg) => writeMessage(socket, msg));
    chats.add(chat);
    const leave = () => { chat.close(); chats.delete(chat); };
    const guard = (work) => Promise.resolve().then(work).catch((error) => { if (!chat.closed) chat.fail(error.message, error.code); });
    readMessages(socket, (msg) => {
      switch (msg.type) {
        case 'hello': chat.send({ type: 'hello', version, sandbox: deps.sandbox().enabled !== false }); break;
        case 'open':
          // A new or an earlier chat takes the place of this one.
          if (chat.tabId != null || chat.opening) { leave(); chat = new Chat((m) => writeMessage(socket, m)); chats.add(chat); }
          chat.opening = true;
          guard(() => chat.open({ ...msg, cwd: String(msg.cwd || '') }));
          break;
        case 'login':
          // On a chat you put the window away from, it opens again.
          if (chat.tabId != null) { chat.away = false; if (!chat.wants()) chat.send({ type: 'signedin' }); break; }
          guard(async () => { await chat.openPage(undefined, false); chat.send({ type: 'signedin' }); });
          break;
        case 'send': guard(() => chat.message(msg)); break;
        case 'unqueue': guard(() => chat.ask('unqueue')); break;
        case 'stop': guard(() => chat.stop()); break;
        case 'run': guard(() => chat.run(msg)); break;
        case 'switch': guard(() => chat.flip(String(msg.id || ''), msg.on === true)); break;
        // Only what this chat started.
        case 'stopapp': { const tab = chat.tab(); if (tab && apps.some((a) => a.id === msg.id && a.key === tab.key)) getBridge().send({ type: 'app.stop', id: msg.id, reqId: 'cli_stop' }); break; }
        case 'chats': chat.send({ type: 'chats', chats: chatsIn(String(msg.cwd || '')) }); break;
        default: break;
      }
    });
    socket.on('error', () => { /* close follows */ });
    socket.on('close', () => { leave(); if (!chats.size) rest(); });
  }
  function rest() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!chats.size) deps.onIdle(); }, times.idle || IDLE_MS);
    if (idleTimer.unref) idleTimer.unref();
  }

  function start() {
    getBridge().on('message', onBridge);
    getBridge().on('status', onStatus);
    const at = deps.pipe || pipePath({ packaged: process.env.WEBLLM_PACKAGED === '1' || deps.packaged === true });
    if (process.platform !== 'win32') { try { fs.unlinkSync(at); } catch (_) { /* none left behind */ } }
    server = net.createServer(connect);
    server.on('error', () => { /* the command says the app did not answer */ });
    server.listen(at);
    rest();
    return server;
  }
  function stop() {
    clearTimeout(idleTimer);
    for (const chat of [...chats]) chat.close();
    chats.clear();
    if (server) server.close();
  }

  return { start, stop, busy: () => chats.size > 0 };
}

module.exports = { createCliService };
