// @vitest-environment jsdom
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', name + '.js'), 'utf8');
const sources = { prompt: read('prompt'), markdown: read('markdown'), adapter: read('adapter'), gemini: read('gemini'), autoCommands: read('autoCommands'), pageMain: read('pageMain') };

// Markup shaped like gemini.google.com (December 2026).
const PAGE = `
<user-query><div class="query-text"><span class="cdk-visually-hidden">You said</span><p class="query-text-line">Why does the test fail?</p></div>
  <user-query-file-preview><div class="filename-label">log.txt</div></user-query-file-preview></user-query>
<model-response><message-content><div class="markdown">
  <span class="cdk-visually-hidden">Gemini said</span>
  <h2>Cause</h2>
  <p>The server is not <b>ready</b> and the cookie uses <code>500 ms</code>.</p>
  <ul><li>Cold cache<ul><li>fails</li></ul></li><li>Warm cache</li></ul>
  <code-block><div class="code-block-decoration"><span>PowerShell</span><button>Copy</button></div>
    <pre><code class="code-container">npm test -- --run</code></pre></code-block>
</div></message-content></model-response>
<input-area-v2><textarea></textarea><button aria-label="Send message">Send</button>
  <bard-mode-switcher><button data-test-id="bard-mode-menu-button" aria-haspopup="true" aria-expanded="false" aria-label="Open mode picker, currently Auto">Auto</button></bard-mode-switcher>
</input-area-v2>`;

const MENU = [
  ['bard-mode-option-cf41', 'Auto', 'Adapts to your needs'],
  ['bard-mode-option-a1b2', 'Hydrogen', 'Everyday help'],
  ['bard-mode-option-upsell_MODE_CATEGORY_PRO', 'Deeper analysis', '4 Neon']
];

// Gemini's model menu: opens on click, closes on Escape or when an item is picked.
function fakeModelMenu(doc, win) {
  const button = doc.querySelector('[data-test-id="bard-mode-menu-button"]');
  let current = 'Auto';
  const close = () => { doc.querySelector('gem-menu')?.remove(); button.setAttribute('aria-expanded', 'false'); };
  button.addEventListener('click', () => {
    if (button.getAttribute('aria-expanded') === 'true') { close(); return; }
    const menu = doc.createElement('gem-menu');
    menu.setAttribute('role', 'menu');
    for (const [id, label, sub] of MENU) {
      const item = doc.createElement('gem-menu-item');
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('data-test-id', id);
      item.setAttribute('aria-checked', String(label === current));
      item.innerHTML = `<span class="label">${label}</span><div class="sublabel">${sub}</div>`;
      item.addEventListener('click', () => {
        current = label;
        button.setAttribute('aria-label', 'Open mode picker, currently ' + label);
        button.textContent = label;
        close();
      });
      menu.appendChild(item);
    }
    doc.body.appendChild(menu);
    button.setAttribute('aria-expanded', 'true');
  });
  doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  return button;
}

function setup({ allowAny = true, page = PAGE, realTimers = false, stored = null, url = 'https://gemini.google.com/app/chat42', connected = true } = {}) {
  const win = new JSDOM(page, { url }).window;
  const doc = win.document;
  doc.title = 'Fix the login test - Google Gemini';
  const composer = doc.querySelector('input-area-v2');
  const input = composer.querySelector('textarea');
  const send = composer.querySelector('button');
  for (const element of [input, send]) Object.defineProperty(element, 'offsetParent', { value: composer });
  const sent = [];
  send.addEventListener('click', () => { sent.push(input.value); input.value = ''; });

  const calls = [];
  const listeners = [];
  const intervals = [];
  if (!realTimers) win.setTimeout = (fn) => { fn(); };
  const chrome = {
    runtime: {
      id: 'test',
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg, cb) => {
        calls.push(msg);
        if (typeof cb !== 'function') return;
        if (msg.type === 'awt:status') cb({ connected: typeof connected === 'function' ? connected() : connected, allowAnyCommand: allowAny });
        else cb({ ok: true, reqId: 'r' + calls.length });
      },
      lastError: undefined
    },
    storage: stored
      ? { local: { get: (d, cb) => cb(JSON.parse(JSON.stringify(stored))), set: (o) => Object.assign(stored, JSON.parse(JSON.stringify(o))) } }
      : { local: { get: (d, cb) => cb(d), set() {} } }
  };
  new Function('window', sources.prompt)(win);
  new Function('window', sources.autoCommands)(win);
  new Function('window', 'globalThis', sources.markdown)(win, win);
  new Function('window', 'document', 'chrome', 'MutationObserver', 'navigator', 'setInterval', 'clearInterval', 'Event', sources.adapter)(
    win, doc, chrome, win.MutationObserver, win.navigator,
    // tick() runs the mirror loop (600 ms) and the Agentic poll (350 ms).
    (fn, delay) => { if (delay === 600 || delay === 350) intervals.push(fn); return intervals.length; }, () => {}, win.Event
  );
  new Function('window', sources.gemini)(win);

  const tick = () => intervals.forEach((fn) => fn());
  const updates = () => calls.filter((c) => c.type === 'awt:chat.update');
  const request = (action, payload) => new Promise((resolve) => {
    const async = listeners[0]({ type: 'awt:tab.request', action, payload }, {}, resolve);
    expect(async).toBe(true);
  });
  const status = (payload) => listeners[0]({ type: 'awt:status', payload });
  return { win, doc, composer, input, send, sent, calls, tick, updates, request, status, listeners };
}

