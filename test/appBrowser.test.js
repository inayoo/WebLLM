import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createAppBrowser, parkPosition, validBounds, PARK_SIZE, PARTITION, SITE_URLS, pageNeeds } = require('../desktop/appBrowser.js');

// A small stand-in for the parts of Electron the module uses.
function fakeElectron() {
  let nextId = 1;
  const log = { cookies: [], removed: [], saved: [], loaded: [], workers: [], external: [], windows: [], views: [], permission: null, check: null, partition: null };
  class View {
    constructor() { this.children = []; }
    addChildView(v) { this.removeChildView(v); this.children.push(v); v.parent = this; }
    removeChildView(v) { this.children = this.children.filter((c) => c !== v); if (v.parent === this) v.parent = null; }
  }
  class WebContents {
    constructor() {
      this.id = ++nextId; this.url = ''; this.title = ''; this.handlers = {}; this.destroyed = false;
      this.heard = {};
      this.ipc = { on: (name, fn) => { this.heard[name] = fn; } };
      this.history = { back: false, forward: false };
      this.navigationHistory = { canGoBack: () => this.history.back, canGoForward: () => this.history.forward, goBack: () => { this.went = 'back'; }, goForward: () => { this.went = 'forward'; } };
    }
    on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    fire(name) { (this.handlers[name] || []).forEach((fn) => fn()); }
    send(channel, state) { this.told = state; }
    executeJavaScriptInIsolatedWorld(world, [{ code }]) { return new Promise((resolve) => { (this.ran = this.ran || []).push({ world, code, resolve }); }); }
    executeJavaScript(code) { (this.ran = this.ran || []).push(code); return Promise.resolve(); }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    isLoading() { return false; }
    focus() {}
    isDestroyed() { return this.destroyed; }
    reload() { this.reloaded = true; }
    close() { this.destroyed = true; this.fire('destroyed'); }
  }
  class WebContentsView {
    constructor(opts) { this.opts = opts; this.webContents = new WebContents(); this.bounds = null; log.views.push(this); }
    setBounds(b) { this.bounds = b; }
  }
  class BrowserWindow {
    constructor(opts) { this.opts = opts; this.contentView = new View(); this.destroyed = false; this.handlers = {}; this.webContents = new WebContents(); log.windows.push(this); }
    setPosition(x, y) { this.position = [x, y]; }
    showInactive() { this.shown = true; }
    on(name, fn) { this.handlers[name] = fn; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    show() { this.shown = true; }
    close() { (this.handlers.close || (() => {}))(); this.destroyed = true; }
    focus() {}
    loadFile(file, opts) { this.file = file; this.query = opts && opts.query; return Promise.resolve(); }
  }
  const ses = {
    flushStorageData: () => { log.saved.push('storage'); },
    clearStorageData: async (what) => { log.cleared = what; },
    cookies: { get: async () => log.cookies, remove: async (url, name) => { log.cookies = log.cookies.filter((c) => c.name !== name); log.removed.push(url); }, flushStore: () => { log.saved.push('cookies'); return Promise.resolve(); } },
    setPermissionRequestHandler: (fn) => { log.permission = fn; },
    setPermissionCheckHandler: (fn) => { log.check = fn; },
    extensions: { loadExtension: (dir) => { log.loaded.push(dir); return Promise.resolve({ id: 'abc', url: 'chrome-extension://abc/' }); } },
    serviceWorkers: { startWorkerForScope: (scope) => { log.workers.push(scope); return Promise.resolve({}); } }
  };
  const electron = {
    session: { fromPartition: (p) => { log.partition = p; return ses; } },
    WebContentsView, BrowserWindow,
    screen: { displays: [{ bounds: { x: 0, y: 0 } }, { bounds: { x: -1920, y: 0 } }], heard: {}, getAllDisplays() { return this.displays; }, on(name, fn) { this.heard[name] = fn; } },
    shell: { openExternal: (url) => log.external.push(url) }
  };
  const main = new BrowserWindow({ main: true });
  return { electron, log, main };
}

function setup(saved, accounts) {
  const fake = fakeElectron();
  const events = [];
  const store = { list: saved || [], writes: 0, read() { return this.list; }, write(list) { this.list = list; this.writes++; } };
  const browser = createAppBrowser({ electron: fake.electron, extensionDir: 'C:\\app\\browser', getWindow: () => fake.main, emit: (s) => events.push(s), store, accounts });
  return { ...fake, events, browser, store, host: () => fake.log.windows[1] };
}

describe('the browser inside the app', () => {
  it('parks chats left of every screen and checks the bounds it is given', () => {
    expect(parkPosition([{ bounds: { x: 0, y: 0 } }, { bounds: { x: -1920, y: -200 } }])).toEqual({ x: -1920 - PARK_SIZE.width - 6000, y: -140 });
    expect(validBounds({ x: 10.4, y: 20, width: 560, height: 600 })).toEqual({ x: 10, y: 20, width: 560, height: 600 });
    expect(validBounds({ x: 0, y: 0, width: 10, height: 600 })).toBeNull();
    expect(validBounds({ x: 'a', y: 0, width: 100, height: 100 })).toBeNull();
    expect(validBounds(null)).toBeNull();
  });

  it('keeps the waiting chats off every screen, also on macOS and when the monitors change', async () => {
    const t = setup();
    await t.browser.open('deepseek');
    // Without the first macOS puts it back on the screen.
    expect(t.host().opts).toMatchObject({ enableLargerThanScreen: true, hiddenInMissionControl: true });
    const { screen } = t.electron;
    expect(t.host().position).toEqual([-1920 - PARK_SIZE.width - 6000, 60]);
    screen.displays.push({ bounds: { x: -9600, y: -300 } });
    screen.heard['display-added']();
    expect(t.host().position).toEqual([-9600 - PARK_SIZE.width - 6000, -240]);
  });

  it('tells its extension which bridge is the app’s, on a page of the extension', async () => {
    const t = setup();
    expect(await t.browser.introduce({ token: 'fake"token', port: 8766 })).toBe(true);
    const page = t.log.views.at(-1).webContents;
    expect(page.url).toBe('chrome-extension://abc/options.html');
    expect(page.ran).toEqual(['chrome.storage.local.set({"bridgeToken":"fake\\"token","bridgePort":8766})']);
    expect(t.browser.list()).toEqual([]);
  });

  it('knows when a page needs you: a sign-in, or Cloudflare’s check', async () => {
    expect(pageNeeds('deepseek', 'https://chat.deepseek.com/sign_in', 'DeepSeek')).toBe('signin');
    expect(pageNeeds('claude', 'https://claude.ai/login?returnTo=%2Fnew', 'Claude')).toBe('signin');
    expect(pageNeeds('chatgpt', 'https://auth.openai.com/log-in', 'Log in')).toBe('signin');
    expect(pageNeeds('gemini', 'https://accounts.google.com/v3/signin', 'Google')).toBe('signin');
    expect(pageNeeds('chatgpt', 'https://chatgpt.com/', 'Just a moment...')).toBe('human');
    expect(pageNeeds('chatgpt', 'https://chatgpt.com/', 'ChatGPT')).toBe('');
    expect(pageNeeds('deepseek', 'https://chat.deepseek.com/a/chat/s/abc', 'Sign in help')).toBe('');
    expect(pageNeeds('claude', '', '')).toBe('');
    expect(pageNeeds('claude', 'chrome-error://chromewebdata/', '')).toBe('');
    const t = setup();
    const { tabId } = await t.browser.open('deepseek');
    const wc = t.host().contentView.children[0].webContents;
    wc.url = 'https://chat.deepseek.com/sign_in';
    wc.fire('did-navigate-in-page');
    expect(t.events.at(-1)).toMatchObject({ tabId, needs: 'signin' });
    expect(t.browser.list()[0]).toMatchObject({ tabId, needs: 'signin' });
  });

  it('after one sign-in, takes every chat of that AI back to where it was', async () => {
    const chats = ['a', 'b'].map((id) => ({ site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/' + id }));
    const t = setup([...chats, { site: 'claude', url: 'https://claude.ai/chat/c' }]);
    await t.browser.restore();
    const [a, b, c] = t.host().contentView.children.map((v) => v.webContents);
    const go = (wc, url) => { wc.url = url; wc.fire('did-navigate-in-page'); };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    go(a, 'https://chat.deepseek.com/sign_in');
    go(b, 'https://chat.deepseek.com/sign_in');
    go(c, 'https://claude.ai/login');
    // The chats are kept for the next start, not the sign-in pages.
    expect(t.store.list.map((x) => x.url)).toEqual([chats[0].url, chats[1].url, 'https://claude.ai/chat/c']);
    // Only passing through the site: nothing moves.
    go(a, 'https://chat.deepseek.com/');
    go(a, 'https://chat.deepseek.com/sign_in');
    await wait(1300);
    expect(a.url).toBe('https://chat.deepseek.com/sign_in');
    expect(b.url).toBe('https://chat.deepseek.com/sign_in');
    expect(t.log.saved).toEqual([]);
    go(a, 'https://chat.deepseek.com/');
    await wait(1300);
    expect(t.log.saved).toEqual(['storage', 'cookies']); // on disk at once
    expect(a.url).toBe(chats[0].url);
    expect(b.url).toBe(chats[1].url);
    expect(c.url).toBe('https://claude.ai/login');
    // Still signed out there: it stays, and sets off nothing.
    go(b, 'https://chat.deepseek.com/sign_in');
    await wait(1300);
    expect(b.url).toBe('https://chat.deepseek.com/sign_in');
    expect(a.url).toBe(chats[0].url);
  });

  it('says which chat an account does not have: the site sends you from it to its start page', async () => {
    const chat = 'https://chat.deepseek.com/a/chat/s/a';
    const t = setup();
    await t.browser.open('deepseek', chat);
    const wc = t.host().contentView.children[0].webContents;
    const go = (url) => { wc.url = url; wc.fire('did-navigate-in-page'); };
    expect(t.browser.list()[0].lost).toBe('');
    go('https://chat.deepseek.com/');
    expect(t.events.at(-1)).toMatchObject({ lost: chat });
    expect(t.browser.list()[0].lost).toBe(chat);
    // Another chat there: nothing is missing any more.
    go('https://chat.deepseek.com/a/chat/s/b');
    expect(t.events.at(-1)).toMatchObject({ lost: '' });
    // Later you leave a chat yourself, or the app starts a new one there.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60000);
    go('https://chat.deepseek.com/');
    expect(t.events.at(-1)).toMatchObject({ lost: '' });
    clock.mockRestore();
    await t.browser.open('deepseek', chat);
    const other = t.host().contentView.children[1].webContents;
    t.browser.navigate(other.id, 'new');
    expect(other.url).toBe('https://chat.deepseek.com/');
    other.fire('did-navigate');
    expect(t.events.at(-1)).toMatchObject({ lost: '' });
  });

  it('loads the extension once into its own session, starts its worker, and refuses other permissions', async () => {
    const t = setup();
    expect(await t.browser.start()).toEqual({ ok: true });
    await t.browser.start();
    expect(t.log.partition).toBe(PARTITION);
    expect(t.log.loaded).toEqual(['C:\\app\\browser']);
    expect(t.log.workers).toEqual(['chrome-extension://abc/']);
    const answers = [];
    t.log.permission(null, 'media', (ok) => answers.push(ok));
    t.log.permission(null, 'clipboard-sanitized-write', (ok) => answers.push(ok));
    expect(answers).toEqual([false, true]);
    expect(t.log.check(null, 'geolocation')).toBe(false);
  });

  it('opens only the sites that can run in the app, out of sight', async () => {
    const t = setup();
    expect(await t.browser.open('bing')).toMatchObject({ ok: false });
    expect(Object.keys(SITE_URLS)).toEqual(['gemini', 'chatgpt', 'claude', 'deepseek']);
    const reply = await t.browser.open('deepseek');
    expect(reply.ok).toBe(true);
    const host = t.host();
    // An off-screen window that keeps drawing: shown, without focus or a taskbar button.
    expect(host.opts).toMatchObject({ skipTaskbar: true, focusable: false, frame: false });
    expect(host.opts.webPreferences.backgroundThrottling).toBe(false);
    expect(host.position[0]).toBeLessThan(-1920 - PARK_SIZE.width);
    expect(host.shown).toBe(true);
    const view = host.contentView.children[0];
    expect(view.webContents.id).toBe(reply.tabId);
    expect(view.webContents.url).toBe('https://chat.deepseek.com/');
    expect(view.opts.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, backgroundThrottling: false });
    expect(view.bounds).toEqual({ x: 0, y: 0, ...PARK_SIZE });
    expect(t.events.at(-1)).toMatchObject({ tabId: reply.tabId, site: 'deepseek', url: 'https://chat.deepseek.com/' });
    // New windows from the page open in the user's browser.
    expect(view.webContents.openHandler({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(t.log.external).toEqual(['https://example.com/']);
  });

  it('moves the shown chat over the panel and back out of sight', async () => {
    const t = setup();
    const { tabId } = await t.browser.open('deepseek');
    const view = t.host().contentView.children[0];
    t.browser.show(tabId, { x: 700, y: 90, width: 560, height: 600 });
    expect(t.main.contentView.children).toEqual([view]);
    expect(t.host().contentView.children).toEqual([]);
    expect(view.bounds).toEqual({ x: 700, y: 90, width: 560, height: 600 });
    t.browser.show(tabId, { x: 640, y: 90, width: 620, height: 600 });
    expect(view.bounds.width).toBe(620);
    t.browser.show(null);
    expect(t.main.contentView.children).toEqual([]);
    expect(t.host().contentView.children).toEqual([view]);
    expect(view.bounds).toEqual({ x: 0, y: 0, ...PARK_SIZE });
    // Bad bounds put it away too.
    t.browser.show(tabId, { x: 0, y: 0, width: 0, height: 0 });
    expect(t.main.contentView.children).toEqual([]);
  });

  it('goes back, forward, reloads and opens the page outside', async () => {
    const t = setup();
    const { tabId } = await t.browser.open('deepseek');
    const wc = t.host().contentView.children[0].webContents;
    wc.history.back = true;
    t.browser.navigate(tabId, 'back');
    expect(wc.went).toBe('back');
    t.browser.navigate(tabId, 'reload');
    expect(wc.reloaded).toBe(true);
    t.browser.navigate(tabId, 'external');
    expect(t.log.external).toEqual(['https://chat.deepseek.com/']);
    expect(t.browser.navigate(tabId, 'nope')).toMatchObject({ ok: false });
    expect(t.browser.navigate(999, 'back')).toMatchObject({ ok: false });
  });

  it('keeps the open chats for the next start, and reopens them', async () => {
    const t = setup();
    const a = await t.browser.open('deepseek');
    const b = await t.browser.open('claude');
    const [wa] = t.host().contentView.children.map((v) => v.webContents);
    // The chat's own address once the site moves to it.
    wa.url = 'https://chat.deepseek.com/a/chat/s/abc';
    wa.fire('did-navigate');
    expect(t.store.list).toEqual([
      { site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' },
      { site: 'claude', url: 'https://claude.ai/new' }
    ]);
    // Closing a chat by hand forgets it; closing the app keeps the rest.
    t.browser.close(b.tabId);
    expect(t.store.list).toEqual([{ site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' }]);
    t.browser.closeAll();
    expect(t.store.list).toEqual([{ site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' }]);
    expect(a.ok).toBe(true);

    // Next start: the chats come back at their addresses. An address on
    // another site, or not https, opens the site's new chat instead.
    const next = setup([
      { site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' },
      { site: 'gemini', url: 'https://evil.example/phish' },
      { site: 'claude', url: 'http://claude.ai/chat/1' },
      { site: 'bing', url: 'https://bing.com/' },
      null
    ]);
    const opened = await next.browser.restore();
    expect(opened).toHaveLength(3);
    expect(next.host().contentView.children.map((v) => v.webContents.url)).toEqual([
      'https://chat.deepseek.com/a/chat/s/abc', 'https://gemini.google.com/app', 'https://claude.ai/new'
    ]);
    // Nothing saved: nothing opens.
    expect(await setup().browser.restore()).toEqual([]);
  });

  it('opens a page that needs you in a small window, and takes it back', async () => {
    const t = setup();
    const a = await t.browser.open('deepseek', undefined, { own: true });
    const view = t.host().contentView.children[0];
    let closed = 0;
    expect(t.browser.popup(a.tabId, 'Sign in to DeepSeek', () => { closed++; })).toEqual({ ok: true });
    const small = t.log.windows.at(-1);
    expect(small.query).toEqual({ title: 'Sign in to DeepSeek', host: 'chat.deepseek.com' });
    expect(small.opts).toMatchObject({ center: true, alwaysOnTop: true, frame: false, show: false });
    expect(small.contentView.children).toEqual([view]);
    expect(t.host().contentView.children).toEqual([]);
    expect(t.browser.list()[0]).toMatchObject({ popup: true, own: true });
    // The app's window does not take the page out of it.
    expect(t.browser.show(a.tabId, { x: 0, y: 0, width: 300, height: 300 })).toEqual({ ok: false });
    expect(small.contentView.children).toEqual([view]);
    // Done: the page goes back out of sight, and nobody closed the window.
    t.browser.closePopup(a.tabId);
    expect(small.destroyed).toBe(true);
    expect(t.host().contentView.children).toEqual([view]);
    expect(closed).toBe(0);
    // You close it: the page is saved from going with it.
    t.browser.popup(a.tabId, 'Confirm you are human', () => { closed++; });
    t.log.windows.at(-1).webContents.fire('did-navigate-in-page'); // its close button
    expect(t.log.windows.at(-1).destroyed).toBe(true);
    expect(closed).toBe(1);
    expect(t.host().contentView.children).toEqual([view]);
    expect(t.browser.list()[0].popup).toBe(false);
    // Closing the chat closes its window.
    t.browser.popup(a.tabId, 'Sign in to DeepSeek');
    t.browser.close(a.tabId);
    expect(t.log.windows.at(-1).destroyed).toBe(true);
  });

  it('offers saved accounts over the sign-in form, and keeps one only once it has worked', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const kept = [];
    let saving = false;
    let t;
    const accounts = {
      available: () => true, saving: () => saving,
      setSaving: (on) => { saving = on; t.browser.accountsChanged(); return true; },
      list: () => [{ id: 'one', site: 'deepseek', email: 'a@example.com' }],
      open: (id) => (id === 'one' ? { site: 'deepseek', email: 'a@example.com', password: 'secret' } : null),
      save: (a) => { kept.push(a); return true; }
    };
    t = setup([], accounts);
    const { tabId } = await t.browser.open('deepseek', undefined, { own: true });
    const view = t.host().contentView.children[0];
    const wc = view.webContents;
    const go = (url) => { wc.url = url; wc.fire('did-navigate-in-page'); };
    t.browser.popup(tabId, 'Sign in to DeepSeek');
    const head = t.log.windows.at(-1).webContents;
    head.heard['need:ready']();
    expect(head.told).toEqual({ offer: false, list: [], saving: false });
    const low = view.bounds.y;
    expect(await t.browser.fill(tabId, 'one')).toMatchObject({ ok: false }); // not the form
    go('https://chat.deepseek.com/sign_in');
    expect(head.told).toEqual({ offer: true, list: [{ id: 'one', email: 'a@example.com' }], saving: false });
    expect(view.bounds.y).toBeGreaterThan(low);
    expect(t.browser.list()[0].form).toBe(true);
    expect(wc.ran).toBeUndefined(); // saving is off: nothing listens in the page
    // You pick one: only the page gets its password.
    head.heard['need:fill']({}, 'one');
    expect(wc.ran).toHaveLength(1);
    expect(wc.ran[0].code).toContain('secret');
    wc.ran[0].resolve(true);
    expect(await t.browser.fill(tabId, 'gone')).toMatchObject({ ok: false });
    expect(JSON.stringify([t.events, head.told, t.browser.list()])).not.toContain('secret');
    // Saving on: a try that fails is not kept, nor one by another way in.
    head.heard['need:saving']({}, true);
    expect(head.told.saving).toBe(true);
    wc.ran.at(-1).resolve({ email: 'b@example.com', password: 'wrong' });
    await wait(5);
    wc.ran.at(-1).resolve({ other: true });
    await wait(5);
    wc.ran.at(-1).resolve({ email: 'b@example.com', password: 'right' });
    await wait(5);
    expect(kept).toEqual([]);
    go('https://chat.deepseek.com/');
    await wait(1300);
    expect(kept).toEqual([{ site: 'deepseek', email: 'b@example.com', password: 'right' }]);
    expect(head.told.offer).toBe(false);
    expect(view.bounds.y).toBe(low);
  });

  it('signs out of one site, and leaves the others alone', async () => {
    const t = setup();
    await t.browser.open('deepseek', 'https://chat.deepseek.com/a/chat/s/a');
    await t.browser.open('claude');
    const [a, b] = t.host().contentView.children.map((v) => v.webContents);
    t.log.cookies = [['one', 'chat.deepseek.com'], ['two', '.deepseek.com'], ['three', '.claude.ai'], ['four', 'notdeepseek.com']].map(([name, domain]) => ({ name, domain, path: '/', secure: true }));
    expect(await t.browser.signOut('deepseek')).toEqual({ ok: true });
    expect(t.log.cookies.map((c) => c.name)).toEqual(['three', 'four']);
    expect(t.log.removed).toEqual(['https://chat.deepseek.com/', 'https://deepseek.com/']);
    expect(t.log.cleared.origin).toBe('https://chat.deepseek.com');
    expect([a.reloaded, b.reloaded]).toEqual([true, undefined]);
    expect(await t.browser.signOut('nope')).toMatchObject({ ok: false });
  });

  it('keeps the chats of the webllm command apart from the app’s own', async () => {
    const saved = [{ site: 'claude', url: 'https://claude.ai/chat/1' }];
    const t = setup(saved);
    // Started without a window: the app's saved chats stay as they are.
    const own = await t.browser.open('deepseek', undefined, { own: true });
    expect(t.store.list).toEqual(saved);
    await t.browser.restore();
    expect(t.store.list).toEqual(saved);
    // The window closes: the command's chat goes on, out of sight.
    t.browser.closeAll();
    expect(t.browser.list().map((p) => p.tabId)).toEqual([own.tabId]);
    expect(t.host().destroyed).toBe(false);
    expect(t.store.list).toEqual(saved);
    // Opened again in the same app.
    await t.browser.restore();
    expect(t.browser.list()).toHaveLength(2);
    expect(t.store.list).toEqual(saved);
  });

  it('lets go of its hidden window with the main one, though pages take a moment to close', async () => {
    const t = setup();
    await t.browser.open('deepseek');
    t.host().contentView.children[0].webContents.close = () => { /* later */ };
    t.browser.closeAll();
    expect(t.host().destroyed).toBe(true); // or the app would never quit
  });

  it('closes a chat, says so, and closes everything with the main window', async () => {
    const t = setup();
    const a = await t.browser.open('deepseek');
    const b = await t.browser.open('deepseek');
    expect(t.browser.list().map((p) => p.tabId)).toEqual([a.tabId, b.tabId]);
    expect(t.browser.close(a.tabId)).toEqual({ ok: true });
    expect(t.events.at(-1)).toEqual({ tabId: a.tabId, closed: true });
    expect(t.browser.has(a.tabId)).toBe(false);
    t.browser.closeAll();
    expect(t.browser.list()).toEqual([]);
    expect(t.host().destroyed).toBe(true);
  });
});
