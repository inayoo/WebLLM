const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createBridgeServer } = require('../bridge/server');
const SessionStore = require('../src/bridge/sessionStore');
const MediaStore = require('../src/bridge/mediaStore');
const { BridgeClient } = require('../desktop/bridgeClient');

const TOKEN = 'relay-token';

// A test client that records every message and can wait for one.
async function connect(port, hello) {
  const ws = new WebSocket('ws://127.0.0.1:' + port);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
  });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const client = {
    ws,
    inbox,
    send: (msg) => ws.send(JSON.stringify(msg)),
    next: (match, ms = 15000) => {
      const found = inbox.find(match);
      if (found) { inbox.splice(inbox.indexOf(found), 1); return Promise.resolve(found); }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), ms);
        waiters.push({ match: (m) => { if (!match(m)) return false; clearTimeout(timer); inbox.splice(inbox.indexOf(m), 1); return true; }, resolve });
      });
    },
    close: () => ws.close()
  };
  client.send({ type: 'hello', token: TOKEN, ...hello });
  client.hello = await client.next((m) => m.type === 'hello.ok');
  return client;
}

describe('bridge relay between the desktop app and browser tabs', () => {
  let bridge;
  let mediaRoot;

  beforeEach(async () => {
    mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-relay-'));
    bridge = await createBridgeServer({
      host: '127.0.0.1', port: 0, token: TOKEN, allowAnyCommand: true,
      sessions: new SessionStore({ cwd: process.cwd() }),
      media: new MediaStore({ root: mediaRoot })
    });
  });

  afterEach(async () => { await bridge.close(); });

  it('pairs a browser extension only while the desktop app asks, and tells the app it connected', async () => {
    // A raw socket that can pair, from a given Origin.
    const raw = async (origin) => {
      const ws = new WebSocket('ws://127.0.0.1:' + bridge.port, origin ? { origin } : {});
      const inbox = [];
      let closed = false;
      ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
      ws.on('close', () => { closed = true; });
      await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      const wait = async (test) => { for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10)); };
      return { ws, inbox, wait, closed: () => closed, send: (m) => ws.send(JSON.stringify(m)) };
    };
    const EXT = 'chrome-extension://abcdefghijklmnop';

    const early = await raw(EXT);
    early.send({ type: 'pair', client: 'extension' });
    await early.wait(() => early.closed());
    expect(early.inbox).toEqual([expect.objectContaining({ type: 'pair.denied' })]);

    const desktop = await connect(bridge.port, { client: 'desktop' });
    expect(desktop.hello.extensions).toEqual([]);
    desktop.send({ type: 'pair.start', seconds: 60, reqId: 'p1' });
    await expect(desktop.next((m) => m.type === 'pair.state')).resolves.toMatchObject({ open: true });

    // A local script without an extension origin still cannot pair.
    const script = await raw('');
    script.send({ type: 'pair' });
    await script.wait(() => script.closed());
    expect(script.inbox[0]).toMatchObject({ type: 'pair.denied' });

    const ext = await raw(EXT);
    ext.send({ type: 'pair', client: 'extension' });
    await ext.wait(() => ext.inbox.length);
    expect(ext.inbox[0]).toEqual({ type: 'pair.ok', token: TOKEN });
    ext.send({ type: 'hello', token: TOKEN, client: 'extension', browser: 'Opera GX' });
    await ext.wait(() => ext.inbox.some((m) => m.type === 'hello.ok'));
    await expect(desktop.next((m) => m.type === 'extensions')).resolves.toMatchObject({ extensions: [{ browser: 'Opera GX' }] });

    ext.ws.close();
    await expect(desktop.next((m) => m.type === 'extensions')).resolves.toMatchObject({ extensions: [] });
    desktop.send({ type: 'pair.stop', reqId: 'p2' });
    await expect(desktop.next((m) => m.type === 'pair.state')).resolves.toMatchObject({ open: false });
    desktop.close();
  });

  it('keeps what you attach as a file, and tells the AI where, when asked to', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const ext = await connect(bridge.port, { client: 'extension', browser: 'x' });
    ext.send({ type: 'tabs.state', tabs: [{ tabId: 4, title: 'a' }] });
    const { tabs } = await desktop.next((m) => m.type === 'tabs' && m.tabs.length);
    const files = [{ name: 'image 1 (2).png', type: 'image/png', data: Buffer.from('picture').toString('base64') }];
    const ask = async (action, payload) => {
      desktop.send({ type: 'tab.request', relayId: action + Math.random(), key: tabs[0].key, action, payload });
      return (await ext.next((m) => m.type === 'tab.request')).payload;
    };
    for (const action of ['send', 'queue']) {
      const got = await ask(action, { text: 'use this', files, keep: true });
      expect(Object.keys(got).sort()).toEqual(['files', 'text']);
      expect(got.files).toEqual(files);
      const at = /^use this\n\n\(WebLLM note: what I attached is also a file on this computer, for your commands\. image 1 -2-\.png is (.+\.png) \)$/.exec(got.text)[1];
      expect(at.startsWith(mediaRoot)).toBe(true);
      expect(path.basename(at)).toMatch(/^image-1-2--[0-9a-f]{8}\.png$/);
      expect(fs.readFileSync(at, 'utf8')).toBe('picture');
      // No interface shows this note.
      expect(got.text.replace(/\s*\(WebLLM(?: note)?: [^)]*\)/g, '')).toBe('use this');
    }
    expect(await ask('send', { text: 'look', files })).toEqual({ text: 'look', files });
    expect(await ask('send', { text: 'no files', files: [], keep: true })).toEqual({ text: 'no files', files: [] });
    desktop.close();
    ext.close();
  });

  it('shares the extension’s tabs with desktop clients, keyed by client and tab', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    expect(desktop.hello).toMatchObject({ tabs: [], mediaDir: mediaRoot });
    const ext = await connect(bridge.port, { client: 'extension', browser: 'Opera GX' });
    ext.send({ type: 'tabs.state', tabs: [{ tabId: 7, title: 'Plan' }, { tabId: 'bad' }] });
    const tabs = await desktop.next((m) => m.type === 'tabs');
    expect(tabs.tabs).toEqual([{ tabId: 7, title: 'Plan', key: ext.hello.clientId + ':7', browser: 'Opera GX' }]);

    ext.send({ type: 'chat.update', tabId: 7, chatId: 'c1', reset: true, messages: [{ id: 'u0', markdown: 'hi' }] });
    const update = await desktop.next((m) => m.type === 'chat.update');
    expect(update).toMatchObject({ key: ext.hello.clientId + ':7', chatId: 'c1', reset: true, busy: false, messages: [{ id: 'u0', markdown: 'hi' }] });

    // A second desktop sees the current tabs on connect.
    const late = await connect(bridge.port, { client: 'desktop' });
    expect(late.hello.tabs).toHaveLength(1);

    ext.close();
    const gone = await desktop.next((m) => m.type === 'tabs' && m.tabs.length === 0);
    expect(gone.tabs).toEqual([]);
    desktop.close();
    late.close();
  });

  it('routes desktop requests to the owning extension and the reply back', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const ext = await connect(bridge.port, { client: 'extension' });
    ext.send({ type: 'tabs.state', tabs: [{ tabId: 3 }] });
    await desktop.next((m) => m.type === 'tabs');

    desktop.send({ type: 'tab.request', relayId: 'q1', key: ext.hello.clientId + ':3', action: 'send', payload: { text: 'hello' } });
    const forwarded = await ext.next((m) => m.type === 'tab.request');
    expect(forwarded).toEqual({ type: 'tab.request', relayId: 'q1', tabId: 3, action: 'send', payload: { text: 'hello' } });
    ext.send({ type: 'relay.reply', relayId: 'q1', ok: true, message: 'sent' });
    await expect(desktop.next((m) => m.type === 'relay.reply')).resolves.toEqual({ type: 'relay.reply', relayId: 'q1', ok: true, message: 'sent' });

    desktop.send({ type: 'tab.request', relayId: 'q2', key: '99:3', action: 'send' });
    await expect(desktop.next((m) => m.relayId === 'q2')).resolves.toMatchObject({ ok: false, message: 'That chat’s browser tab is no longer open.' });

    // The extension cannot drive tabs; only desktop clients can.
    ext.send({ type: 'tab.request', relayId: 'q3', key: ext.hello.clientId + ':3', action: 'send' });
    desktop.send({ type: 'browser.request', relayId: 'q4', action: 'newTab' });
    await expect(ext.next((m) => m.type === 'browser.request')).resolves.toMatchObject({ relayId: 'q4', action: 'newTab' });
    expect(ext.inbox.some((m) => m.relayId === 'q3')).toBe(false);

    // A request still open when the browser goes away is answered.
    desktop.send({ type: 'tab.request', relayId: 'q5', key: ext.hello.clientId + ':3', action: 'history' });
    await ext.next((m) => m.relayId === 'q5');
    ext.close();
    await expect(desktop.next((m) => m.relayId === 'q5')).resolves.toMatchObject({ ok: false, message: 'The browser disconnected.' });
    desktop.close();
  });

  it('tells extensions when desktop apps come and go', async () => {
    const ext = await connect(bridge.port, { client: 'extension' });
    expect(ext.hello.desktops).toBe(0);
    const desktop = await connect(bridge.port, { client: 'desktop' });
    await expect(ext.next((m) => m.type === 'desktops')).resolves.toEqual({ type: 'desktops', count: 1 });
    desktop.close();
    await expect(ext.next((m) => m.type === 'desktops')).resolves.toEqual({ type: 'desktops', count: 0 });
    ext.close();
  });

  it('saves Gemini’s images and pages under stable names and passes them to the desktop', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const ext = await connect(bridge.port, { client: 'extension' });
    const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
    const items = [
      { kind: 'image', hash: 'aa11', name: 'gemini-image-aa11.png', type: 'image/png', data: png, title: 'A red cube' },
      { kind: 'html', hash: 'bb22', name: 'click-counter-bb22.html', type: 'text/html', text: '<!doctype html><p>hi</p>', title: 'Click counter' },
      { kind: 'script', name: 'evil.exe', data: 'AA==' }
    ];
    ext.send({ type: 'media.put', tabId: 4, chatId: 'c9', messageId: 'm3', items });
    const first = await desktop.next((m) => m.type === 'chat.media');
    expect(first).toMatchObject({ key: ext.hello.clientId + ':4', chatId: 'c9', messageId: 'm3' });
    expect(first.files.map((f) => [f.name, f.kind, f.title])).toEqual([
      ['gemini-image-aa11.png', 'image', 'A red cube'],
      ['click-counter-bb22.html', 'html', 'Click counter']
    ]);
    expect(first.files[1].text).toBe('<!doctype html><p>hi</p>');
    expect(first.files[0].text).toBeUndefined();
    expect(fs.readFileSync(first.files[1].path, 'utf8')).toBe('<!doctype html><p>hi</p>');

    // Sent again (the tab re-read its history): same files, nothing new written.
    const mtime = fs.statSync(first.files[0].path).mtimeMs;
    ext.send({ type: 'media.put', tabId: 4, chatId: 'c9', messageId: 'm3', items: items.slice(0, 1) });
    const again = await desktop.next((m) => m.type === 'chat.media');
    expect(again.files[0].path).toBe(first.files[0].path);
    expect(fs.statSync(first.files[0].path).mtimeMs).toBe(mtime);

    // Only the extension may put media.
    desktop.send({ type: 'media.put', tabId: 4, chatId: 'c9', messageId: 'm3', items: items.slice(0, 1) });
    ext.send({ type: 'ping', reqId: 'p1' });
    await ext.next((m) => m.type === 'pong');
    expect(desktop.inbox.some((m) => m.type === 'chat.media')).toBe(false);
    ext.close();
    desktop.close();
  });

  it('passes a tab’s notices to the desktop app', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const ext = await connect(bridge.port, { client: 'extension' });
    ext.send({ type: 'tab.notice', tabId: 2, level: 'warn', text: 'Gemini did not take the message after several tries.' });
    await expect(desktop.next((m) => m.type === 'notice')).resolves.toEqual({
      type: 'notice', key: ext.hello.clientId + ':2', level: 'warn', text: 'Gemini did not take the message after several tries.'
    });
    ext.close();
    desktop.close();
  });

  it('says so when no browser is connected', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    desktop.send({ type: 'browser.request', relayId: 'n1', action: 'newTab' });
    await expect(desktop.next((m) => m.relayId === 'n1')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('No browser') });
    desktop.close();
  });

  it('mirrors a tab’s runs to the desktop and saves tool files to the media folder', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const ext = await connect(bridge.port, { client: 'extension' });
    const key = ext.hello.clientId + ':5';
    const file = path.join(mediaRoot, '..', path.basename(mediaRoot) + '-note.txt');
    fs.writeFileSync(file, 'shown text');

    ext.send({ type: 'run.any', reqId: 'x1', tabId: 5, command: `llm2shell show "${file}"` });
    const started = await desktop.next((m) => m.type === 'term' && m.event.type === 'run.started');
    expect(started).toMatchObject({ key, source: 'agentic', event: { reqId: 'x1', command: `llm2shell show "${file}"` } });
    const result = await desktop.next((m) => m.type === 'term' && m.event.type === 'result');
    expect(result.event.shown).toHaveLength(1);
    expect(result.event.shown[0]).toMatchObject({ name: path.basename(file), type: 'text/plain', preview: 'shown text' });
    expect(fs.readFileSync(result.event.shown[0].path, 'utf8')).toBe('shown text');
    expect(result.event.shown[0].path.startsWith(mediaRoot)).toBe(true);

    // The page gets its normal result, without the shown files.
    const pageResult = await ext.next((m) => m.type === 'result' && m.reqId === 'x1');
    expect(pageResult.attachments).toBeUndefined();
    expect(pageResult.shown).toBeUndefined();

    ext.send({ type: 'run', reqId: 'x2', tabId: 5, command: 'llm2shell attach package.json' });
    const attach = await desktop.next((m) => m.type === 'term' && m.event.type === 'result' && m.event.reqId === 'x2');
    expect(attach.source).toBe('manual');
    expect(attach.event.media[0]).toMatchObject({ name: 'package.json', type: 'application/json' });
    expect(attach.event.media[0].data).toBeUndefined();
    const withFile = await ext.next((m) => m.type === 'result' && m.reqId === 'x2');
    expect(withFile.attachments[0].name).toBe('package.json');
    ext.close();
    desktop.close();
    fs.unlinkSync(file);
  });

  it('runs desktop terminal commands in the tab’s session and reports them only as term events', async () => {
    const desktop = await connect(bridge.port, { client: 'desktop' });
    const command = process.platform === 'win32' ? 'Write-Output desktop-run' : 'echo desktop-run';
    desktop.send({ type: 'run', reqId: 'd1', key: '1:9', command });
    const result = await desktop.next((m) => m.type === 'term' && m.event.type === 'result', 45000);
    expect(result).toMatchObject({ key: '1:9', source: 'desktop', event: { reqId: 'd1', exitCode: 0 } });
    expect(result.event.stdout.trim()).toBe('desktop-run');
    expect(desktop.inbox.some((m) => m.type === 'result' || m.type === 'run.started')).toBe(false);
    desktop.close();
  }, 60000);

  it('notes when nobody saw files shown with llm2shell show', async () => {
    const ext = await connect(bridge.port, { client: 'extension' });
    ext.send({ type: 'run.any', reqId: 's1', tabId: 1, command: 'llm2shell show package.json' });
    const result = await ext.next((m) => m.type === 'result');
    expect(result.stdout).toContain('the LLM2Shell desktop app is not open');
    ext.close();
  });

  it('connects the desktop BridgeClient with the token and resolves requests', async () => {
    const client = new BridgeClient({ url: 'ws://127.0.0.1:' + bridge.port, token: () => TOKEN, retryMs: 50 });
    const online = new Promise((resolve) => client.on('status', (s) => s.state === 'online' && resolve()));
    client.start();
    await online;
    expect(client.hello).toMatchObject({ mediaDir: mediaRoot, tabs: [] });
    await expect(client.request({ type: 'browser.request', action: 'newTab' })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('No browser') });

    const bad = new BridgeClient({ url: 'ws://127.0.0.1:' + bridge.port, token: () => 'wrong', retryMs: 5000 });
    const rejected = new Promise((resolve) => bad.on('status', (s) => s.state === 'auth' && resolve()));
    bad.start();
    await rejected;
    bad.stop();
    client.stop();
    await expect(client.request({ type: 'browser.request', action: 'newTab' })).resolves.toMatchObject({ ok: false });
  });
});

