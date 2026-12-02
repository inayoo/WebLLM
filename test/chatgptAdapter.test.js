// @vitest-environment jsdom
// The ChatGPT profile against markup captured from chatgpt.com (signed in,
// December 2026): mirror, Agentic, sending, stopping, and the Think switch.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'browser', 'content', name + '.js'), 'utf8');
const sources = { prompt: read('prompt'), markdown: read('markdown'), adapter: read('adapter'), chatgpt: read('chatgpt'), autoCommands: read('autoCommands') };
const PAGE = fs.readFileSync(path.join(__dirname, 'fixtures', 'chatgpt-page.html'), 'utf8');

function setup({ allowAny = true, url = 'https://chatgpt.com/c/chat-7' } = {}) {
  const win = new JSDOM(PAGE, { url }).window;
  const doc = win.document;
  const composer = doc.querySelector('form[data-chatgpt-composer]');
  const input = composer.querySelector('[contenteditable="true"][role="textbox"]');
  const send = composer.querySelector('button[type="submit"]');
  // jsdom has no layout or editing commands: make the composer "visible" and
  // let insertText write into the editor the way the browser would.
  for (const element of composer.querySelectorAll('*')) Object.defineProperty(element, 'offsetParent', { value: composer, configurable: true });
  Object.defineProperty(input, 'isContentEditable', { value: true });
  Object.defineProperty(input, 'innerText', { get: () => input.textContent, configurable: true });
  doc.execCommand = (command, _ui, value) => {
    if (command === 'insertText') {
      input.textContent = value;
      send.removeAttribute('disabled');
      send.setAttribute('aria-disabled', 'false');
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
        if (msg.type === 'awt:status') cb({ connected: true, allowAnyCommand: allowAny, desktops: 1 });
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
  new Function('window', sources.chatgpt)(win);

  const tick = () => intervals.forEach((fn) => fn());
  const updates = () => calls.filter((c) => c.type === 'awt:chat.update');
  const state = () => calls.filter((c) => c.type === 'awt:tab.state').at(-1).state;
  const request = (action, payload) => new Promise((resolve) => {
    const async = listeners[0]({ type: 'awt:tab.request', action, payload }, {}, resolve);
    expect(async).toBe(true);
  });
  const stopButton = () => {
    const stop = doc.createElement('button');
    stop.type = 'button';
    stop.setAttribute('aria-label', 'Stop');
    Object.defineProperty(stop, 'offsetParent', { value: composer });
    send.parentElement.appendChild(stop);
    return stop;
  };
  // A new turn the way ChatGPT adds one: your message, then its reply.
  const addTurn = (key, userText, replyHtml) => {
    const wrap = doc.createElement('div');
    wrap.setAttribute('data-virtualized-turn', '');
    wrap.innerHTML = `<div data-turn-key="${key}"><div data-chatgpt-search-unit-key="${key}:0:user"><div data-user-message-bubble="true"><div>${userText}</div></div></div>` +
      `<div data-chatgpt-assistant-response="" data-chatgpt-search-unit-key="${key}:1:assistant"><div data-response-body="x">${replyHtml}</div></div></div>`;
    doc.querySelector('[data-virtualized-turn]').parentElement.appendChild(wrap);
    return wrap;
  };
  return { win, doc, composer, input, send, sent, calls, tick, updates, state, request, stopButton, addTurn };
}

const block = (lang, code) => `<div data-chatgpt-copy-code="${code.replace(/"/g, '&quot;').replace(/\n/g, '&#10;')}"><div data-code-block="true">` +
  `<div data-markdown-copy="exclude"><svg></svg><div>${lang}</div><div data-code-block-controls="true"><button aria-label="Copy code"></button></div></div>` +
  `<div><pre><code>${code.split('\n').map((l) => `<span>${l}</span>`).join('<span></span>')}</code></pre></div></div></div>`;

describe('ChatGPT profile on chatgpt.com markup', () => {
  it('reports the tab as a ChatGPT chat with its title and conversation id', () => {
    const page = setup();
    expect(page.state()).toMatchObject({ site: 'chatgpt', title: 'Code snippets', chatId: 'chat-7', busy: false, model: 'Auto' });
    const signedOut = setup({ url: 'https://chatgpt.com/uc/abc' });
    expect(signedOut.state().chatId).toBe('abc');
  });

  it('mirrors both turns as Markdown, with code blocks, lists and tables', () => {
    const page = setup();
    page.tick();
    const { messages, reset } = page.updates()[0];
    expect(reset).toBe(true);
    expect(messages.map((m) => [m.id, m.role])).toEqual([['u0', 'user'], ['m1', 'model'], ['u2', 'user'], ['m3', 'model']]);
    expect(messages[0].markdown).toBe('Reply with one short sentence, then a fenced code block tagged powershell containing: Get-Date. Then a short python code block that prints hi.');
    expect(messages[1].markdown).toBe('Here are the requested code snippets.\n\n```powershell\nGet-Date\n```\n\n```python\nprint("hi")\n```');
    expect(messages[2].markdown).toContain('`inline code`');
    expect(messages[3].markdown).toBe([
      '# **Steps**',
      '',
      '- First item with **bold text** and `inline code`.',
      '- Second item.',
      '',
      '| Column 1 | Column 2 |',
      '| --- | --- |',
      '| A | B |',
      '| C | D |',
      '',
      '```bash',
      'echo one',
      'echo two',
      '```'
    ].join('\n'));
    // No "ChatGPT said:" headings, copy buttons or code headers leak in.
    expect(messages.map((m) => m.markdown).join('\n')).not.toMatch(/said:|Copy code|Enable word wrap/);
  });

  it('keeps message ids stable when ChatGPT drops turns that scrolled away', () => {
    const page = setup();
    page.tick();
    // The first turn leaves the page; a new one arrives at the bottom.
    page.doc.querySelector('[data-virtualized-turn]').remove();
    page.addTurn('turn-3', 'Next question', '<p>Next answer</p>');
    page.tick();
    const last = page.updates().at(-1);
    expect(last.reset).toBe(false);
    expect(last.messages.map((m) => m.id)).toEqual(['u4', 'm5']);
    // Scrolling up: a turn never seen before appears above the known ones
    // and is numbered below them, so the app keeps the order.
    const top = page.addTurn('turn-0', 'Earlier question', '<p>Earlier answer</p>');
    top.parentElement.prepend(top);
    page.tick();
    const up = page.updates().at(-1);
    expect(up.reset).toBe(false);
    expect(up.messages.map((m) => [m.id, m.markdown])).toEqual([['u-2', 'Earlier question'], ['m-1', 'Earlier answer']]);
  });

  it('starts the mirror over when the latest turn is replaced by an edit', () => {
    const page = setup();
    page.tick();
    const turns = page.doc.querySelectorAll('[data-virtualized-turn]');
    turns[1].remove();
    page.addTurn('turn-2b', 'Edited question', '<p>New answer</p>');
    page.tick();
    const last = page.updates().at(-1);
    expect(last.reset).toBe(true);
    expect(last.messages.map((m) => m.markdown)).toEqual([expect.stringContaining('Reply with one short'), expect.stringContaining('Here are'), 'Edited question', 'New answer']);
  });

  it('runs the first PowerShell block of a new reply in Agentic mode, using the exact code', async () => {
    const page = setup();
    await expect(page.request('agentic', { on: true })).resolves.toMatchObject({ ok: true });
    page.addTurn('turn-3', 'Check two things', '<p>Step:</p>' + block('powershell', 'Get-Date\nGet-Location'));
    for (let i = 0; i < 4; i++) page.tick();
    const runs = page.calls.filter((c) => c.type === 'awt:run.any');
    expect(runs.map((c) => c.command)).toEqual(['Get-Date\nGet-Location']);
    expect(runs[0]).toMatchObject({ lang: 'powershell' });
  });

  it('sends a desktop message through ChatGPT’s composer and stops an answer', async () => {
    const page = setup();
    await expect(page.request('send', { text: 'Run the tests again' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['Run the tests again']);

    const stop = page.stopButton();
    page.tick();
    expect(page.state().busy).toBe(true);
    await expect(page.request('send', { text: 'again' })).resolves.toMatchObject({ ok: false, message: 'ChatGPT is still answering. Wait for it, or press Stop.' });
    let clicked = false;
    stop.addEventListener('click', () => { clicked = true; stop.remove(); });
    await expect(page.request('stop')).resolves.toMatchObject({ ok: true });
    expect(clicked).toBe(true);
    await expect(page.request('stop')).resolves.toMatchObject({ ok: false, message: 'ChatGPT is not working on anything right now.' });
  });

  it('offers the Think switch as two models and flips it', async () => {
    const page = setup();
    const think = page.composer.querySelector('button[aria-pressed]');
    think.addEventListener('click', () => think.setAttribute('aria-pressed', think.getAttribute('aria-pressed') === 'true' ? 'false' : 'true'));
    const list = await page.request('models');
    expect(list).toMatchObject({ ok: true, current: 'Auto' });
    expect(list.models.map((m) => [m.id, m.label, m.selected, m.locked])).toEqual([['chatgpt-auto', 'Auto', true, false], ['chatgpt-think', 'Think', false, false]]);
    await expect(page.request('model', { id: 'chatgpt-think' })).resolves.toMatchObject({ ok: true, current: 'Think' });
    expect(think.getAttribute('aria-pressed')).toBe('true');
    await expect(page.request('model', { id: 'chatgpt-think' })).resolves.toMatchObject({ ok: true, current: 'Think' });
    expect(think.getAttribute('aria-pressed')).toBe('true');
    await expect(page.request('model', { id: 'chatgpt-auto' })).resolves.toMatchObject({ ok: true, current: 'Auto' });
  });

  // The paid model picker, from markup captured on chatgpt.com: "Select
  // ChatGPT model" opens a menu whose Power slider moves with the arrow keys
  // (a stop can change the model as well as the effort) and whose header
  // switches to the model list. This stands in for ChatGPT's own scripts.
  const PICKER = fs.readFileSync(path.join(__dirname, 'fixtures', 'chatgpt-model-picker.html'), 'utf8');
  const STOPS = {
    Default: [['GPT-6 Luna', 'high', 'High'], ['GPT-6.2 Sol', 'low', 'Light'], ['GPT-6.2 Sol', 'medium', 'Medium'], ['GPT-6.2 Astra', 'low', 'Light'], ['GPT-6.2 Astra', 'medium', 'Medium']],
    'GPT-6 Sol': [['GPT-6 Sol', 'low', 'Light'], ['GPT-6 Sol', 'high', 'High']]
  };
  function paidPicker(page) {
    const { doc, send } = page;
    const holder = new page.win.DOMParser().parseFromString(PICKER, 'text/html');
    const picker = doc.importNode(holder.querySelector('[data-composer-model-picker]'), true);
    send.parentElement.insertBefore(picker, send);
    const button = picker.querySelector('button');
    const closedHtml = button.innerHTML;
    const plan = { model: 'Default', stop: 1, keys: [], menu: null };
    const stop = () => STOPS[plan.model][plan.stop];
    // The button shows the model and effort; while the menu is open it reads "Select model".
    const paint = () => {
      const [model, key] = stop();
      button.setAttribute('data-selected-reasoning-effort', key);
      if (plan.menu) { button.innerHTML = '<span>Select model</span>'; } else {
        button.innerHTML = closedHtml;
        button.querySelector('[data-model-selection-label] span span').textContent = model;
        button.querySelector('[data-model-selection-label]').parentElement.nextElementSibling.firstElementChild.textContent = stop()[2];
      }
      if (!plan.menu) return;
      const m = plan.menu;
      const header = m.querySelector('[data-model-picker-view-toggle]');
      header.querySelector('[data-model-selection-label] span span').textContent = model;
      header.querySelector('[data-power-disabled]').textContent = stop()[2];
      const slider = m.querySelector('[role="slider"]');
      slider.setAttribute('aria-valuemax', String(STOPS[plan.model].length - 1));
      slider.setAttribute('aria-valuenow', String(plan.stop));
      m.querySelector('[role="status"]').textContent = `${stop()[2]}, ${plan.stop + 1} of ${STOPS[plan.model].length}.`;
      m.querySelectorAll('[role="menuitemradio"]').forEach((item) => {
        item.setAttribute('aria-checked', String(item.textContent.startsWith(plan.model)));
      });
    };
    const close = () => {
      if (plan.menu) plan.menu.remove();
      plan.menu = null;
      button.setAttribute('aria-expanded', 'false');
      paint();
    };
    button.addEventListener('click', () => {
      if (plan.menu) { close(); return; }
      plan.menu = doc.importNode(holder.querySelector('#model-menu').content.firstElementChild, true);
      doc.body.appendChild(plan.menu);
      button.setAttribute('aria-expanded', 'true');
      const [main, list] = plan.menu.querySelectorAll('[role="group"] > div');
      plan.menu.querySelector('[data-model-picker-view-toggle]').addEventListener('click', () => {
        main.setAttribute('aria-hidden', 'true'); main.setAttribute('inert', '');
        list.setAttribute('aria-hidden', 'false'); list.removeAttribute('inert');
      });
      plan.menu.querySelector('[data-reasoning-slider]').addEventListener('keydown', (e) => {
        plan.keys.push(e.key);
        const last = STOPS[plan.model].length - 1;
        if (e.key === 'ArrowRight') plan.stop = Math.min(last, plan.stop + 1);
        if (e.key === 'ArrowLeft') plan.stop = Math.max(0, plan.stop - 1);
        paint();
      });
      plan.menu.querySelectorAll('[role="menuitemradio"]').forEach((item) => item.addEventListener('click', () => {
        if (item.closest('[inert]')) return; // hidden view: not clickable
        plan.model = item.querySelector('span').textContent;
        plan.stop = 0;
        close();
      }));
      paint();
    });
    doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    paint();
    plan.open = () => Boolean(plan.menu);
    return plan;
  }

  it('reads a paid plan’s models and Power stops from ChatGPT’s model menu', async () => {
    const page = setup();
    const plan = paidPicker(page);
    page.tick();
    expect(page.state().model).toBe('GPT-6.2 Sol · Light');
    const list = await page.request('models');
    expect(list).toMatchObject({ ok: true, current: 'GPT-6.2 Sol · Light' });
    const models = list.models.filter((m) => m.group === 'Model');
    expect(models.map((m) => m.label)).toEqual(['Default', 'GPT-6.2 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Sol', 'GPT-6.1 Terra',
      'GPT-6 Astra', 'GPT-6 Sol', 'GPT-6 Luna', 'GPT-5.6 Sol', 'GPT-5.6 Terra', 'GPT-5.6 Luna']);
    expect(models[0]).toMatchObject({ id: 'Default', detail: 'Recommended set of models', selected: true, locked: false });
    expect(models[8]).toMatchObject({ detail: 'Leaving on December 23', selected: false });
    // Each stop is named by stepping through it, and the slider is put back.
    expect(list.models.filter((m) => m.group === 'Power').map((m) => [m.id, m.label, m.selected])).toEqual([
      ['effort:0', 'GPT-6 Luna · High', false],
      ['effort:1', 'GPT-6.2 Sol · Light', true],
      ['effort:2', 'GPT-6.2 Sol · Medium', false],
      ['effort:3', 'GPT-6.2 Astra · Light', false],
      ['effort:4', 'GPT-6.2 Astra · Medium', false]
    ]);
    expect(plan.stop).toBe(1);
    expect(plan.open()).toBe(false);
    // The second time, the names are known: no stepping.
    plan.keys.length = 0;
    await expect(page.request('models')).resolves.toMatchObject({ ok: true });
    expect(plan.keys).toEqual([]);
  });

  it('moves the Power slider and switches the model on a paid plan', async () => {
    const page = setup();
    const plan = paidPicker(page);
    await expect(page.request('model', { id: 'effort:3' })).resolves.toMatchObject({ ok: true, current: 'GPT-6.2 Astra · Light' });
    expect(plan.keys).toEqual(['ArrowRight', 'ArrowRight']);
    expect(plan.open()).toBe(false);
    await expect(page.request('model', { id: 'effort:9' })).resolves.toMatchObject({ ok: false, message: 'That thinking effort is not available for this model.' });
    expect(plan.open()).toBe(false);
    await expect(page.request('model', { id: 'GPT-6 Sol' })).resolves.toMatchObject({ ok: true, current: 'GPT-6 Sol · Light' });
    expect(plan.model).toBe('GPT-6 Sol');
    expect(plan.open()).toBe(false);
    await expect(page.request('model', { id: 'GPT-9' })).resolves.toMatchObject({ ok: false, message: 'That model is not in ChatGPT’s menu any more.' });
    expect(plan.open()).toBe(false);
  });

  it('reports the model and effort ChatGPT’s Chat-mode button shows', () => {
    const page = setup();
    const picker = page.doc.createElement('div');
    picker.setAttribute('data-composer-model-picker', '');
    picker.innerHTML = '<button type="button" aria-label="Select ChatGPT model" aria-expanded="false" data-selected-reasoning-effort="medium">' +
      '<span data-model-selection-label="gpt-6-thinking">6</span><span>Medium</span></button>';
    page.send.parentElement.appendChild(picker);
    const button = picker.querySelector('button');
    page.tick();
    expect(page.state().model).toBe('GPT-6 · Medium');
    // Open in the browser, the button reads "Select model": keep the name.
    button.setAttribute('aria-expanded', 'true');
    button.textContent = 'Select model';
    page.tick();
    expect(page.state().model).toBe('GPT-6 · Medium');
    // Back on the default model, the button shows only the effort.
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('data-selected-reasoning-effort', 'high');
    button.innerHTML = '<span>High</span>';
    page.tick();
    expect(page.state().model).toBe('High');
  });

  it('keeps Agentic on when a new chat moves from / to /c/<id>', async () => {
    const page = setup({ url: 'https://chatgpt.com/' });
    await page.request('agentic', { on: true });
    page.win.history.pushState({}, '', '/c/new-id');
    page.tick();
    expect(page.state().agentic).toBe(true);
    page.win.history.pushState({}, '', '/c/other-chat');
    page.tick();
    expect(page.state().agentic).toBe(false);
    expect(page.doc.querySelector('#awt-panel .awt-out').textContent)
      .toContain('Agentic mode turned off because the tab moved to another chat (/c/new-id to /c/other-chat).');
  });

  it('keeps Agentic on through the local address ChatGPT gives a new chat first', async () => {
    const page = setup({ url: 'https://chatgpt.com/' });
    await page.request('agentic', { on: true });
    page.win.history.pushState({}, '', '/c/local-chatgpt%3A6951b136-0c66');
    page.tick();
    page.win.history.pushState({}, '', '/c/6b10561f-b118');
    page.tick();
    expect(page.state()).toMatchObject({ agentic: true, chatId: '6b10561f-b118' });
    page.win.history.pushState({}, '', '/c/local-chatgpt%3Aaaaa');
    page.tick();
    expect(page.state().agentic).toBe(false);
  });

  it('ignores a hidden leftover composer that still shows Stop', async () => {
    const page = setup();
    // ChatGPT can keep its start-page composer, hidden, after a chat begins.
    const stale = page.composer.cloneNode(true);
    stale.setAttribute('data-composer-placement', 'home');
    stale.querySelector('button[type="submit"]').insertAdjacentHTML('afterend', '<button type="button" aria-label="Stop"></button>');
    page.composer.parentElement.appendChild(stale);
    Object.defineProperty(page.composer, 'offsetParent', { value: page.doc.body });
    page.tick();
    expect(page.state().busy).toBe(false);
    await expect(page.request('send', { text: 'hello' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['hello']);
  });

  it('types again when the page puts an old draft back before Send', async () => {
    const page = setup();
    const insert = page.doc.execCommand;
    let first = true;
    page.doc.execCommand = (command, ui, value) => {
      if (command === 'insertText' && first) { first = false; return insert('insertText', ui, 'Reply with the single word: pong'); }
      return insert(command, ui, value);
    };
    await expect(page.request('send', { text: 'do a pwd command' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['do a pwd command']);
  });

  it('types into the composer, not into a code editor inside a reply', async () => {
    const page = setup();
    // ChatGPT's Python blocks are editable text boxes too, and come first.
    const editor = page.doc.querySelector('[data-language="python"]');
    Object.defineProperty(editor, 'offsetParent', { value: page.doc.body });
    Object.defineProperty(editor, 'isContentEditable', { value: true });
    await expect(page.request('send', { text: 'hello' })).resolves.toMatchObject({ ok: true });
    expect(page.sent).toEqual(['hello']);
    expect(editor.textContent).toBe('print("hi")');
  });
});
