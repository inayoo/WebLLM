/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * LLM2Shell desktop renderer. Every Gemini, ChatGPT, Claude or DeepSeek tab with the extension is a chat:
 * its conversation (mirrored by the extension), files the agent produced, a
 * live terminal, and a media gallery. "New chat" opens a Gemini or ChatGPT tab, briefs
 * it for Agentic mode, and then sends your first message. Talks to the
 * bridge through window.llm2shell (see preload.js).
 */
(function () {
  'use strict';

  var api = window.llm2shell;
  var md = window.LLM2ShellMarkdown;

  var MAX_RUNS = 200;
  var MAX_RUN_CHARS = 200000;
  var MAX_SEND_BYTES = 30 * 1024 * 1024;
  var CARD_LIMIT = 200;
  var NEW_TAB_TIMEOUT = 30000;
  var PAGE_READY_TIMEOUT = 10000; // for the page to draw its message box
  var BRIEFING_TIMEOUT = 90000;

  var AGENT_PROMPT = /^LLM2Shell (Agentic mode|Auto-run any|manual command mode|read-only Auto-run|Folder writes mode) is active/;
  // Messages the extension sends to the AI on its own: a result note, the
  // sandbox refusing a write, a reply with more than one shell block, or the
  // plain-text report when a file could not be attached. A message you
  // queued goes in front of them, so they can start after a blank line.
  var AUTO_NOTE = /(^|\n\n)(?=LLM2Shell result attached as |Not allowed: the sandbox is on|Not executed: your reply had \d+ shell blocks|### LLM2Shell result\b)/;
  var GITHUB_URL = 'https://github.com/inayoo/WebLLM';
  // Earlier versions ended every Agentic message with a reminder; older chats
  // still hold them, hidden from view.
  var SHELL_REMINDER_RE = /\s*\(WebLLM: you can run shell commands on my computer\.[^)]*\)/g;
  // While apps the AI started keep running, each message you send says so.
  var APPS_REMINDER_RE = /\s*\(WebLLM: (background apps still running:|this chat is near)[^)]*\)/g;
  // Notes WebLLM passes to the AI out of your view (a branch switch).
  var HIDDEN_NOTE_RE = /\s*\(WebLLM note: [^)]*\)/g;
  // What WebLLM saved of an earlier chat, sent along with your message.
  var EARLIER_CHAT_RE = /\s*\\?\[Earlier chat\\?\][\s\S]*?\\?\[End of earlier chat\\?\]/;
  function withoutNotes(text) { return String(text || '').replace(HIDDEN_NOTE_RE, '').replace(APPS_REMINDER_RE, '').replace(SHELL_REMINDER_RE, ''); }
  function readResultsText() {
    try { return JSON.parse(store.get('llm2shell.resultsText') || '{}') || {}; } catch (e) { return {}; }
  }

  var store = {
    get: function (key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } },
    set: function (key, value) { try { window.localStorage.setItem(key, value); } catch (e) { /* unavailable */ } }
  };

  var state = {
    status: { state: 'connecting' },
    hello: null,
    bridgeOwned: false,    // the app started the bridge, so it can turn it off
    bridgeStarting: false,
    autoStartChecked: false,
    extensions: null,      // browsers with the extension connected (null: not known yet)
    tabs: new Map(),       // key -> tab state from the extension
    sessions: new Map(),   // key -> session
    order: [],
    active: null,          // null = the "new chat" screen
    picked: false,         // the user chose a chat or New chat at least once
    panel: 'environment',  // the side panel opens on Environment
    drawer: store.get('llm2shell.drawer') !== 'closed',
    apps: [],              // background apps the AI started (llm2shell start)
    git: new Map(),        // folder -> { info, at } for the Environment panel
    branchMenu: false,
    settingsSection: 'general',
    resultsText: readResultsText(), // site -> true: results go back as text
    newMode: 'agentic',    // every new chat starts in Agentic mode
    newModel: null,        // { id, label } chosen on the new chat screen
    newWorkspace: store.get('llm2shell.workspace') || '', // folder new chats open in
    modelCaches: {},       // site -> last model list read from a tab of that site
    newSite: /^(chatgpt|claude|deepseek)$/.test(store.get('llm2shell.newSite') || '') ? store.get('llm2shell.newSite') : 'gemini', // where New chat opens
    newSwitches: readNewSwitches(), // DeepThink / Search for a new DeepSeek chat
    newSitePicked: false,  // a new chat needs its AI chosen under Models first
    needModel: false,      // Send was pressed before choosing one
    sidebar: store.get('llm2shell.sidebar') !== 'closed',
    pendingNew: null,      // a new chat being set up
    needAway: null,        // tabId of a page put away with the window's x
    lostView: null,        // { key, tabId } of the open chat whose page went off to sign in
    pinned: true,
    composerFiles: [],
    takenImages: [],         // pictures whose mark you took out of the text: undo brings them back
    sending: false,
    sandbox: store.get('llm2shell.sandbox') !== 'off', // the AI may write only in its folder and temp
    bubble: store.get('llm2shell.bubble') || '',      // your chat bubble colour ('' = default)
    appSites: loadAppSites(), // site -> true: its new chats run in the browser inside the app
    appViews: new Map(), // tabId -> page state of chats running inside the app
    looseView: null,     // a page opened in the Browser panel that is not the selected chat
    home: ''
  };

  // ------------------------------------------------------------- helpers
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(label, cls, title) {
    var b = el('button', cls || 'btn', label);
    b.type = 'button';
    if (title) b.title = title;
    return b;
  }
  function fileUrl(file) {
    return 'file:///' + encodeURI(String(file).replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F');
  }
  function formatBytes(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function stripAnsi(text) {
    return String(text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '').replace(/\r(?!\n)/g, '\n');
  }
  function randomId(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function isImage(type) { return /^image\/(png|jpe?g|gif|webp|bmp|svg\+xml)$/i.test(type || ''); }
  function langFor(name) {
    var ext = (String(name).split('.').pop() || '').toLowerCase();
    var map = { js: 'javascript', mjs: 'javascript', ts: 'typescript', py: 'python', ps1: 'powershell', sh: 'bash', md: 'markdown', yml: 'yaml', rs: 'rust', rb: 'ruby', cs: 'csharp' };
    return map[ext] || ext || 'text';
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---------------------------------------------------------------- sites
  // The AI sites a chat can live on, each with its mark: a four-point spark
  // for Gemini, and the OpenAI and Claude logos (paths from Simple Icons
  // 13.21.0, CC0; the logos are their owners' trademarks).
  var CLAUDE_PATH = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z';
  var OPENAI_PATH = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';
  var SITES = {
    gemini: {
      name: 'Gemini',
      icon: '<img src="icons/gemini.svg" alt="" draggable="false">',
      host: 'gemini.google.com'
    },
    chatgpt: {
      name: 'ChatGPT',
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + OPENAI_PATH + '"/></svg>',
      host: 'chatgpt.com'
    },
    claude: {
      name: 'Claude',
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + CLAUDE_PATH + '"/></svg>',
      host: 'claude.ai'
    },
    local: {
      name: 'Qwen4 35B',
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>',
      host: 'On this PC · private, works offline'
    },
    deepseek: {
      name: 'DeepSeek',
      icon: '<img src="icons/deepseek.png" alt="" draggable="false">',
      host: 'chat.deepseek.com'
    }
  };
  // While a chat works its icon moves: Gemini's star turns its colours and
  // spins, Claude walks, DeepSeek's whale swims. ChatGPT keeps the spinner.
  var WORKING_ICONS = {
    gemini: '<img src="icons/gemini-working.svg" alt="" draggable="false">',
    claude: '<img src="icons/claude-working.svg" alt="" draggable="false">',
    deepseek: '<img src="icons/deepseek-working.png" alt="" draggable="false">'
  };
  // Working: answering, a command running or its result on the way, or a
  // message of yours still waiting for its answer.
  function isWorking(tab) {
    if (!tab) return false;
    if (tab.busy || tab.working) return true;
    var s = state.sessions.get(tab.key);
    return Boolean(s && (s.sendingAt || (s.waitingFor && Date.now() - s.waitingSince < 10 * 60 * 1000)));
  }
  function siteOf(tab) { return tab && SITES[tab.site] ? tab.site : (tab ? 'gemini' : state.newSite); }
  // The name of the AI a chat talks to: the given tab, else the open chat,
  // else the one a new chat would open in.
  var GLOBE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5z"/></svg>';
  function ai(tab) {
    if (tab === undefined) tab = activeTab();
    return SITES[siteOf(tab)].name;
  }
  function siteIcon(site, working) {
    var moving = Boolean(working && WORKING_ICONS[site]);
    var span = el('span', 'site-icon ' + site + (moving ? ' working' : ''));
    span.innerHTML = moving ? WORKING_ICONS[site] : SITES[site] ? SITES[site].icon : '';
    span.title = SITES[site] ? SITES[site].name : '';
    return span;
  }
  // A reply's avatar: the site's mark. Gemini and Claude also carry their
  // moving icon, shown instead of the mark while the reply is being written.
  function avatarFor(s) {
    var site = siteOf((s && state.tabs.get(s.key)) || {});
    var node = el('div', 'avatar ' + site);
    node.innerHTML = SITES[site].icon;
    if (WORKING_ICONS[site]) {
      var moving = el('span', 'avatar-working');
      moving.innerHTML = WORKING_ICONS[site];
      node.appendChild(moving);
    }
    return node;
  }
  function modelCache() { return state.modelCaches[siteOf(activeTab())] || []; }

  function toast(message, bad) {
    var t = el('div', 'toast' + (bad ? ' bad' : ''), message);
    $('toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, bad ? 7000 : 3500);
  }

  // opts.checkbox: a label for a checkbox under the text; its state is left
  // in opts.checked when the dialog closes. opts.wide: a wider dialog.
  function confirmDialog(title, paragraphs, yes, no, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var modal = $('modal');
      modal.innerHTML = '';
      var dialog = el('div', 'dialog' + (opts.wide ? ' wide' : ''));
      dialog.appendChild(el('h2', '', title));
      paragraphs.forEach(function (p) {
        if (Array.isArray(p)) {
          var list = el('ul', 'dialog-list');
          p.forEach(function (item) { list.appendChild(el('li', '', item)); });
          dialog.appendChild(list);
        } else {
          dialog.appendChild(el('p', '', p));
        }
      });
      var box = null;
      if (opts.checkbox) {
        var label = el('label', 'dialog-check');
        box = el('input');
        box.type = 'checkbox';
        label.appendChild(box);
        label.appendChild(el('span', '', opts.checkbox));
        dialog.appendChild(label);
      }
      if (opts.warning) {
        var warn = el('div', 'dialog-warn');
        warn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/></svg>';
        warn.appendChild(el('span', '', opts.warning));
        dialog.appendChild(warn);
      }
      var actions = el('div', 'dialog-actions');
      var noBtn = button(no || 'Cancel', 'btn');
      var yesBtn = button(yes || 'OK', 'btn');
      actions.appendChild(noBtn);
      actions.appendChild(yesBtn);
      dialog.appendChild(actions);
      modal.appendChild(dialog);
      modal.hidden = false;
      function close(answer) {
        if (box) opts.checked = box.checked;
        modal.hidden = true;
        modal.innerHTML = '';
        document.removeEventListener('keydown', onKey, true);
        resolve(answer);
      }
      function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(false); } }
      document.addEventListener('keydown', onKey, true);
      noBtn.onclick = function () { close(false); };
      yesBtn.onclick = function () { close(true); };
      modal.onclick = function (e) { if (e.target === modal) close(false); };
      yesBtn.focus();
    });
  }

  function viewImage(path) {
    var modal = $('modal');
    modal.innerHTML = '';
    var wrap = el('div', 'viewer');
    var img = el('img');
    img.src = fileUrl(path);
    img.dataset.path = path;
    wrap.appendChild(img);
    modal.appendChild(wrap);
    modal.hidden = false;
    modal.onclick = function () { modal.hidden = true; modal.innerHTML = ''; };
  }

  // Ask the tab to do something. Resolves with the reply; never rejects.
  function req(key, action, payload, timeoutMs) {
    if (isLocalKey(key)) return localReq(key, action, payload || {});
    if (!key) return Promise.resolve({ ok: false, message: 'No chat is selected.' });
    return api.request({ type: 'tab.request', key: key, action: action, payload: payload || {} }, timeoutMs).then(function (reply) {
      // A tab that does not answer at all needs a look in the browser.
      if (reply && !reply.ok && /did not answer in time/.test(reply.message || '')) {
        noteTabTrouble(key, 'The ' + ai(state.tabs.get(key) || null) + ' tab did not answer the app. The browser may have paused it in the background, or the page is still loading.');
      }
      return reply;
    });
  }
  function tabRequest(action, payload, timeoutMs) {
    return req(state.active, action, payload, timeoutMs).then(function (reply) {
      if (!reply.ok) toast(reply.message || 'The browser did not do that.', true);
      else if (reply.message) toast(reply.message);
      return reply;
    });
  }

  // Send a message to the bridge itself and wait for the answer with the same
  // reqId (session.created, or error). Resolves with the message; never rejects.
  var bridgeWaiters = new Map();
  function bridgeCall(msg, timeoutMs) {
    var reqId = randomId('dq_');
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        bridgeWaiters.delete(reqId);
        resolve({ type: 'error', message: 'The bridge did not answer.' });
      }, timeoutMs || 10000);
      bridgeWaiters.set(reqId, function (reply) { clearTimeout(timer); resolve(reply); });
      api.send(Object.assign({}, msg, { reqId: reqId })).then(function (ok) {
        if (ok || !bridgeWaiters.has(reqId)) return;
        bridgeWaiters.delete(reqId);
        clearTimeout(timer);
        resolve({ type: 'error', message: 'The bridge is not connected.' });
      });
    });
  }

  // ----------------------------------------------------------- workspace
  // Open folder gives a chat its own terminal session that starts in the
  // chosen folder, and tells Gemini to work there.
  function folderName(dir) {
    var parts = String(dir || '').replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || String(dir || '');
  }
  function sessionCwd(tab) {
    if (!tab || !tab.sessions) return '';
    var current = tab.sessions.filter(function (x) { return x.id === tab.sessionId; })[0];
    return (current && current.type !== 'ssh' && current.cwd) || '';
  }
  // The folder shown on the chip: the chat's workspace, else where its shell starts.
  function workspaceOf(tab) {
    if (!tab) return state.newWorkspace;
    return tab.workspace || sessionCwd(tab);
  }

  function workspaceNote(dir) {
    return 'LLM2Shell: I opened the workspace folder `' + dir + '`. From now on commands start there. Work inside this folder and treat it as the project root.';
  }

  function pickWorkspace() {
    if (!online()) { toast('The bridge is not connected.', true); return Promise.resolve(false); }
    if (!api.pickFolder) return Promise.resolve(false);
    var key = state.active;
    var tab = activeTab();
    return api.pickFolder(workspaceOf(tab) || undefined).then(function (dir) {
      if (!dir) return false;
      if (!key) {
        setDefaultFolder(dir);
        toast('New chats open in ' + dir);
        return true;
      }
      return useWorkspace(key, dir).then(function (ok) {
        if (ok) toast('Terminal now starts in ' + dir);
        return ok;
      });
    });
  }

  function useWorkspace(key, dir) {
    return bridgeCall({ type: 'session.create', name: folderName(dir), cwd: dir }).then(function (reply) {
      if (reply.type !== 'session.created' || !reply.session) throw new Error(reply.message || 'Could not open that folder.');
      var sess = reply.session;
      return req(key, 'session', { sessionId: sess.id, session: sess, workspace: sess.cwd }).then(function (r) {
        if (!r.ok) {
          api.send({ type: 'session.kill', reqId: randomId('dk_'), sessionId: sess.id });
          throw new Error(r.message || 'The chat did not take the folder.');
        }
        return sess;
      });
    }).then(function (sess) {
      var s = session(key);
      var tab = state.tabs.get(key);
      if (tab) {
        tab.workspace = sess.cwd;
        tab.sessionId = sess.id;
        tab.sessions = (tab.sessions || []).filter(function (x) { return x.id !== sess.id; })
          .concat([{ id: sess.id, name: sess.name, type: sess.type, cwd: sess.cwd }]);
      }
      s.lastCwd = sess.cwd;
      // A chat that already has the LLM2Shell briefing learns about the
      // change with your next message; a new chat gets it in the briefing.
      s.workspaceNote = hasBriefing(s) ? workspaceNote(sess.cwd) : '';
      var empty = s.termEl.querySelector('.term-empty');
      if (empty) empty.remove();
      var line = el('div', 'run');
      line.appendChild(el('div', 'run-foot ok', 'Workspace: ' + sess.cwd));
      s.termEl.appendChild(line);
      renderAll();
      followTerm(s);
      return true;
    }).catch(function (error) {
      toast(error.message, true);
      return false;
    });
  }

  function renderWorkspace() {
    var tab = activeTab();
    var s = activeSession();
    // A chat shows where its shell is now (after any cd), else its workspace.
    var dir = tab ? ((s && s.lastCwd) || workspaceOf(tab)) : workspaceOf(tab);
    if (!tab && !dir && currentMode() === 'agentic') dir = defaultFolder();
    var box = $('workspace');
    box.hidden = !dir;
    $('workspace-name').textContent = dir ? folderName(dir) : '';
    var btn = $('btn-workspace');
    btn.title = dir ? (tab ? 'Current folder: ' : 'New chats open in ') + dir + '\nClick to open another folder' : '';
    btn.disabled = !online() || Boolean(state.pendingNew);
    // Forgetting the folder applies to new chats only.
    $('btn-workspace-clear').hidden = Boolean(tab) || !state.newWorkspace;
  }

  // ------------------------------------------------------------ sessions
  function session(key) {
    var s = state.sessions.get(key);
    if (s) return s;
    s = {
      key: key, chatId: null, messages: new Map(), cards: [], messageMedia: new Map(), unread: 0, busy: false, historyAsked: false, thinkShown: new Map(),
      runs: new Map(), termHistory: [], termIndex: 0, lastCwd: '',
      chatEl: el('div', 'chat-view'), termEl: el('div', 'term-view'), mediaEl: el('div', 'media-view'),
      termPinned: true, termScroll: 0 // the terminal follows new output until scrolled up
    };
    s.chatEl.hidden = s.termEl.hidden = s.mediaEl.hidden = true;
    s.termEl.appendChild(el('div', 'term-empty', 'Commands this chat runs appear here as they happen: Agentic steps, Run buttons, and your own commands below.'));
    s.mediaEl.appendChild(el('div', 'term-empty', 'Screenshots and files from this chat appear here.'));
    $('chat-views').appendChild(s.chatEl);
    $('term-views').appendChild(s.termEl);
    $('media-views').appendChild(s.mediaEl);
    state.sessions.set(key, s);
    return s;
  }
  function activeSession() { return state.active ? state.sessions.get(state.active) : null; }
  function activeTab() { return state.active ? state.tabs.get(state.active) : null; }
  function hasBriefing(s) {
    var found = false;
    s.messages.forEach(function (m) { if (m.role === 'user' && (AGENT_PROMPT.test(m.markdown || '') || firstMessage(m.markdown))) found = true; });
    return found;
  }
  // The two parts of a new chat's first message (LLM2ShellFirstMessage in
  // browser/content/prompt.js), or null for any other message.
  var FIRST_MESSAGE = /^\s*Task: [\s\S]*?This message has two parts\.[\s\S]*?\\?\[Part 1: my task\\?\]\s*([\s\S]*?)\s*\\?\[Part 2: system prompt\\?\]\s*(LLM2Shell Agentic mode is active[\s\S]*)$/;
  function firstMessage(text, sent) {
    text = String(text || '');
    var m = FIRST_MESSAGE.exec(text);
    if (m) return { task: m[1] === 'See the attached files.' ? '' : m[1], prompt: m[2] };
    // A page can draw this long message in pieces, or cut off, before all of it
    // is there. The instructions are never a part of what you wrote.
    if (sent == null && !/^\s*Task: [\s\S]*?This message has two parts/.test(text)) return null;
    if (!/^\s*Task: |This message has two parts|LLM2Shell Agentic mode is active/.test(text)) return null;
    var part = /\\?\[Part 1: my task\\?\]\s*([\s\S]*?)\s*\\?\[Part 2/.exec(text);
    var gist = /^\s*Task: ([\s\S]*?)\s*(?:This message has two parts|$)/.exec(text);
    return { task: sent != null ? sent : part ? part[1] : gist ? gist[1] : '', prompt: '' };
  }
  // A chat with no messages yet gets its instructions with your first one:
  // sent alone, they would name the chat after the AI's answer, "Ready".
  function briefsFirst(key) {
    var tab = state.tabs.get(key);
    var s = state.sessions.get(key);
    return Boolean(tab && s && tab.briefs && !isLocalKey(key) && !s.messages.size && (!tab.chatId || tab.chatId === 'new'));
  }

  function selectSession(key) {
    if (key && !state.tabs.has(key)) return;
    state.active = key || null;
    state.lostView = null;
    state.picked = true;
    state.sessions.forEach(function (s, k) {
      var on = k === state.active;
      s.chatEl.hidden = s.termEl.hidden = s.mediaEl.hidden = !on;
    });
    var s = activeSession();
    if (s) {
      s.unread = 0;
      if (!s.historyAsked) requestHistory(s);
    }
    renderAll();
    state.pinned = true;
    scrollToBottom(true);
    $('input').focus();
  }

  function requestHistory(s) {
    s.historyAsked = true;
    req(s.key, 'history').then(function (reply) { if (!reply.ok) s.historyAsked = false; });
  }

  // Each tab sends results as a .md file or as text, as set per AI.
  var prefsAsked = new Map(); // key -> the value last asked for
  function syncPrefs(tab) {
    if (!online() || tab.connected === false) return;
    var want = state.resultsText[siteOf(tab)] !== false; // text unless set to a file
    if (Boolean(tab.resultsAsText) === want || prefsAsked.get(tab.key) === want) return;
    prefsAsked.set(tab.key, want);
    req(tab.key, 'prefs', { resultsAsText: want }).then(function (r) {
      if (!r || !r.ok) prefsAsked.delete(tab.key);
    });
  }
  function setResultsText(site, on) {
    state.resultsText[site] = on;
    store.set('llm2shell.resultsText', JSON.stringify(state.resultsText));
    state.tabs.forEach(function (t) { prefsAsked.delete(t.key); syncPrefs(t); });
    renderSettings();
  }

  function setTabs(list) {
    var seen = new Set();
    var open = inAppKey(state.active) ? state.tabs.get(state.active) : null;
    state.bridgeTabs = (list || []).filter(function (tab) { return !isLocalKey(tab.key); });
    state.bridgeTabs.concat(localTabs()).forEach(function (tab) {
      seen.add(tab.key);
      state.tabs.set(tab.key, tab);
      if (state.order.indexOf(tab.key) === -1) state.order.push(tab.key);
      syncPrefs(tab);
      session(tab.key).busy = tab.busy;
    });
    state.order = state.order.filter(function (key) {
      if (seen.has(key)) return true;
      state.tabs.delete(key);
      var s = state.sessions.get(key);
      if (s) { s.chatEl.remove(); s.termEl.remove(); s.mediaEl.remove(); state.sessions.delete(key); }
      return false;
    });
    if (state.active && !state.tabs.has(state.active)) {
      // A page inside the app that left to sign in comes back as the same chat.
      if (open && state.appViews.has(open.tabId)) state.lostView = { key: state.active, tabId: open.tabId };
      state.active = null;
    }
    if (state.lostView && state.tabs.has(state.lostView.key)) { selectSession(state.lostView.key); return; }
    if (!state.active && !state.picked && !state.pendingNew && state.order.length) { selectSession(sidebarOrder()[0]); return; }
    advanceNewChat();
    checkTabs();
    checkLost();
    state.sessions.forEach(function (s) { renderWaiting(s); });
    renderAll();
  }

  // ---------------------------------------------------------------- render
  function renderAll() {
    renderSidebarShown();
    renderSidebar();
    renderStatus();
    renderTop();
    renderWelcome();
    renderComposer();
    renderDrawer();
    renderNeed();
  }

  // Rows are kept and updated, not rebuilt, so a chat's spinner keeps
  // turning smoothly while Gemini works.
  var sidebarRows = new Map(); // key -> { item, title, spin, unread, agentic }

  // The icon a chat card shows: its site, and whether it moves.
  function iconKey(tab) { return siteOf(tab) + (isWorking(tab) && WORKING_ICONS[siteOf(tab)] ? ':working' : ''); }

  // Chats by browser (the app's own, "App", last), then by AI in the
  // order of the AI menu. Each group keeps the order its chats came in.
  var folded = (function () {
    try { return JSON.parse(store.get('llm2shell.folded') || '{}') || {}; } catch (e) { return {}; }
  })();
  function chatGroups() {
    var groups = [];
    var byId = {};
    state.order.forEach(function (key) {
      var tab = state.tabs.get(key);
      if (!tab) return;
      var app = tab.browser === APP_BROWSER;
      var id = app ? 'app' : 'browser:' + (tab.browser || 'Browser');
      var group = byId[id];
      if (!group) {
        group = byId[id] = { id: id, label: app ? 'App' : (tab.browser || 'Browser'), app: app, sites: {} };
        groups.push(group);
      }
      var site = siteOf(tab);
      (group.sites[site] = group.sites[site] || []).push(key);
    });
    groups = groups.filter(function (g) { return !g.app; }).concat(groups.filter(function (g) { return g.app; }));
    return groups.map(function (g) {
      return {
        id: g.id, label: g.label,
        sites: Object.keys(SITES).filter(function (site) { return g.sites[site]; })
          .map(function (site) { return { id: g.id + '/' + site, site: site, keys: g.sites[site] }; })
      };
    });
  }
  // The chats in the order the list shows them (Ctrl+1…9 follow it).
  function sidebarOrder() {
    var keys = [];
    chatGroups().forEach(function (g) { g.sites.forEach(function (s) { keys.push.apply(keys, s.keys); }); });
    return keys;
  }
  function toggleFold(id) {
    if (folded[id]) delete folded[id]; else folded[id] = true;
    store.set('llm2shell.folded', JSON.stringify(folded));
    renderSidebar();
  }
  var groupHeads = new Map(); // id -> header element
  function groupHead(id, kind, label, count) {
    var head = groupHeads.get(id);
    if (!head) {
      head = button('', kind === 'group' ? 'chat-group' : 'chat-site');
      head.dataset.group = id;
      head.onclick = function () { toggleFold(id); };
      if (kind === 'group') head.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
      head.appendChild(el('span', 'chat-group-name'));
      if (kind === 'site') head.appendChild(el('span', 'chat-site-count'));
      groupHeads.set(id, head);
    }
    head.classList.toggle('folded', Boolean(folded[id]));
    head.setAttribute('aria-expanded', String(!folded[id]));
    var name = head.querySelector('.chat-group-name');
    if (name.textContent !== label) name.textContent = label;
    var number = head.querySelector('.chat-site-count');
    if (number && number.textContent !== String(count)) number.textContent = String(count);
    head.title = (folded[id] ? 'Show ' : 'Hide ') + (kind === 'group' ? 'the chats in ' + label : 'the ' + label + ' chats');
    return head;
  }

  function renderSidebar() {
    var list = $('tab-list');
    sidebarRows.forEach(function (row, key) {
      if (!state.tabs.has(key)) { row.wrap.remove(); sidebarRows.delete(key); }
    });
    sidebarOrder().forEach(function (key, index) {
      var tab = state.tabs.get(key);
      var s = state.sessions.get(key);
      var row = sidebarRows.get(key);
      if (!row) {
        row = { item: el('button', 'tab-item'), title: el('span', 'tab-title'), spin: el('span', 'tab-spin'),
          unread: el('span', 'tab-dot unread'), agentic: el('span', 'tab-dot agentic'), warn: el('span', 'tab-warn', '!'), site: iconKey(tab) };
        row.item.type = 'button';
        row.item.setAttribute('role', 'option');
        row.agentic.title = 'Agentic mode is on';
        row.icon = siteIcon(siteOf(tab), isWorking(tab));
        row.item.appendChild(row.icon);
        row.item.appendChild(row.title);
        row.item.appendChild(row.spin);
        row.item.appendChild(row.unread);
        row.item.appendChild(row.warn);
        row.item.appendChild(row.agentic);
        row.item.onclick = function () { selectSession(key); };
        // Each chat card has its own close button, shown on hover.
        row.wrap = el('div', 'tab-row');
        row.close = button('', 'tab-close');
        row.close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10"/><path d="M17 7L7 17"/></svg>';
        row.close.onclick = function (e) { e.stopPropagation(); closeChatTab(key); };
        row.wrap.appendChild(row.item);
        row.wrap.appendChild(row.close);
        sidebarRows.set(key, row);
      }
      var active = key === state.active;
      row.item.classList.toggle('active', active);
      row.item.setAttribute('aria-selected', String(active));
      var title = tab.title || 'New chat';
      if (row.title.textContent !== title) row.title.textContent = title;
      if (row.site !== iconKey(tab)) {
        row.site = iconKey(tab);
        var icon = siteIcon(siteOf(tab), isWorking(tab));
        row.item.replaceChild(icon, row.icon);
        row.icon = icon;
      }
      row.item.title = title + ' · ' + ai(tab) + ' in ' + (tab.browser || 'browser') + (index < 9 ? ' (Ctrl+' + (index + 1) + ')' : '');
      // An icon that moves already says the chat is working.
      row.spin.hidden = !tab.busy || Boolean(WORKING_ICONS[siteOf(tab)]);
      row.unread.hidden = Boolean(tab.busy || !(s && s.unread));
      row.agentic.hidden = !tab.agentic;
      var trouble = s && s.problem;
      row.warn.hidden = !trouble;
      if (trouble && row.warn.title !== trouble) row.warn.title = trouble + (inAppKey(key) ? '' : ' Check the browser tab.');
      var closeTip = 'Close this chat’s tab in ' + (tab.browser || 'the browser') + ' (the chat stays in your ' + ai(tab) + ' history)';
      if (row.close.title !== closeTip) { row.close.title = closeTip; row.close.setAttribute('aria-label', 'Close ' + title); }
    });
    // Headers and the chats of unfolded groups, in order; nothing else.
    var wanted = [];
    var live = {};
    chatGroups().forEach(function (g) {
      live[g.id] = true;
      wanted.push(groupHead(g.id, 'group', g.label));
      if (folded[g.id]) return;
      g.sites.forEach(function (s) {
        live[s.id] = true;
        wanted.push(groupHead(s.id, 'site', SITES[s.site].name, s.keys.length));
        if (folded[s.id]) return;
        s.keys.forEach(function (key) { wanted.push(sidebarRows.get(key).wrap); });
      });
    });
    wanted.forEach(function (node, i) {
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
    });
    while (list.children.length > wanted.length) list.lastChild.remove();
    groupHeads.forEach(function (head, id) { if (!live[id]) groupHeads.delete(id); });
    $('btn-new').classList.toggle('on', !state.active);
    $('btn-terminal').classList.toggle('on', state.drawer && state.panel === 'terminal');
    $('btn-media').classList.toggle('on', state.drawer && state.panel === 'media');
  }

  function renderStatus() {
    var box = $('status');
    box.innerHTML = '';
    var st = state.status.state;
    var starting = st !== 'online' && state.bridgeStarting;
    // The switch turns the bridge on and off; its light is the status.
    var on = st === 'online' || starting;
    var sw = button('', 'bridge-switch' + (st === 'online' ? ' ok' : starting || st === 'connecting' ? ' wait' : st === 'auth' ? ' bad' : ''),
      st === 'online' ? (state.bridgeOwned ? 'Turn the bridge off' : 'The bridge is running outside the app (npm start)') :
        starting ? 'The bridge is starting' : 'Turn the bridge on');
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(on));
    sw.setAttribute('aria-label', 'Bridge');
    sw.appendChild(el('span', 'knob'));
    sw.onclick = toggleBridge;
    box.appendChild(sw);
    var text = st === 'online' ? 'Bridge connected' : starting ? 'Starting the bridge…' : st === 'connecting' ? 'Connecting…' :
      st === 'auth' ? 'Bridge token rejected' : st === 'no-token' ? 'Bridge is off' : 'Bridge is off';
    var lines = el('span', 'status-text');
    var label = el('span', 'status-label', text);
    label.title = state.status.message || '';
    lines.appendChild(label);
    if (st === 'online' && state.hello && state.hello.allowAnyCommand) {
      var note = el('span', 'agentic-note');
      note.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"/></svg>';
      note.appendChild(document.createTextNode('Agentic allowed'));
      note.title = 'The bridge accepts Agentic mode. You still turn it on per chat.';
      lines.appendChild(note);
    }
    box.appendChild(lines);
    var tools = el('span', 'status-tools');
    if (st !== 'no-token') {
      var key = button('', 'icon-btn small-icon key-btn', 'Copy the bridge token, to paste in the WebLLM button of your browser’s toolbar');
      key.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9"/><path d="M17 6l3 3"/><path d="M15 8l2 2"/></svg>';
      key.onclick = copyToken;
      tools.appendChild(key);
    }
    if (st === 'online') {
      var reload = button('', 'icon-btn small-icon reload-btn', 'Reload the browser extension and its Gemini, ChatGPT, Claude and DeepSeek tabs (after updating LLM2Shell)');
      reload.innerHTML = '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/></svg>';
      reload.onclick = reloadExtension;
      tools.appendChild(reload);
    }
    if (tools.firstChild) box.appendChild(tools);
  }

  function renderTop() {
    var tab = activeTab();
    var title = $('top-title');
    var sig = tab ? [tab.key, iconKey(tab), tab.title, tab.browser, tab.url].join('|') : '';
    if (title.dataset.sig === sig) sig = null;
    else { title.dataset.sig = sig; title.innerHTML = ''; }
    if (tab && sig !== null) {
      title.appendChild(siteIcon(siteOf(tab), isWorking(tab)));
      title.appendChild(document.createTextNode(tab.title || 'New chat'));
      title.appendChild(el('span', 'sub', ai(tab) + (tab.browser ? ' · ' + browserLabel(tab.browser) : '')));
      title.title = tab.url || '';
    }
    $('btn-open-tab').hidden = !tab || isLocalKey(tab.key); // a chat on this PC has no browser tab
    // Agentic-only options stay out of the way in Chat mode.
    $('btn-refresh').hidden = !tab || currentMode() !== 'agentic' || isLocalKey(tab.key); // its instructions are its system prompt
    $('btn-refresh').disabled = !online();
    $('btn-toggle-terminal').classList.toggle('on', state.drawer && state.panel !== 'browser');
    $('btn-browser').hidden = !api.appBrowserOpen;
    $('btn-browser').classList.toggle('on', state.drawer && state.panel === 'browser');
  }

  // Refresh memory: over a long chat the AI loses track of the briefing it
  // got at the start. This explains that, then sends the briefing for the
  // chat's mode again.
  function refreshMemory() {
    var key = state.active;
    var tab = key && state.tabs.get(key);
    if (!tab) return;
    var name = ai(tab);
    confirmDialog('Refresh ' + name + '’s memory?', [
      'In a long chat, ' + name + ' can forget the WebLLM instructions it got at the start: that it can run shell commands on this computer, how their results come back, which tools it has, and the rules it works by.',
      'This sends those instructions to ' + name + ' again as a new message' + (tab.agentic ? ' (the Agentic briefing)' : ' (for Chat mode)') + '. Nothing in the chat is removed. Use it when ' + name + ' stops writing commands, asks you to run them yourself, or forgets the rules.'
    ], 'Send instructions', 'Cancel').then(function (yes) {
      if (!yes) return;
      var current = state.tabs.get(key);
      if (current && current.busy) { toast(name + ' is still answering. Try again when it is done.', true); return; }
      req(key, 'prompt', {}, 30000).then(function (reply) {
        if (!reply.ok) toast(reply.message || 'Could not send the instructions.', true);
        else toast(name + ' has its instructions again.');
      });
    });
  }

  // Close a chat's browser tab. The conversation itself stays in the AI
  // site's history; the chat leaves the sidebar with its tab.
  function closeChatTab(key) {
    if (!key) key = state.active;
    var tab = key && state.tabs.get(key);
    if (!tab) return;
    var name = tab.title || 'this chat';
    var closing = inAppKey(key) ? api.appBrowserClose(tab.tabId) : req(key, 'close');
    closing.then(function (reply) {
      if (!reply.ok) { toast(reply.message || 'Could not close the tab.', true); return; }
      toast(isLocalKey(key) ? 'Deleted “' + name + '”.' : 'Closed “' + name + '”. It is still in your ' + ai(tab) + ' history.');
    });
  }

  function online() { return state.status.state === 'online'; }

  function renderWelcome() {
    var main = $('main');
    var s = activeSession();
    var tab = activeTab();
    var empty = !s || (!s.messages.size && !s.past && !(tab && tab.queued));
    main.classList.toggle('empty', empty);
    renderSaved();
    var title = $('welcome-title');
    var note = $('welcome-note');
    var actions = $('welcome-actions');
    note.innerHTML = '';
    actions.innerHTML = '';
    if (!online()) {
      title.textContent = state.status.state === 'connecting' ? 'Connecting…' : 'WebLLM is offline';
      note.innerHTML = 'Turn the bridge on here or with the switch at the bottom left, or run <code>npm.cmd run start:agentic</code> in the project folder. A bridge turned on here stops when you close the app and starts again when you open it.';
      var normal = button('Start bridge', 'btn primary', 'The AI’s commands run only when you press Run');
      normal.onclick = function () { startBridge(false); };
      var agentic = button('Start with Agentic', 'btn warn', 'Also allow Agentic mode, where the AI’s commands run without asking');
      agentic.onclick = function () {
        confirmDialog('Allow Agentic mode?', [
          'The bridge will accept Agentic mode, which you still turn on per chat. In Agentic mode every shell block the AI writes runs on this computer without asking.'
        ], 'Start', 'Cancel').then(function (yes) { if (yes) startBridge(true); });
      };
      actions.appendChild(normal);
      actions.appendChild(agentic);
      return;
    }
    if (state.pendingNew) {
      title.textContent = state.pendingNew.stageText || 'Opening ' + ai() + '…';
      return;
    }
    if (s) {
      title.textContent = s.historyAsked && !s.messages.size ? 'Where should we start?' : 'Loading chat…';
      if (s.messages.size === 0) title.textContent = 'Where should we start?';
      return;
    }
    title.textContent = 'Where should we start?';
    // A chat on this PC needs no browser: nothing to say about one.
    if (state.newSitePicked && state.newSite === 'local') return;
    if (state.extensions && !state.extensions.length && !state.order.length) {
      note.textContent = 'No browser has the WebLLM extension connected yet.';
      var setup = button('Set up a browser', 'btn primary', 'Add the extension to your browser');
      setup.onclick = openOnboarding;
      actions.appendChild(setup);
      return;
    }
    if (!state.order.length) note.textContent = state.newSitePicked
      ? 'Your message opens a new ' + ai() + ' chat in the browser with the WebLLM extension.'
      : 'Choose an AI under Models, then your message opens a new chat in the browser with the WebLLM extension.';
  }

  function currentMode() {
    var tab = activeTab();
    if (tab) return tab.agentic ? 'agentic' : 'chat';
    return state.newMode;
  }

  function renderComposer() {
    var tab = activeTab();
    var input = $('input');
    var canType = online() && !state.sending && !state.pendingNew;
    input.disabled = !canType;
    $('btn-attach').disabled = !canType;
    var hasContent = input.value.trim() || state.composerFiles.length;
    var send = $('btn-send');
    // While Gemini works the button stops it, or, once you type, queues the
    // message for its next step. Otherwise it sends.
    var queueing = shouldQueue(tab);
    var mode = queueing ? (hasContent ? 'queue' : 'stop') : 'send';
    state.buttonMode = mode;
    send.disabled = mode === 'stop' ? !online() : (!canType || !hasContent);
    // A new chat needs its AI first: Send stays gray until one is chosen.
    send.classList.toggle('ready', mode === 'send' && !send.disabled && Boolean(tab || state.newSitePicked));
    send.classList.toggle('queue', mode === 'queue' && !send.disabled);
    send.classList.toggle('stop', mode === 'stop');
    send.title = mode === 'stop' ? 'Stop ' + ai() : mode === 'queue' ? (tab.busy ? 'Queue: sent with ' + ai() + '’s next step (Enter)' : 'Send while the command runs (Enter)') : 'Send (Enter)';
    send.setAttribute('aria-label', mode === 'stop' ? 'Stop' : mode === 'queue' ? 'Queue' : 'Send');
    if (send.dataset.icon !== mode) {
      send.dataset.icon = mode;
      send.innerHTML = mode === 'stop'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>'
        : mode === 'queue'
          ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h11"/><path d="M4 12h11"/><path d="M4 17h7"/><path d="M17 14l3 3-3 3"/></svg>'
          : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>';
    }
    input.placeholder = queueing && !tab.busy && !isLocalKey(tab.key) ? 'A command is running. You can still write to ' + ai()
      : queueing ? ai() + ' is working. Your message will go with its next step'
      : !tab && !state.newSitePicked ? 'Ask anything' : 'Ask ' + ai();
    renderQueued(tab);
    renderLoadNote(tab);
    renderWorkspace();
    renderSandbox();
    renderTabCheck();

    // Model picker. On the new chat screen it is Models: the AI, then its model.
    var modelBtn = $('btn-model');
    var newIcon = modelBtn.querySelector('.site-icon');
    if (newIcon) newIcon.remove();
    modelBtn.classList.toggle('models', !tab);
    renderSwitches(tab);
    $('model').hidden = Boolean(tab && siteOf(tab) === 'deepseek');
    if (!tab) { renderNewModels(modelBtn); return renderModes(); }
    var readOnly = modelReadOnly(tab);
    modelBtn.classList.toggle('readonly', readOnly);
    if (readOnly) {
      // On its default model ChatGPT's button shows only the effort ("High").
      var shown = (tab ? tab.model : latestModel(siteOf(tab))) || '';
      var named = siteOf(tab) !== 'chatgpt' || /gpt/i.test(shown);
      $('model-name').textContent = !shown ? ai() : named ? shown : ai() + ' · ' + shown;
      modelBtn.disabled = false;
      modelBtn.classList.remove('locked');
      modelBtn.title = modelHint(tab);
      modelBtn.setAttribute('aria-label', 'Model: ' + $('model-name').textContent + '. ' + modelBtn.title);
      return renderModes();
    }
    modelBtn.removeAttribute('aria-label');
    var model = tab ? tab.model : (state.newModel ? state.newModel.label
      : pickLabel(modelCache().filter(function (m) { return m.selected; })));
    $('model-name').textContent = model || 'Auto';
    var unlocked = modelCache().filter(function (m) { return !m.locked; });
    modelBtn.disabled = !online() || (tab && tab.busy) || (!tab && !modelCache().length);
    modelBtn.classList.toggle('locked', modelCache().length > 0 && unlocked.length <= 1);
    modelBtn.title = modelCache().length && unlocked.length <= 1
      ? 'Only Auto is available on this ' + ai() + ' plan' : 'Choose a model';
    renderModes();
  }

  // ------------------------------------------------------------- switches
  // DeepSeek's DeepThink and Search: chips in the chat bar that show and flip
  // the switches in the chat's tab. A new DeepSeek chat keeps your choice and
  // sets them once its tab opens.
  var SWITCH_ICONS = {
    deepthink: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="1.6"/><ellipse cx="12" cy="12" rx="9" ry="3.6"/><ellipse cx="12" cy="12" rx="9" ry="3.6" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="3.6" transform="rotate(120 12 12)"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.4 2.3 3.6 5.2 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.2-3.6-8.5s1.2-6.2 3.6-8.5z"/></svg>'
  };
  var NEW_SWITCHES = [
    { id: 'deepthink', label: 'DeepThink', detail: 'Reasons before answering' },
    { id: 'search', label: 'Search', detail: 'Searches the web' }
  ];
  function readNewSwitches() {
    try { return JSON.parse(store.get('llm2shell.deepseekSwitches') || '{}') || {}; } catch (e) { return {}; }
  }
  function newSwitchList() {
    return NEW_SWITCHES.map(function (s) {
      return { id: s.id, label: s.label, detail: s.detail, on: state.newSwitches[s.id] === true };
    });
  }
  function renderSwitches(tab) {
    var box = $('switches');
    var list = tab ? (tab.switches || null)
      : state.newSitePicked && state.newSite === 'deepseek' ? newSwitchList() : null;
    box.hidden = !list || !list.length;
    var sig = JSON.stringify(list) + '|' + (tab ? tab.key + ':' + isWorking(tab) : 'new') + '|' + online();
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.innerHTML = '';
    (list || []).forEach(function (s) {
      var chip = button('', 'switch-chip' + (s.on ? ' on' : ''));
      chip.innerHTML = SWITCH_ICONS[s.id] || '';
      chip.appendChild(el('span', '', s.label));
      chip.setAttribute('role', 'switch');
      chip.setAttribute('aria-checked', String(s.on));
      chip.title = s.label + (s.on ? ' is on' : ' is off') + (s.detail ? ': ' + s.detail.toLowerCase() : '') + '. Click to turn it ' + (s.on ? 'off' : 'on') + '.';
      chip.disabled = !online() || (tab && isWorking(tab)) || Boolean(state.pendingNew);
      chip.onclick = function () { flipSwitch(s); };
      box.appendChild(chip);
    });
  }
  function flipSwitch(s) {
    var tab = activeTab();
    if (!tab) {
      state.newSwitches[s.id] = !s.on;
      store.set('llm2shell.deepseekSwitches', JSON.stringify(state.newSwitches));
      renderComposer();
      return;
    }
    tabRequest('switch', { id: s.id, on: !s.on }, 8000).then(function (reply) {
      if (reply.switches) tab.switches = reply.switches;
      if (!reply.ok) toast(reply.message || 'Could not change ' + s.label + '.', true);
      renderComposer();
    });
  }

  function renderNewModels(btn) {
    btn.classList.remove('readonly', 'locked');
    btn.removeAttribute('aria-label');
    btn.disabled = !online() || Boolean(state.pendingNew);
    if (!state.newSitePicked) {
      $('model-name').textContent = 'Models';
      btn.title = 'Choose the AI for this chat';
      return;
    }
    var site = state.newSite;
    btn.insertBefore(siteIcon(site), $('model-name'));
    var model = modelReadOnly(null, site) ? '' : state.newModel ? state.newModel.label
      : pickLabel(modelCache().filter(function (m) { return m.selected; }));
    $('model-name').textContent = SITES[site].name + (model ? ' · ' + model : '');
    btn.title = modelReadOnly(null, site) ? modelHint(null) : 'Change the AI or its model';
  }

  function renderModes() {
    // The Agentic switch; off is a normal chat.
    var mode = currentMode();
    // The sandbox and Refresh memory belong to Agentic mode: Chat shows
    // only the switch and the folder.
    var agenticMode = mode === 'agentic';
    $('btn-sandbox').hidden = !agenticMode;
    $('btn-refresh').hidden = !activeTab() || !agenticMode || isLocalKey(state.active);
    var allow = state.hello && state.hello.allowAnyCommand;
    var sw = $('btn-agentic');
    sw.classList.toggle('on', agenticMode);
    sw.classList.toggle('na', online() && !allow);
    sw.setAttribute('aria-checked', String(agenticMode));
    sw.disabled = !online() || Boolean(state.pendingNew);
    sw.title = !allow ? 'The bridge was started without Agentic mode'
      : agenticMode ? 'Agentic is on: ' + ai() + '’s shell commands run on this computer without asking. Click for a normal chat.'
        : 'Agentic is off: commands run only when you press Run. Click to turn it on.';
  }

  // ------------------------------------------------------------- timeline
  function messageIndex(id) { return Number(String(id).slice(1)) || 0; }
  function nextMessageEl(s, index) {
    var next = null;
    var best = Infinity;
    s.messages.forEach(function (m) {
      var i = messageIndex(m.id);
      if (i > index && i < best && m.el) { best = i; next = m.el; }
    });
    return next;
  }

  // The part of a message the extension wrote on its own, and what you
  // wrote in front of it, or null for a message that is all yours.
  function autoNote(text) {
    var match = AUTO_NOTE.exec(text || '');
    if (!match) return null;
    var auto = withoutNotes(text.slice(match.index + match[1].length)).trim();
    var file = (auto.match(/(?:attached as|Details are in) (\S+?\.md)\b/) || [])[1] || '';
    return {
      mine: text.slice(0, match.index).trim(),
      text: auto,
      kind: /^Not allowed: the sandbox/.test(auto) ? 'sandbox' : /^Not executed: your reply had/.test(auto) ? 'multiple' : 'result',
      file: file
    };
  }

  // A folded line in the chat, with Show for the full text.
  function sysLine(tag, extra, detail) {
    var line = el('div', 'sys');
    line.appendChild(el('span', 'tag', tag));
    if (extra) line.appendChild(el('span', '', extra));
    if (detail) {
      var more = button('Show', '');
      more.onclick = function () {
        var next = line.nextElementSibling;
        if (next && next.classList.contains('sys-detail')) { next.remove(); more.textContent = 'Show'; return; }
        line.after(el('div', 'sys-detail', detail));
        more.textContent = 'Hide';
      };
      line.appendChild(more);
    }
    return line;
  }

  function userBubble(m, markdown, files) {
    var node = el('div', 'msg-user');
    if (files && files.length) {
      var chips = el('div', 'chips');
      files.forEach(function (f) { chips.appendChild(el('span', 'chip', f === 'image' ? 'Image' : f)); });
      node.appendChild(chips);
    }
    var shown = withoutNotes(markdown).trim();
    if (shown) {
      var bubble = el('div', 'bubble md');
      bubble.innerHTML = md.render(shown);
      node.appendChild(bubble);
    }
    return node;
  }

  function renderMessage(s, m) {
    var node;
    if (m.role === 'user') {
      var note = autoNote(m.markdown);
      var first = firstMessage(m.markdown, messageIndex(m.id) === 0 ? s.firstSent : null);
      if (first) {
        node = el('div', 'msg-group');
        node.appendChild(userBubble(m, first.task, m.files));
        if (first.prompt) node.appendChild(sysLine('Agent briefing sent', '', first.prompt));
      } else if (AGENT_PROMPT.test(m.markdown || '')) {
        node = el('div', 'sys');
        node.appendChild(el('span', 'tag', 'Agent briefing sent'));
        var more = button('Show', '');
        more.onclick = function () {
          var detail = node.nextElementSibling;
          if (detail && detail.classList.contains('sys-detail')) { detail.remove(); more.textContent = 'Show'; return; }
          node.after(el('div', 'sys-detail', m.markdown));
          more.textContent = 'Hide';
        };
        node.appendChild(more);
      } else if (note) {
        var name = ai(state.tabs.get(s.key));
        var files = m.files && m.files.length ? m.files.join(', ') : note.file;
        var line = note.kind === 'sandbox' ? sysLine('Sandbox refused a command · ' + name + ' was told', '', note.text)
          : note.kind === 'multiple' ? sysLine('More than one shell block · ' + name + ' was told', '', note.text)
            : sysLine('Result sent to ' + name, files, /^### LLM2Shell result/.test(note.text) ? note.text : '');
        // Your own text that went with it stays a message of yours.
        if (note.mine) {
          node = el('div', 'msg-group');
          node.appendChild(userBubble(m, note.mine, []));
          node.appendChild(line);
        } else {
          node = line;
        }
      } else {
        node = userBubble(m, m.markdown, m.files);
      }
    } else {
      // A reply that is still being written is updated in place, so its
      // icon and typing dots keep animating instead of restarting.
      if (m.el && m.el.classList.contains('msg-model')) {
        updateModelMessage(s, m);
        return;
      }
      node = el('div', 'msg-model' + (m.done ? '' : ' streaming'));
      node.appendChild(avatarFor(s));
      var body = el('div', 'msg-body');
      body.appendChild(el('div', 'md'));
      node.appendChild(body);
      m.el = node;
      // A reply that arrives while it is being written gets typed out.
      m.shown = { markdown: null, typing: null, media: -1, reveal: m.done ? null : 0 };
      updateModelMessage(s, m);
      node.dataset.id = m.id;
      if (s.animateNew) node.classList.add('msg-enter');
      s.chatEl.insertBefore(node, nextMessageEl(s, messageIndex(m.id)));
      return;
    }
    node.dataset.id = m.id;
    if (m.el) m.el.replaceWith(node);
    else {
      if (s.animateNew) node.classList.add('msg-enter');
      s.chatEl.insertBefore(node, nextMessageEl(s, messageIndex(m.id)));
    }
    m.el = node;
  }

  // Typing: a reply the AI is writing appears word by word behind a caret.
  // The sites send text in bursts; the typer catches up at a pace that
  // grows with how far behind it is, and finishes quickly once the reply is
  // done. Replies that were already finished show at once.
  var typers = new Map(); // message -> session
  var typeTimer = null;
  var REDUCED_MOTION = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function paintReply(m, markdown, caret) {
    var text = m.el.querySelector('.msg-body > .md');
    // Keep code blocks scrolled where the reader left them.
    var scrolls = Array.prototype.map.call(text.querySelectorAll('pre'), function (pre) { return pre.scrollLeft; });
    // Keep the shell blocks the reader expanded open.
    var opened = Array.prototype.map.call(text.querySelectorAll('.code.shell'), function (b) { return b.classList.contains('open'); });
    text.innerHTML = markdown ? md.render(markdown) : '';
    Array.prototype.forEach.call(text.querySelectorAll('pre'), function (pre, i) { if (scrolls[i]) pre.scrollLeft = scrolls[i]; });
    Array.prototype.forEach.call(text.querySelectorAll('.code.shell'), function (b, i) {
      if (!opened[i]) return;
      b.classList.add('open');
      var toggle = b.querySelector('[data-action="expand"]');
      if (toggle) toggle.setAttribute('aria-expanded', 'true');
    });
    linkPaths(text);
    markWritingBlocks(m, caret);
    if (!caret) return;
    // The caret sits at the end of the last line of text.
    var at = text.lastElementChild;
    while (at && at.lastElementChild && /^(UL|OL|LI|BLOCKQUOTE|DIV|TABLE|TBODY|TR)$/.test(at.tagName)) at = at.lastElementChild;
    var mark = el('span', 'caret');
    mark.setAttribute('aria-hidden', 'true');
    if (at && !/^(PRE|HR|TABLE|IMG)$/.test(at.tagName)) at.appendChild(mark);
    else text.appendChild(mark);
  }
  // ------------------------------------------------------------- tab check
  // Some trouble is in the browser, out of the app's reach: a tab paused in
  // the background, a page that did not load, an error on the page, a reply
  // that never starts or stops moving. The app watches for the signs and
  // asks the user to look at the tab.
  var TAB_QUIET_MS = 45000;   // no heartbeat from a tab that should be working
  var NO_ANSWER_MS = 25000;   // a message with no answer started
  var STUCK_MS = 150000;      // busy with no new text
  var TROUBLE_MS = 90000;     // how long a reported failure stays up
  function noteTabTrouble(key, text) {
    if (!key) return;
    var s = session(key);
    s.trouble = { text: text, at: Date.now() };
    checkTabs();
  }
  function tabProblem(key) {
    var tab = state.tabs.get(key);
    var s = state.sessions.get(key);
    if (!tab || !s || !online()) return '';
    if (isLocalKey(key)) return tab.problem || ''; // no browser tab to check on
    var need = inAppKey(key) ? pageNeed(tab.tabId) : '';
    if (need) return needText(need, siteOf(tab)) + '.';
    var now = Date.now();
    var name = ai(tab);
    if (tab.problem) return tab.problem;
    if (s.trouble && now - s.trouble.at < TROUBLE_MS) return s.trouble.text;
    var background = tab.hidden ? ' Its tab is in the background, and the browser may have paused it.' : '';
    var quiet = tab.beat ? now - tab.beat : 0;
    if ((tab.busy || tab.working || s.waitingFor) && quiet > TAB_QUIET_MS) {
      return 'The ' + name + ' tab has stopped checking in while it works.' +
        (background || ' The browser may have paused it, or the computer was asleep.');
    }
    if (s.waitingFor && !tab.busy && !tab.working && now - s.waitingSince > NO_ANSWER_MS) {
      return name + ' has not started answering the last message.' + (background || ' The page may be showing an error, or still loading.');
    }
    if (tab.busy && s.activityAt && now - s.activityAt > STUCK_MS) {
      return name + ' has looked busy for a few minutes with no new text. It may be stuck.';
    }
    return '';
  }
  // Every couple of seconds: update each chat's problem, mark its card,
  // tell the user once when one appears where they are not looking.
  // A site that waits for you (a human check, a sign-in) tells you with a
  // notification: a check always, a sign-in once for all chats of its AI.
  var needWaits = {};  // page or chat -> { need, at, told }
  var signinTold = {}; // site -> when you were last told to sign in
  function tellNeeds() {
    var now = Date.now();
    var ext = appExtension();
    var list = [];
    state.appViews.forEach(function (page, id) {
      // Cloudflare's check often passes by itself within a few seconds.
      list.push({ id: 'page:' + id, key: ext ? ext.clientId + ':' + id : '', need: id === state.looseView ? '' : pageNeed(id), site: page.site, hold: page.needs === 'human' ? 5000 : 800 });
    });
    state.tabs.forEach(function (tab, key) {
      if (!inAppKey(key) && !isLocalKey(key)) list.push({ id: key, key: key, need: tab.needs === 'human' ? 'human' : '', site: siteOf(tab), hold: 800 });
    });
    var live = {};
    list.sort(function (a, b) { return (b.key === state.active) - (a.key === state.active); }).forEach(function (n) {
      if (!n.need) return;
      live[n.id] = true;
      var w = needWaits[n.id];
      if (!w || w.need !== n.need) { needWaits[n.id] = { need: n.need, at: now, told: false }; setTimeout(tellNeeds, n.hold + 20); return; }
      if (w.told || now - w.at < n.hold) return;
      w.told = true;
      var tab = n.key && state.tabs.get(n.key);
      var name = SITES[n.site] ? SITES[n.site].name : ai();
      if (n.need === 'signin') {
        if (now - (signinTold[n.site] || 0) < 10 * 60000) return;
        signinTold[n.site] = now;
      }
      api.notify((tab && tab.title) || name, n.need === 'human' ? name + ' needs you to confirm you are human.' : 'Sign in to ' + name + ' to go on.',
        { always: n.need === 'human', key: n.key });
    });
    Object.keys(needWaits).forEach(function (id) { if (!live[id]) delete needWaits[id]; });
  }
  function checkTabs() {
    var changed = false;
    tellNeeds();
    state.order.forEach(function (key) {
      var s = state.sessions.get(key);
      if (!s) return;
      var text = tabProblem(key);
      if (text === (s.problem || '')) return;
      var fresh = text && !s.problem;
      s.problem = text;
      changed = true;
      var tab = state.tabs.get(key);
      var asked = tab && (tab.needs === 'human' || (inAppKey(key) && pageNeed(tab.tabId))); // tellNeeds says it
      if (fresh && !asked && (key !== state.active || document.hidden)) {
        api.notify((tab && tab.title) || ai(tab), text + (inAppKey(key) ? '' : ' Check the browser tab.'));
      }
    });
    if (changed) renderSidebar();
    renderTabCheck();
  }
  setInterval(checkTabs, 2000);

  function renderLoadNote(tab) {
    var note = $('load-note');
    if (!note) return;
    var local = tab ? siteOf(tab) === 'local' : state.newSitePicked && state.newSite === 'local';
    var off = state.localAi.server !== 'running' && state.localAi.server !== 'starting';
    note.hidden = !(local && off && localInstalled() && $('input').value.trim());
    note.textContent = 'Sending loads ' + SITES.local.name + ' into memory.';
  }

  // A message in the open chat that was not sent from this PC: nothing runs
  // there until you say it is yours.
  function trustChat(text) {
    confirmDialog('Did you write this?', ['“' + text + '”', 'It was not sent from this PC. If you go on, DeepSeek’s commands run here again.'], 'Yes, go on', 'No',
      { warning: 'If it was not you, change your DeepSeek password and start a new chat.' })
      .then(function (yes) { if (yes) tabRequest('trust', {}); });
  }
  function renderTabCheck() {
    var box = $('tab-check');
    if (!box) return;
    var key = state.active;
    var s = key && state.sessions.get(key);
    var text = s ? s.problem || '' : '';
    if (!text || s.checkDismissed === text || needShown) { box.hidden = true; box.dataset.text = ''; return; }
    if (box.dataset.text === text && !box.hidden) return;
    box.dataset.text = text;
    box.innerHTML = '';
    var icon = el('span', 'tab-check-icon');
    icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/></svg>';
    box.appendChild(icon);
    var words = el('div', 'tab-check-text');
    var foreign = (state.tabs.get(key) || {}).foreign;
    words.appendChild(el('div', 'tab-check-title', foreign ? 'Someone else may have written here' : inAppKey(state.active) ? 'The chat is waiting' : 'Check the browser tab'));
    words.appendChild(el('div', 'tab-check-detail', text));
    box.appendChild(words);
    var open = button(foreign ? 'It was me' : inAppKey(state.active) ? 'Show the page' : 'Open the tab', 'btn small');
    open.onclick = foreign ? function () { trustChat(foreign); } : focusChat;
    box.appendChild(open);
    var hide = button('', 'icon-btn tab-check-close', 'Hide this message');
    hide.setAttribute('aria-label', 'Hide this message');
    hide.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10"/><path d="M17 7L7 17"/></svg>';
    hide.onclick = function () { s.checkDismissed = text; renderTabCheck(); };
    box.appendChild(hide);
    box.hidden = false;
  }

  // ------------------------------------------------------------ path links
  // File and folder paths in the AI's replies become links that open the
  // place in File Explorer (Finder, a file manager): Windows paths on any
  // drive (C:\, X:\), ~\ and %VAR%\ paths, and macOS / Linux paths under the
  // usual roots (/Users, /home, /tmp, ...) and ~/. Network paths are left
  // alone. Code blocks are never touched; inline code that is a whole path
  // becomes one link, spaces included.
  var PATH_SEG = '[^\\\\/:*?"<>|\\r\\n\\t ]';
  var POSIX_ROOTS = 'Users|home|tmp|var|etc|opt|usr|mnt|media|srv|root|private|Volumes|Applications|Library|System|bin|sbin|run|snap|nix';
  var WIN_START = '(?:[A-Za-z]:[\\\\/]|~[\\\\/]|%[A-Za-z_][\\w()]*%[\\\\/])';
  // Folders may hold spaces ("Program Files\"); the last part may not.
  var WIN_PATH = WIN_START + '(?:' + PATH_SEG + '+(?: ' + PATH_SEG + '+)*[\\\\/])*' + PATH_SEG + '*';
  var POSIX_PATH = '(?:~\\/|\\/(?:' + POSIX_ROOTS + ')(?=\\/|[\\s.,;:)\\]]|$))[^\\s"\'`<>|]*';
  var PATH_IN_TEXT = new RegExp('(^|[\\s(\\[{"\'<>=,;])(' + WIN_PATH + '|' + POSIX_PATH + ')', 'g');
  var WHOLE_PATH = new RegExp('^(?:' + WIN_START + '|~\\/|\\/(?:' + POSIX_ROOTS + ')(?:\\/|$))');

  function trimPath(text) {
    // Sentence punctuation after a path is not part of it.
    return text.replace(/[.,;:!?)\]}'"]+$/, '');
  }
  function pathLink(text) {
    var link = el('span', 'path-link', text);
    link.dataset.path = text;
    link.setAttribute('role', 'link');
    link.tabIndex = 0;
    link.title = 'Open in ' + (/^[A-Za-z]:|^%|^~\\/.test(text) || navigator.platform.indexOf('Win') === 0 ? 'File Explorer' : 'your file manager');
    return link;
  }
  function linkPaths(root) {
    if (!root) return;
    // Inline code that is a whole path.
    Array.prototype.forEach.call(root.querySelectorAll('code'), function (code) {
      if (code.closest('pre, .code, .path-link')) return;
      var text = code.textContent.trim();
      if (!text || /\n/.test(text) || !WHOLE_PATH.test(text) || /^[\\/]{2}/.test(text)) return;
      var link = pathLink(text);
      code.parentNode.replaceChild(link, code);
      link.textContent = '';
      link.appendChild(code);
    });
    // Paths in running text.
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentNode;
        if (!parent || parent.closest('pre, code, a, .code, .path-link, button')) return NodeFilter.FILTER_REJECT;
        return /[A-Za-z]:[\\/]|~[\\/]|%[\\/]|\/(?:[A-Za-z])/.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      var text = node.nodeValue;
      var out = document.createDocumentFragment();
      var last = 0;
      var found = false;
      PATH_IN_TEXT.lastIndex = 0;
      var m;
      while ((m = PATH_IN_TEXT.exec(text))) {
        var start = m.index + m[1].length;
        var raw = trimPath(m[2]);
        if (raw.length < 3 || /^[A-Za-z]:[\\/]?$/.test(raw) && raw.length < 3) continue;
        out.appendChild(document.createTextNode(text.slice(last, start)));
        out.appendChild(pathLink(raw));
        last = start + raw.length;
        found = true;
        PATH_IN_TEXT.lastIndex = last;
      }
      if (!found) return;
      out.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(out, node);
    });
  }
  function openPathLink(link) {
    if (!api.revealPath) return;
    api.revealPath(link.dataset.path).then(function (r) {
      if (!r || !r.ok) { toast((r && r.message) || 'Could not open that place.', true); return; }
      if (r.missing) toast('That is not there yet; opened ' + r.opened + ' instead.');
    });
  }

  // --------------------------------------------------- shell block progress
  // A shell block in a reply being written shows its newest line, rippling;
  // a block whose command is running steps through its lines, rippling; a
  // block at rest shows its first line in plain gray.
  var SHELL_STEP_MS = 1500;
  function shellLines(block) { return block.querySelectorAll('.shell-line').length; }
  function showShellLine(block, i) {
    var n = shellLines(block);
    var at = n ? ((i % n) + n) % n : 0;
    block.dataset.step = String(at);
    var lines = block.querySelector('.shell-lines');
    if (lines) lines.style.setProperty('--i', String(at));
  }
  function markWritingBlocks(m, writing) {
    var blocks = m.el ? m.el.querySelectorAll('.code.shell') : [];
    Array.prototype.forEach.call(blocks, function (block, index) {
      // Only the block still being written is in progress.
      var last = index === blocks.length - 1;
      block.classList.toggle('writing', Boolean(writing && last));
      showShellLine(block, writing && last ? shellLines(block) - 1 : 0);
    });
  }
  function sameCommand(a, b) {
    var clean = function (t) { return String(t || '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim(); };
    return clean(a) === clean(b);
  }
  // The newest block with this command in the chat is the one running.
  function markRunningBlock(s, command, reqId, running) {
    if (!running) {
      Array.prototype.forEach.call(s.chatEl.querySelectorAll('.code.shell.running'), function (block) {
        if (block.dataset.run !== reqId) return;
        block.classList.remove('running');
        delete block.dataset.run;
        showShellLine(block, 0);
      });
      return;
    }
    var blocks = s.chatEl.querySelectorAll('.code.shell');
    for (var i = blocks.length - 1; i >= 0; i--) {
      var code = blocks[i].querySelector('pre code');
      if (code && sameCommand(code.textContent, command)) {
        blocks[i].classList.add('running');
        blocks[i].dataset.run = reqId;
        showShellLine(blocks[i], 0);
        return;
      }
    }
  }
  setInterval(function () {
    var s = activeSession();
    if (!s) return;
    Array.prototype.forEach.call(s.chatEl.querySelectorAll('.code.shell.running'), function (block) {
      if (shellLines(block) > 1) showShellLine(block, Number(block.dataset.step || 0) + 1);
    });
  }, SHELL_STEP_MS);

  function finishTyping(m) {
    typers.delete(m);
    if (!m.shown) return;
    m.shown.reveal = m.done ? null : (m.markdown || '').length;
    if (m.el) paintReply(m, m.markdown || '', !m.done);
  }
  function typeStep() {
    typeTimer = null;
    typers.forEach(function (s, m) {
      if (!m.el || !m.shown || m.shown.reveal == null) { typers.delete(m); return; }
      var full = m.markdown || '';
      var behind = full.length - m.shown.reveal;
      if (behind <= 0) { finishTyping(m); return; }
      var next = m.shown.reveal + Math.max(3, Math.ceil(behind / (m.done ? 3 : 9)));
      // Stop at the end of a word, not inside it.
      var space = full.slice(next).search(/\s/);
      if (space > 0 && space < 24) next += space;
      next = Math.min(full.length, next);
      m.shown.reveal = next;
      if (next >= full.length) { finishTyping(m); }
      else paintReply(m, full.slice(0, next), true);
      if (s === activeSession()) scrollToBottom();
    });
    if (typers.size && !typeTimer) typeTimer = setTimeout(typeStep, 40);
  }

  // Touch only what changed: the streaming flag, the text, the files.
  function updateModelMessage(s, m) {
    var node = m.el;
    var shown = m.shown || (m.shown = { markdown: null, typing: null, media: -1, reveal: null });
    node.classList.toggle('streaming', !m.done);
    var body = node.querySelector('.msg-body');
    var text = body.querySelector(':scope > .md');
    paintThinking(s, m, body, text);
    var typing = !m.done && !m.markdown;
    if (typing) {
      if (shown.typing !== true) {
        text.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
        shown.typing = true;
        shown.markdown = null;
      }
    } else if (shown.markdown !== m.markdown || shown.typing || shown.done !== m.done) {
      shown.typing = false;
      shown.markdown = m.markdown;
      shown.done = m.done;
      var full = m.markdown || '';
      if (shown.reveal != null && shown.reveal > full.length) shown.reveal = full.length; // the site rewrote the reply
      if (shown.reveal != null && !REDUCED_MOTION && shown.reveal < full.length) {
        typers.set(m, s);
        if (!typeTimer) typeTimer = setTimeout(typeStep, 16);
      } else {
        typers.delete(m);
        if (m.done) shown.reveal = null;
        else if (shown.reveal != null) shown.reveal = full.length;
        paintReply(m, full, !m.done);
      }
    }
    var files = s.messageMedia.get(m.id) || [];
    if (shown.media !== files.length) {
      Array.prototype.slice.call(body.children).forEach(function (child) { if (child !== text && !child.classList.contains('think')) child.remove(); });
      appendMessageMedia(body, files);
      shown.media = files.length;
    }
  }

  // DeepThink's reasoning above the reply, as DeepSeek shows it: "Thinking…"
  // while it reasons, then "Thought for N seconds". It is open while DeepSeek
  // thinks and folds away with the answer; the header shows and hides it. What
  // you choose for a reply stays, also when the chat is read again, and hiding
  // the thinking as it comes hides it for the next replies too.
  function thinkTime(secs) {
    var n = Math.max(0, Math.round(secs));
    if (n < 60) return n + (n === 1 ? ' second' : ' seconds');
    var min = Math.floor(n / 60);
    var rest = n % 60;
    return min + (min === 1 ? ' minute' : ' minutes') + (rest ? ' ' + rest + (rest === 1 ? ' second' : ' seconds') : '');
  }
  function thinkOpen(s, m) {
    if (s.thinkShown.has(m.id)) return s.thinkShown.get(m.id);
    return !m.thinkDone && store.get('llm2shell.liveThinking') !== 'hide';
  }
  function paintThinking(s, m, body, text) {
    var box = body.querySelector(':scope > .think');
    if (m.thinking == null || (!m.thinking && m.thinkDone)) { if (box) box.remove(); return; }
    var key = m.thinking + '\u0000' + m.thinkDone + '\u0000' + m.thinkSecs;
    if (box && box.dataset.key === key) return;
    if (!box) {
      box = el('div', 'think');
      var head = button('', 'think-head');
      head.innerHTML = SWITCH_ICONS.deepthink.replace('<svg ', '<svg class="think-icon" ') + '<span class="think-label"></span><span class="think-act"></span>' +
        '<svg class="think-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
      head.onclick = function () {
        var open = !thinkOpen(s, m);
        s.thinkShown.set(m.id, open);
        if (!m.thinkDone) store.set('llm2shell.liveThinking', open ? 'show' : 'hide');
        fold();
      };
      box.appendChild(head);
      box.appendChild(el('div', 'md think-body'));
      body.insertBefore(box, text);
    }
    function fold() {
      var open = thinkOpen(s, m);
      box.classList.toggle('closed', !open);
      box.querySelector('.think-head').setAttribute('aria-expanded', String(open));
      box.querySelector('.think-act').textContent = open ? 'Hide' : 'Show';
    }
    box.dataset.key = key;
    box.classList.toggle('live', !m.thinkDone);
    fold();
    box.querySelector('.think-label').textContent = !m.thinkDone ? 'Thinking…' : m.thinkSecs != null ? 'Thought for ' + thinkTime(m.thinkSecs) : 'Thought';
    var thought = box.querySelector('.think-body');
    thought.innerHTML = m.thinking ? md.render(m.thinking) : '';
    linkPaths(thought);
  }

  // Whether a reply holds a command the extension will run: a fenced block
  // marked as a shell, or an unmarked one that starts with a command word.
  var SHELL_FENCE = /^(bash|sh|shell|zsh|ksh|fish|powershell|pwsh|ps1|cmd|bat|batch|console|shell-session|shellsession|terminal|commandline|command|shellscript)$/i;
  var COMMAND_START = /^(llm2shell|cd|ls|dir|echo|cat|cp|mv|rm|mkdir|rmdir|npm|npx|pnpm|yarn|git|python3?|py|pip3?|node|pwsh|powershell|cmd|ssh|scp|curl|wget|start|code|get-\w+|set-\w+|new-\w+|remove-\w+|copy-item|move-item|invoke-\w+|test-path|select-string|write-output)\b/i;
  function hasCommand(markdown) {
    var fence = /^\s*(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\s*\1[ \t]*$/gm;
    var match;
    while ((match = fence.exec(markdown || ''))) {
      var lang = match[2].replace(/[^a-z0-9-]/gi, '');
      if (SHELL_FENCE.test(lang)) return true;
      if (!lang || /^(text|plaintext|txt|none)$/i.test(lang)) {
        var first = match[3].split('\n').map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
        if (COMMAND_START.test(first.replace(/^[$>]\s*/, ''))) return true;
      }
    }
    return false;
  }

  function applyChatUpdate(msg) {
    var s = session(msg.key);
    var tab = state.tabs.get(msg.key);
    var stick = s.key === state.active && isNearBottom();
    if (msg.reset) {
      var changedChat = s.chatId !== msg.chatId;
      s.messages.forEach(function (m) { if (m.el) m.el.remove(); });
      s.chatEl.querySelectorAll('.sys-detail').forEach(function (d) { d.remove(); });
      s.messages = new Map();
      if (changedChat) {
        s.cards.forEach(function (c) { if (c.el) c.el.remove(); });
        if (s.chatId && s.chatId !== 'new') s.thinkShown = new Map();
        if (s.chatId && s.chatId !== 'new') s.firstSent = null;
        keepPast(s, s.chatId, msg.chatId);
        s.chatId = msg.chatId;
        s.cards = loadCards(msg.chatId);
        s.messageMedia = loadMessageMedia(msg.chatId);
        rebuildMediaPanel(s);
      }
    }
    // New messages slide in; a whole chat loading at once does not.
    s.animateNew = !msg.reset;
    (msg.messages || []).forEach(function (incoming) {
      var m = s.messages.get(incoming.id);
      var wasStreaming = m && !m.done;
      if (!m) { m = { id: incoming.id, role: incoming.role }; s.messages.set(incoming.id, m); }
      m.markdown = incoming.role === 'user' ? String(incoming.markdown || '').replace(EARLIER_CHAT_RE, '') : incoming.markdown || '';
      m.files = incoming.files || [];
      m.done = incoming.done !== false;
      // DeepSeek's DeepThink: its reasoning, and whether it has finished.
      m.thinking = typeof incoming.thinking === 'string' ? incoming.thinking : null;
      m.thinkSecs = typeof incoming.thinkSecs === 'number' ? incoming.thinkSecs : null;
      m.thinkDone = incoming.thinkDone !== false;
      renderMessage(s, m);
      // Only replies seen being written count as new. Gemini also re-draws
      // old replies one by one after a page reload; those stay quiet.
      if (m.role === 'model' && m.done && !msg.reset && wasStreaming && !m.seenDone) {
        if (s.key !== state.active || document.hidden) {
          s.unread++;
          // In Agentic mode a reply with a command is not the end: the command
          // runs and its result goes straight back. Only the reply that ends
          // the loop gets a notification.
          if (!(tab && tab.agentic && hasCommand(m.markdown))) {
            var preview = (m.markdown || '').replace(/[`*#>_\-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
            api.notify((tab && tab.title) || ai(tab), preview || ai(tab) + ' replied.');
            api.flash();
          }
        }
      }
      if (m.role === 'model' && m.done) m.seenDone = true;
    });
    s.busy = msg.busy;
    // For the tab check: when the page last changed, and whether the last
    // turn is a message still waiting for its answer.
    if (!msg.reset) {
      s.activityAt = Date.now();
      // A reported failure is over once the chat moves again: a reply, or a
      // message that went out after all.
      if (s.trouble && (msg.messages || []).length && Date.now() - s.trouble.at > 1500) { s.trouble = null; checkTabs(); }
      var newest = null;
      s.messages.forEach(function (m) { if (!newest || messageIndex(m.id) > messageIndex(newest.id)) newest = m; });
      if (newest && newest.role === 'user') { if (s.waitingFor !== newest.id) { s.waitingFor = newest.id; s.waitingSince = Date.now(); } }
      else s.waitingFor = null;
    } else {
      s.waitingFor = null;
    }
    placeCards(s);
    advanceNewChat();
    renderWaiting(s);
    // Crossing the context limit: the AI hears it with its next message, even
    // an automatic one, once per chat.
    var ctxNow = s.chatId && !s.ctxWarned ? contextOf(s) : null;
    if (ctxNow && ctxNow.total >= ctxNow.max * CONTEXT_WARN) {
      s.ctxWarned = s.chatId;
      req(s.key, 'prefs', { note: 'This chat is near your context limit. From now on keep STATUS.md in the project folder up to date after every step, so a new chat can continue from it.' });
    }
    if (s.ctxWarned && s.ctxWarned !== s.chatId) s.ctxWarned = '';
    if (s.key === state.active) {
      renderWelcome();
      renderComposer();
      newContent(stick);
      renderEnvironment();
    }
    renderSidebar();
  }

  // While the AI works but no reply is being written (before it starts, or
  // while a command's result travels back), the chat ends with its moving
  // icon and typing dots.
  function renderWaiting(s) {
    var tab = state.tabs.get(s.key);
    var streaming = s.chatEl.querySelector('.msg-model.streaming:not(.waiting)');
    var want = Boolean(tab && isWorking(tab) && s.messages.size && !streaming);
    if (!want) { if (s.waitEl) { s.waitEl.remove(); s.waitEl = null; } return; }
    if (!s.waitEl) {
      s.waitEl = el('div', 'msg-model streaming waiting');
      s.waitEl.appendChild(avatarFor(s));
      var body = el('div', 'msg-body');
      var text = el('div', 'md');
      text.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
      body.appendChild(text);
      s.waitEl.appendChild(body);
    }
    if (s.chatEl.lastElementChild !== s.waitEl) s.chatEl.appendChild(s.waitEl);
  }

  // ------------------------------------- Gemini's own images and live pages
  function mediaStoreKey(chatId) { return 'llm2shell.media.' + chatId; }

  function loadMessageMedia(chatId) {
    var map = new Map();
    if (!chatId || chatId === 'new') return map;
    try {
      var saved = JSON.parse(store.get(mediaStoreKey(chatId)) || '{}');
      Object.keys(saved).forEach(function (id) { if (Array.isArray(saved[id])) map.set(id, saved[id]); });
    } catch (e) { /* ignore */ }
    return map;
  }

  function saveMessageMedia(chatId, map) {
    if (!chatId || chatId === 'new') return;
    var out = {};
    map.forEach(function (files, id) {
      out[id] = files.map(function (f) {
        return { name: f.name, type: f.type, size: f.size, path: f.path, kind: f.kind, title: f.title, text: f.text ? f.text.slice(0, 120000) : undefined };
      });
    });
    store.set(mediaStoreKey(chatId), JSON.stringify(out));
  }

  function applyChatMedia(msg) {
    var s = session(msg.key);
    var files = (msg.files || []).filter(function (f) { return f && f.path; });
    if (!files.length || !msg.messageId) return;
    // A message from a chat this session is not showing: keep it for later.
    if (s.chatId && msg.chatId && s.chatId !== msg.chatId) {
      var other = loadMessageMedia(msg.chatId);
      other.set(msg.messageId, mergeFiles(other.get(msg.messageId), files));
      saveMessageMedia(msg.chatId, other);
      return;
    }
    var before = s.messageMedia.get(msg.messageId) || [];
    var merged = mergeFiles(before, files);
    if (merged.length === before.length) return;
    s.messageMedia.set(msg.messageId, merged);
    saveMessageMedia(s.chatId || msg.chatId, s.messageMedia);
    addToMediaPanel(s, merged.slice(before.length));
    var m = s.messages.get(msg.messageId);
    var stick = s.key === state.active && isNearBottom();
    if (m) renderMessage(s, m);
    if (s.key === state.active) newContent(stick);
  }

  function mergeFiles(existing, incoming) {
    var list = (existing || []).slice();
    incoming.forEach(function (f) {
      if (!list.some(function (x) { return x.path === f.path; })) list.push(f);
    });
    return list;
  }

  function appendMessageMedia(body, files) {
    if (!files || !files.length) return;
    var images = files.filter(function (f) { return f.kind === 'image' || isImage(f.type); });
    var pages = files.filter(function (f) { return f.kind === 'html'; });
    if (images.length) {
      var grid = el('div', 'media-grid gen-images');
      images.forEach(function (f) { grid.appendChild(renderFile(f)); });
      body.appendChild(grid);
    }
    pages.forEach(function (f) { body.appendChild(renderPage(f)); });
  }

  // A live HTML page: a sandboxed preview of the saved file, and its source.
  // The frame gets scripts but not the app's origin, so it cannot reach
  // LLM2Shell's API, files, or other pages.
  function renderPage(f) {
    var card = el('div', 'page-card');
    var head = el('div', 'page-head');
    head.appendChild(el('span', 'page-title', f.title || f.name));
    var seg = el('div', 'seg');
    var previewBtn = button('Preview', 'seg-btn on');
    var codeBtn = button('Code', 'seg-btn');
    seg.appendChild(previewBtn);
    seg.appendChild(codeBtn);
    head.appendChild(seg);
    var actions = el('div', 'page-actions');
    var open = button('', 'icon-btn', 'Open in your browser');
    open.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
    open.onclick = function () { api.openMedia(f.path).then(function (err) { if (err) toast(err, true); }); };
    var folder = button('', 'icon-btn', 'Show in folder');
    folder.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    folder.onclick = function () { api.showMedia(f.path); };
    var expand = button('', 'icon-btn', 'Full size');
    expand.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/></svg>';
    expand.onclick = function () { viewPage(f); };
    actions.appendChild(open);
    actions.appendChild(folder);
    actions.appendChild(expand);
    head.appendChild(actions);
    card.appendChild(head);

    var body = el('div', 'page-body');
    body.appendChild(pageFrame(f));
    card.appendChild(body);

    previewBtn.onclick = function () {
      previewBtn.classList.add('on');
      codeBtn.classList.remove('on');
      body.innerHTML = '';
      body.classList.remove('code-view');
      body.appendChild(pageFrame(f));
    };
    codeBtn.onclick = function () {
      codeBtn.classList.add('on');
      previewBtn.classList.remove('on');
      body.innerHTML = '';
      body.classList.add('code-view');
      var code = el('div', 'md');
      code.innerHTML = f.text != null ? md.render('```html\n' + f.text + '\n```') :
        '<p class="missing">Open the file to see its source.</p>';
      body.appendChild(code);
    };
    return card;
  }

  function pageFrame(f) {
    var frame = el('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = f.title || f.name;
    frame.src = fileUrl(f.path);
    return frame;
  }

  function viewPage(f) {
    var modal = $('modal');
    modal.innerHTML = '';
    var wrap = el('div', 'page-viewer');
    var bar = el('div', 'page-head');
    bar.appendChild(el('span', 'page-title', f.title || f.name));
    var close = button('', 'icon-btn', 'Close (Esc)');
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>';
    bar.appendChild(close);
    wrap.appendChild(bar);
    wrap.appendChild(pageFrame(f));
    modal.appendChild(wrap);
    modal.hidden = false;
    function shut() { modal.hidden = true; modal.innerHTML = ''; document.removeEventListener('keydown', onKey, true); }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); shut(); } }
    document.addEventListener('keydown', onKey, true);
    close.onclick = shut;
    modal.onclick = function (e) { if (e.target === modal) shut(); };
  }

  function newContent(stick) {
    if (stick) scrollToBottom(true);
    else $('jump').hidden = false;
  }

  // --------------------------------------------------- tool / media cards
  function cardStoreKey(chatId) { return 'llm2shell.cards.' + chatId; }
  function loadCards(chatId) {
    if (!chatId || chatId === 'new') return [];
    try {
      var list = JSON.parse(store.get(cardStoreKey(chatId)) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function saveCards(s) {
    if (!s.chatId || s.chatId === 'new') return;
    var list = s.cards.slice(-CARD_LIMIT).map(function (c) {
      return { id: c.id, after: c.after, afterSig: c.afterSig, kind: c.kind, command: c.command, source: c.source, ts: c.ts,
        files: c.files.map(function (f) { return { name: f.name, type: f.type, size: f.size, path: f.path, preview: f.preview ? f.preview.slice(0, 20000) : undefined }; }) };
    });
    store.set(cardStoreKey(s.chatId), JSON.stringify(list));
  }
  function lastMessageId(s) {
    var last = null;
    var best = -1;
    s.messages.forEach(function (m) { var i = messageIndex(m.id); if (i > best) { best = i; last = m.id; } });
    return last;
  }
  // A message's fingerprint: its role and the start of its text. Message ids
  // are positions, which change after a reload or when the site drops and
  // re-adds messages, so cards find their message by this instead.
  function messageSig(m) {
    if (!m) return '';
    return m.role + ':' + String(m.markdown || '').replace(SHELL_REMINDER_RE, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function addCard(s, kind, files, command, source) {
    var lastId = lastMessageId(s);
    var anchor = lastId ? s.messages.get(lastId) : null;
    var card = { id: randomId('c'), after: lastId, afterSig: messageSig(anchor), kind: kind, files: files, command: command, source: source, ts: Date.now() };
    var stick = s.key === state.active && isNearBottom();
    s.cards.push(card);
    saveCards(s);
    placeCards(s);
    addToMediaPanel(s, files);
    if (s.key === state.active) newContent(stick);
  }
  // A card sits right after the message that was last when it arrived, so a
  // screenshot appears under the reply that asked for it. It finds that
  // message by its text; when the message is not on the page, the card stays
  // out of the chat (it is still in Media) instead of landing under another.
  function cardAnchor(s, card) {
    if (!card.afterSig) return null;
    var found = null;
    s.messages.forEach(function (m) { if (!found && messageSig(m) === card.afterSig) found = m; });
    return found;
  }
  // Whether a card already follows its message (other cards may sit between).
  function placedAfter(cardEl, anchorEl) {
    var node = cardEl.previousElementSibling;
    while (node && node.classList.contains('artifact')) node = node.previousElementSibling;
    return node === anchorEl;
  }
  function placeCards(s) {
    s.cards.forEach(function (card) {
      var anchor = cardAnchor(s, card);
      if (card.el && card.el.isConnected) {
        if (anchor && anchor.el && placedAfter(card.el, anchor.el)) return;
        // Its message left the page or moved: take the card out.
        card.el.remove();
      }
      if (!anchor || !anchor.el) return;
      if (!card.el) card.el = renderCard(card, s);
      // After the message and any cards already there, in arrival order.
      var at = anchor.el;
      while (at.nextElementSibling && at.nextElementSibling.classList.contains('artifact')) at = at.nextElementSibling;
      at.after(card.el);
    });
  }
  function renderCard(card, s) {
    var images = card.files.filter(function (f) { return isImage(f.type); });
    var isShot = /^llm2shell\s+screenshot/i.test(card.command || '');
    var node = el('div', 'artifact card-' + card.kind);
    node.appendChild(avatarFor(s));
    var body = el('div', 'msg-body');
    var label = el('div', 'artifact-label');
    label.appendChild(el('span', '', card.kind === 'shown' ? ai() + ' shared' : isShot ? 'Screenshot' : images.length === card.files.length ? 'Images' : 'Files'));
    if (card.command) label.appendChild(el('code', '', card.command));
    body.appendChild(label);
    var grid = el('div', 'media-grid');
    card.files.forEach(function (f) { grid.appendChild(renderFile(f)); });
    body.appendChild(grid);
    node.appendChild(body);
    return node;
  }
  function fileActions(f) {
    var row = el('div', 'caption');
    row.appendChild(el('span', '', f.name + (f.size ? ' · ' + formatBytes(f.size) : '')));
    var open = button('Open', 'linkish');
    open.onclick = function () { api.openMedia(f.path).then(function (err) { if (err) toast(err, true); }); };
    var folder = button('Show in folder', 'linkish');
    folder.onclick = function () { api.showMedia(f.path); };
    row.appendChild(open);
    row.appendChild(folder);
    return row;
  }
  function renderFile(f) {
    if (isImage(f.type)) {
      var shot = el('div', 'shot');
      var img = el('img');
      img.alt = f.name;
      img.src = fileUrl(f.path);
      img.dataset.path = f.path;
      img.onclick = function () { viewImage(f.path); };
      img.onload = function () { if (state.pinned) scrollToBottom(true); };
      img.onerror = function () { shot.replaceChild(el('div', 'missing', 'This file was cleaned up from the media folder.'), img); };
      shot.appendChild(img);
      shot.appendChild(fileActions(f));
      return shot;
    }
    if (/^text\/html$/i.test(f.type || '') || f.kind === 'html') {
      return renderPage({ name: f.name, path: f.path, title: f.title || f.name, text: f.text != null ? f.text : f.preview });
    }
    if (f.preview != null) {
      var wrap = el('div', 'preview md');
      wrap.innerHTML = md.render('```' + langFor(f.name) + '\n' + f.preview + '\n```');
      wrap.appendChild(fileActions(f));
      return wrap;
    }
    var tile = el('div', 'file-tile');
    tile.appendChild(el('div', 'name', f.name));
    tile.appendChild(fileActions(f));
    return tile;
  }
  function addToMediaPanel(s, files) {
    var empty = s.mediaEl.querySelector('.term-empty');
    if (empty) empty.remove();
    files.forEach(function (f) {
      var thumb = el('button', 'thumb');
      thumb.type = 'button';
      thumb.title = f.name + ' — ' + f.path;
      if (isImage(f.type)) {
        var img = el('img');
        img.src = fileUrl(f.path);
      img.dataset.path = f.path;
        img.alt = f.name;
        img.onerror = function () { img.replaceWith(el('div', 't-icon', '—')); };
        thumb.appendChild(img);
      } else {
        thumb.appendChild(el('div', 't-icon', (f.name.split('.').pop() || 'file').slice(0, 5)));
      }
      thumb.appendChild(el('span', 't-name', f.name));
      thumb.onclick = function () { if (isImage(f.type)) viewImage(f.path); else api.openMedia(f.path); };
      s.mediaEl.insertBefore(thumb, s.mediaEl.firstChild);
    });
  }
  function rebuildMediaPanel(s) {
    s.mediaEl.innerHTML = '';
    s.mediaEl.appendChild(el('div', 'term-empty', 'Screenshots and files from this chat appear here.'));
    s.cards.forEach(function (c) { addToMediaPanel(s, c.files); });
  }

  // ------------------------------------------------------------- terminal
  var SOURCE_LABEL = { agentic: 'agentic', manual: 'run', auto: 'auto', desktop: 'you' };

  function applyTerm(msg) {
    if (!msg.key) return;
    var s = session(msg.key);
    var ev = msg.event || {};
    var run = s.runs.get(ev.reqId);

    if (ev.type === 'run.started') {
      var empty = s.termEl.querySelector('.term-empty');
      if (empty) empty.remove();
      var node = el('div', 'run');
      var head = el('div', 'run-head');
      head.appendChild(el('span', 'cmd', ev.command));
      head.appendChild(el('span', 'src ' + (msg.source || ''), SOURCE_LABEL[msg.source] || 'run'));
      if (ev.cwd) {
        head.title = ev.cwd;
        var moved = s.lastCwd !== ev.cwd;
        s.lastCwd = ev.cwd;
        if (moved && s.key === state.active) renderWorkspace();
      }
      node.appendChild(head);
      var out = el('pre', 'run-out');
      node.appendChild(out);
      var foot = el('div', 'run-foot live', 'running…');
      node.appendChild(foot);
      s.termEl.appendChild(node);
      run = { el: node, out: out, foot: foot, chars: 0, source: msg.source, cmd: String(ev.command || '').length };
      s.runs.set(ev.reqId, run);
      markRunningBlock(s, ev.command, ev.reqId, true);
      while (s.termEl.children.length > MAX_RUNS) s.termEl.firstChild.remove();
      if (s.key === state.active) renderDrawer();
    } else if (ev.type === 'output' && run) {
      var text = stripAnsi(ev.data || '');
      run.chars += text.length;
      if (run.chars > MAX_RUN_CHARS) {
        if (!run.capped) { run.capped = true; run.out.appendChild(el('span', 'note', '\n[more output not shown]\n')); }
      } else if (ev.stream === 'stderr') {
        run.out.appendChild(el('span', 'err', text));
      } else if (/^\[(attachment|shown in app)\]/.test(text)) {
        run.out.appendChild(el('span', 'note', text));
      } else {
        run.out.appendChild(document.createTextNode(text));
      }
    } else if (ev.type === 'result') {
      if (run) {
        var ok = ev.exitCode === 0;
        run.foot.className = 'run-foot ' + (ok ? 'ok' : 'fail');
        // After a success, what the command printed on stderr was progress or
        // notices, not errors: shown quietly instead of in red.
        run.el.classList.toggle('stderr-quiet', ok);
        run.foot.textContent = (ev.timedOut ? 'timed out · ' : '') + (ev.invalid ? 'not run · ' : '') + 'exit ' + ev.exitCode;
        s.runs.delete(ev.reqId);
      }
      markRunningBlock(s, ev.command, ev.reqId, false);
      if (ev.shown && ev.shown.length) addCard(s, 'shown', ev.shown, ev.command, msg.source);
      if (ev.media && ev.media.length) addCard(s, 'media', ev.media, ev.command, msg.source);
    }
    followTerm(s);
  }

  // Keeps the open chat's terminal at its newest line, unless it was scrolled up.
  function followTerm(s) {
    var view = $('term-views');
    if (!s || s.key !== state.active || !s.termPinned || view.hidden) return;
    view.scrollTop = view.scrollHeight;
  }

  // A problem the tab reported, such as a result that did not go back to
  // Gemini: a toast, and a line in that chat's terminal.
  function applyNotice(msg) {
    if (!msg.key || !msg.text) return;
    var s = session(msg.key);
    var tab = state.tabs.get(msg.key);
    var empty = s.termEl.querySelector('.term-empty');
    if (empty) empty.remove();
    var line = el('div', 'run');
    var foot = el('div', 'run-foot fail', msg.text);
    line.appendChild(foot);
    s.termEl.appendChild(line);
    followTerm(s);
    toast((msg.key === state.active ? '' : ((tab && tab.title) || ai(tab)) + ': ') + msg.text, msg.level === 'warn');
    // A result that could not go back to the AI needs a look at the page.
    if (/^Auto-send (skipped|stopped)|did not accept/.test(msg.text)) noteTabTrouble(msg.key, msg.text);
  }

  // The sidebar folds away with its own button; the same spot in the top
  // bar brings it back.
  function setSidebar(open) {
    state.sidebar = open;
    store.set('llm2shell.sidebar', open ? 'open' : 'closed');
    renderSidebarShown();
  }
  function renderSidebarShown() {
    $('app').classList.toggle('sidebar-closed', !state.sidebar);
    $('btn-show-sidebar').hidden = state.sidebar;
  }

  // ------------------------------------------------------- environment
  // The side panel's first page: the chat folder's git repository, an
  // estimate of how much of the AI's context the chat uses, and the apps the
  // AI left running in the background.
  var CONTEXT_MAX = 100000;
  var CONTEXT_WARN = 0.8;
  var envTimer = null;

  // Where the chat's shell is now (after any cd), else its workspace.
  function envFolder() {
    var tab = activeTab();
    var s = activeSession();
    return tab ? ((s && s.lastCwd) || sessionCwd(tab) || workspaceOf(tab) || '') : defaultFolder();
  }

  function renderEnvironment(force) {
    var view = $('env-view');
    if (!view) return;
    var visible = state.drawer && state.panel === 'environment';
    if (envTimer && !visible) { clearInterval(envTimer); envTimer = null; }
    // Only a chat with the model on this PC (or a new one with it picked) shows its card.
    var tab = activeTab();
    var localChat = tab ? siteOf(tab) === 'local' : state.newSite === 'local';
    watchLocalUsage(visible && localChat && localInstalled() && !document.hidden);
    if (!visible) return;
    if (!envTimer) envTimer = setInterval(tickApps, 1000);
    view.innerHTML = '';
    var folder = envFolder();
    var cached = folder ? state.git.get(folder) : null;
    if (folder && online() && (force || !cached || Date.now() - cached.at > 15000) && !(cached && cached.loading)) {
      state.git.set(folder, { info: cached ? cached.info : null, at: Date.now(), loading: true });
      bridgeCall({ type: 'git.info', cwd: folder }).then(function (reply) {
        state.git.set(folder, { info: reply.type === 'git.info' ? reply.info : null, at: Date.now() });
        renderEnvironment();
      });
    }
    var info = cached && cached.info;
    if (info && info.remote) view.appendChild(gitCard(folder, info));
    view.appendChild(contextCard());
    // While the model runs, it counts what it has not counted yet.
    var shown = tab && isLocalKey(tab.key) ? localChats.get(Number(String(tab.key).slice(6))) : null;
    if (shown && !shown.busy && state.localAi.server === 'running') countLocalTokens(shown);
    var usageBox = localChat ? localUsageCard() : null;
    if (usageBox) view.appendChild(usageBox);
    view.appendChild(appsCard());
  }

  function envCard(title) {
    var card = el('section', 'env-card');
    card.appendChild(el('h4', 'env-title', title));
    return card;
  }

  function gitCard(folder, info) {
    var card = envCard('Git');
    var repo = el('div', 'env-repo');
    repo.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5h11a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3z"/><path d="M5 16.5a3 3 0 0 1 3-3h11"/></svg>';
    repo.appendChild(el('span', '', info.repo));
    repo.title = info.url || info.root;
    card.appendChild(repo);
    var branch = button('', 'env-branch', 'Switch branches');
    branch.innerHTML = '<svg class="b-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5.5" r="2.2"/><circle cx="6" cy="18.5" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 7.7v8.6"/><path d="M18 10.2c0 4-6 3-11.2 6.6"/></svg>';
    branch.appendChild(el('span', 'b-name', info.branch + (info.detached ? ' (detached)' : '')));
    var chev = el('span', 'b-chev');
    chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
    branch.appendChild(chev);
    branch.disabled = !online();
    branch.onclick = function () { state.branchMenu = !state.branchMenu; renderEnvironment(); };
    card.appendChild(branch);
    if (info.changes) card.appendChild(el('div', 'env-note', info.changes === 1 ? '1 file changed and not committed' : info.changes + ' files changed and not committed'));
    if (state.branchMenu) {
      var list = el('div', 'env-branches');
      info.branches.forEach(function (name) {
        var item = button('', 'env-branch-item' + (name === info.branch ? ' on' : ''));
        item.appendChild(el('span', '', name));
        if (name === info.branch) item.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>');
        item.onclick = function () { switchBranch(folder, info, name); };
        list.appendChild(item);
      });
      if (!info.branches.length) list.appendChild(el('div', 'env-note', 'No other branches.'));
      card.appendChild(list);
    }
    return card;
  }

  function switchBranch(folder, info, name) {
    state.branchMenu = false;
    if (name === info.branch) { renderEnvironment(); return; }
    var from = info.branch;
    bridgeCall({ type: 'git.switch', cwd: folder, branch: name }, 20000).then(function (reply) {
      if (!reply.ok) { toast(reply.message || 'Could not switch branches.', true); renderEnvironment(true); return; }
      state.git.set(folder, { info: reply.info, at: Date.now() });
      toast('Switched to ' + name + '.');
      // The AI hears of it with the next message, out of your view.
      var key = state.active;
      if (key) req(key, 'prefs', { note: 'The user switched the git branch of ' + info.repo + ' in ' + folder + ' from ' + from + ' to ' + name + '.' });
      renderEnvironment();
    });
  }

  // A rough count of the chat's tokens from what the app sees: about four
  // characters a token, a fixed amount for each picture.
  function contextEstimate(s) {
    var parts = { messages: 0, instructions: 0, results: 0, files: 0, reminders: 0 };
    if (!s) return parts;
    // Sites drop old messages from the page and the app re-reads a chat now
    // and then, so the count keeps every finished message seen in this chat.
    if (s.ledgerChat !== s.chatId) { s.ledger = new Map(); s.ledgerChat = s.chatId; }
    var live = [];
    s.messages.forEach(function (m) {
      if (m.role !== 'user' && !m.done) { live.push(m); return; }
      var sig = m.role + '|' + String(m.markdown || '').replace(/\s+/g, ' ').slice(0, 160) + '|' + (m.files || []).join(',');
      var before = s.ledger.get(sig);
      if (!before || String(m.markdown || '').length > String(before.markdown || '').length) s.ledger.set(sig, { role: m.role, markdown: m.markdown, files: m.files });
    });
    var counted = [];
    s.ledger.forEach(function (m) { counted.push(m); });
    counted.concat(live).forEach(function (m) {
      var text = m.markdown || '';
      if (m.role === 'user' && AGENT_PROMPT.test(text)) { parts.instructions += text.length; return; }
      var first = m.role === 'user' ? firstMessage(text) : null;
      if (first) { parts.instructions += text.length - first.task.length; text = first.task; }
      var reminders = text.match(/\(WebLLM: (you can run shell commands|background apps still running|this chat is near)[^)]*\)/g) || [];
      reminders.forEach(function (r) { parts.reminders += r.length; });
      var note = m.role === 'user' ? autoNote(text) : null;
      if (note) {
        parts.results += note.text.length;
        if (note.mine) parts.messages += note.mine.length;
      } else {
        parts.messages += withoutNotes(text).length;
      }
      (m.files || []).forEach(function (f) { if (f === 'image' || /\.(png|jpe?g|gif|webp)$/i.test(f)) parts.files += 4 * 1100; });
    });
    // What the AI's own commands printed went back in result files.
    s.runs.forEach(function (run) {
      if (run.source === 'agentic' || run.source === 'auto') parts.results += Math.min(run.chars || 0, 14000) + (run.cmd || 0) + 200;
    });
    Object.keys(parts).forEach(function (k) { parts[k] = Math.round(parts[k] / 4); });
    return parts;
  }

  var CONTEXT_PARTS = [
    { id: 'messages', label: 'Messages', color: '#a8c7fa' },
    { id: 'instructions', label: 'WebLLM instructions', color: '#f28b82' },
    { id: 'results', label: 'Command results', color: '#81c995' },
    { id: 'files', label: 'Images', color: '#fdd663' },
    { id: 'reminders', label: 'Reminders', color: '#c58af9' }
  ];

  function tokens(n) { return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'K' : String(n); }
  // A context size: model limits are powers of two (32768 is 32K).
  function limit(n) {
    if (n >= 1048576 && n % 1048576 === 0) return n / 1048576 + 'M';
    return n >= 1024 && n % 1024 === 0 ? n / 1024 + 'K' : tokens(n);
  }

  // How full a chat's context is: { parts: [{ label, color, value }], total, max, exact, note }.
  function contextOf(s) {
    var chat = isLocalKey(s.key) ? localChats.get(Number(String(s.key).slice(6))) : null;
    if (chat) return localContext(chat);
    var parts = contextEstimate(s);
    // DeepSeek counts the chat itself (its Usage cost): the total is exact,
    // and the parts share it as WebLLM sees them.
    var tab = state.tabs.get(s.key);
    var usage = tab && tab.usage;
    if (usage && usage.tokens > 0 && usage.max > 0) {
      var seen = contextTotal(parts) || 1;
      return {
        parts: CONTEXT_PARTS.map(function (p) { return { label: p.label, color: p.color, value: Math.round(parts[p.id] / seen * usage.tokens) }; }),
        total: usage.tokens, max: usage.max, exact: true,
        note: 'The total is ' + ai(tab) + '’s own count; the split is estimated.'
      };
    }
    return {
      parts: CONTEXT_PARTS.map(function (p) { return { label: p.label, color: p.color, value: parts[p.id] }; }),
      total: contextTotal(parts), max: CONTEXT_MAX, exact: false,
      note: 'Rough estimates: about 4 characters a token, counted from what WebLLM sees of this chat. The AI site’s own count is different, and older messages it no longer shows are not counted.'
    };
  }

  function contextCard() {
    var s = activeSession();
    var c = s ? contextOf(s) : null;
    var card = envCard(c && c.exact ? 'Context' : 'Context · estimate');
    if (!s) { card.appendChild(el('div', 'env-note', 'Open a chat to see how much of the AI’s memory it uses.')); return card; }
    var total = c.total;
    var ratio = total / c.max;
    var about = c.exact ? '' : 'about ';
    var head = el('div', 'ctx-head');
    head.appendChild(el('span', 'ctx-total', tokens(total)));
    head.appendChild(el('span', 'ctx-of', 'of ' + limit(c.max) + ' · ' + Math.min(100, Math.round(ratio * 100)) + '%'));
    card.appendChild(head);
    // The bar is made of the parts, in their colours.
    var bar = el('div', 'ctx-bar' + (ratio >= CONTEXT_WARN ? ' full' : ''));
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', (c.exact ? '' : 'About ') + tokens(total) + ' of ' + limit(c.max) + ' tokens');
    c.parts.forEach(function (p) {
      if (!p.value) return;
      var seg = el('span', 'ctx-seg');
      seg.style.width = Math.min(100, (p.value / c.max) * 100) + '%';
      seg.style.background = p.color;
      seg.title = p.label + ': ' + about + tokens(p.value);
      bar.appendChild(seg);
    });
    card.appendChild(bar);
    c.parts.forEach(function (p) {
      var row = el('div', 'ctx-row');
      var dot = el('span', 'ctx-dot');
      dot.style.background = p.color;
      row.appendChild(dot);
      row.appendChild(el('span', 'ctx-label', p.label));
      row.appendChild(el('span', 'ctx-value', tokens(p.value)));
      card.appendChild(row);
    });
    if (ratio >= CONTEXT_WARN) {
      var warn = el('div', 'ctx-warn');
      warn.appendChild(el('span', '', (ratio >= 1
        ? 'This chat has more than the AI can keep in mind. It forgets the start; continue in a new chat.'
        : 'This chat is getting long. The AI may start to forget the start of it; a new chat works better.') +
        ' The AI is asked to keep STATUS.md up to date so a new chat can pick up from it.'));
      var fresh = button('New chat', 'btn small');
      fresh.onclick = function () { selectSession(null); };
      warn.appendChild(fresh);
      card.appendChild(warn);
    }
    card.appendChild(el('div', 'env-note', c.note));
    return card;
  }

  function appsCard() {
    var card = envCard('Background tasks');
    if (!state.apps.length) {
      card.appendChild(el('div', 'env-note', 'None'));
      return card;
    }
    state.apps.forEach(function (app) {
      var row = el('div', 'app-row');
      row.innerHTML = '<svg class="app-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M3.5 9h17"/></svg>';
      var text = el('div', 'app-text');
      text.appendChild(el('div', 'app-cmd', app.command));
      var where = app.cwd || '';
      var owner = app.key && app.key !== state.active && state.tabs.get(app.key);
      text.appendChild(el('div', 'app-dir', (owner ? (owner.title || 'Another chat') + ' · ' : '') + where));
      text.title = app.command + (app.pid ? '\nProcess ' + app.pid : '');
      row.appendChild(text);
      var time = el('span', 'app-time', elapsed(app.startedAt));
      time.dataset.since = String(app.startedAt);
      row.appendChild(time);
      var stop = button('', 'app-stop', 'Stop this app; the AI gets its output');
      stop.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
      stop.setAttribute('aria-label', 'Stop ' + app.command);
      stop.onclick = function () {
        stop.disabled = true;
        bridgeCall({ type: 'app.stop', id: app.id }).then(function (r) { if (!r.ok) toast('That app had already stopped.'); });
      };
      row.appendChild(stop);
      card.appendChild(row);
    });
    return card;
  }

  function elapsed(since) {
    var s = Math.max(0, Math.floor((Date.now() - since) / 1000));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    var two = function (n) { return (n < 10 ? '0' : '') + n; };
    return h ? h + ':' + two(m) + ':' + two(sec) : m + ':' + two(sec);
  }
  function tickApps() {
    document.querySelectorAll('#env-view .app-time').forEach(function (t) { t.textContent = elapsed(Number(t.dataset.since)); });
  }

  function setDrawer(open, panel) {
    if (panel) state.panel = panel;
    state.drawer = open;
    store.set('llm2shell.drawer', open ? 'open' : 'closed');
    renderAll();
  }

  var termShown = '';
  function showTermPlace() {
    var view = $('term-views');
    var s = activeSession();
    var shown = state.drawer && !view.hidden && s ? s.key : '';
    if (!shown) { termShown = ''; return; }
    if (s.termPinned) view.scrollTop = view.scrollHeight;
    else if (termShown !== shown) view.scrollTop = s.termScroll;
    termShown = shown;
  }

  function renderDrawer() {
    $('app').classList.toggle('drawer-open', state.drawer);
    document.querySelectorAll('.seg-btn').forEach(function (b) { b.classList.toggle('on', b.dataset.panel === state.panel); });
    $('env-view').hidden = state.panel !== 'environment';
    $('term-views').hidden = state.panel !== 'terminal';
    showTermPlace();
    $('media-views').hidden = state.panel !== 'media';
    $('app').classList.toggle('panel-browser', state.drawer && state.panel === 'browser');
    // The globe opens the Browser panel; its tab shows while it is open (four do not fit a narrow panel).
    $('seg-browser').hidden = !(api.appBrowserOpen && state.drawer && state.panel === 'browser');
    renderBrowserPanel();
    renderEnvironment();
    $('term-form').style.display = state.panel === 'terminal' ? '' : 'none';
    var tools = $('drawer-tools');
    tools.innerHTML = '';
    var tab = activeTab();
    var s = activeSession();
    var input = $('term-input');
    input.disabled = !tab || !online();
    var cwd = (s && s.lastCwd) || sessionCwd(tab);
    input.placeholder = !tab ? 'Open a chat to use its terminal' : (cwd ? 'Run in ' + cwd : 'Run a command in this chat’s shell');
    if (!tab) return;
    if (state.panel === 'environment') {
      var refresh = button('Refresh', 'small', 'Read git again');
      refresh.onclick = function () { state.git.clear(); renderEnvironment(true); };
      tools.appendChild(refresh);
    } else if (state.panel === 'terminal') {
      var clear = button('Clear', 'small');
      clear.onclick = function () {
        if (!s) return;
        s.termEl.innerHTML = '';
        s.runs.clear();
        s.termEl.appendChild(el('div', 'term-empty', 'Cleared. New commands appear here.'));
      };
      tools.appendChild(clear);
    } else if (state.panel === 'media') {
      var folder = button('', 'icon-btn drawer-icon', 'Open the media folder');
      folder.setAttribute('aria-label', 'Open the media folder');
      folder.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
      folder.onclick = openMediaFolder;
      tools.appendChild(folder);
    }
  }

  function runInTerminal(command) {
    var tab = activeTab();
    if (!tab || !command.trim()) return;
    api.send({ type: 'run', reqId: randomId('dt_'), command: command, key: state.active, sessionId: tab.sessionId }).then(function (ok) {
      if (!ok) toast('The bridge is not connected.', true);
    });
    var s = activeSession();
    if (s) { s.termHistory.push(command); s.termIndex = s.termHistory.length; }
    if (!state.drawer || state.panel !== 'terminal') setDrawer(true, 'terminal');
  }

  // ------------------------------------------------------------- sandbox
  // While the sandbox is on, commands the AI runs on its own may write only
  // inside the chat's folder and the temp folder. The bridge enforces it;
  // the app keeps the user's choice and sends it whenever the bridge connects.
  var DEFAULT_FOLDER_NAME = '\\.WebLLM';
  function defaultFolder() {
    return state.newWorkspace || (state.home ? state.home + DEFAULT_FOLDER_NAME : '~' + DEFAULT_FOLDER_NAME);
  }
  // A terminal can have changed it since (/sandbox): until that is known, this
  // window's own copy goes nowhere.
  var sandboxKnown = !api.sandbox;
  if (api.sandbox) {
    api.sandbox().catch(function () { return null; }).then(function (on) {
      if (typeof on === 'boolean' && on !== state.sandbox) keepSandbox(on);
      sandboxKnown = true;
      sendSandbox();
      renderSandbox();
    });
    api.onSandbox(function (on) { if (on !== state.sandbox) useSandbox(on); });
  }
  function keepSandbox(on) {
    state.sandbox = on;
    store.set('llm2shell.sandbox', on ? 'on' : 'off');
  }
  function sendSandbox() {
    if (!online() || !sandboxKnown) return;
    api.send({ type: 'sandbox.set', reqId: randomId('sb_'), enabled: state.sandbox, defaultRoot: state.newWorkspace || '' });
  }
  function setDefaultFolder(dir) {
    state.newWorkspace = dir || '';
    store.set('llm2shell.workspace', state.newWorkspace);
    sendSandbox();
    renderAll();
    if (settingsOpen()) renderSettings();
  }

  function sandboxConsent() {
    if (store.get('llm2shell.sandboxWarning') === 'hidden') return Promise.resolve(true);
    var opts = { checkbox: 'Don’t show this again', wide: true };
    return confirmDialog('Turn off the sandbox?', [
      'The sandbox keeps the AI’s work in one place: in Agentic mode, its commands may only write inside the chat’s folder (' + defaultFolderLabel() + ' for chats without one) and the temp folder, and cannot use SSH, your keys or your accounts.',
      'With the sandbox off, the AI’s commands can, with your Windows user’s permissions:',
      ['Create, change, and delete files anywhere you can: Desktop, Documents, Downloads, other projects',
        'Install programs and packages for the whole computer (winget, npm -g, pip)',
        'Change your settings: environment variables, git settings, your part of the registry',
        'Overwrite or remove work outside the project by mistake'],
      'The safety net stays on: commands that would change Windows system folders, installed programs, disks, or security settings are still held for you.'
    ], 'Turn off', 'Keep it on', opts).then(function (yes) {
      if (yes && opts.checked) store.set('llm2shell.sandboxWarning', 'hidden');
      return yes;
    });
  }
  function defaultFolderLabel() {
    return state.newWorkspace ? folderName(state.newWorkspace) : '.WebLLM';
  }

  function setSandbox(on) {
    if (on === state.sandbox) return Promise.resolve(true);
    var ask = on ? Promise.resolve(true) : sandboxConsent();
    return ask.then(function (yes) {
      if (!yes) { renderSandbox(); if (settingsOpen()) renderSettings(); return false; }
      useSandbox(on);
      return true;
    });
  }
  function useSandbox(on) {
    keepSandbox(on);
    sendSandbox();
    // Briefed Agentic chats learn it with your next message.
    state.sessions.forEach(function (s, key) {
      var tab = state.tabs.get(key);
      if (!tab || !tab.agentic || !hasBriefing(s)) return;
      s.sandboxNote = on
        ? 'WebLLM: the sandbox is on again. Your commands may only write inside the project folder and the temp folder, and cannot use SSH or my keys.'
        : 'WebLLM: I turned off the sandbox. Your commands may now use SSH and write outside the project folder, but keep your work inside it unless I ask otherwise.';
    });
    renderSandbox();
    if (settingsOpen()) renderSettings();
    toast(on ? 'Sandbox on: the AI writes only in its folder and temp.' : 'Sandbox off: the AI can write anywhere you can.');
  }

  function renderSandbox() {
    var b = $('btn-sandbox');
    if (!b) return;
    b.classList.toggle('on', state.sandbox);
    b.setAttribute('aria-checked', String(state.sandbox));
    $('sandbox-label').textContent = state.sandbox ? 'Sandbox' : 'Sandbox off';
    var tab = activeTab();
    var dir = tab ? (tab.workspace || '') : state.newWorkspace;
    b.title = state.sandbox
      ? 'Sandbox on: the AI’s commands may only write in ' + (dir || defaultFolder()) + ' and the temp folder. Click to turn it off.'
      : 'Sandbox off: the AI’s commands can write anywhere you can. Click to turn it on.';
  }

  // --------------------------------------------------------- bubble colour
  // Your messages' bubble. The text on it is dark or light, whichever reads.
  var BUBBLE_GROUPS = [
    { name: 'Classic green', colors: ['#10A37F', '#74AA9C'] },
    { name: 'Mint & seafoam', colors: ['#36C9A7'] },
    { name: 'Cool blues', colors: ['#00ACD2', '#2EB4EA', '#3EC2E2', '#3A8BCD'] },
    { name: 'Muted neutrals', colors: ['#202123', '#343541', '#444654', '#ECECF1'] },
    { name: 'Warm & pastel', colors: ['#EBA13A', '#D93A49', '#BAA5C3', '#F2EFE3'] },
    { name: 'More colours', colors: ['#E5484D', '#F07F3C', '#F5C542', '#8CC63F', '#E85D9E', '#F4A6C0', '#8E6CEF', '#5B5BD6', '#A0785A', '#64748B'] }
  ];
  var COLOR_NAMES = {
    '#10A37F': 'Green', '#74AA9C': 'Sage', '#36C9A7': 'Mint', '#00ACD2': 'Cyan', '#2EB4EA': 'Sky', '#3EC2E2': 'Aqua', '#3A8BCD': 'Blue',
    '#202123': 'Ink', '#343541': 'Charcoal', '#444654': 'Graphite', '#ECECF1': 'Mist', '#EBA13A': 'Amber', '#D93A49': 'Crimson',
    '#BAA5C3': 'Lilac', '#F2EFE3': 'Cream', '#E5484D': 'Red', '#F07F3C': 'Orange', '#F5C542': 'Yellow', '#8CC63F': 'Lime',
    '#E85D9E': 'Pink', '#F4A6C0': 'Rose', '#8E6CEF': 'Purple', '#5B5BD6': 'Indigo', '#A0785A': 'Brown', '#64748B': 'Slate'
  };
  function luminance(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return 0;
    var n = parseInt(m[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255].map(function (c) {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }).reduce(function (sum, c, i) { return sum + c * [0.2126, 0.7152, 0.0722][i]; }, 0);
  }
  function applyBubble(color) {
    var root = document.documentElement.style;
    if (!color) {
      root.removeProperty('--bubble');
      root.removeProperty('--bubble-text');
      root.removeProperty('--bubble-code');
      return;
    }
    var light = luminance(color) > 0.4;
    root.setProperty('--bubble', color);
    root.setProperty('--bubble-text', light ? '#1b1c1d' : '#ffffff');
    root.setProperty('--bubble-code', light ? 'rgba(0, 0, 0, 0.08)' : 'rgba(0, 0, 0, 0.22)');
  }
  function setBubble(color) {
    state.bubble = color || '';
    store.set('llm2shell.bubble', state.bubble);
    applyBubble(state.bubble);
    if (settingsOpen()) renderSettings();
  }

  // -------------------------------------------------------------- settings
  var settings = { repo: null, repoAsked: false };
  function settingsOpen() { return !$('settings').hidden; }
  function openSettings() {
    var layer = $('settings');
    if (!layer.hidden) return;
    layer.hidden = false;
    layer.classList.remove('closing');
    renderSettings();
    if (!settings.repoAsked && api.repoInfo) {
      settings.repoAsked = true;
      api.repoInfo().then(function (info) {
        settings.repo = info;
        settings.repoAsked = Boolean(info && info.ok);
        if (settingsOpen()) renderSettings();
      });
    }
    document.addEventListener('keydown', settingsKey, true);
  }
  function closeSettings() {
    var layer = $('settings');
    if (layer.hidden) return;
    document.removeEventListener('keydown', settingsKey, true);
    layer.classList.add('closing');
    setTimeout(function () { layer.hidden = true; layer.classList.remove('closing'); layer.innerHTML = ''; }, 160);
  }
  function settingsKey(e) {
    if (e.key === 'Escape' && $('modal').hidden) { e.preventDefault(); closeSettings(); }
  }

  function settingSwitch(on, label, onChange) {
    var sw = button('', 'switch' + (on ? ' on' : ''));
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(on));
    sw.setAttribute('aria-label', label);
    sw.appendChild(el('span', 'knob'));
    sw.onclick = function () { onChange(!on); };
    return sw;
  }
  function settingRow(title, note, control) {
    var row = el('div', 'set-row');
    var text = el('div', 'set-text');
    text.appendChild(el('div', 'set-title', title));
    if (note) text.appendChild(el('div', 'set-note', note));
    row.appendChild(text);
    if (control) row.appendChild(control);
    return row;
  }
  function formatCount(n) {
    if (n == null) return '–';
    return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
  }

  function githubCard() {
    var card = el('div', 'gh-card');
    var head = el('div', 'gh-head');
    var mark = el('span', 'gh-mark');
    mark.innerHTML = $('btn-github').innerHTML;
    head.appendChild(mark);
    var names = el('div', 'gh-names');
    names.appendChild(el('div', 'gh-repo', 'inayoo / WebLLM'));
    var info = settings.repo && settings.repo.ok ? settings.repo : null;
    names.appendChild(el('div', 'gh-desc', info && info.description ? info.description
      : 'Lets Gemini, ChatGPT, Claude and DeepSeek run shell commands on your computer, with a desktop app to watch them work.'));
    head.appendChild(names);
    card.appendChild(head);
    var stats = el('div', 'gh-stats');
    [
      ['<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>', info ? formatCount(info.stars) : '–', 'Stars'],
      ['<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="12" cy="19" r="2"/><path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7"/><path d="M12 12v5"/></svg>', info ? formatCount(info.forks) : '–', 'Forks'],
      ['<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="1.5"/></svg>', info ? formatCount(info.issues) : '–', 'Open issues'],
      ['<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13.5l-7 7a2 2 0 0 1-2.8 0L3.5 13.3V3.5h9.8l7.2 7.2a2 2 0 0 1 0 2.8z"/><circle cx="8" cy="8" r="1.5"/></svg>', state.version || '–', 'Version']
    ].forEach(function (s) {
      var item = el('div', 'gh-stat');
      var icon = el('span', 'gh-stat-icon');
      icon.innerHTML = s[0];
      item.appendChild(icon);
      item.appendChild(el('span', 'gh-stat-value', s[1]));
      item.appendChild(el('span', 'gh-stat-label', s[2]));
      stats.appendChild(item);
    });
    card.appendChild(stats);
    if (settings.repo && !settings.repo.ok) card.appendChild(el('div', 'gh-offline', 'Could not reach GitHub, so the numbers are missing.'));
    var actions = el('div', 'gh-actions');
    var open = button('Open on GitHub', 'btn primary');
    open.onclick = function () { api.openExternal(GITHUB_URL); };
    var issue = button('Report a problem', 'btn');
    issue.onclick = function () { api.openExternal(GITHUB_URL + '/issues/new'); };
    var releases = button('Release notes', 'btn');
    releases.onclick = function () { api.openExternal(GITHUB_URL + '/releases'); };
    actions.appendChild(open);
    actions.appendChild(issue);
    actions.appendChild(releases);
    card.appendChild(actions);
    return card;
  }

  var SETTINGS_SECTIONS = [
    { id: 'general', label: 'General' },
    { id: 'replies', label: 'Replies' },
    { id: 'browsers', label: 'Browsers' },
    { id: 'accounts', label: 'Accounts' },
    { id: 'local', label: 'Local AI' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'about', label: 'About' }
  ];

  function renderSettings() {
    var layer = $('settings');
    var oldBody = layer.querySelector('.set-body');
    var scrollTop = oldBody ? oldBody.scrollTop : 0;
    layer.innerHTML = '';
    layer.onclick = function (e) { if (e.target === layer) closeSettings(); };
    var panel = el('div', 'set-panel');
    var nav = el('nav', 'set-nav');
    nav.appendChild(el('h2', '', 'Settings'));
    SETTINGS_SECTIONS.filter(function (sec) { return sec.id === 'local' ? Boolean(api.localAiCheck) : sec.id === 'accounts' ? Boolean(api.accounts) : true; }).forEach(function (sec) {
      var item = button(sec.label, 'set-nav-item' + (state.settingsSection === sec.id ? ' on' : ''));
      item.onclick = function () { state.settingsSection = sec.id; renderSettings(); layer.querySelector('.set-body').scrollTop = 0; };
      nav.appendChild(item);
    });
    panel.appendChild(nav);
    var main = el('div', 'set-body');
    var head = el('div', 'set-head');
    head.appendChild(el('h2', '', SETTINGS_SECTIONS.filter(function (x) { return x.id === state.settingsSection; })[0].label));
    var close = button('', 'icon-btn', 'Close (Esc)');
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>';
    close.onclick = closeSettings;
    head.appendChild(close);
    main.appendChild(head);
    var section = state.settingsSection;
    if (section === 'general') settingsGeneral(main);
    else if (section === 'replies') settingsReplies(main);
    else if (section === 'browsers') settingsBrowsers(main);
    else if (section === 'accounts') settingsAccounts(main);
    else if (section === 'local') settingsLocal(main);
    else if (section === 'appearance') settingsAppearance(main);
    else main.appendChild(githubCard());
    panel.appendChild(main);
    layer.appendChild(panel);
    main.scrollTop = scrollTop;
  }

  function settingsAccounts(panel) {
    var box = el('section', 'set-section');
    box.appendChild(el('p', 'set-lead', accounts.available ? 'DeepSeek’s sign-in page in the app and in webllm offers these accounts, and fills in the one you pick.'
      : 'This computer does not offer encryption, so WebLLM keeps no passwords.'));
    if (accounts.available) {
      box.appendChild(settingRow('Save email and password', 'When you sign in to DeepSeek. Encrypted by Windows for your user.',
        settingSwitch(accounts.saving, 'Save email and password', function (on) { api.accountsSaving(on); })));
      accounts.list.forEach(function (a) {
        var remove = button('Remove', 'btn small', 'Forget this account');
        remove.onclick = function () { api.accountRemove(a.id); };
        box.appendChild(settingRow(a.email, SITES[a.site] ? SITES[a.site].name : '', remove));
      });
    }
    var out = button('Sign out', 'btn small');
    out.onclick = function () {
      confirmDialog('Sign out of DeepSeek?', ['All DeepSeek chats in WebLLM then ask you to sign in, also those in a terminal. Saved chats and accounts stay.'], 'Sign out', 'Cancel').then(function (yes) {
        if (yes) api.accountSignOut().then(function (r) { toast(r.ok ? 'Signed out of DeepSeek' : r.message, !r.ok); });
      });
    };
    box.appendChild(settingRow('DeepSeek in WebLLM', 'Sign out to use another account.', out));
    if (api.remote) settingsPhone(box);
    panel.appendChild(box);
  }

  // The API for a phone (desktop/remoteAccess.js).
  var remote = { on: false, problem: '', addresses: [], devices: [] };
  function setRemote(now) {
    remote = now || remote;
    if (settingsOpen() && state.settingsSection === 'accounts') renderSettings();
  }
  if (api.remote) { api.remote().then(setRemote, function () { /* stays off */ }); api.onRemote(setRemote); }
  function settingsPhone(box) {
    var flip = settingSwitch(remote.on, 'Sign in from your phone', function (on) {
      if (!on) { api.remoteSet(false); return; }
      confirmDialog('Sign in from your phone?', [
        'WebLLM then listens on your network, so a phone you pair can do sign-ins and human checks. It cannot see your chats.',
        'Windows may ask to let WebLLM through the firewall. Allow private networks only.'
      ], 'Turn on', 'Cancel').then(function (yes) {
        if (!yes) { renderSettings(); return; }
        api.remoteSet(true).then(function (now) { if (now.problem) toast(now.problem, true); setRemote(now); });
      });
    });
    box.appendChild(settingRow('Sign in from your phone', remote.on ? 'On at ' + (remote.addresses.join(', ') || 'this PC') + ', port ' + remote.port + '.' : 'For a phone app that uses WebLLM’s API.', flip));
    if (!remote.on) return;
    remote.devices.forEach(function (d) {
      var remove = button('Remove', 'btn small', 'This phone can no longer connect');
      remove.onclick = function () { api.remoteRemove(d.id); };
      box.appendChild(settingRow(d.name, 'Paired ' + new Date(d.addedAt).toLocaleDateString(), remove));
    });
    var add = button('Pair a phone', 'btn small');
    add.onclick = function () {
      api.remotePair().then(function (p) {
        if (!p) return;
        confirmDialog('Pair a phone', ['Code: ' + p.code.slice(0, 4) + ' ' + p.code.slice(4), 'Address: ' + p.addresses.join(' or ') + ', port ' + p.port, 'It works once, for 5 minutes. The link has all of it, for your phone app.'], 'Copy link', 'Close').then(function (yes) {
          if (yes) api.copyText(p.link).then(function () { toast('Link copied'); });
        });
      });
    };
    box.appendChild(settingRow('Another phone', '', add));
  }

  function settingsReplies(panel) {
    var box = el('section', 'set-section');
    box.appendChild(el('p', 'set-lead', 'How command results go back to each AI. A .md file keeps the chat tidy; text saves the file uploads that free plans limit. Screenshots and other pictures still go as images.'));
    Object.keys(SITES).filter(function (site) { return site !== 'local'; }).forEach(function (site) {
      var row = el('div', 'set-reply-row');
      var name = el('span', 'set-reply-name');
      name.appendChild(siteIcon(site));
      name.appendChild(el('span', '', SITES[site].name));
      row.appendChild(name);
      var seg = el('div', 'set-seg');
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-label', SITES[site].name + ' results');
      [['.md file', false], ['Text', true]].forEach(function (opt) {
        var on = (state.resultsText[site] !== false) === opt[1];
        var b = button(opt[0], 'set-seg-btn' + (on ? ' on' : ''));
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(on));
        b.onclick = function () { setResultsText(site, opt[1]); };
        seg.appendChild(b);
      });
      row.appendChild(seg);
      box.appendChild(row);
    });
    panel.appendChild(box);
  }

  function settingsGeneral(panel) {
    // Safety
    var safety = el('section', 'set-section');
    safety.appendChild(el('h3', '', 'Safety'));
    safety.appendChild(settingRow('Sandbox',
      'In Agentic mode, the AI’s commands may only write inside the chat’s folder and the temp folder. Reading is not limited.',
      settingSwitch(state.sandbox, 'Sandbox', function (on) { setSandbox(on); })));
    var agenticWarn = store.get('llm2shell.agenticWarning') !== 'hidden';
    var sandboxWarn = store.get('llm2shell.sandboxWarning') !== 'hidden';
    safety.appendChild(settingRow('Warn before risky switches',
      'Explain what Agentic mode and turning off the sandbox allow, each time.',
      settingSwitch(agenticWarn && sandboxWarn, 'Warn before risky switches', function (on) {
        store.set('llm2shell.agenticWarning', on ? '' : 'hidden');
        store.set('llm2shell.sandboxWarning', on ? '' : 'hidden');
        renderSettings();
      })));
    panel.appendChild(safety);

    // Folders
    var folders = el('section', 'set-section');
    folders.appendChild(el('h3', '', 'Default folder'));
    var pathBox = el('div', 'set-path');
    var pathIcon = el('span', 'set-path-icon');
    pathIcon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
    pathBox.appendChild(pathIcon);
    var pathText = el('div', 'set-path-text');
    pathText.appendChild(el('div', 'set-path-value', defaultFolder()));
    pathText.appendChild(el('div', 'set-note', state.newWorkspace
      ? 'New chats open here, and the sandbox keeps the AI in it.'
      : 'The built-in default. New chats without a folder put each project here.'));
    pathBox.appendChild(pathText);
    var change = button('Change', 'btn small');
    change.disabled = !api.pickFolder;
    change.onclick = function () {
      api.pickFolder(defaultFolder()).then(function (dir) { if (dir) setDefaultFolder(dir); });
    };
    pathBox.appendChild(change);
    if (state.newWorkspace) {
      var reset = button('Reset', 'btn small ghost');
      reset.onclick = function () { setDefaultFolder(''); };
      pathBox.appendChild(reset);
    }
    folders.appendChild(pathBox);
    panel.appendChild(folders);
  }

  function settingsBrowsers(panel) {
    var browsers = el('section', 'set-section');
    browsers.appendChild(el('h3', '', 'Browsers'));
    var list = el('div', 'set-browsers');
    var connected = state.extensions || [];
    if (!online()) list.appendChild(el('div', 'set-note', 'Turn on the bridge to see which browsers are connected.'));
    else if (!connected.length) list.appendChild(el('div', 'set-note', 'No browser has the WebLLM extension connected yet.'));
    connected.forEach(function (ext) {
      var chip = el('div', 'set-browser');
      chip.appendChild(el('span', 'dot-ok'));
      chip.appendChild(el('span', '', ext.browser === APP_BROWSER ? 'Inside WebLLM' : (ext.browser || 'Browser')));
      list.appendChild(chip);
    });
    browsers.appendChild(list);
    var add = button('', 'btn set-add');
    add.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5z"/></svg><span>Add browser</span>';
    add.title = 'Add the WebLLM extension to another browser';
    add.onclick = function () { closeSettings(); openOnboarding(); };
    browsers.appendChild(add);
    panel.appendChild(browsers);
    if (api.appBrowserOpen) settingsInApp(panel);
  }

  // Where chats run: the browser inside the app (keeps working while hidden)
  // or the user's web browser, for every AI at once or each on its own.
  function setAppSites(next) {
    state.appSites = next;
    store.set('llm2shell.appSites', JSON.stringify(next));
    renderSettings();
  }
  function setAppSite(site, on) {
    var next = Object.assign({}, state.appSites);
    next[site] = on;
    setAppSites(next);
  }
  function setAllAppSites(on) {
    var next = {};
    APP_SITE_IDS.forEach(function (site) { next[site] = on; });
    setAppSites(next);
  }
  function appSitesOn() { return APP_SITE_IDS.filter(function (site) { return state.appSites[site]; }); }
  function settingsInApp(panel) {
    var box = el('section', 'set-section');
    box.appendChild(el('h3', '', 'Where chats run'));
    var on = appSitesOn();
    var all = on.length === APP_SITE_IDS.length;
    box.appendChild(settingRow('Every AI inside WebLLM',
      'Chats run in the browser inside WebLLM and keep working while it is hidden. Off: they open in your web browser.',
      settingSwitch(all, 'Every AI inside WebLLM', setAllAppSites)));
    var card = el('div', 'set-app');
    var list = el('div', 'set-ai-list');
    APP_SITE_IDS.forEach(function (site) {
      var row = el('div', 'set-ai-row');
      row.appendChild(siteIcon(site, false));
      var text = el('div', 'set-ai-text');
      text.appendChild(el('div', 'set-ai-name', SITES[site].name));
      if (APP_SITE_NOTES[site]) text.appendChild(el('div', 'set-ai-note', APP_SITE_NOTES[site]));
      row.appendChild(text);
      row.appendChild(settingSwitch(Boolean(state.appSites[site]), SITES[site].name + ' inside WebLLM', function (value) { setAppSite(site, value); }));
      list.appendChild(row);
    });
    card.appendChild(list);
    if (on.length) {
      var ext = appExtension();
      if (!ext && online()) startAppBrowser();
      var names = on.map(function (site) { return SITES[site].name; });
      var status = el('div', 'set-app-status');
      status.appendChild(el('span', ext ? 'dot-ok' : 'dot-idle'));
      status.appendChild(el('span', '', !ext
        ? (!online() ? 'Turn on the bridge first, so the browser inside the app can connect.' : 'Connecting the browser inside the app…')
        : all ? 'Ready. Every AI runs inside WebLLM.'
          : 'Ready. ' + listNames(names) + (names.length === 1 ? ' runs' : ' run') + ' inside WebLLM.'));
      card.appendChild(status);
    }
    var actions = el('div', 'set-app-actions');
    var show = button('Open the Browser panel', 'btn small');
    show.onclick = function () { closeSettings(); setDrawer(true, 'browser'); };
    actions.appendChild(show);
    card.appendChild(actions);
    box.appendChild(card);
    panel.appendChild(box);
  }
  function listNames(names) {
    return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }

  function settingsAppearance(panel) {
    var look = el('section', 'set-section');
    look.appendChild(el('h3', '', 'Your chat bubble'));
    var preview = el('div', 'bubble-preview');
    var sample = el('div', 'bubble', 'This is how your messages look.');
    preview.appendChild(sample);
    look.appendChild(preview);
    var def = button('', 'swatch default' + (!state.bubble ? ' on' : ''), 'Default');
    def.setAttribute('aria-label', 'Default colour');
    def.onclick = function () { setBubble(''); };
    var firstRow = el('div', 'swatch-group');
    firstRow.appendChild(el('div', 'swatch-label', 'Default'));
    var defRow = el('div', 'swatches');
    defRow.appendChild(def);
    firstRow.appendChild(defRow);
    look.appendChild(firstRow);
    BUBBLE_GROUPS.forEach(function (group) {
      var g = el('div', 'swatch-group');
      g.appendChild(el('div', 'swatch-label', group.name));
      var row = el('div', 'swatches');
      group.colors.forEach(function (c) {
        var sw = button('', 'swatch' + (state.bubble.toUpperCase() === c ? ' on' : '') + (luminance(c) > 0.4 ? ' light' : ''), (COLOR_NAMES[c] || c) + ' ' + c);
        sw.style.background = c;
        sw.setAttribute('aria-label', (COLOR_NAMES[c] || 'Colour') + ' ' + c);
        sw.onclick = function () { setBubble(c); };
        row.appendChild(sw);
      });
      g.appendChild(row);
      look.appendChild(g);
    });
    panel.appendChild(look);
  }

  // ---------------------------------------------------------- Agentic mode
  // Every time Agentic is turned on, say what it does and what the AI can
  // do with it, unless the user chose not to see this again.
  function agenticConsent() {
    if (store.get('llm2shell.agenticWarning') === 'hidden') return Promise.resolve(true);
    var name = ai();
    var opts = { checkbox: 'Don’t show this again', wide: true };
    return confirmDialog('Turn on Agentic mode?', [
      'In Agentic mode ' + name + ' works on its own. Every shell command it writes runs on this computer right away, without asking you, and the result goes back to ' + name + ' so it can take the next step. This goes on until you switch back to Chat.',
      'With your Windows user’s permissions, ' + name + ' can:',
      ['Read, create, change, and delete your files',
        'Install and run software',
        'Use the internet and send data to online services',
        'Take screenshots of your screen and windows',
        'Attach your files to the chat, and use your MCP tools'],
      'Text ' + name + ' reads on web pages or in files can steer what it writes. Keep an eye on the terminal, and give it a workspace folder (Open folder) to keep its work in one place.',
      'Safety net: reading and scanning anything runs, but a command that would change a critical part of the computer is held instead: Windows system folders such as System32, installed programs, machine-wide registry, disks and boot settings, security settings, accounts and services, administrator rights, shutting down, or deleting a whole drive or your home folder. WebLLM tells you what it would do and which step, and you press Run yourself if you want it.'
    ], 'Turn on', 'Cancel', opts).then(function (yes) {
      if (yes && opts.checked) store.set('llm2shell.agenticWarning', 'hidden');
      return yes;
    });
  }

  // When the bridge was not started with Agentic allowed: restart it if this
  // app started it, otherwise explain.
  function ensureAgenticBridge() {
    if (state.hello && state.hello.allowAnyCommand) return Promise.resolve(true);
    return api.bridgeInfo().then(function (info) {
      if (!info || !info.owned) {
        toast('The bridge was started without Agentic mode. Restart it with npm.cmd run start:agentic, or close it and press Start with Agentic here.', true);
        return false;
      }
      return confirmDialog('Restart the bridge with Agentic allowed?', [
        'The bridge this app started does not allow Agentic mode. Restarting takes a second; running commands stop.'
      ], 'Restart', 'Cancel').then(function (yes) {
        if (!yes) return false;
        return api.restartBridge(true).then(function (reply) {
          if (!reply.ok) { toast(reply.message, true); return false; }
          store.set('llm2shell.bridgeAuto', 'agentic');
          return waitFor(function () { return online() && state.hello && state.hello.allowAnyCommand; }, 15000);
        });
      });
    });
  }

  // The key of a browser tab after the bridge may have restarted: the same
  // tab id in the same browser comes back under a new extension client.
  function sameTabAgain(key, tab) {
    function find() {
      if (state.tabs.has(key)) return key;
      var match = null;
      state.tabs.forEach(function (t, k) { if (t.tabId === tab.tabId && t.browser === tab.browser) match = k; });
      return match;
    }
    if (find()) return Promise.resolve(find());
    return waitFor(function () { return Boolean(find()); }, 15000).then(function (ok) {
      if (!ok) { toast('The chat’s browser tab did not come back after the bridge restarted.', true); return null; }
      return find();
    });
  }

  // paused (optional): while it says yes, the time does not count.
  function waitFor(test, timeoutMs, paused) {
    var start = Date.now();
    return new Promise(function (resolve) {
      (function check() {
        if (test()) { resolve(true); return; }
        if (paused && paused()) start = Date.now();
        if (Date.now() - start > timeoutMs) { resolve(false); return; }
        setTimeout(check, 150);
      })();
    });
  }

  function setMode(mode) {
    var tab = activeTab();
    if (!tab) {
      if (mode === 'agentic') {
        agenticConsent().then(function (yes) {
          if (!yes) return;
          ensureAgenticBridge().then(function (ok) {
            if (!ok) return;
            state.newMode = 'agentic';
            renderComposer();
          });
        });
        return;
      }
      state.newMode = mode;
      renderComposer();
      return;
    }
    if (mode === 'chat') {
      if (tab.agentic) tabRequest('agentic', { on: false });
      return;
    }
    if (tab.agentic) return;
    var key = state.active;
    agenticConsent().then(function (yes) {
      if (!yes) return null;
      return ensureAgenticBridge();
    }).then(function (ok) {
      if (!ok) return null;
      return sameTabAgain(key, tab);
    }).then(function (found) {
      if (!found) return;
      if (found !== key) {
        // A restarted bridge gives every tab a new key: follow this chat there.
        key = found;
        if (!state.active || !state.tabs.has(state.active)) selectSession(key);
      }
      return req(key, 'agentic', { on: true }).then(function (reply) {
        if (!reply.ok) { toast(reply.message || 'Could not turn on Agentic mode.', true); return; }
        var s = state.sessions.get(key);
        var t = state.tabs.get(key);
        // Brief Gemini unless this chat already has the instructions.
        if (s && !hasBriefing(s) && t && !t.busy && !briefsFirst(key)) {
          req(key, 'prompt', {}, 30000).then(function (r) {
            if (!r.ok) toast(r.message || 'Could not send the agent briefing.', true);
            else toast('Agentic mode is on. ' + ai() + ' has its instructions.');
          });
        } else {
          toast('Agentic mode is on.');
        }
      });
    });
  }

  // --------------------------------------------------------------- models
  // ChatGPT's model menu does not work reliably from here, so the app only
  // shows ChatGPT's current model; you change it in ChatGPT itself.
  // Claude's likewise. DeepSeek has no model menu, only its switches.
  function modelReadOnly(tab, site) { return /^(chatgpt|claude|deepseek|local)$/.test(site || siteOf(tab)); }
  // The AIs the menu offers: the local one once it is installed.
  function siteOffered(site) { return site !== 'local' || Boolean(api.localAiCheck); }

  function modelHint(tab) {
    var name = ai(tab || null);
    if (siteOf(tab || null) === 'local') return name + ' on this PC';
    return tab
      ? 'To change the model or thinking effort, use the model menu in this chat’s ' + name + ' tab in your browser.'
      : 'New ' + name + ' chats use the model last picked in ' + name + '. To change it, use the model menu in ' + name + ' in your browser.';
  }

  // The model of the ChatGPT tab that reported last: what a new chat gets.
  function latestModel(site) {
    var model = '';
    state.tabs.forEach(function (t) { if (siteOf(t) === site && t.model) model = t.model; });
    return model;
  }

  function openModelMenu() {
    var menu = $('model-menu');
    if (!menu.hidden) { menu.hidden = true; return; }
    var tab = activeTab();
    if (!tab) { fillNewModelsMenu(menu); return; }
    if (modelReadOnly(tab)) { if (siteOf(tab) !== 'local') toast(modelHint(tab)); return; }
    menu.innerHTML = '';
    menu.appendChild(el('div', 'menu-note', 'Reading ' + ai() + '’s models…'));
    menu.hidden = false;
    // A long list (ChatGPT's paid plans) scrolls instead of running off the window.
    var room = $('btn-model').getBoundingClientRect().top - 24;
    menu.style.maxHeight = room > 120 ? room + 'px' : '';
    var load = tab ? req(state.active, 'models', {}, 15000) : Promise.resolve({ ok: true, models: modelCache() });
    load.then(function (reply) {
      if (menu.hidden) return;
      if (!reply.ok) { menu.hidden = true; toast(reply.message || 'Could not read ' + ai() + '’s models.', true); return; }
      if (tab) state.modelCaches[siteOf(tab)] = reply.models || [];
      if (tab && reply.current) tab.model = reply.current;
      fillModelMenu(menu, reply.models || [], tab ? reply.current : (state.newModel && state.newModel.label));
      renderComposer();
    });
  }

  // "GPT-6.2 Sol" and "GPT-6.2 Sol · Light" read as "GPT-6.2 Sol · Light":
  // a ChatGPT Power stop already names its model.
  function pickLabel(picks) {
    var labels = picks.map(function (m) { return m.label; });
    return labels.filter(function (label) {
      return !labels.some(function (other) { return other !== label && other.indexOf(label + ' · ') === 0; });
    }).join(' · ');
  }

  function checkIcon() {
    var check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 24 24');
    check.setAttribute('class', 'check');
    check.innerHTML = '<path d="M5 12l5 5 9-10"/>';
    return check;
  }

  // New chat: Models lists the AIs, then the chosen one's models where
  // WebLLM can set them (Gemini). ChatGPT and Claude use their last pick.
  function fillNewModelsMenu(menu) {
    menu.innerHTML = '';
    menu.hidden = false;
    menu.classList.add('models-menu');
    var room = $('btn-model').getBoundingClientRect().top - 24;
    menu.style.maxHeight = room > 120 ? room + 'px' : '';
    menu.appendChild(el('div', 'menu-group', 'Models'));
    Object.keys(SITES).filter(siteOffered).forEach(function (site) {
      var on = state.newSitePicked && site === state.newSite;
      var item = el('button', 'menu-item site-item' + (on ? ' selected' : ''));
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(on));
      item.appendChild(siteIcon(site));
      var text = el('span', 'm-text');
      text.appendChild(el('span', 'm-label', SITES[site].name));
      var missing = site === 'local' && !localInstalled();
      text.appendChild(el('span', 'm-detail', missing ? 'Install in Settings › Local AI' : SITES[site].host));
      item.appendChild(text);
      item.appendChild(checkIcon());
      item.disabled = missing;
      item.onclick = function () { pickNewSite(site); };
      menu.appendChild(item);
    });
    if (!state.newSitePicked) return;
    var name = SITES[state.newSite].name;
    if (state.newSite === 'deepseek') {
      menu.appendChild(el('div', 'menu-note', 'Turn DeepThink and Search on or off with the switches next to Models.'));
      return;
    }
    if (modelReadOnly(null, state.newSite)) {
      menu.appendChild(el('div', 'menu-note', 'New ' + name + ' chats use the model last picked in ' + name + '.'));
      return;
    }
    var models = modelCache();
    if (!models.length) {
      menu.appendChild(el('div', 'menu-note', 'New ' + name + ' chats start on its default model. Open a ' + name + ' chat once to choose others here.'));
      return;
    }
    menu.appendChild(el('div', 'menu-sep'));
    menu.appendChild(el('div', 'menu-group', name + ' model'));
    fillModelMenu(menu, models, state.newModel && state.newModel.label, true);
  }

  function pickNewSite(site) {
    if (!SITES[site] || state.pendingNew) return;
    if (site !== state.newSite) {
      state.newSite = site;
      state.newModel = null; // models differ per site
      store.set('llm2shell.newSite', site);
    }
    state.newSitePicked = true;
    state.needModel = false;
    renderAll();
    // Gemini's own models follow in the same menu; otherwise it is done.
    if (!modelReadOnly(null, site) && modelCache().length) fillNewModelsMenu($('model-menu'));
    else $('model-menu').hidden = true;
    $('input').focus();
  }

  function fillModelMenu(menu, models, current, append) {
    if (!append) { menu.innerHTML = ''; menu.classList.remove('models-menu'); }
    var available = models.filter(function (m) { return !m.locked; });
    var locked = models.length - available.length;
    // ChatGPT's paid plans send two groups: Model and Thinking effort. Each
    // has its own pick, so only the flags mark the selection there.
    var grouped = models.some(function (m) { return m.group; });
    var group = null;
    available.forEach(function (m) {
      if (grouped && m.group !== group) {
        group = m.group;
        menu.appendChild(el('div', 'menu-group', group || ''));
      }
      var on = grouped ? m.selected : (m.selected || m.label === current);
      var item = el('button', 'menu-item' + (on ? ' selected' : ''));
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      var text = el('span', 'm-text');
      text.appendChild(el('span', 'm-label', m.label));
      if (m.detail) text.appendChild(el('span', 'm-detail', m.detail));
      item.appendChild(text);
      item.appendChild(checkIcon());
      item.onclick = function () { chooseModel(m); };
      menu.appendChild(item);
    });
    if (!available.length) menu.appendChild(el('div', 'menu-note', ai() + ' shows no models on this page.'));
    if (locked) menu.appendChild(el('div', 'menu-note', locked === 1 ? '1 more model needs a paid ' + ai() + ' plan.' : locked + ' more models need a paid ' + ai() + ' plan.'));
  }

  function chooseModel(m) {
    $('model-menu').hidden = true;
    var tab = activeTab();
    var cache = modelCache();
    var mark = function () {
      cache.forEach(function (x) { if ((x.group || '') === (m.group || '')) x.selected = x.id === m.id; });
    };
    if (!tab) {
      mark();
      if (!m.group) {
        state.newModel = { id: m.id, label: m.label };
      } else {
        // One pick per group, all applied to the new tab in order.
        var picks = cache.filter(function (x) { return x.selected && x.group; });
        state.newModel = { picks: picks.map(function (x) { return { id: x.id, label: x.label }; }), label: pickLabel(picks) };
      }
      renderComposer();
      return;
    }
    tabRequest('model', { id: m.id }, 15000).then(function (reply) {
      if (reply.ok) { mark(); tab.model = reply.current || m.label; renderComposer(); }
    });
  }

  // ------------------------------------------------------------- new chat
  // The first message on the New chat screen opens a tab, picks the model,
  // turns on Agentic mode if that mode is chosen, then sends the message with
  // the instructions after it.
  function startNewChat(text, files) {
    var agentic = state.newMode === 'agentic';
    var pending = { text: text, files: files, agentic: agentic, model: state.newModel, workspace: state.newWorkspace, site: state.newSite, stage: 'opening', stageText: 'Opening ' + ai() + '…', tabId: null, key: null, started: Date.now(),
      switches: state.newSite === 'deepseek' ? newSwitchList() : [] };
    state.pendingNew = pending;
    renderAll();
    var ready = agentic
      ? agenticConsent().then(function (yes) {
        if (!yes) throw new Error('New chat cancelled. Switch to Chat to start without Agentic mode.');
        return ensureAgenticBridge();
      })
      : Promise.resolve(true);
    return ready.then(function (ok) {
      if (!ok) throw new Error('Agentic mode is not allowed by the bridge.');
      return openChatTab(pending.site);
    }).then(function (reply) {
      if (!reply.ok) throw new Error(reply.message || 'Could not open a ' + ai() + ' tab.');
      pending.tabId = reply.tabId;
      pending.clientId = reply.clientId || null;
      advanceNewChat();
      return waitFor(function () { return pending.key || state.pendingNew !== pending; }, NEW_TAB_TIMEOUT, function () { return newChatNeeds(pending); });
    }).then(function (found) {
      if (state.pendingNew !== pending) return;
      if (!found) throw new Error('The new ' + ai() + ' tab did not connect. Check that the extension is loaded.');
      // Signed out, or a human check first: the message waits for you.
      return waitFor(function () { return state.pendingNew !== pending || newChatReady(pending); }, PAGE_READY_TIMEOUT, function () { return newChatNeeds(pending); }).then(function () {
        if (state.pendingNew === pending) return setUpNewChat(pending);
      });
    }).catch(function (error) {
      if (state.pendingNew === pending) state.pendingNew = null;
      toast(error.message, true);
      // A chat inside the app that did not start (often: not signed in) shows its page.
      var app = appExtension();
      if (app && pending.clientId === app.clientId && pending.tabId != null) {
        if (!pending.key) state.looseView = pending.tabId;
        setDrawer(true, 'browser');
      }
      restoreDraft(text, files);
      renderAll();
    });
  }

  function openChatTab(site) {
    if (site === 'local') return Promise.resolve(createLocalChat());
    if (state.appSites[site] && api.appBrowserOpen) return openInAppChat(site);
    return openOutsideTab(site);
  }
  // A new tab in a browser outside the app (never the app's own extension,
  // which cannot open tabs).
  function openOutsideTab(site) {
    // Without the app's own extension connected, the bridge picks as before.
    if (!appExtension()) return api.request({ type: 'browser.request', action: 'newTab', payload: { site: site } });
    var outside = (state.extensions || []).filter(function (e) { return e.browser !== APP_BROWSER; })[0];
    if (!outside) return Promise.resolve({ ok: false, message: 'No browser outside WebLLM has the WebLLM extension connected.' });
    return api.request({ type: 'browser.request', clientId: outside.clientId, action: 'newTab', payload: { site: site } }).then(function (reply) {
      return reply && reply.ok ? Object.assign({}, reply, { clientId: outside.clientId }) : reply;
    });
  }

  // ------------------------------------------------------------ local AI
  // Qwen4-35B-A3B on this PC (desktop/localAi.js runs it with llama.cpp).
  // Its chats live in the app: each is a "tab" keyed local:<id>, saved in
  // ~/.WebLLM/local-ai/chats, answered by the model through the app, and in
  // Agentic mode its commands run through the bridge like any chat's.
  var LOCAL = window.WebLLMLocal;
  var LOCAL_BROWSER = 'This PC';
  var localChats = new Map();      // id -> { id, title, created, agentic, sessionId, sessions, workspace, messages, seq, queued }
  var localRuns = new Map();       // reqId -> { resolve, stdout, stderr }
  var localReplies = new Map();    // reply id -> { chat, message }
  state.localAi = { info: null, loading: null, progress: null, chosen: null, rate: 0, server: 'off', speed: null, limits: null, system: null };
  var LOCAL_PARTS = [
    { id: 'messages', label: 'Messages', color: '#a8c7fa' },
    { id: 'instructions', label: 'WebLLM instructions', color: '#f28b82' },
    { id: 'results', label: 'Command results', color: '#81c995' },
    { id: 'format', label: 'Chat format', color: '#9aa0a6' }
  ];

  // Tokens the model keeps in mind: what it reported when it started, else
  // what it will start with on this PC (set from its graphics memory).
  function localCtx() {
    var l = state.localAi.limits;
    var info = state.localAi.info;
    return (l && l.ctx) || (info && info.context) || 32768;
  }
  // Room left for the answer and its thinking.
  function localBudget() {
    var ctx = localCtx();
    return ctx - Math.min(16384, Math.floor(ctx / 4));
  }
  // The Agentic briefing, as the model's system prompt.
  function localBriefing(chat) {
    var build = window.LLM2ShellAutoRunAnyPrompt;
    return typeof build === 'function' ? build({ os: 'Windows', shell: 'powershell', workspace: chat.workspace || '', local: true, context: localCtx() }) : '';
  }
  // A short fingerprint of a briefing, kept with the chat with its count.
  function textKey(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16) + ':' + text.length;
  }
  // The briefing's exact size: counted in this run, or saved with the chat.
  function localSystemTokens(text, chat) {
    var known = state.localAi.system;
    if (known && known.text === text) return known.tokens;
    var saved = chat && chat.system;
    return saved && saved.key === textKey(text) ? saved.tokens : null;
  }
  function localPart(m) {
    var text = String(m.markdown || '');
    if (m.role === 'user' && AGENT_PROMPT.test(text)) return 'instructions';
    if (m.role === 'tool' || (m.role === 'user' && /^### LLM2Shell result/.test(text))) return 'results';
    return 'messages';
  }
  // Exact once the model has counted each message; until then, estimates.
  function localContext(chat) {
    var sums = { messages: 0, instructions: 0, results: 0, format: 0 };
    var exact = true;
    var done = chat.messages.filter(function (m) { return m.done !== false; });
    var system = chat.agentic ? localBriefing(chat) : '';
    if (system) done = done.filter(function (m) { return !(m.role === 'user' && AGENT_PROMPT.test(m.markdown || '')); });
    var kept = chat.dropped ? done.slice(0, 1).concat(done.slice(1 + chat.dropped)) : done;
    var systemTokens = system ? localSystemTokens(system, chat) : 0;
    if (system) {
      if (systemTokens == null) exact = false;
      sums.instructions += systemTokens != null ? systemTokens : Math.ceil(system.length / 4);
    }
    kept.forEach(function (m) {
      if (m.tokens == null) exact = false;
      sums[localPart(m)] += m.tokens != null ? m.tokens : Math.ceil(String(m.markdown || '').length / 4);
    });
    // What the chat's wrapping takes: the last prompt's exact size, less the
    // messages it held.
    var sent = (chat.lastSent || []).map(function (id) { return chat.messages.filter(function (m) { return m.id === id; })[0]; });
    if (chat.prompt != null && sent.length && sent.every(function (m) { return m && m.tokens != null; })) {
      sums.format = Math.max(0, chat.prompt - sent.reduce(function (n, m) { return n + m.tokens; }, 0) - (chat.lastSystem && systemTokens ? systemTokens : 0));
    } else if (kept.length) exact = false;
    var max = localCtx();
    var note = (exact ? 'Exact.' : 'Estimated until ' + SITES.local.name + ' answers.') +
      (chat.dropped ? ' The ' + chat.dropped + ' oldest messages no longer fit.' : '');
    return {
      parts: LOCAL_PARTS.map(function (p) { return { label: p.label, color: p.color, value: sums[p.id] }; }),
      total: sums.messages + sums.instructions + sums.results + sums.format, max: max, exact: exact, note: note
    };
  }
  // Counts the messages the model has not counted yet (only while it runs).
  function countLocalTokens(chat) {
    if (!api.localAiTokens || chat.counting) return;
    var need = chat.messages.filter(function (m) { return m.done !== false && m.tokens == null; });
    var system = chat.agentic ? localBriefing(chat) : '';
    var known = system ? localSystemTokens(system, chat) : null;
    var countSystem = system && known == null;
    if (system && known != null && !(chat.system && chat.system.key === textKey(system))) {
      chat.system = { key: textKey(system), tokens: known };
      saveLocal(chat);
    }
    if (!need.length && !countSystem) return;
    var texts = need.map(function (m) { return String(m.markdown || ''); });
    if (countSystem) texts.push(system);
    chat.counting = true;
    api.localAiTokens(texts).then(function (r) {
      chat.counting = false;
      if (!r || !r.ok) return;
      need.forEach(function (m, i) { m.tokens = r.counts[i]; });
      if (countSystem) {
        state.localAi.system = { text: system, tokens: r.counts[need.length] };
        chat.system = { key: textKey(system), tokens: r.counts[need.length] };
      }
      saveLocal(chat);
      if (state.active === 'local:' + chat.id) renderEnvironment();
    }, function () { chat.counting = false; });
  }

  function isLocalKey(key) { return /^local:/.test(String(key || '')); }
  function localInstalled() { return Boolean(state.localAi.info && state.localAi.info.installed); }
  function localTab(chat) {
    return { key: 'local:' + chat.id, tabId: chat.id, site: 'local', title: chat.title || 'New chat', browser: LOCAL_BROWSER, connected: true,
      busy: Boolean(chat.busy), working: Boolean(chat.working), agentic: Boolean(chat.agentic), autoSend: Boolean(chat.agentic), allowAnyCommand: true,
      sessionId: chat.sessionId || null, sessions: chat.sessions || [], workspace: chat.workspace || '', chatId: 'local-' + chat.id,
      queued: chat.queued ? { text: chat.queued, files: [] } : null, beat: Date.now(), model: '' };
  }
  function localTabs() { var out = []; localChats.forEach(function (c) { out.push(localTab(c)); }); return out; }
  function saveLocal(chat) {
    if (!api.localAiSaveChat) return;
    api.localAiSaveChat({ id: chat.id, title: chat.title, created: chat.created, agentic: chat.agentic, sessionId: chat.sessionId,
      sessions: chat.sessions, workspace: chat.workspace, seq: chat.seq, prompt: chat.prompt, lastSent: chat.lastSent, lastSystem: Boolean(chat.lastSystem), dropped: chat.dropped || 0, system: chat.system || null,
      messages: chat.messages.filter(function (m) { return m.done !== false; }) });
  }
  // The chat as the app's chat view sees it.
  function localEmit(chat, messages, reset) {
    applyChatUpdate({ key: 'local:' + chat.id, chatId: 'local-' + chat.id, reset: Boolean(reset), busy: Boolean(chat.busy),
      messages: (messages || chat.messages).map(function (m) { return { id: m.id, role: m.role === 'tool' ? 'user' : m.role, markdown: m.markdown, files: m.files || [], done: m.done !== false }; }) });
  }
  function createLocalChat() {
    var id = Date.now();
    while (localChats.has(id)) id++;
    var chat = { id: id, title: '', created: new Date().toISOString(), agentic: false, sessionId: null, sessions: [], workspace: '', messages: [], seq: 0, queued: '' };
    localChats.set(id, chat);
    refreshLocal();
    localEmit(chat, [], true);
    return { ok: true, tabId: id, clientId: 'local' };
  }

  function localReq(key, action, payload) {
    var chat = localChats.get(Number(String(key).slice(6)));
    if (!chat) return Promise.resolve({ ok: false, message: 'That chat is gone.' });
    switch (action) {
      case 'send':
        return Promise.resolve(localSend(chat, String(payload.text || ''), payload.files || []));
      case 'queue':
        if (chat.busy || chat.working) {
          chat.queued = [chat.queued, String(payload.text || '')].filter(function (t) { return t && t.trim(); }).join('\n\n');
          refreshLocal();
          return Promise.resolve({ ok: true });
        }
        return Promise.resolve(localSend(chat, String(payload.text || ''), payload.files || []));
      case 'unqueue':
        chat.queued = '';
        refreshLocal();
        return Promise.resolve({ ok: true });
      case 'stop': {
        var stopped = [];
        if (chat.replyId && api.localAiAbort) { api.localAiAbort(chat.replyId); stopped.push('reply'); }
        if (chat.working) { chat.stopStep = true; stopped.push('step'); }
        return Promise.resolve({ ok: true, stopped: stopped });
      }
      case 'agentic':
        chat.agentic = payload.on === true;
        saveLocal(chat);
        refreshLocal();
        return Promise.resolve({ ok: true });
      case 'prompt':
        // Its instructions are its system prompt, sent with every answer.
        return Promise.resolve({ ok: true });
      case 'session':
        chat.sessionId = payload.sessionId || null;
        if (payload.session) chat.sessions = [payload.session];
        chat.workspace = payload.workspace || chat.workspace;
        saveLocal(chat);
        refreshLocal();
        return Promise.resolve({ ok: true });
      case 'close':
        if (chat.replyId && api.localAiAbort) api.localAiAbort(chat.replyId);
        localChats.delete(chat.id);
        if (api.localAiDeleteChat) api.localAiDeleteChat(chat.id);
        refreshLocal();
        return Promise.resolve({ ok: true });
      case 'run':
        localStep(chat, String(payload.command || ''), String(payload.lang || 'powershell'), 'run');
        return Promise.resolve({ ok: true });
      case 'models':
        return Promise.resolve({ ok: true, models: [], current: '' });
      case 'focus': case 'history': case 'prefs': case 'autosend':
        return Promise.resolve({ ok: true });
      default:
        return Promise.resolve({ ok: false, message: 'Not available for ' + SITES.local.name + ' on this PC.' });
    }
  }

  // A message of yours (or WebLLM's) to the local model, and its answer.
  function localSend(chat, text, files) {
    if (!text.trim()) return { ok: false, message: 'The message is empty.' };
    if (chat.busy) return { ok: false, message: SITES.local.name + ' is still answering. Wait for it, or press Stop.' };
    if (files && files.length) toast(SITES.local.name + ' on this PC reads text only for now; the files were not sent.', true);
    chat.seq++;
    var mine = { id: 'u' + chat.seq, role: 'user', markdown: text, done: true };
    chat.messages.push(mine);
    if (!chat.title && !AGENT_PROMPT.test(text)) chat.title = withoutNotes(text).replace(/\s+/g, ' ').trim().slice(0, 48) || 'New chat';
    localEmit(chat, [mine]);
    localAnswer(chat);
    return { ok: true };
  }

  function localAnswer(chat) {
    chat.seq++;
    var reply = { id: 'm' + chat.seq, role: 'model', markdown: '', done: false };
    chat.messages.push(reply);
    chat.busy = true;
    var replyId = 'lr' + chat.id + '_' + chat.seq;
    chat.replyId = replyId;
    localReplies.set(replyId, { chat: chat, message: reply });
    refreshLocal();
    localEmit(chat, [reply]);
    // The briefing and the newest messages that fit its context, by tokens
    // (counted ones exactly, new ones at about 3 characters a token).
    // In Agentic mode the briefing goes first, as the system prompt (a
    // briefing sent as a message in an older chat is left out).
    var system = chat.agentic ? localBriefing(chat) : '';
    var history = chat.messages.filter(function (m) { return m !== reply && !(system && m.role === 'user' && AGENT_PROMPT.test(m.markdown || '')); });
    var systemSize = system ? (localSystemTokens(system, chat) ||Math.ceil(system.length / 3)) : 0;
    var kept = LOCAL.fit(history, localBudget() - systemSize, function (m) { return (m.tokens != null ? m.tokens : Math.ceil(String(m.markdown || '').length / 3)) + 8; });
    // A tool result whose call was left out cannot go alone.
    while (kept.length > 1 && kept[1].role === 'tool') kept.splice(1, 1);
    chat.dropped = history.length - kept.length;
    chat.lastSent = kept.map(function (m) { return m.id; });
    chat.lastSystem = Boolean(system);
    var messages = kept.map(localApiMessage);
    if (system) messages.unshift({ role: 'system', content: system });
    // In Agentic mode it works through native tools (LOCAL.TOOLS).
    api.localAiChat(replyId, messages, chat.agentic ? LOCAL.TOOLS : null).then(function (result) {
      if (result && result.usage) chat.prompt = result.usage.prompt;
      localReplies.delete(replyId);
      if (state.localAi.speed) { state.localAi.speed.live = false; paintUsageSoon(); }
      var stopped = result && !result.ok && /stopped|aborted|socket hang up/i.test(result.message || '');
      var looped = reply.looped != null && reply.looped !== false;
      if (looped) {
        reply.markdown = reply.markdown.slice(0, reply.looped).replace(/\s+$/, '') + '\n\n_Stopped: ' + SITES.local.name + ' repeated itself._';
        delete reply.looped;
      }
      if (result && !result.ok && !stopped) {
        reply.markdown = (reply.markdown ? reply.markdown + '\n\n' : '') + '_' + result.message + '_';
        toast(result.message, true);
      }
      reply.done = true;
      chat.busy = false;
      chat.replyId = null;
      saveLocal(chat);
      refreshLocal();
      localEmit(chat, [reply]);
      countLocalTokens(chat);
      if (looped && chat.agentic && (chat.nudges || 0) < 2) {
        // Twice at most in a row: tell it why, and let it try again.
        chat.nudges = (chat.nudges || 0) + 1;
        localSend(chat, '(WebLLM: your reply repeated itself and was stopped. Call run_command for the next step.)', []);
        return;
      }
      if (!looped && result && result.ok) chat.nudges = 0;
      var calls = chat.agentic && !stopped && !looped && result && result.ok && result.toolCalls && result.toolCalls.length ? result.toolCalls : null;
      if (calls) localToolSteps(chat, reply, result.text || '', calls);
      else if (chat.agentic && !stopped && !looped && result && result.ok) localAgenticStep(chat, reply);
      else localFlushQueue(chat);
    });
  }

  // Each streamed piece of an answer.
  var localPaint = null;
  function onLocalDelta(d) {
    var r = localReplies.get(d.id);
    if (!r) return;
    if (d.text) r.message.markdown += d.text;
    // A reply caught repeating itself is stopped (checked once a second).
    if (d.text && !r.message.looped && Date.now() - (r.checked || 0) > 1000) {
      r.checked = Date.now();
      var cut = LOCAL.repeatsFrom(r.message.markdown);
      if (cut >= 0) { r.message.looped = cut; if (api.localAiAbort) api.localAiAbort(d.id); }
    }
    if (d.speed) { state.localAi.speed = { tps: d.speed, live: true }; paintUsageSoon(); }
    if (localPaint) return;
    localPaint = setTimeout(function () {
      localPaint = null;
      localReplies.forEach(function (x) { localEmit(x.chat, [x.message]); });
    }, 80);
  }

  // A message as the model's API takes it.
  function localApiMessage(m) {
    if (m.role === 'user') return { role: 'user', content: m.markdown };
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.markdown };
    if (!m.toolCalls) return { role: 'assistant', content: m.markdown };
    return { role: 'assistant', content: m.raw || '', tool_calls: m.toolCalls.map(function (c) {
      return { id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } };
    }) };
  }
  // How a call shows in the chat: the command it runs.
  function localCallText(call) {
    var cmd = LOCAL.toolCommand(call.name, call.arguments);
    return '```powershell\n' + (cmd.command || call.name + ' ' + call.arguments) + '\n```';
  }
  // Agentic mode with tools: each call runs through the bridge in turn, its
  // result goes back as the call's answer, then the model continues.
  function localToolSteps(chat, reply, text, calls) {
    reply.raw = text;
    reply.toolCalls = calls;
    reply.markdown = [text.trim()].concat(calls.map(localCallText)).filter(Boolean).join('\n\n');
    localEmit(chat, [reply]);
    saveLocal(chat);
    var i = 0;
    (function next() {
      if (!localChats.has(chat.id)) return;
      if (i >= calls.length) {
        var queued = chat.queued;
        chat.queued = '';
        if (queued) localSend(chat, queued, []);
        else localAnswer(chat);
        return;
      }
      var call = calls[i++];
      var cmd = LOCAL.toolCommand(call.name, call.arguments);
      var done = function (report) {
        chat.seq++;
        var answer = { id: 't' + chat.seq, role: 'tool', toolCallId: call.id, name: call.name, markdown: report, done: true };
        chat.messages.push(answer);
        localEmit(chat, [answer]);
        saveLocal(chat);
        if (chat.stopStep) { chat.stopStep = false; localFlushQueue(chat); return; }
        next();
      };
      if (cmd.error) { done('### LLM2Shell result\n\n**Status:** not executed\n\n' + cmd.error); return; }
      localRun(chat, cmd.command, 'powershell', 'run.any').then(function (rec) { if (rec) done(LOCAL.report(rec)); });
    })();
  }

  // Agentic mode: the reply's one shell block runs; its result goes back.
  function localAgenticStep(chat, reply) {
    var found = LOCAL.shellBlocks(reply.markdown);
    if (!found.length) { localFlushQueue(chat); return; }
    if (found.length > 1) { localSendResult(chat, LOCAL.report({ multiple: found.length })); return; }
    localStep(chat, found[0].code, found[0].lang, 'run.any');
  }
  // One command through the bridge, for this chat: its safety net, sandbox
  // and Terminal panel apply. Resolves with the result, or null when the
  // bridge is off.
  function localRun(chat, command, lang, type) {
    if (!online()) {
      toast('The bridge is not connected, so the command did not run.', true);
      return Promise.resolve({ command: command, exitCode: -1, stderr: 'The bridge is not connected, so nothing ran. Ask the user to turn it on.' });
    }
    chat.working = true;
    chat.stopStep = false;
    refreshLocal();
    var reqId = randomId('lr_');
    return new Promise(function (resolve) {
      localRuns.set(reqId, { resolve: resolve, stdout: '', stderr: '' });
      api.send({ type: type, reqId: reqId, command: command, lang: lang, key: 'local:' + chat.id, sessionId: chat.sessionId || undefined, source: 'agentic' });
      setTimeout(function () { if (localRuns.has(reqId)) { localRuns.delete(reqId); resolve({ command: command, exitCode: -1, stderr: 'No result came back from the bridge.' }); } }, 15 * 60 * 1000);
    }).then(function (rec) {
      chat.working = false;
      refreshLocal();
      return rec;
    });
  }
  function localStep(chat, command, lang, type) {
    if (!command.trim()) return;
    if (!online()) { toast('The bridge is not connected, so the command did not run.', true); return; }
    localRun(chat, command, lang, type).then(function (rec) {
      if (chat.stopStep || !localChats.has(chat.id)) { chat.stopStep = false; localFlushQueue(chat); return; }
      if (type === 'run' && !chat.agentic) { localFlushQueue(chat); return; }
      localSendResult(chat, LOCAL.report(rec));
    });
  }
  function localSendResult(chat, text) {
    var queued = chat.queued;
    chat.queued = '';
    localSend(chat, queued ? text + '\n\n' + queued : text, []);
  }
  function localFlushQueue(chat) {
    if (!chat.queued || chat.busy || chat.working) return;
    var text = chat.queued;
    chat.queued = '';
    localSend(chat, text, []);
  }
  function localRunEvent(msg) {
    var ev = msg.event || {};
    var run = ev.reqId && localRuns.get(ev.reqId);
    if (!run) return;
    if (ev.type === 'output') { if (ev.stream === 'stderr') run.stderr += ev.data || ''; else run.stdout += ev.data || ''; }
    if (ev.type === 'result') {
      localRuns.delete(ev.reqId);
      run.resolve({ command: ev.command, exitCode: ev.exitCode, stdout: ev.stdout != null ? ev.stdout : run.stdout,
        stderr: ev.stderr != null ? ev.stderr : run.stderr, timedOut: ev.timedOut, invalid: ev.invalid, sandbox: ev.sandbox });
    }
  }
  function localRunError(msg) {
    var run = msg.reqId && localRuns.get(msg.reqId);
    if (!run) return false;
    localRuns.delete(msg.reqId);
    run.resolve(msg.held ? { command: msg.command, held: msg.message } : { command: msg.command, exitCode: -1, stderr: msg.message || 'The bridge did not run it.' });
    return true;
  }

  // ----- Environment panel: what the local model takes of this PC
  var localWatching = false;
  var usagePaint = null;
  function paintUsageSoon() {
    if (usagePaint) return;
    usagePaint = setTimeout(function () {
      usagePaint = null;
      var card = $('local-usage');
      if (card) paintLocalUsage(card);
    }, 400);
  }
  // Answer speed, against the best this PC has reached (kept across starts).
  function localBest(tps) {
    var best = Number(store.get('webllm.localBestSpeed')) || 0;
    if (tps > best) { best = tps; store.set('webllm.localBestSpeed', String(Math.round(tps * 10) / 10)); }
    return best;
  }
  function speedRow(on) {
    var sp = on ? state.localAi.speed : null;
    var best = localBest(sp ? sp.tps : 0);
    var row = el('div', 'usage-row usage-speed');
    row.title = best ? 'Best on this PC: ' + Math.round(best) + ' tokens/s' : '';
    row.appendChild(el('b', '', 'Speed'));
    var bar = el('div', 'usage-bar');
    if (sp && best) {
      var ratio = Math.min(1, sp.tps / best);
      var fill = el('span', 'speed');
      fill.style.width = Math.round(ratio * 100) + '%';
      fill.style.background = 'hsl(' + Math.round(ratio * 120) + ', 65%, 62%)'; // red when slow, green near the best
      bar.appendChild(fill);
    }
    row.appendChild(bar);
    row.appendChild(el('span', 'usage-pct', sp ? Math.round(sp.tps) + ' tokens/s' : '—'));
    return row;
  }
  function watchLocalUsage(on) {
    if (!api.localAiWatch || on === localWatching) return;
    localWatching = on;
    api.localAiWatch(on);
  }
  function localUsageCard() {
    if (!localInstalled()) return null;
    var card = el('section', 'env-card');
    card.id = 'local-usage';
    paintLocalUsage(card);
    return card;
  }
  // One row: label, a bar (the model's part in blue over everything in use), percent.
  function usageRow(label, usedPct, qwenPct, title, warn) {
    var row = el('div', 'usage-row' + (warn ? ' warn' : ''));
    row.title = title;
    row.appendChild(el('b', '', label));
    var bar = el('div', 'usage-bar');
    var all = el('span', 'all');
    all.style.width = usedPct + '%';
    bar.appendChild(all);
    if (qwenPct != null) {
      var qwen = el('span', 'qwen');
      qwen.style.width = Math.min(qwenPct, usedPct) + '%';
      bar.appendChild(qwen);
    }
    row.appendChild(bar);
    row.appendChild(el('span', 'usage-pct', usedPct + '%'));
    return row;
  }
  function paintLocalUsage(card) {
    card.innerHTML = '';
    var u = state.localAi.usage;
    var server = state.localAi.server;
    var on = server === 'running' || server === 'starting' || Boolean(u && u.running);
    var head = el('div', 'usage-head');
    head.appendChild(el('h4', 'env-title', 'Local AI · ' + SITES.local.name));
    var st = el('span', 'usage-state' + (on ? ' on' : ''));
    st.appendChild(el('span', on ? 'dot-ok' : 'dot-idle'));
    st.appendChild(document.createTextNode(server === 'starting' ? 'Loading' : on ? 'Running' : 'Off'));
    head.appendChild(st);
    card.appendChild(head);
    if (!u) { card.appendChild(el('div', 'env-note', 'Reading this PC…')); return; }
    var q = on ? 1 : 0; // when off, the model takes nothing
    var rows = el('div', 'usage-rows');
    rows.appendChild(usageRow('RAM', u.ram.usedPct, u.ram.qwenPct * q,
      u.ram.usedGB.toFixed(1) + ' of ' + u.ram.totalGB.toFixed(1) + ' GB in use; ' + SITES.local.name + ' ' + (u.ram.qwenGB * q).toFixed(1) + ' GB'));
    if (u.vram) {
      rows.appendChild(usageRow('VRAM', u.vram.usedPct, u.vram.qwenPct * q,
        u.vram.usedGB.toFixed(1) + ' of ' + u.vram.totalGB.toFixed(1) + ' GB in use; ' + SITES.local.name + ' ' + (u.vram.qwenGB * q).toFixed(1) + ' GB'));
    }
    rows.appendChild(usageRow('GPU', u.gpu.usedPct, u.gpu.qwenPct * q, 'In use ' + u.gpu.usedPct + '%; ' + SITES.local.name + ' ' + u.gpu.qwenPct * q + '%'));
    var pg = u.paging;
    rows.appendChild(usageRow('Paging', pg.filePct || 0, null,
      (pg.drive ? 'Page file on ' + pg.drive + ': ' + pg.fileUsedGB.toFixed(1) + ' of ' + pg.fileSizeGB.toFixed(1) + ' GB in use' : 'No page file') + ' · ' + pg.readsPerSec + ' reads a second', pg.active));
    rows.appendChild(speedRow(on));
    card.appendChild(rows);
    if (pg.active) card.appendChild(el('div', 'usage-warn', 'Paging to ' + (pg.drive || 'disk') + ', so everything slows down. Use a smaller size or close other apps.'));
    var legend = el('div', 'usage-legend');
    [['qwen', 'Qwen'], ['', 'Other apps']].forEach(function (x) {
      var item = el('span', '');
      item.appendChild(el('i', x[0]));
      item.appendChild(document.createTextNode(x[1]));
      legend.appendChild(item);
    });
    card.appendChild(legend);
    var acts = el('div', 'usage-actions');
    if (on) {
      var off = button('', 'usage-off', 'Stop ' + SITES.local.name + ' and free the memory it uses');
      off.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v9"/><path d="M6.3 7.3a8 8 0 1 0 11.4 0"/></svg>';
      off.appendChild(document.createTextNode('Turn off Qwen'));
      off.onclick = function () { turnOffLocal(off); };
      acts.appendChild(off);
    } else {
      acts.appendChild(document.createTextNode('Starts with your next message.'));
    }
    card.appendChild(acts);
  }
  // Turn off, after a warning: what it frees, and what it interrupts.
  function turnOffLocal(off) {
    var u = state.localAi.usage;
    var busy = [];
    localChats.forEach(function (c) { if (c.busy || c.working) busy.push('“' + (c.title || 'New chat') + '”'); });
    var frees = u && u.running ? 'This frees the ' + u.ram.qwenGB.toFixed(1) + ' GB of memory' + (u.vram ? ' and ' + u.vram.qwenGB.toFixed(1) + ' GB of graphics memory' : '') + ' it uses.' : 'This frees the memory it uses.';
    var warning = (busy.length
      ? 'It is answering in ' + busy.join(', ') + ': that answer stops, and an Agentic step there will not get its result. '
      : '') + 'Your next message to it loads it again, which takes a minute or two.';
    confirmDialog('Turn off ' + SITES.local.name + '?', [frees], 'Turn off', 'Cancel', { warning: warning }).then(function (yes) {
      if (!yes) return;
      if (off) off.disabled = true;
      localChats.forEach(function (c) { if (c.replyId && api.localAiAbort) api.localAiAbort(c.replyId); if (c.working) c.stopStep = true; });
      api.localAiStop().then(function () {
        state.localAi.server = 'off';
        state.localAi.speed = null;
        if (state.localAi.usage) state.localAi.usage.running = false;
        toast(SITES.local.name + ' is off; its memory is free.');
        var card = $('local-usage');
        if (card) paintLocalUsage(card);
      });
    });
  }

  // ----- Settings: Local AI
  function loadLocalInfo(force) {
    if (!api.localAiCheck) return Promise.resolve(null);
    if (state.localAi.loading && !force) return state.localAi.loading;
    state.localAi.loading = api.localAiCheck().then(function (info) {
      state.localAi.loading = null;
      state.localAi.info = info;
      if (info && info.limits) state.localAi.limits = info.limits;
      if (info && info.running && state.localAi.server === 'off') state.localAi.server = 'running';
      if (info && info.installing) state.localAi.progress = Object.assign({ variant: info.installing.variant, dir: info.installing.dir }, info.installing.progress);
      if (!state.localAi.chosen && info) state.localAi.chosen = (info.installed && info.installed.variant) || info.assess.recommended || info.assess.variants[0].id;
      if (settingsOpen() && state.settingsSection === 'local') renderSettings();
      renderComposer();
      renderEnvironment();
      return info;
    }, function () { state.localAi.loading = null; return null; });
    return state.localAi.loading;
  }
  var WARN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/></svg>';
  function settingsLocal(panel) {
    var box = el('section', 'set-section');
    var info = state.localAi.info;
    if (!info) {
      loadLocalInfo();
      box.appendChild(el('p', 'set-lead', 'Checking this PC…'));
      panel.appendChild(box);
      return;
    }
    var p = state.localAi.progress;
    var working = p && (p.phase === 'start' || p.phase === 'download' || p.phase === 'unpack');
    if (working || (p && (p.phase === 'paused' || p.phase === 'error'))) { localProgressCard(box, info, p); panel.appendChild(box); return; }
    if (info.installed && !state.localAi.changing) { localInstalledCard(box, info); panel.appendChild(box); return; }
    box.appendChild(el('h3', '', 'Run an AI on this PC'));
    box.appendChild(el('p', 'set-lead', info.model.full + ' runs here, with no account and no internet once installed. Chats with it work like the others, Agentic mode included. Nothing is installed until you press Install.'));
    var a = info.assess;
    if (a.belowMinimum) {
      var warn = el('div', 'local-warn');
      warn.innerHTML = WARN_ICON;
      var wt = el('div', '');
      wt.appendChild(el('b', '', 'This PC is below the minimum for ' + info.model.full));
      wt.appendChild(document.createTextNode(a.reasons.join(' ') + ' It would not start, or be too slow to use.'));
      warn.appendChild(wt);
      box.appendChild(warn);
    }
    var sys = el('div', 'local-card');
    sys.appendChild(el('div', 'local-card-title', 'This PC'));
    var specs = el('div', 'local-specs');
    [['Memory', Math.round(info.sys.ramGB) + ' GB'],
      ['Graphics', a.gpu ? a.gpu.name.replace(/^NVIDIA |^AMD |^Intel\(R\) /, '') + ' · ' + Math.round(a.gpu.vramGB) + ' GB' : 'None usable'],
      ['Processor', (info.sys.cpu || '').replace(/ \d+-Core Processor$/i, '').replace(/\(R\)|\(TM\)|CPU @.*$/gi, '').trim() || '–']].forEach(function (kv) {
      var c = el('div', '');
      c.appendChild(el('div', 'local-spec-k', kv[0]));
      c.appendChild(el('div', 'local-spec-v', kv[1]));
      specs.appendChild(c);
    });
    sys.appendChild(specs);
    box.appendChild(sys);
    var sizes = el('div', 'local-card');
    var rec = a.variants.filter(function (v) { return v.id === a.recommended; })[0];
    sizes.appendChild(el('div', 'local-card-title', rec ? 'Recommended for this PC: ' + rec.bits + '-bit' : 'Sizes'));
    var chosen = a.variants.filter(function (v) { return v.id === state.localAi.chosen; })[0] || a.variants[0];
    a.variants.forEach(function (v) {
      var item = button('', 'local-size' + (v.id === chosen.id ? ' on' : ''));
      item.setAttribute('role', 'radio');
      item.setAttribute('aria-checked', String(v.id === chosen.id));
      item.appendChild(el('span', 'local-radio'));
      var text = el('span', 'local-size-text');
      text.appendChild(el('div', 'local-size-name', v.label));
      text.appendChild(el('div', 'local-size-detail', v.fit === 'tight' ? 'Needs about ' + v.needGB + ' GB of memory and graphics memory together' : v.detail));
      item.appendChild(text);
      item.appendChild(el('span', 'local-size-gb', v.sizeGB.toFixed(1) + ' GB'));
      var tag = v.fit === 'fits' ? ['fits', 'Fits'] : v.fit === 'tight' ? ['tight', 'Tight'] : ['big', 'Too big'];
      item.appendChild(el('span', 'local-tag ' + tag[0], tag[1]));
      item.onclick = function () { state.localAi.chosen = v.id; renderSettings(); };
      sizes.appendChild(item);
    });
    box.appendChild(sizes);
    var acts = el('div', 'local-actions');
    var risky = chosen.fit !== 'fits';
    var go = button((risky ? 'Install anyway · ' : 'Install ') + chosen.bits + '-bit · ' + chosen.downloadGB.toFixed(1) + ' GB', 'btn small' + (risky ? '' : ' primary'));
    go.onclick = function () { localPlaceDialog(info, chosen); };
    acts.appendChild(go);
    if (state.localAi.changing) {
      var back = button('Keep the installed size', 'btn small');
      back.onclick = function () { state.localAi.changing = false; renderSettings(); };
      acts.appendChild(back);
    }
    acts.appendChild(el('span', 'set-note', 'Model ' + chosen.sizeGB.toFixed(1) + ' GB' + (chosen.downloadGB > chosen.sizeGB + 0.05 ? ' + ' + a.buildLabel + ' ' + (chosen.downloadGB - chosen.sizeGB).toFixed(1) + ' GB' : '') +
      '. From Hugging Face (' + info.model.license + '); every file is checked against its published checksum.'));
    box.appendChild(acts);
    panel.appendChild(box);
  }
  function localProgressCard(box, info, p) {
    var v = info.assess.variants.filter(function (x) { return x.id === p.variant; })[0] || {};
    box.appendChild(el('h3', '', (p.phase === 'paused' ? 'Paused: ' : p.phase === 'error' ? 'Install stopped: ' : 'Installing ') + info.model.full + (v.bits ? ' · ' + v.bits + '-bit' : '')));
    var bar = el('div', 'local-bar');
    var fill = el('span', '');
    fill.id = 'local-bar';
    fill.style.width = (p.total ? Math.min(100, p.done / p.total * 100) : 0).toFixed(1) + '%';
    bar.appendChild(fill);
    box.appendChild(bar);
    var line = el('div', 'set-note', localProgressText(p));
    line.id = 'local-progress';
    box.appendChild(line);
    if (p.phase === 'error' && p.message) box.appendChild(el('div', 'set-note', p.message));
    var acts = el('div', 'local-actions');
    if (p.phase === 'paused' || p.phase === 'error') {
      var more = button(p.phase === 'paused' ? 'Continue' : 'Try again', 'btn small primary');
      more.onclick = function () {
        if (p.dir) localInstall(p.variant, p.dir);
        else localPlaceDialog(info, info.assess.variants.filter(function (x) { return x.id === p.variant; })[0] || info.assess.variants[0]);
      };
      acts.appendChild(more);
    } else {
      var pause = button('Pause', 'btn small');
      pause.onclick = function () { api.localAiCancel(false); };
      acts.appendChild(pause);
    }
    var cancel = button('Cancel and delete', 'btn small');
    cancel.onclick = function () {
      api.localAiCancel(true).then(function () { state.localAi.progress = null; state.localAi.changing = false; loadLocalInfo(true); });
    };
    acts.appendChild(cancel);
    box.appendChild(acts);
  }
  function localProgressText(p) {
    if (p.phase === 'unpack') return 'Unpacking llama.cpp…';
    if (p.phase === 'start') return 'Starting…';
    var text = LOCAL.gb(p.done || 0) + ' of ' + LOCAL.gb(p.total || 0);
    if (p.phase === 'download' && state.localAi.rate) text += ' · ' + Math.round(state.localAi.rate / 1e6) + ' MB/s · ' + LOCAL.eta(p.done, p.total, state.localAi.rate);
    if (p.file && p.phase === 'download') text += ' · ' + p.file;
    return text;
  }
  function localInstalledCard(box, info) {
    var v = info.assess.variants.filter(function (x) { return x.id === info.installed.variant; })[0] || {};
    var row = el('div', 'local-installed');
    row.appendChild(siteIcon('local'));
    var text = el('div', '');
    text.appendChild(el('div', 'local-size-name', info.model.full + ' · ' + v.bits + '-bit'));
    text.appendChild(el('div', 'set-note', 'Installed · ' + (v.sizeGB || 0).toFixed(1) + ' GB in ' + (info.store || info.root)));
    row.appendChild(text);
    box.appendChild(row);
    var on = state.localAi.server === 'running';
    var st = el('div', 'local-status');
    st.appendChild(el('span', on ? 'dot-ok' : 'dot-idle'));
    st.appendChild(el('span', '', state.localAi.server === 'starting' ? 'Loading the model…'
      : on ? 'Running' + (state.localAi.speed ? ' · ' + Math.round(state.localAi.speed.tps) + ' tokens/s' : '') : 'Off'));
    box.appendChild(st);
    box.appendChild(el('div', 'set-note', 'It starts when you open a chat with it and stops 10 minutes after the last answer, to give the memory back. Pick ' + SITES.local.name + ' under Models for a new chat.'));
    var acts = el('div', 'local-actions');
    var power = button(on || state.localAi.server === 'starting' ? 'Stop now' : 'Start now', 'btn small');
    power.onclick = function () {
      if (on || state.localAi.server === 'starting') api.localAiStop();
      else { state.localAi.server = 'starting'; renderSettings(); api.localAiStart().then(function (r) { if (!r.ok) toast(r.message, true); }); }
    };
    acts.appendChild(power);
    var change = button('Change size', 'btn small');
    change.onclick = function () { state.localAi.changing = true; renderSettings(); };
    acts.appendChild(change);
    var remove = button('Remove', 'btn small');
    remove.onclick = function () {
      confirmDialog('Remove ' + info.model.full + '?', ['This deletes the model and llama.cpp from ' + (info.store || info.root) + ' (' + (v.sizeGB || 0).toFixed(1) + ' GB). Your local chats stay.'], 'Remove', 'Cancel').then(function (yes) {
        if (!yes) return;
        api.localAiRemove().then(function (r) {
          if (!r.ok) toast(r.message, true);
          state.localAi.chosen = null;
          loadLocalInfo(true);
        });
      });
    };
    acts.appendChild(remove);
    box.appendChild(acts);
  }
  // Where to install: a folder the user picks, the free space on its drive,
  // and Install only when there is room for all of it.
  var FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
  function localPlaceDialog(info, v) {
    var modal = $('modal');
    modal.innerHTML = '';
    var dialog = el('div', 'dialog place');
    dialog.appendChild(el('h2', '', 'Install ' + info.model.full + ' · ' + v.bits + '-bit'));
    dialog.appendChild(el('div', 'place-label', 'Location'));
    var row = el('div', 'set-path');
    var icon = el('span', 'set-path-icon');
    icon.innerHTML = FOLDER_ICON;
    row.appendChild(icon);
    var text = el('div', 'set-path-text');
    var value = el('div', 'set-path-value', '');
    value.id = 'place-path';
    text.appendChild(value);
    text.appendChild(el('div', 'set-note', 'WebLLM makes this folder and downloads the model into it.'));
    row.appendChild(text);
    var change = button('Change', 'btn small');
    row.appendChild(change);
    dialog.appendChild(row);
    var space = el('div', 'place-space');
    var head = el('div', 'place-space-head');
    var drive = el('span', '', '');
    var nums = el('span', 'place-nums', 'Checking…');
    nums.id = 'place-nums';
    head.appendChild(drive);
    head.appendChild(nums);
    space.appendChild(head);
    var bar = el('div', 'local-bar');
    var fill = el('span', '');
    bar.appendChild(fill);
    space.appendChild(bar);
    dialog.appendChild(space);
    var warn = el('div', 'local-warn');
    warn.id = 'place-warn';
    warn.hidden = true;
    dialog.appendChild(warn);
    var actions = el('div', 'dialog-actions');
    var no = button('Cancel', 'btn');
    var go = button('Install', 'btn');
    go.id = 'place-install';
    go.disabled = true;
    actions.appendChild(no);
    actions.appendChild(go);
    dialog.appendChild(actions);
    modal.appendChild(dialog);
    modal.hidden = false;
    var dir = info.place || '';
    var asked = 0;
    function check() {
      var mine = ++asked;
      go.disabled = true;
      nums.textContent = 'Checking…';
      api.localAiPlace(dir, v.id).then(function (r) {
        if (mine !== asked) return;
        if (!r || !r.ok) { value.textContent = dir; nums.textContent = ''; warn.hidden = false; warn.textContent = (r && r.message) || 'Could not check this folder.'; return; }
        value.textContent = r.store;
        drive.textContent = 'Space on ' + r.drive;
        nums.textContent = 'Needs ' + r.needGB.toFixed(1) + ' GB · ' + r.freeGB.toFixed(1) + ' GB free';
        fill.style.width = (r.freeGB > 0 ? Math.min(100, r.needGB / r.freeGB * 100) : 100).toFixed(1) + '%';
        space.classList.toggle('short', !r.enough);
        warn.hidden = r.enough;
        warn.innerHTML = '';
        if (!r.enough) {
          warn.innerHTML = WARN_ICON;
          var t = el('div', '');
          t.appendChild(el('b', '', 'Not enough space on ' + r.drive));
          t.appendChild(document.createTextNode('Free up ' + Math.max(0.1, r.needGB - r.freeGB).toFixed(1) + ' GB or choose another drive.'));
          warn.appendChild(t);
        }
        go.disabled = !r.enough;
      });
    }
    function close() {
      asked++;
      modal.hidden = true;
      modal.innerHTML = '';
      document.removeEventListener('keydown', onKey, true);
    }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
    document.addEventListener('keydown', onKey, true);
    change.onclick = function () {
      api.localAiPickPlace(dir).then(function (picked) { if (picked) { dir = picked; check(); } });
    };
    no.onclick = close;
    modal.onclick = function (e) { if (e.target === modal) close(); };
    go.onclick = function () { close(); localInstall(v.id, dir); };
    check();
  }
  function localInstall(variant, dir) {
    state.localAi.progress = { variant: variant, dir: dir, phase: 'start', done: 0, total: 0 };
    state.localAi.rate = 0;
    state.localAi.changing = false;
    renderSettings();
    api.localAiInstall(variant, dir).then(function (r) {
      if (!r.ok) { state.localAi.progress = null; toast(r.message, true); renderSettings(); }
    });
  }
  var lastProgress = null;
  function onLocalProgress(p) {
    if (p.phase === 'download' && lastProgress && lastProgress.phase === 'download' && p.done > lastProgress.done) {
      var rate = (p.done - lastProgress.done) / Math.max(0.05, (Date.now() - lastProgress.at) / 1000);
      state.localAi.rate = state.localAi.rate ? state.localAi.rate * 0.8 + rate * 0.2 : rate;
    }
    lastProgress = { phase: p.phase, done: p.done, at: Date.now() };
    if (p.phase === 'done') {
      state.localAi.progress = null;
      toast(SITES.local.name + ' is installed. Pick it under Models for a new chat.');
      loadLocalInfo(true);
      return;
    }
    var phaseChanged = !state.localAi.progress || state.localAi.progress.phase !== p.phase;
    state.localAi.progress = p;
    if (!settingsOpen() || state.settingsSection !== 'local') return;
    var fill = $('local-bar');
    if (fill && !phaseChanged) {
      fill.style.width = (p.total ? Math.min(100, p.done / p.total * 100) : 0).toFixed(1) + '%';
      $('local-progress').textContent = localProgressText(p);
    } else renderSettings();
  }
  function bindLocalAi() {
    if (!api.localAiCheck || !LOCAL) return;
    api.onLocalAi(function (kind, data) {
      if (kind === 'progress') onLocalProgress(data);
      else if (kind === 'delta') onLocalDelta(data);
      else if (kind === 'state') {
        state.localAi.server = data.state;
        if (data.state === 'running' && data.ctx) state.localAi.limits = { ctx: data.ctx, ctxTrain: data.ctxTrain || 0 };
        if (data.state === 'off') { state.localAi.speed = null; if (state.localAi.usage) state.localAi.usage.running = false; }
        if (data.state === 'running' && state.active && isLocalKey(state.active)) renderEnvironment();
        renderComposer();
        if (settingsOpen() && state.settingsSection === 'local') renderSettings();
        var stateCard = $('local-usage');
        if (stateCard) paintLocalUsage(stateCard);
      } else if (kind === 'usage') {
        state.localAi.usage = data;
        var card = $('local-usage');
        if (card) paintLocalUsage(card);
      }
    });
    loadLocalInfo();
    // No readings while the window is minimized or hidden.
    document.addEventListener('visibilitychange', function () { renderEnvironment(); });
    // Local chats from earlier.
    api.localAiChats().then(function (list) {
      (list || []).forEach(function (c) {
        var chat = { id: Number(c.id), title: c.title || '', created: c.created, agentic: Boolean(c.agentic), sessionId: c.sessionId || null,
          sessions: c.sessions || [], workspace: c.workspace || '',
          messages: (c.messages || []).map(function (m) {
            return { id: m.id, role: m.role, markdown: m.markdown, done: true, tokens: typeof m.tokens === 'number' ? m.tokens : null,
              raw: m.raw, toolCalls: Array.isArray(m.toolCalls) ? m.toolCalls : undefined, toolCallId: m.toolCallId, name: m.name };
          }),
          seq: Number(c.seq) || (c.messages || []).length, queued: '',
          prompt: typeof c.prompt === 'number' ? c.prompt : null, lastSent: Array.isArray(c.lastSent) ? c.lastSent : [], lastSystem: Boolean(c.lastSystem), dropped: Number(c.dropped) || 0,
          system: c.system && typeof c.system.key === 'string' && typeof c.system.tokens === 'number' ? { key: c.system.key, tokens: c.system.tokens } : null };
        localChats.set(chat.id, chat);
      });
      refreshLocal();
      localChats.forEach(function (chat) { localEmit(chat, null, true); });
    });
  }

  // ------------------------------------------------------ in-app browser
  // A chat can run in a view of the app itself (DeepSeek for now), with the
  // WebLLM extension loaded into it. The Browser panel shows the selected
  // chat's page; the others keep running out of sight.
  var APP_BROWSER = 'WebLLM'; // what the app's own extension calls its browser
  var APP_SITE_IDS = ['gemini', 'chatgpt', 'claude', 'deepseek'];
  // Said under an AI's switch in Settings.
  var APP_SITE_NOTES = { gemini: 'Google may refuse to sign in inside an app' };
  // DeepSeek runs in the app unless you turned that off; the others only when
  // chosen. The earlier DeepSeek-only switch carries over.
  function loadAppSites() {
    var saved = {};
    try { saved = JSON.parse(store.get('llm2shell.appSites') || '{}') || {}; } catch (e) { saved = {}; }
    if (saved.deepseek == null) saved.deepseek = store.get('llm2shell.appChats') !== 'off';
    var out = {};
    ['gemini', 'chatgpt', 'claude', 'deepseek'].forEach(function (site) { out[site] = saved[site] === true; });
    return out;
  }
  function appExtension() {
    return (state.extensions || []).filter(function (e) { return e.browser === APP_BROWSER; })[0] || null;
  }
  function inAppKey(key) {
    var ext = appExtension();
    return Boolean(ext && key && String(key).indexOf(ext.clientId + ':') === 0);
  }
  function browserLabel(name) { return name === APP_BROWSER ? 'inside WebLLM' : name; }
  // Loads the extension into the app and lets it pair with the bridge.
  var appStarting = null;
  var appPairAsked = 0;
  function startAppBrowser() {
    if (!api.appBrowserStart) return Promise.resolve({ ok: false, message: 'This version cannot open pages inside the app.' });
    if (!appStarting) {
      appStarting = api.appBrowserStart().then(function (r) {
        if (!r || !r.ok) appStarting = null;
        return r || { ok: false };
      });
    }
    return appStarting.then(function (r) {
      // Its first start gets the bridge token by pairing (asked at most once a minute).
      if (r.ok && online() && !appExtension() && Date.now() - appPairAsked > 60000) {
        appPairAsked = Date.now();
        api.send({ type: 'pair.start', seconds: 120, reqId: randomId('pair_') });
      }
      return r;
    });
  }
  function ensureAppBrowser() {
    if (appExtension()) return Promise.resolve(appExtension());
    return startAppBrowser().then(function (r) {
      if (!r.ok) throw new Error(r.message || 'Could not start the browser inside the app.');
      return waitFor(function () { return Boolean(appExtension()); }, 25000);
    }).then(function (ok) {
      if (!ok) throw new Error('The browser inside the app did not connect to the bridge. Check that the bridge is on.');
      return appExtension();
    });
  }
  function noteAppView(tabId, site) {
    if (!state.appViews.has(tabId)) state.appViews.set(tabId, { tabId: tabId, site: site, url: '' });
  }
  // The page opens first: it wakes the extension, which then connects.
  function openInAppChat(site, url) {
    var opened;
    return startAppBrowser().then(function (r) {
      if (!r.ok) throw new Error(r.message || 'Could not start the browser inside the app.');
      return api.appBrowserOpen(site, url);
    }).then(function (reply) {
      if (!reply || !reply.ok) return reply || { ok: false };
      opened = reply;
      noteAppView(reply.tabId, site);
      return ensureAppBrowser().then(function (ext) { return { ok: true, tabId: opened.tabId, clientId: ext.clientId }; });
    });
  }
  // ---------------------------------------------------------- saved chats
  // DeepSeek chats are kept on this PC as they happen (desktop/savedChats.js).
  // One opens at its address on DeepSeek. When the account you are signed in
  // to does not have it, the saved messages show, and your next message takes
  // what was saved along to a new chat.
  var SAVED_ROWS = 5;
  var PAST_SHOWN = 80;
  var saved = { list: [], at: 0, all: false, asking: false };
  function askSaved() {
    if (!api.savedChats || saved.asking) return;
    saved.asking = true;
    api.savedChats().then(function (list) { saved.list = list || []; }, function () { /* as it was */ }).then(function () {
      saved.asking = false;
      saved.at = Date.now();
      renderSaved();
    });
  }
  function ago(at) {
    var mins = Math.round((Date.now() - at) / 60000);
    return mins < 2 ? 'just now' : mins < 60 ? mins + ' min ago' : mins < 1440 ? Math.round(mins / 60) + ' h ago' : mins < 2880 ? 'yesterday' : Math.round(mins / 1440) + ' days ago';
  }
  function renderSaved() {
    var box = $('saved');
    var fresh = !state.active && !state.pendingNew && online() && Boolean(api.savedChats);
    if (fresh && Date.now() - saved.at > 5000) askSaved();
    var show = fresh && saved.list.length > 0;
    box.hidden = !show;
    $('main').classList.toggle('has-saved', show);
    var list = saved.all ? saved.list : saved.list.slice(0, SAVED_ROWS);
    var sig = show ? JSON.stringify([list.map(function (c) { return [c.id, c.task, c.cwd, ago(c.at)]; }), saved.list.length]) : '';
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.innerHTML = '';
    if (!show) return;
    box.appendChild(el('div', 'saved-head', 'Saved DeepSeek chats'));
    var rows = el('div', 'saved-rows');
    list.forEach(function (c) {
      var name = c.task || c.title || 'Untitled chat';
      var row = el('div', 'saved-row');
      var open = button('', 'saved-open', name);
      open.appendChild(siteIcon(c.site));
      open.appendChild(el('span', 'saved-title', name));
      if (c.cwd) open.appendChild(el('span', 'saved-more', folderName(c.cwd)));
      open.appendChild(el('span', 'saved-more', ago(c.at)));
      open.onclick = function () { openSaved(c); };
      var remove = button('×', 'saved-remove', 'Delete the copy on this PC');
      remove.setAttribute('aria-label', 'Delete the saved copy of ' + name);
      remove.onclick = function () {
        confirmDialog('Delete the saved copy?', ['WebLLM deletes what it saved of “' + name + '” on this PC. The chat stays in your DeepSeek account.'], 'Delete', 'Cancel').then(function (yes) {
          if (yes) api.savedChatRemove(c.id).then(askSaved);
        });
      };
      row.appendChild(open);
      row.appendChild(remove);
      rows.appendChild(row);
    });
    box.appendChild(rows);
    if (saved.list.length > SAVED_ROWS) {
      var more = button(saved.all ? 'Show fewer' : 'Show all ' + saved.list.length, 'saved-all');
      more.onclick = function () { saved.all = !saved.all; renderSaved(); };
      box.appendChild(more);
    }
  }
  function openSaved(c) {
    var there = null;
    state.tabs.forEach(function (tab, key) { if (c.url && tab.url === c.url) there = key; });
    if (there) { selectSession(there); return; }
    var pending = { text: '', files: [], saved: c, site: c.site, tabId: null, clientId: null, key: null, started: Date.now(), stageText: 'Opening the chat…', settingUp: true };
    state.pendingNew = pending;
    renderAll();
    openInAppChat(c.site, c.url || undefined).then(function (reply) {
      if (!reply || !reply.ok) throw new Error((reply && reply.message) || 'Could not open the chat.');
      pending.tabId = reply.tabId;
      pending.clientId = reply.clientId || null;
      advanceNewChat();
      return waitFor(function () { return pending.key || state.pendingNew !== pending; }, NEW_TAB_TIMEOUT, function () { return newChatNeeds(pending); });
    }).then(function (found) {
      if (!found) throw new Error('The chat’s page did not connect. Try again.');
      // Saved without an address: it can only go on in a new chat.
      if (!c.url && pending.key) return carryOn(pending.key, c.id, false);
      return null;
    }).catch(function (error) { toast(error.message, true); }).then(function () {
      if (state.pendingNew === pending) state.pendingNew = null;
      renderAll();
    });
  }
  // Pages whose chat this account does not have.
  function checkLost() {
    if (!api.savedChatAt) return;
    state.tabs.forEach(function (tab, key) {
      if (siteOf(tab) !== 'deepseek' || !inAppKey(key) || pageNeed(tab.tabId)) return;
      var page = state.appViews.get(tab.tabId);
      if (page && page.own) return; // a terminal's, which does this itself
      var dead = Boolean(tab.missing); // the page stays there, empty
      var url = (page && page.lost) || (dead ? tab.url : '');
      var s = session(key);
      if (!url || s.carry || s.lostUrl === url) return;
      s.lostUrl = url;
      api.savedChatAt(siteOf(tab), url).then(function (id) { if (id) carryOn(key, id, dead); });
    });
  }
  function carryOn(key, id, dead) {
    var s = session(key);
    s.carry = id;
    s.preparing = api.savedChat(id).then(function (chat) {
      if (!chat) { s.carry = null; return null; }
      showPast(s, chat.messages, 'This ' + SITES[chat.site].name + ' account does not have the chat above. It goes on in a new one.');
      var tab = state.tabs.get(key);
      if (dead && tab) api.appBrowserNav(tab.tabId, 'new');
      renderAll();
      scrollToBottom(true);
      return waitFor(function () { var t = state.tabs.get(key); return Boolean(t && t.ready !== false && !t.missing && (!t.chatId || t.chatId === 'new')); }, 20000).then(function (ready) {
        // As it was: in its folder, running commands if you allowed that before.
        if (!ready || !chat.agentic || !(state.hello && state.hello.allowAnyCommand) || store.get('llm2shell.agenticWarning') !== 'hidden') return null;
        return (chat.cwd ? useWorkspace(key, chat.cwd).catch(function () { /* the folder is gone */ }) : Promise.resolve()).then(function () { return reqRetry(key, 'agentic', { on: true }); });
      });
    }).then(function () { s.preparing = null; }, function () { s.preparing = null; });
    return s.preparing;
  }
  // The messages from before, above this chat's own.
  function showPast(s, messages, line) {
    dropPast(s);
    var box = el('div', 'past');
    if (messages.length > PAST_SHOWN) box.appendChild(sysLine((messages.length - PAST_SHOWN) + ' earlier messages are saved in ~/.WebLLM/chats'));
    messages.slice(-PAST_SHOWN).forEach(function (m) {
      if (m.role === 'user') {
        if (m.kind !== 'result') { box.appendChild(userBubble(null, m.text, [])); return; }
        if (m.mine) box.appendChild(userBubble(null, m.mine, []));
        box.appendChild(sysLine('Result sent to ' + ai(state.tabs.get(s.key)), '', m.text));
        return;
      }
      var node = el('div', 'msg-model');
      node.appendChild(avatarFor(s));
      var body = el('div', 'msg-body');
      var text = el('div', 'md');
      text.innerHTML = md.render(m.text);
      body.appendChild(text);
      node.appendChild(body);
      box.appendChild(node);
    });
    box.appendChild(el('div', 'past-line', line));
    s.chatEl.insertBefore(box, s.chatEl.firstChild);
    s.past = box;
  }
  function dropPast(s) { if (s.past) s.past.remove(); s.past = null; }
  // Another chat in this tab: its own earlier part, if it has one.
  function keepPast(s, was, now) {
    if (s.carry || (s.past && (!was || was === 'new'))) return;
    dropPast(s);
    var tab = state.tabs.get(s.key);
    if (!api.savedChatPast || !tab || siteOf(tab) !== 'deepseek' || !now || now === 'new') return;
    api.savedChatPast('deepseek', now).then(function (r) {
      if (!r || !r.messages.length || s.chatId !== now || s.past) return;
      showPast(s, r.messages, 'The chat went on in a new one here.');
      renderWelcome();
      if (s === activeSession()) scrollToBottom();
    });
  }

  // "Open <AI> here": a page in the panel, to sign in or start a chat.
  function openInAppPage(site) {
    startAppBrowser().then(function (r) {
      if (!r.ok) throw new Error(r.message);
      return api.appBrowserOpen(site);
    }).then(function (reply) {
      if (!reply || !reply.ok) throw new Error((reply && reply.message) || 'Could not open ' + SITES[site].name + ' here.');
      noteAppView(reply.tabId, site);
      state.looseView = reply.tabId;
      setDrawer(true, 'browser');
    }).catch(function (error) { toast(error.message, true); });
  }
  // The page the panel shows: the selected chat's, else the one opened here.
  function panelTabId() {
    if (inAppKey(state.active)) {
      var tab = activeTab();
      return tab && state.appViews.has(tab.tabId) ? tab.tabId : null;
    }
    return state.looseView != null && state.appViews.has(state.looseView) ? state.looseView : null;
  }
  function focusChat() {
    if (inAppKey(state.active)) {
      var tab = activeTab();
      if (tab && pageNeed(tab.tabId)) { state.needAway = null; renderNeed(); return; }
      state.looseView = null;
      setDrawer(true, 'browser');
      return;
    }
    tabRequest('focus');
  }
  function splitUrl(url) {
    var m = /^https?:\/\/([^/?#]+)(.*)$/i.exec(url || '');
    return m ? { host: m[1], path: m[2] === '/' ? '' : m[2] } : { host: url || '', path: '' };
  }
  // What a chat's page inside the app needs from you: 'signin', 'human' or ''.
  // The app sees where the page is; the extension sees a check on the page.
  function pageNeed(tabId) {
    var page = state.appViews.get(tabId);
    if (!page || page.popup) return ''; // it has a window of its own
    if (page.needs) return page.needs;
    var ext = appExtension();
    var tab = ext && state.tabs.get(ext.clientId + ':' + tabId);
    return (tab && tab.needs) || '';
  }
  function needText(need, site) {
    return need === 'signin' ? 'Sign in to ' + SITES[site].name : 'Confirm you are human';
  }
  function newChatInApp(p) {
    var ext = appExtension();
    return Boolean(p.tabId != null && ext && p.clientId === ext.clientId);
  }
  function newChatNeeds(p) { return newChatInApp(p) && Boolean(pageNeed(p.tabId)); }
  // Its message box is there (an extension from before this says nothing).
  function newChatReady(p) {
    if (newChatNeeds(p)) return false;
    var tab = state.tabs.get(p.key);
    return Boolean(tab && tab.connected !== false && tab.ready !== false);
  }
  // The page inside the app that belongs to the chat in view.
  function chatPageId() {
    if (state.active) return inAppKey(state.active) ? activeTab().tabId : null;
    var p = state.pendingNew;
    if (p) return newChatInApp(p) ? p.tabId : null;
    return state.lostView ? state.lostView.tabId : null;
  }
  // When that page needs you, it opens by itself in a small window over the
  // chat, which waits blurred behind it, and closes when you are done. A
  // moment's delay: sites pass through their sign-in address on the way in.
  var NEED_DELAY = 800;
  var needShown = null; // tabId of the page in the window
  var needSeen = { id: null, at: 0 };
  function renderNeed() {
    if (!api.appBrowserShow) return;
    var id = chatPageId();
    var need = id != null ? pageNeed(id) : '';
    if (!need) {
      if (state.needAway === id || !state.appViews.has(state.needAway)) state.needAway = null;
      needSeen = { id: null, at: 0 };
    } else if (needSeen.id !== id) {
      needSeen = { id: id, at: Date.now() };
      setTimeout(renderNeed, NEED_DELAY + 20);
    }
    var show = need && state.needAway !== id && Date.now() - needSeen.at >= NEED_DELAY ? id : null;
    if (show != null) {
      var page = state.appViews.get(id);
      $('need-title').textContent = needText(need, page.site);
      $('need-host').textContent = splitUrl(page.url).host;
    }
    renderNeedAccounts(show);
    if (show === needShown) return;
    needShown = show;
    $('need').hidden = show == null;
    // Nothing behind the window takes clicks or keys.
    ['chat-scroll', 'welcome', 'composer'].forEach(function (part) { $(part).toggleAttribute('inert', show != null); });
    renderTabCheck();
    renderBrowserPanel();
    if (show == null) $('input').focus();
  }
  // Sign-ins the app keeps for you (desktop/accounts.js). Only their emails
  // come here: the app itself puts a password into the page.
  var accounts = { available: false, saving: false, list: [] };
  function setAccounts(now) {
    accounts = now || accounts;
    renderNeedAccounts(needShown);
    if (settingsOpen() && state.settingsSection === 'accounts') renderSettings();
  }
  if (api.accounts) { api.accounts().then(setAccounts, function () { /* none to offer */ }); api.onAccounts(setAccounts); }
  function renderNeedAccounts(id) {
    var box = $('need-accounts');
    var page = id != null ? state.appViews.get(id) : null;
    var offer = Boolean(page && page.form && accounts.available);
    var list = offer ? accounts.list.filter(function (a) { return a.site === page.site; }) : [];
    var sig = offer ? JSON.stringify([id, accounts.saving, list.map(function (a) { return a.id; })]) : '';
    if ((box.dataset.sig || '') === sig) return;
    box.dataset.sig = sig;
    box.hidden = !offer;
    box.innerHTML = '';
    if (offer) {
      if (list.length) {
        var row = el('div', 'need-list');
        list.forEach(function (a) {
          var pick = button(a.email, '', 'Fill in this account');
          pick.onclick = function () { api.accountFill(id, a.id).then(function (r) { if (!r.ok) toast(r.message, true); }); };
          row.appendChild(pick);
        });
        box.appendChild(row);
      }
      box.appendChild(savingRow('need-save'));
    }
    syncAppView();
  }
  function savingRow(cls) {
    var row = el('div', cls);
    row.appendChild(el('span', '', 'Save email and password'));
    row.appendChild(settingSwitch(accounts.saving, 'Save email and password', function (on) { api.accountsSaving(on); }));
    return row;
  }
  // Not now: the bar above the message box opens the window again. A new chat
  // that has not started is called off, with its message back in the box.
  function putNeedAway() {
    var p = state.pendingNew;
    state.needAway = needShown;
    if (p && !p.settingUp && newChatInApp(p)) {
      state.pendingNew = null;
      if (!p.key) api.appBrowserClose(p.tabId);
      restoreDraft(p.text, p.files);
    }
    renderNeed();
    renderAll();
  }
  function renderBrowserPanel() {
    var on = state.drawer && state.panel === 'browser';
    $('browser-view').hidden = !on;
    if (on) {
      var id = panelTabId();
      if (id != null && id === needShown) id = null; // it is over the chat now
      var page = id != null ? state.appViews.get(id) : null;
      $('browser-bar').hidden = !page;
      $('browser-page').hidden = !page;
      $('browser-empty').hidden = Boolean(page);
      if (page) {
        $('browser-back').disabled = !page.canGoBack;
        $('browser-forward').disabled = !page.canGoForward;
        var parts = splitUrl(page.url);
        $('browser-host').textContent = parts.host || 'Loading…';
        $('browser-path').textContent = parts.path;
        $('browser-address').title = page.url || '';
      } else {
        renderBrowserEmpty();
      }
    }
    syncAppView();
  }
  function renderBrowserEmpty() {
    var box = $('browser-empty');
    var tab = activeTab();
    var elsewhere = tab && !inAppKey(state.active);
    var site = tab ? siteOf(tab) : state.newSite;
    var sig = [elsewhere ? tab.key : '', tab && tab.browser, online(), site, needShown != null].join('|');
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.innerHTML = GLOBE_ICON;
    if (needShown != null) {
      box.appendChild(el('div', 'browser-empty-title', 'The page is open over the chat'));
      return;
    }
    box.appendChild(el('div', 'browser-empty-title', elsewhere ? 'This chat is open in ' + (tab.browser || 'your browser') : 'Nothing is open here yet'));
    box.appendChild(el('div', 'browser-empty-note', 'Chats that run inside WebLLM show their page here. Sign in to each AI here once; Settings, under Browsers, chooses which AIs open here.'));
    var actions = el('div', 'browser-empty-actions');
    var open = button('Open ' + SITES[site].name + ' here', 'btn small primary');
    open.onclick = function () { openInAppPage(site); };
    actions.appendChild(open);
    if (elsewhere) {
      var show = button('Show the chat in ' + (tab.browser || 'the browser'), 'btn small');
      show.onclick = function () { tabRequest('focus'); };
      actions.appendChild(show);
    }
    box.appendChild(actions);
  }
  // Lays the page's view over the panel, or puts it away while the panel is
  // closed or something covers it (Settings, a dialog).
  var shownView = '';
  function syncAppView() {
    if (!api.appBrowserShow) return;
    var id = null;
    var rect = null;
    var covered = !$('settings').hidden || !$('modal').hidden || !$('onboarding').hidden;
    var inWindow = needShown != null;
    if ((inWindow || (state.drawer && state.panel === 'browser')) && !covered) {
      id = inWindow ? needShown : panelTabId();
      var r = id != null ? $(inWindow ? 'need-page' : 'browser-page').getBoundingClientRect() : null;
      if (r && r.width > 50 && r.height > 50) rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    }
    var sig = rect ? id + ':' + [rect.x, rect.y, rect.width, rect.height].join(',') : '';
    if (sig === shownView) return;
    shownView = sig;
    api.appBrowserShow(rect ? id : null, rect);
  }
  function onAppBrowser(page) {
    if (!page || page.tabId == null) return;
    if (page.closed) {
      state.appViews.delete(page.tabId);
      if (state.looseView === page.tabId) state.looseView = null;
      if (state.lostView && state.lostView.tabId === page.tabId) state.lostView = null;
    } else {
      state.appViews.set(page.tabId, page);
    }
    renderNeed();
    tellNeeds();
    renderBrowserPanel();
    checkLost();
  }
  function bindAppBrowser() {
    if (!api.appBrowserOpen) return;
    api.onAppBrowser(onAppBrowser);
    // Pages that stayed open while this window reloaded.
    api.appBrowserList().then(function (list) { (list || []).forEach(function (p) { if (!state.appViews.has(p.tabId)) state.appViews.set(p.tabId, p); }); renderBrowserPanel(); });
    $('btn-browser').onclick = function () {
      var open = state.drawer && state.panel === 'browser';
      if (!open && inAppKey(state.active)) state.looseView = null;
      setDrawer(!open, 'browser');
    };
    var nav = function (action) { return function () { var id = panelTabId(); if (id != null) api.appBrowserNav(id, action); }; };
    $('browser-back').onclick = nav('back');
    $('browser-forward').onclick = nav('forward');
    $('browser-reload').onclick = nav('reload');
    $('browser-external').onclick = nav('external');
    $('need-close').onclick = putNeedAway;
    if (window.ResizeObserver) {
      var sizes = new ResizeObserver(syncAppView);
      ['browser-page', 'need-page', 'need'].forEach(function (id) { sizes.observe($(id)); });
    }
    window.addEventListener('resize', syncAppView);
    var cover = new MutationObserver(syncAppView);
    ['settings', 'modal', 'onboarding'].forEach(function (id) { cover.observe($(id), { attributes: true, attributeFilter: ['hidden'] }); });
  }

  function advanceNewChat() {
    var p = state.pendingNew;
    if (!p || p.key || p.tabId == null) return;
    state.tabs.forEach(function (tab, key) {
      if (!p.key && tab.tabId === p.tabId && tab.connected !== false && (!p.clientId || key.indexOf(p.clientId + ':') === 0)) p.key = key;
    });
    if (p.key) {
      // The next new chat asks for its AI again.
      state.newSitePicked = false;
      state.needModel = false;
      selectSession(p.key);
    }
  }

  // Retry while the new tab's page is still loading its composer.
  function reqRetry(key, action, payload, timeoutMs) {
    var tries = 0;
    var needy = function () { var tab = inAppKey(key) && state.tabs.get(key); return Boolean(tab && pageNeed(tab.tabId)); };
    function attempt() {
      return req(key, action, payload, timeoutMs).then(function (reply) {
        // The page is asking you something: try again once you have answered.
        if (!reply.ok && needy()) {
          return waitFor(function () { return !needy(); }, 1000, needy).then(function () { tries = 0; return wait(700); }).then(attempt);
        }
        if (reply.ok || ++tries >= 15 || !/not found|no model picker|did not answer/i.test(reply.message || '')) return reply;
        return wait(700).then(attempt);
      });
    }
    return attempt();
  }

  function stage(p, text) {
    p.stageText = text;
    renderWelcome();
  }

  function setUpNewChat(p) {
    var key = p.key;
    p.settingUp = true;
    var chain = Promise.resolve({ ok: true });
    // The folder comes first so the Agentic briefing names it.
    if (p.workspace) {
      chain = chain.then(function () {
        stage(p, 'Opening ' + folderName(p.workspace) + '…');
        return useWorkspace(key, p.workspace);
      });
    }
    (p.model && !modelReadOnly(null, p.site) ? p.model.picks || [p.model] : []).forEach(function (pick) {
      chain = chain.then(function () {
        stage(p, 'Switching to ' + pick.label + '…');
        return reqRetry(key, 'model', { id: pick.id }, 15000).then(function (r) {
          if (!r.ok) toast(r.message || 'Could not switch the model; using ' + ai() + '’s default.', true);
        });
      });
    });
    (p.switches || []).forEach(function (s) {
      chain = chain.then(function () {
        stage(p, (s.on ? 'Turning on ' : 'Turning off ') + s.label + '…');
        return reqRetry(key, 'switch', { id: s.id, on: s.on }, 8000).then(function (r) {
          if (!r.ok) toast(r.message || 'Could not change ' + s.label + '.', true);
        });
      });
    });
    if (p.agentic && p.site === 'local') {
      // Its briefing is its system prompt: nothing to send or wait for.
      chain = chain.then(function () { return reqRetry(key, 'agentic', { on: true }); }).then(function (r) {
        if (!r.ok) throw new Error(r.message || 'Could not turn on Agentic mode.');
      });
    } else if (p.agentic) {
      chain = chain.then(function () {
        stage(p, 'Turning on Agentic mode…');
        return reqRetry(key, 'agentic', { on: true });
      }).then(function (r) {
        if (!r.ok) throw new Error(r.message || 'Could not turn on Agentic mode.');
        // An extension from before this briefs the AI on its own first.
        p.brief = briefsFirst(key);
        if (p.brief) return null;
        stage(p, 'Briefing ' + ai() + '…');
        return reqRetry(key, 'prompt', {}, 30000);
      }).then(function (r) {
        if (p.brief) return true;
        if (!r.ok) throw new Error(r.message || 'Could not send the agent briefing.');
        // A model on this PC may first have to load (tens of GB from disk).
        stage(p, p.site === 'local' && state.localAi.server !== 'running' ? 'Loading ' + ai() + ' on this PC…' : 'Waiting for ' + ai() + '…');
        return waitFor(function () { return briefed(key); }, p.site === 'local' ? 10 * 60 * 1000 : BRIEFING_TIMEOUT, function () { return newChatNeeds(p); });
      }).then(function (done) {
        if (!done) throw new Error(ai() + ' did not answer the briefing in time. Your message is back in the box.');
      });
    }
    return chain.then(function () {
      state.pendingNew = null;
      renderAll();
      if (!p.text.trim() && !p.files.length) return;
      return sendMessage(key, p.text, p.files, true, p.brief);
    }).catch(function (error) {
      state.pendingNew = null;
      toast(error.message, true);
      restoreDraft(p.text, p.files);
      renderAll();
    });
  }

  // The briefing was answered: a finished Gemini reply after it.
  function briefed(key) {
    var s = state.sessions.get(key);
    var tab = state.tabs.get(key);
    if (!s || !tab || tab.busy) return false;
    var briefingIndex = -1;
    var answered = false;
    s.messages.forEach(function (m) {
      if (m.role === 'user' && AGENT_PROMPT.test(m.markdown || '')) briefingIndex = Math.max(briefingIndex, messageIndex(m.id));
    });
    s.messages.forEach(function (m) {
      if (m.role === 'model' && m.done && messageIndex(m.id) > briefingIndex && briefingIndex >= 0) answered = true;
    });
    return answered;
  }

  // ------------------------------------------------------------- composer
  function restoreDraft(text, files) {
    var input = $('input');
    if (!input.value) input.value = text;
    if (!state.composerFiles.length && files.length) {
      state.composerFiles = files.map(function (f) { return f.file; }).filter(Boolean);
      state.composerFiles.forEach(function (f) { if (f.n && input.value.indexOf(imageMark(f)) === -1) input.value += ' ' + imageMark(f); });
      renderComposerFiles();
    }
    autosize();
  }

  function autosize() {
    var input = $('input');
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
    renderComposer();
  }

  // A picture stands in the text as [image 1], and above it as a thumbnail.
  // Taking out one takes out the other.
  function imageMark(file) { return '[image ' + file.n + ']'; }
  function nextImage() {
    var n = 0;
    var s = state.sessions.get(state.active);
    var tab = activeTab();
    var texts = [(tab && tab.queued && tab.queued.text) || ''];
    if (s) s.messages.forEach(function (m) { if (m.role === 'user') texts.push(m.markdown || ''); });
    texts.forEach(function (t) {
      (t.match(/\[image \d{1,4}\\?\]/g) || []).forEach(function (mark) { n = Math.max(n, parseInt(mark.slice(7), 10)); });
    });
    state.composerFiles.forEach(function (f) { n = Math.max(n, f.n || 0); });
    return n + 1;
  }
  function insertMark(file) {
    var input = $('input');
    var before = input.value.slice(0, input.selectionStart);
    var text = (before && !/\s$/.test(before) ? ' ' : '') + imageMark(file) + ' ';
    input.focus();
    // This way ctrl+z takes it back.
    var typed = false;
    try { typed = document.execCommand('insertText', false, text); } catch (e) { /* set below */ }
    if (!typed) input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
  }
  function syncImages() {
    var text = $('input').value;
    var named = function (f) { return !f.n || text.indexOf(imageMark(f)) !== -1; };
    var gone = state.composerFiles.filter(function (f) { return !named(f); });
    var back = state.takenImages.filter(named);
    if (!gone.length && !back.length) return;
    state.takenImages = state.takenImages.filter(function (f) { return !named(f); }).concat(gone);
    state.composerFiles = state.composerFiles.filter(named).concat(back);
    renderComposerFiles();
  }
  // Backspace after a mark takes out all of it.
  function selectMark(input) {
    if (input.selectionStart !== input.selectionEnd) return;
    var mark = /\[image (\d+)\]$/.exec(input.value.slice(0, input.selectionStart));
    if (mark && state.composerFiles.some(function (f) { return String(f.n) === mark[1]; })) input.selectionStart -= mark[0].length;
  }

  function renderComposerFiles() {
    var box = $('composer-files');
    box.querySelectorAll('img').forEach(function (img) { try { URL.revokeObjectURL(img.src); } catch (e) {} });
    box.innerHTML = '';
    state.composerFiles.forEach(function (file, i) {
      var image = isImage(file.type);
      var att = el('div', 'att' + (image ? ' image' : ''));
      att.title = (file.n ? imageMark(file) : file.name) + ' · ' + formatBytes(file.size);
      if (image) {
        var img = el('img');
        img.alt = file.name;
        try { img.src = URL.createObjectURL(file); } catch (e) { /* tests */ }
        att.appendChild(img);
        if (file.n) att.appendChild(el('span', 'a-mark', 'image ' + file.n));
      } else {
        att.appendChild(el('span', 'a-icon', (file.name.split('.').pop() || 'file').slice(0, 4)));
        att.appendChild(el('span', 'a-name', file.name));
      }
      var remove = button('×', 'remove', 'Remove');
      remove.onclick = function () {
        state.composerFiles.splice(i, 1);
        if (file.n) $('input').value = $('input').value.split(imageMark(file) + ' ').join('').split(imageMark(file)).join('');
        renderComposerFiles();
        autosize();
      };
      att.appendChild(remove);
      box.appendChild(att);
    });
  }

  function addFiles(list) {
    var total = state.composerFiles.reduce(function (n, f) { return n + f.size; }, 0);
    Array.prototype.forEach.call(list || [], function (file) {
      if (state.composerFiles.length >= 10) { toast('Add at most 10 files.', true); return; }
      if (total + file.size > MAX_SEND_BYTES) { toast(file.name + ' would go over the 30 MB limit.', true); return; }
      total += file.size;
      // The name says which one the text means.
      if (isImage(file.type) && window.File) {
        var n = nextImage();
        try {
          file = new window.File([file], 'image-' + n + '.' + (/\.(\w+)$/.exec(file.name) || [0, 'png'])[1], { type: file.type });
          file.n = n;
        } catch (e) { /* goes under its own name */ }
      }
      state.composerFiles.push(file);
      if (file.n) insertMark(file);
    });
    renderComposerFiles();
    autosize();
  }

  function readBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).replace(/^data:[^,]*,/, '')); };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsDataURL(file);
    });
  }

  // A folder opened in a briefed chat goes to Gemini as the first line of
  // your next message (sent or queued).
  // Near the context limit the AI keeps STATUS.md current, so a new chat
  // can pick up where this one stops.
  function contextReminder(key) {
    var s = state.sessions.get(key);
    if (!s) return '';
    var c = contextOf(s);
    var total = c.total;
    if (total < c.max * CONTEXT_WARN) return '';
    return '(WebLLM: this chat is near your context limit, ' + (c.exact ? '' : 'about ') + tokens(total) + ' of ' + limit(c.max) + ' tokens. Keep STATUS.md in the project folder up to date after every step: what is done, what is next, decisions and open problems, so a new chat can continue from it.)';
  }
  function contextTotal(parts) {
    return CONTEXT_PARTS.reduce(function (sum, p) { return sum + parts[p.id]; }, 0);
  }

  function appsReminder(key) {
    var mine = state.apps.filter(function (a) { return a.key === key; });
    if (!mine.length) return '';
    var list = mine.map(function (a) {
      var minutes = Math.max(0, Math.round((Date.now() - a.startedAt) / 60000));
      return 'app ' + a.id + ' `' + String(a.command).replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) + '` for ' + (minutes < 1 ? 'under a minute' : minutes + ' min');
    }).join('; ');
    return '(WebLLM: background apps still running: ' + list + '. Their output comes back when they stop; stop one with ' + (isLocalKey(key) ? 'stop_app' : 'llm2shell stop <number>') + '.)';
  }

  function withNote(key, text) {
    var s = state.sessions.get(key);
    var note = s ? [s.workspaceNote, s.sandboxNote].filter(Boolean).join('\n') : '';
    var out = note ? note + '\n\n' + text : text;
    var running = appsReminder(key);
    if (running && String(text || '').trim()) out += '\n\n' + running;
    var full = contextReminder(key);
    if (full && String(text || '').trim()) out += '\n\n' + full;
    return { text: out, note: note || '' };
  }
  function noteDelivered(key, note) {
    var s = state.sessions.get(key);
    if (!s || !note) return;
    if (s.workspaceNote && note.indexOf(s.workspaceNote) !== -1) s.workspaceNote = '';
    if (s.sandboxNote && note.indexOf(s.sandboxNote) !== -1) s.sandboxNote = '';
  }

  // first: a new chat's first message, right after the AI answered the briefing.
  // brief: the instructions go with it.
  function sendMessage(key, text, files, first, brief) {
    var here = state.tabs.get(key);
    if (here && here.agentic && briefsFirst(key)) brief = true;
    state.sending = true;
    session(key).sendingAt = Date.now();
    renderComposer();
    var s = session(key);
    var out = withNote(key, text);
    var earlier = '';
    // A saved chat that goes on here: what was saved of it goes along.
    return Promise.resolve(s.preparing).then(function () {
      if (!s.carry) return '';
      var t = state.tabs.get(key) || here;
      if (t && t.agentic && briefsFirst(key)) brief = true;
      return api.savedChatCarry(s.carry, t.tabId, Boolean(t.agentic));
    }).then(function (block) {
      earlier = block || '';
      return Promise.all(files.map(function (f) {
        return readBase64(f.file).then(function (data) { return { name: f.file.name, type: f.file.type || 'application/octet-stream', data: data }; });
      }));
    }).then(function (payloadFiles) {
      var payload = { text: out.text + earlier, files: payloadFiles };
      // In Agentic mode a command may need the file itself.
      if (payloadFiles.length && (state.tabs.get(key) || {}).agentic) payload.keep = true;
      if (first) payload.wait = true;
      if (brief) { payload.brief = true; session(key).firstSent = text; }
      return req(key, 'send', payload, files.length ? 150000 : first ? 60000 : 30000);
    }).then(function (reply) {
      if (!reply.ok) {
        toast(reply.message || ai() + ' did not take the message.', true);
        restoreDraft(text, files);
      } else {
        if (earlier) s.carry = null;
        noteDelivered(key, out.note);
        if (reply.message) toast(reply.message);
      }
      state.pinned = true;
    }).catch(function (error) {
      toast('Could not read a file: ' + error.message, true);
      restoreDraft(text, files);
    }).then(function () {
      session(key).sendingAt = 0;
      state.sending = false;
      renderComposer();
      $('input').focus();
    });
  }

  function stopGemini() {
    var key = state.active;
    if (!key) return;
    req(key, 'stop').then(function (reply) {
      if (!reply.ok) { toast(reply.message || 'Could not stop ' + ai() + '.', true); return; }
      var stepped = reply.stopped && reply.stopped.indexOf('step') !== -1;
      var tab = state.tabs.get(key);
      toast('Stopped.' + (stepped ? ' A command that was already running finishes, but its result is not sent to ' + ai() + '.' : '') +
        (tab && tab.agentic ? ' Agentic mode stays on for your next message.' : ''));
    });
  }

  // Queue instead of send while Gemini answers or a command is on its way.
  function shouldQueue(tab) {
    return Boolean(tab && (tab.busy || tab.working));
  }

  // Shown as a message of yours, always last in the chat, until it goes.
  function renderQueued(tab) {
    var box = $('queued');
    var q = tab && tab.queued;
    var sig = q ? tab.key + '|' + JSON.stringify([q.text, q.files]) : '';
    if ((box.dataset.sig || '') === sig) return;
    box.dataset.sig = sig;
    box.hidden = !q;
    box.innerHTML = '';
    if (!q) return;
    var node = userBubble(null, q.text || '', q.files);
    var line = el('div', 'sys');
    line.appendChild(el('span', 'tag', 'Queued'));
    var cancel = button('Cancel', '', 'Remove the queued message');
    cancel.onclick = function () { tabRequest('unqueue'); };
    line.appendChild(cancel);
    node.appendChild(line);
    box.appendChild(node);
    box.title = 'Sent together with ' + ai() + '’s next step, or on its own when ' + ai() + ' is idle';
    scrollToBottom(true);
  }

  function queueMessage(key, text, files) {
    state.sending = true;
    renderComposer();
    var out = withNote(key, text);
    return Promise.all(files.map(function (f) {
      return readBase64(f.file).then(function (data) { return { name: f.file.name, type: f.file.type || 'application/octet-stream', data: data }; });
    })).then(function (payloadFiles) {
      return req(key, 'queue', { text: out.text, files: payloadFiles, keep: Boolean(payloadFiles.length && (state.tabs.get(key) || {}).agentic) });
    }).then(function (reply) {
      if (!reply.ok) { toast(reply.message || 'Could not queue the message.', true); restoreDraft(text, files); }
      else noteDelivered(key, out.note);
    }).catch(function (error) {
      toast('Could not read a file: ' + error.message, true);
      restoreDraft(text, files);
    }).then(function () {
      state.sending = false;
      renderComposer();
    });
  }

  function send() {
    var input = $('input');
    var text = input.value;
    if (state.sending || state.pendingNew || !online() || (!text.trim() && !state.composerFiles.length)) return;
    var tab = activeTab();
    if (!tab && !state.newSitePicked) {
      state.needModel = true;
      renderComposer();
      fillNewModelsMenu($('model-menu'));
      return;
    }
    var files = state.composerFiles.map(function (f) { return { file: f }; });
    if (tab && shouldQueue(tab)) {
      input.value = '';
      state.composerFiles = [];
      state.takenImages = [];
      renderComposerFiles();
      autosize();
      queueMessage(state.active, text, files);
      return;
    }
    input.value = '';
    state.composerFiles = [];
    state.takenImages = [];
    renderComposerFiles();
    autosize();
    if (!tab) { startNewChat(text, files); return; }
    sendMessage(state.active, text, files);
  }

  // -------------------------------------------------------------- scroll
  function isNearBottom() {
    var box = $('chat-scroll');
    return box.scrollTop + box.clientHeight >= box.scrollHeight - 80;
  }
  function scrollToBottom(force) {
    var box = $('chat-scroll');
    if (force || state.pinned) box.scrollTop = box.scrollHeight;
    $('jump').hidden = true;
  }

  function openMediaFolder() { api.openMedia().then(function (err) { if (err) toast(err, true); }); }

  function reloadExtension() {
    confirmDialog('Reload the extension?', [
      'The WebLLM extension reloads in your browser and refreshes its Gemini, ChatGPT, Claude and DeepSeek tabs, so they run the latest version. A message you were typing in one of those tabs is lost, and Agentic mode turns off in those tabs.'
    ], 'Reload', 'Cancel').then(function (yes) {
      if (!yes) return;
      api.send({ type: 'extension.reload', reqId: randomId('xr_') }).then(function (ok) {
        toast(ok ? 'Reloading the extension…' : 'The bridge is not connected.', !ok);
      });
    });
  }

  // A bridge turned on here starts again with the app next time, in the same
  // mode, until it is turned off here.
  function startBridge(agentic, quiet) {
    if (state.bridgeStarting) return; // one start at a time
    store.set('llm2shell.bridgeAuto', agentic ? 'agentic' : 'on');
    state.bridgeStarting = true;
    state.bridgeError = '';
    renderStatus();
    if (onboarding.open) updateOnboardingStatus();
    api.startBridge(agentic).then(function (reply) {
      if (!reply.ok) {
        state.bridgeStarting = false;
        renderStatus();
        // "Already running/starting" is not a failure worth showing.
        if (!/already/i.test(reply.message || '')) {
          state.bridgeError = reply.message;
          if (onboarding.open) updateOnboardingStatus();
          else if (!quiet) toast(reply.message, true);
        }
        return;
      }
      state.bridgeOwned = true;
      if (!quiet) toast('Starting the bridge' + (agentic ? ' with Agentic mode allowed' : '') + '…');
      setTimeout(function () {
        if (!state.bridgeStarting || online()) return;
        state.bridgeStarting = false;
        renderStatus();
      }, 15000);
    });
  }

  function toggleBridge() {
    var st = state.status.state;
    if (st !== 'online') {
      if (state.bridgeStarting) return;
      // Same mode as last time; Agentic only if it was chosen (and confirmed) before.
      startBridge(store.get('llm2shell.bridgeAuto') === 'agentic');
      return;
    }
    if (!state.bridgeOwned) {
      toast('This bridge was started outside the app (npm start). Stop it where it runs.', true);
      return;
    }
    confirmDialog('Turn the bridge off?', [
      'Commands running now stop, and your browser tabs disconnect from LLM2Shell until you turn it on again. It will not start with the app until you turn it back on.'
    ], 'Turn off', 'Cancel').then(function (yes) {
      if (!yes) return;
      store.set('llm2shell.bridgeAuto', 'off');
      api.stopBridge().then(function (reply) {
        if (!reply.ok) { toast(reply.message, true); return; }
        state.bridgeOwned = false;
        toast('The bridge is off.');
        renderStatus();
      });
    });
  }

  function copyToken() {
    api.copyToken().then(function (reply) {
      if (!reply.ok) toast(reply.message, true);
      else toast('Token copied. Click WebLLM in your browser’s toolbar and paste it.');
    });
  }

  // Start the bridge with the app if it was on when the app last closed.
  function autoStartBridge(status) {
    if (state.autoStartChecked || status.state === 'connecting') return;
    state.autoStartChecked = true;
    var auto = store.get('llm2shell.bridgeAuto');
    if (status.state === 'online' || (auto !== 'on' && auto !== 'agentic')) return;
    startBridge(auto === 'agentic', true);
  }

  // ----------------------------------------------------------- onboarding
  // First run of the installed app: pick a browser, add the extension to it,
  // and wait until it connects. The bridge is turned on, and pairing opened,
  // so the extension gets the token without pasting it.
  // The name the extension reports for each browser the setup can pick.
  var EXTENSION_BROWSER = { chrome: 'Chrome', edge: 'Edge', brave: 'Brave', vivaldi: 'Chrome', operagx: 'Opera GX', opera: 'Opera' };
  var BROWSER_COLORS = { chrome: '#4285f4', edge: '#0c8ce9', brave: '#fb542b', vivaldi: '#ef3939', operagx: '#fa1e4e', opera: '#ff1b2d' };
  var onboarding = { open: false, step: 'browser', browsers: null, picked: null, dir: '', opened: false, pairTimer: null };

  function openOnboarding() {
    onboarding.open = true;
    onboarding.step = 'browser';
    onboarding.opened = false;
    renderOnboarding();
    if (api.browsers) {
      api.browsers().then(function (list) {
        onboarding.browsers = list || [];
        if (!onboarding.picked && onboarding.browsers.length) onboarding.picked = onboarding.browsers[0].id;
        renderOnboarding();
      });
    } else {
      onboarding.browsers = [];
    }
  }

  function finishOnboarding() {
    store.set('webllm.onboarded', 'yes');
    onboarding.open = false;
    stopPairing();
    renderOnboarding();
    renderAll();
  }

  function startPairing() {
    if (onboarding.pairTimer) return;
    // Turn the bridge on if it is off (once: if that fails, the status line
    // says so and offers to try again), then keep the pairing window open
    // while this step is on screen.
    if (!online() && !state.bridgeStarting && !onboarding.bridgeTried && state.status.state !== 'auth') {
      onboarding.bridgeTried = true;
      startBridge(store.get('llm2shell.bridgeAuto') === 'agentic', true);
    }
    onboarding.pair = function () {
      if (online()) api.send({ type: 'pair.start', seconds: 150, reqId: randomId('pair_') });
    };
    onboarding.pair();
    onboarding.pairTimer = setInterval(onboarding.pair, 5000);
  }
  function stopPairing() {
    if (!onboarding.pairTimer) return;
    clearInterval(onboarding.pairTimer);
    onboarding.pairTimer = null;
    if (online()) api.send({ type: 'pair.stop', reqId: randomId('pair_') });
  }

  function browserBadge(b) {
    if (b.icon && /^data:image\//.test(b.icon)) {
      var img = el('img', 'ob-browser-icon');
      img.src = b.icon;
      img.alt = '';
      return img;
    }
    var badge = el('span', 'ob-browser-badge', (b.name.replace(/^(Google|Microsoft) /, '')[0] || '?'));
    badge.style.background = BROWSER_COLORS[b.id] || '#5f6368';
    return badge;
  }

  function stepItem(number, title, body) {
    var li = el('li', 'ob-step');
    li.appendChild(el('span', 'ob-num', String(number)));
    var text = el('div', 'ob-step-body');
    text.appendChild(el('div', 'ob-step-title', title));
    if (body) text.appendChild(body);
    li.appendChild(text);
    return li;
  }

  // The card is rebuilt only when its layout changes (step, browser, folder).
  // Bridge and connection changes, which come every few seconds while the
  // bridge starts, only update the status line, so the page does not blink.
  function renderOnboarding() {
    var layer = $('onboarding');
    if (!layer) return;
    layer.hidden = !onboarding.open;
    if (!onboarding.open) { layer.innerHTML = ''; onboarding.layoutKey = ''; onboarding.shownStep = ''; return; }
    var layoutKey = [onboarding.step, onboarding.picked, (onboarding.browsers || []).map(function (b) { return b.id; }).join(','),
      onboarding.browsers === null ? 'loading' : '', onboarding.dir, onboarding.opened].join('|');
    if (layer.firstChild && layoutKey === onboarding.layoutKey) { updateOnboardingStatus(); return; }
    onboarding.layoutKey = layoutKey;
    onboarding.statusKey = '';
    layer.innerHTML = '';
    var card = el('div', 'ob-card' + (onboarding.shownStep !== onboarding.step ? ' ob-enter' : ''));
    onboarding.shownStep = onboarding.step;
    layer.appendChild(card);
    // An update shows here too: the setup screen hides the sidebar.
    var updateSlot = el('div', 'update-card ob-update');
    updateSlot.setAttribute('role', 'status');
    card.appendChild(updateSlot);
    onboarding.ui = { update: updateSlot };
    paintUpdate(updateSlot);
    var mark = el('div', 'ob-mark');
    mark.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6l6 6-6 6" stroke="url(#mark-gradient)"/><path d="M13.5 18h6" stroke="url(#mark-gradient)"/></svg>';
    card.appendChild(mark);

    if (onboarding.step === 'browser') {
      stopPairing();
      card.appendChild(el('h1', 'ob-title', 'Welcome to WebLLM'));
      card.appendChild(el('p', 'ob-lead', 'Run the commands ChatGPT, Gemini, Claude and DeepSeek write, on this computer, from the chats you already use. First, pick the browser you use for them.'));
      var grid = el('div', 'ob-browsers');
      grid.setAttribute('role', 'radiogroup');
      grid.setAttribute('aria-label', 'Browser');
      if (onboarding.browsers === null) {
        grid.appendChild(el('p', 'ob-muted', 'Looking for browsers…'));
      } else if (!onboarding.browsers.length) {
        grid.appendChild(el('p', 'ob-muted', 'No supported browser was found. WebLLM works with Google Chrome, Microsoft Edge, Opera, Opera GX, Brave and Vivaldi.'));
      }
      (onboarding.browsers || []).forEach(function (b) {
        var opt = button('', 'ob-browser' + (onboarding.picked === b.id ? ' on' : ''));
        opt.setAttribute('role', 'radio');
        opt.setAttribute('aria-checked', String(onboarding.picked === b.id));
        opt.appendChild(browserBadge(b));
        opt.appendChild(el('span', 'ob-browser-name', b.name));
        opt.onclick = function () { onboarding.picked = b.id; renderOnboarding(); };
        grid.appendChild(opt);
      });
      card.appendChild(grid);
      var actions = el('div', 'ob-actions');
      var skip = button('Skip setup', 'btn ob-link');
      skip.onclick = finishOnboarding;
      var next = button('Continue', 'btn primary');
      next.disabled = !onboarding.picked;
      next.onclick = function () {
        onboarding.step = 'extension';
        api.extensionDir().then(function (reply) {
          if (!reply.ok) { toast(reply.message, true); return; }
          onboarding.dir = reply.dir;
          renderOnboarding();
        });
        renderOnboarding();
      };
      actions.appendChild(skip);
      actions.appendChild(next);
      card.appendChild(actions);
      return;
    }

    // Step 2: add the extension, then wait for it to connect.
    var browser = onboardingBrowser();
    card.appendChild(el('h1', 'ob-title', 'Add WebLLM to ' + browser.name));
    card.appendChild(el('p', 'ob-lead', 'Browsers only let you add an extension like this one yourself. It takes three steps, once.'));
    var steps = el('ol', 'ob-steps');

    var open = el('div', 'ob-row');
    var openBtn = button(onboarding.opened ? 'Open ' + browser.name + ' again' : 'Open ' + browser.name, 'btn');
    openBtn.onclick = function () {
      api.openBrowser(browser.id).then(function (reply) {
        if (!reply.ok) { toast(reply.message, true); return; }
        onboarding.opened = true;
        renderOnboarding();
      });
    };
    open.appendChild(openBtn);
    var url = el('code', 'ob-code', browser.extensionsUrl);
    open.appendChild(url);
    var copyUrl = button('Copy', 'btn ob-small');
    copyUrl.onclick = function () { api.copyText(browser.extensionsUrl); toast('Copied ' + browser.extensionsUrl); };
    open.appendChild(copyUrl);
    var openBody = el('div');
    openBody.appendChild(open);
    openBody.appendChild(el('p', 'ob-hint', onboarding.opened
      ? 'The address is copied. Paste it into the address bar of a new tab and press Enter.'
      : 'Opens ' + browser.name + ' and copies this address. Paste it into the address bar and press Enter.'));
    steps.appendChild(stepItem(1, 'Open the extensions page', openBody));

    steps.appendChild(stepItem(2, 'Turn on Developer mode', el('p', 'ob-hint', 'It is a switch on that page, at the top or in the sidebar.')));

    var dropBody = el('div');
    var folder = el('div', 'ob-folder');
    folder.draggable = true;
    folder.title = 'Drag onto the extensions page';
    folder.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
    var folderText = el('span', 'ob-folder-text');
    folderText.appendChild(el('span', 'ob-folder-name', 'WebLLM extension'));
    folderText.appendChild(el('span', 'ob-folder-path', onboarding.dir || 'Preparing…'));
    folder.appendChild(folderText);
    folder.appendChild(el('span', 'ob-drag', 'Drag me'));
    folder.addEventListener('dragstart', function (e) { e.preventDefault(); api.dragExtension(); });
    dropBody.appendChild(folder);
    var alt = el('p', 'ob-hint');
    alt.appendChild(document.createTextNode('Or click Load unpacked and choose this folder. '));
    var copyPath = button('Copy folder path', 'btn ob-link');
    copyPath.onclick = function () { api.copyText(onboarding.dir); toast('Folder path copied.'); };
    alt.appendChild(copyPath);
    var show = button('Show folder', 'btn ob-link');
    show.onclick = function () { api.showExtension(); };
    alt.appendChild(show);
    dropBody.appendChild(alt);
    steps.appendChild(stepItem(3, 'Drag this folder onto the page', dropBody));
    card.appendChild(steps);

    var status = el('div', 'ob-status');
    status.setAttribute('role', 'status');
    card.appendChild(status);

    var row = el('div', 'ob-actions');
    var back = button('Back', 'btn ob-link');
    back.onclick = function () { onboarding.step = 'browser'; renderOnboarding(); };
    row.appendChild(back);
    var done = button('Skip for now', 'btn');
    done.onclick = finishOnboarding;
    row.appendChild(done);
    card.appendChild(row);
    onboarding.ui.status = status;
    onboarding.ui.done = done;
    updateOnboardingStatus();
  }

  function onboardingBrowser() {
    return (onboarding.browsers || []).find(function (b) { return b.id === onboarding.picked; }) ||
      { id: '', name: 'your browser', extensionsUrl: 'chrome://extensions' };
  }

  // The status line of step 2: bridge starting, waiting for the browser,
  // connected, or what went wrong. Rewritten only when it changes.
  function updateOnboardingStatus() {
    if (!onboarding.open || onboarding.step !== 'extension' || !onboarding.ui) return;
    var browser = onboardingBrowser();
    // The browser being set up, not just any connected one: another browser
    // that is already connected must not end pairing for this one.
    var exts = state.extensions || [];
    var wanted = EXTENSION_BROWSER[browser.id];
    var connected = exts.find(function (e) { return e.browser === wanted; }) || (wanted ? null : exts[0]) || null;
    var others = exts.filter(function (e) { return e !== connected; }).map(function (e) { return e.browser; });
    if (connected) stopPairing(); else startPairing();
    var st = state.status.state;
    var view = connected ? ['ok', 'Connected to ' + connected.browser + '. You are all set.']
      : online() ? ['wait', 'Waiting for ' + browser.name + ' to connect…' + (others.length ? ' (' + others.join(', ') + ' is already connected.)' : '')]
      : st === 'auth' ? ['bad', 'Another WebLLM bridge is already running with a different key (for example a terminal running npm start). Close it, then try again.']
      : state.bridgeStarting ? ['wait', 'Turning on the bridge…']
      : state.bridgeError ? ['bad', 'The bridge could not start: ' + state.bridgeError]
      : st === 'connecting' ? ['wait', 'Turning on the bridge…']
      : ['bad', 'The bridge is off.'];
    var key = view.join('|');
    if (key === onboarding.statusKey) return;
    onboarding.statusKey = key;
    var status = onboarding.ui.status;
    status.className = 'ob-status' + (view[0] === 'ok' ? ' ok' : view[0] === 'bad' ? ' bad' : '');
    status.innerHTML = '';
    if (view[0] === 'ok') status.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    else if (view[0] === 'wait') status.appendChild(el('span', 'ob-spinner'));
    status.appendChild(el('span', 'ob-status-text', view[1]));
    if (view[0] === 'bad') {
      var retry = button(st === 'auth' ? 'Try again' : 'Turn on', 'btn ob-small');
      retry.onclick = function () {
        if (st === 'auth') { api.send({ type: 'ping' }); toast('Checking the bridge again…'); return; }
        startBridge(store.get('llm2shell.bridgeAuto') === 'agentic');
      };
      status.appendChild(retry);
    }
    onboarding.ui.done.textContent = connected ? 'Open WebLLM' : 'Skip for now';
    onboarding.ui.done.className = connected ? 'btn primary' : 'btn';
  }

  // ---------------------------------------------------------------- updates
  // The installed app downloads updates by itself; this card shows progress
  // and offers the restart once the new version is ready.
  function renderUpdate(update) {
    state.update = update || state.update || { state: 'idle' };
    // In the sidebar, and on the setup screen, which covers the sidebar.
    paintUpdate($('update'));
    if (onboarding.open && onboarding.ui && onboarding.ui.update) paintUpdate(onboarding.ui.update);
  }
  function paintUpdate(card) {
    if (!card) return;
    var u = state.update || { state: 'idle' };
    card.innerHTML = '';
    card.hidden = !(u.state === 'downloading' || u.state === 'ready');
    if (card.hidden) return;
    var icon = el('span', 'update-icon');
    icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11"/><path d="M7 10.5l5 5 5-5"/><path d="M5 19.5h14"/></svg>';
    card.appendChild(icon);
    var text = el('span', 'update-text');
    if (u.state === 'ready') {
      text.appendChild(el('span', 'update-title', 'Update ready'));
      text.appendChild(el('span', 'update-sub', 'WebLLM ' + (u.version || '') + ' installs when you restart.'));
      card.appendChild(text);
      var restart = button('Restart', 'btn update-btn', 'Install the update and restart WebLLM');
      restart.onclick = function () {
        restart.disabled = true;
        api.installUpdate().then(function (ok) {
          if (!ok) { restart.disabled = false; toast('The update is not ready yet.', true); }
        });
      };
      card.appendChild(restart);
    } else {
      text.appendChild(el('span', 'update-title', 'Downloading update' + (u.version ? ' ' + u.version : '')));
      var bar = el('span', 'update-bar');
      var fill = el('span', 'update-fill');
      fill.style.width = Math.max(4, Math.min(100, Number(u.percent) || 0)) + '%';
      bar.appendChild(fill);
      text.appendChild(bar);
      card.appendChild(text);
    }
  }

  // "Check for updates" under the bridge status: the app also checks by
  // itself at start, every 30 minutes, and when you come back to it.
  function checkUpdatesNow() {
    var btn = $('btn-check-updates');
    if (!api.checkUpdates || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    api.checkUpdates().then(function (result) {
      var r = result || {};
      if (r.state === 'current') toast('You have the latest version (WebLLM ' + (r.version || '') + ').');
      else if (r.state === 'unavailable') toast('Updates come with the installed app. This copy runs from source: use git pull.');
      else if (r.state === 'error') toast('Could not check for updates: ' + (r.message || 'unknown error') + '.', true);
      else if (r.state === 'downloading' || r.state === 'checking') toast('A new version is downloading. It shows above when it is ready.');
      if (r.state === 'ready' || r.state === 'downloading') renderUpdate(r);
    }, function () {
      toast('Could not check for updates.', true);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = 'Check for updates';
    });
  }

  // After an update, reload the extension in connected browsers once, so they
  // run the new version that came with it.
  function reloadExtensionAfterUpdate() {
    if (state.reloadChecked || !online() || !state.extensions || !state.extensions.length || !api.appInfo) return;
    state.reloadChecked = true;
    api.appInfo().then(function (info) {
      if (!info || !info.packaged || !info.version) return;
      var last = store.get('webllm.lastVersion');
      store.set('webllm.lastVersion', info.version);
      if (!last || last === info.version) return;
      api.send({ type: 'extension.reload', reqId: randomId('xr_') });
      toast('WebLLM was updated to ' + info.version + '. Reloading the browser extension…');
    });
  }

  function maybeOnboard() {
    if (store.get('webllm.onboarded') === 'yes' || !api.appInfo) return;
    api.appInfo().then(function (info) {
      if (info && info.packaged && store.get('webllm.onboarded') !== 'yes') openOnboarding();
    });
  }

  // --------------------------------------------------------------- wiring
  function onStatus(status) {
    var was = state.status.state;
    state.status = status;
    if (status.hello) state.hello = status.hello;
    if (status.hello && Array.isArray(status.hello.apps)) state.apps = status.hello.apps;
    if (status.state === 'online' && status.hello && status.hello.extensions) state.extensions = status.hello.extensions;
    if (status.state !== 'online') state.extensions = [];
    // Open pairing the moment the bridge comes up during setup.
    if (onboarding.pairTimer && status.state === 'online' && was !== 'online') onboarding.pair();
    reloadExtensionAfterUpdate();
    if (onboarding.open) renderOnboarding();
    if (status.state === 'online') { state.bridgeStarting = false; state.bridgeError = ''; }
    if (status.state !== was && api.bridgeInfo) {
      api.bridgeInfo().then(function (info) {
        if (Boolean(info && info.owned) !== state.bridgeOwned) { state.bridgeOwned = Boolean(info && info.owned); renderStatus(); }
      });
    }
    autoStartBridge(status);
    if (status.state === 'online' && was !== 'online') sendSandbox();
    if (status.state === 'online' && status.hello && status.hello.tabs) { setTabs(status.hello.tabs); return; }
    if (status.state !== 'online') state.tabs.forEach(function (t) { t.busy = false; });
    renderAll();
  }
  // The chat list again after a local chat changed.
  function refreshLocal() { setTabs(state.bridgeTabs || []); }

  function onEvent(msg) {
    var waiter = msg.reqId && bridgeWaiters.get(msg.reqId);
    if (waiter) { bridgeWaiters.delete(msg.reqId); waiter(msg); return; }
    switch (msg.type) {
      case 'tabs': setTabs(msg.tabs); break;
      case 'chat.update': applyChatUpdate(msg); break;
      case 'term': applyTerm(msg); localRunEvent(msg); break;
      case 'apps':
        state.apps = Array.isArray(msg.apps) ? msg.apps : [];
        renderEnvironment();
        break;
      case 'chat.media': applyChatMedia(msg); break;
      case 'notice': applyNotice(msg); break;
      case 'extensions':
        state.extensions = Array.isArray(msg.extensions) ? msg.extensions : [];
        if (onboarding.open) renderOnboarding();
        if (settingsOpen() && state.settingsSection === 'browsers') renderSettings();
        reloadExtensionAfterUpdate();
        renderWelcome();
        break;
      case 'error':
        if (localRunError(msg)) break;
        if (msg.message) toast(msg.message, true);
        break;
      default: break;
    }
  }

  function bind() {
    $('composer').addEventListener('submit', function (e) {
      e.preventDefault();
      // Stop only from a click on the button, never from Enter.
      if (state.buttonMode === 'stop') {
        if (e.submitter === $('btn-send')) stopGemini();
        return;
      }
      send();
    });
    $('input').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
      if (e.key === 'Backspace') selectMark(this);
    });
    $('input').addEventListener('input', function () { syncImages(); autosize(); });
    // Paste images (screenshots, copied pictures) straight into the message.
    $('input').addEventListener('paste', function (e) {
      var files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) { e.preventDefault(); addFiles(files); }
    });
    $('btn-attach').onclick = function () { $('file-picker').click(); };
    $('file-picker').onchange = function () { addFiles(this.files); this.value = ''; };
    $('btn-model').onclick = function (e) { e.stopPropagation(); openModelMenu(); };
    document.addEventListener('click', function (e) {
      var menu = $('model-menu');
      if (!menu.hidden && !e.target.closest('#model')) menu.hidden = true;
    });
    $('btn-agentic').onclick = function () { setMode(currentMode() === 'agentic' ? 'chat' : 'agentic'); };

    $('btn-new').onclick = function () { state.newMode = 'agentic'; selectSession(null); };
    $('btn-workspace').onclick = pickWorkspace;
    $('btn-workspace-clear').onclick = function () { setDefaultFolder(''); };
    $('btn-terminal').onclick = function () { setDrawer(!(state.drawer && state.panel === 'terminal'), 'terminal'); };
    $('btn-media').onclick = function () { setDrawer(!(state.drawer && state.panel === 'media'), 'media'); };
    $('btn-toggle-terminal').onclick = function () { setDrawer(!state.drawer); };
    $('btn-sidebar').onclick = function () { setSidebar(false); };
    $('btn-show-sidebar').onclick = function () { setSidebar(true); };
    $('btn-open-tab').onclick = focusChat;
    $('btn-github').onclick = function () { api.openExternal(GITHUB_URL); };
    $('btn-refresh').onclick = refreshMemory;
    $('btn-settings').onclick = openSettings;
    $('btn-sandbox').onclick = function () { setSandbox(!state.sandbox); };
    $('btn-check-updates').onclick = checkUpdatesNow;
    if (api.appInfo) {
      api.appInfo().then(function (info) {
        if (info && info.version) { state.version = info.version; $('version-text').textContent = 'WebLLM ' + info.version; }
        if (info && info.home) state.home = info.home;
      });
    }
    document.querySelectorAll('.seg-btn').forEach(function (b) { b.onclick = function () { setDrawer(true, b.dataset.panel); }; });

    var main = $('main');
    var depth = 0;
    main.addEventListener('dragenter', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') !== -1) { depth++; main.classList.add('dragging'); }
    });
    main.addEventListener('dragleave', function () { depth = Math.max(0, depth - 1); if (!depth) main.classList.remove('dragging'); });
    main.addEventListener('dragover', function (e) { e.preventDefault(); });
    main.addEventListener('drop', function (e) {
      e.preventDefault();
      depth = 0;
      main.classList.remove('dragging');
      addFiles(e.dataTransfer.files);
    });

    document.addEventListener('click', function (e) {
      var link = e.target.closest('a[data-external]');
      if (link) { e.preventDefault(); api.openExternal(link.getAttribute('href')); return; }
      var place = e.target.closest('.path-link');
      if (place) { e.preventDefault(); openPathLink(place); return; }
      var action = e.target.closest('.code-actions button');
      if (!action) return;
      var block = action.closest('.code');
      var code = block.querySelector('pre code').textContent;
      if (action.dataset.action === 'expand') {
        var open = !block.classList.contains('open');
        block.classList.toggle('open', open);
        action.setAttribute('aria-expanded', String(open));
        action.title = open ? 'Hide the whole command' : 'Show the whole command' + (Number(block.dataset.lines) > 1 ? ' (' + block.dataset.lines + ' lines)' : '');
        return;
      }
      if (action.dataset.action === 'copy') {
        navigator.clipboard.writeText(code).then(function () {
          if (action.classList.contains('ico')) {
            action.classList.add('done');
            action.title = 'Copied';
            setTimeout(function () { action.classList.remove('done'); action.title = 'Copy'; }, 1200);
          } else {
            action.textContent = 'Copied';
            setTimeout(function () { action.textContent = 'Copy'; }, 1200);
          }
        });
      } else if (action.dataset.action === 'run') {
        // In an Agentic chat, run it through the browser tab so its result
        // goes back to the AI (as for a command the safety net held).
        var tab = activeTab();
        if (tab && tab.agentic) {
          var lang = block.dataset.lang || ((block.querySelector('.code-lang') || {}).textContent || '');
          req(state.active, 'run', { command: code, lang: lang }).then(function (reply) {
            if (!reply.ok) { toast(reply.message || 'Could not run it in the browser tab.', true); return; }
            if (!state.drawer || state.panel !== 'terminal') setDrawer(true, 'terminal');
          });
        } else {
          runInTerminal(code);
        }
      }
    });

    // Right-click an image from Gemini or a tool: copy, save, open, show in folder.
    document.addEventListener('contextmenu', function (e) {
      var img = e.target.closest && e.target.closest('img[data-path]');
      if (!img || !api.imageMenu) return;
      e.preventDefault();
      api.imageMenu(img.dataset.path);
    });

    $('chat-scroll').addEventListener('scroll', function () {
      state.pinned = isNearBottom();
      $('jump').hidden = state.pinned;
    });
    $('jump').onclick = function () { state.pinned = true; scrollToBottom(true); };

    $('term-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var input = $('term-input');
      var command = input.value;
      input.value = '';
      runInTerminal(command);
    });
    $('term-views').addEventListener('scroll', function () {
      var s = activeSession();
      if (!s || this.hidden || !this.clientHeight || termShown !== s.key) return;
      s.termPinned = this.scrollTop + this.clientHeight >= this.scrollHeight - 30;
      s.termScroll = this.scrollTop;
    });
    $('term-input').addEventListener('keydown', function (e) {
      var s = activeSession();
      if (!s || !s.termHistory.length) return;
      if (e.key === 'ArrowUp') { s.termIndex = Math.max(0, s.termIndex - 1); this.value = s.termHistory[s.termIndex] || ''; e.preventDefault(); }
      if (e.key === 'ArrowDown') { s.termIndex = Math.min(s.termHistory.length, s.termIndex + 1); this.value = s.termHistory[s.termIndex] || ''; e.preventDefault(); }
    });

    var grip = $('drawer-resize');
    var saved = Number(store.get('llm2shell.drawerWidth'));
    if (saved) document.documentElement.style.setProperty('--drawer-w', saved + 'px');
    grip.addEventListener('mousedown', function (e) {
      e.preventDefault();
      grip.classList.add('dragging');
      function move(ev) {
        var width = Math.max(280, Math.min(window.innerWidth - 640, window.innerWidth - ev.clientX));
        document.documentElement.style.setProperty('--drawer-w', width + 'px');
        store.set('llm2shell.drawerWidth', String(Math.round(width)));
      }
      function up() { grip.classList.remove('dragging'); document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });

    document.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.classList && e.target.classList.contains('path-link')) {
        e.preventDefault();
        openPathLink(e.target);
        return;
      }
      if (!e.ctrlKey || e.altKey) return;
      if (/^[1-9]$/.test(e.key)) {
        var key = sidebarOrder()[Number(e.key) - 1];
        if (key) { e.preventDefault(); selectSession(key); }
      } else if (e.key === '`') {
        e.preventDefault();
        setDrawer(!(state.drawer && state.panel === 'terminal'), 'terminal');
        if (state.drawer) $('term-input').focus();
      } else if (e.key.toLowerCase() === 'n') {
        e.preventDefault(); selectSession(null);
      } else if (e.key.toLowerCase() === 'o') {
        e.preventDefault(); pickWorkspace();
      } else if (e.key === ',') {
        e.preventDefault(); openSettings();
      } else if (e.key.toLowerCase() === 'l') {
        e.preventDefault(); $('input').focus();
      }
    });
    document.addEventListener('visibilitychange', function () {
      var s = activeSession();
      if (!document.hidden && s) { s.unread = 0; renderSidebar(); }
    });
  }

  function start() {
    applyBubble(state.bubble);
    bind();
    renderAll();
    // A live status event wins over the answer to the startup query, which
    // can arrive later and be older.
    var live = false;
    api.onStatus(function (status) { live = true; onStatus(status); });
    api.onEvent(onEvent);
    if (api.onBridgeExit) {
      api.onBridgeExit(function (info) {
        state.bridgeOwned = false;
        state.bridgeStarting = false;
        renderStatus();
        if (info.stopped || !info.code) return;
        // Say why, once: in the setup screen's status line, or as one toast.
        state.bridgeError = (info.reason || 'it stopped with exit code ' + info.code) + '. Details: ' + info.log;
        if (onboarding.open) updateOnboardingStatus();
        else toast('The bridge could not start: ' + state.bridgeError, true);
      });
    }
    api.status().then(function (status) { if (!live) onStatus(status); });
    if (api.onUpdate) {
      api.onUpdate(renderUpdate);
      api.updateState().then(renderUpdate);
    }
    maybeOnboard();
    bindAppBrowser();
    if (api.onNotifyOpen) api.onNotifyOpen(function (key) { if (state.tabs.has(key)) { closeSettings(); state.needAway = null; selectSession(key); } });
    bindLocalAi();
  }

  start();
})();
