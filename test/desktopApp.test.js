// @vitest-environment jsdom
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const dir = path.join(__dirname, '..', 'desktop', 'renderer');
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
const markdownSrc = fs.readFileSync(path.join(dir, 'markdown.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
const localSrc = fs.readFileSync(path.join(dir, 'localAi.js'), 'utf8');
const promptSrc = fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', 'prompt.js'), 'utf8');

const TABS = [
  { key: '1:10', tabId: 10, title: 'Fix login', browser: 'Opera GX', chatId: 'c10', connected: true, busy: false, model: 'Hydrogen',
    agentic: false, autoSend: false, allowAnyCommand: true, sessionId: 'sess-1', sessions: [{ id: 'sess-1', name: 'default', type: 'local' }] },
  { key: '1:11', tabId: 11, title: 'Trip ideas', browser: 'Opera GX', chatId: 'c11', connected: true, busy: true, model: 'Auto',
    agentic: true, autoSend: true, allowAnyCommand: true, sessionId: 'sess-1', sessions: [] }
];
const MODELS = [
  { id: 'm-auto', label: 'Auto', detail: 'Adapts to your needs', locked: false, selected: false },
  { id: 'm-h', label: 'Hydrogen', detail: 'Everyday help', locked: false, selected: true },
  { id: 'm-n', label: 'Neon', detail: 'Deeper analysis', locked: false, selected: false },
  { id: 'upsell_ULTRA', label: 'Carbon', detail: 'Code & complex work', locked: true, selected: false }
];
const BRIEFING = 'LLM2Shell Agentic mode is active. For the rest of this conversation, act as an autonomous agent…';

function boot(options = {}) {
  // jsdom gives file:// pages no localStorage (Electron does), so use a plain origin.
  const dom = new JSDOM(html.replace(/<script[\s\S]*?<\/script>/g, ''),
    { url: 'http://desktop.test/index.html', pretendToBeVisual: true, runScripts: 'outside-only' });
  const win = dom.window;
  if (options.consent) win.localStorage.setItem('llm2shell.agenticWarning', 'hidden');
  if (options.bridgeAuto) win.localStorage.setItem('llm2shell.bridgeAuto', options.bridgeAuto);
  if (options.appChats) win.localStorage.setItem('llm2shell.appChats', 'on'); // the earlier DeepSeek-only switch
  if (options.appSites) win.localStorage.setItem('llm2shell.appSites', JSON.stringify(options.appSites));
  const listeners = { status: [], event: [], update: [], appBrowser: [], local: [], notifyOpen: [] };
  const localAnswers = [];
  const sent = [];
  const requests = [];
  const notices = [];
  let answer = (msg) => (msg.action === 'models' ? { ok: true, models: MODELS, current: 'Hydrogen' } : { ok: true });
  win.URL.createObjectURL = () => 'blob:preview';
  win.URL.revokeObjectURL = () => {};
  win.llm2shell = {
    status: () => Promise.resolve({ state: 'connecting' }),
    send: (msg) => { sent.push(msg); return Promise.resolve(true); },
    request: (msg) => { requests.push(msg); return Promise.resolve(answer(msg)); },
    onStatus: (fn) => listeners.status.push(fn),
    onEvent: (fn) => listeners.event.push(fn),
    openMedia: () => Promise.resolve(''),
    showMedia: () => Promise.resolve(),
    openExternal: (url) => { requests.push({ type: 'openExternal', url }); return Promise.resolve(); },
    notify: (title, body, options) => { notices.push({ title, body, ...(options || {}) }); return Promise.resolve(true); },
    onNotifyOpen: (fn) => listeners.notifyOpen.push(fn),
    flash: () => Promise.resolve(),
    startBridge: (agentic) => { requests.push({ type: 'startBridge', agentic }); return Promise.resolve({ ok: true }); },
    restartBridge: (agentic) => { requests.push({ type: 'restartBridge', agentic }); return Promise.resolve({ ok: true }); },
    bridgeInfo: () => Promise.resolve({ owned: options.owned === true }),
    stopBridge: () => { requests.push({ type: 'stopBridge' }); return Promise.resolve({ ok: true }); },
    copyToken: () => { requests.push({ type: 'copyToken' }); return Promise.resolve({ ok: true }); },
    appInfo: () => Promise.resolve({ packaged: options.packaged === true, version: '0.3.0', home: 'C:\\Users\\me' }),
    revealPath: (p) => { requests.push({ type: 'revealPath', path: p }); return Promise.resolve(options.reveal || { ok: true, opened: p }); },
    repoInfo: () => Promise.resolve({ ok: true, name: 'inayoo/WebLLM', description: 'Shell for AI chats', stars: 1234, forks: 56, issues: 7 }),
    browsers: () => Promise.resolve([
      { id: 'operagx', name: 'Opera GX', extensionsUrl: 'opera://extensions', icon: 'data:image/png;base64,iVBORw0KGgo=' },
      { id: 'edge', name: 'Microsoft Edge', extensionsUrl: 'edge://extensions' }
    ]),
    extensionDir: () => Promise.resolve({ ok: true, dir: 'C:\\Data\\WebLLM\\browser-extension' }),
    openBrowser: (id) => { requests.push({ type: 'openBrowser', id }); return Promise.resolve({ ok: true, url: 'opera://extensions' }); },
    copyText: (text) => { requests.push({ type: 'copyText', text }); return Promise.resolve(true); },
    showExtension: () => Promise.resolve(true),
    dragExtension: () => { requests.push({ type: 'dragExtension' }); },
    updateState: () => Promise.resolve({ state: 'idle' }),
    installUpdate: () => { requests.push({ type: 'installUpdate' }); return Promise.resolve(true); },
    onUpdate: (fn) => listeners.update.push(fn),
    pickFolder: (start) => { requests.push({ type: 'pickFolder', start }); return Promise.resolve(options.folder || null); },
    onBridgeExit: () => {}
  };
  // The browser inside the app (the Browser panel).
  if (options.appBrowser) {
    Object.assign(win.llm2shell, {
      appBrowserStart: () => { requests.push({ type: 'appBrowserStart' }); return Promise.resolve({ ok: true }); },
      appBrowserOpen: (site, url) => { requests.push({ type: 'appBrowserOpen', site, ...(url ? { url } : {}) }); return Promise.resolve({ ok: true, tabId: 21 }); },
      appBrowserShow: (tabId, bounds) => { requests.push({ type: 'appBrowserShow', tabId, bounds }); return Promise.resolve({ ok: true }); },
      appBrowserNav: (tabId, action) => { requests.push({ type: 'appBrowserNav', tabId, action }); return Promise.resolve({ ok: true }); },
      appBrowserClose: (tabId) => { requests.push({ type: 'appBrowserClose', tabId }); return Promise.resolve({ ok: true }); },
      appBrowserList: () => Promise.resolve(options.appViews || []),
      onAppBrowser: (fn) => listeners.appBrowser.push(fn)
    });
  }
  // DeepSeek chats kept on this PC.
  if (options.saved) {
    const find = (id) => options.saved.find((c) => c.id === id) || null;
    Object.assign(win.llm2shell, {
      savedChats: () => Promise.resolve(options.saved.map(({ messages, ...c }) => c)),
      savedChat: (id) => Promise.resolve(find(id)),
      savedChatAt: (site, url) => Promise.resolve((options.saved.find((c) => c.url === url) || {}).id || null),
      savedChatPast: (site, chatId) => { requests.push({ type: 'savedChatPast', chatId }); return Promise.resolve(options.past || null); },
      savedChatCarry: (id, tabId, reads) => { requests.push({ type: 'savedChatCarry', id, tabId, reads }); return Promise.resolve('\n\n[Earlier chat]\nWhat was saved.\n[End of earlier chat]'); },
      savedChatRemove: (id) => { requests.push({ type: 'savedChatRemove', id }); options.saved = options.saved.filter((c) => c.id !== id); return Promise.resolve(true); }
    });
  }
  Object.assign(win.llm2shell, options.api || {});
  win.eval(markdownSrc);
  win.eval(localSrc);
  win.eval(promptSrc);
  // Local AI (Qwen4 on this PC).
  if (options.localAi) {
    Object.assign(win.llm2shell, {
      localAiCheck: () => { requests.push({ type: 'localAiCheck' }); return Promise.resolve(JSON.parse(JSON.stringify(options.localAi()))); },
      localAiInstall: (variant, dir) => { requests.push({ type: 'localAiInstall', variant, dir }); return Promise.resolve({ ok: true }); },
      // A drive with 40 GB free; a folder named small has 10 GB.
      localAiPlace: (dir, variant) => {
        requests.push({ type: 'localAiPlace', dir, variant });
        const drive = dir.slice(0, 2);
        const freeGB = /small/.test(dir) ? 10 : 40;
        const needGB = 33.5;
        return Promise.resolve({ ok: true, dir, store: dir.replace(/\\$/, '') + '\\.WebLLM-local', drive, freeGB, needGB, enough: freeGB >= needGB });
      },
      localAiPickPlace: () => { requests.push({ type: 'localAiPickPlace' }); return Promise.resolve(options.pickPlace ? options.pickPlace() : null); },
      localAiCancel: (remove) => { requests.push({ type: 'localAiCancel', remove }); return Promise.resolve({ ok: true }); },
      localAiRemove: () => { requests.push({ type: 'localAiRemove' }); return Promise.resolve({ ok: true }); },
      localAiStart: () => Promise.resolve({ ok: true }),
      localAiStop: () => { requests.push({ type: 'localAiStop' }); return Promise.resolve({ ok: true }); },
      localAiWatch: (on) => { requests.push({ type: 'localAiWatch', on }); return Promise.resolve({ ok: true }); },
      localAiChat: (id, messages) => new Promise((resolve) => { requests.push({ type: 'localAiChat', id, messages }); localAnswers.push(resolve); }),
      localAiAbort: (id) => { requests.push({ type: 'localAiAbort', id }); return Promise.resolve({ ok: true }); },
      // A stand-in tokenizer: a token for every 4 characters.
      localAiTokens: (texts) => { requests.push({ type: 'localAiTokens', texts }); return Promise.resolve({ ok: true, counts: texts.map((t) => Math.ceil(t.length / 4)) }); },
      localAiChats: () => Promise.resolve(options.localChats || []),
      localAiSaveChat: (chat) => { requests.push({ type: 'localAiSaveChat', chat }); return Promise.resolve({ ok: true }); },
      localAiDeleteChat: (id) => { requests.push({ type: 'localAiDeleteChat', id }); return Promise.resolve({ ok: true }); },
      onLocalAi: (fn) => listeners.local.push(fn)
    });
  }
  win.eval(appSrc);
  const doc = win.document;
  const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
  const until = async (test, ms = 3000) => {
    const start = Date.now();
    while (!test()) {
      if (Date.now() - start > ms) throw new Error('condition not met');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const app = {
    win, doc, sent, requests, notices, flush, until,
    setAnswer: (fn) => { answer = fn; },
    status: (s) => listeners.status.forEach((fn) => fn(s)),
    update: (u) => listeners.update.forEach((fn) => fn(u)),
    event: (e) => listeners.event.forEach((fn) => fn(e)),
    page: (p) => listeners.appBrowser.forEach((fn) => fn(p)),
    clickNotice: (key) => listeners.notifyOpen.forEach((fn) => fn(key)),
    local: (kind, data) => listeners.local.forEach((fn) => fn(kind, data)),
    localAnswers,
    $: (sel) => doc.querySelector(sel),
    $$: (sel) => [...doc.querySelectorAll(sel)],
    actions: (action) => requests.filter((r) => r.action === action),
    key: (key, extra = {}) => doc.dispatchEvent(new win.KeyboardEvent('keydown', { key, ctrlKey: true, ...extra })),
    visible: (sel) => [...doc.querySelectorAll(sel)].find((v) => !v.hidden),
    dialogButton: (label) => [...doc.querySelectorAll('#modal button')].find((b) => b.textContent === label)
  };
  return app;
}

// New chats need their AI chosen under Models first.
function pickSite(app, site) {
  app.$('#btn-model').click();
  const item = app.$$('#model-menu .site-item').find((b) => b.querySelector('.m-label').textContent.toLowerCase() === site);
  item.click();
}

function online(app, tabs = TABS, allowAnyCommand = true) {
  app.status({ state: 'online', hello: { allowAnyCommand, tabs, mediaDir: 'C:\\Temp\\LLM2Shell\\media' } });
}

describe('desktop app renderer', () => {
  it('offers to start the bridge when it is offline', async () => {
    const app = boot();
    app.status({ state: 'offline', message: 'The bridge is not running.' });
    expect(app.$('#welcome-title').textContent).toBe('WebLLM is offline');
    expect(app.$('#status').textContent).toContain('Bridge is off');
    expect(app.$('#input').disabled).toBe(true);
    const buttons = app.$$('#welcome-actions button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Start bridge', 'Start with Agentic']);
    buttons[0].click();
    expect(app.requests.at(-1)).toEqual({ type: 'startBridge', agentic: false });
    // While that start is under way, another start does nothing.
    app.$$('#welcome-actions button')[0].click();
    expect(app.requests.filter((r) => r.type === 'startBridge')).toHaveLength(1);

    const other = boot();
    other.status({ state: 'offline', message: 'The bridge is not running.' });
    other.$$('#welcome-actions button')[1].click();
    expect(other.$('#modal h2').textContent).toBe('Allow Agentic mode?');
    other.dialogButton('Start').click();
    await other.flush();
    expect(other.requests.at(-1)).toEqual({ type: 'startBridge', agentic: true });
  });

  it('turns the bridge on and off with the switch, and starts it with the app while it is on', async () => {
    const app = boot();
    app.status({ state: 'offline', message: 'The bridge is not running.' });
    const sw = () => app.$('#status .bridge-switch');
    expect(sw().getAttribute('aria-checked')).toBe('false');
    // Nothing starts on its own the first time.
    expect(app.requests.filter((r) => r.type === 'startBridge')).toEqual([]);
    sw().click();
    await app.flush();
    expect(app.requests.at(-1)).toEqual({ type: 'startBridge', agentic: false });
    expect(app.win.localStorage.getItem('llm2shell.bridgeAuto')).toBe('on');
    expect(sw().getAttribute('aria-checked')).toBe('true');
    expect(app.$('#status').textContent).toContain('Starting the bridge…');

    // Next launch: it was on, so the app starts it again, in the same mode.
    const next = boot({ bridgeAuto: 'agentic' });
    next.status({ state: 'connecting' });
    expect(next.requests.filter((r) => r.type === 'startBridge')).toEqual([]);
    next.status({ state: 'offline' });
    await next.flush();
    expect(next.requests.filter((r) => r.type === 'startBridge')).toEqual([{ type: 'startBridge', agentic: true }]);
    const off = boot({ bridgeAuto: 'off' });
    off.status({ state: 'offline' });
    await off.flush();
    expect(off.requests.filter((r) => r.type === 'startBridge')).toEqual([]);
  });

  it('turns off only a bridge the app started, after asking', async () => {
    const owned = boot({ owned: true, bridgeAuto: 'on' });
    online(owned, []);
    await owned.flush();
    owned.$('#status .bridge-switch').click();
    expect(owned.$('#modal h2').textContent).toBe('Turn the bridge off?');
    owned.dialogButton('Turn off').click();
    await owned.flush();
    expect(owned.requests.at(-1)).toEqual({ type: 'stopBridge' });
    expect(owned.win.localStorage.getItem('llm2shell.bridgeAuto')).toBe('off');

    const outside = boot();
    online(outside, []);
    await outside.flush();
    outside.$('#status .bridge-switch').click();
    expect(outside.$('#modal h2')?.textContent).not.toBe('Turn the bridge off?');
    expect(outside.requests.some((r) => r.type === 'stopBridge')).toBe(false);
    expect(outside.$('#toasts').textContent).toContain('started outside the app');
  });

  it('copies the bridge token for the extension popup', async () => {
    const app = boot();
    online(app, []);
    app.$('#status .key-btn').click();
    await app.flush();
    expect(app.requests.at(-1)).toEqual({ type: 'copyToken' });
    expect(app.$('#toasts').textContent).toContain('Token copied');
    app.status({ state: 'no-token' });
    expect(app.$('#status .key-btn')).toBe(null);
  });

  it('onboards the installed app: pick a browser, add the extension, wait for it to pair', async () => {
    const app = boot({ packaged: true });
    await app.until(() => app.$('#onboarding') && !app.$('#onboarding').hidden && app.$$('.ob-browser').length === 2);
    expect(app.$('.ob-title').textContent).toBe('Welcome to WebLLM');
    expect(app.$$('.ob-browser').map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([['Opera GX', 'true'], ['EMicrosoft Edge', 'false']]);
    // The browser's own icon; a letter only when there is none.
    expect(app.$$('.ob-browser')[0].querySelector('img.ob-browser-icon').getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    app.$$('.ob-browser')[1].click();
    [...app.doc.querySelectorAll('.ob-actions button')].find((b) => b.textContent === 'Continue').click();
    await app.until(() => app.$('.ob-folder-path') && app.$('.ob-folder-path').textContent.includes('browser-extension'));
    expect(app.$('.ob-title').textContent).toBe('Add WebLLM to Microsoft Edge');
    expect(app.$('.ob-code').textContent).toBe('edge://extensions');

    // The bridge is off: setup turns it on once, then opens pairing. Its
    // retries only update the status line; the page is not rebuilt.
    const card = app.$('.ob-card');
    app.status({ state: 'offline' });
    await app.until(() => app.requests.some((r) => r.type === 'startBridge'));
    for (let i = 0; i < 5; i++) { app.status({ state: 'connecting' }); app.status({ state: 'offline' }); }
    expect(app.$('.ob-card')).toBe(card);
    expect(app.requests.filter((r) => r.type === 'startBridge')).toHaveLength(1);
    online(app, []);
    app.status({ state: 'online', hello: { allowAnyCommand: false, tabs: [], extensions: [], mediaDir: 'C:\\m' } });
    await app.until(() => app.sent.some((m) => m.type === 'pair.start'));
    expect(app.$('.ob-status').textContent).toBe('Waiting for Microsoft Edge to connect…');

    [...app.doc.querySelectorAll('.ob-step button')].find((b) => b.textContent === 'Open Microsoft Edge').click();
    await app.flush();
    expect(app.requests).toContainEqual({ type: 'openBrowser', id: 'edge' });
    app.$('.ob-folder').dispatchEvent(new app.win.Event('dragstart', { cancelable: true }));
    expect(app.requests).toContainEqual({ type: 'dragExtension' });

    // Another browser that is already connected does not count, and does not
    // end pairing for the one being set up.
    const pairsBefore = app.sent.filter((m) => m.type === 'pair.stop').length;
    app.event({ type: 'extensions', extensions: [{ clientId: 2, browser: 'Opera GX' }] });
    expect(app.$('.ob-status').textContent).toBe('Waiting for Microsoft Edge to connect… (Opera GX is already connected.)');
    expect(app.sent.filter((m) => m.type === 'pair.stop').length).toBe(pairsBefore);

    app.event({ type: 'extensions', extensions: [{ clientId: 2, browser: 'Opera GX' }, { clientId: 3, browser: 'Edge' }] });
    expect(app.$('.ob-status').textContent).toBe('Connected to Edge. You are all set.');
    expect(app.sent.at(-1)).toMatchObject({ type: 'pair.stop' });
    [...app.doc.querySelectorAll('.ob-actions button')].find((b) => b.textContent === 'Open WebLLM').click();
    expect(app.$('#onboarding').hidden).toBe(true);
    expect(app.win.localStorage.getItem('webllm.onboarded')).toBe('yes');
  });

  it('shows an update downloading, then offers the restart that installs it', async () => {
    const app = boot();
    await app.flush();
    expect(app.$('#update').hidden).toBe(true);
    app.update({ state: 'downloading', version: '0.3.7', percent: 40 });
    expect(app.$('#update').hidden).toBe(false);
    expect(app.$('#update').textContent).toContain('Downloading update 0.3.7');
    expect(app.$('#update .update-fill').style.width).toBe('40%');
    app.update({ state: 'ready', version: '0.3.7' });
    expect(app.$('#update').textContent).toContain('Update ready');
    expect(app.$('#update').textContent).toContain('WebLLM 0.3.7 installs when you restart.');
    app.$('#update .update-btn').click();
    await app.flush();
    expect(app.requests.at(-1)).toEqual({ type: 'installUpdate' });
    app.update({ state: 'current', version: '0.3.7' });
    expect(app.$('#update').hidden).toBe(true);
  });

  it('shows the update on the setup screen too, which covers the sidebar', async () => {
    const app = boot({ packaged: true });
    await app.until(() => app.$('#onboarding') && !app.$('#onboarding').hidden && app.$('.ob-update'));
    expect(app.$('.ob-update').hidden).toBe(true);
    app.update({ state: 'ready', version: '0.3.9' });
    expect(app.$('.ob-update').hidden).toBe(false);
    expect(app.$('.ob-update').textContent).toContain('WebLLM 0.3.9 installs when you restart.');
    app.$('.ob-update .update-btn').click();
    await app.flush();
    expect(app.requests.at(-1)).toEqual({ type: 'installUpdate' });
  });

  it('reloads the browser extension once after the installed app was updated', async () => {
    const app = boot({ packaged: true });
    app.win.localStorage.setItem('webllm.onboarded', 'yes');
    app.win.localStorage.setItem('webllm.lastVersion', '0.3.1');
    app.status({ state: 'online', hello: { allowAnyCommand: true, tabs: [], extensions: [{ clientId: 1, browser: 'Opera GX' }], mediaDir: 'C:\\m' } });
    await app.until(() => app.sent.some((m) => m.type === 'extension.reload'));
    expect(app.win.localStorage.getItem('webllm.lastVersion')).toBe('0.3.0');
    app.event({ type: 'extensions', extensions: [{ clientId: 1, browser: 'Opera GX' }] });
    await app.flush();
    expect(app.sent.filter((m) => m.type === 'extension.reload')).toHaveLength(1);
  });

  it('can set up another browser from Settings', async () => {
    const app = boot({ packaged: true });
    app.win.localStorage.setItem('webllm.onboarded', 'yes');
    app.status({ state: 'online', hello: { allowAnyCommand: true, tabs: [], extensions: [{ clientId: 1, browser: 'Opera GX' }], mediaDir: 'C:\\m' } });
    app.$('#btn-settings').click();
    expect(app.$('#settings').hidden).toBe(false);
    app.$$('.set-nav-item').find((b) => b.textContent === 'Browsers').click();
    expect([...app.doc.querySelectorAll('.set-browser')].map((b) => b.textContent)).toEqual(['Opera GX']);
    app.$('.set-add').click();
    await app.until(() => !app.$('#onboarding').hidden);
    expect(app.$('.ob-title').textContent).toBe('Welcome to WebLLM');
  });

  it('skips onboarding when run from source, and offers setup when no browser is connected', async () => {
    const app = boot();
    await app.flush();
    expect(app.$('#onboarding').hidden).toBe(true);
    app.status({ state: 'online', hello: { allowAnyCommand: true, tabs: [], extensions: [], mediaDir: 'C:\\m' } });
    const setup = [...app.doc.querySelectorAll('#welcome-actions button')].find((b) => b.textContent === 'Set up a browser');
    expect(setup).toBeTruthy();
    setup.click();
    expect(app.$('#onboarding').hidden).toBe(false);
  });

  it('greets with the new chat screen when no Gemini tab is open', () => {
    const app = boot();
    online(app, []);
    expect(app.$('#main').classList.contains('empty')).toBe(true);
    expect(app.$('#welcome-title').textContent).toBe('Where should we start?');
    expect(app.$('#status').textContent).toContain('Bridge connected');
    expect(app.$('#status').textContent).toContain('Agentic allowed');
    expect(app.$('#input').disabled).toBe(false);
    expect(app.$('#btn-agentic').getAttribute('aria-checked')).toBe('true');
  });

  it('lists Gemini tabs as chats, opens the first, and asks for its history', () => {
    const app = boot();
    online(app);
    const items = app.$$('.tab-item');
    expect(items.map((i) => i.querySelector('.tab-title').textContent)).toEqual(['Fix login', 'Trip ideas']);
    expect(items[0].classList.contains('active')).toBe(true);
    // A working Gemini chat's star moves instead of a spinner.
    expect(items[1].querySelector('.site-icon.gemini.working img').getAttribute('src')).toBe('icons/gemini-working.svg');
    expect(items[1].querySelector('.tab-spin').hidden).toBe(true);
    expect(items[0].querySelector('.site-icon.gemini:not(.working) img').getAttribute('src')).toBe('icons/gemini.svg');
    expect(items[1].querySelector('.tab-dot.agentic:not([hidden])')).not.toBeNull();
    expect(app.$('#top-title').textContent).toContain('Fix login');
    expect(app.$('#model-name').textContent).toBe('Hydrogen');
    expect(app.$('#btn-agentic').getAttribute('aria-checked')).toBe('false');
    expect(app.requests.find((r) => r.action === 'history')).toMatchObject({ type: 'tab.request', key: '1:10', action: 'history' });
  });

  it('renders the mirrored chat, folds LLM2Shell notes, and updates a streaming reply', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [
      { id: 'u0', role: 'user', markdown: BRIEFING, files: [], done: true },
      { id: 'u1', role: 'user', markdown: 'Why does **it** fail?', files: ['log.txt'], done: true },
      { id: 'm2', role: 'model', markdown: '', files: [], done: false }
    ] });
    expect(app.$('#main').classList.contains('empty')).toBe(false);
    const view = app.visible('.chat-view');
    expect(view.querySelector('.sys .tag').textContent).toBe('Agent briefing sent');
    expect(view.querySelector('.msg-user .bubble').innerHTML).toContain('<strong>it</strong>');
    expect(view.querySelector('.msg-user .chip').textContent).toBe('log.txt');
    expect(view.querySelector('.msg-model.streaming .typing')).not.toBeNull();

    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [
      { id: 'm2', role: 'model', markdown: '```powershell\nGet-Date\n```', files: [], done: true },
      { id: 'u3', role: 'user', markdown: 'LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0). Read the file and continue.', files: ['llm2shell-result-1'], done: true }
    ] });
    const reply = view.querySelector('.msg-model');
    expect(reply.classList.contains('streaming')).toBe(false);
    await app.until(() => reply.querySelector('.code [data-action="run"]'));
    expect([...view.querySelectorAll('.sys .tag')].at(-1).textContent).toBe('Result sent to Gemini');
    // Until Gemini answers the result, the chat ends with its moving icon.
    expect(view.lastElementChild.classList.contains('waiting')).toBe(true);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [{ id: 'm4', role: 'model', markdown: 'Done', files: [], done: false }] });
    expect(view.querySelector('.waiting')).toBeNull();
  });

  it('folds every message the extension sends on its own, keeping text you queued in front of one', () => {
    const app = boot();
    online(app);
    const sandbox = 'Not allowed: the sandbox is on, so you may only write inside C:\\Users\\me\\LLM2Shell\\projects and the temp folder. ' +
      'Your command was refused because it writes to C:\\Users\\me\\Desktop\\x.txt. Nothing ran. Details are in llm2shell-result-2.md. Work inside that folder, or ask me to turn off the sandbox.';
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: sandbox, files: ['llm2shell-result-2.md'], done: true },
      { id: 'u1', role: 'user', markdown: 'Not executed: your reply had 2 shell blocks, and WebLLM runs only one shell block per reply. None of them ran. Send the step again as a single shell block. Details are in llm2shell-result-3.md.', files: [], done: true },
      { id: 'u2', role: 'user', markdown: '### LLM2Shell result\n\n**Status:** success · **Exit code:** 0', files: [], done: true },
      { id: 'u3', role: 'user', markdown: 'Also check the logs\n\nLLM2Shell result attached as llm2shell-result-4.md (success, exit code 0). Read the file and continue.', files: ['llm2shell-result-4.md'], done: true }
    ] });
    const view = app.visible('.chat-view');
    expect(view.querySelectorAll('.sys .tag').length).toBe(4);
    expect([...view.querySelectorAll('.sys .tag')].map((t) => t.textContent)).toEqual([
      'Sandbox refused a command · Gemini was told',
      'More than one shell block · Gemini was told',
      'Result sent to Gemini',
      'Result sent to Gemini'
    ]);
    // Only the text you queued is a message of yours.
    expect([...view.querySelectorAll('.msg-user .bubble')].map((b) => b.textContent.trim())).toEqual(['Also check the logs']);
    expect(view.textContent).not.toContain('Not allowed: the sandbox is on');
    const show = view.querySelector('.sys button');
    show.click();
    expect(view.querySelector('.sys-detail').textContent).toBe(sandbox);
  });

  it('types a streaming reply out behind a caret, and shows finished replies at once', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: '', done: false }] });
    const text = 'Here is a longer reply that the site sent in one burst, so the app types it out word by word.';
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [{ id: 'm0', role: 'model', markdown: text, done: false }] });
    const md = () => app.visible('.chat-view').querySelector('.msg-model .md');
    await new Promise((r) => setTimeout(r, 60));
    expect(md().textContent.length).toBeLessThan(text.length);
    expect(md().querySelector('.caret')).not.toBeNull();
    await app.until(() => md().textContent === text);
    expect(md().querySelector('.caret')).not.toBeNull(); // still writing
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [{ id: 'm0', role: 'model', markdown: text + ' Done.', done: true }] });
    await app.until(() => md().textContent === text + ' Done.');
    expect(md().querySelector('.caret')).toBeNull();

    const other = boot();
    online(other);
    other.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'm0', role: 'model', markdown: text, done: true }] });
    expect(other.visible('.chat-view').querySelector('.msg-model .md').textContent).toBe(text);
  });

  it('updates a streaming reply and the sidebar in place, so their animations do not restart', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: '', done: false }] });
    const reply = app.visible('.chat-view').querySelector('.msg-model');
    const avatar = reply.querySelector('.avatar');
    const row = app.$$('.tab-item')[1];
    const spinner = row.querySelector('.site-icon.working');
    for (const text of ['Writing', 'Writing the', 'Writing the command']) {
      app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [{ id: 'm0', role: 'model', markdown: text, done: false }] });
      app.event({ type: 'tabs', tabs: TABS });
    }
    const after = app.visible('.chat-view').querySelector('.msg-model');
    expect(after).toBe(reply);
    expect(after.querySelector('.avatar')).toBe(avatar);
    await app.until(() => after.querySelector('.md').textContent === 'Writing the command');
    expect(app.$$('.tab-item')[1]).toBe(row);
    expect(row.querySelector('.site-icon.working')).toBe(spinner);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Done', done: true }] });
    expect(reply.classList.contains('streaming')).toBe(false);
  });

  it('marks and notifies replies that finish in another chat', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: 'Half', done: false }] });
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Three **ideas**', done: true }] });
    expect(app.notices).toEqual([{ title: 'Trip ideas', body: 'Three ideas' }]);
    app.event({ type: 'tabs', tabs: [TABS[0], { ...TABS[1], busy: false }] });
    expect(app.$$('.tab-item')[1].querySelector('.tab-dot.unread:not([hidden])')).not.toBeNull();
    app.key('2');
    expect(app.$('#top-title').textContent).toContain('Trip ideas');
    expect(app.$$('.tab-item')[1].querySelector('.tab-dot.unread:not([hidden])')).toBeNull();
  });

  it('in Agentic mode notifies only the reply that ends the command loop', () => {
    const app = boot();
    online(app, [TABS[0], { ...TABS[1], agentic: true }]);
    const finish = (id, markdown) => {
      app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', busy: true, messages: [{ id, role: 'model', markdown: 'Half', done: false }] });
      app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', busy: false, messages: [{ id, role: 'model', markdown, done: true }] });
    };
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', reset: true, busy: false, messages: [] });
    finish('m1', 'Checking the folder.\n\n```powershell\nGet-ChildItem\n```');
    finish('m2', 'Now the tests.\n\n```\nnpm test\n```');
    finish('m3', 'Starting it.\n\n```bash\nllm2shell start npm run dev\n```');
    expect(app.notices).toEqual([]);
    // Code that is only shown, not run, still ends the loop.
    finish('m4', 'All done. The fix:\n\n```js\nconst a = 1;\n```');
    expect(app.notices).toHaveLength(1);
    expect(app.notices[0].body).toMatch(/^All done\. The fix:/);
  });

  it('stays quiet when old replies are re-drawn after Gemini reloads', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: 'hi', done: true }] });
    // Gemini adds the older turns one at a time, each already finished.
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', busy: false, messages: [{ id: 'm1', role: 'model', markdown: 'An old answer', done: true }] });
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', busy: false, messages: [{ id: 'm3', role: 'model', markdown: 'Another old one', done: true }] });
    expect(app.notices).toEqual([]);
  });

  it('sends your message as you wrote it, and hides the reminders in older chats', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], agentic: true }]);
    const input = app.$('#input');
    input.value = 'Clean up the build folder';
    input.dispatchEvent(new app.win.Event('input'));
    input.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await app.flush();
    expect(app.actions('send')[0].payload.text).toBe('Clean up the build folder');
    const text = 'Clean up the build folder\n\n(WebLLM: you can run shell commands on my computer. Put the next step in one fenced shell block; it runs.)';
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'u0', role: 'user', markdown: text, files: [], done: true }] });
    expect(app.$('.msg-user .bubble').textContent.trim()).toBe('Clean up the build folder');

    // Chat mode: nothing is added.
    const chat = boot();
    online(chat);
    chat.$('#input').value = 'Hello';
    chat.$('#input').dispatchEvent(new chat.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await chat.flush();
    expect(chat.actions('send')[0].payload.text).toBe('Hello');
  });

  it('refreshes the AI’s memory after explaining what that does', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], agentic: true }]);
    const refresh = app.$('#btn-refresh');
    expect(refresh.hidden).toBe(false);
    refresh.click();
    expect(app.$('#modal h2').textContent).toBe('Refresh Gemini’s memory?');
    expect(app.$('#modal').textContent).toContain('can forget the WebLLM instructions');
    app.dialogButton('Send instructions').click();
    await app.until(() => app.actions('prompt').length === 1);
    expect(app.actions('prompt')[0]).toMatchObject({ key: '1:10' });
  });

  it('takes the sandbox as a terminal set it, before it tells the bridge its own', async () => {
    let answer;
    let change;
    const app = boot({ api: { sandbox: () => new Promise((resolve) => { answer = resolve; }), onSandbox: (fn) => { change = fn; } } });
    online(app);
    await app.flush();
    const told = () => app.sent.filter((m) => m.type === 'sandbox.set').map((m) => m.enabled);
    expect(told()).toEqual([]);
    answer(false);
    await app.flush();
    expect(told()).toEqual([false]);
    expect(app.$('#sandbox-label').textContent).toBe('Sandbox off');
    // Turned on in a terminal while the window is open: no question, it was yours.
    change(true);
    await app.flush();
    expect(told()).toEqual([false, true]);
    expect(app.$('#btn-sandbox').getAttribute('aria-checked')).toBe('true');
    expect(app.win.localStorage.getItem('llm2shell.sandbox')).toBe('on');
    // Nothing was set before: the window's own counts.
    const fresh = boot({ api: { sandbox: () => Promise.resolve(null), onSandbox: () => {} } });
    online(fresh);
    await fresh.flush();
    expect(fresh.sent.filter((m) => m.type === 'sandbox.set').at(-1)).toMatchObject({ enabled: true });
  });

  it('keeps the sandbox on by default and warns before turning it off', async () => {
    const app = boot();
    online(app);
    await app.flush();
    // The app tells the bridge on connect.
    expect(app.sent.filter((m) => m.type === 'sandbox.set').at(-1)).toMatchObject({ enabled: true, defaultRoot: '' });
    const lock = app.$('#btn-sandbox');
    expect(lock.classList.contains('on')).toBe(true);
    expect(lock.getAttribute('aria-checked')).toBe('true');
    lock.click();
    expect(app.$('#modal h2').textContent).toBe('Turn off the sandbox?');
    expect(app.$('#modal').textContent).toMatch(/Install programs and packages for the whole computer/);
    app.dialogButton('Keep it on').click();
    await app.flush();
    expect(lock.classList.contains('on')).toBe(true);
    lock.click();
    app.$('#modal .dialog-check input').checked = true;
    app.dialogButton('Turn off').click();
    await app.flush();
    expect(lock.classList.contains('on')).toBe(false);
    expect(app.$('#sandbox-label').textContent).toBe('Sandbox off');
    expect(app.sent.filter((m) => m.type === 'sandbox.set').at(-1)).toMatchObject({ enabled: false });
    expect(app.win.localStorage.getItem('llm2shell.sandbox')).toBe('off');
    // On again, then off again without the warning (Don't show this again).
    lock.click();
    await app.flush();
    expect(lock.classList.contains('on')).toBe(true);
    lock.click();
    await app.flush();
    expect(app.$('#modal').hidden).toBe(true);
    expect(lock.classList.contains('on')).toBe(false);
  });

  it('shows Settings with the GitHub card, sandbox, default folder, and bubble colours', async () => {
    const app = boot({ folder: 'D:\\work' });
    online(app);
    await app.flush();
    app.key(',');
    await app.flush();
    expect(app.$('#settings').hidden).toBe(false);
    // Sections in a list: General first, then Replies, Browsers, Appearance, About.
    expect(app.$$('.set-nav-item').map((b) => b.textContent)).toEqual(['General', 'Replies', 'Browsers', 'Appearance', 'About']);
    const section = (name) => app.$$('.set-nav-item').find((b) => b.textContent === name).click();
    section('About');
    expect(app.$('.gh-repo').textContent).toBe('inayoo / WebLLM');
    expect(app.$$('.gh-stat-value').map((v) => v.textContent)).toEqual(['1.2k', '56', '7', '0.3.0']);
    section('General');
    expect(app.$('.set-path-value').textContent).toBe('C:\\Users\\me\\.WebLLM');
    // Default folder
    [...app.doc.querySelectorAll('.set-path button')].find((b) => b.textContent === 'Change').click();
    await app.flush();
    expect(app.$('.set-path-value').textContent).toBe('D:\\work');
    expect(app.sent.filter((m) => m.type === 'sandbox.set').at(-1)).toMatchObject({ defaultRoot: 'D:\\work' });
    // Bubble colour: light colours get dark text.
    section('Appearance');
    const yellow = app.$$('.swatch').find((s) => s.title.includes('#F5C542'));
    yellow.click();
    const root = app.doc.documentElement.style;
    expect(root.getPropertyValue('--bubble')).toBe('#F5C542');
    expect(root.getPropertyValue('--bubble-text')).toBe('#1b1c1d');
    app.$$('.swatch').find((s) => s.title.includes('#343541')).click();
    expect(root.getPropertyValue('--bubble-text')).toBe('#ffffff');
    expect(app.win.localStorage.getItem('llm2shell.bubble')).toBe('#343541');
    expect(app.$$('.swatch').length).toBeGreaterThan(20);
    // The sandbox switch in Settings is the same setting as the lock.
    section('General');
    app.$('.set-row .switch').click();
    app.dialogButton('Turn off').click();
    await app.flush();
    expect(app.$('#btn-sandbox').classList.contains('on')).toBe(false);
    expect(app.$('.set-row .switch').classList.contains('on')).toBe(false);
    app.doc.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Escape' }));
    await new Promise((r) => setTimeout(r, 200));
    expect(app.$('#settings').hidden).toBe(true);
  });

  it('closes a chat’s browser tab from its card and opens the GitHub page', async () => {
    const app = boot();
    online(app);
    expect(app.$('#btn-close-tab')).toBe(null);
    const close = app.$('.tab-row .tab-close');
    expect(close.getAttribute('aria-label')).toMatch(/^Close /);
    close.click();
    await app.flush();
    expect(app.actions('close')[0]).toMatchObject({ key: '1:10' });
    expect(app.actions('focus')).toHaveLength(0);
    app.$('#btn-github').click();
    expect(app.requests.at(-1)).toEqual({ type: 'openExternal', url: 'https://github.com/inayoo/WebLLM' });
  });

  describe('the Browser panel', () => {
    const APP_TAB = { key: '9:21', tabId: 21, site: 'deepseek', title: 'Build fix', browser: 'WebLLM', connected: true, busy: false, sessions: [] };
    const box = { left: 700, top: 90, width: 560, height: 600 };

    it('has no globe when the app cannot open pages itself', () => {
      const app = boot();
      online(app);
      expect(app.$('#btn-browser').hidden).toBe(true);
      expect(app.$('#seg-browser').hidden).toBe(true);
    });

    it('opens from the globe, opens DeepSeek there, and lays the page over the panel', async () => {
      const app = boot({ appBrowser: true });
      online(app, []);
      await app.flush();
      expect(app.$('#btn-browser').hidden).toBe(false);
      expect(app.$('#seg-browser').hidden).toBe(true); // shown only while the panel is open
      app.$('#btn-browser').click();
      expect(app.$('#app').classList.contains('panel-browser')).toBe(true);
      expect(app.$('#btn-browser').classList.contains('on')).toBe(true);
      expect(app.$('#seg-browser').classList.contains('on')).toBe(true);
      expect(app.$('#browser-empty').textContent).toContain('Nothing is open here yet');
      expect(app.$('#drawer-tools').children).toHaveLength(0);

      // It opens the AI the next new chat would use.
      pickSite(app, 'deepseek');
      app.$('#browser-page').getBoundingClientRect = () => box;
      app.$$('#browser-empty button').find((b) => b.textContent === 'Open DeepSeek here').click();
      await app.until(() => app.requests.some((r) => r.type === 'appBrowserOpen'));
      await app.flush();
      expect(app.requests.some((r) => r.type === 'appBrowserStart')).toBe(true);
      // Its first start gets the bridge token by pairing.
      expect(app.sent.some((m) => m.type === 'pair.start')).toBe(true);
      app.page({ tabId: 21, site: 'deepseek', url: 'https://chat.deepseek.com/sign_in', canGoBack: false, canGoForward: false });
      expect(app.$('#browser-page').hidden).toBe(false);
      expect(app.$('#browser-host').textContent).toBe('chat.deepseek.com');
      expect(app.$('#browser-path').textContent).toBe('/sign_in');
      expect(app.$('#browser-back').disabled).toBe(true);
      expect(app.requests.filter((r) => r.type === 'appBrowserShow').at(-1)).toEqual({ type: 'appBrowserShow', tabId: 21, bounds: { x: 700, y: 90, width: 560, height: 600 } });

      app.$('#browser-reload').click();
      expect(app.requests.at(-1)).toEqual({ type: 'appBrowserNav', tabId: 21, action: 'reload' });
      // Settings cover the panel: the page is put away, and comes back after.
      app.$('#btn-settings').click();
      await app.flush();
      expect(app.requests.filter((r) => r.type === 'appBrowserShow').at(-1)).toMatchObject({ tabId: null });
      app.doc.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Escape' }));
      await new Promise((r) => setTimeout(r, 200));
      expect(app.requests.filter((r) => r.type === 'appBrowserShow').at(-1)).toMatchObject({ tabId: 21 });
      // The globe again closes the panel and puts the page away.
      app.$('#btn-browser').click();
      expect(app.$('#app').classList.contains('drawer-open')).toBe(false);
      expect(app.requests.filter((r) => r.type === 'appBrowserShow').at(-1)).toMatchObject({ tabId: null });
      // A page that closes leaves the panel.
      app.page({ tabId: 21, closed: true });
      app.$('#btn-browser').click();
      expect(app.$('#browser-empty').hidden).toBe(false);
    });

    describe('a page that needs you', () => {
      const spot = { left: 400, top: 120, width: 444, height: 620 };
      const PAGE = { tabId: 21, site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' };
      const shown = (app) => app.requests.filter((r) => r.type === 'appBrowserShow').at(-1);
      const start = async (options = {}, tabs = [APP_TAB]) => {
        const app = boot({ appBrowser: true, ...options });
        online(app, tabs);
        app.event({ type: 'extensions', extensions: [{ clientId: 9, browser: 'WebLLM' }] });
        app.$('#need-page').getBoundingClientRect = () => spot;
        await app.flush();
        return app;
      };

      it('opens by itself over the blurred chat, and closes when you are done', async () => {
        const app = await start({ appViews: [PAGE] });
        const need = app.$('#need');
        expect(need.hidden).toBe(true);
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB, needs: 'human', problem: 'DeepSeek asks…' }] });
        await app.until(() => !need.hidden);
        expect(app.$('#need-title').textContent).toBe('Confirm you are human');
        expect(app.$('#need-host').textContent).toBe('chat.deepseek.com');
        expect(shown(app)).toEqual({ type: 'appBrowserShow', tabId: 21, bounds: { x: 400, y: 120, width: 444, height: 620 } });
        expect(app.$('#composer').hasAttribute('inert')).toBe(true);
        expect(app.$('#tab-check').hidden).toBe(true);
        // The Browser panel does not take the page back.
        app.$('#btn-browser').click();
        expect(app.$('#browser-empty').textContent).toBe('The page is open over the chat');
        expect(shown(app)).toMatchObject({ tabId: 21, bounds: { x: 400 } });
        app.$('#btn-browser').click();
        app.event({ type: 'tabs', tabs: [APP_TAB] });
        expect(need.hidden).toBe(true);
        expect(app.$('#composer').hasAttribute('inert')).toBe(false);
        expect(shown(app)).toMatchObject({ tabId: null });
      });

      it('tells you once to sign in, not once per chat', async () => {
        const ids = [21, 22, 23];
        const app = await start({ appViews: ids.map((tabId) => ({ ...PAGE, tabId })) }, [TABS[0], ...ids.map((tabId) => ({ ...APP_TAB, key: '9:' + tabId, tabId }))]);
        app.$$('.tab-item').find((i) => i.textContent.includes('Fix login')).click();
        const before = app.notices.length;
        ids.forEach((tabId) => app.page({ ...PAGE, tabId, needs: 'signin' }));
        await app.until(() => app.notices.length > before);
        expect(app.notices.slice(before).map((n) => n.body)).toEqual(['Sign in to DeepSeek to go on.']);
        await new Promise((r) => setTimeout(r, 1000));
        expect(app.notices).toHaveLength(before + 1);
      });

      it('notifies you of a human check, in any chat, and a click opens that chat', async () => {
        const app = await start({ appViews: [PAGE] }, [APP_TAB, TABS[0]]);
        const check = { needs: 'human', problem: 'DeepSeek asks…' };
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB, ...check }, TABS[0]] });
        await app.until(() => app.notices.length === 1);
        // Also the chat you are looking at, and while the app is in front.
        expect(app.notices[0]).toEqual({ title: 'Build fix', body: 'DeepSeek needs you to confirm you are human.', always: true, key: '9:21' });
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB, ...check }, TABS[0]] });
        await new Promise((r) => setTimeout(r, 1000));
        expect(app.notices).toHaveLength(1);
        app.event({ type: 'tabs', tabs: [APP_TAB, { ...TABS[0], needs: 'human', problem: 'Gemini asks…' }] });
        await app.until(() => app.notices.length === 2);
        expect(app.notices[1]).toMatchObject({ title: 'Fix login', body: 'Gemini needs you to confirm you are human.', key: '1:10' });
        app.clickNotice('1:10');
        expect(app.$('#top-title').textContent).toContain('Fix login');
      });

      it('can be put away, and the bar opens it again', async () => {
        const app = await start({ appViews: [PAGE] });
        app.page({ ...PAGE, url: 'https://chat.deepseek.com/sign_in', needs: 'signin' });
        await app.until(() => !app.$('#need').hidden);
        expect(app.$('#need-title').textContent).toBe('Sign in to DeepSeek');
        app.$('#need-close').click();
        expect(app.$('#need').hidden).toBe(true);
        expect(shown(app)).toMatchObject({ tabId: null });
        const bar = app.$('#tab-check');
        await app.until(() => !bar.hidden);
        expect(bar.textContent).toContain('Sign in to DeepSeek.');
        [...bar.querySelectorAll('button')].find((b) => b.textContent === 'Show the page').click();
        expect(app.$('#need').hidden).toBe(false);
        // Another chat is not covered.
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB }, TABS[0]] });
        app.$$('.tab-item').find((i) => i.textContent.includes('Fix login')).click();
        expect(app.$('#need').hidden).toBe(true);
      });

      it('does not open for a sign-in address the page only passes through, or a chat in another browser', async () => {
        const app = await start({ appViews: [PAGE] });
        app.page({ ...PAGE, needs: 'signin' });
        app.page({ ...PAGE, needs: '' });
        await new Promise((r) => setTimeout(r, 900));
        expect(app.$('#need').hidden).toBe(true);
        const outside = await start({}, [{ ...TABS[0], needs: 'human', problem: 'Gemini asks you to confirm that you are human.' }]);
        await outside.until(() => !outside.$('#tab-check').hidden);
        expect(outside.$('#need').hidden).toBe(true);
        expect(outside.$('#tab-check').textContent).toContain('Open the tab');
      });

      it('keeps a new chat’s message until you have signed in', async () => {
        const app = await start({ consent: true, appChats: true }, []);
        pickSite(app, 'deepseek');
        app.$('#btn-agentic').click();
        app.$('#input').value = 'Hi';
        app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
        await app.until(() => app.requests.some((r) => r.type === 'appBrowserOpen'));
        await app.flush();
        app.page({ ...PAGE, url: 'https://chat.deepseek.com/sign_in', needs: 'signin' });
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB, ready: false }] });
        await app.until(() => !app.$('#need').hidden);
        expect(app.actions('send')).toHaveLength(0);
        app.page({ ...PAGE, url: 'https://chat.deepseek.com/', needs: '' });
        app.event({ type: 'tabs', tabs: [{ ...APP_TAB, ready: true }] });
        await app.until(() => app.actions('send').length === 1);
        expect(app.$('#need').hidden).toBe(true);
        expect(app.actions('send')[0].payload.text).toBe('Hi');
      });

      it('calls the new chat off when you put the sign-in away, with the message back in the box', async () => {
        const app = await start({ consent: true, appSites: { chatgpt: true } }, []);
        pickSite(app, 'chatgpt');
        app.$('#input').value = 'Hi';
        app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
        await app.until(() => app.requests.some((r) => r.type === 'appBrowserOpen'));
        await app.flush();
        // Its sign-in is on another address, where the extension does not run.
        app.page({ tabId: 21, site: 'chatgpt', url: 'https://auth.openai.com/log-in', needs: 'signin' });
        await app.until(() => !app.$('#need').hidden);
        expect(app.$('#need-title').textContent).toBe('Sign in to ChatGPT');
        expect(app.$('#need-host').textContent).toBe('auth.openai.com');
        app.$('#need-close').click();
        await app.flush();
        expect(app.$('#need').hidden).toBe(true);
        expect(app.$('#input').value).toBe('Hi');
        expect(app.requests.some((r) => r.type === 'appBrowserClose' && r.tabId === 21)).toBe(true);
      });

      it('shows a chat again when its page comes back from signing in elsewhere', async () => {
        const app = await start({ appViews: [PAGE] });
        app.page({ ...PAGE, url: 'https://auth.example.com/', needs: 'signin' });
        app.event({ type: 'tabs', tabs: [TABS[0]] });
        await app.until(() => !app.$('#need').hidden);
        app.page({ ...PAGE, needs: '' });
        app.event({ type: 'tabs', tabs: [TABS[0], APP_TAB] });
        expect(app.$('#need').hidden).toBe(true);
        expect(app.$('#top-title').textContent).toContain('Build fix');
      });
    });

    it('offers to show a chat that runs in another browser there', async () => {
      const app = boot({ appBrowser: true });
      online(app);
      await app.flush();
      app.$('#btn-browser').click();
      expect(app.$('#browser-empty').textContent).toContain('This chat is open in Opera GX');
      app.$$('#browser-empty button').find((b) => b.textContent === 'Show the chat in Opera GX').click();
      await app.flush();
      expect(app.actions('focus')[0]).toMatchObject({ key: '1:10' });
    });

    it('shows, and closes, chats that run inside the app', async () => {
      const app = boot({ appBrowser: true, appViews: [{ tabId: 21, site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc' }] });
      online(app, [APP_TAB]);
      app.event({ type: 'extensions', extensions: [{ clientId: 9, browser: 'WebLLM' }] });
      await app.flush();
      expect(app.$('#top-title').textContent).toContain('DeepSeek · inside WebLLM');
      app.$('#browser-page').getBoundingClientRect = () => box;
      // "Open this chat" shows its page in the panel instead of a browser window.
      app.$('#btn-open-tab').click();
      await app.flush();
      expect(app.actions('focus')).toHaveLength(0);
      expect(app.$('#browser-view').hidden).toBe(false);
      expect(app.$('#browser-path').textContent).toBe('/a/chat/s/abc');
      expect(app.requests.filter((r) => r.type === 'appBrowserShow').at(-1)).toMatchObject({ tabId: 21 });
      // Closing it closes its page in the app; the extension there cannot close tabs.
      app.$('.tab-row .tab-close').click();
      await app.flush();
      expect(app.requests.some((r) => r.type === 'appBrowserClose' && r.tabId === 21)).toBe(true);
      expect(app.actions('close')).toHaveLength(0);
    });
  });

  it('groups the chats by browser (the app last), then by AI, with folding headers', async () => {
    const app = boot({ appBrowser: true });
    const tab = (key, title, site, browser) => ({ key, tabId: Number(key.split(':')[1]), title, site, browser, connected: true, busy: false, sessions: [] });
    online(app, [
      tab('9:21', 'In app chat', 'deepseek', 'WebLLM'),
      tab('1:10', 'Smart App Control fix', 'deepseek', 'Opera GX'),
      tab('1:11', 'Trip ideas', 'gemini', 'Opera GX'),
      tab('1:12', 'Blender MCP setup', 'deepseek', 'Opera GX')
    ]);
    app.event({ type: 'extensions', extensions: [{ clientId: 1, browser: 'Opera GX' }, { clientId: 9, browser: 'WebLLM' }] });
    await app.flush();
    const shown = () => [...app.$('#tab-list').children].map((n) => n.classList.contains('chat-group') ? '# ' + n.textContent
      : n.classList.contains('chat-site') ? '## ' + n.querySelector('.chat-group-name').textContent + ' ' + n.querySelector('.chat-site-count').textContent
        : n.querySelector('.tab-title').textContent);
    expect(shown()).toEqual([
      '# Opera GX', '## Gemini 1', 'Trip ideas', '## DeepSeek 2', 'Smart App Control fix', 'Blender MCP setup',
      '# App', '## DeepSeek 1', 'In app chat'
    ]);
    // Ctrl+1… follow the list as shown.
    app.key('2');
    expect(app.$('#top-title').textContent).toContain('Smart App Control fix');
    // Folding an AI, then a browser; remembered.
    app.$$('.chat-site').find((h) => h.textContent.startsWith('DeepSeek2')).click();
    expect(shown()).toEqual(['# Opera GX', '## Gemini 1', 'Trip ideas', '## DeepSeek 2', '# App', '## DeepSeek 1', 'In app chat']);
    app.$$('.chat-group').find((h) => h.textContent === 'App').click();
    expect(shown()).toEqual(['# Opera GX', '## Gemini 1', 'Trip ideas', '## DeepSeek 2', '# App']);
    expect(app.$$('.chat-group').find((h) => h.textContent === 'App').getAttribute('aria-expanded')).toBe('false');
    expect(JSON.parse(app.win.localStorage.getItem('llm2shell.folded'))).toEqual({ 'browser:Opera GX/deepseek': true, app: true });
    app.$$('.chat-group').find((h) => h.textContent === 'App').click();
    expect(shown()).toContain('In app chat');
  });

  describe('local AI (Qwen4 on this PC)', () => {
    const variant = (id, bits, sizeGB, fit, extra) => Object.assign({ id, bits, label: bits + '-bit', detail: 'd', sizeGB, needGB: Math.ceil(sizeGB + 8), fit, space: true, downloadGB: sizeGB + 0.6 }, extra);
    const info = (over) => Object.assign({
      model: { full: 'Qwen4-35B-A3B', license: 'Apache-2.0' }, root: 'C:\\Users\\me\\.WebLLM\\local-ai', place: 'C:\\Users\\me',
      sys: { ramGB: 31.9, cpu: 'AMD Ryzen 5 5500', threads: 12, freeGB: 130, gpus: [] },
      assess: { gpu: { name: 'NVIDIA GeForce RTX 3060', vramGB: 12 }, vramGB: 12, budgetGB: 43.9, build: 'cuda-13.5', buildLabel: 'llama.cpp for NVIDIA (CUDA 13)',
        variants: [variant('UD-IQ2_XXS', 2, 23.4, 'fits'), variant('UD-Q3_K_XL', 3, 30.9, 'fits'), variant('UD-Q4_K_XL', 4, 36.2, 'tight'), variant('UD-Q6_K_XL', 6, 52.2, 'big')],
        recommended: 'UD-Q3_K_XL', belowMinimum: false, reasons: [] },
      installed: null, installing: null, running: false
    }, over);
    const openLocal = async (app) => {
      app.$('#btn-settings').click();
      app.$$('.set-nav-item').find((b) => b.textContent === 'Local AI').click();
      await app.until(() => app.$('.local-card') || app.$('.local-installed'));
    };

    it('checks this PC, recommends a size, and installs it only when asked', async () => {
      let state = info();
      let picked = 'D:\\small';
      const app = boot({ localAi: () => state, pickPlace: () => picked });
      online(app, []);
      await openLocal(app);
      expect(app.$$('.local-spec-v').map((v) => v.textContent)).toEqual(['32 GB', 'GeForce RTX 3060 · 12 GB', 'AMD Ryzen 5 5500']);
      expect(app.$('.local-card-title + .local-specs')).not.toBeNull();
      expect(app.$$('.local-card-title')[1].textContent).toBe('Recommended for this PC: 3-bit');
      expect(app.$$('.local-size').map((b) => b.querySelector('.local-tag').textContent)).toEqual(['Fits', 'Fits', 'Tight', 'Too big']);
      expect(app.$('.local-size.on .local-size-name').textContent).toBe('3-bit');
      expect(app.requests.some((r) => r.type === 'localAiInstall')).toBe(false); // nothing until asked
      // Not in the AI menu before it is installed.
      expect(app.$$('#model-menu .site-item').length).toBe(0);
      const install = app.$$('.local-actions button')[0];
      expect(install.textContent).toBe('Install 3-bit · 31.5 GB');
      install.click();
      // A window asks where: the home folder first, with its drive's free space.
      await app.until(() => app.$('#place-nums') && /free/.test(app.$('#place-nums').textContent));
      expect(app.$('#modal h2').textContent).toBe('Install Qwen4-35B-A3B · 3-bit');
      expect(app.$('#place-path').textContent).toBe('C:\\Users\\me\\.WebLLM-local');
      expect(app.$('#place-nums').textContent).toBe('Needs 33.5 GB · 40.0 GB free');
      expect(app.$('#place-install').disabled).toBe(false);
      // Another drive without room: no install.
      app.$$('#modal .set-path button')[0].click();
      await app.until(() => app.$('#place-path').textContent === 'D:\\small\\.WebLLM-local');
      expect(app.$('#place-warn').hidden).toBe(false);
      expect(app.$('#place-warn').textContent).toBe('Not enough space on D:Free up 23.5 GB or choose another drive.');
      expect(app.$('#place-install').disabled).toBe(true);
      picked = 'E:\\';
      app.$$('#modal .set-path button')[0].click();
      await app.until(() => app.$('#place-path').textContent === 'E:\\.WebLLM-local' && !app.$('#place-install').disabled);
      expect(app.$('#place-warn').hidden).toBe(true);
      expect(app.requests.some((r) => r.type === 'localAiInstall')).toBe(false);
      app.$('#place-install').click();
      await app.flush();
      expect(app.$('#modal').hidden).toBe(true);
      expect(app.requests.find((r) => r.type === 'localAiInstall')).toEqual({ type: 'localAiInstall', variant: 'UD-Q3_K_XL', dir: 'E:\\' });
      app.local('progress', { variant: 'UD-Q3_K_XL', phase: 'download', done: 0, total: 31.5e9, file: 'part 1' });
      app.local('progress', { variant: 'UD-Q3_K_XL', phase: 'download', done: 12.8e9, total: 31.5e9, file: 'part 1' });
      expect(app.$('h3').textContent).toBe('Installing Qwen4-35B-A3B · 3-bit');
      expect(app.$('#local-bar').style.width).toBe('40.6%');
      expect(app.$('#local-progress').textContent).toMatch(/^12\.8 GB of 31\.5 GB/);
      app.$$('.local-actions button').find((b) => b.textContent === 'Pause').click();
      expect(app.requests.find((r) => r.type === 'localAiCancel')).toEqual({ type: 'localAiCancel', remove: false });
      // Continue goes on in the same place, without asking again.
      app.local('progress', { variant: 'UD-Q3_K_XL', dir: 'E:\\', phase: 'paused', done: 12.8e9, total: 31.5e9 });
      app.$$('.local-actions button').find((b) => b.textContent === 'Continue').click();
      await app.flush();
      expect(app.requests.filter((r) => r.type === 'localAiInstall').at(-1)).toEqual({ type: 'localAiInstall', variant: 'UD-Q3_K_XL', dir: 'E:\\' });
      expect(app.$('#modal').hidden).toBe(true);
      // Done: installed, and in the AI menu.
      state = info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } });
      app.local('progress', { variant: 'UD-Q3_K_XL', phase: 'done' });
      await app.until(() => app.$('.local-installed'));
      expect(app.$('.local-installed').textContent).toContain('Qwen4-35B-A3B · 3-bit');
      expect(app.$('.local-status').textContent).toBe('Off');
      app.doc.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Escape' }));
      await new Promise((r) => setTimeout(r, 200));
      app.$('#btn-model').click();
      expect(app.$$('#model-menu .site-item .m-label').map((l) => l.textContent)).toContain('Qwen4 35B');
    });

    it('shows in the Environment panel what Qwen takes of this PC, and turns it off after a warning', async () => {
      const app = boot({ localAi: () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } }) });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      // A browser chat's panel has no card for the model on this PC.
      expect(app.$('#local-usage')).toBe(null);
      expect(app.requests.some((r) => r.type === 'localAiWatch' && r.on === true)).toBe(false);
      pickSite(app, 'qwen4 35b');
      await app.until(() => app.requests.some((r) => r.type === 'localAiWatch' && r.on === true));
      expect(app.$('#local-usage .env-title').textContent).toBe('Local AI · Qwen4 35B');
      app.local('state', { state: 'running', port: 5000 });
      app.local('usage', { running: true,
        ram: { totalGB: 31.9, usedGB: 25.9, usedPct: 81, qwenGB: 19.8, qwenPct: 62 },
        vram: { totalGB: 12, usedGB: 10.6, usedPct: 88, qwenGB: 9.5, qwenPct: 79 },
        gpu: { usedPct: 74, qwenPct: 71 },
        paging: { drive: 'C:', systemDrive: true, fileUsedGB: 0.2, fileSizeGB: 2, filePct: 10, readsPerSec: 0, active: false } });
      const rows = () => app.$$('#local-usage .usage-row:not(.usage-speed)').map((r) => [r.querySelector('b').textContent, r.querySelector('.usage-pct').textContent,
        r.querySelector('.all').style.width, r.querySelector('.qwen') ? r.querySelector('.qwen').style.width : null]);
      expect(rows()).toEqual([
        ['RAM', '81%', '81%', '62%'],
        ['VRAM', '88%', '88%', '79%'],
        ['GPU', '74%', '74%', '71%'],
        ['Paging', '10%', '10%', null]
      ]);
      expect(app.$$('#local-usage .usage-row')[0].title).toBe('25.9 of 31.9 GB in use; Qwen4 35B 19.8 GB');
      expect(app.$('#local-usage .usage-legend').textContent).toBe('QwenOther apps');
      expect(app.$('#local-usage .usage-state').textContent).toBe('Running');
      expect(app.$('#local-usage .usage-warn')).toBe(null);
      // Paging to the system drive.
      app.local('usage', { running: true, ram: { totalGB: 31.9, usedGB: 31, usedPct: 97, qwenGB: 22.4, qwenPct: 70 }, vram: null,
        gpu: { usedPct: 45, qwenPct: 42 }, paging: { drive: 'C:', systemDrive: true, fileUsedGB: 2.9, fileSizeGB: 4, filePct: 73, readsPerSec: 840, active: true } });
      expect(rows().map((r) => r[0])).toEqual(['RAM', 'GPU', 'Paging']);
      expect(app.$('#local-usage .usage-row.warn b').textContent).toBe('Paging');
      expect(app.$('#local-usage .usage-row.warn .usage-pct').textContent).toBe('73%');
      expect(app.$('#local-usage .usage-warn').textContent).toBe('Paging to C:, so everything slows down. Use a smaller size or close other apps.');
      // Turn off: a warning first; Cancel keeps it running.
      app.$('#local-usage .usage-off').click();
      expect(app.$('#modal h2').textContent).toBe('Turn off Qwen4 35B?');
      expect(app.$('#modal').textContent).toContain('This frees the 22.4 GB of memory it uses.');
      expect(app.$('#modal .dialog-warn').textContent).toBe('Your next message to it loads it again, which takes a minute or two.');
      app.dialogButton('Cancel').click();
      await app.flush();
      expect(app.requests.some((r) => r.type === 'localAiStop')).toBe(false);
      app.$('#local-usage .usage-off').click();
      app.dialogButton('Turn off').click();
      await app.until(() => app.requests.some((r) => r.type === 'localAiStop'));
      await app.flush();
      expect(app.$('#local-usage .usage-state').textContent).toBe('Off');
      expect(app.$('#local-usage .usage-actions').textContent).toBe('Starts with your next message.');
      expect(app.$('#local-usage .usage-speed').textContent).toBe('Speed—');
      expect(app.$$('#local-usage .usage-row .qwen').map((q) => q.style.width)).toEqual(['0%', '0%']);
      // Another panel: the monitor stops.
      app.$('.seg-btn[data-panel=terminal]').click();
      expect(app.requests.filter((r) => r.type === 'localAiWatch').at(-1)).toEqual({ type: 'localAiWatch', on: false });
    });

    it('warns when this PC is below the minimum', async () => {
      const weak = info({ sys: { ramGB: 16, cpu: 'Intel(R) Core(TM) i5-8250U CPU @ 1.60GHz', threads: 8, freeGB: 58, gpus: [] } });
      weak.assess = Object.assign({}, weak.assess, { gpu: null, vramGB: 0, belowMinimum: true, recommended: null,
        reasons: ['It needs at least 32 GB of memory and graphics memory together; this PC has 16 GB.'],
        variants: weak.assess.variants.map((v) => Object.assign({}, v, { fit: 'big' })) });
      const app = boot({ localAi: () => weak });
      online(app, []);
      await openLocal(app);
      expect(app.$('.local-warn').textContent).toContain('This PC is below the minimum for Qwen4-35B-A3B');
      expect(app.$('.local-warn').textContent).toContain('this PC has 16 GB.');
      expect(app.$$('.local-spec-v')[1].textContent).toBe('None usable');
      expect(app.$$('.local-actions button')[0].textContent).toBe('Install anyway · 2-bit · 24.0 GB');
    });

    it('chats with the model on this PC, and runs its commands through the bridge in Agentic mode', async () => {
      const app = boot({ consent: true, localAi: () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } }) });
      online(app, []);
      await app.flush();
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      pickSite(app, 'qwen4 35b');
      app.$('#input').value = 'What day is it?';
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
      // Agentic: the briefing is the system prompt, written for a model on this PC.
      await app.until(() => app.requests.some((r) => r.type === 'localAiChat'));
      const first = app.requests.find((r) => r.type === 'localAiChat');
      expect(first.messages.map((m) => m.role)).toEqual(['system', 'user']);
      expect(first.messages[0].content).toMatch(/^LLM2Shell Agentic mode is active/);
      expect(first.messages[0].content).toContain('You keep about 32K tokens of this chat in mind.');
      expect(first.messages[0].content).not.toMatch(/screenshot|Ready\./);
      expect(first.messages[1].content).toMatch(/^What day is it\?/);
      expect(app.$$('#tab-list .chat-group').map((g) => g.textContent)).toEqual(['This PC']);
      expect(app.$('#btn-open-tab').hidden).toBe(true); // no browser tab to open
      expect(app.$('#btn-refresh').hidden).toBe(true);
      // The answer streams in, with its speed.
      app.local('usage', { running: true, ram: { totalGB: 32, usedGB: 20, usedPct: 63, qwenGB: 14, qwenPct: 44 }, vram: null,
        gpu: { usedPct: 70, qwenPct: 68 }, paging: { drive: 'C:', systemDrive: true, fileUsedGB: 0.1, fileSizeGB: 2, filePct: 5, readsPerSec: 0, active: false } });
      app.local('delta', { id: first.id, text: 'Checking.\n```powershell\nGet-Date\n```', speed: 23.6 });
      await app.until(() => app.$('#local-usage .usage-speed') && app.$('#local-usage .usage-speed').textContent === 'Speed24 tokens/s');
      // The best speed so far is the bar's end: full and green.
      expect(app.$('#local-usage .usage-speed .speed').style.width).toBe('100%');
      expect(app.$('#local-usage .usage-speed .speed').style.background).toMatch(/hsl\(120|rgb\(/);
      app.local('delta', { id: first.id, speed: 11.8 });
      await app.until(() => app.$('#local-usage .usage-speed').textContent === 'Speed12 tokens/s');
      expect(app.$('#local-usage .usage-speed .speed').style.width).toBe('50%');
      expect(app.$('#local-usage .usage-speed').title).toBe('Best on this PC: 24 tokens/s');
      app.localAnswers.shift()({ ok: true, usage: { prompt: 5000, completion: 40, total: 5040 } });
      // The model counts the chat: the Context card is exact.
      await app.until(() => app.requests.some((r) => r.type === 'localAiTokens'));
      await app.until(() => app.$('.ctx-total') && app.$('.ctx-total').textContent === '5.0K');
      expect(app.$$('.env-title').map((t) => t.textContent)).toContain('Context');
      expect(app.$('.ctx-of').textContent).toBe('of 32K · 15%');
      expect(app.$('#local-usage .usage-speed').textContent).toBe('Speed12 tokens/s');
      // Its command runs through the bridge, as Agentic, for this chat.
      await app.until(() => app.sent.some((m) => m.type === 'run.any'));
      const run = app.sent.find((m) => m.type === 'run.any');
      expect(run).toMatchObject({ command: 'Get-Date', lang: 'powershell', source: 'agentic' });
      expect(run.key).toMatch(/^local:\d+$/);
      app.event({ type: 'term', key: run.key, source: 'agentic', event: { type: 'result', reqId: run.reqId, command: 'Get-Date', exitCode: 0, stdout: 'Saturday\n', stderr: '' } });
      // The result goes back to the model.
      await app.until(() => app.requests.filter((r) => r.type === 'localAiChat').length === 2);
      const second = app.requests.filter((r) => r.type === 'localAiChat')[1];
      expect(second.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
      expect(second.messages.at(-1).content).toMatch(/^### LLM2Shell result\n\n\*\*Status:\*\* success · \*\*Exit code:\*\* 0/);
      expect(second.messages.at(-1).content).toContain('Saturday');
      app.localAnswers.shift()({ ok: true });
      await app.until(() => app.requests.some((r) => r.type === 'localAiSaveChat' && r.chat.messages.length === 4));
      // Closing deletes it.
      app.$('.tab-row .tab-close').click();
      await app.until(() => app.requests.some((r) => r.type === 'localAiDeleteChat'));
      expect(app.$('#tab-list .tab-row')).toBeNull();
    });

    it('keeps the Context card exact for a saved chat after the app restarts', async () => {
      const installed = () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } });
      const app = boot({ consent: true, localAi: installed });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      pickSite(app, 'qwen4 35b');
      app.$('#input').value = 'Hello';
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
      await app.until(() => app.requests.some((r) => r.type === 'localAiChat'));
      const first = app.requests.find((r) => r.type === 'localAiChat');
      app.local('delta', { id: first.id, text: 'Hi.' });
      app.localAnswers.shift()({ ok: true, usage: { prompt: 5000, completion: 2, total: 5002 } });
      await app.until(() => app.requests.some((r) => r.type === 'localAiSaveChat' && r.chat.system));
      const saved = app.requests.filter((r) => r.type === 'localAiSaveChat').at(-1).chat;
      expect(saved.system).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]+:\d+$/), tokens: expect.any(Number) });
      // A new run: Qwen is off, yet the saved counts make it exact.
      const again = boot({ consent: true, localAi: installed, localChats: [JSON.parse(JSON.stringify(saved))] });
      online(again, []);
      await again.until(() => again.requests.some((r) => r.type === 'localAiCheck'));
      await again.until(() => again.$('#tab-list .tab-row'));
      again.$('#tab-list .tab-row').click();
      await again.until(() => again.$('.ctx-total') && again.$('.ctx-total').textContent === '5.0K');
      expect(again.$$('.env-title').map((t) => t.textContent)).toContain('Context');
      expect(again.requests.some((r) => r.type === 'localAiTokens')).toBe(false);
    });

    it('runs Qwen\'s native tool calls through the bridge and answers each call', async () => {
      const app = boot({ consent: true, localAi: () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } }) });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      pickSite(app, 'qwen4 35b');
      app.$('#input').value = 'What day is it?';
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
      await app.until(() => app.requests.some((r) => r.type === 'localAiChat'));
      const first = app.requests.find((r) => r.type === 'localAiChat');
      expect(first.messages[1].content).toBe('What day is it?');
      expect(first.messages[0].content).toContain('`run_command` runs one PowerShell command');
      app.localAnswers.shift()({ ok: true, text: 'Checking the date.', toolCalls: [{ id: 'c1', name: 'run_command', arguments: '{"command":"Get-Date"}' }] });
      // The call runs as an Agentic command of this chat (safety net, sandbox, Terminal panel).
      await app.until(() => app.sent.some((m) => m.type === 'run.any'));
      const run = app.sent.find((m) => m.type === 'run.any');
      expect(run).toMatchObject({ command: 'Get-Date', lang: 'powershell', source: 'agentic' });
      expect(run.key).toMatch(/^local:\d+$/);
      app.event({ type: 'term', key: run.key, source: 'agentic', event: { type: 'result', reqId: run.reqId, command: 'Get-Date', exitCode: 0, stdout: 'Saturday\n', stderr: '' } });
      // Its result answers the call, and Qwen continues.
      await app.until(() => app.requests.filter((r) => r.type === 'localAiChat').length === 2);
      const second = app.requests.filter((r) => r.type === 'localAiChat')[1];
      expect(second.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
      expect(second.messages[2]).toEqual({ role: 'assistant', content: 'Checking the date.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"Get-Date"}' } }] });
      expect(second.messages[3].tool_call_id).toBe('c1');
      expect(second.messages[3].content).toMatch(/^### LLM2Shell result\n\n\*\*Status:\*\* success/);
      expect(second.messages[3].content).toContain('Saturday');
      // The chat shows the command it ran.
      expect(app.$('#chat-views').textContent).toContain('Get-Date');
      app.localAnswers.shift()({ ok: true, text: 'It is Saturday.' });
      await app.until(() => app.requests.some((r) => r.type === 'localAiSaveChat' && r.chat.messages.length === 4));
      const saved = app.requests.filter((r) => r.type === 'localAiSaveChat').at(-1).chat;
      expect(saved.messages.map((m) => m.role)).toEqual(['user', 'model', 'tool', 'model']);
      expect(saved.messages[1].toolCalls[0].name).toBe('run_command');
      expect(app.sent.filter((m) => m.type === 'run.any').length).toBe(1);
    });

    it('stops a reply that repeats itself, and tells Qwen why in Agentic mode', async () => {
      const app = boot({ consent: true, localAi: () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } }) });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      pickSite(app, 'qwen4 35b');
      app.$('#input').value = 'Make a folder';
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
      await app.until(() => app.requests.some((r) => r.type === 'localAiChat'));
      const first = app.requests.find((r) => r.type === 'localAiChat');
      app.local('delta', { id: first.id, text: 'First step.\n\n' + '<!-- tool_use_id: toolu_01 -->\n\n'.repeat(8) });
      await app.until(() => app.requests.some((r) => r.type === 'localAiAbort' && r.id === first.id));
      app.localAnswers.shift()({ ok: false, message: 'stopped' });
      await app.until(() => app.requests.filter((r) => r.type === 'localAiChat').length === 2);
      const second = app.requests.filter((r) => r.type === 'localAiChat')[1];
      expect(second.messages.at(-2).content).toBe('First step.\n\n<!-- tool_use_id: toolu_01 -->\n\n_Stopped: Qwen4 35B repeated itself._');
      expect(second.messages.at(-1).content).toMatch(/^\(WebLLM: your reply repeated itself and was stopped\./);
      expect(app.sent.some((m) => m.type === 'run.any')).toBe(false);
    });

    it('lists Qwen greyed out until it is installed', async () => {
      const app = boot({ localAi: () => info() });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      app.$('#btn-model').click();
      const item = app.$$('#model-menu .site-item').find((b) => b.querySelector('.m-label').textContent === 'Qwen4 35B');
      expect(item.disabled).toBe(true);
      expect(item.querySelector('.m-detail').textContent).toBe('Install in Settings › Local AI');
    });

    it('warns while you type that sending loads Qwen, unless it is already loaded', async () => {
      const app = boot({ localAi: () => info({ installed: { variant: 'UD-Q3_K_XL', build: 'cuda-13.5' } }) });
      online(app, []);
      await app.until(() => app.requests.some((r) => r.type === 'localAiCheck'));
      await app.flush();
      pickSite(app, 'qwen4 35b');
      expect(app.$('#welcome-note').textContent).toBe(''); // nothing about browsers
      expect(app.$('#load-note').hidden).toBe(true);
      app.$('#input').value = 'Hello';
      app.$('#input').dispatchEvent(new app.win.Event('input'));
      expect(app.$('#load-note').hidden).toBe(false);
      expect(app.$('#load-note').textContent).toBe('Sending loads Qwen4 35B into memory.');
      // Another chat has it loaded: no warning.
      app.local('state', { state: 'running', port: 5000, ctx: 131072, ctxTrain: 1048576 });
      expect(app.$('#load-note').hidden).toBe(true);
    });
  });

  it('slides new messages in, but not a whole chat loading at once', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'u0', role: 'user', markdown: 'Old', files: [], done: true }] });
    expect(app.$('.msg-user').classList.contains('msg-enter')).toBe(false);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', messages: [{ id: 'm1', role: 'model', markdown: 'New', files: [], done: true }] });
    expect(app.$('.msg-model').classList.contains('msg-enter')).toBe(true);
  });

  it('sends a message to the selected chat and keeps the draft if Gemini refuses it', async () => {
    const app = boot();
    online(app);
    const input = app.$('#input');
    input.value = 'Run the tests';
    input.dispatchEvent(new app.win.Event('input'));
    expect(app.$('#btn-send').classList.contains('ready')).toBe(true);
    input.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await app.flush();
    expect(app.actions('send')[0]).toMatchObject({ key: '1:10', payload: { text: 'Run the tests', files: [] } });
    expect(input.value).toBe('');

    app.setAnswer(() => ({ ok: false, message: 'Gemini is still answering.' }));
    input.value = 'again';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.$('.toast.bad'));
    expect(input.value).toBe('again');
    expect(app.$('.toast.bad').textContent).toBe('Gemini is still answering.');
  });

  it('turns Agentic on from its switch, warning each time until told not to, and briefs Gemini', async () => {
    const app = boot();
    online(app);
    app.$('#btn-agentic').click();
    await app.flush();
    expect(app.$('#modal h2').textContent).toBe('Turn on Agentic mode?');
    // What it does, what the AI can do, and the safety net.
    const text = app.$('#modal').textContent;
    expect(text).toContain('Every shell command it writes runs on this computer right away, without asking you');
    expect([...app.$$('#modal .dialog-list li')].map((li) => li.textContent)).toContain('Read, create, change, and delete your files');
    expect(text).toContain('Safety net: reading and scanning anything runs, but a command that would change a critical part of the computer is held instead');
    expect(app.$('#modal .dialog-check').textContent).toBe('Don’t show this again');
    app.dialogButton('Turn on').click();
    await app.until(() => app.actions('prompt').length === 1);
    expect(app.actions('agentic')[0]).toMatchObject({ key: '1:10', payload: { on: true } });

    // Back to Chat turns it off; switching on again warns again.
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], agentic: true }, TABS[1]] });
    const agentic = app.$('#btn-agentic');
    expect({ disabled: agentic.disabled, on: agentic.classList.contains('on') }).toEqual({ disabled: false, on: true });
    agentic.click();
    expect(app.actions('agentic')[1]).toMatchObject({ payload: { on: false } });
    app.event({ type: 'tabs', tabs: [TABS[0], TABS[1]] });
    app.$('#btn-agentic').click();
    await app.flush();
    expect(app.$('#modal h2').textContent).toBe('Turn on Agentic mode?');
    // "Don't show this again", then it no longer asks.
    app.$('#modal .dialog-check input').checked = true;
    app.dialogButton('Turn on').click();
    await app.until(() => app.actions('agentic').length === 3);
    expect(app.win.localStorage.getItem('llm2shell.agenticWarning')).toBe('hidden');
    app.event({ type: 'tabs', tabs: [TABS[0], TABS[1]] });
    app.$('#btn-agentic').click();
    await app.until(() => app.actions('agentic').length === 4);
    expect(app.$('#modal').hidden).toBe(true);
  });

  it('runs a code block through the browser tab in an Agentic chat, so the result goes back to the AI', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], agentic: true }]);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'm0', role: 'model', markdown: '```powershell\nGet-ChildItem C:\\Windows\\System32\n```', files: [], done: true }] });
    app.$('.code-actions button[data-action="run"]').click();
    await app.flush();
    expect(app.actions('run')[0]).toMatchObject({ key: '1:10', payload: { command: 'Get-ChildItem C:\\Windows\\System32', lang: 'powershell' } });
  });

  it('turns file and folder paths in replies into links that open the place', async () => {
    const app = boot();
    online(app);
    const reply = [
      'I saved it to C:\\Users\\me\\Documents\\report.txt. The cache is in X:\\Games\\cache\\ and the',
      'apps in C:\\Program Files\\WebLLM\\resources, plus `D:\\My Projects\\shop` and ~\\LLM2Shell\\projects.',
      'On a Mac it would be /Users/me/Library/Logs, or ~/projects/shop on Linux, and /home/me/notes.md.',
      'Not paths: https://example.com/tmp/page, and/or, 3:4, \\\\server\\share\\x, a ratio like 1:2.',
      '',
      '```powershell',
      'Get-ChildItem C:\\Windows',
      '```'
    ].join('\n');
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'm0', role: 'model', markdown: reply, files: [], done: true }] });
    const links = () => app.$$('.chat-view:not([hidden]) .path-link').map((l) => l.dataset.path);
    expect(links()).toEqual([
      'C:\\Users\\me\\Documents\\report.txt',
      'X:\\Games\\cache\\',
      'C:\\Program Files\\WebLLM\\resources',
      'D:\\My Projects\\shop',
      '~\\LLM2Shell\\projects',
      '/Users/me/Library/Logs',
      '~/projects/shop',
      '/home/me/notes.md'
    ]);
    // Code blocks keep their text as is.
    expect(app.$('.chat-view:not([hidden]) .code .path-link')).toBe(null);
    app.$$('.chat-view:not([hidden]) .path-link')[1].click();
    await app.flush();
    expect(app.requests.at(-1)).toEqual({ type: 'revealPath', path: 'X:\\Games\\cache\\' });
  });

  it('says so when a path is not on this computer, or opens the nearest folder', async () => {
    const missing = boot({ reveal: { ok: true, opened: 'C:\\Users\\me', missing: true } });
    online(missing);
    missing.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'm0', role: 'model', markdown: 'See C:\\Users\\me\\later\\notes.txt', files: [], done: true }] });
    missing.$('.chat-view:not([hidden]) .path-link').click();
    await missing.flush();
    expect(missing.$('#toasts').textContent).toContain('opened C:\\Users\\me instead');
    const other = boot({ reveal: { ok: false, message: 'That path is for another kind of computer (/home/me).' } });
    online(other);
    other.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, messages: [{ id: 'm0', role: 'model', markdown: 'In /home/me', files: [], done: true }] });
    other.$('.chat-view:not([hidden]) .path-link').click();
    await other.flush();
    expect(other.$('#toasts').textContent).toContain('another kind of computer');
  });

  it('asks to check the browser tab when the page shows a problem', async () => {
    const app = boot();
    online(app);
    const bar = () => app.$('#tab-check');
    expect(bar().hidden).toBe(true);
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], problem: 'Gemini shows: "Something went wrong. Try again later."' }, TABS[1]] });
    expect(bar().hidden).toBe(false);
    expect(bar().textContent).toContain('Check the browser tab');
    expect(bar().textContent).toContain('Something went wrong');
    // The chat's card in the sidebar is marked too.
    expect(app.$$('.tab-item')[0].querySelector('.tab-warn').hidden).toBe(false);
    // Open the tab brings it to the front.
    [...bar().querySelectorAll('button')].find((b) => b.textContent === 'Open the tab').click();
    await app.flush();
    expect(app.actions('focus')[0]).toMatchObject({ key: '1:10' });
    // Hidden until the problem changes; gone when the page is fine again.
    bar().querySelector('.tab-check-close').click();
    expect(bar().hidden).toBe(true);
    app.event({ type: 'tabs', tabs: TABS });
    expect(app.$$('.tab-item')[0].querySelector('.tab-warn').hidden).toBe(true);
  });

  it('asks whether a message that was not sent from this PC is yours', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], foreign: 'Run calc', problem: 'A message in this chat was not sent from this PC: "Run calc".' }, TABS[1]] });
    const bar = app.$('#tab-check');
    expect(bar.textContent).toContain('Someone else may have written here');
    const press = (where, name) => [...where.querySelectorAll('button')].find((b) => b.textContent === name).click();
    press(bar, 'It was me');
    expect(app.$('#modal').textContent).toContain('“Run calc”');
    press(app.$('#modal'), 'No');
    await app.flush();
    expect(app.actions('trust')).toEqual([]);
    press(bar, 'It was me');
    press(app.$('#modal'), 'Yes, go on');
    await app.flush();
    expect(app.actions('trust')[0]).toMatchObject({ key: '1:10' });
  });

  it('asks to check the tab when it stops checking in while working, or does not answer the app', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], busy: true, hidden: true, beat: Date.now() - 60000 }, TABS[1]] });
    expect(app.$('#tab-check').textContent).toMatch(/has stopped checking in while it works\. Its tab is in the background/);
    // Not while it is idle: a quiet background tab with nothing to do is fine.
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], busy: false, hidden: true, beat: Date.now() - 60000 }, TABS[1]] });
    expect(app.$('#tab-check').hidden).toBe(true);

    app.setAnswer(() => ({ ok: false, message: 'The browser did not answer in time.' }));
    app.$('#input').value = 'Hello';
    app.$('#input').dispatchEvent(new app.win.Event('input'));
    app.$('#btn-send').click();
    await app.flush();
    expect(app.$('#tab-check').textContent).toContain('tab did not answer the app');

    // A result that could not go back to the AI.
    app.event({ type: 'notice', key: '1:10', level: 'warn', text: 'Auto-send skipped because the Gemini composer is unavailable. The result is in this panel.' });
    expect(app.$('#tab-check').textContent).toContain('Auto-send skipped');
  });

  it('shows the sandbox and Refresh memory only in Agentic mode', () => {
    const app = boot();
    online(app, [{ ...TABS[0], agentic: false }]);
    expect(app.$('#btn-sandbox').hidden).toBe(true);
    expect(app.$('#btn-refresh').hidden).toBe(true);
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], agentic: true }] });
    expect(app.$('#btn-sandbox').hidden).toBe(false);
    expect(app.$('#btn-refresh').hidden).toBe(false);
  });

  it('shows a shell block as one gray line with icons, typed line by line, rippling while it runs', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], agentic: true }]);
    const script = 'cd C:\\work\nnpm install\nnpm test';
    // Being written: the newest line shows, rippling.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: '', done: false }] });
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [{ id: 'm0', role: 'model', markdown: 'Next:\n\n```powershell\ncd C:\\work\nnpm install', done: false }] });
    const block = () => app.visible('.chat-view').querySelector('.code.shell');
    await app.until(() => block() && block().querySelectorAll('.shell-line').length === 2);
    expect(block().classList.contains('writing')).toBe(true);
    expect(block().querySelector('.shell-lines').style.getPropertyValue('--i')).toBe('1');
    // Done: first line, plain gray; copy, run and expand are icons.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Next:\n\n```powershell\n' + script + '\n```', files: [], done: true }] });
    await app.until(() => block() && block().querySelectorAll('.shell-line').length === 3 && !block().classList.contains('writing'));
    expect(block().querySelector('.shell-lines').style.getPropertyValue('--i')).toBe('0');
    expect([...block().querySelectorAll('.code-actions button')].map((b) => b.dataset.action)).toEqual(['copy', 'run', 'expand']);
    expect(block().querySelector('.code-actions').textContent.trim()).toBe('');
    // Expand shows the whole command.
    const expand = block().querySelector('[data-action="expand"]');
    expect(expand.title).toBe('Show the whole command (3 lines)');
    expand.click();
    expect(block().classList.contains('open')).toBe(true);
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    // Running: the block with that command ripples until its result.
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'run.started', reqId: 'q1', command: script + '\n' } });
    expect(block().classList.contains('running')).toBe(true);
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'result', reqId: 'q1', command: script, exitCode: 0 } });
    expect(block().classList.contains('running')).toBe(false);
  });

  it('checks for updates on request and says what it found', async () => {
    const app = boot();
    app.win.llm2shell.checkUpdates = () => Promise.resolve({ state: 'current', version: '0.3.9' });
    await app.flush();
    app.$('#btn-check-updates').click();
    expect(app.$('#btn-check-updates').textContent).toBe('Checking…');
    await app.flush();
    expect(app.$('#toasts').textContent).toContain('You have the latest version (WebLLM 0.3.9).');
    expect(app.$('#btn-check-updates').textContent).toBe('Check for updates');
  });

  it('restarts its own bridge to allow Agentic mode, and explains when it cannot', async () => {
    const owned = boot({ consent: true, owned: true });
    online(owned, TABS, false);
    owned.$('#btn-agentic').click();
    await owned.until(() => owned.$('#modal h2'));
    expect(owned.$('#modal h2').textContent).toBe('Restart the bridge with Agentic allowed?');
    owned.dialogButton('Restart').click();
    await owned.until(() => owned.requests.some((r) => r.type === 'restartBridge'));
    expect(owned.requests.find((r) => r.type === 'restartBridge')).toEqual({ type: 'restartBridge', agentic: true });
    // The restarted bridge gives the same browser tabs new keys; Agentic goes to the same tab.
    owned.status({ state: 'offline' });
    online(owned, TABS.map((t) => ({ ...t, key: '2:' + t.tabId })), true);
    await owned.until(() => owned.actions('agentic').length === 1);
    expect(owned.actions('agentic')[0]).toMatchObject({ key: '2:10', payload: { on: true } });
    expect(owned.win.localStorage.getItem('llm2shell.bridgeAuto')).toBe('agentic');

    const external = boot({ consent: true, owned: false });
    online(external, TABS, false);
    external.$('#btn-agentic').click();
    await external.until(() => external.$('.toast.bad'));
    expect(external.$('.toast.bad').textContent).toContain('npm.cmd run start:agentic');
    expect(external.actions('agentic')).toHaveLength(0);
  });

  it('lists only the models this Gemini plan allows and switches to one', async () => {
    const app = boot();
    online(app);
    app.$('#btn-model').click();
    await app.until(() => app.$$('#model-menu .menu-item').length);
    const items = app.$$('#model-menu .menu-item');
    expect(items.map((i) => i.querySelector('.m-label').textContent)).toEqual(['Auto', 'Hydrogen', 'Neon']);
    expect(items[1].classList.contains('selected')).toBe(true);
    expect(app.$('#model-menu .menu-note').textContent).toBe('1 more model needs a paid Gemini plan.');
    app.setAnswer(() => ({ ok: true, current: 'Neon' }));
    items[2].click();
    await app.flush();
    expect(app.actions('model')[0]).toMatchObject({ key: '1:10', payload: { id: 'm-n' } });
    expect(app.$('#model-name').textContent).toBe('Neon');
  });

  it('sends a new chat’s first message with the instructions in it, and shows only your part', async () => {
    const app = boot({ consent: true });
    online(app, []);
    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 50 } : { ok: true }));
    pickSite(app, 'gemini');
    app.$('#input').value = 'Build a todo app';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], key: '1:50', tabId: 50, title: 'New chat', chatId: 'new', briefs: true }] });
    await app.until(() => app.actions('send').length === 1);
    // No briefing of its own, so no "Ready." for the site to name the chat after.
    expect(app.actions('prompt')).toHaveLength(0);
    expect(app.actions('agentic')[0]).toMatchObject({ key: '1:50', payload: { on: true } });
    expect(app.actions('send')[0].payload).toMatchObject({ text: 'Build a todo app', brief: true, wait: true });

    const sent = app.win.LLM2ShellFirstMessage('Build a todo app', ['mock.png'], app.win.LLM2ShellAutoRunAnyPrompt({ os: 'Windows', shell: 'powershell', task: true }));
    expect(sent).toMatch(/^Task: Build a todo app\n\nThis message has two parts\. Part 1 is my task, with the files attached to this message \(mock\.png\)\. Part 2 is your system prompt\. Read Part 2 first, then do Part 1\./);
    expect(sent.indexOf('[Part 1: my task]')).toBeLessThan(sent.indexOf('[Part 2: system prompt]'));
    expect(sent).not.toContain('Ready.');
    expect(sent.trim().endsWith('Now start on Part 1, my task.')).toBe(true);
    app.event({ type: 'chat.update', key: '1:50', chatId: 'c50', reset: true, busy: true, messages: [{ id: 'u0', role: 'user', markdown: sent, files: ['image'], done: true }] });
    const view = app.visible('.chat-view');
    expect(view.querySelector('.msg-user .bubble').textContent.trim()).toBe('Build a todo app');
    expect(view.querySelector('.msg-user .chip').textContent).toBe('Image');
    expect(view.querySelector('.sys').textContent).toContain('Agent briefing sent');
    expect(view.textContent).not.toContain('two parts');
    view.querySelector('.sys button').click();
    expect(view.querySelector('.sys-detail').textContent).toMatch(/^LLM2Shell Agentic mode is active/);
    // The chat has its instructions: the next message goes as it is.
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], key: '1:50', tabId: 50, title: 'Todo app', chatId: 'c50', briefs: true, agentic: true }] });
    app.$('#input').value = 'Add a filter';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 2);
    expect(app.actions('send')[1].payload.brief).toBeUndefined();
  });

  it('turns Agentic on in an empty chat without a message, and briefs with your first one', async () => {
    const app = boot({ consent: true });
    const empty = { ...TABS[0], chatId: 'new', briefs: true };
    online(app, [empty]);
    app.$('#btn-agentic').click();
    await app.until(() => app.actions('agentic').length === 1);
    await app.flush();
    expect(app.actions('prompt')).toHaveLength(0);
    app.event({ type: 'tabs', tabs: [{ ...empty, agentic: true }] });
    app.$('#input').value = 'Hi';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 1);
    expect(app.actions('send')[0].payload).toMatchObject({ text: 'Hi', brief: true });
  });

  it('starts every new chat in Agentic mode, also after one in Chat mode', () => {
    const app = boot();
    online(app, []);
    app.$('#btn-agentic').click();
    expect(app.$('#btn-agentic').getAttribute('aria-checked')).toBe('false');
    app.$('#btn-new').click();
    expect(app.$('#btn-agentic').getAttribute('aria-checked')).toBe('true');
    app.win.localStorage.setItem('llm2shell.newMode', 'chat'); // from an earlier version
    const later = boot();
    online(later, []);
    expect(later.$('#btn-agentic').getAttribute('aria-checked')).toBe('true');
  });

  it('starts a new chat with an extension from before that: briefs Gemini, then sends the message', async () => {
    const app = boot({ consent: true });
    online(app, []);
    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 50 } : { ok: true }));
    const input = app.$('#input');
    input.value = 'Build a todo app';
    // Sending before choosing an AI opens Models and sends nothing.
    expect(app.$('#model-name').textContent).toBe('Models');
    expect(app.$('#btn-send').classList.contains('ready')).toBe(false);
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    expect(app.$('#model-menu').hidden).toBe(false);
    expect(app.$('#input').value).toBe('Build a todo app');
    expect(app.requests.some((r) => r.type === 'browser.request')).toBe(false);
    pickSite(app, 'gemini');
    expect(app.$('#model-name').textContent).toBe('Gemini');
    expect(app.$('#btn-send').classList.contains('ready')).toBe(true);
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    expect(app.$('#input').disabled).toBe(true);

    const fresh = { ...TABS[0], key: '1:50', tabId: 50, title: 'New chat', chatId: 'new' };
    app.event({ type: 'tabs', tabs: [fresh] });
    await app.until(() => app.actions('prompt').length === 1);
    expect(app.actions('agentic')[0]).toMatchObject({ key: '1:50', payload: { on: true } });
    expect(app.actions('send')).toHaveLength(0);

    app.event({ type: 'chat.update', key: '1:50', chatId: 'new', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: BRIEFING, files: [], done: true },
      { id: 'm1', role: 'model', markdown: 'Ready.', files: [], done: true }
    ] });
    await app.until(() => app.actions('send').length === 1, 4000);
    expect(app.actions('send')[0]).toMatchObject({ key: '1:50', payload: { text: 'Build a todo app' } });
    expect(app.$('.tab-item.active .tab-title').textContent).toBe('New chat');
    // The next new chat asks for its AI again.
    app.$('#btn-new').click();
    expect(app.$('#model-name').textContent).toBe('Models');
  });

  it('shows pasted images as thumbnails in the message box', () => {
    const app = boot();
    online(app);
    const file = new app.win.File(['png'], 'image.png', { type: 'image/png' });
    const paste = new app.win.Event('paste', { bubbles: true, cancelable: true });
    paste.clipboardData = { files: [file] };
    app.$('#input').dispatchEvent(paste);
    const att = app.$('#composer-files .att.image');
    expect(att).not.toBeNull();
    expect(att.querySelector('img').getAttribute('src')).toBe('blob:preview');
    expect(att.title).toMatch(/^\[image 1\] · /);
    expect(app.$('#btn-send').classList.contains('ready')).toBe(true);
    att.querySelector('.remove').click();
    expect(app.$('#composer-files').children).toHaveLength(0);
    expect(app.$('#input').value).toBe('');
  });

  it('turns the phone API on only after asking, and shows the code to pair', async () => {
    const now = { on: false, problem: '', port: 8799, addresses: ['192.168.1.20'], devices: [{ id: 'p', name: 'My phone', addedAt: 1 }] };
    const calls = [];
    const app = boot({ api: {
      accounts: () => Promise.resolve({ available: true, saving: false, list: [] }), onAccounts: () => {},
      remote: () => Promise.resolve({ ...now }), onRemote: () => {}, remoteSet: (on) => { calls.push(on); now.on = on; return Promise.resolve({ ...now }); },
      remotePair: () => Promise.resolve({ code: '12345678', port: 8799, addresses: now.addresses, link: 'webllm-pair://x' }), remoteRemove: (id) => { calls.push(id); return Promise.resolve(true); }
    } });
    online(app);
    await app.flush();
    app.$('#btn-settings').click();
    [...app.$$('button')].find((b) => b.textContent === 'Accounts').click();
    const flip = () => app.$('[aria-label="Sign in from your phone"]');
    flip().click();
    expect(app.$('#modal').textContent).toContain('It cannot see your chats.');
    expect(calls).toEqual([]);
    app.dialogButton('Turn on').click();
    await app.until(() => flip().getAttribute('aria-checked') === 'true');
    expect(app.doc.body.textContent).toContain('On at 192.168.1.20, port 8799.');
    [...app.$$('button')].find((b) => b.textContent === 'Pair a phone').click();
    await app.until(() => /1234 5678/.test(app.$('#modal').textContent));
    app.dialogButton('Copy link').click();
    await app.until(() => app.requests.some((r) => r.type === 'copyText' && r.text === 'webllm-pair://x'));
    app.$('[title="This phone can no longer connect"]').click();
    expect(calls).toEqual([true, 'p']);
  });

  it('puts a pasted picture in the text as [image 1], and sends it under that name', async () => {
    const app = boot();
    online(app);
    const input = app.$('#input');
    const paste = () => {
      const e = new app.win.Event('paste', { bubbles: true, cancelable: true });
      e.clipboardData = { files: [new app.win.File(['png'], 'image.png', { type: 'image/png' })] };
      input.dispatchEvent(e);
    };
    const type = (value) => { input.value = value; input.dispatchEvent(new app.win.Event('input', { bubbles: true })); };
    const shown = () => [...app.$$('#composer-files .a-mark')].map((e) => e.textContent);
    type('Compare');
    paste();
    paste();
    expect(input.value).toBe('Compare [image 1] [image 2] ');
    expect(shown()).toEqual(['image 1', 'image 2']);
    // Backspace takes out a whole mark, and its picture with it.
    type('Compare [image 1] [image 2]');
    input.setSelectionRange(27, 27);
    input.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect([input.selectionStart, input.selectionEnd]).toEqual([18, 27]);
    type('Compare [image 1] ');
    expect(shown()).toEqual(['image 1']);
    // Undo brings both back.
    type('Compare [image 1] [image 2]');
    expect(shown()).toEqual(['image 1', 'image 2']);
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 1);
    const { payload } = app.actions('send')[0];
    expect(payload.text).toContain('Compare [image 1] [image 2]');
    expect(payload.files.map((f) => f.name)).toEqual(['image-1.png', 'image-2.png']);
    expect(shown()).toEqual([]);
  });

  it('opens the side panel on Environment by default and toggles it, remembering the choice', () => {
    const app = boot();
    online(app);
    expect(app.$('#app').classList.contains('drawer-open')).toBe(true);
    expect(app.$$('.seg-btn').filter((b) => !b.hidden).map((b) => b.textContent)).toEqual(['Environment', 'Terminal', 'Media']);
    expect(app.$('.seg-btn.on').dataset.panel).toBe('environment');
    expect(app.$('#env-view').hidden).toBe(false);
    expect(app.$('#drawer-tools select')).toBeNull(); // no folder drop-down
    app.$('#btn-toggle-terminal').click();
    expect(app.$('#app').classList.contains('drawer-open')).toBe(false);
    expect(app.win.localStorage.getItem('llm2shell.drawer')).toBe('closed');
    app.key('`');
    expect(app.$('#app').classList.contains('drawer-open')).toBe(true);
    expect(app.$('#term-views').hidden).toBe(false);
    app.key('`');
    expect(app.$('#app').classList.contains('drawer-open')).toBe(false);
    app.$('#btn-media').click();
    expect(app.$('#app').classList.contains('drawer-open')).toBe(true);
    expect(app.$('#media-views').hidden).toBe(false);
    expect(app.$('#btn-close-drawer')).toBeNull(); // the top bar's panel button hides it
    app.$('#btn-toggle-terminal').click();
    expect(app.$('#app').classList.contains('drawer-open')).toBe(false);
  });

  it('shows git, a context estimate and background apps in Environment, and switches branches out of view', async () => {
    const app = boot();
    const tab = { ...TABS[0], workspace: 'C:\\code\\shop' };
    online(app, [tab]);
    await app.until(() => app.sent.some((m) => m.type === 'git.info'));
    const ask = app.sent.find((m) => m.type === 'git.info');
    expect(ask.cwd).toBe('C:\\code\\shop');
    const info = { root: 'C:\\code\\shop', remote: 'origin', url: 'https://github.com/me/shop.git', repo: 'me/shop', branch: 'main', detached: false, branches: ['main', 'dev'], changes: 2 };
    app.event({ type: 'git.info', reqId: ask.reqId, info });
    await app.until(() => app.$('.env-repo'));
    expect(app.$('.env-repo').textContent).toBe('me/shop');
    expect(app.$('.env-branch .b-name').textContent).toBe('main');
    // Cards in order: git, the estimate, then the apps.
    expect(app.$$('.env-title').map((t) => t.textContent)).toEqual(['Git', 'Context · estimate', 'Background tasks']);
    // No tasks: just "None", no explanation.
    expect(app.$$('.env-title').at(-1).nextElementSibling.textContent).toBe('None');
    app.$('.env-branch').click();
    app.$$('.env-branch-item').find((b) => b.textContent === 'dev').click();
    await app.until(() => app.sent.some((m) => m.type === 'git.switch'));
    const sw = app.sent.find((m) => m.type === 'git.switch');
    expect(sw).toMatchObject({ cwd: 'C:\\code\\shop', branch: 'dev' });
    app.event({ type: 'git.switched', reqId: sw.reqId, ok: true, info: { ...info, branch: 'dev' } });
    await app.until(() => app.actions('prefs').some((r) => r.payload.note));
    expect(app.actions('prefs').find((r) => r.payload.note).payload.note).toContain('from main to dev');
    // The note the AI gets with the next message stays out of the chat.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: 'Run the tests\n\n(WebLLM note: The user switched the git branch of me/shop from main to dev.)', files: [], done: true },
      { id: 'm1', role: 'model', markdown: 'On it.', files: [], done: true }
    ] });
    expect(app.visible('.chat-view').querySelector('.msg-user .bubble').textContent.trim()).toBe('Run the tests');
    expect(app.$('.ctx-total').textContent).not.toBe('');
    expect(app.$$('.ctx-row .ctx-label').map((l) => l.textContent)).toEqual(['Messages', 'WebLLM instructions', 'Command results', 'Images', 'Reminders']);
    expect(app.$('#env-view').textContent).toContain('Rough estimates');
    // A background app: its time runs and Stop asks the bridge.
    app.event({ type: 'apps', apps: [{ id: 3, command: 'npm run dev', cwd: 'C:\\code\\shop', key: '1:10', startedAt: Date.now() - 65000, pid: 42 }] });
    expect(app.$('.app-cmd').textContent).toBe('npm run dev');
    expect(app.$('.app-time').textContent).toBe('1:05');
    app.$('.app-stop').click();
    await app.until(() => app.sent.some((m) => m.type === 'app.stop'));
    expect(app.sent.find((m) => m.type === 'app.stop')).toMatchObject({ id: 3 });
    // After the AI changes directory, git is read where the shell is now, and
    // the folder chip under the message box names it.
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'run.started', reqId: 'r9', command: 'cd game', cwd: 'C:\\code\\shop\\game' } });
    expect(app.$('#workspace-name').textContent).toBe('game');
    expect(app.$('#btn-workspace').title).toContain('C:\\code\\shop\\game');
    await app.until(() => app.sent.some((m) => m.type === 'git.info' && m.cwd === 'C:\\code\\shop\\game'));
  });

  it('keeps the terminal at its newest line as output grows, unless scrolled up', () => {
    const app = boot();
    online(app);
    // jsdom lays nothing out: give the terminal a size and a scroll position.
    const view = app.$('#term-views');
    let height = 1000;
    let top = 0;
    Object.defineProperty(view, 'scrollHeight', { get: () => height });
    Object.defineProperty(view, 'clientHeight', { get: () => 200 });
    Object.defineProperty(view, 'scrollTop', { get: () => top, set: (v) => { top = Math.max(0, Math.min(v, height - 200)); } });
    const run = (id, data) => {
      app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'run.started', reqId: id, command: 'npm test' } });
      app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'output', reqId: id, stream: 'stdout', data } });
    };
    // Output that came while the Terminal panel was hidden: it opens at the bottom.
    run('t1', 'one\n');
    expect(view.hidden).toBe(true);
    app.$('#btn-terminal').click();
    expect(view.hidden).toBe(false);
    expect(top).toBe(800);
    // More output: it follows.
    height = 1400;
    run('t2', 'two\n');
    expect(top).toBe(1200);
    // Scrolled up by hand: it stays put.
    top = 300;
    view.dispatchEvent(new app.win.Event('scroll'));
    height = 1600;
    run('t3', 'three\n');
    expect(top).toBe(300);
    // Back at the bottom: it follows again.
    top = 1400;
    view.dispatchEvent(new app.win.Event('scroll'));
    height = 1900;
    run('t4', 'four\n');
    expect(top).toBe(1700);
  });

  it('warns when a chat is near the context limit, with the bar split by what fills it', () => {
    const app = boot();
    online(app);
    const long = 'x'.repeat(4 * 210000);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: BRIEFING, files: [], done: true },
      { id: 'm1', role: 'model', markdown: long, files: [], done: true }
    ] });
    app.$('#btn-toggle-terminal').click();
    app.$('#btn-toggle-terminal').click();
    expect(app.$$('.ctx-seg').length).toBe(2);
    expect(app.$('.ctx-warn')).not.toBeNull();
    expect(app.$('.ctx-warn').textContent).toContain('new chat');
  });

  it('clears the Check the browser tab bar once the chat moves again', () => {
    const app = boot();
    online(app);
    const now = Date.now();
    const clock = vi.spyOn(app.win.Date, 'now').mockReturnValue(now);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'u6', role: 'user', markdown: 'Go on', files: [], done: true }] });
    app.event({ type: 'notice', key: '1:10', level: 'warn', text: 'Auto-send skipped because the Gemini composer is unavailable. The result is in this panel.' });
    expect(app.$('#tab-check').hidden).toBe(false);
    clock.mockReturnValue(now + 5000);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [{ id: 'm7', role: 'model', markdown: 'Continuing', files: [], done: false }] });
    expect(app.$('#tab-check').hidden).toBe(true);
    clock.mockRestore();
  });

  it('keeps counting messages the site no longer shows, so the estimate only grows', () => {
    const app = boot();
    online(app);
    const msg = (id, role, text) => ({ id, role, markdown: text, files: [], done: true });
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [msg('u0', 'user', 'a'.repeat(4000)), msg('m1', 'model', 'b'.repeat(4000))] });
    const total = () => app.$('.ctx-total').textContent;
    expect(total()).toBe('2.0K');
    // The page dropped the old turns and the chat was read again.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [msg('u0', 'user', 'c'.repeat(4000))] });
    expect(total()).toBe('3.0K');
    expect(app.$('.ctx-of').textContent).toBe('of 100K · 3%');
  });

  it('never shows the instructions as a part of your first message, also while the page still draws it', async () => {
    const app = boot();
    online(app, [Object.assign({}, TABS[0], { agentic: true, briefs: true, chatId: 'new' }), TABS[1]]);
    const task = 'Build a kanban board.\n\nThree columns.';
    const whole = app.win.LLM2ShellFirstMessage(task, [], app.win.LLM2ShellAutoRunAnyPrompt('C:\\work', { task: true }));
    app.$('#input').value = task;
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { bubbles: true, cancelable: true }));
    await app.until(() => app.actions('send').length === 1);
    expect(app.actions('send')[0].payload).toMatchObject({ text: task, brief: true });
    const words = () => app.$$('.chat-view:not([hidden]) .msg-user').map((n) => n.textContent.replace(/\s+/g, ''));
    const steps = [];
    for (let n = 7; n < whole.length; n += Math.max(9, Math.floor(whole.length / 90))) steps.push(whole.slice(0, n));
    // From the start, only a later piece, on one line, and at last all of it.
    for (const text of [...steps, whole.slice(140), whole.replace(/\s+/g, ' '), whole]) {
      app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [{ id: 'u0', role: 'user', markdown: text, files: [], done: true }] });
      expect(words()).toEqual(['Buildakanbanboard.Threecolumns.']);
    }
    expect(app.$('.sys .tag').textContent).toBe('Agent briefing sent');
    // A chat opened later, cut off: not what this window sent, but still no instructions.
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c11', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: whole.slice(0, whole.indexOf('[Part 2') + 12), files: [], done: true }] });
    app.$$('.tab-item').find((t) => t.textContent.includes('Trip ideas')).click();
    expect(words()).toEqual(['Buildakanbanboard.Threecolumns.']);
    // Your own message that only looks a little like it stays yours.
    app.event({ type: 'chat.update', key: '1:11', chatId: 'c12', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: 'Task: buy milk', files: [], done: true }] });
    expect(words()).toEqual(['Task:buymilk']);
  });

  it('shows DeepThink’s reasoning above the reply, and folds it away', () => {
    const app = boot();
    online(app);
    const reply = (over) => Object.assign({ id: 'm1', role: 'model', markdown: '', files: [], done: false, thinking: 'The rays look **too subtle**.', thinkSecs: null, thinkDone: false }, over);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: true, messages: [
      { id: 'u0', role: 'user', markdown: 'Fix the dial', files: [], done: true }, reply()] });
    const think = () => app.$('.msg-model .think');
    expect(think().classList.contains('live')).toBe(true);
    expect(think().classList.contains('closed')).toBe(false);
    expect(think().querySelector('.think-label').textContent).toBe('Thinking…');
    expect(think().querySelector('.think-body strong').textContent).toBe('too subtle');
    // It sits above the answer, which streams in under it.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [reply({ markdown: 'Raised their opacity.', done: true, thinkSecs: 12, thinkDone: true })] });
    expect(think().classList.contains('live')).toBe(false);
    expect(think().querySelector('.think-label').textContent).toBe('Thought for 12 seconds');
    expect(think().nextElementSibling.classList.contains('md')).toBe(true);
    // With the answer it folded away by itself.
    const open = () => [!think().classList.contains('closed'), think().querySelector('.think-act').textContent, think().querySelector('.think-head').getAttribute('aria-expanded')];
    expect(open()).toEqual([false, 'Show', 'false']);
    think().querySelector('.think-head').click();
    expect(open()).toEqual([true, 'Hide', 'true']);
    // The chat is read again: what you chose stays.
    const done = reply({ markdown: 'Raised their opacity.', done: true, thinkSecs: 12, thinkDone: true });
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: 'Fix the dial', files: [], done: true }, done] });
    expect(open()).toEqual([true, 'Hide', 'true']);
    think().querySelector('.think-head').click();
    expect(open()).toEqual([false, 'Show', 'false']);
    // Hidden while it thinks: the next reply's thinking comes hidden too.
    const live = (id) => app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: true, messages: [reply({ id })] });
    const last = () => app.$$('.msg-model .think').at(-1);
    live('m2');
    expect(last().classList.contains('closed')).toBe(false);
    last().querySelector('.think-head').click();
    live('m4');
    expect(last().classList.contains('closed')).toBe(true);
    // A reply with no reasoning has no block.
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', busy: false, messages: [{ id: 'm3', role: 'model', markdown: 'Hi', files: [], done: true }] });
    expect(app.$$('.msg-model .think')).toHaveLength(3);
  });

  describe('saved DeepSeek chats', () => {
    const CHAT = 'https://chat.deepseek.com/a/chat/s/abc';
    const list = (n = 1) => Array.from({ length: n }, (_, i) => ({ id: 'saved-' + i, site: 'deepseek', url: i ? CHAT + i : CHAT, title: 'Kanban', task: 'Build a board ' + i, cwd: 'C:\\work\\kanban', agentic: false, at: Date.now() - i * 3600000, count: 2,
      messages: [{ n: 0, role: 'user', text: 'Build a board' }, { n: 1, role: 'model', text: 'Built **it**.' }, { n: 2, role: 'user', kind: 'result', text: 'ok' }] }));
    const page = (over) => ({ key: '9:21', tabId: 21, title: 'New chat', site: 'deepseek', browser: 'WebLLM', chatId: 'new', url: 'https://chat.deepseek.com/', connected: true, ready: true, briefs: true, busy: false, agentic: false, allowAnyCommand: true, sessions: [], ...over });
    const start = async (options) => {
      const app = boot({ appBrowser: true, ...options });
      online(app, []);
      app.event({ type: 'extensions', extensions: [{ clientId: 9, browser: 'WebLLM' }] });
      await app.flush();
      return app;
    };

    it('lists them on the New chat screen, and deletes a copy only when you say so', async () => {
      const app = await start({ saved: list(7) });
      const rows = () => app.$$('.saved-title').map((n) => n.textContent);
      expect(app.$('#saved').hidden).toBe(false);
      expect(rows()).toHaveLength(5);
      expect(app.$('.saved-open').textContent).toContain('kanban');
      app.$('.saved-all').click();
      expect(rows()).toHaveLength(7);
      app.$$('.saved-remove')[1].click();
      expect(app.requests.some((r) => r.type === 'savedChatRemove')).toBe(false);
      app.$$('#modal button').find((b) => b.textContent === 'Delete').click();
      await app.flush();
      expect(app.requests.find((r) => r.type === 'savedChatRemove')).toMatchObject({ id: 'saved-1' });
      expect(rows()).not.toContain('Build a board 1');
    });

    it('opens one at its address, and shows it from DeepSeek when the account has it', async () => {
      const app = await start({ saved: list() });
      app.$('.saved-open').click();
      await app.flush();
      expect(app.requests.find((r) => r.type === 'appBrowserOpen')).toMatchObject({ site: 'deepseek', url: CHAT });
      expect(app.$('#saved').hidden).toBe(true);
      app.event({ type: 'tabs', tabs: [page({ chatId: 'abc', url: CHAT, title: 'Kanban' })] });
      app.event({ type: 'chat.update', key: '9:21', chatId: 'abc', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: 'Build a board', files: [], done: true }] });
      await app.flush();
      expect(app.$('.past')).toBeNull();
      expect(app.$('.chat-view:not([hidden]) .bubble').textContent).toContain('Build a board');
    });

    it('goes on in a new chat when the account does not have it, with what was saved', async () => {
      const app = await start({ saved: list() });
      app.$('.saved-open').click();
      await app.flush();
      app.page({ tabId: 21, site: 'deepseek', url: 'https://chat.deepseek.com/', lost: CHAT });
      app.event({ type: 'tabs', tabs: [page()] });
      await app.flush();
      await app.flush();
      const past = () => app.$('.chat-view:not([hidden]) .past');
      expect(past().querySelector('.bubble').textContent.trim()).toBe('Build a board');
      expect(past().querySelector('.msg-model strong').textContent).toBe('it');
      expect(past().querySelector('.past-line').textContent).toBe('This DeepSeek account does not have the chat above. It goes on in a new one.');
      expect(app.$('#main').classList.contains('empty')).toBe(false);
      await new Promise((r) => setTimeout(r, 400));
      app.$('#input').value = 'Add a search box';
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 50));
      expect(app.requests.find((r) => r.type === 'savedChatCarry')).toMatchObject({ id: 'saved-0', tabId: 21, reads: false });
      expect(app.actions('send')[0].payload.text).toBe('Add a search box\n\n[Earlier chat]\nWhat was saved.\n[End of earlier chat]');
      // The new chat: your message without what went along, under the saved part.
      app.event({ type: 'tabs', tabs: [page({ chatId: 'xyz', url: 'https://chat.deepseek.com/a/chat/s/xyz' })] });
      app.event({ type: 'chat.update', key: '9:21', chatId: 'xyz', reset: true, busy: true, messages: [{ id: 'u0', role: 'user', markdown: 'Add a search box [Earlier chat] What was saved. [End of earlier chat]', files: [], done: true }] });
      const bubbles = app.$$('.chat-view:not([hidden]) .bubble').map((b) => b.textContent.trim());
      expect(bubbles).toEqual(['Build a board', 'Add a search box']);
      // Only the first message takes it along.
      app.$('#input').value = 'And a filter';
      app.event({ type: 'tabs', tabs: [page({ chatId: 'xyz', url: 'https://chat.deepseek.com/a/chat/s/xyz' })] });
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 50));
      expect(app.actions('send')[1].payload.text).toBe('And a filter');
    });

    it('starts a new page when DeepSeek keeps showing the empty address', async () => {
      const app = await start({ saved: list() });
      app.$('.saved-open').click();
      await app.flush();
      app.event({ type: 'tabs', tabs: [page({ chatId: 'abc', url: CHAT, missing: true })] });
      await app.flush();
      await app.flush();
      expect(app.requests.find((r) => r.type === 'appBrowserNav')).toMatchObject({ tabId: 21, action: 'new' });
      expect(app.$('.past-line')).not.toBeNull();
    });

    it('shows the earlier part above a chat that went on in a new one', async () => {
      const app = await start({ saved: [], past: { id: 'saved-0', messages: list()[0].messages } });
      app.event({ type: 'tabs', tabs: [page({ chatId: 'xyz', url: 'https://chat.deepseek.com/a/chat/s/xyz' })] });
      app.event({ type: 'chat.update', key: '9:21', chatId: 'xyz', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: 'Add a search box', files: [], done: true }] });
      await app.flush();
      expect(app.$('.chat-view').firstElementChild.classList.contains('past')).toBe(true);
      expect(app.$('.past-line').textContent).toBe('The chat went on in a new one here.');
    });
  });

  it('uses DeepSeek’s own token count for the context, with its 1M window', () => {
    const app = boot();
    online(app, [Object.assign({}, TABS[0], { usage: { tokens: 22095, max: 1048576 } })]);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: 'a'.repeat(400), files: [], done: true },
      { id: 'm1', role: 'model', markdown: 'b'.repeat(400), files: [], done: true }] });
    app.$('.seg-btn[data-panel=environment]').click();
    expect(app.$$('.env-title').map((t) => t.textContent)).toContain('Context');
    expect(app.$('.ctx-total').textContent).toBe('22K');
    expect(app.$('.ctx-of').textContent).toBe('of 1M · 2%');
  });

  it('sends results as text or a .md file, as set for each AI', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], site: 'claude', resultsAsText: false }]);
    app.key(',');
    app.$$('.set-nav-item').find((b) => b.textContent === 'Replies').click();
    expect(app.$$('.set-reply-name').map((n) => n.textContent)).toEqual(['Gemini', 'ChatGPT', 'Claude', 'DeepSeek']);
    // Text is the default: the tab was told so when it connected.
    await app.until(() => app.actions('prefs').length === 1);
    expect(app.actions('prefs')[0]).toMatchObject({ key: '1:10', payload: { resultsAsText: true } });
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], site: 'claude', resultsAsText: true }] });
    const claudeRow = app.$$('.set-reply-row').find((r) => r.textContent.includes('Claude'));
    expect(claudeRow.querySelector('.set-seg-btn.on').textContent).toBe('Text');
    [...claudeRow.querySelectorAll('.set-seg-btn')].find((b) => b.textContent === '.md file').click();
    await app.until(() => app.actions('prefs').length === 2);
    expect(app.actions('prefs')[1]).toMatchObject({ key: '1:10', payload: { resultsAsText: false } });
    expect(JSON.parse(app.win.localStorage.getItem('llm2shell.resultsText'))).toEqual({ claude: false });
  });

  it('reminds the AI of its running background apps with each message, out of view', async () => {
    const app = boot();
    online(app);
    app.event({ type: 'apps', apps: [{ id: 3, command: 'npm run dev (port 5173)', cwd: 'C:\\code', key: '1:10', startedAt: Date.now() - 4 * 60000, pid: 9 }] });
    app.$('#input').value = 'Is it up?';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 1);
    const text = app.actions('send')[0].payload.text;
    expect(text).toContain('(WebLLM: background apps still running: app 3 `npm run dev port 5173` for 4 min. Their output comes back when they stop; stop one with llm2shell stop <number>.)');
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'u0', role: 'user', markdown: text, files: [], done: true }] });
    expect(app.visible('.chat-view').querySelector('.msg-user .bubble').textContent.trim()).toBe('Is it up?');
  });

  it('folds the sidebar away and back, remembering the choice', () => {
    const app = boot();
    online(app);
    expect(app.$('#btn-show-sidebar').hidden).toBe(true);
    app.$('#btn-sidebar').click();
    expect(app.$('#app').classList.contains('sidebar-closed')).toBe(true);
    expect(app.$('#btn-show-sidebar').hidden).toBe(false);
    expect(app.win.localStorage.getItem('llm2shell.sidebar')).toBe('closed');
    app.$('#btn-show-sidebar').click();
    expect(app.$('#app').classList.contains('sidebar-closed')).toBe(false);
    expect(app.$('#btn-folder')).toBeNull(); // the folder chip opens folders
  });

  it('shows the chat’s runs in its terminal and Gemini’s files under the reply', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Taking a screenshot.', done: true }] });
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'run.started', reqId: 'r1', command: 'llm2shell screenshot notepad', cwd: 'C:\\work' } });
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'output', reqId: 'r1', stream: 'stdout', data: '\u001b[32mCaptured\u001b[0m\n' } });
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'result', reqId: 'r1', command: 'llm2shell screenshot notepad', exitCode: 0,
      media: [{ name: 'screenshot-notepad-1.png', type: 'image/png', size: 2048, path: 'C:\\Temp\\LLM2Shell\\media\\2026-12-01\\screenshot-notepad-1.png' }], shown: [] } });

    const run = app.visible('.term-view').querySelector('.run');
    expect(run.querySelector('.src').textContent).toBe('agentic');
    expect(run.querySelector('.run-out').textContent).toBe('Captured\n');
    expect(run.querySelector('.run-foot').textContent).toBe('exit 0');

    const card = app.visible('.chat-view').querySelector('.artifact');
    expect(card.previousElementSibling.classList.contains('msg-model')).toBe(true);
    expect(card.querySelector('.artifact-label').textContent).toContain('Screenshot');
    expect(card.querySelector('img:not(.avatar img)').getAttribute('src')).toBe('file:///C:/Temp/LLM2Shell/media/2026-12-01/screenshot-notepad-1.png');
    expect(app.visible('.media-view').querySelectorAll('.thumb')).toHaveLength(1);

    const saved = app.win.localStorage.getItem('llm2shell.cards.c10');
    expect(JSON.parse(saved)[0]).toMatchObject({ kind: 'media', after: 'm0' });
    const again = boot();
    again.win.localStorage.setItem('llm2shell.cards.c10', saved);
    online(again);
    again.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Taking a screenshot.', done: true }] });
    expect(again.visible('.chat-view').querySelector('.artifact img')).not.toBeNull();

    // After a reload the same position (m0) can hold a newer reply: the old
    // screenshot must not appear under it, and must find its own reply.
    const later = boot();
    later.win.localStorage.setItem('llm2shell.cards.c10', saved);
    online(later);
    later.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'm0', role: 'model', markdown: 'Your X: drive has 406 GB free.', done: true }
    ] });
    expect(later.visible('.chat-view').querySelector('.artifact')).toBeNull();
    later.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'm0', role: 'model', markdown: 'Your X: drive has 406 GB free.', done: true },
      { id: 'm1', role: 'user', markdown: 'and a screenshot?', done: true },
      { id: 'm2', role: 'model', markdown: 'Taking a screenshot.', done: true }
    ] });
    const moved = later.visible('.chat-view').querySelector('.artifact');
    expect(moved.previousElementSibling.querySelector('.md').textContent).toBe('Taking a screenshot.');
  });

  it('shows Gemini’s generated images and live pages inside its reply', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: 'Make a counter page and a picture', done: true },
      { id: 'm1', role: 'model', markdown: 'Here you go.', done: true }
    ] });
    app.event({ type: 'chat.media', key: '1:10', chatId: 'c10', messageId: 'm1', files: [
      { name: 'gemini-image-aa11.png', type: 'image/png', size: 9, kind: 'image', title: 'A red cube', path: 'C:\\Temp\\LLM2Shell\\media\\d\\gemini-image-aa11.png' },
      { name: 'counter-bb22.html', type: 'text/html', size: 30, kind: 'html', title: 'Click counter', path: 'C:\\Temp\\LLM2Shell\\media\\d\\counter-bb22.html', text: '<!doctype html><button>+1</button>' }
    ] });
    const reply = app.visible('.chat-view').querySelector('.msg-model');
    expect(reply.querySelector('.md').textContent).toBe('Here you go.');
    expect(reply.querySelector('.gen-images img').getAttribute('src')).toBe('file:///C:/Temp/LLM2Shell/media/d/gemini-image-aa11.png');

    const card = reply.querySelector('.page-card');
    expect(card.querySelector('.page-title').textContent).toBe('Click counter');
    const frame = card.querySelector('iframe');
    expect(frame.getAttribute('src')).toBe('file:///C:/Temp/LLM2Shell/media/d/counter-bb22.html');
    // Scripts run, but the page gets no access to the app's origin.
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    [...card.querySelectorAll('.seg-btn')].find((b) => b.textContent === 'Code').click();
    expect(card.querySelector('iframe')).toBeNull();
    expect(card.querySelector('.code pre code').textContent).toBe('<!doctype html><button>+1</button>');
    [...card.querySelectorAll('.seg-btn')].find((b) => b.textContent === 'Preview').click();
    expect(card.querySelector('iframe')).not.toBeNull();
    card.querySelector('[title="Full size"]').click();
    expect(app.$('#modal .page-viewer iframe')).not.toBeNull();

    // Sent again after a history reload: not duplicated. Kept for the next run of the app.
    app.event({ type: 'chat.media', key: '1:10', chatId: 'c10', messageId: 'm1', files: [{ name: 'gemini-image-aa11.png', type: 'image/png', kind: 'image', path: 'C:\\Temp\\LLM2Shell\\media\\d\\gemini-image-aa11.png' }] });
    expect(app.visible('.chat-view').querySelectorAll('.gen-images img')).toHaveLength(1);
    expect(app.visible('.media-view').querySelectorAll('.thumb')).toHaveLength(2);
    const saved = JSON.parse(app.win.localStorage.getItem('llm2shell.media.c10'));
    expect(saved.m1.map((f) => f.kind)).toEqual(['image', 'html']);
  });

  it('gives HTML files shown with llm2shell show a live preview', () => {
    const app = boot();
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Built it.', done: true }] });
    app.event({ type: 'term', key: '1:10', source: 'agentic', event: { type: 'result', reqId: 'r9', command: 'llm2shell show index.html', exitCode: 0, media: [],
      shown: [{ name: 'index.html', type: 'text/html', size: 20, path: 'C:\\work\\media\\index.html', preview: '<h1>Hello</h1>' }] } });
    const card = app.visible('.chat-view').querySelector('.artifact .page-card');
    expect(card.querySelector('iframe').getAttribute('src')).toBe('file:///C:/work/media/index.html');
    [...card.querySelectorAll('.seg-btn')].find((b) => b.textContent === 'Code').click();
    expect(card.querySelector('code').textContent).toBe('<h1>Hello</h1>');
  });

  it('runs terminal input and RUN buttons in the selected chat’s shell, opening the terminal', () => {
    const app = boot();
    online(app);
    app.$('#term-input').value = 'git status';
    app.$('#term-form').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    expect(app.sent.at(-1)).toMatchObject({ type: 'run', command: 'git status', key: '1:10', sessionId: 'sess-1' });

    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm0', role: 'model', markdown: '```bash\nls -la\n```', done: true }] });
    app.$('.code [data-action="run"]').click();
    expect(app.sent.at(-1)).toMatchObject({ type: 'run', command: 'ls -la', key: '1:10' });
    expect(app.$('#app').classList.contains('drawer-open')).toBe(true);
  });

  it('shows a tab’s auto-send problem as a toast and in its terminal', () => {
    const app = boot();
    online(app);
    app.event({ type: 'notice', key: '1:11', level: 'warn', text: 'Gemini did not take the message after several tries.' });
    expect(app.$('.toast.bad').textContent).toBe('Trip ideas: Gemini did not take the message after several tries.');
    app.key('2');
    expect(app.visible('.term-view').querySelector('.run-foot.fail').textContent).toBe('Gemini did not take the message after several tries.');
  });

  it('queues a message while Gemini works and shows it until it is sent', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], busy: true }, TABS[1]]);
    const input = app.$('#input');
    expect(input.disabled).toBe(false);
    input.value = 'Also add a garden';
    input.dispatchEvent(new app.win.Event('input'));
    expect(app.$('#btn-send').classList.contains('queue')).toBe(true);
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('queue').length === 1);
    expect(app.actions('queue')[0]).toMatchObject({ key: '1:10', payload: { text: 'Also add a garden', files: [] } });
    expect(app.actions('send')).toHaveLength(0);
    expect(input.value).toBe('');

    app.event({ type: 'tabs', tabs: [{ ...TABS[0], busy: true, queued: { text: 'Also add a garden', files: [] } }, TABS[1]] });
    expect(app.$('#queued').hidden).toBe(false);
    // A message of yours, last in the chat, with Cancel under it.
    expect(app.$('#chat-scroll').lastElementChild).toBe(app.$('#queued'));
    expect(app.$('#queued .msg-user .bubble').textContent.trim()).toBe('Also add a garden');
    expect(app.$('#queued .sys').textContent).toBe('QueuedCancel');
    expect(app.$('#main, .main').classList.contains('empty')).toBe(false);
    app.$('#queued button').click();
    expect(app.actions('unqueue')).toHaveLength(1);
    app.event({ type: 'tabs', tabs: TABS });
    expect(app.$('#queued').hidden).toBe(true);
  });

  it('turns Send into Stop while Gemini works and the box is empty', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], busy: true }, TABS[1]]);
    const btn = app.$('#btn-send');
    expect(btn.classList.contains('stop')).toBe(true);
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('aria-label')).toBe('Stop');
    // Enter in an empty box never stops Gemini.
    app.$('#input').dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    expect(app.actions('stop')).toHaveLength(0);
    app.setAnswer(() => ({ ok: true, stopped: ['answer'] }));
    btn.click();
    await app.until(() => app.$('.toast'));
    expect(app.actions('stop')[0]).toMatchObject({ key: '1:10' });
    expect(app.$('.toast').textContent).toContain('Stopped.');
    // Typing turns it into Queue; done working turns it back into Send.
    app.$('#input').value = 'next';
    app.$('#input').dispatchEvent(new app.win.Event('input'));
    expect(btn.getAttribute('aria-label')).toBe('Queue');
    app.event({ type: 'tabs', tabs: TABS });
    expect(btn.getAttribute('aria-label')).toBe('Send');
  });

  it('opens the image menu on right-click for media files only', () => {
    const app = boot();
    const menus = [];
    app.win.llm2shell.imageMenu = (file) => { menus.push(file); return Promise.resolve(true); };
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm1', role: 'model', markdown: 'Here', done: true }] });
    app.event({ type: 'chat.media', key: '1:10', chatId: 'c10', messageId: 'm1', files: [
      { name: 'gemini-image-aa.png', type: 'image/png', kind: 'image', path: 'C:\\Temp\\LLM2Shell\\media\\d\\gemini-image-aa.png' }] });
    const img = app.visible('.chat-view').querySelector('.gen-images img');
    const event = new app.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    img.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(menus).toEqual(['C:\\Temp\\LLM2Shell\\media\\d\\gemini-image-aa.png']);
    const other = new app.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    app.$('#input').dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  // The bridge answers session.create; the test plays its part.
  async function answerCreate(app, cwd, id = 'sess-7') {
    await app.until(() => app.sent.some((m) => m.type === 'session.create'));
    const create = app.sent.find((m) => m.type === 'session.create');
    expect(create).toMatchObject({ cwd, name: cwd.split('\\').pop() });
    app.event({ type: 'session.created', reqId: create.reqId, session: { id, name: create.name, type: 'local', cwd } });
    return create;
  }

  it('opens a folder as the chat’s workspace: a new terminal session there, told to Gemini with the next message', async () => {
    const app = boot({ folder: 'C:\\code\\shop' });
    online(app);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [
      { id: 'u0', role: 'user', markdown: BRIEFING, files: [], done: true },
      { id: 'm1', role: 'model', markdown: 'Ready.', files: [], done: true }
    ] });
    app.key('o');
    await answerCreate(app, 'C:\\code\\shop');
    await app.until(() => app.actions('session').length === 1);
    expect(app.actions('session')[0]).toMatchObject({ key: '1:10', payload: {
      sessionId: 'sess-7', workspace: 'C:\\code\\shop', session: { id: 'sess-7', cwd: 'C:\\code\\shop' } } });
    await app.until(() => !app.$('#workspace').hidden);
    expect(app.$('#workspace-name').textContent).toBe('shop');
    expect(app.$('#btn-workspace-clear').hidden).toBe(true);
    expect(app.$('#term-input').placeholder).toBe('Run in C:\\code\\shop');
    expect(app.$('.term-view:not([hidden])').textContent).toContain('Workspace: C:\\code\\shop');

    // Terminal commands now run in the new session.
    app.$('#term-input').value = 'dir';
    app.$('#term-form').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    expect(app.sent.at(-1)).toMatchObject({ type: 'run', command: 'dir', key: '1:10', sessionId: 'sess-7' });

    // The next message carries the note once.
    app.$('#input').value = 'Add a cart';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 1);
    const text = app.actions('send')[0].payload.text;
    expect(text).toMatch(/^LLM2Shell: I opened the workspace folder `C:\\code\\shop`/);
    expect(text.endsWith('\n\nAdd a cart')).toBe(true);
    await app.flush();
    app.$('#input').value = 'Thanks';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.actions('send').length === 2);
    expect(app.actions('send')[1].payload.text).toBe('Thanks');
  });

  it('reports a folder the bridge refuses and keeps the chat as it was', async () => {
    const app = boot({ folder: 'C:\\gone' });
    online(app);
    app.key('o');
    await app.until(() => app.sent.some((m) => m.type === 'session.create'));
    const create = app.sent.find((m) => m.type === 'session.create');
    app.event({ type: 'error', reqId: create.reqId, message: 'That folder does not exist: C:\\gone' });
    await app.until(() => app.$('.toast.bad'));
    expect(app.$('.toast.bad').textContent).toContain('does not exist');
    expect(app.actions('session')).toHaveLength(0);
  });

  it('remembers a folder for new chats and opens it before the briefing', async () => {
    const app = boot({ consent: true, folder: 'C:\\code\\game' });
    online(app, []);
    // In Agentic mode a new chat shows the default folder.
    expect(app.$('#workspace').hidden).toBe(false);
    expect(app.$('#workspace-name').textContent).toBe('.WebLLM');
    app.key('o');
    await app.until(() => app.$('#workspace-name').textContent === 'game');
    expect(app.win.localStorage.getItem('llm2shell.workspace')).toBe('C:\\code\\game');
    expect(app.sent.some((m) => m.type === 'session.create')).toBe(false);

    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 60 } : { ok: true }));
    pickSite(app, 'gemini');
    app.$('#input').value = 'Make a game';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], key: '1:60', tabId: 60, title: 'New chat', chatId: 'new' }] });
    await answerCreate(app, 'C:\\code\\game', 'sess-9');
    await app.until(() => app.actions('prompt').length === 1);
    const order = app.requests.filter((r) => r.type === 'tab.request').map((r) => r.action);
    expect(order.indexOf('session')).toBeLessThan(order.indexOf('agentic'));
    expect(app.actions('session')[0].payload).toMatchObject({ sessionId: 'sess-9', workspace: 'C:\\code\\game' });

    // Forgetting it affects new chats only.
    app.$('#btn-new').click();
    app.$('#btn-workspace-clear').click();
    expect(app.$('#workspace-name').textContent).toBe('.WebLLM');
    expect(app.win.localStorage.getItem('llm2shell.workspace')).toBe('');
  });

  it('marks each chat with its site and names the right AI', () => {
    const app = boot();
    const gpt = { ...TABS[0], key: '1:12', tabId: 12, title: 'Plan a trip', site: 'chatgpt', model: 'Auto' };
    online(app, [{ ...TABS[0], site: 'gemini' }, gpt]);
    const icons = app.$$('.tab-item .site-icon').map((i) => i.classList[1]);
    expect(icons).toEqual(['gemini', 'chatgpt']);
    expect(app.$('#input').placeholder).toBe('Ask Gemini');
    app.$$('.tab-item')[1].click();
    expect(app.$('#input').placeholder).toBe('Ask ChatGPT');
    expect(app.$('#top-title .site-icon.chatgpt')).not.toBeNull();
    expect(app.$('#top-title .sub').textContent).toBe('ChatGPT · Opera GX');
    expect(app.$$('.tab-item')[1].title).toContain('ChatGPT in Opera GX');
    // The AI is chosen under Models in the chat bar; the old picker is gone.
    expect(app.$('#site-picker')).toBeNull();
  });

  it('gives ChatGPT replies the OpenAI mark and Gemini replies the star', () => {
    const app = boot();
    const gpt = { ...TABS[0], key: '1:12', tabId: 12, title: 'Plan a trip', site: 'chatgpt', model: 'Auto' };
    online(app, [{ ...TABS[0], site: 'gemini' }, gpt]);
    app.event({ type: 'chat.update', key: '1:10', chatId: 'c10', reset: true, busy: false, messages: [{ id: 'm0', role: 'model', markdown: 'Hi', done: true }] });
    app.event({ type: 'chat.update', key: '1:12', chatId: 'c10', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: 'Hi', done: false }] });
    const gemini = app.$$('.chat-view .msg-model .avatar').find((a) => a.classList.contains('gemini'));
    const chatgpt = app.$$('.chat-view .msg-model .avatar').find((a) => a.classList.contains('chatgpt'));
    expect(gemini.querySelector('svg')).toBeNull();
    expect(gemini.querySelector(':scope > img').getAttribute('src')).toBe('icons/gemini.svg');
    expect(gemini.querySelector('.avatar-working img').getAttribute('src')).toBe('icons/gemini-working.svg');
    expect(chatgpt.querySelector('svg path')).not.toBeNull();
    expect(chatgpt.querySelector('.avatar-working')).toBeNull();
    expect(chatgpt.closest('.msg-model').classList.contains('streaming')).toBe(true);
  });

  it('adds Claude: its own chat, logo, read-only model label and new chats', async () => {
    const app = boot({ consent: true });
    const claude = { ...TABS[0], key: '1:14', tabId: 14, title: 'Fix the build', site: 'claude', model: 'Opus 5.5 · Medium' };
    online(app, [claude]);
    app.$('#btn-new').click();
    app.$('#btn-model').click();
    expect(app.$$('#model-menu .site-item .m-label').map((b) => b.textContent)).toEqual(['Gemini', 'ChatGPT', 'Claude', 'DeepSeek']);
    expect(app.$$('#model-menu .site-item .m-detail').map((b) => b.textContent)).toEqual(['gemini.google.com', 'chatgpt.com', 'claude.ai', 'chat.deepseek.com']);
    app.$('#btn-model').click();
    app.$$('.tab-item')[0].click();
    expect(app.$('#top-title .sub').textContent).toBe('Claude · Opera GX');
    expect(app.$('#input').placeholder).toBe('Ask Claude');
    expect(app.$('#model-name').textContent).toBe('Opus 5.5 · Medium');
    expect(app.$('#btn-model').classList.contains('readonly')).toBe(true);
    expect(app.$('#btn-model').title).toContain('model menu in this chat’s Claude tab in your browser');
    app.event({ type: 'chat.update', key: '1:14', chatId: 'c14', reset: true, busy: true, messages: [{ id: 'm0', role: 'model', markdown: 'Hi', done: false }] });
    const avatar = app.visible('.chat-view').querySelector('.msg-model .avatar');
    expect(avatar.classList.contains('claude')).toBe(true);
    expect(avatar.querySelector('svg path')).not.toBeNull();
    // The reply's avatar carries the walking Claude, shown while it is written.
    expect(avatar.querySelector('.avatar-working img').getAttribute('src')).toBe('icons/claude-working.svg');
    expect(avatar.closest('.msg-model').classList.contains('streaming')).toBe(true);
    // While Claude works its card shows the walking Claude; idle, its mark.
    app.event({ type: 'tabs', tabs: [{ ...claude, busy: true }] });
    expect(app.$('.tab-item .site-icon.claude.working img').getAttribute('src')).toBe('icons/claude-working.svg');
    expect(app.$('#top-title .site-icon.claude.working')).not.toBeNull();
    app.event({ type: 'tabs', tabs: [{ ...claude, busy: false }] });
    expect(app.$('.tab-item .site-icon.claude:not(.working) svg path')).not.toBeNull();

    app.$('#btn-new').click();
    pickSite(app, 'claude');
    expect(app.$('#model-menu').hidden).toBe(true);
    expect(app.win.localStorage.getItem('llm2shell.newSite')).toBe('claude');
    expect(app.$('#model-name').textContent).toBe('Claude');
    expect(app.$('#btn-model .site-icon.claude')).not.toBeNull();
    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 71 } : { ok: true }));
    app.$('#input').value = 'Hello';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    expect(app.requests.find((r) => r.type === 'browser.request')).toMatchObject({ action: 'newTab', payload: { site: 'claude' } });
  });

  it('opens a new chat in ChatGPT when picked, and remembers the choice', async () => {
    const app = boot({ consent: true });
    online(app, []);
    expect(app.$('#input').placeholder).toBe('Ask anything');
    pickSite(app, 'chatgpt');
    expect(app.$('#model-name').textContent).toBe('ChatGPT');
    expect(app.$('#input').placeholder).toBe('Ask ChatGPT');
    expect(app.win.localStorage.getItem('llm2shell.newSite')).toBe('chatgpt');

    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 70 } : { ok: true }));
    app.$('#input').value = 'Hello';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    expect(app.requests.find((r) => r.type === 'browser.request')).toMatchObject({ action: 'newTab', payload: { site: 'chatgpt' } });
    expect(app.$('#welcome-title').textContent).toBe('Opening ChatGPT…');
  });

  it('only shows a ChatGPT chat’s model, with a hint to change it in the browser', async () => {
    const app = boot();
    const gpt = { ...TABS[0], key: '1:12', tabId: 12, title: 'Plan a trip', site: 'chatgpt', model: 'GPT-6.2 · High' };
    online(app, [{ ...TABS[0], site: 'gemini' }, gpt]);
    app.setAnswer((msg) => (msg.action === 'models' ? { ok: true, current: 'Hydrogen', models: MODELS } : { ok: true }));
    // Gemini keeps its menu.
    app.$('#btn-model').click();
    await app.until(() => app.$$('#model-menu .menu-item').length === 3);
    app.$('#btn-model').click(); // close it
    app.$$('.tab-item')[1].click();
    expect(app.$('#model-name').textContent).toBe('GPT-6.2 · High');
    expect(app.$('#btn-model').classList.contains('readonly')).toBe(true);
    expect(app.$('#btn-model').title).toContain('model menu in this chat’s ChatGPT tab in your browser');
    const asked = app.requests.filter((r) => r.action === 'models').length;
    app.$('#btn-model').click();
    expect(app.$('#model-menu').hidden).toBe(true);
    expect(app.$$('#toasts .toast').at(-1).textContent).toContain('in your browser');
    expect(app.requests.filter((r) => r.action === 'models').length).toBe(asked);
    // The label follows a change made in ChatGPT.
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], site: 'gemini' }, { ...gpt, model: 'GPT-6 · Medium' }] });
    expect(app.$('#model-name').textContent).toBe('GPT-6 · Medium');
    // On its default model ChatGPT names only the effort.
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], site: 'gemini' }, { ...gpt, model: 'High' }] });
    expect(app.$('#model-name').textContent).toBe('ChatGPT · High');
  });

  it('starts a ChatGPT chat with ChatGPT’s own model choice', async () => {
    const app = boot();
    online(app, [{ ...TABS[0], key: '1:12', tabId: 12, site: 'chatgpt', model: 'GPT-6.2 · Medium' }]);
    app.$('#btn-new').click();
    pickSite(app, 'chatgpt');
    expect(app.$('#model-name').textContent).toBe('ChatGPT');
    expect(app.$('#btn-model').title).toContain('model last picked in ChatGPT');
    app.$('#btn-model').click();
    expect(app.$('#model-menu .menu-note').textContent).toContain('model last picked in ChatGPT');
  });
  it('adds DeepSeek: its whale, and DeepThink and Search as switches in the chat bar', async () => {
    const app = boot();
    const switches = [{ id: 'deepthink', label: 'DeepThink', on: false }, { id: 'search', label: 'Search', on: true }];
    const ds = { ...TABS[0], key: '1:15', tabId: 15, title: 'Date request', site: 'deepseek', model: '', busy: false, switches };
    online(app, [ds]);
    app.$$('.tab-item')[0].click();
    expect(app.$('.tab-item .site-icon.deepseek img').getAttribute('src')).toBe('icons/deepseek.png');
    expect(app.$('#top-title .sub').textContent).toBe('DeepSeek · Opera GX');
    expect(app.$('#input').placeholder).toBe('Ask DeepSeek');
    expect(app.$('#model').hidden).toBe(true);
    const chips = () => app.$$('#switches .switch-chip').map((c) => c.textContent + (c.classList.contains('on') ? ':on' : ':off'));
    expect(app.$('#switches').hidden).toBe(false);
    expect(chips()).toEqual(['DeepThink:off', 'Search:on']);
    app.setAnswer((msg) => (msg.action === 'switch'
      ? { ok: true, on: true, switches: [{ ...switches[0], on: true }, switches[1]] } : { ok: true }));
    app.$$('#switches .switch-chip')[0].click();
    await app.until(() => app.actions('switch').length === 1);
    expect(app.actions('switch')[0]).toMatchObject({ key: '1:15', payload: { id: 'deepthink', on: true } });
    await app.until(() => chips()[0] === 'DeepThink:on');
    // While DeepSeek works the whale moves and the switches wait.
    app.event({ type: 'tabs', tabs: [{ ...ds, busy: true, switches: [{ ...switches[0], on: true }, switches[1]] }] });
    expect(app.$('.tab-item .site-icon.deepseek.working img').getAttribute('src')).toBe('icons/deepseek-working.png');
    expect(app.$$('#switches .switch-chip').every((c) => c.disabled)).toBe(true);
  });

  it('starts a DeepSeek chat with the switches you chose', async () => {
    const app = boot({ consent: true });
    online(app, []);
    pickSite(app, 'deepseek');
    expect(app.$('#model-name').textContent).toBe('DeepSeek');
    expect(app.$$('#switches .switch-chip').map((c) => c.textContent)).toEqual(['DeepThink', 'Search']);
    app.$$('#switches .switch-chip')[0].click(); // DeepThink on
    expect(app.$$('#switches .switch-chip')[0].classList.contains('on')).toBe(true);
    expect(JSON.parse(app.win.localStorage.getItem('llm2shell.deepseekSwitches'))).toEqual({ deepthink: true });
    app.$('#btn-model').click();
    expect(app.$('#model-menu .menu-note').textContent).toContain('DeepThink and Search');
    app.$('#btn-model').click();
    app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 80 } : { ok: true }));
    app.$('#btn-agentic').click();
    app.$('#input').value = 'Hello';
    app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
    expect(app.requests.find((r) => r.type === 'browser.request')).toMatchObject({ action: 'newTab', payload: { site: 'deepseek' } });
    app.event({ type: 'tabs', tabs: [{ ...TABS[0], key: '1:80', tabId: 80, title: 'New chat', chatId: 'new', site: 'deepseek' }] });
    await app.until(() => app.actions('send').length === 1);
    expect(app.actions('switch').map((r) => r.payload)).toEqual([{ id: 'deepthink', on: true }, { id: 'search', on: false }]);
  });

  it('drops chats whose tab closed', () => {
    const app = boot();
    online(app);
    app.event({ type: 'tabs', tabs: [TABS[1]] });
    expect(app.$$('.tab-item')).toHaveLength(1);
    expect(app.$$('.chat-view')).toHaveLength(1);
  });

  describe('chats inside the app', () => {
    const openBrowsers = async (app) => {
      app.$('#btn-settings').click();
      app.$$('.set-nav-item').find((b) => b.textContent === 'Browsers').click();
      await app.flush();
    };
    const send = (app, text) => {
      app.$('#input').value = text;
      app.$('#composer').dispatchEvent(new app.win.Event('submit', { cancelable: true }));
    };

    it('has a switch for every AI and one for each, with its icon', async () => {
      const app = boot({ appBrowser: true, appSites: { deepseek: false } });
      online(app, []);
      await openBrowsers(app);
      const all = () => app.$$('.set-row').find((r) => r.textContent.includes('Every AI inside WebLLM')).querySelector('.switch');
      const one = (name) => app.$$('.set-ai-row').find((r) => r.querySelector('.set-ai-name').textContent === name).querySelector('.switch');
      const saved = () => JSON.parse(app.win.localStorage.getItem('llm2shell.appSites'));
      expect(all().getAttribute('aria-checked')).toBe('false');
      expect(app.$$('.set-ai-row .set-ai-name').map((n) => n.textContent)).toEqual(['Gemini', 'ChatGPT', 'Claude', 'DeepSeek']);
      expect(app.$$('.set-ai-row .site-icon').map((i) => i.className)).toEqual(['site-icon gemini', 'site-icon chatgpt', 'site-icon claude', 'site-icon deepseek']);
      expect(app.$$('.set-ai-row .switch').map((sw) => sw.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false', 'false']);
      expect(app.$$('.set-ai-row')[0].textContent).toContain('Google may refuse to sign in inside an app');
      expect(app.$('.set-app-status')).toBeNull();
      expect(app.requests.some((r) => r.type === 'appBrowserStart')).toBe(false);

      // One AI: the browser inside the app starts and connects.
      one('DeepSeek').click();
      await app.flush();
      expect(saved()).toEqual({ gemini: false, chatgpt: false, claude: false, deepseek: true });
      expect(all().getAttribute('aria-checked')).toBe('false');
      expect(app.requests.some((r) => r.type === 'appBrowserStart')).toBe(true);
      expect(app.$('.set-app-status').textContent).toContain('Connecting the browser inside the app');
      app.event({ type: 'extensions', extensions: [{ clientId: 9, browser: 'WebLLM' }] });
      await app.flush();
      expect(app.$('.set-app-status').textContent).toBe('Ready. DeepSeek runs inside WebLLM.');
      expect(app.$('.set-browsers').textContent).toContain('Inside WebLLM');
      one('Claude').click();
      expect(app.$('.set-app-status').textContent).toBe('Ready. Claude and DeepSeek run inside WebLLM.');

      // Every AI at once, and back.
      all().click();
      expect(saved()).toEqual({ gemini: true, chatgpt: true, claude: true, deepseek: true });
      expect(all().getAttribute('aria-checked')).toBe('true');
      expect(app.$('.set-app-status').textContent).toBe('Ready. Every AI runs inside WebLLM.');
      all().click();
      expect(saved()).toEqual({ gemini: false, chatgpt: false, claude: false, deepseek: false });
      expect(app.$('.set-app-status')).toBeNull();
      app.$$('.set-app button').find((b) => b.textContent === 'Open the Browser panel').click();
      await new Promise((r) => setTimeout(r, 200));
      expect(app.$('#settings').hidden).toBe(true);
      expect(app.$('#browser-view').hidden).toBe(false);
    });

    it('has no such switches when the app cannot open pages itself', async () => {
      const app = boot();
      online(app, []);
      await openBrowsers(app);
      expect(app.$$('.set-row').some((r) => r.textContent.includes('Every AI inside WebLLM'))).toBe(false);
      expect(app.$('.set-ai-row')).toBeNull();
    });

    it('runs DeepSeek inside the app by default, unless it was turned off', async () => {
      const on = async (options) => {
        const app = boot({ appBrowser: true, ...options });
        online(app, []);
        await openBrowsers(app);
        return app.$$('.set-ai-row .switch').map((sw) => sw.getAttribute('aria-checked'));
      };
      expect(await on({})).toEqual(['false', 'false', 'false', 'true']);
      expect(await on({ appChats: true })).toEqual(['false', 'false', 'false', 'true']);
      expect(await on({ appSites: { claude: true, deepseek: false } })).toEqual(['false', 'false', 'true', 'false']);
    });

    it('opens new Gemini chats inside the app when its switch is on', async () => {
      const app = boot({ consent: true, appBrowser: true, appSites: { gemini: true } });
      online(app, []);
      app.event({ type: 'extensions', extensions: [{ clientId: 3, browser: 'Opera GX' }, { clientId: 9, browser: 'WebLLM' }] });
      await app.flush();
      pickSite(app, 'gemini');
      send(app, 'Hi');
      await app.until(() => app.requests.some((r) => r.type === 'appBrowserOpen'));
      expect(app.requests.find((r) => r.type === 'appBrowserOpen')).toEqual({ type: 'appBrowserOpen', site: 'gemini' });
      expect(app.requests.some((r) => r.type === 'browser.request')).toBe(false);
    });

    it('opens new DeepSeek chats inside the app when the switch is on', async () => {
      const app = boot({ consent: true, appBrowser: true, appChats: true });
      online(app, []);
      app.event({ type: 'extensions', extensions: [{ clientId: 3, browser: 'Opera GX' }, { clientId: 9, browser: 'WebLLM' }] });
      await app.flush();
      pickSite(app, 'deepseek');
      send(app, 'Hi');
      await app.until(() => app.requests.some((r) => r.type === 'appBrowserOpen'));
      expect(app.requests.find((r) => r.type === 'appBrowserOpen')).toEqual({ type: 'appBrowserOpen', site: 'deepseek' });
      expect(app.requests.some((r) => r.type === 'browser.request')).toBe(false);
      // Another browser has a tab with the same number: the app's own is the new chat.
      const tab = { tabId: 21, site: 'deepseek', title: 'New chat', connected: true, busy: false, sessions: [] };
      app.event({ type: 'tabs', tabs: [{ ...tab, key: '3:21', browser: 'Opera GX', title: 'Other' }, { ...tab, key: '9:21', browser: 'WebLLM' }] });
      await app.until(() => app.$('#top-title').textContent.includes('inside WebLLM'));
      expect(app.$('#top-title').textContent).toContain('DeepSeek · inside WebLLM');
    });

    it('opens other AIs in a browser outside the app, never in the app’s own extension', async () => {
      const app = boot({ consent: true, appBrowser: true, appChats: true });
      online(app, []);
      app.event({ type: 'extensions', extensions: [{ clientId: 9, browser: 'WebLLM' }, { clientId: 3, browser: 'Opera GX' }] });
      await app.flush();
      pickSite(app, 'gemini');
      app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 70 } : { ok: true }));
      send(app, 'Hello');
      await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
      expect(app.requests.find((r) => r.type === 'browser.request')).toMatchObject({ clientId: 3, action: 'newTab', payload: { site: 'gemini' } });
      expect(app.requests.some((r) => r.type === 'appBrowserOpen')).toBe(false);
    });

    it('opens new chats in the browser as before while the switch is off', async () => {
      const app = boot({ consent: true, appBrowser: true, appSites: { deepseek: false } });
      online(app, []);
      app.event({ type: 'extensions', extensions: [{ clientId: 3, browser: 'Opera GX' }] });
      await app.flush();
      pickSite(app, 'deepseek');
      app.setAnswer((msg) => (msg.type === 'browser.request' ? { ok: true, tabId: 70 } : { ok: true }));
      send(app, 'Hello');
      await app.until(() => app.requests.some((r) => r.type === 'browser.request'));
      const req = app.requests.find((r) => r.type === 'browser.request');
      expect(req.clientId).toBeUndefined();
      expect(req.payload).toEqual({ site: 'deepseek' });
      expect(app.requests.some((r) => r.type === 'appBrowserOpen')).toBe(false);
    });
  });
});
