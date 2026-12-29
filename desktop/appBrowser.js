'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The browser inside the app. A chat can run in a view of the app itself,
 * with the WebLLM extension loaded into its own session, so it reaches the
 * bridge like any other browser. Each chat is a WebContentsView:
 *
 * - The one the Browser panel shows sits in the main window, over the panel.
 * - The rest wait in a helper window moved off every screen. Chromium stops
 *   drawing views that are hidden or in a hidden window, and some sites
 *   (DeepSeek) stop showing new replies then. A shown window off the screen
 *   keeps drawing once the occlusion check is off (see OCCLUSION_SWITCH).
 *   macOS moves such a window back onto the screen unless it may be larger
 *   than the screen (enableLargerThanScreen).
 */

const path = require('path');
const { WATCH, fillScript } = require('./accounts');

const PARTITION = 'persist:webllm-app';
// Where a new chat starts on each site that can run in the app.
const SITE_URLS = {
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  deepseek: 'https://chat.deepseek.com/'
};
// What a page may ask for. Everything else (camera, location, notifications…)
// is refused without asking.
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
// A site that sends you from a chat to its start page this soon does not have it.
const LOST_MS = 25000;
// How long a page stays off its sign-in address before you count as signed in.
const SIGNED_IN_MS = 1200;
// The size chats lay out at while they wait off the screen.
const PARK_SIZE = { width: 1200, height: 860 };
// The app sets this before it starts: without it Windows and macOS report the
// helper window as covered and Chromium stops drawing it.
const OCCLUSION_SWITCH = process.platform === 'darwin' ? ['disable-backgrounding-occluded-windows'] : ['disable-features', 'CalculateNativeWinOcclusion'];
// The small window a page opens in by itself when it needs you (the `webllm`
// command: a sign-in, a human check). The page fills it under its title.
const POPUP = { width: 460, height: 660, head: 56, edge: 8, row: 40 };
// Where a site takes an email and a password on its own address: those can be
// kept and filled in.
const FORM_PATHS = { deepseek: /^\/sign_in\b/ };
const WORLD = 1001; // the app's own scripts in a page, out of reach of the page's
function signInForm(site, url) {
  try { return sameSite(site, url) && Boolean(FORM_PATHS[site]) && FORM_PATHS[site].test(new URL(url).pathname); } catch (_) { return false; }
}

function parkPosition(displays) {
  const left = Math.min(0, ...displays.map((d) => d.bounds.x));
  const top = Math.min(0, ...displays.map((d) => d.bounds.y));
  return { x: left - PARK_SIZE.width - 6000, y: top + 60 };
}

// A saved page may reopen only on its own site, over https.
function sameSite(site, url) {
  try {
    const want = new URL(SITE_URLS[site]);
    const got = new URL(String(url || ''));
    return got.protocol === 'https:' && got.hostname === want.hostname;
  } catch (_) {
    return false;
  }
}

// Pages where a site signs you in, on its own address.
const SIGN_IN_PATHS = {
  chatgpt: /^\/auth\//,
  claude: /^\/(login|signup|magic-link)\b/,
  deepseek: /^\/(sign_in|sign_up|forgot_password)\b/
};
// The addresses that are a chat, not a site's start page.
const CHAT_PATHS = {
  gemini: /^\/app\/[\w-]+/,
  chatgpt: /^\/c\/[\w-]+/,
  claude: /^\/chat\/[\w-]+/,
  deepseek: /^\/a\/chat\/s\/[\w-]+/
};
function isChat(site, url) {
  try { return Boolean(CHAT_PATHS[site]) && CHAT_PATHS[site].test(new URL(url).pathname); } catch (_) { return false; }
}
// What the page wants from you before its chat can go on: 'signin' (its own
// sign-in page, or one it sent you to), 'human' (Cloudflare's check in front
// of the site), or ''.
function pageNeeds(site, url, title) {
  let at;
  try { at = new URL(String(url || '')); } catch (_) { return ''; }
  if (at.protocol !== 'https:' || !SITE_URLS[site]) return '';
  if (at.hostname !== new URL(SITE_URLS[site]).hostname) return 'signin';
  if (SIGN_IN_PATHS[site] && SIGN_IN_PATHS[site].test(at.pathname)) return 'signin';
  return /^just a moment/i.test(String(title || '')) ? 'human' : '';
}

