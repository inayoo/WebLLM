const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '../browser/background.js'), 'utf8');

function coldWorker(stored = { bridgeToken: 'fixture' }, env = {}) {
  const messages = [];
  const timers = new Set();
  const sockets = [];
  const handlers = [];

  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;

    constructor() {
      this.readyState = Socket.CONNECTING;
      sockets.push(this);
    }

    send(data) {
      messages.push(JSON.parse(data));
    }

    open() {
      this.readyState = Socket.OPEN;
      this.onopen();
    }

    receive(message) {
      this.onmessage({ data: JSON.stringify(message) });
    }

    close() {
      this.closed = true;
    }
  }

  const tabMessages = [];
  const removed = [];
  const updates = [];
  const created = [];
  const woken = [];
  const pings = [];
  const windowsMade = [];
  const windowUpdates = [];
  const tabUpdated = [];
  let windowLeft = 100;
  let openTabs = [];
  let startPage = '';
  let refuseUpdate = '';
  const tabUrls = new Map();
  const removedTabs = [];
  const activatedListeners = [];
  const chrome = {
    runtime: {
      lastError: null,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener: (listener) => handlers.push(listener) },
      getPlatformInfo: (callback) => { pings.push(1); callback({}); }
    },
    storage: { local: {
      get: (_, callback) => callback({ ...stored }),
      set: (values, callback) => { Object.assign(stored, values); if (callback) callback(); }
    } },
    tabs: {
      query: (q, callback) => callback(q && q.windowId ? [...tabUrls].map(([id, url]) => ({ id, url })) : openTabs),
      get: (id, callback) => callback(tabUrls.has(id) ? { id, url: tabUrls.get(id) } : undefined),
      onRemoved: { addListener: (listener) => removed.push(listener) },
      onActivated: { addListener: (listener) => { activatedListeners.push(listener); woken.push(() => listener({ tabId: 1 })); } },
      onUpdated: { addListener: (listener) => { tabUpdated.push(listener); woken.push(() => listener(1, { status: 'complete' })); } },
      sendMessage: (tabId, message, callback) => {
        tabMessages.push({ tabId, message });
        if (callback) callback({ ok: true, echo: message.action });
        return { catch() {} };
      },
      create: (options, callback) => { created.push(options.url); if (options.windowId) tabUrls.set(99, options.url); callback({ id: 99, ...options }); },
      update: (tabId, options, callback) => {
        updates.push({ tabId, options });
        if (refuseUpdate && options.url) { chrome.runtime.lastError = { message: refuseUpdate }; callback(undefined); chrome.runtime.lastError = null; return; }
        if (options.url && tabUrls.has(tabId)) tabUrls.set(tabId, options.url);
        callback({ id: tabId, windowId: 3 });
      },
      remove: (tabId, callback) => { removedTabs.push(tabId); tabUrls.delete(tabId); callback(); }
    },
    windows: {
      update: (windowId, options, callback) => { windowUpdates.push({ windowId, options }); callback(); },
      create: (options, callback) => {
        windowsMade.push(options);
        // Opera GX: its start page in front, the page asked for in a second tab.
        const tab = { id: 55, url: startPage || options.url };
        tabUrls.set(55, tab.url);
        if (startPage) tabUrls.set(56, options.url);
        callback({ id: 3, tabs: [tab] });
      },
      get: (windowId, callback) => callback({ id: windowId, left: windowLeft }),
      onRemoved: { addListener() {} },
      onFocusChanged: { addListener: (listener) => woken.push(() => listener(1)) }
    }
  };
  chrome.runtime.getURL = (p) => 'chrome-extension://abc/' + p;
  chrome.runtime.id = 'abc';
  const intervals = [];
  new Function('chrome', 'WebSocket', 'setTimeout', 'clearTimeout', 'navigator', 'setInterval', source)(
    chrome, Socket,
    (callback) => { timers.add(callback); return callback; },
    (callback) => timers.delete(callback),
    { userAgent: env.userAgent || 'Mozilla/5.0 Chrome/140.0.7339.80 Safari/537.36' },
    // Real intervals, also recorded so a test can run one at once.
    (callback, ms) => { intervals.push({ callback, ms }); const id = setInterval(callback, ms); if (id.unref) id.unref(); return id; }
  );

  const flush = () => { for (const timer of [...timers]) { timers.delete(timer); timer(); } };
  return { windowsMade, windowUpdates, removedTabs, tabUrls, activate: (info) => activatedListeners.forEach((l) => l(info)), setStartPage: (u) => { startPage = u; }, refuseUpdates: (m) => { refuseUpdate = m; }, setWindowLeft: (x) => { windowLeft = x; }, setOpenTabs: (t) => { openTabs = t; }, pageUpdated: (url) => tabUpdated.forEach((l) => l(2, { url }, { id: 2, url })),
    messages, timers, sockets, stored, request: handlers[0], intervals, tabMessages, updates, created, removeTab: (id) => removed.forEach((l) => l(id)), wake: (i) => woken[i](), pings, flush };
}

