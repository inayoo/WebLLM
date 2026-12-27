// @vitest-environment jsdom
// The Claude profile against markup captured from claude.ai (signed in,
// December 2026): mirror, Agentic, sending, stopping, and the model label.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', name + '.js'), 'utf8');
const sources = { prompt: read('prompt'), markdown: read('markdown'), adapter: read('adapter'), claude: read('claude'), autoCommands: read('autoCommands') };
const PAGE = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-page.html'), 'utf8');

function setup({ url = 'https://claude.ai/chat/917306c0-c6fe' } = {}) {
  const win = new JSDOM(PAGE, { url }).window;
  const doc = win.document;
  const composer = doc.querySelector('fieldset');
  const input = composer.querySelector('[data-testid="chat-input"]');
  const send = composer.querySelector('[data-testid="chat-input-send"]');
  // jsdom has no layout or editing commands: make the composer "visible" and
  // let insertText write into the editor the way the browser would.
  Object.defineProperty(composer, 'offsetParent', { value: doc.body, configurable: true });
  for (const element of composer.querySelectorAll('*')) Object.defineProperty(element, 'offsetParent', { value: composer, configurable: true });
  Object.defineProperty(input, 'isContentEditable', { value: true });
  Object.defineProperty(input, 'innerText', { get: () => input.textContent, configurable: true });
  doc.execCommand = (command, _ui, value) => {
    if (command === 'insertText') {
      input.textContent = value;
      send.removeAttribute('disabled');
    }
    return true;
  };
  const sent = [];
  send.addEventListener('click', () => {
    sent.push(input.textContent);
    input.textContent = '';
    send.setAttribute('disabled', '');
  });

  const calls = [];
  const listeners = [];
  const intervals = [];
  win.setTimeout = (fn) => { fn(); };
  const chrome = {
    runtime: {
      id: 'test',
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg, cb) => {
        calls.push(msg);
        if (typeof cb !== 'function') return;
        if (msg.type === 'awt:status') cb({ connected: true, allowAnyCommand: true, desktops: 1 });
        else cb({ ok: true, reqId: 'r' + calls.length });
      },
      lastError: undefined
    },
    storage: { local: { get: (d, cb) => cb(d), set() {} } }
  };
  new Function('window', sources.prompt)(win);
  new Function('window', sources.autoCommands)(win);
  new Function('window', 'globalThis', sources.markdown)(win, win);
  new Function('window', 'document', 'chrome', 'MutationObserver', 'navigator', 'setInterval', 'clearInterval', 'Event', sources.adapter)(
    win, doc, chrome, win.MutationObserver, win.navigator,
    (fn, delay) => { if (delay === 600 || delay === 350) intervals.push(fn); return intervals.length; }, () => {}, win.Event
  );
  new Function('window', sources.claude)(win);

  const tick = () => intervals.forEach((fn) => fn());
  const updates = () => calls.filter((c) => c.type === 'awt:chat.update');
  const state = () => calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
  const request = (action, payload) => new Promise((resolve) => {
    const async = listeners[0]({ type: 'awt:tab.request', action, payload }, {}, resolve);
    expect(async).toBe(true);
  });
  // Claude's Stop button takes Send's place while it answers.
  const stopButton = () => {
    const stop = doc.createElement('button');
    stop.type = 'button';
    stop.setAttribute('aria-label', 'Stop response');
    stop.setAttribute('data-testid', 'chat-input-stop');
    Object.defineProperty(stop, 'offsetParent', { value: composer });
    send.parentElement.appendChild(stop);
    return stop;
  };
  // A new exchange the way Claude adds one: your message, then its reply.
  const addTurn = (userText, replyHtml, streaming = false, file = '') => {
    const main = doc.querySelector('main');
    const user = doc.createElement('div');
    const thumb = file ? `<div data-cds="MessageAttachments" data-find-omitted=""><div data-cds="MessageAttachmentsFile" data-testid="file-thumbnail"><div data-cds="Card">` +
      `<span data-cds="CardLink" role="button"><span>${file}</span></span><span aria-hidden="true"><bdi>${file}</bdi></span></div></div></div>` : '';
    const text = userText ? `<div><div data-testid="user-message"><div><p>${userText}</p></div></div></div>` : '';
    user.innerHTML = `<div data-transcript-row=""><div data-user-scope=""><div data-cds="UserMessage">${thumb}${text}` +
      `<div data-testid="user-message-actions"><button aria-label="Show message actions"></button></div></div></div></div>`;
    const reply = doc.createElement('div');
    reply.innerHTML = `<div data-testid="assistant-message" data-is-streaming="${streaming}"><h3 data-find-omitted="">Claude responded: x</h3>` +
      `<div data-transcript-engine-root=""><div data-cds="Prose"><div data-perf-reply-text="">${replyHtml}</div></div></div></div>`;
    main.appendChild(user);
    main.appendChild(reply);
    return reply;
  };
  return { win, doc, composer, input, send, sent, calls, tick, updates, state, request, stopButton, addTurn, message: (msg) => listeners[0](msg, {}, () => {}) };
}

