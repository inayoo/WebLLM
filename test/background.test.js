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
  }

  const tabMessages = [];
  const removed = [];
  const updates = [];
  const created = [];
  const woken = [];
  const pings = [];
  const intervals = [];
  const stores = []; // storage.onChanged
  const tabUrls = new Map(); // open tabs, for tabs.get
  const chrome = {
    runtime: {
      lastError: null,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener: (listener) => handlers.push(listener) },
      getPlatformInfo: (callback) => { pings.push(1); callback({}); }
    },
    storage: { onChanged: { addListener: (listener) => stores.push(listener) }, local: {
      get: (_, callback) => callback({ ...stored }),
      set: (values, callback) => { Object.assign(stored, values); if (callback) callback(); }
    } },
    tabs: {
      query: (_, callback) => callback([]),
      get: (id, callback) => callback(tabUrls.has(id) ? { id, url: tabUrls.get(id) } : undefined),
      onRemoved: { addListener: (listener) => removed.push(listener) },
      onActivated: { addListener: (listener) => woken.push(() => listener({ tabId: 1 })) },
      onUpdated: { addListener: (listener) => woken.push(() => listener(1, { status: 'complete' })) },
      sendMessage: (tabId, message, callback) => {
        tabMessages.push({ tabId, message });
        if (callback) callback({ ok: true, echo: message.action });
        return { catch() {} };
      },
      create: (options, callback) => { created.push(options.url); callback({ id: 99, ...options }); },
      update: (tabId, options, callback) => { updates.push({ tabId, options }); callback({ id: tabId, windowId: 3 }); },
      remove: (tabId, callback) => callback()
    },
    windows: { update: (windowId, options, callback) => callback(), onFocusChanged: { addListener: (listener) => woken.push(() => listener(1)) } }
  };
  new Function('chrome', 'WebSocket', 'setTimeout', 'clearTimeout', 'navigator', 'setInterval', source)(
    chrome, Socket,
    (callback) => { timers.add(callback); return callback; },
    (callback) => timers.delete(callback),
    { userAgent: env.userAgent || 'Mozilla/5.0 Chrome/140.0.7339.80 Safari/537.36' },
    // Real intervals, also recorded so a test can run one at once.
    (callback, ms) => { intervals.push({ callback, ms }); const id = setInterval(callback, ms); if (id.unref) id.unref(); return id; }
  );

  const flush = () => { for (const timer of [...timers]) { timers.delete(timer); timer(); } };
  return { messages, timers, sockets, stored, request: handlers[0], intervals, tabUrls, tabMessages, updates, created, removeTab: (id) => removed.forEach((l) => l(id)), wake: (i) => woken[i](), pings, flush,
    changed: (values) => { Object.assign(stored, values); stores.forEach((l) => l(Object.fromEntries(Object.entries(values).map(([k, newValue]) => [k, { newValue }])), 'local')); } };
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

  it('still signs in on its own port when another WebLLM on 8765 refuses the token', async () => {
    const worker = coldWorker({ bridgeToken: 'fake-token-own' });
    await status(worker);
    const drop = async (socket) => { socket.readyState = 3; socket.onclose(); worker.flush(); await settle(); };
    const last = () => worker.sockets.at(-1);
    last().open();
    last().receive({ type: 'auth.error', message: 'invalid token' });
    await drop(last());
    // Same port again: it asks to pair, and is told no.
    last().open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'pair' });
    last().receive({ type: 'pair.denied' });
    await drop(last());
    // The next port is this app's own bridge: it gets the token.
    last().open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'hello', token: 'fake-token-own' });
    last().receive({ type: 'hello.ok', allowAnyCommand: true, desktops: 1 });
    expect(await status(worker)).toMatchObject({ connected: true });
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

  it('leaves another WebLLM’s bridge when the app says which one is its own', async () => {
    const worker = coldWorker({});
    await status(worker);
    const [other] = worker.sockets;
    other.close = () => { other.readyState = 3; other.onclose(); };
    other.open();
    other.receive({ type: 'pair.ok', token: 'fake-token-other' });
    other.receive({ type: 'hello.ok', allowAnyCommand: true, desktops: 1 });
    worker.changed({ bridgePort: 8765 }); // what it remembered itself
    expect(other.readyState).toBe(1);
    worker.changed({ bridgeToken: 'fake-token-mine', bridgePort: 8766 });
    expect(other.readyState).toBe(3);
    worker.flush();
    await settle();
    const mine = worker.sockets.at(-1);
    expect(mine.bridgePort).toBe(8766);
    mine.open();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'hello', token: 'fake-token-mine' });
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
    expect(worker.messages.at(-1)).toEqual({ type: 'chat.update', tabId: 5, chatId: 'c1', whole: false, reset: true, busy: false, messages: [{ id: 'u0' }] });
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