async function connectedWorker(env) {
  const worker = coldWorker(undefined, env);
  worker.request({ type: 'awt:status', waitForBridge: true }, {}, () => {});
  await Promise.resolve();
  const [socket] = worker.sockets;
  socket.open();
  socket.receive({ type: 'hello.ok', allowAnyCommand: true });
  return { ...worker, socket };
}

describe('bridge token from the toolbar popup', () => {
  const status = (worker) => new Promise((resolve) => worker.request({ type: 'awt:status' }, {}, resolve));
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('says why it is not connected: no token, token rejected, or bridge not running', async () => {
    const worker = coldWorker({});
    expect(await status(worker)).toMatchObject({ connected: false, reason: 'no-token' });
    // With no token the socket asks to pair; outside the app's pairing window
    // the bridge says no and closes it.
    const [pairing] = worker.sockets;
    pairing.open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'pair', client: 'extension' });
    pairing.receive({ type: 'pair.denied' });
    expect(worker.stored).toEqual({});

    // Saving only the token keeps the bridge URL and connects with it.
    const saved = await new Promise((resolve) => worker.request({ type: 'awt:setConfig', token: '  fake-token-abc123  ' }, {}, resolve));
    expect(saved).toEqual({ ok: true });
    expect(worker.stored).toEqual({ bridgeToken: 'fake-token-abc123' });
    await settle();
    const socket = worker.sockets.at(-1);
    expect(socket).not.toBe(pairing);
    expect(await status(worker)).toMatchObject({ connected: false, reason: 'offline' });
    socket.open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'hello', token: 'fake-token-abc123' });
    socket.receive({ type: 'auth.error', message: 'invalid token' });
    expect(await status(worker)).toMatchObject({ connected: false, reason: 'auth' });

    await new Promise((resolve) => worker.request({ type: 'awt:setConfig', token: 'good-token' }, {}, resolve));
    await settle();
    const next = worker.sockets.at(-1);
    expect(next).not.toBe(socket);
    next.open();
    next.receive({ type: 'hello.ok', allowAnyCommand: true, desktops: 1 });
    expect(await status(worker)).toEqual({ connected: true, allowAnyCommand: true, desktops: 1, reason: 'connected' });
  });

  it('pairs with the desktop app: saves the token it is given and signs in on the same socket', async () => {
    const worker = coldWorker({});
    await status(worker);
    const [socket] = worker.sockets;
    socket.open();
    expect(worker.messages).toEqual([expect.objectContaining({ type: 'pair' })]);
    socket.receive({ type: 'pair.ok', token: 'fake-token-paired' });
    expect(worker.stored).toEqual({ bridgeToken: 'fake-token-paired' });
    expect(worker.messages.at(-1)).toMatchObject({ type: 'hello', token: 'fake-token-paired', client: 'extension' });
    socket.receive({ type: 'hello.ok', allowAnyCommand: false, desktops: 1 });
    expect(await status(worker)).toMatchObject({ connected: true, reason: 'connected' });

    // A rejected token makes the next connection pair again.
    socket.receive({ type: 'auth.error' });
    socket.readyState = 3;
    await status(worker);
    const again = worker.sockets.at(-1);
    expect(again).not.toBe(socket);
    again.open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'pair' });
  });

  it('finds the bridge on another port when 8765 is taken, and remembers it', async () => {
    const worker = coldWorker({ bridgeToken: 'fake-token-port' });
    await status(worker);
    // Port 8765: something else answers there and the socket never opens.
    const first = worker.sockets[0];
    first.readyState = 3;
    first.onclose();
    worker.flush(); // the next port is tried at once (250 ms), not after 3 s
    await settle();
    const second = worker.sockets.at(-1);
    expect(second).not.toBe(first);
    expect(second.bridgePort).toBe(8766);
    second.open();
    second.receive({ type: 'hello.ok', allowAnyCommand: false, desktops: 1 });
    expect(worker.stored.bridgePort).toBe(8766);
    expect(await status(worker)).toMatchObject({ connected: true });
  });

  it('keeps a custom bridge address from the options page', async () => {
    const worker = coldWorker({ bridgeToken: 'fake-token-custom', bridgeUrl: 'ws://127.0.0.1:9999' });
    await status(worker);
    worker.sockets[0].readyState = 3;
    worker.sockets[0].onclose();
    worker.flush();
    await settle();
    expect(worker.sockets.at(-1).bridgePort).toBe(0);
  });

  it('refuses an empty token', async () => {
    const worker = coldWorker({ bridgeToken: 'kept' });
    const reply = await new Promise((resolve) => worker.request({ type: 'awt:setConfig', token: '   ' }, {}, resolve));
    expect(reply).toEqual({ ok: false, message: 'Paste the bridge token first.' });
    expect(worker.stored).toEqual({ bridgeToken: 'kept' });
  });
});