const block = (lang, code) => `<div data-not-prose=""><div role="group" aria-label="${lang} code"><div data-find-omitted="">${lang}</div>` +
  `<div><pre><code>${code.split('\n').map((l, i, all) => `<span>${l}${i < all.length - 1 ? '\n' : ''}</span>`).join('')}</code></pre></div></div></div>`;

describe('Claude profile on claude.ai markup', () => {
  it('reports the tab as a Claude chat with its title, conversation id and model', () => {
    const page = setup();
    expect(page.state()).toMatchObject({ site: 'claude', title: 'PowerShell date command', chatId: '917306c0-c6fe', busy: false, model: 'Opus 5.5 · Medium' });
    const fresh = setup({ url: 'https://claude.ai/new' });
    fresh.doc.title = 'New session - Claude';
    fresh.tick();
    expect(fresh.state()).toMatchObject({ chatId: 'new', title: 'New chat' });
  });

  it('mirrors a long message, which Claude wraps once more, such as the Agentic briefing', () => {
    const page = setup();
    page.tick();
    const main = page.doc.querySelector('main');
    const row = page.doc.createElement('div');
    // Claude's markup for a long message: user-message > span > div > p.
    row.innerHTML = '<div data-transcript-row=""><div data-user-scope=""><div data-cds="UserMessage"><div><div data-cds-folded=""><div>' +
      '<div data-testid="user-message"><span><div><p>LLM2Shell Agentic mode is active. For the rest of this conversation, act as an agent.</p>' +
      '<p>Use <code>llm2shell screenshot</code> to check.</p></div></span></div></div></div></div></div></div>';
    main.appendChild(row);
    page.tick();
    const turn = page.updates().at(-1).messages.find((m) => m.role === 'user' && m.id !== 'u0');
    expect(turn.markdown).toBe('LLM2Shell Agentic mode is active. For the rest of this conversation, act as an agent.\n\nUse `llm2shell screenshot` to check.');
  });

  it('mirrors both turns as Markdown without Claude’s hidden labels', () => {
    const page = setup();
    page.tick();
    const { messages, reset } = page.updates()[0];
    expect(reset).toBe(true);
    expect(messages.map((m) => [m.id, m.role])).toEqual([['u0', 'user'], ['m1', 'model']]);
    expect(messages[0].markdown).toBe('Reply with one short sentence, then a fenced code block tagged powershell containing: Get-Date');
    expect(messages[1].markdown).toBe([
      'Here’s the PowerShell command to show the current date and time:',
      '',
      '```powershell',
      'Get-Date',
      '```',
      '',
      'Then a list:',
      '',
      '- First **item**',
      '- Second item',
      '',
      '```python',
      'print("hi")',
      'print("bye")',
      '```'
    ].join('\n'));
    expect(messages[1].markdown).not.toMatch(/Claude responded|Copy/);
  });

  it('shows a sent file on its turn, and a turn that is only a file', () => {
    const page = setup();
    page.tick();
    page.addTurn('What is in this file?', '<p>A note.</p>', false, 'probe-note.md');
    page.addTurn('', '<p>The working directory is C:\\Users.</p>', false, 'llm2shell-result-1.md');
    page.tick();
    const turns = page.updates().at(-1).messages;
    expect(turns.map((m) => [m.id, m.role, m.markdown, m.files])).toEqual([
      ['u2', 'user', 'What is in this file?', ['probe-note.md']],
      ['m3', 'model', 'A note.', []],
      ['u4', 'user', '', ['llm2shell-result-1.md']],
      ['m5', 'model', 'The working directory is C:\\Users.', []]
    ]);
  });

  it('runs the first PowerShell block of a new reply in Agentic mode', async () => {
    const page = setup();
    await expect(page.request('agentic', { on: true })).resolves.toMatchObject({ ok: true });
    page.addTurn('Check two things', '<p>Step:</p>' + block('powershell', 'Get-Date\nGet-Location'));
    for (let i = 0; i < 4; i++) page.tick();
    const runs = page.calls.filter((c) => c.type === 'awt:run.any');
    expect(runs.map((c) => c.command)).toEqual(['Get-Date\nGet-Location']);
    expect(runs[0]).toMatchObject({ lang: 'powershell' });
  });

  it('sends a result as text into an editor that reads back two line breaks for one', async () => {
    const page = setup();
    Object.defineProperty(page.input, 'innerText', { get: () => page.input.textContent.replace(/\n/g, '\n\n'), configurable: true });
    await page.request('agentic', { on: true });
    await page.request('prefs', { resultsAsText: true });
    page.addTurn('List files', block('powershell', 'Get-ChildItem'));
    for (let i = 0; i < 4; i++) page.tick();
    const run = page.calls.find((c) => c.type === 'awt:run.any');
    expect(run).toBeTruthy();
    page.message({ type: 'awt:result', payload: { reqId: 'r' + (page.calls.indexOf(run) + 1), command: 'Get-ChildItem', exitCode: 0, status: 'success', stdout: 'a.txt\nb.txt\n', stderr: '' } });
    expect(page.sent).toHaveLength(1);
    expect(page.sent[0]).toContain('a.txt\nb.txt');
  });

  it('keeps Agentic on when a new chat moves from /new to /chat/<id>', async () => {
    const page = setup({ url: 'https://claude.ai/new' });
    await page.request('agentic', { on: true });
    page.win.history.pushState({}, '', '/chat/6b10');
    page.tick();
    expect(page.state()).toMatchObject({ agentic: true, chatId: '6b10' });
    page.win.history.pushState({}, '', '/chat/other');
    page.tick();
    expect(page.state().agentic).toBe(false);
  });

  it('sends a desktop message through Claude’s composer and stops an answer', async () => {
    const page = setup();
    await expect(page.request('send', { text: 'Run the tests again' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['Run the tests again']);

    const stop = page.stopButton();
    page.tick();
    expect(page.state().busy).toBe(true);
    await expect(page.request('send', { text: 'again' })).resolves.toMatchObject({ ok: false, message: 'Claude is still answering. Wait for it, or press Stop.' });
    let clicked = false;
    stop.addEventListener('click', () => { clicked = true; stop.remove(); });
    await expect(page.request('stop')).resolves.toMatchObject({ ok: true });
    expect(clicked).toBe(true);
  });

  it('sends a file and its text as one message, not the file first and the text after', async () => {
    const page = setup();
    // Claude's editor takes in typed text a moment after it shows. Send is on
    // as soon as a file is attached, and a click before then sends the file
    // alone and leaves the text in the box.
    let timers = 0;
    let typedAt = Infinity;
    const timeout = page.win.setTimeout;
    page.win.setTimeout = (fn, delay) => { timers++; return timeout(fn, delay); };
    const insert = page.doc.execCommand;
    page.doc.execCommand = (...args) => { if (args[0] === 'insertText') typedAt = timers; return insert(...args); };
    page.win.DataTransfer = class {
      constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
    };
    page.composer.addEventListener('paste', (event) => {
      if (!event.clipboardData?.files.length) return;
      event.preventDefault();
      const thumb = page.doc.createElement('div');
      thumb.setAttribute('data-testid', 'file-thumbnail');
      Object.defineProperty(thumb, 'offsetParent', { value: page.composer });
      page.composer.appendChild(thumb);
      page.send.removeAttribute('disabled');
    });
    const messages = [];
    // Runs after the fixture's own click handler, which took and cleared the text.
    page.send.addEventListener('click', () => {
      const thumb = page.composer.querySelector('[data-testid="file-thumbnail"]');
      const text = page.sent.pop();
      const registered = timers - typedAt >= 2;
      messages.push({ file: Boolean(thumb), text: registered ? text : '' });
      thumb?.remove();
      if (!registered) { page.input.textContent = text; page.send.removeAttribute('disabled'); }
    });

    const reply = await page.request('send', { text: 'Look at this', files: [{ name: 'note.md', type: 'text/markdown', data: Buffer.from('hi').toString('base64') }] });
    expect(reply).toMatchObject({ ok: true });
    expect(messages).toEqual([{ file: true, text: 'Look at this' }]);
  });

  it('attaches files through Claude’s upload input, which works in a background tab', async () => {
    const page = setup();
    // A background tab: Claude ignores a pasted file there.
    Object.defineProperty(page.doc, 'visibilityState', { value: 'hidden', configurable: true });
    Object.defineProperty(page.doc, 'hidden', { value: true, configurable: true });
    page.win.DataTransfer = class {
      constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
    };
    let pasted = 0;
    page.composer.addEventListener('paste', () => { pasted++; });
    const picker = page.doc.querySelector('input[type="file"][data-testid="file-upload"]');
    let chosen = [];
    Object.defineProperty(picker, 'files', { get: () => chosen, set: (list) => { chosen = list; }, configurable: true });
    picker.addEventListener('change', () => {
      for (const file of chosen) {
        const thumb = page.doc.createElement('div');
        thumb.setAttribute('data-testid', 'file-thumbnail');
        thumb.textContent = file.name;
        page.composer.appendChild(thumb);
      }
      page.send.removeAttribute('disabled');
    });
    const messages = [];
    page.send.addEventListener('click', () => {
      messages.push({ files: [...page.composer.querySelectorAll('[data-testid="file-thumbnail"]')].map((t) => t.textContent), text: page.sent.at(-1) });
      page.composer.querySelectorAll('[data-testid="file-thumbnail"]').forEach((t) => t.remove());
    });

    const reply = await page.request('send', { text: 'Read this', files: [{ name: 'note.md', type: 'text/markdown', data: Buffer.from('hi').toString('base64') }] });
    expect(reply).toMatchObject({ ok: true });
    expect(pasted).toBe(0);
    expect(messages).toEqual([{ files: ['note.md'], text: 'Read this' }]);
  });

  it('starts the panel minimized, and opens it only for a command run on the page', async () => {
    const page = setup();
    page.tick();
    const panel = page.doc.getElementById('awt-panel');
    const toggle = panel.querySelector('button[data-awt="collapse"]');
    expect(panel.classList.contains('awt-collapsed')).toBe(true);
    expect(toggle.textContent).toBe('+');

    // A run from the desktop app leaves it minimized.
    await expect(page.request('run', { command: 'Get-Date', lang: 'powershell' })).resolves.toMatchObject({ ok: true });
    expect(panel.classList.contains('awt-collapsed')).toBe(true);

    // Run on a code block here opens it.
    const run = [...page.doc.querySelectorAll('.awt-toolbar button')].find((b) => b.textContent === 'Run');
    run.click();
    expect(panel.classList.contains('awt-collapsed')).toBe(false);
    expect(toggle.textContent).toBe('–');
  });

  it('only reports the model: it is changed in the browser', async () => {
    const page = setup();
    await expect(page.request('models')).resolves.toMatchObject({ ok: true, current: 'Opus 5.5 · Medium', models: [] });
    await expect(page.request('model', { id: 'anything' })).resolves.toMatchObject({ ok: false, message: 'Change Claude’s model in the browser tab.' });
  });
});
