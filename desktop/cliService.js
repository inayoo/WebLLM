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
 * From the terminal: hello, open, login, logout, send, queue, unqueue, stop, run,
 * switch, sandbox, chats, accounts, forget. To it: hello, status, need, opened, state, sent, delivered, reply,
 * run, output, ran, notice, held, moved, done, error,
 * sandbox, chats, accounts.
 *
 * Chats are kept on this PC (savedChats.js). One that the DeepSeek account you
 * are signed in to does not have goes on in a new chat: what was saved of it
 * goes along with your next message.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { pipePath, preparePipe, readMessages, writeMessage } = require('../cli/pipe');

// The command talks to DeepSeek only. WEBLLM_CLI_SITE is for testing it
// without sending DeepSeek anything; the published npm package has no other
// site in it (scripts/build-cli.js).
const CAN_TRY = fs.existsSync(path.join(__dirname, '..', 'browser', 'content', 'gemini.js'));
const SITE = CAN_TRY && process.env.WEBLLM_CLI_SITE === 'gemini' ? 'gemini' : 'deepseek';
const NAME = SITE === 'gemini' ? 'Gemini' : 'DeepSeek';
const CONTEXT_MAX = SITE === 'gemini' ? 0 : 1048576; // for a chat that has no count yet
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
// On Linux Work and work are two folders.
const fold = (dir) => (process.platform === 'linux' ? path.resolve(dir) : path.resolve(dir).toLowerCase());
const samePath = (a, b) => fold(a) === fold(b);

/**
 * @param {object} deps
 * @param {object} deps.appBrowser   desktop/appBrowser.js
 * @param {() => object} deps.getBridge  the app's BridgeClient
 * @param {() => Promise} deps.startBridge  starts a bridge that allows Agentic mode
 * @param {() => Promise} deps.restartBridge
 * @param {() => Promise<boolean>} [deps.introduce]  gives the app's extension the bridge's token; without it, it pairs
 * @param {() => boolean} deps.hasWindow
 * @param {() => boolean} [deps.screenless]  no window can open: this computer has no screen
 * @param {() => object} deps.sandbox  { enabled, defaultRoot } as last set
 * @param {(on: boolean) => void} deps.setSandbox  keeps it, and tells the window
 * @param {object} deps.saved  desktop/savedChats.js
 * @param {object} [deps.accounts]  the saved sign-ins (accounts.js); the terminal gets their emails
 * @param {() => Promise<object>} [deps.clipboard]  what is on it: { image } (a PNG, base64), { file } or { text }
 * @param {() => string} deps.chatsFile  where chats from before they were saved are listed
 * @param {() => void} deps.onIdle
 * @param {() => boolean} [deps.outdated]  the app's files are newer than what runs
 * @param {() => void} [deps.renew]  start the app again
 * @param {(level: 'info'|'warn'|'error', text: string, error?: any) => void} [deps.log]
 * @param {() => void} [deps.onUnreachable]  no terminal can connect
 */