describe('reconnecting when the desktop app opens', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('stays awake and keeps trying while the app is closed, then rests once connected', async () => {
    const worker = coldWorker();
    // The worker starts with a keep-awake beat and nothing else.
    expect(worker.timers.size).toBe(1);
    const beat = [...worker.timers][0];
    worker.timers.delete(beat);
    beat();
    await settle();
    // It counts as activity for the browser, tries the bridge, and beats again.
    expect(worker.pings).toHaveLength(1);
    expect(worker.sockets).toHaveLength(1);
    expect(worker.timers.size).toBe(1);
    // Connected: the next beat does nothing and schedules no more.
    worker.sockets[0].open();
    worker.sockets[0].receive({ type: 'hello.ok' });
    const next = [...worker.timers][0];
    worker.timers.delete(next);
    next();
    expect(worker.pings).toHaveLength(1);
    expect(worker.timers.size).toBe(0);
  });

  it('tries the bridge at once on tab or window activity, not on the next timer', async () => {
    const worker = coldWorker();
    // A tab switch wakes the sleeping worker: it connects right away.
    worker.wake(0);
    await settle();
    expect(worker.sockets).toHaveLength(1);
    // The bridge is not up yet: the socket closes and a retry is scheduled.
    const first = worker.sockets[0];
    first.readyState = 3;
    first.onclose();
    // A page finishing loading tries again now instead of waiting.
    worker.wake(1);
    await settle();
    expect(worker.sockets).toHaveLength(2);
    // While that attempt is under way, focusing the window does not stack another.
    worker.wake(2);
    await settle();
    expect(worker.sockets).toHaveLength(2);
    // Once connected, activity does nothing.
    worker.sockets[1].open();
    worker.sockets[1].receive({ type: 'hello.ok', allowAnyCommand: true });
    worker.wake(0);
    await settle();
    expect(worker.sockets).toHaveLength(2);
  });
});