function validBounds(b) {
  if (!b || typeof b !== 'object') return null;
  const n = (v) => Math.round(Number(v));
  const out = { x: n(b.x), y: n(b.y), width: n(b.width), height: n(b.height) };
  if (!Object.values(out).every(Number.isFinite) || out.width < 50 || out.height < 50) return null;
  return out;
}

/**
 * @param {object} deps
 * @param {object} deps.electron  { session, WebContentsView, BrowserWindow, screen, shell }
 * @param {string} deps.extensionDir  the unpacked WebLLM extension
 * @param {() => object|null} deps.getWindow  the app's main window
 * @param {(state: object) => void} deps.emit  page changes, for the panel
 * @param {object} [deps.store]  { read(): Array, write(list) } for chats kept across restarts
 * @param {object} [deps.accounts]  the saved sign-ins (accounts.js)
 */
function createAppBrowser({ electron, extensionDir, getWindow, emit, store, icon, accounts }) {
  const { session, WebContentsView, BrowserWindow, screen, shell } = electron;
  // tabId (webContents id) -> { view, site, own, popup }. own: a chat of the
  // `webllm` command, not one of the app's: it is not reopened at the next
  // start, and outlives the main window.
  const views = new Map();
  let quitting = false; // the app is closing: the saved chats stay as they are
  let kept = false; // the app's own chats were opened: only then is the list theirs to write

  // The open chats, by site and address, for the next start.
  function persist() {
    if (!store || quitting || !kept) return;
    const list = [];
    for (const { site, home, own } of views.values()) if (!own) list.push({ site, url: home });
    try { store.write(list); } catch (_) { /* kept next time */ }
  }
  // Follows one page: where its chat is (a sign-in page is not it), and when
  // you have signed in. Then it goes back to its chat, and the other pages of
  // that site, signed out like it was, do too.
  function follow(entry, wc) {
    const url = wc.getURL();
    if (pageNeeds(entry.site, url, '') === 'signin') {
      entry.signin = true;
      if (signInForm(entry.site, url)) watchForm(entry, wc); else entry.typed = null;
      clearTimeout(entry.settled);
      entry.settled = null;
      return;
    }
    if (!sameSite(entry.site, url)) return;
    if (isChat(entry.site, url)) entry.lost = '';
    if (!entry.signin) {
      if (!isChat(entry.site, url) && isChat(entry.site, entry.home) && Date.now() < entry.until) entry.lost = entry.home;
      entry.home = url;
      return;
    }
    // A page can pass through the site on its way to signing in: wait a moment.
    if (entry.settled) return;
    entry.settled = setTimeout(() => {
      entry.settled = null;
      if (wc.isDestroyed()) return;
      entry.signin = false;
      save();
      // It worked: now it may be kept, if you asked for that.
      if (entry.typed && accounts && accounts.saving()) accounts.save({ site: entry.site, ...entry.typed });
      entry.typed = null;
      const go = (e, page) => { e.until = Date.now() + LOST_MS; return page.loadURL(e.home).catch(() => { /* reported through the page state */ }); };
      if (entry.home !== wc.getURL()) go(entry, wc);
      for (const other of views.values()) {
        const page = other.view.webContents;
        if (other === entry || other.site !== entry.site || !other.signin || page.isDestroyed()) continue;
        clearTimeout(other.settled);
        other.settled = null;
        other.signin = false; // still signed out: its own address says so again
        go(other, page);
      }
    }, SIGNED_IN_MS);
  }
  // While saving is on: what you sign in with, held until it has worked.
  async function watchForm(entry, wc) {
    if (!accounts || !accounts.saving() || entry.watch) return;
    const mine = entry.watch = {};
    try {
      for (;;) {
        const got = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: WATCH }]);
        if (entry.watch !== mine || !got) return;
        entry.typed = accounts.saving() && got.password ? { email: String(got.email), password: String(got.password) } : null;
        if (!accounts.saving() || wc.isDestroyed() || !signInForm(entry.site, wc.getURL())) break;
      }
    } catch (_) { /* the page went away */ }
    if (entry.watch === mine) entry.watch = null;
  }
  // Puts a saved account into the sign-in page. You press its button yourself.
  async function fill(tabId, id) {
    const entry = views.get(tabId);
    const wc = entry && entry.view.webContents;
    if (!wc || wc.isDestroyed() || !signInForm(entry.site, wc.getURL())) return { ok: false, message: 'The sign-in page is not open.' };
    const account = accounts && accounts.open(id);
    if (!account || account.site !== entry.site) return { ok: false, message: 'That account could not be read. Sign in yourself, and save it again.' };
    return signIn(tabId, account.email, account.password);
  }
  // The same with an email and a password you typed on your phone.
  async function signIn(tabId, email, password) {
    const entry = views.get(tabId);
    const wc = entry && entry.view.webContents;
    if (!wc || wc.isDestroyed() || !signInForm(entry.site, wc.getURL())) return { ok: false, message: 'The sign-in page is not open.' };
    let done = false;
    try { done = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: fillScript(new URL(SITE_URLS[entry.site]).hostname, email, password) }]); } catch (_) { /* said below */ }
    if (done !== true) return { ok: false, message: 'The page does not show its email and password fields.' };
    wc.focus();
    return { ok: true };
  }
  // Saving was turned on or off, or an account came or went.
  function accountsChanged() {
    for (const entry of views.values()) {
      const wc = entry.view.webContents;
      if (wc.isDestroyed()) continue;
      if (!accounts.saving()) entry.typed = null;
      if (signInForm(entry.site, wc.getURL())) watchForm(entry, wc);
      headPopup(entry);
    }
  }
  // Forgets a site's sign-in here, and shows its pages as they are then: they
  // ask you to sign in, and go back to their chats after it.
  async function signOut(site) {
    if (!SITE_URLS[site]) return { ok: false, message: 'That AI cannot run inside the app yet.' };
    const started = await start();
    if (!started.ok) return started;
    const at = new URL(SITE_URLS[site]);
    const domain = at.hostname.split('.').slice(-2).join('.');
    try {
      // Asked for by domain, Electron leaves out the cookies of one host only.
      const mine = (await ses.cookies.get({})).filter((c) => ('.' + c.domain).endsWith('.' + domain));
      for (const c of mine) await ses.cookies.remove((c.secure ? 'https://' : 'http://') + c.domain.replace(/^\./, '') + c.path, c.name);
      await ses.clearStorageData({ origin: at.origin, storages: ['localstorage', 'indexdb', 'cachestorage', 'serviceworkers'] });
    } catch (error) { return { ok: false, message: 'Could not sign out: ' + (error && error.message) }; }
    save();
    for (const entry of views.values()) {
      const wc = entry.view.webContents;
      if (entry.site !== site || wc.isDestroyed()) continue;
      entry.typed = null;
      wc.reload();
    }
    return { ok: true };
  }
  // The browser writes a sign-in to disk only some time later. Do it now: it
  // must outlast a crash or a power cut.
  function save() {
    try {
      ses.flushStorageData();
      ses.cookies.flushStore().catch(() => { /* written later, as usual */ });
    } catch (_) { /* the same */ }
  }
  // Reopens the chats that were open when the app last closed.
  async function restore() {
    quitting = false;
    let list = [];
    try { list = (store && store.read()) || []; } catch (_) { list = []; }
    const opened = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || !SITE_URLS[item.site]) continue;
      const reply = await open(item.site, item.url);
      if (reply.ok) opened.push(reply.tabId);
    }
    return opened;
  }
  let ses = null;
  let loading = null;
  let origin = ''; // of the extension in here
  let host = null;
  let shown = null; // tabId shown in the panel

  function start() {
    if (loading) return loading;
    ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
    const extensions = ses.extensions || ses;
    loading = Promise.resolve()
      .then(() => extensions.loadExtension(extensionDir, { allowFileAccess: false }))
      .then((extension) => {
        origin = (extension && extension.url) || '';
        // Its worker starts on its own only when a page wakes it; start it now
        // so it connects to the bridge before the first chat.
        const workers = ses.serviceWorkers;
        if (extension && extension.url && workers && workers.startWorkerForScope) {
          return workers.startWorkerForScope(extension.url).catch(() => null);
        }
        return null;
      })
      .then(() => ({ ok: true }), (error) => {
        loading = null;
        return { ok: false, message: 'Could not load the WebLLM extension into the app: ' + (error && error.message) };
      });
    return loading;
  }

  // Tells the extension in here which bridge is this app's, and its token. To
  // pair would hand the token to whoever asks first, and another WebLLM on
  // this computer could be the one that answers.
  async function introduce({ token, port }) {
    if (!(await start()).ok || !origin) return false;
    const page = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } }).webContents;
    try {
      await page.loadURL(new URL('options.html', origin).href);
      await page.executeJavaScript('chrome.storage.local.set(' + JSON.stringify({ bridgeToken: token, bridgePort: port }) + ')');
      return true;
    } catch (_) { return false; } finally { if (!page.isDestroyed()) page.close(); }
  }

  function offScreen() {
    let displays = [];
    try { displays = screen.getAllDisplays(); } catch (_) {}
    return parkPosition(displays.length ? displays : [{ bounds: { x: 0, y: 0 } }]);
  }
  // A monitor that comes, goes or changes can bring the window into sight.
  function moveOff() {
    if (!host || host.isDestroyed()) return;
    const at = offScreen();
    host.setPosition(at.x, at.y);
  }
  let following = false;
  function parking() {
    if (host && !host.isDestroyed()) return host;
    if (!following && screen.on) {
      following = true;
      ['display-added', 'display-removed', 'display-metrics-changed'].forEach((name) => screen.on(name, moveOff));
    }
    const at = offScreen();
    host = new BrowserWindow({
      x: at.x, y: at.y, width: PARK_SIZE.width, height: PARK_SIZE.height,
      show: false, frame: false, skipTaskbar: true, focusable: false, type: 'toolbar',
      enableLargerThanScreen: true, hiddenInMissionControl: true, // for macOS
      title: 'WebLLM chats', backgroundColor: '#ffffff',
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false }
    });
    host.setPosition(at.x, at.y);
    host.showInactive();
    host.on('closed', () => { host = null; });
    return host;
  }

  function park(tabId) {
    const entry = views.get(tabId);
    if (!entry) return;
    const main = getWindow();
    if (main && !main.isDestroyed()) { try { main.contentView.removeChildView(entry.view); } catch (_) {} }
    const h = parking();
    h.contentView.addChildView(entry.view);
    entry.view.setBounds({ x: 0, y: 0, ...(entry.fit || PARK_SIZE) });
  }

  // ------------------------------------- for a phone (remoteAccess.js)
  const contents = (tabId) => (views.has(tabId) ? views.get(tabId).view.webContents : null);
  const size = (tabId) => { const { width, height } = views.has(tabId) ? views.get(tabId).view.getBounds() : PARK_SIZE; return { width, height }; };
  // A page that is out of sight takes the size of the phone's screen, and with
  // null its own again. One you look at here stays as it is.
  function fit(tabId, to) {
    const entry = views.get(tabId);
    if (!entry) return;
    entry.fit = to;
    if (shown !== tabId && !entry.popup && !entry.view.webContents.isDestroyed()) entry.view.setBounds({ x: 0, y: 0, ...(to || PARK_SIZE) });
  }

  function report(tabId, extra) {
    const entry = views.get(tabId);
    if (!entry) return emit({ tabId, closed: true, ...(extra || {}) });
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    const nav = wc.navigationHistory || wc;
    follow(entry, wc);
    persist();
    headPopup(entry);
    emit({
      tabId, site: entry.site, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(),
      needs: pageNeeds(entry.site, wc.getURL(), wc.getTitle()), lost: entry.lost, own: entry.own, popup: Boolean(entry.popup), form: signInForm(entry.site, wc.getURL()),
      canGoBack: Boolean(nav.canGoBack && nav.canGoBack()), canGoForward: Boolean(nav.canGoForward && nav.canGoForward())
    });
  }

  // A new chat on the site, or (url) a chat it had open before.
  async function open(site, at, { own = false } = {}) {
    if (!SITE_URLS[site]) return { ok: false, message: 'That AI cannot run inside the app yet.' };
    const url = at && sameSite(site, at) ? at : SITE_URLS[site];
    const started = await start();
    if (!started.ok) return started;
    const view = new WebContentsView({
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    });
    if (view.setBorderRadius) view.setBorderRadius(12); // as the panel and window around it
    const wc = view.webContents;
    const tabId = wc.id;
    if (!own) kept = true;
    views.set(tabId, { view, site, home: url, signin: false, settled: null, until: Date.now() + LOST_MS, lost: '', own, popup: null, watch: null, typed: null, fit: null });
    // Links that open a new window go to the user's browser.
    wc.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//i.test(target)) shell.openExternal(target);
      return { action: 'deny' };
    });
    const update = () => report(tabId);
    ['did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading'].forEach((name) => wc.on(name, update));
    wc.on('did-navigate', () => { const entry = views.get(tabId); if (entry) entry.watch = null; update(); }); // a new page: nothing listens in it yet
    wc.on('destroyed', () => {
      const gone = views.get(tabId);
      if (gone) clearTimeout(gone.settled);
      views.delete(tabId);
      if (gone) shutPopup(gone);
      if (shown === tabId) shown = null;
      persist();
      emit({ tabId, closed: true });
    });
    park(tabId);
    wc.loadURL(url).catch(() => { /* reported through the page state */ });
    update();
    return { ok: true, tabId };
  }

  // Show one chat over the panel (bounds in the main window), or none.
  function show(tabId, bounds) {
    const main = getWindow();
    // A page in its own small window stays there.
    const want = tabId != null && views.has(tabId) && !views.get(tabId).popup ? tabId : null;
    const rect = validBounds(bounds);
    if (shown != null && (shown !== want || !rect)) { park(shown); shown = null; }
    if (want == null || !rect || !main || main.isDestroyed()) return { ok: want != null };
    const entry = views.get(want);
    if (shown !== want) {
      if (host && !host.isDestroyed()) { try { host.contentView.removeChildView(entry.view); } catch (_) {} }
      main.contentView.addChildView(entry.view);
      shown = want;
    }
    entry.view.setBounds(rect);
    return { ok: true };
  }

  function shutPopup(entry) {
    const own = entry.popup;
    entry.popup = null;
    if (own && !own.isDestroyed()) own.destroy();
  }
  // The head of the small window, over a sign-in form: the accounts to fill
  // in, and if this one is to be kept.
  function headPopup(entry) {
    const own = entry.popup;
    const wc = entry.view.webContents;
    if (!own || own.isDestroyed() || wc.isDestroyed()) return;
    const offer = Boolean(accounts && accounts.available() && signInForm(entry.site, wc.getURL()));
    const list = offer ? accounts.list(entry.site).map(({ id, email }) => ({ id, email })) : [];
    const head = POPUP.head + (offer ? POPUP.row : 0) + (list.length ? POPUP.row : 0);
    entry.view.setBounds({ x: POPUP.edge, y: head, width: POPUP.width - 2 * POPUP.edge, height: POPUP.height - head - POPUP.edge });
    own.webContents.send('need:accounts', { offer, list, saving: offer && accounts.saving() });
  }
  // Opens a page in a small window of its own, in the middle of the screen and
  // over other programs. onClosed: you closed it without finishing.
  function popup(tabId, title, onClosed) {
    const entry = views.get(tabId);
    if (!entry) return { ok: false, message: 'That page is no longer open.' };
    if (entry.popup) return { ok: true };
    if (shown === tabId) shown = null;
    const own = new BrowserWindow({
      width: POPUP.width, height: POPUP.height, useContentSize: true, center: true, show: false,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false, alwaysOnTop: true,
      frame: false, title, icon, backgroundColor: '#282a2c',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'needPreload.js') }
    });
    entry.popup = own;
    for (const w of [getWindow(), host]) {
      if (w && !w.isDestroyed()) { try { w.contentView.removeChildView(entry.view); } catch (_) {} }
    }
    own.contentView.addChildView(entry.view);
    const ipc = own.webContents.ipc;
    ipc.on('need:ready', () => headPopup(entry));
    ipc.on('need:fill', (_event, id) => { fill(tabId, String(id || '')); });
    ipc.on('need:saving', (_event, on) => { if (accounts) accounts.setSaving(on === true); });
    // The page moves back out of the window before it goes, or it would go too.
    const putAway = () => {
      if (entry.popup !== own) return;
      entry.popup = null;
      if (!entry.view.webContents.isDestroyed()) { park(tabId); report(tabId); }
      if (onClosed) onClosed();
    };
    own.on('close', putAway);
    own.on('closed', putAway);
    // Its close button (need.js). A page that closes itself would skip 'close'.
    own.webContents.on('did-navigate-in-page', () => { if (!own.isDestroyed()) own.close(); });
    own.loadFile(path.join(__dirname, 'renderer', 'need.html'), { query: { title, host: new URL(SITE_URLS[entry.site]).hostname } })
      .catch(() => { /* the page itself is what matters */ });
    own.show();
    own.focus();
    entry.view.webContents.focus();
    report(tabId);
    return { ok: true };
  }
  // Puts the page back out of sight: it has what it needed.
  function closePopup(tabId) {
    const entry = views.get(tabId);
    if (!entry || !entry.popup) return;
    const own = entry.popup;
    entry.popup = null;
    park(tabId);
    if (!own.isDestroyed()) own.destroy();
    report(tabId);
  }

  function navigate(tabId, action) {
    const entry = views.get(tabId);
    if (!entry) return { ok: false, message: 'That page is no longer open.' };
    const wc = entry.view.webContents;
    const nav = wc.navigationHistory || wc;
    if (action === 'back' && nav.canGoBack()) nav.goBack();
    else if (action === 'forward' && nav.canGoForward()) nav.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'new') { entry.until = 0; entry.lost = ''; wc.loadURL(SITE_URLS[entry.site]).catch(() => { /* reported through the page state */ }); }
    else if (action === 'external') {
      const url = wc.getURL();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    } else return { ok: false, message: 'Unknown action.' };
    return { ok: true };
  }

  function close(tabId) {
    const entry = views.get(tabId);
    if (!entry) return { ok: false, message: 'That page is no longer open.' };
    if (shown === tabId) shown = null;
    for (const w of [getWindow(), host, entry.popup]) {
      if (w && !w.isDestroyed()) { try { w.contentView.removeChildView(entry.view); } catch (_) {} }
    }
    entry.view.webContents.close();
    return { ok: true };
  }

  function list() {
    return [...views.keys()].map((tabId) => {
      const wc = views.get(tabId).view.webContents;
      const { site, own, popup: small } = views.get(tabId);
      const url = wc.isDestroyed() ? '' : wc.getURL();
      const title = wc.isDestroyed() ? '' : wc.getTitle();
      return { tabId, site, url, title, needs: pageNeeds(site, url, title), lost: views.get(tabId).lost, own, popup: Boolean(small), form: signInForm(site, url) };
    });
  }

  // When the main window goes, the chats in the app go with it; they come
  // back at the next start. Those of the `webllm` command go on.
  function closeAll() {
    quitting = true;
    for (const [tabId, entry] of [...views]) if (!entry.own) close(tabId);
    // Closed pages take a moment to go; only the command's are still wanted.
    if ([...views.values()].some((entry) => entry.own)) return;
    if (host && !host.isDestroyed()) host.destroy();
    host = null;
  }

  return { start, introduce, open, restore, show, popup, closePopup, navigate, close, list, closeAll, fill, signIn, accountsChanged, signOut, contents, size, fit, has: (tabId) => views.has(tabId) };
}

module.exports = { createAppBrowser, sameSite, signInForm, pageNeeds, PARTITION, SITE_URLS, OCCLUSION_SWITCH, parkPosition, validBounds, PARK_SIZE };
