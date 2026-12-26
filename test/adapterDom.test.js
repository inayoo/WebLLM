// @vitest-environment jsdom
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const adapterSrc = fs.readFileSync(
  path.join(__dirname, '..', 'browser', 'content', 'adapter.js'),
  'utf8'
);
const promptSrc = fs.readFileSync(
  path.join(__dirname, '..', 'browser', 'content', 'prompt.js'),
  'utf8'
);

function installAdapter(win, options = {}) {
  const calls = [];
  const listeners = [];
  const stored = {};
  const chromeMock = {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg, cb) => {
        calls.push(msg);
        if (typeof cb === 'function') {
          if (msg.waitForBridge && options.onBridgeReadiness) options.onBridgeReadiness(cb, msg);
          else if (msg.type === 'awt:status') cb({ connected: true });
          else if (msg.type === 'awt:folder.status') cb({ scope: 'folder-scope' });
          else if (msg.type === 'awt:folder.write') cb({ ok: true });
          else cb({ ok: true, reqId: 'request-' + calls.length });
        }
      },
      lastError: undefined
    },
    storage: {
      local: {
        get: (defaults, cb) => {
          const out = Object.assign({}, defaults, stored);
          if (typeof cb === 'function') cb(out);
        },
        set: (obj, cb) => {
          Object.assign(stored, obj);
          if (typeof cb === 'function') cb();
        }
      }
    }
  };

  // prompt.js must run first: the adapter reads window.LLM2ShellPrompt.
  new Function('window', promptSrc)(win);

  // Evaluate the browser IIFE with jsdom globals injected as parameters.
  const fn = new Function(
    'window', 'document', 'chrome', 'MutationObserver', 'navigator',
    'setInterval', 'clearInterval', 'Event',
    adapterSrc
  );
  fn(win, win.document, chromeMock, win.MutationObserver, win.navigator,
    options.setInterval || (() => 0), options.clearInterval || (() => {}), win.Event);
  return { chromeMock, calls, listeners, stored };
}