describe('auto-run bridge preparation', () => {
  it('wakes a cold worker socket and reports readiness only after authentication', async () => {
    const worker = coldWorker();
    const replies = [];
    const wait = worker.request({ type: 'awt:status', waitForBridge: true }, {}, (reply) => replies.push(reply));
    expect(wait).toBe(true);
    await Promise.resolve();
    const [socket] = worker.sockets;
    socket.open();
    expect(worker.messages.map(({ type }) => type)).toEqual(['hello']);
    expect(replies).toEqual([]);

    worker.request({ type: 'awt:run.auto', command: 'uname' }, {}, (reply) => replies.push(reply));
    expect(replies).toEqual([{ ok: false }]);
    socket.receive({ type: 'hello.ok' });
    expect(replies).toEqual([{ ok: false }, { connected: true, allowAnyCommand: false, desktops: 0 }]);
    expect(worker.messages.map(({ type }) => type)).toEqual(['hello']);
  });

  it('times out once and leaves no automatic command to replay on reconnect', async () => {
    const worker = coldWorker();
    const replies = [];
    worker.request({ type: 'awt:status', waitForBridge: true }, {}, (reply) => replies.push(reply));
    await Promise.resolve();
    // The readiness timeout is the newest timer (the keep-awake beat is older).
    const timeout = [...worker.timers].at(-1);
    timeout();
    const [socket] = worker.sockets;
    socket.open();
    socket.receive({ type: 'hello.ok' });
    expect(replies).toEqual([{ connected: false, allowAnyCommand: false, desktops: 0 }]);
    expect(worker.messages.map(({ type }) => type)).toEqual(['hello']);
  });

  it('reports the bridge Auto-run any capability and forwards run.any without queueing', async () => {
    const worker = coldWorker();
    const replies = [];
    worker.request({ type: 'awt:status', waitForBridge: true }, {}, (reply) => replies.push(reply));
    await Promise.resolve();
    const [socket] = worker.sockets;
    socket.open();
    socket.receive({ type: 'hello.ok', allowAnyCommand: true });
    expect(replies).toEqual([{ connected: true, allowAnyCommand: true, desktops: 0 }]);

    worker.request({ type: 'awt:run.any', command: 'rm -rf build' }, { tab: { id: 7 } }, (reply) => replies.push(reply));
    expect(replies[1].ok).toBe(true);
    expect(worker.messages.at(-1)).toMatchObject({ type: 'run.any', command: 'rm -rf build' });

    socket.readyState = 3;
    worker.request({ type: 'awt:run.any', command: 'date' }, { tab: { id: 7 } }, (reply) => replies.push(reply));
    expect(replies[2]).toMatchObject({ ok: false, queued: false });
    socket.readyState = 1;
    socket.receive({ type: 'hello.ok', allowAnyCommand: false });
    expect(worker.messages.filter(({ type }) => type === 'run.any')).toHaveLength(1);
  });
});

describe('ticks for hidden tabs', () => {
  const ticks = (worker, tabId) => worker.tabMessages.filter((m) => m.tabId === tabId && m.message.type === 'awt:tick').length;
  const sleep = (ms) => new Promise((r) => globalThis.setTimeout(r, ms));

  it('ticks a hidden tab that asks, keeps it from being discarded, and stops when told', async () => {
    const worker = await connectedWorker();
    worker.request({ type: 'awt:ticks', on: true }, { tab: { id: 6 } }, () => {});
    expect(worker.updates.at(-1)).toEqual({ tabId: 6, options: { autoDiscardable: false } });
    await sleep(700);
    expect(ticks(worker, 6)).toBeGreaterThanOrEqual(2);

    worker.request({ type: 'awt:ticks', on: false }, { tab: { id: 6 } }, () => {});
    expect(worker.updates.at(-1)).toEqual({ tabId: 6, options: { autoDiscardable: true } });
    const stopped = ticks(worker, 6);
    await sleep(400);
    expect(ticks(worker, 6)).toBe(stopped);
  });

  it('stops ticking a tab that was closed', async () => {
    const worker = await connectedWorker();
    worker.request({ type: 'awt:ticks', on: true }, { tab: { id: 8 } }, () => {});
    worker.removeTab(8);
    const before = ticks(worker, 8);
    await sleep(400);
    expect(ticks(worker, 8)).toBe(before);
  });
});