describe('MediaStore', () => {
  it('saves files under a day folder without overwriting, and prunes old days', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-store-'));
    const store = new MediaStore({ root, keepDays: 7 });
    const [a] = store.save([{ name: 'shot.png', type: 'image/png', data: Buffer.from('one').toString('base64') }]);
    const [b] = store.save([{ name: '../shot.png', type: 'image/png', data: Buffer.from('two').toString('base64') }]);
    const [c] = store.save([{ name: 'a*b?.txt', text: 'hello' }]);
    expect(path.dirname(a.path)).toBe(path.dirname(b.path));
    expect(path.basename(a.path)).toBe('shot.png');
    expect(path.basename(b.path)).toBe('shot-2.png');
    expect(path.basename(c.path)).toBe('a-b-.txt');
    expect(fs.readFileSync(b.path, 'utf8')).toBe('two');
    expect(c).toMatchObject({ size: 5, type: 'application/octet-stream' });

    fs.mkdirSync(path.join(root, '2020-01-01'));
    fs.mkdirSync(path.join(root, 'keep-me'));
    expect(store.prune()).toBe(1);
    expect(fs.existsSync(path.join(root, '2020-01-01'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'keep-me'))).toBe(true);
    expect(fs.existsSync(path.dirname(a.path))).toBe(true);
  });
});