describe('browser adapter DOM behaviour', () => {
  let calls;
  let listeners;

  // The MutationObserver work is debounced to an animation frame in real
  // browsers. Wait for that flush (rAF, or a short timeout in jsdom) instead of
  // a bare setTimeout(0), which resolves before the frame fires.
  const tick = () =>
    new Promise((r) => {
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(r);
      else setTimeout(r, 20);
    });

  beforeAll(() => {
    document.body.innerHTML =
      '<pre><code class="language-powershell">Get-ChildItem</code></pre>' +
      '<textarea id="prompt-textarea"></textarea>';
    const ta = document.querySelector('textarea');
    // jsdom performs no layout; make the input look visible to findInput().
    Object.defineProperty(ta, 'offsetParent', { value: document.body, configurable: true });

    const installed = installAdapter(window);
    calls = installed.calls;
    listeners = installed.listeners;

    window.LLM2Shell.install({
      site: 'test',
      newChatUrl: 'https://example.test/new',
      inputSelectors: ['textarea']
    });
  });

  it('injects a toolbar with Run / Run All / Copy / Select Terminal', () => {
    const toolbar = document.querySelector('.awt-toolbar');
    expect(toolbar).toBeTruthy();
    const labels = Array.from(toolbar.querySelectorAll('.awt-run-btn')).map((b) => b.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Run', 'Run All', 'Copy', 'Select Terminal']));
  });

  it('does not add a toolbar to a Python code block', async () => {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-python';
    code.textContent = 'print(1)';
    pre.appendChild(code);
    document.body.appendChild(pre);
    // Let the MutationObserver run.
    await tick();
    const toolbarBefore = pre.previousElementSibling;
    expect(toolbarBefore && toolbarBefore.classList.contains('awt-toolbar')).toBeFalsy();
  });

  it('clicking Run sends the command to the bridge', () => {
    const runBtn = Array.from(document.querySelectorAll('.awt-run-btn')).find(
      (b) => b.textContent === 'Run'
    );
    runBtn.click();
    const runCall = calls.find((c) => c.type === 'awt:run');
    expect(runCall).toBeTruthy();
    expect(runCall.command).toContain('Get-ChildItem');
  });

  it('runs the live block text, not the snapshot taken at injection time', () => {
    // Streaming replies append to <code> after the toolbar was injected.
    const code = document.querySelector('pre code');
    code.textContent = 'Get-ChildItem -Path C:\\Temp';

    const runBtn = Array.from(document.querySelectorAll('.awt-run-btn')).find(
      (b) => b.textContent === 'Run'
    );
    runBtn.click();

    const runCall = calls.filter((c) => c.type === 'awt:run').pop();
    expect(runCall.command).toBe('Get-ChildItem -Path C:\\Temp');
  });

  it('Send Output fills the AI input box with the result', () => {
    const listener = listeners[0];
    listener({
      type: 'awt:result',
      payload: {
        reqId: 'r1',
        sessionId: 'sess-1',
        command: 'Get-ChildItem',
        exitCode: 0,
        stdout: 'file1.txt\n',
        stderr: '',
        status: 'success'
      }
    });
    const sendBtn = document.querySelector('#awt-panel button[data-awt="send"]');
    sendBtn.click();
    const ta = document.querySelector('textarea');
    expect(ta.value).toContain('file1.txt');
    expect(ta.value).toContain('exit=0');
  });

  it('appends the result below what is already in the input box', () => {
    const ta = document.querySelector('textarea');
    const modeSel = document.querySelector('#awt-panel .awt-mode');
    expect(modeSel.value).toBe('append');

    ta.value = 'my earlier question';
    document.querySelector('#awt-panel button[data-awt="send"]').click();

    expect(ta.value.startsWith('my earlier question')).toBe(true);
    expect(ta.value).toContain('file1.txt');
    expect(ta.value.indexOf('my earlier question')).toBeLessThan(ta.value.indexOf('file1.txt'));
  });

  it('replaces the input box when the mode is switched to Replace', () => {
    const ta = document.querySelector('textarea');
    const modeSel = document.querySelector('#awt-panel .awt-mode');
    modeSel.value = 'replace';
    modeSel.dispatchEvent(new window.Event('change', { bubbles: true }));

    ta.value = 'my earlier question';
    document.querySelector('#awt-panel button[data-awt="send"]').click();

    expect(ta.value).not.toContain('my earlier question');
    expect(ta.value).toContain('file1.txt');
  });

  it('the Prompt button inserts the formatting prompt', () => {
    const ta = document.querySelector('textarea');
    ta.value = '';
    document.querySelector('#awt-panel button[data-awt="prompt"]').click();

    expect(ta.value).toContain('LLM2Shell');
    expect(ta.value).toContain('exactly one fenced code block and no text outside it');
    expect(ta.value).toMatch(/powershell/i);
  });

  it('does not stack a second copy of the prompt in append mode', () => {
    const ta = document.querySelector('textarea');
    const modeSel = document.querySelector('#awt-panel .awt-mode');
    modeSel.value = 'append';
    modeSel.dispatchEvent(new window.Event('change', { bubbles: true }));

    ta.value = '';
    const btn = document.querySelector('#awt-panel button[data-awt="prompt"]');
    btn.click();
    btn.click();

    const occurrences = ta.value.split('LLM2Shell manual command mode is active.').length - 1;
    expect(occurrences).toBe(1);
  });

  it('manual command input sends a command on Enter', () => {
    const input = document.querySelector('#awt-panel .awt-cmd');
    input.value = 'Get-Location';
    const ev = new window.Event('keydown', { bubbles: true });
    ev.key = 'Enter';
    input.dispatchEvent(ev);
    const runCall = calls.filter((c) => c.type === 'awt:run').pop();
    expect(runCall.command).toBe('Get-Location');
  });

  it('keeps a transcript: every command keeps its own header line', () => {
    const input = document.querySelector('#awt-panel .awt-cmd');
    const send = (cmd) => {
      input.value = cmd;
      const ev = new window.Event('keydown', { bubbles: true });
      ev.key = 'Enter';
      input.dispatchEvent(ev);
    };
    send('Get-Location');
    send('Get-Date');

    const out = document.querySelector('#awt-panel .awt-out');
    const headers = Array.from(out.querySelectorAll('.awt-cmdline')).map((n) => n.textContent.trim());
    expect(headers.slice(-2)).toEqual(['$ Get-Location', '$ Get-Date']);
    // The first command is not wiped by the second one.
    expect(out.textContent).toContain('$ Get-Location');
    expect(headers.length).toBeGreaterThan(2);
  });

  it('Send All puts every result, each with its command, into the input', () => {
    const listener = listeners[0];
    const rec = (cmd, out) => ({
      type: 'awt:result',
      payload: {
        reqId: 'r-' + cmd,
        sessionId: 'sess-1',
        command: cmd,
        exitCode: 0,
        stdout: out,
        stderr: '',
        status: 'success'
      }
    });
    listener(rec('Get-Location', 'C:\\Users\\me\n'));
    listener(rec('Get-Date', '2026-11-03\n'));

    const ta = document.querySelector('textarea');
    ta.value = '';
    const modeSel = document.querySelector('#awt-panel .awt-mode');
    modeSel.value = 'replace';
    modeSel.dispatchEvent(new window.Event('change', { bubbles: true }));

    document.querySelector('#awt-panel button[data-awt="sendall"]').click();

    expect(ta.value).toContain('$ Get-Location');
    expect(ta.value).toContain('$ Get-Date');
    expect(ta.value).toContain('C:\\Users\\me');
    expect(ta.value).toContain('2026-11-03');
  });

  it('has a jump-to-latest control and a new-chat button', () => {
    const jump = document.querySelector('#awt-panel button[data-awt="jump"]');
    expect(jump).toBeTruthy();
    expect(() => jump.click()).not.toThrow();

    const opened = [];
    window.open = (url) => {
      opened.push(url);
      return {};
    };
    document.querySelector('#awt-panel button[data-awt="newchat"]').click();
    expect(opened).toContain('https://example.test/new');
  });

  it('gives the toolbar a full-width line inside a flex-row code container', async () => {
    // ChatGPT lays the code body out as `display:flex`. A plain sibling would be
    // squeezed by the wide <pre> until the buttons wrap one letter per line.
    const row = document.createElement('div');
    row.style.display = 'flex';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-powershell';
    code.textContent = 'Get-Process';
    pre.appendChild(code);
    row.appendChild(pre);
    document.body.appendChild(row);
    await tick();

    const bar = Array.from(row.children).find((el) => el.classList.contains('awt-toolbar'));
    expect(bar).toBeTruthy();
    expect(row.style.flexWrap).toBe('wrap');
    expect(bar.style.flex).toBe('0 0 100%');
    expect(bar.nextElementSibling).toBe(pre);
  });

  it('puts the toolbar above a flex row that has other children', async () => {
    const card = document.createElement('div');
    const row = document.createElement('div');
    row.style.display = 'flex';
    const gutter = document.createElement('div');
    gutter.textContent = '1';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-bash';
    code.textContent = 'ls -la';
    pre.appendChild(code);
    row.appendChild(gutter);
    row.appendChild(pre);
    card.appendChild(row);
    document.body.appendChild(card);
    await tick();

    const bar = Array.from(card.children).find((el) => el.classList.contains('awt-toolbar'));
    expect(bar).toBeTruthy();
    expect(bar.nextElementSibling).toBe(row);
    // The gutter keeps sharing the row with the code.
    expect(row.contains(gutter)).toBe(true);
    expect(row.contains(pre)).toBe(true);
  });

  it('adds Run buttons to a Gemini-style code block', async () => {
    // Gemini wraps the block in <code-block> and labels the language in a header
    // span; the <pre>/<code> only carry layout classes such as
    // "code-block-internal". Those class names must not be read as a language.
    const host = document.createElement('code-block');
    host.innerHTML =
      '<div class="code-block">' +
      '<div class="code-block-decoration"><span class="code-block-decoration-text">PowerShell</span></div>' +
      '<div class="formatted-code-block-internal-container">' +
      '<pre class="code-block-internal"><code class="code-block-internal">Get-ChildItem -Path C:\\Temp</code></pre>' +
      '</div></div>';
    document.body.appendChild(host);
    await tick();

    const pre = host.querySelector('pre');
    const bar = host.querySelector('.awt-toolbar');
    expect(bar).toBeTruthy();
    expect(pre.getAttribute('data-awt')).toBe('1');
  });

  it('does not treat an arbitrary hyphenated class name as a language', async () => {
    const pre = document.createElement('pre');
    pre.className = 'formatted-code-block-internal';
    const code = document.createElement('code');
    code.className = 'some-layout-class';
    code.textContent = 'Get-Process';
    pre.appendChild(code);
    document.body.appendChild(pre);
    await tick();

    expect(pre.getAttribute('data-awt')).toBe('1');
  });

  it('still skips a Gemini-style block whose header says Python', async () => {
    const host = document.createElement('code-block');
    host.innerHTML =
      '<div class="code-block">' +
      '<div class="code-block-decoration"><span>Python</span></div>' +
      '<pre class="code-block-internal"><code class="code-block-internal">print(1)</code></pre>' +
      '</div>';
    document.body.appendChild(host);
    await tick();

    expect(host.querySelector('.awt-toolbar')).toBeFalsy();
  });

  it('picks up a block whose text arrives after the element was created', async () => {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-bash';
    pre.appendChild(code);
    document.body.appendChild(pre);
    await tick();
    expect(pre.getAttribute('data-awt')).toBeNull();

    // Streaming: the text is appended into an already-present, empty <code>.
    code.textContent = 'ls -la';
    await tick();

    expect(pre.getAttribute('data-awt')).toBe('1');
    expect(pre.previousElementSibling.classList.contains('awt-toolbar')).toBe(true);
  });

  it('collapses and restores the panel, keeping the collapse button usable', () => {
    const panel = document.getElementById('awt-panel');
    const btn = panel.querySelector('button[data-awt="collapse"]');

    expect(panel.querySelector('.awt-resize')).toBeTruthy();

    btn.click();
    expect(panel.classList.contains('awt-collapsed')).toBe(true);
    expect(btn.textContent).toBe('+');

    btn.click();
    expect(panel.classList.contains('awt-collapsed')).toBe(false);
    expect(btn.textContent).toBe('–');
  });

  it('Disconnect sends awt:killSession for the selected SSH session', () => {
    calls.length = 0;
    listeners[0]({
      type: 'awt:sessions',
      payload: { sessions: [{ id: 'ssh-1', name: 'deploy@myserver', type: 'ssh' }] }
    });
    const disconnectBtn = document.querySelector('#awt-panel button[data-awt="disconnect"]');
    expect(disconnectBtn).toBeTruthy();
    disconnectBtn.click();
    const kill = calls.find((c) => c.type === 'awt:killSession');
    expect(kill).toBeTruthy();
    expect(kill.sessionId).toBe('ssh-1');
  });

  it('does not send kill for a local (non-SSH) session', () => {
    calls.length = 0;
    listeners[0]({
      type: 'awt:sessions',
      payload: { sessions: [{ id: 'sess-1', name: 'default', type: 'local' }] }
    });
    document.querySelector('#awt-panel button[data-awt="disconnect"]').click();
    expect(calls.some((c) => c.type === 'awt:killSession')).toBe(false);
  });
});

let siteExtra = null;
describe('Gemini command automation', () => {
  let win, doc, app, composer, input, send, toggle, runToggle, anyToggle, pressed, sent, polling, retries, bridgeReadiness, confirms;

  beforeEach(() => {
    win = new JSDOM(
      '<model-response><pre><code class="language-bash">ls</code></pre></model-response>' +
      '<input-area-v2><textarea></textarea><button aria-label="Send message">Send</button></input-area-v2>',
      // A visible tab (jsdom pages count as hidden unless they pretend to be visual).
      { url: 'https://gemini.google.com/app/example', pretendToBeVisual: true }
    ).window;
    doc = win.document;
    composer = doc.querySelector('input-area-v2');
    input = composer.querySelector('textarea');
    send = composer.querySelector('button');
    for (const element of [input, send]) Object.defineProperty(element, 'offsetParent', { value: composer });
    sent = [];
    send.addEventListener('click', () => { sent.push(input.value); input.value = ''; });

    // jsdom cannot generate browser-trusted input. Capture the registered
    // handlers so tests can exercise both a real-button path and synthetic DOM clicks.
    const listeners = new Map();
    const addListener = win.EventTarget.prototype.addEventListener;
    win.EventTarget.prototype.addEventListener = function (type, fn, options) {
      if (type === 'click') listeners.set(this, fn);
      return addListener.call(this, type, fn, options);
    };
    pressed = (target) => {
      const listener = listeners.get(target) || listeners.get(doc.querySelector('#awt-panel'));
      listener({ target, isTrusted: true, preventDefault() {}, stopPropagation() {} });
    };

    polling = new Map();
    let timerId = 0;
    retries = [];
    win.setTimeout = (fn) => { retries.push(fn); };
    bridgeReadiness = (callback) => callback({ connected: true });
    app = installAdapter(win, {
      onBridgeReadiness(callback) { bridgeReadiness(callback); },
      setInterval(fn, delay) {
        if (delay === 350) polling.set(++timerId, fn);
        return timerId;
      },
      clearInterval(id) { polling.delete(id); }
    });
    if (siteExtra) {
      const install = win.LLM2Shell.install;
      win.LLM2Shell.install = (config) => install(Object.assign({}, config, siteExtra));
    }
    for (const name of ['autoCommands', 'gemini']) {
      const source = fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', name + '.js'), 'utf8');
      new Function('window', source)(win);
    }
    toggle = doc.querySelector('[data-awt="autosend"]');
    runToggle = doc.querySelector('[data-awt="autorun"]');
    anyToggle = doc.querySelector('[data-awt="autorunany"]');
    confirms = [];
    win.confirm = (message) => { confirms.push(message); return true; };
  });

  afterEach(() => win.close());

  function runRequests(type = 'awt:run') {
    return app.calls.flatMap((msg, index) =>
      msg.type === type ? [{ reqId: 'request-' + (index + 1), command: msg.command }] : []
    );
  }

  function result(reqId, values = {}) {
    app.listeners[0]({
      type: 'awt:result',
      payload: {
        reqId, command: 'private command argument', sessionId: 'private-session',
        cwd: '/private/path', stdout: 'target output\n', stderr: '', exitCode: 0,
        status: 'success', ...values
      }
    });
  }

  // The **Output** section of an Auto-send Markdown report.
  const outputOf = (message) => message.match(/\*\*Output\*\*\n```text\n([\s\S]*?)\n```/)?.[1];

  function clickRun() {
    pressed(doc.querySelector('.awt-run-btn'));
    return runRequests().at(-1).reqId;
  }

  function addResponse(blocks) {
    const response = doc.createElement('model-response');
    for (const [command, lang = 'bash'] of blocks.map((block) => Array.isArray(block) ? block : [block])) {
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.className = 'language-' + lang;
      code.textContent = command;
      pre.appendChild(code);
      response.appendChild(pre);
    }
    composer.before(response);
  }

  function advanceAutoRun() {
    for (const tick of polling.values()) { tick(); tick(); }
  }

  it('sends only the matching command result as Markdown with no session metadata', () => {
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    pressed(toggle);
    const reqId = clickRun();
    result('unrelated', { stdout: 'prior output' });
    expect(sent).toEqual([]);
    result(reqId);
    result(reqId);
    expect(sent).toEqual([[
      '### LLM2Shell result',
      '',
      '**Status:** success · **Exit code:** 0',
      '',
      '**Command**',
      '```',
      'private command argument',
      '```',
      '',
      '**Output**',
      '```text',
      'target output',
      '```'
    ].join('\n')]);
    expect(sent[0]).not.toContain('/private/path');
    expect(sent[0]).not.toContain('private-session');
  });

  it('keeps a Markdown fence intact when the output contains backticks', () => {
    pressed(toggle);
    result(clickRun(), { stdout: 'before\n```\nnot the end\n````\nafter\n' });
    expect(sent[0]).toContain('**Output**\n`````text\nbefore\n```\nnot the end\n````\nafter\n`````');
  });

  it('keeps commands typed directly into the terminal panel local', () => {
    pressed(toggle);
    const manual = doc.querySelector('.awt-cmd');
    manual.value = 'ls';
    manual.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    result(runRequests().at(-1).reqId);
    expect(sent).toEqual([]);
    expect(doc.querySelector('.awt-out').textContent).toContain('[exit 0');
  });

  it('preserves a draft including attachment-only drafts and pauses during a reply', () => {
    pressed(toggle);
    input.value = 'draft';
    result(clickRun());
    expect(input.value).toBe('draft');
    input.value = '';
    const attachment = composer.appendChild(doc.createElement('uploader-file-preview'));
    result(clickRun());
    expect(input.value).toBe('');
    attachment.remove();
    send.className = 'send-button stop';
    result(clickRun());
    expect(input.value).toBe('');
    expect(sent).toEqual([]);
  });

  it('handles secret patterns, truncation, errors, and commands with no output', () => {
    pressed(toggle);
    // Results keep a few seconds apart (sites refuse messages that come too
    // fast): let each one's wait run before the next.
    const flush = () => { for (let guard = 0; retries.length && guard < 50; guard++) retries.shift()(); };
    result(clickRun(), { stdout: '', stderr: 'file missing', exitCode: 2 });
    flush();
    result(clickRun(), { stdout: '' });
    flush();
    result(clickRun(), { stdout: '{"token":"test-only-value"}\n' + 'x'.repeat(13000), timedOut: true, exitCode: 124 });
    flush();
    expect(sent[0]).toContain('**Status:** failed · **Exit code:** 2');
    expect(sent[0]).toContain('**Errors (stderr)**\n```text\nfile missing\n```');
    expect(sent[0]).not.toContain('**Output**');
    expect(sent[1]).toContain('_The command printed no output._');
    expect(sent[2]).toContain('**Status:** timed out · **Exit code:** 124');
    expect(sent[2]).toContain('{"token":"***"}');
    expect(sent[2]).not.toContain('test-only-value');
    expect(sent[2]).toContain('Output was truncated by LLM2Shell.');
    expect(sent[2]).toContain('stopped after the time limit');
  });

  it('waits for the send button and skips a draft changed during that wait', () => {
    pressed(toggle);
    send.disabled = true;
    result(clickRun());
    expect(sent).toEqual([]);
    send.disabled = false;
    retries.shift()();
    expect(sent.map(outputOf)).toEqual(['target output']);

    send.disabled = true;
    result(clickRun());
    input.value = 'edited draft';
    send.disabled = false;
    retries.shift()();
    expect(sent).toHaveLength(1);
    expect(input.value).toBe('edited draft');
  });

  it('auto-runs the first eligible shell block when Gemini offers alternatives', () => {
    expect(runToggle.getAttribute('aria-pressed')).toBe('false');
    pressed(toggle);
    pressed(runToggle);
    advanceAutoRun();
    expect(runRequests('awt:run.auto')).toEqual([]);

    addResponse(['ls; date', 'ls']);
    advanceAutoRun();
    expect(runRequests('awt:run.auto')).toEqual([]);
    expect(doc.querySelector('.awt-out').textContent).toContain('requires manual Run');

    addResponse([['Example listing', 'text'], 'ls -la', 'ls -lh']);
    advanceAutoRun();
    const [run] = runRequests('awt:run.auto');
    expect(run.command).toBe('ls -la');
    result(run.reqId, { stdout: 'fixture.txt\n' });
    advanceAutoRun();
    expect(runRequests('awt:run.auto')).toHaveLength(1);
    expect(sent.map(outputOf)).toEqual(['fixture.txt']);
  });

  it('clears both modes on navigation and leaves late results local', () => {
    pressed(toggle);
    pressed(runToggle);
    const reqId = clickRun();
    win.history.pushState({}, '', '/app/next-chat');
    win.dispatchEvent(new win.PopStateEvent('popstate'));
    result(reqId);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(runToggle.getAttribute('aria-pressed')).toBe('false');
    expect(polling.size).toBe(0);
    expect(sent).toEqual([]);
  });

  it('waits for bridge authentication and drops the command if the chat changes meanwhile', () => {
    let respond;
    bridgeReadiness = (callback) => { respond = callback; };
    pressed(runToggle);
    addResponse(['uname']);
    advanceAutoRun();
    expect(respond).toBeTypeOf('function');
    expect(runRequests('awt:run.auto')).toEqual([]);
    respond({ connected: true });
    const [run] = runRequests('awt:run.auto');
    expect(run.command).toBe('uname');
    result(run.reqId);

    addResponse(['date']);
    advanceAutoRun();
    win.history.pushState({}, '', '/app/next-chat');
    win.dispatchEvent(new win.PopStateEvent('popstate'));
    respond({ connected: true });
    expect(runRequests('awt:run.auto')).toHaveLength(1);
  });

  it('routes only structured writes while Folder writes is active', () => {
    const folder = doc.querySelector('[data-awt="folderwrites"]');
    pressed(runToggle);
    pressed(folder);
    expect(folder.getAttribute('aria-pressed')).toBe('true');
    expect(runToggle.getAttribute('aria-pressed')).toBe('false');
    doc.querySelector('[data-awt="prompt"]').click();
    expect(input.value).toContain('exactly one fenced code block tagged `json` and no text outside it');
    const [, json] = input.value.match(/```json\n([^\n]+)\n```/);
    expect(JSON.parse(json)).toEqual({ action: 'write_file', path: 'notes.txt', content: 'Hello\n' });
    input.value = '';

    addResponse(['pwd']);
    advanceAutoRun();
    pressed(doc.querySelector('.awt-run-btn'));
    expect(runRequests()).toEqual([]);
    expect(runRequests('awt:run.auto')).toEqual([]);

    const request = { action: 'write_file', path: 'notes.txt', content: 'hello' };
    addResponse([[JSON.stringify(request), 'json']]);
    advanceAutoRun();
    expect(app.calls.filter(({ type }) => type === 'awt:folder.write')).toEqual([
      { type: 'awt:folder.write', scope: 'folder-scope', request }
    ]);
    expect(doc.querySelector('.awt-out').textContent).toContain('Wrote notes.txt.');
  });

  it('inserts the strict Bash prompt and an accepted example in read-only Auto-run', () => {
    pressed(runToggle);
    doc.querySelector('[data-awt="prompt"]').click();
    expect(input.value).toContain('exactly one fenced code block tagged `bash` and no text outside it');
    expect(input.value).toContain('needs manual Run');
    const [, command] = input.value.match(/```bash\n([^\n]+)\n```/);
    expect(win.LLM2ShellAutoCommand(command)).toEqual(['/usr/bin/printf', ['%s\\n', 'hello']]);
  });

  describe('result file attachments', () => {
    let attached;

    // Stand-in for Gemini's uploader: a drop or paste carrying files adds a
    // preview chip to the composer, and Send clears it.
    function acceptFiles(eventType) {
      composer.addEventListener(eventType, (event) => {
        const data = event.dataTransfer || event.clipboardData;
        if (!data?.files.length) return;
        event.preventDefault();
        attached.push(...data.files);
        composer.appendChild(doc.createElement('uploader-file-preview'));
      });
    }

    function drain() {
      for (let guard = 0; retries.length && guard < 500; guard++) retries.shift()();
    }

    beforeEach(() => {
      attached = [];
      win.DataTransfer = class {
        constructor() {
          this.files = [];
          this.items = { add: (file) => this.files.push(file) };
        }
      };
      send.addEventListener('click', () => composer.querySelector('uploader-file-preview')?.remove());
    });

    it('pastes the report into Gemini as a .md file and sends it with a short note', async () => {
      acceptFiles('paste');
      pressed(toggle);
      result(clickRun(), { command: 'ls -la', stdout: 'fixture.txt\n' });
      drain();
      expect(attached).toHaveLength(1);
      expect(attached[0].name).toBe('llm2shell-result-1.md');
      expect(attached[0].type).toBe('text/markdown');
      const report = await attached[0].text();
      expect(report).toContain('### LLM2Shell result');
      expect(report).toContain('**Output**\n```text\nfixture.txt\n```');
      expect(sent).toEqual([
        'LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0). Read the file and continue.'
      ]);
      expect(doc.querySelector('.awt-out').textContent).toContain('Sent llm2shell-result-1.md to Gemini.');
    });

    it('tries a drop when the paste is ignored', () => {
      acceptFiles('drop');
      pressed(toggle);
      result(clickRun(), { exitCode: 3, status: 'failed' });
      drain();
      expect(attached.map((file) => file.name)).toEqual(['llm2shell-result-1.md']);
      expect(sent).toEqual([
        'LLM2Shell result attached as llm2shell-result-1.md (failed, exit code 3). Read the file and continue.'
      ]);
    });

    it('waits for the upload to finish before sending', () => {
      acceptFiles('paste');
      pressed(toggle);
      const progress = composer.appendChild(doc.createElement('mat-progress-bar'));
      result(clickRun());
      for (let index = 0; index < 5; index++) retries.shift()();
      expect(sent).toEqual([]);
      progress.remove();
      drain();
      expect(sent).toHaveLength(1);
    });

    it('attaches files a tool returned after the report, one at a time', async () => {
      acceptFiles('paste');
      pressed(toggle);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      result(clickRun(), {
        command: 'llm2shell screenshot notepad',
        stdout: 'Captured the window "Untitled - Notepad" as screenshot-notepad-1.png.\n',
        attachments: [{ name: 'screenshot-notepad-1.png', type: 'image/png', size: png.length, data: png.toString('base64') }]
      });
      drain();
      expect(attached.map((file) => [file.name, file.type])).toEqual([
        ['llm2shell-result-1.md', 'text/markdown'],
        ['screenshot-notepad-1.png', 'image/png']
      ]);
      expect(Buffer.from(await attached[1].arrayBuffer())).toEqual(png);
      expect(await attached[0].text()).toContain('**Attached files:** screenshot-notepad-1.png');
      expect(sent).toEqual([
        'LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0), with screenshot-notepad-1.png. ' +
          'Read the files and continue.'
      ]);
      expect(doc.querySelector('.awt-out').textContent).toContain('Sent llm2shell-result-1.md, screenshot-notepad-1.png to Gemini.');
    });

    it('still sends the report when Gemini refuses one of the extra files', () => {
      composer.addEventListener('paste', (event) => {
        const files = [...event.clipboardData.files].filter((file) => file.type !== 'application/zip');
        if (!files.length) return;
        attached.push(...files);
        composer.appendChild(doc.createElement('uploader-file-preview'));
      });
      pressed(toggle);
      result(clickRun(), {
        stdout: 'Attached\n',
        attachments: [
          { name: 'build.zip', type: 'application/zip', size: 1, data: 'AA==' },
          { name: 'notes.txt', type: 'text/plain', size: 2, data: 'aGk=' }
        ]
      });
      drain();
      expect(attached.map((file) => file.name)).toEqual(['llm2shell-result-1.md', 'notes.txt']);
      expect(sent).toEqual([
        'LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0), with notes.txt. ' +
          'These files could not be attached: build.zip. Read the files and continue.'
      ]);
      expect(doc.querySelector('.awt-out').textContent).toContain('Gemini did not accept build.zip.');
    });

    it('puts a queued message, and its files, in front of the next result', () => {
      acceptFiles('paste');
      pressed(toggle);
      const replies = [];
      const queue = (payload) => app.listeners[0]({ type: 'awt:tab.request', action: 'queue', payload }, {}, (r) => replies.push(r));
      queue({ text: 'Also make the roof darker.' });
      queue({ text: 'And check the lighting.', files: [{ name: 'ref.png', type: 'image/png', data: Buffer.from('png').toString('base64') }] });
      expect(replies).toEqual([{ ok: true }, { ok: true }]);
      result(clickRun(), { stdout: 'built\n' });
      drain();
      expect(attached.map((f) => f.name)).toEqual(['llm2shell-result-1.md', 'ref.png']);
      expect(sent).toEqual(['Also make the roof darker.\n\nAnd check the lighting.\n\nLLM2Shell result attached as llm2shell-result-1.md ' +
        '(success, exit code 0), with ref.png. Read the files and continue.']);
      // Used once: the next result goes alone.
      composer.querySelectorAll('uploader-file-preview').forEach((p) => p.remove());
      result(clickRun(), { stdout: 'again\n' });
      drain();
      expect(sent[1]).toBe('LLM2Shell result attached as llm2shell-result-2.md (success, exit code 0). Read the file and continue.');
    });

    it('clicks Send again when Gemini ignores the first click, and reports when it never takes it', () => {
      acceptFiles('paste');
      let ignore = 1;
      send.addEventListener('click', (event) => {
        if (ignore-- > 0) { event.stopImmediatePropagation(); }
      }, { capture: true });
      pressed(toggle);
      result(clickRun(), { stdout: 'ok\n' });
      drain();
      expect(sent).toEqual(['LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0). Read the file and continue.']);
      expect(doc.querySelector('.awt-out').textContent).toContain('Sent llm2shell-result-1.md to Gemini.');

      // Gemini never takes it: give up after five clicks and say so.
      ignore = 100;
      composer.querySelector('uploader-file-preview')?.remove();
      result(clickRun(), { stdout: 'again\n' });
      drain();
      expect(sent).toHaveLength(1);
      expect(doc.querySelector('.awt-out').textContent).toContain('Gemini did not take the message after several tries');
      expect(app.calls.some((c) => c.type === 'awt:notice' && /did not take the message/.test(c.text))).toBe(true);
    });

    describe('in a background tab', () => {
      const hide = () => Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });

      it('waits for a slow preview instead of giving up, and never tries a second attach', () => {
        hide();
        let pasted = 0;
        let dropped = 0;
        composer.addEventListener('paste', () => { pasted++; });
        composer.addEventListener('drop', () => { dropped++; });
        pressed(toggle);
        result(clickRun(), { command: 'Get-Date', stdout: 'Monday\n' });
        // Gemini's throttled upload shows the file only after ~100 checks (20 s).
        for (let i = 0; i < 100; i++) retries.shift()();
        expect(sent).toEqual([]);
        composer.appendChild(doc.createElement('uploader-file-preview'));
        drain();
        expect({ pasted, dropped }).toEqual({ pasted: 1, dropped: 0 });
        expect(sent).toEqual(['LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0). Read the file and continue.']);
      });

      it('still sends a report whose preview appears near the end of the two-minute wait', () => {
        hide();
        pressed(toggle);
        result(clickRun(), { stdout: 'late\n' });
        for (let i = 0; i < 590; i++) retries.shift()(); // almost two minutes of checks
        composer.appendChild(doc.createElement('uploader-file-preview'));
        drain();
        expect(sent).toEqual(['LLM2Shell result attached as llm2shell-result-1.md (success, exit code 0). Read the file and continue.']);
        expect(doc.querySelector('.awt-out').textContent).not.toContain('composer changed');
      });
    });

    it('falls back to the text report when Gemini shows no attachment', () => {
      pressed(toggle);
      result(clickRun(), { stdout: 'plain fallback\n' });
      drain();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('### LLM2Shell result');
      expect(sent[0]).toContain('plain fallback');
      expect(doc.querySelector('.awt-out').textContent).toContain('did not accept the result file');
    });
  });

  describe('Agentic mode', () => {
    function allowAny(allowed = true) {
      bridgeReadiness = (callback) => callback({ connected: true, allowAnyCommand: allowed });
    }

    it('stays off when the bridge does not allow it', () => {
      allowAny(false);
      pressed(anyToggle);
      expect(anyToggle.getAttribute('aria-pressed')).toBe('false');
      expect(confirms).toEqual([]);
      expect(polling.size).toBe(0);
      expect(doc.querySelector('.awt-out').textContent).toContain('npm run start:agentic');
    });

    it('stays off when the confirmation is declined, and ignores synthetic clicks', () => {
      allowAny();
      anyToggle.click();
      expect(confirms).toEqual([]);
      win.confirm = (message) => { confirms.push(message); return false; };
      pressed(anyToggle);
      expect(confirms).toHaveLength(1);
      expect(anyToggle.getAttribute('aria-pressed')).toBe('false');
      expect(polling.size).toBe(0);
    });

    it('runs commands the read-only list refuses, including PowerShell, and turns on Auto-send', () => {
      allowAny();
      pressed(anyToggle);
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(anyToggle.getAttribute('aria-pressed')).toBe('true');
      expect(runToggle.getAttribute('aria-pressed')).toBe('false');
      expect(confirms[0]).toContain('without asking');

      addResponse([['$ ls', 'console'], 'rm -rf build && npm run build']);
      advanceAutoRun();
      const [run] = runRequests('awt:run.any');
      expect(run.command).toBe('rm -rf build && npm run build');
      expect(runRequests('awt:run.auto')).toEqual([]);
      result(run.reqId, { command: run.command, stdout: 'built\n' });
      expect(sent.map(outputOf)).toEqual(['built']);
      expect(sent[0]).toContain('**Command**\n```\nrm -rf build && npm run build\n```');

      addResponse([['Get-ChildItem | Select-Object Name', 'powershell']]);
      advanceAutoRun();
      expect(runRequests('awt:run.any').at(-1).command).toBe('Get-ChildItem | Select-Object Name');
    });

    it('runs none of a reply with more than one shell block, and tells the AI', () => {
      allowAny();
      pressed(anyToggle);
      addResponse(['mkdir build', ['Get-ChildItem', 'powershell']]);
      advanceAutoRun();
      expect(runRequests('awt:run.any')).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('your reply had 2 shell blocks, and WebLLM runs only one shell block per reply');
      expect(sent[0]).toContain('None of them ran');
      expect(doc.querySelector('.awt-out').textContent).toContain('only one is accepted');

      // The next reply with a single block runs as usual.
      addResponse(['mkdir build']);
      advanceAutoRun();
      expect(runRequests('awt:run.any').at(-1).command).toBe('mkdir build');
    });

    it('tells the AI when it writes a built-in tool call instead of a shell block', () => {
      allowAny();
      pressed(anyToggle);
      const response = doc.createElement('model-response');
      // As DeepSeek's page shows it.
      response.textContent = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="llm2shell_attach">\n' +
        '<｜｜DSML｜｜ parameter name="path" string="true">C:/tmp/shot.png</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
      composer.before(response);
      advanceAutoRun();
      expect(runRequests('awt:run.any')).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('your reply used a built-in tool call (llm2shell_attach)');
      expect(sent[0]).toContain('`llm2shell attach ...`');
      expect(doc.querySelector('.awt-out').textContent).toContain('used a built-in tool call');

      // Ordinary prose does not trigger it, and the next shell block runs.
      addResponse(['mkdir build']);
      advanceAutoRun();
      expect(runRequests('awt:run.any').at(-1).command).toBe('mkdir build');
    });

    describe('a message the site did not take', () => {
      beforeAll(() => { siteExtra = { retrySend: '.retry' }; });
      afterAll(() => { siteExtra = null; });
      afterEach(() => vi.restoreAllMocks());

      it('is sent again with the site’s retry button, a few seconds apart, three times at most', () => {
        let clock = 1000000;
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
        allowAny();
        pressed(anyToggle);
        const query = doc.createElement('user-query');
        query.innerHTML = '<div class="query-text">### LLM2Shell result\n\n**Status:** failed</div>\n<span>Validation failed</span>';
        let clicks = 0;
        const retry = doc.createElement('button');
        retry.className = 'retry';
        retry.addEventListener('click', () => clicks++);
        query.appendChild(retry);
        composer.before(query);
        const notes = () => app.calls.filter((m) => m.type === 'awt:notice').map((m) => m.text);
        advanceAutoRun();
        expect(clicks).toBe(0); // the page settles first
        clock += 2500;
        advanceAutoRun();
        expect(clicks).toBe(1);
        expect(notes()).toContain('Gemini did not take your message (Validation failed), so WebLLM sent it again.');
        clock += 1000;
        advanceAutoRun();
        expect(clicks).toBe(1);
        for (let i = 0; i < 4; i++) { clock += 6000; advanceAutoRun(); }
        expect(clicks).toBe(3);
        expect(notes().at(-1)).toBe('Gemini still did not take your message (Validation failed). Send it again in a moment.');
        // A rate limit gets longer pauses, and more of them.
        query.querySelector('span').textContent = 'Messages too frequent. Try again later.';
        query.querySelector('.query-text').textContent = 'Another message';
        clicks = 0;
        advanceAutoRun();
        clock += 6000;
        advanceAutoRun();
        expect(clicks).toBe(0);
        clock += 5000;
        advanceAutoRun();
        expect(clicks).toBe(1);
        clock += 15000;
        advanceAutoRun();
        expect(clicks).toBe(1);
        clock += 6000;
        advanceAutoRun();
        expect(clicks).toBe(2);
      });
    });

    describe('a site that gives the whole chat as data (DeepSeek)', () => {
      const turns = [
        { key: '1', user: true, markdown: 'first', files: [], done: true },
        { key: '2', user: false, markdown: 'one', thinking: 'hmm', thinkSecs: 3.4, files: [], done: true },
        { key: '3', user: true, markdown: 'second', files: [], done: true },
        { key: '4', user: false, markdown: 'two', thinking: '', thinkSecs: 0, files: [], done: true }
      ];
      beforeAll(() => {
        siteExtra = {
          history: () => Promise.resolve({ title: 'Chat', tokens: 5000, turns }),
          contextMax: 1048576,
          mirror: { turn: '[data-k]', user: '[data-k].mine', key: 'data-k', userText: '.t', responseBody: '.t', full: true,
            thinking: (node) => { const box = node.querySelector('.th'); return box ? { el: box, seconds: null, done: false } : null; } }
        };
      });
      afterAll(() => { siteExtra = null; });

      it('keeps every message, with the page giving the newest ones and the reply being written', async () => {
        new Function('window', fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', 'markdown.js'), 'utf8'))(win);
        // The page shows only the last stored reply, a message just sent
        // (temporary key) and the reply being written, which is thinking.
        const item = (key, mine, html) => { const d = doc.createElement('div'); d.setAttribute('data-k', key); if (mine) d.className = 'mine'; d.innerHTML = html; composer.before(d); };
        item('4', false, '<p class="t">two</p>');
        item('-2', true, '<p class="t">third</p>');
        item('6', false, '<div class="th"><p>Checking the rays</p></div><p class="t"></p>');
        const update = () => app.listeners[0]({ type: 'awt:tab.request', action: 'history', payload: {} }, {}, () => {});
        update();
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        update();
        const last = app.calls.filter((m) => m.type === 'awt:chat.update').at(-1);
        expect(last.reset).toBe(true);
        expect(last.messages.map((m) => [m.id, m.markdown])).toEqual([
          ['u0', 'first'], ['m1', 'one'], ['u2', 'second'], ['m3', 'two'], ['u4', 'third'], ['m5', '']]);
        expect(last.messages[1]).toMatchObject({ thinking: 'hmm', thinkSecs: 3, thinkDone: true });
        expect(last.messages[3].thinking).toBeUndefined();
        expect(last.messages[5]).toMatchObject({ thinking: 'Checking the rays', thinkDone: false });
        const tab = app.calls.filter((m) => m.type === 'awt:tab.state').at(-1);
        expect(tab.state.usage).toEqual({ tokens: 5000, max: 1048576 });
      });
    });

    describe('a reply stuck repeating itself', () => {
      const LOOP = '<system_warning>You have 1875 weighted tokens left</system_warning>\n'.repeat(12) + '<system_warning>You have 18';
      let clock;
      beforeEach(() => {
        clock = 1000000;
        vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1500));
      });
      afterEach(() => vi.restoreAllMocks());
      function busy(on) {
        const old = composer.querySelector('[aria-label="Stop response"]');
        if (old) old.remove();
        if (!on) return null;
        const stop = doc.createElement('button');
        stop.setAttribute('aria-label', 'Stop response');
        stop.addEventListener('click', () => stop.remove());
        composer.appendChild(stop);
        return stop;
      }
      function loopingReply() {
        addResponse(['rm -rf build']);
        const response = doc.querySelectorAll('model-response')[doc.querySelectorAll('model-response').length - 1];
        response.appendChild(doc.createTextNode(LOOP));
        return response;
      }
      const notes = () => app.calls.filter((m) => m.type === 'awt:notice').map((m) => m.text);

      it('is stopped, and nothing in it runs, on a site with no regenerate', () => {
        allowAny();
        pressed(anyToggle);
        busy(true);
        loopingReply();
        advanceAutoRun();
        expect(composer.querySelector('[aria-label="Stop response"]')).toBe(null); // Stop was clicked
        advanceAutoRun();
        advanceAutoRun();
        expect(notes()).toContain('Gemini’s reply started repeating itself, so WebLLM stopped it.');
        expect(runRequests('awt:run.any')).toEqual([]);
        expect(sent).toEqual([]);
      });

      it('leaves an ordinary long reply alone', () => {
        allowAny();
        pressed(anyToggle);
        addResponse(['echo ok']);
        const response = doc.querySelectorAll('model-response')[doc.querySelectorAll('model-response').length - 1];
        response.appendChild(doc.createTextNode(Array.from({ length: 40 }, (_, i) => 'Step ' + i + ': check the file and the log.\n').join('')));
        advanceAutoRun();
        expect(notes().some((n) => /repeating/.test(n))).toBe(false);
        expect(runRequests('awt:run.any').at(-1).command).toBe('echo ok');
      });

      describe('on a site with regenerate', () => {
        beforeAll(() => { siteExtra = { regenerate: (response) => response.querySelector('.regen') }; });
        afterAll(() => { siteExtra = null; });

        it('asks again for the same message, and runs the new reply', () => {
          allowAny();
          pressed(anyToggle);
          const response = loopingReply();
          const regen = doc.createElement('button');
          regen.className = 'regen';
          regen.addEventListener('click', () => {
            response.innerHTML = '<pre><code class="language-bash">echo fresh</code></pre>';
          });
          response.appendChild(regen);
          advanceAutoRun();
          expect(notes()).toContain('Gemini’s reply started repeating itself, so WebLLM stopped it and asked again.');
          advanceAutoRun();
          expect(runRequests('awt:run.any').map((r) => r.command)).toEqual(['echo fresh']);
        });

        it('gives up after two more tries', () => {
          allowAny();
          pressed(anyToggle);
          const response = loopingReply();
          let asked = 0;
          const regen = () => {
            const b = doc.createElement('button');
            b.className = 'regen';
            b.addEventListener('click', () => {
              asked++;
              response.textContent = 'Try ' + asked + '\n' + LOOP;
              response.appendChild(regen());
            });
            return b;
          };
          response.appendChild(regen());
          for (let i = 0; i < 6; i++) advanceAutoRun();
          expect(asked).toBe(2);
          expect(notes().at(-1)).toBe('Gemini’s reply kept repeating itself, so WebLLM stopped it. Try rewording your message.');
          expect(runRequests('awt:run.any')).toEqual([]);
        });
      });
    });

    it('switches cleanly between read-only Auto-run and Agentic mode', () => {
      allowAny();
      pressed(runToggle);
      pressed(anyToggle);
      expect(runToggle.getAttribute('aria-pressed')).toBe('false');
      expect(anyToggle.getAttribute('aria-pressed')).toBe('true');
      expect(polling.size).toBe(1);
      pressed(runToggle);
      expect(runToggle.getAttribute('aria-pressed')).toBe('true');
      expect(anyToggle.getAttribute('aria-pressed')).toBe('false');
      pressed(runToggle);
      expect(polling.size).toBe(0);
    });

    it('has no request limit and stops when the bridge withdraws permission', () => {
      allowAny();
      pressed(anyToggle);
      for (let index = 0; index < 30; index++) {
        addResponse(['echo step-' + index]);
        advanceAutoRun();
        result(runRequests('awt:run.any').at(-1).reqId);
      }
      expect(runRequests('awt:run.any')).toHaveLength(30);
      expect(anyToggle.getAttribute('aria-pressed')).toBe('true');
      expect(doc.querySelector('.awt-out').textContent).not.toContain('stopped after');

      app.listeners[0]({ type: 'awt:status', payload: { connected: true, allowAnyCommand: false } });
      expect(anyToggle.getAttribute('aria-pressed')).toBe('false');
      expect(polling.size).toBe(0);
    });

    it('inserts an agent prompt that describes where and how commands run', () => {
      allowAny();
      pressed(anyToggle);
      doc.querySelector('[data-awt="prompt"]').click();
      expect(input.value).toContain('act as an autonomous agent that works directly on my computer');
      expect(input.value).toContain('### LLM2Shell result');
      expect(input.value).toContain('send `cd <path>` on its own');
      expect(input.value).toContain('wait for my go-ahead');
      expect(input.value).toMatch(/tagged `(bash|powershell)`/);
      expect(input.value).toContain('LLM2Shell Agentic mode is active');
      expect(input.value).toContain('`llm2shell screenshot <app or window title>`');
      expect(input.value).toContain('`llm2shell attach <path> [<path> ...]`');
      expect(input.value).toContain('`llm2shell show <path> [<path> ...]`');
      expect(input.value).toContain('`llm2shell mcp <server> <tool> {"arg":"value"}`');
      expect(input.value).not.toContain('not on the SSH host');
    });

    it('builds the prompt for Windows and for an SSH session', () => {
      const build = win.LLM2ShellAutoRunAnyPrompt;
      const windows = build({ os: 'Windows', shell: 'powershell' });
      expect(windows).toContain('my Windows computer');
      expect(windows).toContain('Windows PowerShell');
      expect(windows).toContain('tagged `powershell`');
      expect(windows).toContain('Windows PowerShell 5.1 does not support `&&`');
      expect(windows).toContain('`Select-String`');
      expect(windows).not.toContain('Chain dependent parts with `&&`');
      expect(windows).not.toContain('head, tail, grep');
      // The binding project pipeline.
      expect(windows).toContain('These rules are binding.');
      expect(windows).toContain('## 4. Project pipeline (mandatory for any build, fix, or file work)');
      expect(windows).toContain('you start in `$HOME\\.WebLLM`');
      expect(windows).toContain('`$HOME\\.WebLLM\\projects\\<project-name>`');
      expect(windows).toContain('`$HOME\\.WebLLM\\skills` holds skill folders');
      expect(windows).toContain('`$HOME\\.WebLLM\\preferences\\preferences.md`');
      expect(windows).toContain('README first');
      expect(windows).toContain('run `git init` in new projects');
      expect(windows).toContain('Never invent output');
      // Verify UIs with screenshots, show them, and learn from mistakes.
      expect(windows).toContain('## 5. Verify, show, and improve');
      expect(windows).toContain('take a screenshot of it (`llm2shell screenshot <app or window title>`');
      expect(windows).toContain('your screenshots appear under your reply');
      expect(windows).toContain('keep `docs/NOTES.md`');
      expect(windows).toContain('Take a screenshot only to check software you built or changed, or when I ask for one.');
      expect(windows).toContain('## 6. Boundaries');
      expect(windows).toContain('Safety net: reading, listing, searching and measuring anything is fine');
      expect(windows).toContain('LLM2Shell does not run a command that would change a critical part of the computer');
      expect(windows).toContain('Never try to get around the hold.');
      const remote = build({ remote: true });
      expect(remote).toContain('a remote host that I connected over SSH');
      expect(remote).toContain('tagged `bash`');
      expect(remote).toContain('Chain dependent parts with `&&`.');
      expect(remote).toContain('head, tail, grep');
      expect(remote).toContain('`~/.WebLLM/projects/<project-name>`');
      // The skills are on this computer, not on the SSH host.
      expect(remote).not.toContain('skill folders');
      expect(remote).toContain('These tools act on the computer running my browser, not on the SSH host.');
    });
  });
});