describe('desktop app relay', () => {
  it('introduces itself as the extension and tags runs with their tab', async () => {
    const worker = await connectedWorker();
    expect(worker.messages[0]).toMatchObject({ type: 'hello', client: 'extension', browser: expect.any(String) });
    worker.request({ type: 'awt:run', command: 'dir' }, { tab: { id: 12 } }, () => {});
    expect(worker.messages.at(-1)).toMatchObject({ type: 'run', command: 'dir', tabId: 12 });
  });

  it('reports Gemini tabs to the bridge and drops closed ones', async () => {
    const worker = await connectedWorker();
    worker.request({ type: 'awt:tab.state', state: { title: 'Plan', busy: false } }, { tab: { id: 4 } }, () => {});
    worker.request({ type: 'awt:tab.state', state: { title: 'Debug', busy: true } }, { tab: { id: 5 } }, () => {});
    worker.flush();
    expect(worker.messages.at(-1)).toEqual({ type: 'tabs.state', tabs: [
      { title: 'Plan', busy: false, tabId: 4 },
      { title: 'Debug', busy: true, tabId: 5 }
    ] });
    worker.removeTab(4);
    worker.flush();
    expect(worker.messages.at(-1).tabs.map((tab) => tab.tabId)).toEqual([5]);

    worker.request({ type: 'awt:chat.update', chatId: 'c1', reset: true, messages: [{ id: 'u0' }] }, { tab: { id: 5 } }, () => {});
    expect(worker.messages.at(-1)).toEqual({ type: 'chat.update', tabId: 5, chatId: 'c1', reset: true, busy: false, messages: [{ id: 'u0' }] });
  });

  it('inside the WebLLM app, looks for closed tabs itself (Electron reports none)', async () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WebLLM/0.3.20 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36';
    const worker = await connectedWorker({ userAgent: ua });
    expect(worker.sockets[0].sent || worker.messages.find((m) => m.type === 'hello')).toMatchObject({ browser: 'WebLLM' });
    worker.tabUrls.set(4, 'https://chat.deepseek.com/');
    worker.tabUrls.set(5, 'https://chat.deepseek.com/');
    worker.request({ type: 'awt:tab.state', state: { title: 'Plan' } }, { tab: { id: 4 } }, () => {});
    worker.request({ type: 'awt:tab.state', state: { title: 'Debug' } }, { tab: { id: 5 } }, () => {});
    worker.flush();
    const check = worker.intervals.find((i) => i.ms === 3000);
    check.callback();
    worker.flush();
    expect(worker.messages.at(-1).tabs.map((tab) => tab.tabId)).toEqual([4, 5]);
    worker.tabUrls.delete(4);
    check.callback();
    worker.flush();
    expect(worker.messages.at(-1).tabs.map((tab) => tab.tabId)).toEqual([5]);

    // In other browsers the closed-tab event does it; no check runs.
    expect((await connectedWorker()).intervals.some((i) => i.ms === 3000)).toBe(false);
  });

  it('forwards desktop requests to the tab and relays the answer', async () => {
    const worker = await connectedWorker();
    worker.request({ type: 'awt:tab.state', state: { title: 'Plan' } }, { tab: { id: 4 } }, () => {});
    worker.socket.receive({ type: 'tab.request', relayId: 'r1', tabId: 4, action: 'send', payload: { text: 'hi' } });
    expect(worker.tabMessages).toEqual([{ tabId: 4, message: { type: 'awt:tab.request', action: 'send', payload: { text: 'hi' } } }]);
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'r1', ok: true, echo: 'send' });

    worker.socket.receive({ type: 'tab.request', relayId: 'r2', tabId: 4, action: 'focus' });
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'r2', ok: true });

    worker.socket.receive({ type: 'tab.request', relayId: 'r3', tabId: 8, action: 'send' });
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'r3', ok: false, message: 'That chat’s tab is no longer open.' });

    worker.socket.receive({ type: 'browser.request', relayId: 'r4', action: 'newTab' });
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'r4', ok: true, tabId: 99 });
    worker.socket.receive({ type: 'browser.request', relayId: 'r5', action: 'newTab', payload: { site: 'chatgpt' } });
    worker.socket.receive({ type: 'browser.request', relayId: 'r6', action: 'newTab', payload: { site: 'elsewhere' } });
    expect(worker.created).toEqual(['https://gemini.google.com/app', 'https://chatgpt.com/', 'https://gemini.google.com/app']);
  });
});

