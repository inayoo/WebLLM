'use strict';

// Toolbar popup: shows whether the extension is connected to the local bridge
// and takes the bridge token. Pasting a token connects straight away.
(function () {
  const $ = (id) => document.getElementById(id);
  const form = $('form');
  const input = $('token');
  const message = $('message');
  const connectButton = $('connect');
  const POLL_MS = 250;
  const WAIT_MS = 4000;
  let showForm = false; // the user asked to change the token
  let busy = false;

  function ask(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (reply) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(reply || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function chip(text, amber) {
    const el = document.createElement('span');
    el.className = 'chip' + (amber ? ' amber' : '');
    el.textContent = text;
    return el;
  }

  // status: the background's awt:status reply, or { reason: 'connecting' }.
  function render(status) {
    const reason = !status ? 'error' : status.connected ? 'connected' : status.reason || 'offline';
    const view = {
      connected: ['ok', 'Connected to the bridge', 'Run buttons and Agentic mode work in your ChatGPT, Gemini and Claude tabs.'],
      connecting: ['wait', 'Connecting…', ''],
      'no-token': ['', 'Not connected yet', 'Paste the bridge token below to connect.'],
      auth: ['bad', 'Token rejected', 'The bridge did not accept this token. Paste the current one.'],
      offline: ['bad', 'Bridge not running', 'Turn the bridge on in the LLM2Shell app, or run npm.cmd start in the project folder. The extension connects on its own once it runs.'],
      error: ['bad', 'Extension not ready', 'Close this popup and open it again.']
    }[reason] || ['bad', 'Bridge not running', ''];
    $('dot').className = 'dot' + (view[0] ? ' ' + view[0] : '');
    $('state').textContent = view[1];
    $('detail').textContent = view[2];

    const chips = $('chips');
    chips.textContent = '';
    if (reason === 'connected') {
      if (status.allowAnyCommand) chips.appendChild(chip('Agentic allowed', true));
      if (status.desktops) chips.appendChild(chip('Desktop app connected'));
    }
    chips.hidden = !chips.childNodes.length;

    // The token field is open when there is no working token, or on request.
    const needToken = reason === 'no-token' || reason === 'auth';
    form.hidden = !(needToken || showForm);
    $('change').hidden = !form.hidden || reason === 'connecting' || reason === 'error';
    if (!form.hidden && document.activeElement !== input) input.focus();
  }

  function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  async function connect() {
    if (busy) return;
    const token = input.value.trim().replace(/^["']|["']$/g, '');
    if (!token) { message.textContent = 'Paste the bridge token first.'; return; }
    if (/\s/.test(token)) { message.textContent = 'That does not look like a token: it has spaces in it.'; return; }
    busy = true;
    connectButton.disabled = true;
    message.textContent = '';
    render({ reason: 'connecting' });
    const saved = await ask({ type: 'awt:setConfig', token });
    if (!saved || saved.ok === false) {
      message.textContent = (saved && saved.message) || 'The extension could not save the token.';
      busy = false;
      connectButton.disabled = false;
      render(await ask({ type: 'awt:status' }));
      return;
    }
    let status = null;
    for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
      await wait(POLL_MS);
      status = await ask({ type: 'awt:status' });
      if (status && (status.connected || status.reason === 'auth')) break;
    }
    busy = false;
    connectButton.disabled = false;
    if (status && status.connected) {
      input.value = '';
      showForm = false;
    } else if (status && status.reason === 'auth') {
      message.textContent = 'The bridge rejected that token.';
      input.select();
    }
    render(status);
  }

  form.addEventListener('submit', (event) => { event.preventDefault(); connect(); });
  // A pasted token connects at once.
  input.addEventListener('paste', () => {
    setTimeout(() => { if (/^\s*["']?[A-Za-z0-9_-]{16,}["']?\s*$/.test(input.value)) connect(); }, 0);
  });
  input.addEventListener('input', () => { message.textContent = ''; });
  $('eye').addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('eye').setAttribute('aria-pressed', String(show));
    $('eye').title = show ? 'Hide the token' : 'Show the token';
    $('eye').setAttribute('aria-label', $('eye').title);
  });
  $('change').addEventListener('click', () => {
    showForm = true;
    form.hidden = false;
    $('change').hidden = true;
    input.focus();
  });
  $('settings').addEventListener('click', () => {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
  });
  try { $('version').textContent = 'Version ' + chrome.runtime.getManifest().version; } catch (_) { /* no manifest in tests */ }

  ask({ type: 'awt:status' }).then(render);
})();