function createCliService(given) {
  const deps = { log: () => {}, ...given };
  const { appBrowser, getBridge, version, saved, times = {} } = deps;
  const settleMs = times.settle || SETTLE_MS;
  const screenless = () => Boolean(deps.screenless && deps.screenless());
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

  const boxed = () => deps.sandbox().enabled !== false;
  const refresh = () => { for (const chat of chats) chat.report(); };
  // One setting for all chats, here and in the window. The bridge first: it is
  // what refuses a command.
  async function setSandbox(on) {
    if (online()) {
      const reply = await bridgeCall({ type: 'sandbox.set', enabled: on, defaultRoot: deps.sandbox().defaultRoot || '' });
      if (reply.type === 'error') throw new Error(reply.message || 'The sandbox did not change.');
    }
    deps.setSandbox(on);
    refresh();
  }

  // -------------------------------------------------------- earlier chats
  function readChats() {
    try { const list = JSON.parse(fs.readFileSync(deps.chatsFile(), 'utf8')); return Array.isArray(list) ? list : []; } catch (_) { return []; }
  }
  // The saved chats, and those from before chats were saved.
  function earlier(cwd) {
    const list = saved.list({ cwd, limit: 5000 }).filter((c) => c.site === SITE);
    const have = (c) => list.some((s) => s.url === c.url) || saved.byUrl(SITE, c.url);
    const old = readChats().filter((c) => c && c.url && c.cwd && (!cwd || samePath(c.cwd, cwd)) && !have(c));
    return [...list, ...old].sort((a, b) => b.at - a.at);
  }
  const chatIdOf = (url) => String(url || '').split(/[?#]/)[0].split('/').filter(Boolean).pop() || '';
  // Command results are not something you said.
  const shown = (m) => ({ role: m.role, markdown: m.kind === 'result' ? m.mine || m.text : m.text });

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
      this.url = '';           // the chat's address, once it has one
      this.savedId = '';       // the chat on this PC
      this.carry = null;       // a saved chat that your next message takes along
      this.lostUrl = '';       // an address that was found missing already
    }

    page() { return this.tabId == null ? null : appBrowser.list().find((p) => p.tabId === this.tabId) || null; }
    // Its key changes when the extension reconnects; its page does not.
    tab() { return this.tabId == null ? null : tabs.find((t) => t.tabId === this.tabId && t.browser === APP_BROWSER) || null; }
    newest() {
      let last = null;
      for (const m of this.messages.values()) if (!last || indexOf(m.id) > indexOf(last.id)) last = m;
      return last;
    }
    fail(message, code, error) {
      deps.log(code === 'need' ? 'info' : 'error', message + (code ? ' (' + code + ')' : ''), error);
      this.send({ type: 'error', message, code: code || '' });
    }
    ready() { const tab = this.tab(); return Boolean(tab && tab.connected !== false && tab.ready && !this.wants()); }
    // This account does not have the chat the page was to show.
    gone() {
      if (this.wants()) return '';
      const page = this.page();
      const tab = this.tab();
      const url = (page && page.lost) || (tab && tab.missing && tab.url) || '';
      return url === this.lostUrl ? '' : url;
    }

    // A request to the page, tried again while it is loading or waits for you.
    // `whole`: not after a sign-in, which can be to another account.
    async ask(action, payload, ms = 15000, whole = false) {
      for (let tries = 0; ;) {
        const tab = this.tab();
        const reply = tab ? await getBridge().request({ type: 'tab.request', key: tab.key, action, payload: payload || {} }, ms)
          : { ok: false, message: NAME + '’s page is not connected.' };
        if (reply.ok || this.closed) return reply;
        const need = this.wants();
        if (need) {
          await until(() => !this.wants() || this.away || this.closed, 1000, () => true);
          if (this.away) return { ok: false, message: this.needText(), code: 'need' };
          if (whole && need === 'signin') return { ok: false, message: 'Signed in.', code: 'again' };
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
    needText() {
      return NAME + (this.wants() === 'human' ? ' needs you to confirm you are human' : ' needs you to sign in') + '. ' +
        (screenless() ? 'There is no screen here to show that on. Run webllm login once where there is one: on this computer’s desktop, or over ssh -X.' : 'Type /login, or run webllm login, to open it again.');
    }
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
      // Nowhere to show it: say so instead of waiting for you.
      if (screenless()) {
        this.away = true;
        if (this.turn) this.finish({ ok: false, message: this.needText(), code: 'need' });
        return;
      }
      this.need = kind;
      deps.log('info', 'the page needs you: ' + kind);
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
      if (!deps.introduce) { if (!appExtension()) getBridge().send({ type: 'pair.start', seconds: 120, reqId: 'cli_pair' }); }
      // More than once: meanwhile it can have found another WebLLM's bridge.
      else for (let tries = 0; tries < 4 && !appExtension() && !this.closed; tries++) { await deps.introduce(); await until(() => Boolean(appExtension()) || this.closed, 3000); }
      if (this.closed) return;
      const opened = await appBrowser.open(SITE, url, { own: true });
      if (!opened.ok) throw new Error(opened.message);
      this.tabId = opened.tabId;
      this.timer = setInterval(() => this.tick(), times.tick || TICK_MS);
      const ok = await until(() => this.ready() || this.gone() || this.away || this.closed, times.open || 45000, () => Boolean(this.wants()));
      if (this.closed) return;
      if (this.away) { const error = new Error(this.needText()); error.code = 'need'; throw error; }
      if (!ok) {
        const tab = this.tab();
        throw new Error((tab && tab.problem) || (tab ? NAME + '’s page did not load.' : 'The page did not connect to WebLLM. Check your internet connection and try again.'));
      }
    }

    // `fresh`: an earlier chat goes on in a new one right away; `summary` is
    // what DeepSeek wrote about it for that.
    // `instructions`: of a harness (cli/stream.js), for the first message.
    async open({ cwd, agentic, resume, fresh, summary, think, search, instructions }) {
      let from = null;
      if (resume) {
        from = resume === 'last' ? earlier(cwd)[0] : earlier().find((c) => c.url === resume || c.id === resume);
        if (!from) throw new Error('There is no earlier chat in this folder.');
        if ([...chats].some((c) => c !== this && c.page() && ((from.url && c.page().url === from.url) || (from.id && c.savedId === from.id)))) throw new Error('That chat is open in another terminal.');
      }
      this.cwd = cwd;
      this.agentic = agentic !== false;
      this.instructions = String(instructions || '');
      this.box = boxed(); // as the AI knows it
      // A chat that was only a chat has not been told how commands work.
      this.task = from ? from.task : '';
      this.untold = Boolean(from) && from.agentic === false && this.agentic;
      this.savedId = (from && (from.id || saved.byUrl(SITE, from.url))) || '';
      if (summary && this.savedId) saved.summarize(this.savedId, summary);
      const there = from && from.url && !fresh ? from.url : '';
      await this.openPage(there || undefined, this.agentic);
      if (this.closed) return;
      if (!deps.hasWindow()) await this.ask('prefs', { resultsAsText: true });
      let moved = false;
      let history = [];
      if (there) {
        if (!this.gone()) await this.ask('history');
        await until(() => this.messages.size > 0 || this.gone() || this.closed, times.open || 15000);
        if (this.closed) return;
        if (this.messages.size) {
          await wait(times.need || 700); // the rest of a long chat
          this.url = there;
          const before = saved.past(SITE, chatIdOf(there));
          history = [...(before ? before.messages.map(shown) : []), ...[...this.messages.values()].sort((a, b) => indexOf(a.id) - indexOf(b.id)).map((m) => ({ role: m.role, markdown: m.markdown }))];
        } else {
          const copy = this.savedId && saved.get(this.savedId);
          if (!copy || !copy.messages.length) throw new Error('This ' + NAME + ' account does not have that chat, and WebLLM has no copy of it. Sign in to the account it is in and open it there once: that keeps a copy, and then it goes on in any account.');
          await this.move();
          moved = true;
          history = copy.messages.map(shown);
        }
      } else if (this.savedId) this.takeAlong();
      if (this.closed) return;
      // Both on, unless you said otherwise.
      await this.arm({ deepthink: think !== false, search: search !== false }, { deepthink: think === undefined, search: search === undefined });
      this.opened = true;
      this.send({ type: 'opened', agentic: this.agentic, history, moved, carried: Boolean(this.carry), title: from ? from.title : '', task: this.task || '' });
      this.report(true);
    }
    // Commands, in the folder, and the switches: a page forgets them.
    // `quiet`: those that nobody asked for, so nothing is said when the page has none.
    async arm(switches = {}, quiet = {}) {
      if (this.agentic) {
        // A terminal session that starts in the folder; the sandbox keeps writes in it.
        if (!this.session) {
          const reply = await bridgeCall({ type: 'session.create', name: path.basename(this.cwd) || this.cwd, cwd: this.cwd });
          if (!reply.session) throw new Error(reply.message || 'Could not open ' + this.cwd + '.');
          this.session = reply.session;
        }
        const took = await this.ask('session', { sessionId: this.session.id, session: this.session, workspace: this.session.cwd });
        if (!took.ok) throw new Error(took.message);
      }
      for (const [id, on] of Object.entries(switches)) if (typeof on === 'boolean') await this.flip(id, on, quiet[id]);
      const mode = await this.ask('agentic', { on: this.agentic });
      if (!mode.ok) throw new Error(mode.message || 'Could not turn on Agentic mode.');
    }
    takeAlong() {
      const copy = this.savedId && saved.get(this.savedId);
      this.carry = copy && copy.messages.length ? this.savedId : null;
      this.untold = false; // the first message of a chat says it all anyway
      return Boolean(this.carry);
    }
    // To a new chat, because this account does not have the one it was in.
    async move() {
      const page = this.page();
      const lost = this.gone();
      const old = lost || this.url;
      this.savedId = this.savedId || saved.byUrl(SITE, old) || '';
      this.lostUrl = old;
      this.url = '';
      // The site went to its start page itself, or stays at the dead address.
      if (!lost || !page || page.lost !== lost) appBrowser.navigate(this.tabId, 'new');
      await wait(times.need || 300);
      const fresh = () => { const now = this.tab(); return this.ready() && !now.missing && now.url !== old && (!now.chatId || now.chatId === 'new'); };
      if (!await until(() => fresh() || this.closed, times.open || 30000, () => Boolean(this.wants()))) throw new Error(NAME + ' did not open a new chat.');
      this.messages = new Map();
      if (this.turn) this.turn.base = -1;
      this.takeAlong();
    }
    // The page went back to its chat after a sign-in, or found it missing.
    async settled() {
      await until(() => this.gone() || this.closed || (this.ready() && (!this.url || (this.tab().url === this.url && this.messages.size > 0))), times.open || 20000, () => Boolean(this.wants()));
    }
    // It went missing while the chat was open here.
    async lose() {
      const switches = {};
      for (const s of (this.tab() || {}).switches || []) switches[s.id] = s.on === true;
      await this.move();
      await this.arm(switches);
      this.send({ type: 'moved', saved: Boolean(this.carry) });
      this.report(true);
    }

    async flip(id, on, quiet) {
      const reply = await this.ask('switch', { id, on }, 8000);
      if (!reply.ok && !quiet) this.send({ type: 'notice', level: 'warn', text: reply.message || NAME + ' did not change ' + id + '.' });
      this.report();
      return reply.ok;
    }

    // -------------------------------------------------------------- turns
    begin() {
      const last = this.newest();
      this.turn = { base: last ? indexOf(last.id) : -1, at: Date.now(), since: Date.now(), idle: 0, waiting: Date.now(), trouble: 0, sending: true, commands: 0 };
      this.away = false;
      return this.turn;
    }
    finish(result) {
      const turn = this.turn;
      if (!turn) return;
      this.turn = null;
      if (result && result.ok === false && !result.stopped) deps.log(result.code === 'need' ? 'info' : 'error', 'no answer after ' + Math.round((Date.now() - turn.at) / 1000) + ' seconds: ' + result.message + (result.code ? ' (' + result.code + ')' : ''));
      this.keep(true);
      this.report();
      const last = this.newest();
      const text = last && last.role === 'model' && indexOf(last.id) > turn.base ? last.markdown : '';
      this.send({ type: 'done', ok: true, text, commands: turn.commands, ms: Date.now() - turn.at, ...result });
    }
    async message({ text, files, name }) {
      if (!this.opened) { this.fail('The chat is not open yet.'); return; }
      if (this.losing) await this.losing;
      if (this.turn) { this.queue({ text, files }); return; }
      const turn = this.begin();
      const list = Array.isArray(files) ? files : [];
      let reply;
      try { reply = await this.deliver(turn, { text, list, name }); } catch (error) { reply = { ok: false, message: error.message }; }
      if (!reply) return;
      turn.sending = false;
      turn.waiting = turn.since = Date.now();
      if (reply.ok && this.turn === turn) this.send({ type: 'sent' });
      if (this.turn === turn && !reply.ok) this.finish({ ok: false, message: reply.message || NAME + ' did not take the message.', code: reply.code || '' });
      else if (reply.ok && reply.message) this.send({ type: 'notice', level: 'warn', text: reply.message });
    }
    async deliver(turn, { text, list, name }) {
      for (let tries = 0; ; tries++) {
        const first = !this.messages.size;
        if (first && !this.carry) this.task = String(name || text || '').trim().slice(0, 200);
        const brief = this.agentic && (first || this.untold);
        const box = boxed();
        const along = this.carry ? saved.carry(this.carry, this.tabId, this.agentic) : '';
        const reply = await this.ask('send', { text: (first && this.instructions ? this.instructions + '\n\n' : '') + String(text || '') + (brief ? this.projectNotes() : '') + (first ? '' : this.boxNote()) + along, files: list, ...(list.length && this.agentic ? { keep: true } : {}), wait: true, brief }, list.length ? 150000 : 60000, tries < 5);
        if (reply.ok) { this.untold = false; this.carry = null; this.box = box; }
        if (reply.code !== 'again') return reply;
        // You signed in, maybe to another account: is this chat still there?
        this.messages = new Map();
        await this.settled();
        if (this.closed || this.turn !== turn) return null;
        if (this.gone() || (this.url && (this.tab() || {}).url !== this.url)) await this.lose();
        else await this.arm();
      }
    }
    // A folder can have notes on its project (webllm's /init writes them).
    projectNotes() {
      const name = ['AGENTS.md', 'CLAUDE.md'].find((n) => { try { return fs.statSync(path.join(this.cwd, n)).isFile(); } catch (_) { return false; } });
      return name ? '\n\n(WebLLM: read ' + name + ' in this folder first. It has notes on this project.)' : '';
    }
    // You turned the sandbox on or off since the AI last heard of it.
    boxNote() {
      if (!this.agentic || boxed() === this.box) return '';
      return '\n\n(WebLLM: the sandbox is ' + (this.box ? 'off now. Your commands can use SSH and write outside this folder, but keep your work in it unless I ask otherwise.' : 'on again. Your commands may write only in this folder and the temp folder, and cannot use SSH or my keys.') + ')';
    }
    async queue({ text, files }) {
      const box = boxed();
      const reply = await this.ask('queue', { text: String(text || '') + this.boxNote(), files: files || [], ...(files && files.length && this.agentic ? { keep: true } : {}) });
      if (reply.ok) this.box = box;
      if (!reply.ok) this.send({ type: 'notice', level: 'warn', text: reply.message || 'Could not queue the message.' });
      else this.queued = { at: Date.now(), seen: false };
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

    // A queued message has gone out: with a result, or next to a command.
    checkQueued() {
      const q = this.queued;
      const tab = this.tab();
      if (!q || !tab) return;
      if (tab.queued) q.seen = true;
      else if (q.seen || Date.now() - q.at > (times.queued || 3000)) { this.queued = null; this.send({ type: 'delivered' }); }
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
      this.checkQueued();
      const turn = this.turn;
      if (turn && turn.sending) return;
      if (this.opened && !this.losing && this.gone()) {
        this.losing = this.lose()
          .then(() => this.finish({ ok: false, message: 'This ' + NAME + ' account does not have the chat, so your message got no answer.', code: 'moved' }), (error) => { if (this.turn) this.finish({ ok: false, message: error.message }); else if (!this.closed) this.fail(error.message, '', error); })
          .finally(() => { this.losing = null; });
      }
      if (!turn || this.losing) return;
      const now = Date.now();
      const tab = this.tab();
      if (this.wants()) { turn.idle = 0; turn.waiting = now; turn.trouble = 0; return; }
      // What the page knows for sure. A moment for it to notice a new message.
      const why = tab && now - turn.since >= (times.settle || SETTLE_MS) && (tab.foreign ? 'foreign' : tab.unsent && !tab.busy ? 'unsent' : '');
      if (why) { this.finish({ ok: false, message: why === 'foreign' ? tab.problem : tab.unsent, code: why }); return; }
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
      if (this.turn && now - turn.waiting >= (times.answer || NO_ANSWER_MS)) this.finish({ ok: false, message: NAME + ' has not answered.', code: 'silent' });
    }

    // ------------------------------------------------- what the page says
    onBridge(msg) {
      if (msg.type === 'tabs') { this.report(); return; }
      const tab = this.tab();
      if (!tab || msg.key !== tab.key) return;
      if (msg.type === 'chat.update') this.onUpdate(msg);
      else if (msg.type === 'term') this.onTerm(msg.event || {});
      else if (msg.type === 'notice') {
        // The turn ends with these words itself.
        if (/still did not take your message|^DeepSeek did not take your message:/.test(msg.text || '')) return;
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
    // The chat on this PC: which it is, and what only the terminal knows of it.
    keep(now) {
      if (!this.url || this.kept === this.url || (!now && Date.now() - (this.keptAt || 0) < 2000)) return;
      this.keptAt = Date.now();
      const id = saved.byUrl(SITE, this.url);
      if (!id) return;
      this.kept = this.url;
      this.savedId = id;
      saved.note(id, { cwd: this.cwd, commands: this.agentic, ...(this.task ? { task: this.task } : {}) });
    }
    // The chat's name, switches and size.
    report(force) {
      const tab = this.tab();
      if (!tab || !this.opened) return;
      if (this.wasQueued && !tab.queued && this.turn) this.turn.idle = Date.now() + 5000; // on its way
      this.wasQueued = Boolean(tab.queued);
      const state = { title: tab.title || '', switches: tab.switches || [], usage: tab.usage || null, busy: Boolean(tab.busy || tab.working), queued: tab.queued ? tab.queued.text : '', url: /\/a\/chat\/s\/|\/app\/\w/.test(tab.url || '') && tab.url !== this.lostUrl ? tab.url : '',
        apps: apps.filter((a) => a.key === tab.key).map((a) => ({ id: a.id, command: String(a.command || '').slice(0, 300), startedAt: a.startedAt })) };
      if (state.url && !this.losing && !this.wants()) this.url = state.url;
      this.keep();
      Object.assign(state, { turn: tab.turn || '', foreign: tab.foreign || '', saved: this.savedId, carried: Boolean(this.carry), sandbox: deps.sandbox().enabled !== false, max: CONTEXT_MAX });
      const json = JSON.stringify(state);
      if (json === this.sent && !force) return;
      this.sent = json;
      this.send({ type: 'state', ...state });
    }

    close() {
      if (this.closed) return;
      this.keep(true);
      this.closed = true;
      clearInterval(this.timer);
      const tab = this.tab();
      if (tab) {
        if (this.turn) getBridge().request({ type: 'tab.request', key: tab.key, action: 'stop', payload: {} }, 2000);
        // What the AI left running goes with its chat.
        for (const app of apps) if (app.key === tab.key) getBridge().send({ type: 'app.stop', id: app.id, reqId: 'cli_stop' });
      }
      if (this.session) getBridge().send({ type: 'session.kill', sessionId: this.session.id, reqId: 'cli_kill' });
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
    const guard = (work) => Promise.resolve().then(work).catch((error) => { if (!chat.closed) chat.fail(error.message, error.code, error); });
    readMessages(socket, (msg) => {
      switch (msg.type) {
        case 'hello': {
          // Older than its files; or started without a screen, and now there is one.
          const old = Boolean(deps.outdated && deps.outdated()) || (msg.screen === true && screenless());
          // Only this terminal needs it: it starts again, and the command waits.
          if (old && chats.size === 1 && chat.tabId == null && !chat.opening && !deps.hasWindow()) {
            deps.log('info', 'starts again: ' + (deps.outdated && deps.outdated() ? 'its files are newer' : 'there is a screen now'));
            chat.send({ type: 'renew' });
            server.close();
            socket.end(() => deps.renew());
            break;
          }
          chat.send({ type: 'hello', old, version, sandbox: deps.sandbox().enabled !== false });
          break;
        }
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
        case 'logout':
          guard(async () => {
            const out = await appBrowser.signOut(SITE);
            if (!out.ok) throw new Error(out.message);
            chat.away = false;
            chat.send({ type: 'signedout' });
          });
          break;
        case 'send': guard(() => chat.message(msg)); break;
        case 'unqueue': chat.queued = null; guard(() => chat.ask('unqueue')); break;
        // You say that a message from elsewhere is yours.
        case 'trust': guard(() => chat.ask('trust')); break;
        case 'stop': guard(() => chat.stop()); break;
        case 'run': guard(() => chat.run(msg)); break;
        case 'sandbox': if (typeof msg.on === 'boolean') guard(async () => { await setSandbox(msg.on); chat.send({ type: 'sandbox', on: msg.on }); }); break;
        case 'switch': guard(() => chat.flip(String(msg.id || ''), msg.on === true)); break;
        // Only what this chat started.
        case 'stopapp': { const tab = chat.tab(); if (tab && apps.some((a) => a.id === msg.id && a.key === tab.key)) getBridge().send({ type: 'app.stop', id: msg.id, reqId: 'cli_stop' }); break; }
        // For a paste: a terminal hands over only text.
        case 'clipboard':
          Promise.resolve().then(() => deps.clipboard()).catch((error) => ({ error: error.message })).then((found) => chat.send({ type: 'clipboard', ...found }));
          break;
        case 'accounts': case 'forget':
          if (msg.type === 'forget' && deps.accounts) deps.accounts.remove(String(msg.id || ''));
          chat.send({ type: 'accounts', saving: Boolean(deps.accounts && deps.accounts.saving()), accounts: deps.accounts ? deps.accounts.list(SITE).map(({ id, email }) => ({ id, email })) : [] });
          break;
        case 'chats': chat.send({ type: 'chats', chats: earlier(msg.cwd ? String(msg.cwd) : undefined).slice(0, 200).map((c) => ({ id: c.id || '', url: c.url || c.id, title: c.title, task: c.task, cwd: c.cwd || '', agentic: c.agentic, at: c.at })) }); break;
        default: break;
      }
    });
    socket.on('error', () => { /* close follows */ });
    socket.on('close', () => { leave(); if (!chats.size && server.listening) rest(); });
  }
  function rest() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!chats.size) deps.onIdle(); }, times.idle || IDLE_MS);
    if (idleTimer.unref) idleTimer.unref();
  }

  function start() {
    getBridge().on('message', onBridge);
    getBridge().on('status', onStatus);
    const at = deps.pipe || process.env.WEBLLM_PIPE || pipePath({ packaged: process.env.WEBLLM_PACKAGED === '1' || deps.packaged === true });
    preparePipe(at);
    server = net.createServer(connect);
    server.on('error', (error) => { deps.log('error', 'terminals cannot connect at ' + at, error); if (deps.onUnreachable) deps.onUnreachable(); });
    server.listen(at, () => deps.log('info', 'takes terminals at ' + at));
    rest();
    return server;
  }
  function stop() {
    clearTimeout(idleTimer);
    for (const chat of [...chats]) chat.close();
    chats.clear();
    if (server) server.close();
  }

  // refresh: the sandbox was turned on or off.
  return { start, stop, busy: () => chats.size > 0, refresh };
}

module.exports = { createCliService };