describe('the WebLLM browser', () => {
  const MARK_URL = 'http://127.0.0.1:8765/webllm-browser#webllmmark0123456';

  it('keeps the mark from its setup page and says it in its hello', async () => {
    const worker = coldWorker();
    worker.pageUpdated('https://example.com/#webllmmark0123456');
    worker.pageUpdated('http://127.0.0.1:8765/elsewhere#webllmmark0123456');
    expect(worker.stored.webllmBrowserMark).toBeUndefined();
    worker.pageUpdated(MARK_URL);
    expect(worker.stored.webllmBrowserMark).toBe('webllmmark0123456');

    const later = coldWorker({ bridgeToken: 'fixture', webllmBrowserMark: 'webllmmark0123456' });
    later.request({ type: 'awt:status', waitForBridge: true }, {}, () => {});
    await Promise.resolve();
    later.sockets[0].open();
    expect(later.messages[0]).toMatchObject({ type: 'hello', client: 'extension', mark: 'webllmmark0123456' });

    // A browser without the mark says nothing about it.
    const plain = await connectedWorker();
    expect(plain.messages[0].mark).toBeUndefined();
  });

  it('says hello again once it finds the page, so the app learns which browser it is', async () => {
    const worker = await connectedWorker();
    worker.pageUpdated(MARK_URL);
    expect(worker.socket.closed).toBe(true);
  });

  it('opens a hidden chat as a minimized window, loads the chat when asked, and only in its own windows', async () => {
    const worker = await connectedWorker();
    worker.socket.receive({ type: 'browser.request', relayId: 'h1', action: 'newTab', payload: { site: 'deepseek', hidden: true } });
    expect(worker.windowsMade).toHaveLength(1);
    expect(worker.windowsMade[0]).toMatchObject({ focused: false, state: 'minimized' });
    expect(worker.windowsMade[0].url).toMatch(/^chrome-extension:\/\/abc\/hold\.html#[a-z0-9]{8,}$/);
    const reply = worker.messages.at(-1);
    expect(reply).toMatchObject({ type: 'relay.reply', relayId: 'h1', ok: true, tabId: 55, windowId: 3 });
    expect(reply.marker).toBe('WebLLM-hold-' + worker.windowsMade[0].url.split('#')[1]);

    worker.socket.receive({ type: 'browser.request', relayId: 'h2', action: 'load', payload: { tabId: 55, site: 'deepseek' } });
    expect(worker.updates.at(-1)).toEqual({ tabId: 55, options: { url: 'https://chat.deepseek.com/' } });
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'h2', ok: true, tabId: 55 });
    // Not twice, and never a tab it did not open.
    worker.socket.receive({ type: 'browser.request', relayId: 'h3', action: 'load', payload: { tabId: 55, site: 'gemini' } });
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'h3', ok: false });
    worker.socket.receive({ type: 'browser.request', relayId: 'h4', action: 'load', payload: { tabId: 4, site: 'gemini' } });
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'h4', ok: false });
    expect(worker.updates).toHaveLength(1);
  });

  it('brings a chat window that is off the screen back onto it when the app opens the chat', async () => {
    const worker = coldWorker({ bridgeToken: 'fixture', webllmBrowserMark: 'webllmmark0123456' });
    worker.request({ type: 'awt:status', waitForBridge: true }, {}, () => {});
    await Promise.resolve();
    const socket = worker.sockets[0];
    socket.open();
    socket.receive({ type: 'hello.ok', allowAnyCommand: true });
    worker.request({ type: 'awt:tab.state', state: { title: 'Plan' } }, { tab: { id: 4 } }, () => {});

    worker.setWindowLeft(-7400);
    socket.receive({ type: 'tab.request', relayId: 'f1', tabId: 4, action: 'focus' });
    expect(worker.windowUpdates.at(-1)).toEqual({ windowId: 3, options: { left: 80, top: 60, width: 1200, height: 860, state: 'normal', focused: true } });
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'f1', ok: true });

    // On the screen already: only focused, where it is.
    worker.setWindowLeft(300);
    socket.receive({ type: 'tab.request', relayId: 'f2', tabId: 4, action: 'focus' });
    expect(worker.windowUpdates.at(-1)).toEqual({ windowId: 3, options: { state: 'normal', focused: true } });
  });

  it('keeps the hold page in front when the browser puts its start page there (Opera GX)', async () => {
    const worker = await connectedWorker();
    worker.setStartPage('https://gxcorner.games/');
    worker.socket.receive({ type: 'browser.request', relayId: 'o1', action: 'newTab', payload: { site: 'deepseek', hidden: true } });
    const hold = worker.windowsMade[0].url;
    // The hold page's own tab, brought to the front; the start page is left alone.
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'o1', ok: true, tabId: 56, windowId: 3, marker: 'WebLLM-hold-' + hold.split('#')[1] });
    expect(worker.updates).toEqual([{ tabId: 56, options: { active: true } }]);
    expect(worker.removedTabs).toEqual([]);
    expect(worker.created).toEqual([]);
    // Opera brings its start page forward again: the hold tab goes back in front.
    worker.activate({ tabId: 55, windowId: 3 });
    expect(worker.updates.at(-1)).toEqual({ tabId: 56, options: { active: true } });
    const count = worker.updates.length;
    worker.activate({ tabId: 56, windowId: 3 });
    worker.activate({ tabId: 7, windowId: 8 });
    expect(worker.updates).toHaveLength(count);

    worker.socket.receive({ type: 'browser.request', relayId: 'o2', action: 'load', payload: { tabId: 56, site: 'deepseek' } });
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'o2', ok: true, tabId: 56 });
    expect(worker.tabUrls.get(56)).toBe('https://chat.deepseek.com/');
  });

  it('opens the hold page itself when it never shows up in the new window', async () => {
    const worker = await connectedWorker();
    worker.setStartPage('https://gxcorner.games/');
    worker.tabUrls.clear();
    const realSet = worker.tabUrls.set.bind(worker.tabUrls);
    worker.tabUrls.set = (id, url) => (id === 56 ? worker.tabUrls : realSet(id, url));
    worker.socket.receive({ type: 'browser.request', relayId: 'n1', action: 'newTab', payload: { site: 'gemini', hidden: true } });
    for (let i = 0; i < 30; i++) worker.flush();
    const hold = worker.windowsMade[0].url;
    expect(worker.created).toEqual([hold]);
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'n1', ok: true, tabId: 99 });
  });

  it('lets the hold page go to the chat itself when the browser will not navigate it, and says why if that fails too', async () => {
    const worker = await connectedWorker();
    worker.socket.receive({ type: 'browser.request', relayId: 'g1', action: 'newTab', payload: { site: 'gemini', hidden: true } });
    const hold = worker.windowsMade[0].url;
    worker.refuseUpdates('Tabs cannot be edited right now.');
    worker.socket.receive({ type: 'browser.request', relayId: 'g2', action: 'load', payload: { tabId: 55, site: 'gemini' } });
    // Only its own hold page may ask.
    const ask = (sender) => new Promise((resolve) => worker.request({ type: 'awt:hold.next' }, sender, resolve));
    expect(await ask({ id: 'other', tab: { id: 55 }, url: hold })).toEqual({ url: '' });
    expect(await ask({ id: 'abc', tab: { id: 55 }, url: 'https://evil.example/' })).toEqual({ url: '' });
    expect(await ask({ id: 'abc', tab: { id: 55 }, url: hold })).toEqual({ url: 'https://gemini.google.com/app' });
    worker.tabUrls.set(55, 'https://gemini.google.com/app');
    worker.flush();
    expect(worker.messages.at(-1)).toEqual({ type: 'relay.reply', relayId: 'g2', ok: true, tabId: 55 });

    // Neither way: the browser's reason reaches the app.
    worker.socket.receive({ type: 'browser.request', relayId: 'g3', action: 'newTab', payload: { site: 'claude', hidden: true } });
    worker.socket.receive({ type: 'browser.request', relayId: 'g4', action: 'load', payload: { tabId: 55, site: 'claude' } });
    for (let i = 0; i < 25; i++) worker.flush();
    expect(worker.messages.at(-1)).toMatchObject({ relayId: 'g4', ok: false, message: 'Could not open Claude in its window (Tabs cannot be edited right now.).' });
  });
});