describe('desktop mirror in the Gemini tab', () => {
  it('reports the tab and mirrors the conversation as Markdown', () => {
    const page = setup();
    const state = page.calls.find((c) => c.type === 'awt:tab.state').state;
    expect(state).toMatchObject({ site: 'gemini', title: 'Fix the login test', chatId: 'chat42', agentic: false, busy: false });

    page.tick();
    const [first] = page.updates();
    expect(first).toMatchObject({ type: 'awt:chat.update', chatId: 'chat42', reset: true, busy: false });
    expect(first.messages[0]).toEqual({ id: 'u0', role: 'user', markdown: 'Why does the test fail?', files: ['log.txt'], done: true });
    expect(first.messages[1].markdown).toBe([
      '## Cause',
      '',
      'The server is not **ready** and the cookie uses `500 ms`.',
      '',
      '- Cold cache',
      '  - fails',
      '- Warm cache',
      '',
      '```powershell',
      'npm test -- --run',
      '```'
    ].join('\n'));

    // Nothing changed: nothing is sent again.
    page.tick();
    expect(page.updates()).toHaveLength(1);
  });

  it('sends only the turn that changed, and marks a streaming reply', () => {
    const page = setup();
    page.tick();
    const stop = page.doc.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    page.composer.appendChild(stop);
    const reply = page.doc.createElement('model-response');
    reply.innerHTML = '<message-content><div class="markdown"><p>Working on it</p></div></message-content>';
    page.composer.before(reply);
    page.tick();
    const streaming = page.updates().at(-1);
    expect(streaming.reset).toBe(false);
    expect(streaming.busy).toBe(true);
    expect(streaming.messages).toEqual([{ id: 'm2', role: 'model', markdown: 'Working on it', files: [], done: false }]);

    stop.remove();
    reply.querySelector('p').textContent = 'Done: the fix is in.';
    page.tick();
    expect(page.updates().at(-1).messages).toEqual([{ id: 'm2', role: 'model', markdown: 'Done: the fix is in.', files: [], done: true }]);
  });

  it('starts over when the tab moves to another chat', () => {
    const page = setup();
    page.tick();
    page.win.history.pushState({}, '', '/app/other');
    page.tick();
    expect(page.updates().at(-1)).toMatchObject({ chatId: 'other', reset: true });
  });

  it('sends a desktop message through Gemini’s composer', async () => {
    const page = setup();
    await expect(page.request('send', { text: 'Run the tests again' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['Run the tests again']);
    await expect(page.request('send', { text: '   ' })).resolves.toMatchObject({ ok: false, message: 'The message is empty.' });

    const stop = page.doc.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    page.composer.appendChild(stop);
    await expect(page.request('send', { text: 'again' })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('still answering') });
    let clicked = false;
    stop.addEventListener('click', () => { clicked = true; });
    await expect(page.request('stop')).resolves.toMatchObject({ ok: true });
    expect(clicked).toBe(true);
  });

  it('turns Agentic mode on and off from the desktop only when the bridge allows it', async () => {
    const page = setup();
    await expect(page.request('agentic', { on: true })).resolves.toMatchObject({ ok: true });
    const states = page.calls.filter((c) => c.type === 'awt:tab.state');
    expect(states.at(-1).state).toMatchObject({ agentic: true, autoSend: true });
    await expect(page.request('agentic', { on: false })).resolves.toMatchObject({ ok: true });
    expect(page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state.agentic).toBe(false);

    const locked = setup({ allowAny: false });
    await expect(locked.request('agentic', { on: true })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('start:agentic') });
  });

  it('reports the current model and lists the models with upsells marked as locked', async () => {
    const page = setup();
    fakeModelMenu(page.doc, page.win);
    expect(page.calls.find((c) => c.type === 'awt:tab.state').state.model).toBe('Auto');
    const reply = await page.request('models');
    expect(reply).toEqual({ ok: true, current: 'Auto', models: [
      { id: 'bard-mode-option-cf41', label: 'Auto', detail: 'Adapts to your needs', locked: false, selected: true },
      { id: 'bard-mode-option-a1b2', label: 'Hydrogen', detail: 'Everyday help', locked: false, selected: false },
      { id: 'bard-mode-option-upsell_MODE_CATEGORY_PRO', label: 'Deeper analysis', detail: '4 Neon', locked: true, selected: false }
    ] });
    // The menu is closed again afterwards.
    expect(page.doc.querySelector('gem-menu')).toBeNull();
  });

  it('switches models and refuses locked ones', async () => {
    const page = setup();
    fakeModelMenu(page.doc, page.win);
    await expect(page.request('model', { id: 'bard-mode-option-a1b2' })).resolves.toEqual({ ok: true, current: 'Hydrogen' });
    await expect(page.request('model', { id: 'bard-mode-option-upsell_MODE_CATEGORY_PRO' })).resolves
      .toMatchObject({ ok: false, message: 'That model needs a paid Gemini plan.' });
    expect(page.doc.querySelector('gem-menu')).toBeNull();
    await expect(page.request('model', { id: 'gone' })).resolves.toMatchObject({ ok: false });
    page.tick();
    expect(page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state.model).toBe('Hydrogen');
  });

  describe('Gemini’s images and live pages', () => {
    const MEDIA_PAGE = `
<user-query><div class="query-text"><p>Make a counter page and a picture</p></div></user-query>
<model-response><message-content><div class="markdown">
  <p>Here you go.</p>
  <div class="attachment-container generated-images"><response-element><generated-image><single-image>
    <button class="image-button"><img class="image" alt=", AI generated" src="blob:https://gemini.google.com/abc"></button>
  </single-image></generated-image></response-element></div>
  <div class="attachment-container"><response-element><immersive-entry-chip><inline-preview>
    <div class="title">Click Counter</div>
    <mat-button-toggle class="mat-button-toggle"><button>Code</button></mat-button-toggle>
    <mat-button-toggle class="mat-button-toggle mat-button-toggle-checked"><button>Preview</button></mat-button-toggle>
    <iframe src="https://x.scf.usercontent.goog/shim.html"></iframe>
  </inline-preview></immersive-entry-chip></response-element></div>
</div></message-content></model-response>
<input-area-v2><textarea></textarea><button aria-label="Send message">Send</button></input-area-v2>`;

    function mediaPage() {
      const page = setup({ page: MEDIA_PAGE, realTimers: true });
      const { win, doc } = page;
      win.crypto.subtle = require('crypto').webcrypto.subtle;
      win.TextEncoder = require('util').TextEncoder;
      // jsdom leaves event.source null for window.postMessage; Chrome sets it.
      win.postMessage = (data) => setTimeout(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win })), 0);
      const img = doc.querySelector('generated-image img');
      Object.defineProperty(img, 'naturalWidth', { value: 64 });
      Object.defineProperty(img, 'naturalHeight', { value: 32 });
      // jsdom has no canvas, so this exercises the fetch fallback.
      win.fetch = async () => ({ ok: true, blob: async () => new win.Blob([Buffer.from('fake png')], { type: 'image/png' }) });
      // Gemini's Code view: a Monaco editor appears inside the chip.
      const [codeToggle, previewToggle] = doc.querySelectorAll('mat-button-toggle');
      const chip = doc.querySelector('immersive-entry-chip');
      codeToggle.querySelector('button').addEventListener('click', () => {
        codeToggle.classList.add('mat-button-toggle-checked');
        previewToggle.classList.remove('mat-button-toggle-checked');
        const editor = doc.createElement('div');
        editor.className = 'monaco-editor';
        chip.appendChild(editor);
        win.monaco = { editor: { getEditors: () => [{ getContainerDomNode: () => editor, getModel: () => ({ getValue: () => '<!DOCTYPE html><button>+1</button>' }) }] } };
      });
      previewToggle.querySelector('button').addEventListener('click', () => {
        previewToggle.classList.add('mat-button-toggle-checked');
        codeToggle.classList.remove('mat-button-toggle-checked');
      });
      new Function('window', 'document', fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', 'pageMain.js'), 'utf8'))(win, doc);
      return { ...page, previewToggle };
    }

    const puts = (page) => page.calls.filter((c) => c.type === 'awt:media.put');
    const until = async (test) => { for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10)); };

    it('reads nothing while no desktop app is connected', async () => {
      const page = mediaPage();
      page.tick();
      await new Promise((r) => setTimeout(r, 50));
      expect(puts(page)).toEqual([]);
    });

    it('sends the generated image and the page source once a desktop app listens', async () => {
      const page = mediaPage();
      // The bridge reports a connected desktop app.
      page.status({ connected: true, desktops: 1 });
      page.tick();
      await until(() => puts(page).length === 2);
      const [image, html] = puts(page);
      expect(image).toMatchObject({ chatId: 'chat42', messageId: 'm1' });
      expect(image.items[0]).toMatchObject({ kind: 'image', type: 'image/png', title: 'AI generated', data: Buffer.from('fake png').toString('base64') });
      expect(image.items[0].name).toMatch(/^gemini-image-[0-9a-f]{10}\.png$/);
      expect(html.items[0]).toMatchObject({ kind: 'html', type: 'text/html', title: 'Click Counter', text: '<!DOCTYPE html><button>+1</button>' });
      expect(html.items[0].name).toMatch(/^click-counter-[0-9a-f]{8}\.html$/);
      // The preview is switched back.
      expect(page.previewToggle.classList.contains('mat-button-toggle-checked')).toBe(true);
      // Nothing is sent twice.
      page.tick();
      await new Promise((r) => setTimeout(r, 50));
      expect(puts(page)).toHaveLength(2);
    });
  });

  it('keeps working in a hidden tab whose timers never fire, driven by ticks', async () => {
    const page = setup();
    // A heavily throttled background tab: page timers do not fire at all.
    page.win.setTimeout = () => 0;
    Object.defineProperty(page.doc, 'hidden', { value: true, configurable: true });
    page.send.disabled = true; // Gemini enables Send a moment later.
    let reply = null;
    page.request('send', { text: 'From the app while Opera is minimized' }).then((r) => { reply = r; });
    expect(page.calls.some((c) => c.type === 'awt:ticks' && c.on === true)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(reply).toBeNull();
    page.send.disabled = false;
    const tick = () => page.listeners[0]({ type: 'awt:tick' });
    tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(reply).toMatchObject({ ok: true });
    expect(page.sent).toEqual(['From the app while Opera is minimized']);
  });

  it('runs Gemini’s own due timers and frames on a pump while the tab is hidden', async () => {
    const win = new JSDOM('<p></p>', { url: 'https://gemini.google.com/app/x' }).window;
    const frozen = [];
    // A hidden tab: native timers and frames never fire on their own.
    win.setTimeout = (fn) => { frozen.push(fn); return frozen.length; };
    win.clearTimeout = () => {};
    win.setInterval = () => 99;
    win.clearInterval = () => {};
    win.requestAnimationFrame = () => 7;
    win.cancelAnimationFrame = () => {};
    Object.defineProperty(win.document, 'visibilityState', { value: 'hidden', configurable: true });
    new Function('window', 'document', 'performance', sources.pageMain)(win, win.document, globalThis.performance);
    const ran = [];
    win.setTimeout(() => ran.push('timeout 0'), 0);
    win.setTimeout(() => ran.push('timeout later'), 60000);
    const cancelled = win.setTimeout(() => ran.push('cancelled'), 0);
    win.clearTimeout(cancelled);
    win.setInterval(() => ran.push('interval'), 1);
    win.requestAnimationFrame(() => ran.push('frame'));
    await new Promise((r) => setTimeout(r, 10));
    win.dispatchEvent(new win.MessageEvent('message', { data: { source: 'llm2shell', type: 'pump' }, source: win }));
    expect(ran.sort()).toEqual(['frame', 'interval', 'timeout 0']);
  });

  it('keeps Agentic on when a new chat moves from /app to its own address, but not on a real switch', async () => {
    const page = setup();
    page.win.history.pushState({}, '', '/u/2/app');
    await expect(page.request('agentic', { on: true })).resolves.toMatchObject({ ok: true });
    page.win.history.pushState({}, '', '/u/2/app/6f1c2d');
    page.tick();
    const state = () => page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
    expect(state()).toMatchObject({ agentic: true, autoSend: true, chatId: '6f1c2d' });
    page.win.history.pushState({}, '', '/u/2/app/0a9b8c');
    page.tick();
    expect(state()).toMatchObject({ agentic: false, autoSend: false });
  });

  it('sends a queued message on its own once Gemini has been idle twice in a row', async () => {
    const page = setup();
    const stop = page.doc.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    page.composer.appendChild(stop); // Gemini is answering
    await expect(page.request('queue', { text: 'Then add a README.' })).resolves.toEqual({ ok: true });
    page.tick();
    page.tick();
    expect(page.sent).toEqual([]);
    expect(page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state).toMatchObject({
      working: true, queued: { text: 'Then add a README.', files: [] }
    });
    stop.remove();
    page.tick();
    expect(page.sent).toEqual([]);
    page.tick();
    expect(page.sent).toEqual(['Then add a README.']);
    page.tick();
    expect(page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state.queued).toBeNull();
    await expect(page.request('unqueue')).resolves.toEqual({ ok: true });
  });

  it('stops Gemini and never runs a command from the reply it cut off', async () => {
    const page = setup();
    await page.request('agentic', { on: true });
    const stop = page.doc.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    let clicked = 0;
    stop.addEventListener('click', () => { clicked++; stop.remove(); });
    page.composer.appendChild(stop);
    const reply = page.doc.createElement('model-response');
    reply.innerHTML = '<pre><code class="language-powershell">Remove-Item -Recurse C:\\half</code></pre>';
    page.composer.before(reply);
    await expect(page.request('stop')).resolves.toMatchObject({ ok: true, stopped: ['answer'] });
    expect(clicked).toBe(1);
    // The agentic poll sees the cut-off block but must not run it.
    for (let i = 0; i < 4; i++) page.tick();
    expect(page.calls.some((c) => c.type === 'awt:run.any')).toBe(false);
    // Control: a new, complete reply after the stop still runs.
    const next = page.doc.createElement('model-response');
    next.innerHTML = '<pre><code class="language-powershell">Get-Date</code></pre>';
    page.composer.before(next);
    for (let i = 0; i < 4; i++) page.tick();
    expect(page.calls.filter((c) => c.type === 'awt:run.any').map((c) => c.command)).toEqual(['Get-Date']);
    // Stop while that command runs: its result will not be sent back.
    await expect(page.request('stop')).resolves.toMatchObject({ ok: true, stopped: ['step'] });
    await expect(page.request('stop')).resolves.toMatchObject({ ok: false, message: 'Gemini is not working on anything right now.' });
  });

  it('adopts a folder session from the desktop and names the folder in the Agentic briefing', async () => {
    const page = setup();
    await expect(page.request('session', { sessionId: 'sess-4' })).resolves.toMatchObject({ ok: false });
    const session = { id: 'sess-4', name: 'shop', type: 'local', cwd: '/home/me/shop' };
    await expect(page.request('session', { sessionId: 'sess-4', session, workspace: '/home/me/shop' }))
      .resolves.toMatchObject({ ok: true, sessionId: 'sess-4', workspace: '/home/me/shop' });
    const state = page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
    expect(state).toMatchObject({ sessionId: 'sess-4', workspace: '/home/me/shop' });
    expect(state.sessions).toContainEqual({ id: 'sess-4', name: 'shop', type: 'local', cwd: '/home/me/shop' });
    expect(page.calls.some((c) => c.type === 'awt:sessions')).toBe(true);

    const briefing = page.win.LLM2ShellAutoRunAnyPrompt({ os: 'Linux', shell: 'bash', workspace: '/home/me/shop' });
    expect(briefing).toContain('my workspace is `/home/me/shop`');
    expect(briefing).toContain('Every command starts there');
    expect(briefing).not.toContain('LLM2Shell/projects');
    expect(page.win.LLM2ShellAutoRunAnyPrompt({ os: 'Linux', shell: 'bash' })).toContain('~/LLM2Shell/projects/<project-name>');

    // Commands from this tab run in that session.
    await page.request('agentic', { on: true });
    await page.request('prompt', {});
    const sentText = page.sent.concat([page.input.value]).join('\n');
    expect(sentText).toContain('my workspace is `/home/me/shop`');

    // Switching to another session drops the workspace until it is chosen again.
    page.listeners[0]({ type: 'awt:sessions', payload: { sessions: [{ id: 'sess-1', name: 'default', type: 'local', cwd: '/home/me' }, session] } }, {}, () => {});
    await expect(page.request('session', { sessionId: 'sess-1' })).resolves.toMatchObject({ ok: true, workspace: '' });
    expect(page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state.workspace).toBe('');
  });

  it('refuses unknown requests', async () => {
    const page = setup();
    await expect(page.request('selfDestruct')).resolves.toMatchObject({ ok: false });
  });

  it('reports problems the page shows, but not errors the AI talks about', () => {
    const lastState = (page) => page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
    const fine = setup({ page: PAGE.replace('<h2>Cause</h2>', '<h2>Cause</h2><p>Something went wrong in the build.</p>') });
    expect(lastState(fine).problem).toBe('');
    expect(lastState(fine).beat).toBeGreaterThan(0);

    const broken = setup({ page: PAGE + '<div role="alert">Something went wrong. Please try again later.</div>' });
    expect(lastState(broken).problem).toBe('Gemini shows: "Something went wrong. Please try again later."');
  });

  it('reports a page with no message box after a few seconds', () => {
    vi.useFakeTimers();
    try {
      const page = setup();
      page.composer.remove();
      page.tick();
      vi.advanceTimersByTime(9000);
      page.tick();
      const state = page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
      expect(state.problem).toMatch(/message box is not on the page/);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Agentic mode saved per chat', () => {
    const KEY = 'https://gemini.google.com/app/chat42';
    const agentic = (page) => page.calls.filter((c) => c.type === 'awt:tab.state').at(-1).state.agentic;
    afterEach(() => vi.useRealTimers());

    it('stays on after the page reloads, once its earlier replies are drawn', async () => {
      const stored = {};
      const page = setup({ stored });
      await page.request('agentic', { on: true });
      expect(Object.keys(stored.agenticChats)).toEqual([KEY]);

      vi.useFakeTimers();
      const reloaded = setup({ stored });
      expect(agentic(reloaded)).toBe(false);
      // Not before the page has settled.
      vi.advanceTimersByTime(1500);
      expect(agentic(reloaded)).toBe(false);
      vi.advanceTimersByTime(4000);
      expect(agentic(reloaded)).toBe(true);
      // The reply already on the page counts as seen: nothing runs.
      reloaded.tick();
      expect(reloaded.calls.filter((c) => c.type === 'awt:run.any')).toHaveLength(0);
    });

    it('pauses while the bridge is away and comes back with it', async () => {
      const stored = {};
      const page = setup({ stored });
      await page.request('agentic', { on: true });
      page.status({ connected: false });
      expect(agentic(page)).toBe(false);
      expect(stored.agenticChats[KEY]).toBeTruthy();
      vi.useFakeTimers();
      page.status({ connected: true, allowAnyCommand: true });
      vi.advanceTimersByTime(5000);
      expect(agentic(page)).toBe(true);
    });

    it('forgets it when you turn it off, and leaves other chats alone', async () => {
      const stored = {};
      const page = setup({ stored });
      await page.request('agentic', { on: true });
      await page.request('agentic', { on: false });
      expect(stored.agenticChats[KEY]).toBeUndefined();

      vi.useFakeTimers();
      const other = setup({ stored, url: 'https://gemini.google.com/app/other' });
      vi.advanceTimersByTime(6000);
      expect(agentic(other)).toBe(false);
    });
  });
});
