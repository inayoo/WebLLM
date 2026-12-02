// @vitest-environment jsdom
// The toolbar popup: connection status and the bridge token field.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const dir = path.join(__dirname, '..', 'browser');
const html = fs.readFileSync(path.join(dir, 'popup.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
const script = fs.readFileSync(path.join(dir, 'popup.js'), 'utf8');

function open(initial) {
  const win = new JSDOM(html, { url: 'chrome-extension://test/popup.html', runScripts: 'outside-only' }).window;
  const doc = win.document;
  const sent = [];
  let current = initial;
  let afterSave = null;
  const chrome = {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: '0.2.2' }),
      openOptionsPage: () => sent.push({ type: 'options' }),
      sendMessage: (msg, cb) => {
        sent.push(msg);
        if (msg.type === 'awt:setConfig') { if (afterSave) current = afterSave(msg.token); cb({ ok: true }); return; }
        if (msg.type === 'awt:status') cb(current);
      }
    }
  };
  // Instant timers so the connect wait finishes at once.
  const timer = (fn) => { Promise.resolve().then(fn); return 0; };
  new Function('chrome', 'document', 'setTimeout', script)(chrome, doc, timer);
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
  return {
    win, doc, sent, flush,
    $: (id) => doc.getElementById(id),
    onSave: (fn) => { afterSave = fn; }
  };
}

describe('toolbar popup', () => {
  it('asks for the token when there is none, and connects as soon as one is pasted', async () => {
    const popup = open({ connected: false, reason: 'no-token' });
    await popup.flush();
    expect(popup.$('state').textContent).toBe('Not connected yet');
    expect(popup.$('form').hidden).toBe(false);
    expect(popup.$('version').textContent).toBe('Version 0.2.2');

    popup.onSave((token) => (token === 'fake_token_0123456789abcdef'
      ? { connected: true, allowAnyCommand: true, desktops: 1, reason: 'connected' } : { connected: false, reason: 'auth' }));
    const input = popup.$('token');
    input.value = 'fake_token_0123456789abcdef';
    input.dispatchEvent(new popup.win.Event('paste'));
    await popup.flush();
    expect(popup.sent.find((m) => m.type === 'awt:setConfig')).toEqual({ type: 'awt:setConfig', token: 'fake_token_0123456789abcdef' });
    expect(popup.$('state').textContent).toBe('Connected to the bridge');
    expect([...popup.$('chips').children].map((c) => c.textContent)).toEqual(['Agentic allowed', 'Desktop app connected']);
    expect(popup.$('form').hidden).toBe(true);
    expect(input.value).toBe('');
    expect(popup.$('change').hidden).toBe(false);
  });

  it('says when the token is rejected and keeps the field open', async () => {
    const popup = open({ connected: false, reason: 'offline' });
    await popup.flush();
    expect(popup.$('state').textContent).toBe('Bridge not running');
    expect(popup.$('form').hidden).toBe(true);
    popup.$('change').click();
    expect(popup.$('form').hidden).toBe(false);

    popup.onSave(() => ({ connected: false, reason: 'auth' }));
    popup.$('token').value = 'wrong-token-1234567890';
    popup.$('form').dispatchEvent(new popup.win.Event('submit', { cancelable: true }));
    await popup.flush();
    expect(popup.$('state').textContent).toBe('Token rejected');
    expect(popup.$('message').textContent).toBe('The bridge rejected that token.');
    expect(popup.$('form').hidden).toBe(false);
  });

  it('does not send a token with spaces, and shows or hides the token', async () => {
    const popup = open({ connected: false, reason: 'no-token' });
    await popup.flush();
    popup.$('token').value = 'paste the token here';
    popup.$('form').dispatchEvent(new popup.win.Event('submit', { cancelable: true }));
    await popup.flush();
    expect(popup.sent.some((m) => m.type === 'awt:setConfig')).toBe(false);
    expect(popup.$('message').textContent).toMatch(/spaces/);
    popup.$('eye').click();
    expect(popup.$('token').type).toBe('text');
    popup.$('settings').click();
    expect(popup.sent.at(-1)).toEqual({ type: 'options' });
  });
});
