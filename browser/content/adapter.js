/*
 * LLM2Shell content adapter (browser extension).
 * ----------------------------------------------
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 WorkBuddy AI
 * Licensed under the GNU GPL v3 or later; see LICENSE.
 *
 * Injected into ChatGPT / Gemini pages. It:
 *   1. Detects shell code blocks and adds Run / Run All / Copy / Select Terminal.
 *   2. Renders a floating output panel with Send Output / Send Selected / Copy.
 *   3. Talks to the local Bridge through the extension service worker.
 *   4. Can place text back into the AI input box for the user to confirm.
 *
 * No Node access. All execution requests are sent to the Bridge, which only
 * runs after the user clicks a button.
 */
(function () {
  if (window.__awtInstalled) return;
  window.__awtInstalled = true;

  var SHELL_LANGS = [
    'bash', 'sh', 'shell', 'zsh', 'ksh', 'fish',
    'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch',
    'console', 'shell-session', 'shellsession', 'terminal',
    'commandline', 'command', 'shellscript'
  ];

  var SHELL_TOKENS = [
    'cd', 'ls', 'dir', 'echo', 'cat', 'cp', 'mv', 'rm', 'mkdir', 'rmdir',
    'npm', 'pnpm', 'yarn', 'git', 'python', 'python3', 'pip', 'pip3', 'node',
    'pwsh', 'powershell', 'cmd', 'ssh', 'scp', 'sftp', 'rsync',
    'curl', 'wget', 'chmod', 'chown', 'sudo', 'su', 'apt', 'apt-get', 'yum',
    'brew', 'docker', 'podman', 'kubectl', 'export', 'set', 'unset',
    'copy', 'move', 'del', 'type', 'ren', 'taskkill', 'net',
    'find', 'grep', 'sed', 'awk', 'tar', 'zip', 'unzip', 'tree', 'touch',
    'kill', 'ps', 'ping', 'tracert', 'netstat', 'ipconfig', 'cls', 'clear',
    'start', 'code', 'dotnet', 'go', 'cargo', 'gcc', 'make', 'cmake'
  ];
  var TOKEN_RE = new RegExp('^\\s*(' + SHELL_TOKENS.join('|') + ')\\b', 'i');
  var CODE_START_RE = /^\s*(def\s|function\s|class\s|import\s|from\s|const\s|let\s|var\s|console\.|#include|#!\/|<\?php|select\s|package\s|public\s|private\s|protected\s|using\s|fn\s|func\s|print\(|System\.out|interface\s)/i;

  var state = {
    config: {},
    lastSentAt: 0, // when a message last went to the site
    // Results that have not reached the AI yet (see flushHeld), and one of
    // ours that is typed in the message box but not sent.
    held: [],
    draft: null,
    heldSince: 0,
    replyDoneAt: 0, // when the AI last finished a reply, for the gap before an automatic message
    wasBusy: false,
    connected: false,
    sessionId: null,
    sessions: [],
    lastResult: null,
    history: [],
    outputText: '',
    pinned: true,
    // 'append' keeps whatever is already in the AI box and adds the new text
    // below it; 'replace' overwrites the box. Append is the default because a
    // multi-step conversation produces several results that the model needs
    // to see together.
    insertMode: 'append',
    autoSend: null,
    autoRun: null,
    // Reported by the bridge: true only when it was started with
    // --agentic (npm run start:agentic).
    allowAnyCommand: false,
    // Desktop apps connected to the bridge; images and pages are read only then.
    desktops: 0,
    // A message the user queued while Gemini was working. It goes in front
    // of the next automatic result, or alone once Gemini is idle.
    queued: { text: '', files: [] },
    aside: null, // the same while it goes out next to a running command
    asideAt: 0,
    prompt: '',
    panel: null
  };

  // ------------------------------------------------- background-tab timing
  // Chromium throttles timers in hidden tabs to about once a second, and to
  // about once a minute after five minutes. Agentic mode, Auto-send and the
  // desktop mirror would then crawl while Gemini sits behind another window.
  // So every wait goes through later(): a normal timer, which the extension's
  // service worker can also fire early with a tick (awt:tick) while this tab
  // is hidden and has work to do.
  var waits = [];
  function runWait(w) {
    if (w.done) return;
    w.done = true;
    var i = waits.indexOf(w);
    if (i !== -1) waits.splice(i, 1);
    w.fn();
  }
  function later(fn, ms) {
    var w = { due: Date.now() + (ms || 0), fn: fn, done: false };
    waits.push(w);
    window.setTimeout(function () { runWait(w); }, ms);
    updateTicks();
    return w;
  }
  function runDueWaits() {
    var now = Date.now();
    waits.slice().forEach(function (w) { if (w.due <= now) runWait(w); });
  }

  function tabHidden() {
    return document.visibilityState === 'hidden' || document.hidden === true;
  }

  var ticking = false;
  function needsTicks() {
    if (!tabHidden()) return false;
    return Boolean(state.autoRun || state.autoSend || waits.length || (state.config.mirror && state.desktops > 0));
  }
  // Tell the service worker whether this tab needs ticks. Sent only on change.
  function updateTicks() {
    var want = needsTicks();
    if (want === ticking) return;
    ticking = want;
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
        chrome.runtime.sendMessage({ type: 'awt:ticks', on: want }, function () { void chrome.runtime.lastError; });
      }
    } catch (e) { /* context invalidated */ }
  }
  // When the AI finished its last reply: automatic messages wait a little after it.
  function noteReplyEnd() {
    var nowBusy = Boolean(state.config.autoSend && busyButton());
    if (state.wasBusy && !nowBusy) state.replyDoneAt = Date.now();
    state.wasBusy = nowBusy;
  }
  function onTick() {
    noteReplyEnd();
    if (!state.autoRun) { try { checkLoop(); checkFailedSend(); checkUnanswered(); } catch (e) { /* the next tick retries */ } }
    // Let pageMain.js run the page's own due timers and frames too.
    if (state.config.mirror && tabHidden()) {
      try { window.postMessage({ source: 'llm2shell', type: 'pump' }, '*'); } catch (e) {}
    }
    runDueWaits();
    try {
      if (state.autoRun) checkForAutomaticCommand();
      if (state.config.mirror) { updateMirror(); reportTabState(); scanMedia(); flushHeld(); flushQueueIfIdle(); }
    } catch (e) { /* a page update mid-read; the next tick retries */ }
    updateTicks();
  }
  document.addEventListener('visibilitychange', function () {
    updateTicks();
    // Catch up at once when the tab comes back.
    if (!document.hidden) runDueWaits();
  });

  var APPEND_SEPARATOR = '\n\n';
  var AUTO_RUN_LIMIT = 5;
  // Agentic mode has no command budget. It still stops when turned off, on
  // chat switch or reload, and when the bridge disconnects or withdraws it.
  var AUTO_RUN_ANY_LIMIT = Infinity;
  var AUTO_RUN_ANY_LANGS = ['bash', 'sh', 'zsh', 'shell', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch'];
  // Polls (250ms apart) to wait after typing before pressing Send with files
  // attached. Counted, not timed, so tests with instant timers still pass.
  var SETTLE_POLLS = 3;

  // Safety cap on the in-memory transcript copy (the visible panel keeps the
  // full text). Large enough for any realistic session; bounds memory if a
  // command dumps an enormous amount of output.
  var MAX_OUTPUT_CHARS = 2 * 1000 * 1000;

  // Reliable wrapper around chrome.runtime.sendMessage.
  // MV3 extensions restart their service worker on reload/update. A tab left
  // open across that reload keeps the OLD injected content script, whose
  // chrome.runtime now throws "Extension context invalidated". Detect that up
  // front and tell the user to refresh the tab, instead of swallowing a raw
  // Chrome error or silently dropping the message.
  function sendRuntime(message, cb) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
      appendOut(
        '[LLM2Shell] 插件上下文已失效 (Extension context invalidated)。\n' +
          '原因：重载过插件但本标签页未刷新。请按 F5 / Ctrl+R 刷新本页，再重试。\n',
        'stderr'
      );
      if (cb) cb({ ok: false, contextInvalidated: true });
      return false;
    }
    try {
      chrome.runtime.sendMessage(message, function (resp) {
        if (chrome.runtime.lastError) {
          var msg = chrome.runtime.lastError.message || '';
          if (/Extension context invalidated/i.test(msg)) {
            appendOut('[LLM2Shell] 插件上下文已失效，请刷新本标签页 (F5) 后重试。\n', 'stderr');
          } else {
            appendOut('[LLM2Shell] Extension error: ' + msg + '\n', 'stderr');
          }
          if (cb) cb({ ok: false, error: msg });
          return;
        }
        if (cb) cb(resp);
      });
    } catch (e) {
      var em = e && e.message ? e.message : String(e);
      if (/Extension context invalidated/i.test(em)) {
        appendOut('[LLM2Shell] 插件上下文已失效，请刷新本标签页 (F5) 后重试。\n', 'stderr');
      } else {
        appendOut('[LLM2Shell] ' + em + '\n', 'stderr');
      }
      if (cb) cb({ ok: false, error: em });
    }
    return true;
  }

  // ------------------------------------------------------------------ utils
  function normLang(raw) {
    return (raw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function isShellLang(raw) {
    var l = normLang(raw);
    if (!l) return false;
    if (SHELL_LANGS.indexOf(l) !== -1) return true;
    return l === 'terminal' || l === 'commandline' || l === 'command';
  }

  function looksLikeShell(code) {
    var lines = (code || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) return false;
    var hits = 0;
    for (var i = 0; i < lines.length; i++) {
      if (TOKEN_RE.test(lines[i])) hits++;
    }
    if (hits > 0) return true;
    if (lines.length <= 2) return !CODE_START_RE.test(lines[0]);
    return false;
  }

  function shouldRun(lang, code) {
    if (isShellLang(lang)) return true;
    var l = normLang(lang);
    if (!l || l === 'text' || l === 'plaintext' || l === 'none' || l === 'txt') {
      return looksLikeShell(code);
    }
    return false;
  }

  // Only these class tokens / header labels are treated as a language. Anything
  // else (e.g. Gemini's "code-block-internal") is layout, not a language tag.
  var LANG_WORDS = /^(bash|sh|shell|zsh|ksh|fish|powershell|pwsh|ps1|cmd|bat|batch|console|terminal|command|commandline|shell-session|shellsession|shellscript|python|py|javascript|js|jsx|typescript|ts|tsx|json|jsonc|yaml|yml|toml|ini|html|xml|svg|css|scss|less|sql|java|kotlin|swift|go|golang|rust|ruby|php|perl|lua|r|c|cpp|csharp|cs|dotnet|dockerfile|makefile|markdown|md|text|plaintext|txt|none)$/i;

  function classTokens(el) {
    if (!el || !el.className) return [];
    var raw = typeof el.className === 'string' ? el.className : String(el.className.baseVal || '');
    return raw.split(/\s+/).filter(Boolean);
  }

  // "language-powershell" / "lang-bash" / a bare known language token.
  function langFromClasses(el) {
    var toks = classTokens(el);
    for (var i = 0; i < toks.length; i++) {
      var m = toks[i].match(/^(?:language|lang)-(.+)$/i);
      if (m) return m[1].toLowerCase();
      if (LANG_WORDS.test(toks[i])) return toks[i].toLowerCase();
    }
    return '';
  }

  // Gemini prints the language in a header next to the block instead of on the
  // <pre>. Walk a couple of ancestors and look for a short label like "PowerShell".
  function langFromHeader(pre) {
    var node = pre.parentElement;
    for (var depth = 0; node && depth < 3; depth++, node = node.parentElement) {
      var kids = node.querySelectorAll('span,div,header,h3,h4,button');
      for (var i = 0; i < kids.length && i < 40; i++) {
        var el = kids[i];
        if (el.contains(pre)) continue;
        var t = (el.textContent || '').trim();
        if (!t || t.length > 20 || t.indexOf('\n') >= 0) continue;
        if (LANG_WORDS.test(t)) return t.toLowerCase();
      }
    }
    return '';
  }

  function detectLang(pre, code) {
    var attr =
      (code && code.getAttribute('data-language')) ||
      // ChatGPT (2026): <code data-code-language="powershell">.
      (code && code.getAttribute('data-code-language')) ||
      (pre && pre.getAttribute('data-code-language')) ||
      (pre && pre.getAttribute('data-language')) ||
      (code && code.getAttribute('lang')) ||
      (pre && pre.getAttribute('lang'));
    if (attr && String(attr).trim()) return String(attr).trim().toLowerCase();

    // ChatGPT (2026): the label sits in the block's header, several levels up.
    var chatgptBlock = pre && pre.closest && pre.closest('[data-code-block]');
    if (chatgptBlock) {
      var head = chatgptBlock.querySelector('[data-markdown-copy="exclude"]');
      for (var h = 0; head && h < head.children.length; h++) {
        var label = (head.children[h].textContent || '').trim();
        if (label && LANG_WORDS.test(label)) return label.toLowerCase();
      }
    }

    // DeepSeek (2026): the language is the first label in the block's banner.
    var deepseekBlock = pre && pre.closest && pre.closest('.md-code-block');
    var deepseekLabel = deepseekBlock && deepseekBlock.querySelector('.md-code-block-banner span');
    if (deepseekLabel && /^[\w+#.-]{1,24}$/.test((deepseekLabel.textContent || '').trim())) return deepseekLabel.textContent.trim().toLowerCase();

    // Claude (2026): <div role="group" aria-label="powershell code"> holds the block.
    var claudeBlock = pre && pre.closest && pre.closest('[role="group"][aria-label]');
    var claudeLabel = claudeBlock && /^\s*([\w+#.-]{1,24})\s+code\s*$/i.exec(claudeBlock.getAttribute('aria-label'));
    if (claudeLabel) return claudeLabel[1].toLowerCase();

    var fromClass = langFromClasses(code) || langFromClasses(pre);
    if (fromClass) return fromClass;

    return langFromHeader(pre);
  }

  function redact(text) {
    var t = String(text || '');
    t = t.replace(/((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\\r\n])*\2/gi, '$1$2***$2');
    t = t.replace(/((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*)([^\s"']+)/gi, '$1***');
    t = t.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***');
    t = t.replace(/AKIA[0-9A-Z]{16}/g, 'AKIA****************');
    t = t.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, '[private key redacted]');
    return t;
  }

  function truncate(text, max) {
    max = max || 12000;
    if (text.length <= max) return { text: text, truncated: false };
    return { text: text.slice(0, max), truncated: true };
  }

  // The composer you type in. ChatGPT can keep an old composer in the page:
  // its home-page one stays after a chat starts, still showing a Stop
  // button. So when there are several, the last visible one is used.
  function activeComposer() {
    var cfg = state.config.autoSend;
    if (!cfg) return null;
    var all = document.querySelectorAll(cfg.composer);
    if (all.length < 2) return all[0] || null;
    for (var i = all.length - 1; i >= 0; i--) {
      if (all[i].offsetParent !== null) return all[i];
    }
    return all[all.length - 1];
  }
  // The site's Stop button while it answers, in the active composer.
  // A file still uploading, by its spinner or progress bar. Only one you can
  // see counts: DeepSeek keeps a finished upload's spinner in the page,
  // faded out.
  function uploadingNow(composer, config) {
    if (!config.uploading) return false;
    var found = composer.querySelectorAll(config.uploading);
    for (var i = 0; i < found.length; i++) if (shown(found[i], composer)) return true;
    return false;
  }
  function shown(el, stop) {
    for (var node = el; node && node !== stop && node.nodeType === 1; node = node.parentElement) {
      var style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false;
    }
    return true;
  }

  // An attached file the site could not take ("Server busy" on DeepSeek):
  // clicking its card asks the site to try again.
  var AUTO_GAP_MS = 3500;
  function failedUpload(composer, config) {
    if (!config.failedUpload) return null;
    var cards = composer.querySelectorAll(config.attachment);
    for (var i = 0; i < cards.length; i++) {
      var match = (cards[i].textContent || '').match(config.failedUpload);
      if (match) return { card: cards[i], reason: match[0].toLowerCase() };
    }
    return null;
  }
  function retryUpload(broken, retries) {
    var most = state.config.autoSend.uploadRetries || 3;
    if (retries.tries >= most) return false;
    retries.tries++;
    var target = broken.card.querySelector('[role="button"]') || broken.card.firstElementChild || broken.card;
    appendOut('[WebLLM] ' + ai() + ' could not take a file (' + broken.reason + '); trying again (' + retries.tries + ' of ' + most + ').\n', 'stderr');
    try { target.click(); } catch (e) { /* the next check sees it */ }
    return true;
  }

  function busyButton() {
    var cfg = state.config.autoSend;
    if (!cfg) return null;
    var root = activeComposer();
    return root ? root.querySelector(cfg.busy) : document.querySelector(cfg.busy);
  }

  // ------------------------------------------------------------- input fill
  function findInput() {
    // Several composers (see activeComposer): use the active one's box.
    var cfg = state.config.autoSend;
    if (cfg && document.querySelectorAll(cfg.composer).length > 1) {
      var root = activeComposer();
      var scoped = state.config.inputSelectors || [];
      for (var s = 0; s < scoped.length; s++) {
        var box = root.querySelector(scoped[s]);
        if (box) return box;
      }
    }
    var selectors = state.config.inputSelectors || [
      'textarea',
      'div[contenteditable="true"]',
      'div[role="textbox"]',
      '[contenteditable="true"]'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var list = document.querySelectorAll(selectors[i]);
      for (var j = 0; j < list.length; j++) {
        var el = list[j];
        if (el.offsetParent !== null && (el.tagName === 'TEXTAREA' || el.isContentEditable || el.getAttribute('role') === 'textbox')) {
          return el;
        }
      }
    }
    var all = document.querySelectorAll('textarea, div[contenteditable="true"]');
    for (var k = all.length - 1; k >= 0; k--) {
      if (all[k].offsetParent !== null) return all[k];
    }
    return null;
  }

  function setNativeValue(el, value) {
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Read what the user already has in the AI box. ChatGPT/Gemini use a
  // contenteditable editor, where innerText preserves the paragraph breaks that
  // textContent drops.
  function readInput(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    var t = el.innerText;
    if (typeof t !== 'string') t = el.textContent || '';
    return t;
  }

  // Build the final string according to the insert mode. Appending never
  // destroys what is already typed; it only adds below it.
  function composeInsert(text, existing, mode) {
    var body = String(text == null ? '' : text);
    if (mode === 'replace') return body;
    var current = String(existing == null ? '' : existing);
    if (!current.trim()) return body;
    return current.replace(/\s+$/, '') + APPEND_SEPARATOR + body;
  }

  function applyInputValue(el, value) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      setNativeValue(el, value);
      try { el.setSelectionRange(value.length, value.length); } catch (e) {}
      return true;
    }
    // contenteditable (ProseMirror / rich-textarea): replace the whole content
    // so the caret ends up at the bottom of the appended text. The selection
    // is put on the box itself: selecting "all" can reach past it.
    try {
      el.focus();
      selectContents(el);
      document.execCommand('insertText', false, value);
    } catch (e) {
      el.textContent = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  function selectContents(el) {
    var selection = window.getSelection && window.getSelection();
    if (selection && document.createRange) {
      var range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      document.execCommand('selectAll', false, null);
    }
  }

  // Whether the box shows the text (spacing and Markdown marks aside).
  function inputHolds(el, value) {
    var squash = function (s) { return String(s || '').replace(/[\s#*>`_-]+/g, ''); };
    var shown = squash(readInput(el));
    var want = squash(value);
    if (!want) return !shown;
    var edge = Math.min(40, want.length);
    return shown.slice(0, edge) === want.slice(0, edge) && shown.slice(-edge) === want.slice(-edge);
  }

  // Type the message and make sure the box holds exactly it. A box that kept
  // an old draft, or an editor that missed the typing, gets one more try as
  // a paste, which editors take as a whole.
  function typeMessage(el, value) {
    applyInputValue(el, value);
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || inputHolds(el, value)) return true;
    try {
      el.focus();
      selectContents(el);
      document.execCommand('delete', false, null);
      var data = new window.DataTransfer();
      data.setData('text/plain', value);
      el.dispatchEvent(new window.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    } catch (e) { /* no paste support: checked below */ }
    return inputHolds(el, value);
  }

  function fillInput(text, mode) {
    var el = findInput();
    if (!el) return { ok: false, reason: 'no-input', mode: mode || state.insertMode };
    var useMode = mode || state.insertMode;
    el.focus();
    var finalText = composeInsert(text, readInput(el), useMode);
    applyInputValue(el, finalText);
    return { ok: true, mode: useMode, length: finalText.length };
  }

  // ------------------------------------------------------------------ panel
  function buildPanel() {
    if (document.getElementById('awt-panel')) {
      state.panel = document.getElementById('awt-panel');
      return;
    }
    var panel = document.createElement('div');
    panel.id = 'awt-panel';
    panel.innerHTML =
      '<div class="awt-resize" title="Drag to resize"></div>' +
      '<div class="awt-head">' +
        '<span class="awt-dot" title="Bridge status"></span>' +
        '<span class="awt-title">LLM2Shell</span>' +
        '<select class="awt-session" title="Session"><option>default</option></select>' +
        '<select class="awt-mode" title="Append below what is already typed, or replace it">' +
          '<option value="append">Append</option>' +
          '<option value="replace">Replace</option>' +
        '</select>' +
        '<span class="awt-spacer"></span>' +
        '<button class="awt-btn awt-icon awt-collapse" data-awt="collapse" title="Collapse / expand">–</button>' +
      '</div>' +
      '<div class="awt-actions">' +
        '<button class="awt-btn awt-prompt-btn" data-awt="prompt" title="Put the formatting prompt into the AI input">Prompt</button>' +
        '<button class="awt-btn" data-awt="ssh" title="Connect a remote host">+ SSH</button>' +
        '<button class="awt-btn awt-disconnect" data-awt="disconnect" title="Disconnect the selected SSH session">Disconnect</button>' +
        (state.config.autoSend ?
          '<button type="button" class="awt-btn" data-awt="autosend" aria-pressed="false" ' +
            'title="Send the result of a ' + ai() + ' code block you run in this chat">Auto-send output</button>' : '') +
        (state.config.autoRun && window.LLM2ShellAutoCommand ?
          '<button type="button" class="awt-btn" data-awt="autorun" aria-pressed="false" ' +
            'title="Run the first shell block in each new ' + ai() + ' reply if it is read-only, up to five commands">Auto-run read-only</button>' : '') +
        (state.config.autoRun ?
          '<button type="button" class="awt-btn awt-danger" data-awt="autorunany" aria-pressed="false" ' +
            'title="Agentic mode: run the first shell block in each new ' + ai() + ' reply, whatever it does, until you turn it off. ' +
            ai() + ' can also take screenshots, attach files and call MCP tools. Needs the bridge started with npm run start:agentic">Agentic</button>' : '') +
        (state.config.autoRun?.folderWrites ?
          '<button type="button" class="awt-btn" data-awt="folderwrites" aria-pressed="false" ' +
            'title="Allow ' + ai() + ' text file writes in the folder selected in Settings">Folder writes</button>' : '') +
        '<button class="awt-btn" data-awt="send" title="Put the last result into the AI input">Send Output</button>' +
        '<button class="awt-btn" data-awt="sendall" title="Put every result in this panel into the AI input">Send All</button>' +
        '<button class="awt-btn" data-awt="sendsel" title="Send the selected text">Send Selected</button>' +
        '<button class="awt-btn" data-awt="copy" title="Copy the output">Copy</button>' +
        '<button class="awt-btn" data-awt="clear" title="Clear the panel">Clear</button>' +
        '<button class="awt-btn" data-awt="newchat" title="Open a fresh conversation with the AI">New Chat</button>' +
      '</div>' +
      '<button class="awt-jump" data-awt="jump" title="Jump to the latest output">↓ latest</button>' +
      '<div class="awt-sshform" style="display:none">' +
        '<input class="awt-ssh-host" placeholder="host or ssh alias" spellcheck="false" />' +
        '<input class="awt-ssh-port" value="22" title="port" />' +
        '<input class="awt-ssh-user" placeholder="user (alias fills this)" spellcheck="false" />' +
        '<input class="awt-ssh-pass" type="password" placeholder="password" />' +
        '<input class="awt-ssh-key" placeholder="key path, e.g. ~/.ssh/id_ed25519" spellcheck="false" />' +
        '<div class="awt-sshbtns">' +
          '<button class="awt-btn" data-awt="ssh-connect">Connect</button>' +
          '<button class="awt-btn" data-awt="ssh-cancel">Cancel</button>' +
        '</div>' +
      '</div>' +
      '<pre class="awt-out"></pre>' +
      '<div class="awt-inputrow">' +
        '<span class="awt-prompt">$</span>' +
        '<input class="awt-cmd" type="text" placeholder="Type a command and press Enter" spellcheck="false" />' +
      '</div>';

    (document.body || document.documentElement).appendChild(panel);
    state.panel = panel;

    panel.querySelector('.awt-session').addEventListener('change', function (e) {
      state.sessionId = e.target.value;
    });

    var modeSel = panel.querySelector('.awt-mode');
    if (modeSel) {
      modeSel.value = state.insertMode;
      modeSel.addEventListener('change', function (e) {
        setInsertMode(e.target.value);
      });
    }

    var cmdInput = panel.querySelector('.awt-cmd');
    if (cmdInput) {
      cmdInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && cmdInput.value.trim()) {
          var cmd = cmdInput.value;
          cmdInput.value = '';
          runCommand(cmd, 'shell');
        }
      });
    }

    var outEl = panel.querySelector('.awt-out');
    if (outEl) {
      outEl.addEventListener('scroll', function () {
        state.pinned = atBottom(outEl);
        updateJump(outEl);
      });
    }
    var savedSize = null;
    function setCollapsed(collapsed) {
      if (collapsed) {
        savedSize = { width: panel.style.width, height: panel.style.height };
        panel.style.width = '';
        panel.style.height = '';
      } else if (savedSize) {
        panel.style.width = savedSize.width;
        panel.style.height = savedSize.height;
        savedSize = null;
      }
      panel.classList.toggle('awt-collapsed', collapsed);
      var cb = panel.querySelector('button[data-awt="collapse"]');
      if (cb) {
        cb.textContent = collapsed ? '+' : '–';
        cb.title = collapsed ? 'Expand' : 'Collapse';
      }
    }
    state.setCollapsed = setCollapsed;
    // The panel starts minimized on every page; it opens when you use it here
    // (Run on a block, Prompt, SSH) or with its + button.
    setCollapsed(true);

    panel.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-awt]') : null;
      if (!btn) return;
      var action = btn.getAttribute('data-awt');
      if (action === 'send') sendToAI('output');
      else if (action === 'autosend' && e.isTrusted) setAutoSend(!state.autoSend);
      else if (action === 'autorun' && e.isTrusted) setAutoRun(!isReadOnlyAutoRun(state.autoRun));
      else if (action === 'autorunany' && e.isTrusted) toggleAutoRunAny(btn);
      else if (action === 'folderwrites' && e.isTrusted) toggleFolderWrites(btn);
      else if (action === 'sendall') sendToAI('all');
      else if (action === 'sendsel') sendToAI('selected');
      else if (action === 'prompt') sendPrompt();
      else if (action === 'jump') jumpToLatest();
      else if (action === 'newchat') openNewChat();
      else if (action === 'copy') copyOutput();
      else if (action === 'clear') clearPanel();
      else if (action === 'collapse') setCollapsed(!panel.classList.contains('awt-collapsed'));
      else if (action === 'ssh') {
        var form = panel.querySelector('.awt-sshform');
        // 'grid', not 'flex': the form uses grid-template-areas.
        form.style.display = form.style.display === 'none' ? 'grid' : 'none';
      } else if (action === 'ssh-cancel') {
        panel.querySelector('.awt-sshform').style.display = 'none';
      } else if (action === 'ssh-connect') {
        connectSSH();
      } else if (action === 'disconnect') {
        disconnectSession();
      }
    });

    // Resize from the top-left grip (the panel is anchored bottom-right, so
    // dragging left/up grows it).
    var grip = panel.querySelector('.awt-resize');
    if (grip) {
      var startX = 0, startY = 0, startW = 0, startH = 0, resizing = false;
      var onMove = function (e) {
        if (!resizing) return;
        var w = Math.max(320, Math.min(window.innerWidth - 36, startW - (e.clientX - startX)));
        var h = Math.max(160, Math.min(window.innerHeight - 36, startH - (e.clientY - startY)));
        panel.style.width = w + 'px';
        panel.style.height = h + 'px';
      };
      var onUp = function () {
        resizing = false;
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      grip.addEventListener('mousedown', function (e) {
        if (panel.classList.contains('awt-collapsed')) return;
        resizing = true;
        startX = e.clientX;
        startY = e.clientY;
        var rect = panel.getBoundingClientRect();
        startW = rect.width;
        startH = rect.height;
        e.preventDefault();
        e.stopPropagation();
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    }

    // Double-click the title to collapse/expand as a second restore path.
    var titleEl = panel.querySelector('.awt-title');
    if (titleEl) {
      titleEl.addEventListener('dblclick', function () {
        setCollapsed(!panel.classList.contains('awt-collapsed'));
      });
    }
  }

  function setConnected(connected) {
    state.connected = !!connected;
    if (!state.panel) return;
    var dot = state.panel.querySelector('.awt-dot');
    dot.classList.toggle('awt-on', state.connected);
    dot.title = state.connected ? 'Bridge connected' : 'Bridge not connected';
  }

  function expandPanel() {
    if (!state.panel || !state.panel.classList.contains('awt-collapsed')) return;
    if (state.setCollapsed) state.setCollapsed(false);
    else state.panel.classList.remove('awt-collapsed');
  }

  function setSessions(sessions) {
    state.sessions = sessions || [];
    if (!state.panel) return;
    var sel = state.panel.querySelector('.awt-session');
    if (!sel) return;
    var current = state.sessionId;
    sel.innerHTML = '';
    if (!state.sessions.length) {
      var opt = document.createElement('option');
      opt.textContent = 'no sessions';
      opt.value = '';
      sel.appendChild(opt);
      return;
    }
    state.sessions.forEach(function (s) {
      var o = document.createElement('option');
      o.value = s.id;
      o.textContent = s.name || s.id;
      sel.appendChild(o);
    });
    if (current && state.sessions.some(function (s) { return s.id === current; })) {
      sel.value = current;
    } else {
      state.sessionId = state.sessions[0].id;
      sel.value = state.sessionId;
    }
  }

  // Coalesce autoscroll + "jump to latest" toggling into one layout pass per
  // frame instead of forcing a synchronous reflow on every streamed chunk.
  var followRAF = 0;
  function scheduleFollow(out) {
    if (!out) return;
    if (followRAF) return;
    var run = function () {
      followRAF = 0;
      if (state.pinned) out.scrollTop = out.scrollHeight;
      updateJump(out);
    };
    followRAF = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame(run)
      : setTimeout(run, 16);
  }

  function appendOut(text, stream) {
    if (!state.panel) return;
    var out = state.panel.querySelector('.awt-out');
    if (stream === 'stderr') {
      var span = document.createElement('span');
      span.className = 'awt-stderr';
      span.textContent = text;
      out.appendChild(span);
    } else {
      out.appendChild(document.createTextNode(text));
    }
    state.outputText += text;
    if (state.outputText.length > MAX_OUTPUT_CHARS) {
      state.outputText = state.outputText.slice(-MAX_OUTPUT_CHARS);
    }
    // Follow the stream only while the user is already at the bottom, so
    // scrolling up to read something is not yanked back on every chunk.
    scheduleFollow(out);
  }

  // Header line for each command, so a long transcript never loses track of
  // which command produced which output.
  function appendCommandHeader(command) {
    if (!state.panel) return;
    var out = state.panel.querySelector('.awt-out');
    var span = document.createElement('span');
    span.className = 'awt-cmdline';
    // display:block in CSS supplies the line break; adding '\n' here would
    // leave a blank line inside the <pre>.
    span.textContent = '$ ' + command;
    out.appendChild(span);
    state.outputText += (state.outputText ? '\n' : '') + '$ ' + command + '\n';
    if (state.outputText.length > MAX_OUTPUT_CHARS) {
      state.outputText = state.outputText.slice(-MAX_OUTPUT_CHARS);
    }
    scheduleFollow(out);
  }

  function atBottom(out) {
    if (!out) return true;
    return out.scrollTop + out.clientHeight >= out.scrollHeight - 24;
  }

  function updateJump(out) {
    if (!state.panel) return;
    var btn = state.panel.querySelector('.awt-jump');
    if (!btn) return;
    var show = out ? !atBottom(out) : false;
    btn.style.display = show ? 'block' : 'none';
  }

  function jumpToLatest() {
    if (!state.panel) return;
    var out = state.panel.querySelector('.awt-out');
    state.pinned = true;
    out.scrollTop = out.scrollHeight;
    updateJump(out);
  }

  function clearPanel() {
    state.outputText = '';
    state.history = [];
    state.lastResult = null;
    state.pinned = true;
    if (state.panel) {
      state.panel.querySelector('.awt-out').textContent = '';
      updateJump(state.panel.querySelector('.awt-out'));
    }
  }

  function copyOutput() {
    try { navigator.clipboard.writeText(state.outputText); } catch (e) {}
  }

  function blockFor(rec, mode) {
    var body = rec.stdout || '';
    if (rec.stderr) body += (body ? '\n' : '') + '[stderr]\n' + rec.stderr;

    if (mode === 'selected') {
      var sel = window.getSelection ? window.getSelection().toString() : '';
      if (sel && sel.trim()) body = sel;
    }

    var t = truncate(redact(body));
    var header = '[LLM2Shell] session=' + rec.sessionId +
      (rec.cwd ? ' cwd=' + rec.cwd : '') +
      ' exit=' + rec.exitCode + ' status=' + rec.status;
    // The command line is always included: a transcript with several results
    // is unreadable without knowing which command produced which output.
    var text = header + '\n$ ' + rec.command + '\n\n' + t.text;
    if (t.truncated) text += '\n\n…[output truncated by LLM2Shell]';
    return text;
  }

  function buildPayload(mode) {
    if (mode === 'all') {
      if (!state.history.length) return null;
      return state.history.map(function (rec) {
        return blockFor(rec, 'output');
      }).join('\n\n');
    }

    var rec = state.lastResult;
    if (!rec) {
      if (!state.outputText.trim()) return null;
      var only = truncate(redact(state.outputText));
      return only.text + (only.truncated ? '\n…[truncated]' : '');
    }
    return blockFor(rec, mode);
  }

  function sendToAI(mode) {
    var text = buildPayload(mode);
    if (text === null) {
      appendOut('\n[LLM2Shell] Nothing to send yet — run a command first.\n', 'stderr');
      return;
    }
    var res = fillInput(text);
    if (!res.ok) {
      appendOut('\n[LLM2Shell] Could not find the AI input box.\n', 'stderr');
      return;
    }
    appendOut(
      '\n[LLM2Shell] ' + (res.mode === 'append' ? 'Appended to' : 'Replaced') +
        ' the AI input box (' + res.length + ' chars). Review and send.\n',
      'stderr'
    );
  }

  function setAutoSend(enabled) {
    state.autoSend = enabled ? { url: window.location.href, pending: null, wanted: {} } : null;
    if (!enabled) dropHeld();
    var button = state.panel.querySelector('[data-awt="autosend"]');
    button.setAttribute('aria-pressed', String(enabled));
    reportTabState();
    updateTicks();
  }

  // A new chat lives at a start address until its first message, then moves
  // to its own: Gemini /app -> /app/<id>; ChatGPT / -> /c/<id> (or /uc/<id>
  // signed out), and /g/<gpt> -> /g/<gpt>/c/<id>. That is the same
  // conversation, not a switch to another one.
  function sameChat(oldUrl, newUrl) {
    if (oldUrl === newUrl) return true;
    try {
      var before = new URL(oldUrl);
      var after = new URL(newUrl);
      if (before.origin !== after.origin) return false;
      if (/^(\/u\/\d+)?\/app\/?$/.test(before.pathname) && /^(\/u\/\d+)?\/app\/[^/]+$/.test(after.pathname)) return true;
      if (before.pathname === '/' && /^\/u?c\/[^/]+$/.test(after.pathname)) return true;
      // Claude: /new (or a project's page) -> /chat/<id>.
      if (/^\/(new|project\/[^/]+)\/?$/.test(before.pathname) && /^\/chat\/[^/]+$/.test(after.pathname)) return true;
      // DeepSeek: / -> /a/chat/s/<id>.
      if (before.pathname === '/' && /^\/a\/chat\/s\/[^/]+$/.test(after.pathname)) return true;
      // ChatGPT first gives a new chat a local address (/c/local-chatgpt:<id>),
      // then its saved one.
      var local = before.pathname.match(/^(.*\/u?c\/)local-[^/]+$/);
      if (local && after.pathname.indexOf(local[1]) === 0 && /^[^/]+$/.test(after.pathname.slice(local[1].length))) return true;
      var gpt = before.pathname.match(/^(\/g\/[^/]+)\/?$/);
      return Boolean(gpt && after.pathname.indexOf(gpt[1] + '/c/') === 0);
    } catch (e) {
      return false;
    }
  }

  function pathOf(url) {
    try { return new URL(url).pathname; } catch (e) { return String(url); }
  }

  function resetModesForNavigation() {
    var here = window.location.href;
    // Follow a new chat to its own address; a real switch turns modes off.
    if (state.autoSend && state.autoSend.url !== here) {
      if (sameChat(state.autoSend.url, here)) state.autoSend.url = here;
      else setAutoSend(false);
    }
    if (state.autoRun && state.autoRun.url !== here) {
      if (sameChat(state.autoRun.url, here)) {
        state.autoRun.url = here;
        // A new chat got its own address: save Agentic under it.
        if (state.autoRun.unrestricted) rememberAgentic(true, here);
      } else {
        var label = automationLabel(state.autoRun);
        var from = state.autoRun.url;
        // Moving to another chat keeps Agentic saved for the one left.
        setAutoRun(false, null, false, true);
        appendOut('[LLM2Shell] ' + label + ' turned off because the tab moved to another chat (' +
          pathOf(from) + ' to ' + pathOf(here) + ').\n', 'stderr');
      }
    }
    // Arriving at a chat that had Agentic on turns it back on.
    if (state.lastChatUrl !== here) {
      var arrived = state.lastChatUrl !== undefined && !sameChat(state.lastChatUrl, here);
      state.lastChatUrl = here;
      if (arrived) scheduleAgenticRestore();
    }
  }

  // A fence one backtick longer than any run inside the text, so output that
  // itself contains ``` cannot close the block early.
  function mdFence(text, lang) {
    var runs = String(text).match(/`{3,}/g) || [];
    var size = 3;
    for (var i = 0; i < runs.length; i++) size = Math.max(size, runs[i].length + 1);
    var fence = new Array(size + 1).join('`');
    return fence + (lang || '') + '\n' + String(text).replace(/\n+$/, '') + '\n' + fence;
  }

  // The Auto-send message: a Markdown report the model can parse reliably.
  // It holds the command Gemini itself wrote and its result, never the
  // session id or working directory.
  function autoOutputFor(rec, limits) {
    limits = limits || { stdout: 10000, stderr: 4000 };
    var status;
    if (rec.multiple) status = 'not executed (more than one shell block)';
    else if (rec.toolFormat) status = 'not executed (not a shell block)';
    else if (rec.sandbox) status = 'not allowed (sandbox)';
    else if (rec.invalid) status = 'not executed (malformed syntax)';
    else if (rec.timedOut) status = 'timed out';
    else status = rec.exitCode === 0 ? 'success' : 'failed';

    var lines = ['### LLM2Shell result', ''];
    if (rec.toolFormat) {
      lines.push(toolFormatNote(rec), '', '**Status:** ' + status);
      return lines.join('\n');
    }
    if (rec.multiple) {
      lines.push(multipleNote(rec), '', '**Status:** ' + status, '',
        'Put the whole step in one shell block (join commands with `;` or `&&`), wait for its result, then send the next step.');
      return lines.join('\n');
    }
    if (rec.sandbox) lines.push(sandboxNote(rec), '');
    if (rec.background) lines.push('Background app ' + rec.background.id + ' ' + rec.background.how + ' after ' + duration(rec.background.seconds) + '.', '');
    lines.push('**Status:** ' + status + (rec.exitCode != null && !rec.invalid ? ' · **Exit code:** ' + rec.exitCode : ''));
    if (rec.command) lines.push('', '**Command**', mdFence(shortCommand(redact(rec.command))));

    var stdout = truncate(redact(rec.stdout || ''), limits.stdout);
    var stderr = truncate(redact(rec.stderr || ''), limits.stderr);
    if (stdout.text.trim()) lines.push('', '**Output**', mdFence(stdout.text, 'text'));
    // Tools print progress and notices on stderr too ("Switched to branch",
    // warnings): after a success they are not errors.
    if (stderr.text.trim()) {
      lines.push('', rec.exitCode === 0 ? '**Other messages (stderr; the command succeeded)**' : '**Errors (stderr)**', mdFence(stderr.text, 'text'));
    }
    if (!stdout.text.trim() && !stderr.text.trim() && !rec.invalid) lines.push('', '_The command printed no output._');
    if (rec.attachments && rec.attachments.length) {
      lines.push('', '**Attached files:** ' + rec.attachments.map(function (file) { return file.name; }).join(', '));
    }

    var notes = [];
    if (stdout.truncated || stderr.truncated) notes.push('Output was truncated by LLM2Shell. Filter it (for example with head, tail, or grep) to see more.');
    if (rec.timedOut) notes.push('The command was stopped after the time limit. Avoid interactive or long-running commands.');
    if (notes.length) lines.push('', '_' + notes.join(' ') + '_');
    return lines.join('\n');
  }

  // The AI wrote the command, so a long one (a whole file) only needs enough
  // to recognize it. Repeating it in full would fill the AI's context.
  function shortCommand(command) {
    if (command.length <= 1500) return command;
    return command.slice(0, 700) + '\n... (' + (command.length - 1000) + ' characters of your command left out here; all of it ran)\n' + command.slice(-300);
  }

  // Line breaks count as one, however many: an editor that keeps each line in a
  // paragraph (Gemini) reads back two for every one that was typed.
  function comparableInput(text) {
    return text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]*\n\s*/g, '\n').trim();
  }

  function sendResultAutomatically(rec) {
    resetModesForNavigation();
    var autoSend = state.autoSend;
    var pending = autoSend && autoSend.pending;
    if (state.foreign && pending && pending.reqId === rec.reqId) { autoSend.pending = null; state.held.push(rec); return; }
    if (!pending || !pending.reqId || pending.reqId !== rec.reqId) {
      // It finished while another message was on its way: it goes next.
      if (autoSend && rec.reqId && autoSend.wanted[rec.reqId]) { delete autoSend.wanted[rec.reqId]; state.held.push(rec); }
      return;
    }
    if (state.aside) {
      // A message of yours is on its way into the box: the result goes after it.
      autoSend.pending = null;
      state.held.push(rec);
      state.heldSince = state.heldSince || Date.now();
      saveHeld();
      return;
    }
    pending.reqId = null;
    // Results still waiting go along, in one message.
    var recs = [rec].concat(state.held);
    state.held = [];

    var config = state.config.autoSend;
    var input = findInput();
    var composer = input && input.closest(config.composer);

    // Your queued message rides along with this result.
    var queued = takeQueue();

    // The text we typed in the message box, and the files with it.
    var typed = null;
    function finish(message) {
      autoSend.pending = null;
      appendOut('[LLM2Shell] ' + message + '\n', 'stdout');
      if (/^Sent /.test(message)) {
        if (!state.held.length) state.heldSince = 0;
        noteSent({ recs: recs, queued: queued, text: typed ? typed.expected : '', files: typed ? typed.attachments : 0 });
      } else {
        // Not delivered: keep it, and send it once the AI can take it. When
        // our own text is still in the box, that is what gets sent.
        var box = findInput();
        if (typed && box && comparableInput(readInput(box)) === typed.expected &&
            composer.querySelectorAll(config.attachment).length === typed.attachments) {
          state.draft = { text: typed.expected, attachments: typed.attachments, recs: recs, done: typed.done, turn: lastTurnKey(), tries: 0, at: Date.now() + HOLD_MS };
        } else {
          if (queued) restoreQueue(queued);
          state.held = recs.concat(state.held);
        }
        if (!state.heldSince) { state.heldSince = Date.now(); state.heldTold = false; }
        state.heldWhy = message;
        // After several real tries the app hears about it at once.
        if (/did not take|could not take/.test(message) && !state.heldTold) {
          state.heldTold = true;
          quietRuntime({ type: 'awt:notice', level: 'warn', text: message });
        }
      }
      saveHeld();
      reportTabState(true);
    }

    if (!composer || composer.querySelector(config.busy)) {
      finish('Auto-send is waiting: the ' + ai() + ' message box is not ready.');
      return;
    }
    if (readInput(input).trim() || composer.querySelector(config.attachment)) {
      finish('Auto-send is waiting: ' + ai() + ' has a draft in its message box.');
      return;
    }

    var extras = recs.reduce(function (all, r) { return all.concat(r.attachments || []); }, []);
    // Every result in full, for a message that is all text.
    function asText() { return recs.map(function (r) { return r.as === 'note' ? refusedNote(r) : autoOutputFor(r); }).join('\n\n'); }
    // A site that refused a result gets it once more without files.
    var bare = recs.some(function (r) { return r.as; });
    function asFiles() { return recs.reduce(function (all, r) { return all.concat(resultFiles(r)); }, []); }

    // Preferred: attach the report as a .md file with a one-line note, the
    // way a person would drop a file into Gemini, followed by any files an
    // LLM2Shell tool returned (screenshots, attached files, MCP images). If
    // Gemini does not take the report, fall back to pasting it as text.
    if (config.attachResults && !state.resultsAsText && !bare && window.DataTransfer && window.File) {
      var files = asFiles().concat(queuedFileObjects(queued));
      var resultName = files[0].name;
      attachFiles(files, composer, input, config, function (attached, failed, aborted) {
        if (state.autoSend !== autoSend || autoSend.pending !== pending) return;
        if (aborted) {
          finish('Auto-send stopped because the ' + ai() + ' message box changed while attaching a file.');
          return;
        }
        if (attached.length) {
          if (failed.length) appendOut('[LLM2Shell] ' + ai() + ' did not accept ' + failed.join(', ') + '.\n', 'stderr');
          // Images and documents can take a while to upload before Send is enabled.
          typeAndSubmit(resultSummary(rec, attached, failed), attached.length,
            'Sent ' + attached.join(', ') + ' to ' + ai() + '.', attached.length > 1 ? 480 : 120);
          return;
        }
        // In a background tab Gemini can show the file after we stopped
        // waiting. A late attachment with no text is the report: send it.
        var late = composer.querySelectorAll(config.attachment).length;
        if (late && !readInput(input).trim()) {
          typeAndSubmit(resultSummary(rec, [resultName], []), late, 'Sent ' + resultName + ' to ' + ai() + '.', 120);
          return;
        }
        if (late || readInput(input).trim()) {
          finish('Auto-send stopped because the ' + ai() + ' message box changed while attaching a file.');
          return;
        }
        appendOut('[LLM2Shell] ' + ai() + ' did not accept the result file, so it is sent as text.\n', 'stderr');
        typeAndSubmit(asText() + notAttachedNote(extras), 0, 'Sent command output to ' + ai() + '.', TEXT_ATTEMPTS);
      });
      return;
    }
    // Results as text (your choice in WebLLM's settings, or a site without
    // file uploads): the report is typed in. Pictures a tool returned, such
    // as a screenshot, still go as files where the site takes them.
    var pictures = (state.resultsAsText || bare) && config.attachResults && window.DataTransfer && window.File
      ? recs.reduce(function (all, r) { return r.as ? all : all.concat(resultFiles(r).slice(1)); }, []).concat(queuedFileObjects(queued)) : [];
    if (pictures.length) {
      attachFiles(pictures, composer, input, config, function (attached, failed, aborted) {
        if (state.autoSend !== autoSend || autoSend.pending !== pending) return;
        if (aborted) { finish('Auto-send stopped because the ' + ai() + ' message box changed while attaching a file.'); return; }
        typeAndSubmit(asText() + notAttachedNote(failed.map(function (name) { return { name: name }; })), attached.length,
          'Sent command output to ' + ai() + '.', attached.length ? 480 : TEXT_ATTEMPTS);
      });
      return;
    }
    typeAndSubmit(asText() + notAttachedNote(extras), 0, 'Sent command output to ' + ai() + '.', TEXT_ATTEMPTS);

    // Put text in the composer and click Send once Gemini enables it. With a
    // file attached, Send stays disabled while the upload finishes.
    function typeAndSubmit(text, attachments, done, maxAttempts) {
      // The queued message comes first, then LLM2Shell's note.
      if (queued && queued.text.trim()) text = queued.text.trim() + '\n\n' + text;
      text = withHiddenNote(text);
      var expected = comparableInput(text);
      typed = { expected: expected, attachments: attachments, done: done };
      input.focus();
      applyInputValue(input, text);
      var attempts = 0;
      // With a file attached, Send is on before the editor has taken in the
      // typed text (Claude enables it for the file alone), and an early click
      // sends the file without it. Give the editor a moment first.
      var settle = attachments ? SETTLE_POLLS : 0;
      // A hidden tab uploads slowly; give Send about three minutes there.
      if (tabHidden()) maxAttempts = Math.max(maxAttempts, 720);
      var retries = { tries: 0 };
      var gapWaits = 0;
      function submitWhenReady() {
        if (state.autoSend !== autoSend || autoSend.pending !== pending || !sameChat(autoSend.url, window.location.href)) return;
        if (!input.isConnected || comparableInput(readInput(input)) !== expected ||
            composer.querySelectorAll(config.attachment).length !== attachments ||
            composer.querySelector(config.busy)) {
          finish('Auto-send is waiting: ' + ai() + ' was not ready for the message.');
          return;
        }
        var broken = attachments && failedUpload(composer, config);
        if (broken) {
          if (retryUpload(broken, retries)) { later(submitWhenReady, 3000); return; }
          finish(ai() + ' could not take the file (' + broken.reason + ') after ' + retries.tries + ' tries. Retry the file in the ' + ai() + ' tab.');
          return;
        }
        var button = composer.querySelector(config.sendButton);
        var uploading = attachments && uploadingNow(composer, config);
        if (!uploading && button && button.offsetParent !== null && !button.matches(':disabled, [aria-disabled="true"]')) {
          if (settle > 0) { settle--; later(submitWhenReady, 250); return; }
          // Sites refuse messages that come too fast ("Messages too frequent").
          // Counted from when the AI finished its reply.
          var gap = state.replyDoneAt + AUTO_GAP_MS - Date.now();
          if (gap > 0 && gapWaits < 3) { gapWaits++; later(submitWhenReady, gap); return; }
          pressSend(composer, input, config, function (ok) {
            finish(ok ? done : ai() + ' did not take the message after several tries. WebLLM will try again.');
          });
        } else if (++attempts < maxAttempts) {
          later(submitWhenReady, attachments || attempts > 12 ? 250 : 50);
        } else {
          finish(ai() + '’s Send button is unavailable. WebLLM will send the result when it is back.');
        }
      }
      submitWhenReady();
    }
  }

  // ------------------------------------------------- results not yet sent
  // A result that could not go to the AI (its page was busy, Send was off,
  // the message box held a draft) waits here and goes as soon as the page can
  // take it, so a long task never stops for good. A draft of yours is left
  // alone: the result waits until you send or clear it.
  var HOLD_MS = 1500;
  var TELL_MS = 20000; // tell the app when a result waited this long
  var TEXT_ATTEMPTS = 240; // about a minute for Send to come on
  function dropHeld() { state.held = []; state.draft = null; state.heldSince = 0; saveStep(null); }
  function tellHeld() {
    if (state.heldTold || !state.heldSince || Date.now() - state.heldSince < TELL_MS) return;
    state.heldTold = true;
    quietRuntime({ type: 'awt:notice', level: 'warn', text: 'A result has not reached ' + ai() + ' yet. ' + (state.heldWhy || '') + ' WebLLM sends it as soon as it can.' });
  }
  function flushHeld() {
    var autoSend = state.autoSend;
    var config = state.config.autoSend;
    if (!autoSend || state.foreign || (!state.held.length && !state.draft) || autoSend.pending || state.aside || (state.autoRun && state.autoRun.pending)) return;
    // It waits only until your message from in between is answered.
    if (state.asideAt && geminiBusy()) state.heldSince = Date.now(); else state.asideAt = 0;
    tellHeld();
    // Just sent, or answering: the page is still taking the last message.
    if (geminiBusy() || humanCheck() || Date.now() - state.lastSentAt < HOLD_MS) return;
    var input = findInput();
    var composer = input && input.closest(config.composer);
    if (!composer) return;
    var text = comparableInput(readInput(input));
    var files = composer.querySelectorAll(config.attachment).length;
    var draft = state.draft;
    if (draft) {
      if (Date.now() < draft.at) return;
      if (text === draft.text && files === draft.attachments) {
        var button = composer.querySelector(config.sendButton);
        if (!button || button.offsetParent === null || button.matches(':disabled, [aria-disabled="true"]') || (files && uploadingNow(composer, config))) return;
        var pending = autoSend.pending = { reqId: null };
        pressSend(composer, input, config, function (ok) {
          if (autoSend.pending === pending) autoSend.pending = null;
          if (state.draft !== draft) return;
          if (ok) {
            state.draft = null;
            if (!state.held.length) state.heldSince = 0;
            noteSent({ recs: draft.recs, text: draft.text, files: draft.attachments });
            appendOut('[LLM2Shell] ' + draft.done + '\n', 'stdout');
            saveHeld();
          } else {
            draft.at = Date.now() + Math.min(30000, 5000 * ++draft.tries);
          }
          reportTabState(true);
        });
        return;
      }
      if (text || files) return; // edited, or a draft of yours
      // The box is empty. A new message in the chat means it was sent.
      state.draft = null;
      if (lastTurnKey() === draft.turn) state.held = draft.recs.concat(state.held);
      else if (!state.held.length) state.heldSince = 0;
      saveHeld();
      return;
    }
    if (text || files) return;
    // A command in the newest reply runs first; this goes along with its result.
    if (!automationIdle()) return;
    var next = state.held.shift();
    autoSend.pending = { reqId: next.reqId };
    sendResultAutomatically(next);
  }
  // The Agentic step a chat is on, saved until its result has reached the AI.
  // If the page or the app restarts in between, the result (or, for a command
  // that was still running, a note that it was cut off) goes out when Agentic
  // comes back. After OPEN_STEP_MS it is too old to carry on by itself.
  var OPEN_STEP_KEY = 'openSteps';
  var OPEN_STEP_MS = 10 * 60 * 1000;
  function openSteps(done) {
    try { chrome.storage.local.get([OPEN_STEP_KEY], function (r) { done((r && r[OPEN_STEP_KEY]) || {}); }); } catch (e) { done({}); }
  }
  function saveStep(step) {
    var key = chatKey();
    if (!key || (!step && !state.stepSaved)) return;
    state.stepSaved = Boolean(step);
    openSteps(function (all) {
      Object.keys(all).forEach(function (k) { if (Date.now() - all[k].at > OPEN_STEP_MS) delete all[k]; });
      if (step) all[key] = Object.assign({ at: Date.now() }, step);
      else delete all[key];
      var next = {};
      next[OPEN_STEP_KEY] = all;
      try { chrome.storage.local.set(next); } catch (e) { /* not an extension */ }
    });
  }
  // What has not reached the AI yet, without the bytes of its files.
  function saveHeld() {
    if (!(state.autoRun && state.autoRun.unrestricted)) return;
    var recs = (state.draft ? state.draft.recs : []).concat(state.held);
    saveStep(recs.length ? { recs: recs.map(function (r) { return Object.assign({}, r, { attachments: undefined }); }) } : null);
  }
  function resumeStep() {
    var key = chatKey();
    if (!key) return;
    openSteps(function (all) {
      var step = all[key];
      if (!step || !state.autoSend || chatKey() !== key) return;
      state.stepSaved = true;
      if (Date.now() - step.at > OPEN_STEP_MS) { saveStep(null); return; }
      state.held = (step.recs || [{ reqId: 'cut_' + step.at, command: step.command, exitCode: null, stdout: '',
        stderr: 'WebLLM restarted while this step was running, so its result is not known. Check what it did, then carry on.' }]).concat(state.held);
      state.heldSince = Date.now();
      state.heldTold = false;
      appendOut('[WebLLM] The last step’s result had not reached ' + ai() + ' before the restart. Sending it now.\n', 'stdout');
    });
  }
  // Send this result, or keep it for the next free moment.
  function deliver(rec) {
    var autoSend = state.autoSend;
    if (!autoSend) return;
    if (autoSend.pending) { state.held.push(rec); return; }
    autoSend.pending = { reqId: rec.reqId };
    sendResultAutomatically(rec);
  }

  // ------------------------------------------------------- queued message
  function hasQueue() {
    return Boolean(state.queued.text.trim() || state.queued.files.length);
  }
  function takeQueue() {
    if (!hasQueue()) return null;
    var taken = state.queued;
    state.queued = { text: '', files: [] };
    return taken;
  }
  function restoreQueue(taken) {
    state.queued = {
      text: [taken.text, state.queued.text].filter(function (t) { return t && t.trim(); }).join('\n\n'),
      files: taken.files.concat(state.queued.files)
    };
  }
  function queuedFileObjects(taken) {
    if (!taken) return [];
    var out = [];
    taken.files.forEach(function (f) {
      try { out.push(new window.File([base64Bytes(f.data)], f.name, { type: f.type || 'application/octet-stream' })); } catch (e) { /* skip */ }
    });
    return out;
  }

  // With nothing left to carry it (Gemini finished without running a
  // command), send the queued message on its own once Gemini is idle.
  var queueIdleTicks = 0;
  function automationIdle() {
    if (geminiBusy()) return false;
    if (state.autoSend && state.autoSend.pending) return false;
    var autoRun = state.autoRun;
    if (autoRun) {
      if (autoRun.pending || autoRun.candidate) return false;
      var latest = latestGeminiResponse();
      if (latest && !autoRun.seen.has(latest) && firstAutomationBlock(latest, autoRun)) return false;
    }
    return true;
  }
  // While a command runs the AI only waits for it, so your message can go to
  // it right away. The command goes on, and its result follows when it is done.
  // A quick command takes your message along with its result instead, and
  // nothing goes while the AI has another command waiting to run.
  var ASIDE_MS = 2000;
  var ASIDE_NOTE = '(WebLLM note: your last command is still running, and its result comes by itself when it is done. Answer this message now, without a command unless it asks for one.)';
  function sendAside() {
    var autoRun = state.autoRun;
    var step = autoRun && autoRun.pending;
    var going = state.autoSend && state.autoSend.pending;
    if (state.aside || !hasQueue() || !step || !step.reqId || !step.sentAt || !going || going.reqId !== step.reqId) return;
    if (step.noAside || Date.now() - step.sentAt < ASIDE_MS || Date.now() - state.lastSentAt < HOLD_MS) return;
    if (geminiBusy() || humanCheck()) return;
    var config = state.config.autoSend;
    var input = findInput();
    var composer = input && input.closest(config.composer);
    if (!composer || readInput(input).trim() || composer.querySelector(config.attachment)) return;
    var latest = latestGeminiResponse();
    var key = latest && responseKey(latest);
    var known = !latest || latest === step.response || autoRun.seen.has(latest) || Boolean(key && autoRun.seenKeys && autoRun.seenKeys.has(key));
    if (!known && firstAutomationBlock(latest, autoRun)) return;
    var taken = state.aside = takeQueue();
    var text = (taken.text.trim() + '\n\n' + ASIDE_NOTE).trim();
    sendFromDesktop(text, taken.files, function (reply) {
      state.aside = null;
      if (reply.ok) state.asideAt = Date.now();
      else {
        // It goes along with the result instead.
        step.noAside = true;
        restoreQueue(taken);
        var box = findInput();
        if (box && inputHolds(box, text)) applyInputValue(box, '');
      }
      reportTabState(true);
    });
    reportTabState(true);
  }
  function flushQueueIfIdle() {
    if (state.foreign) return;
    sendAside();
    if (state.aside) return;
    if (!hasQueue() || !state.config.mirror) { queueIdleTicks = 0; return; }
    queueIdleTicks = automationIdle() ? queueIdleTicks + 1 : 0;
    if (queueIdleTicks < 2) return; // idle for two checks in a row
    queueIdleTicks = 0;
    var taken = takeQueue();
    sendFromDesktop(taken.text, taken.files, function (reply) {
      if (!reply.ok) {
        restoreQueue(taken);
        quietRuntime({ type: 'awt:notice', level: 'warn', text: 'Your queued message was not sent: ' + (reply.message || ai() + ' did not take it.') });
      }
      reportTabState(true);
    });
    reportTabState(true);
  }

  // Click Send, then make sure Gemini took the message: the box empties, a
  // new message appears, or Gemini starts answering. Gemini sometimes ignores
  // a click that lands just as an upload finishes, so click again (up to five
  // times, about two seconds apart). Calls back with true once it is sent.
  function pressSend(composer, input, config, callback) {
    var userSelector = (state.config.mirror && state.config.mirror.user) || 'user-query';
    var before = document.querySelectorAll(userSelector).length;
    var files = config.attachment ? composer.querySelectorAll(config.attachment).length : 0;
    var clicks = 0;
    state.replyBefore = lastReplyKey();
    noteOwn(readInput(input));
    // Gemini empties the text box the moment it sends, so a cleared box means
    // sent (attachment previews can linger a moment). Files leaving the box
    // mean sent too: clicking again would send the text on its own. Never
    // click twice for a message that already went.
    function taken() {
      if (composer.querySelector(config.busy)) return true;
      if (document.querySelectorAll(userSelector).length > before) return true;
      if (files && !composer.querySelectorAll(config.attachment).length) return true;
      return !readInput(input).trim();
    }
    function click() {
      clicks++;
      state.lastSentAt = Date.now();
      var button = composer.querySelector(config.sendButton);
      if (button && button.offsetParent !== null && !button.matches(':disabled, [aria-disabled="true"]')) button.click();
      var checks = 0;
      (function check() {
        if (taken()) { callback(true); return; }
        if (++checks < 8) { later(check, 250); return; }
        if (clicks < 5) click();
        else callback(false);
      })();
    }
    click();
  }

  var resultFileCount = 0;

  // The sandbox refused a command: this goes first in the message the AI gets.
  function sandboxNote(rec) {
    return 'Not allowed: the sandbox is on' + (rec.sandboxRoot ? ', so you may only write inside ' + rec.sandboxRoot + ' and the temp folder' : '') +
      '. ' + (rec.reason ? 'Your command was refused because ' + rec.reason + '. ' : '') + 'Nothing ran.';
  }

  function resultSummary(rec, attached, failed) {
    if (rec.toolFormat) return toolFormatNote(rec) + ' Details are in ' + attached[0] + '.';
    if (rec.multiple) {
      return multipleNote(rec) + ' Send the step again as a single shell block. Details are in ' + attached[0] + '.';
    }
    if (rec.sandbox) {
      return sandboxNote(rec) + ' Details are in ' + attached[0] + '. Work inside that folder, or ask me to turn off the sandbox.';
    }
    var status = rec.invalid ? 'not executed' : rec.timedOut ? 'timed out' : rec.exitCode === 0 ? 'success' : 'failed';
    if (rec.background) status = 'background app ' + rec.background.id + ' ' + rec.background.how;
    var text = 'LLM2Shell result attached as ' + attached[0] + ' (' + status +
      (rec.exitCode != null && !rec.invalid ? ', exit code ' + rec.exitCode : '') + ')';
    if (attached.length === 1 && !(failed && failed.length)) return text + '. Read the file and continue.';
    if (attached.length > 1) text += ', with ' + attached.slice(1).join(', ');
    text += '.';
    if (failed && failed.length) text += ' These files could not be attached: ' + failed.join(', ') + '.';
    return text + ' Read the files and continue.';
  }

  function notAttachedNote(extras) {
    if (!extras.length) return '';
    return '\n\n_These files could not be attached: ' +
      extras.map(function (file) { return file.name; }).join(', ') + '._';
  }

  function base64Bytes(data) {
    var binary = window.atob(String(data || ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // The Markdown report first, then the files a tool returned.
  function resultFiles(rec) {
    var files = [new window.File([autoOutputFor(rec, { stdout: 100000, stderr: 20000 })],
      'llm2shell-result-' + (++resultFileCount) + '.md', { type: 'text/markdown' })];
    (rec.attachments || []).forEach(function (item) {
      try {
        files.push(new window.File([base64Bytes(item.data)], item.name, { type: item.type || 'application/octet-stream' }));
      } catch (e) {
        appendOut('[LLM2Shell] Could not read the attachment ' + item.name + '.\n', 'stderr');
      }
    });
    return files;
  }

  // Hand Gemini each File the way a paste or drag-and-drop would, one at a
  // time, waiting for its attachment preview before the next. Calls back with
  // (attachedNames, failedNames, aborted). A rejected first file (the report)
  // stops the rest; `aborted` means the composer changed under us.
  function attachFiles(files, composer, input, config, callback) {
    var dropzone = (config.dropzone && composer.closest(config.dropzone)) || composer;
    var attached = [];
    var failed = [];
    var fileIndex = 0;

    function names(list) {
      return list.map(function (file) { return file.name; });
    }

    function nextFile() {
      if (fileIndex >= files.length) { callback(attached, failed, false); return; }
      var file = files[fileIndex++];
      attachOne(file, attached.length + 1, function (outcome) {
        if (outcome === 'aborted') { callback(attached, failed.concat(names(files.slice(fileIndex - 1))), true); return; }
        if (outcome === 'attached') {
          attached.push(file.name);
        } else {
          failed.push(file.name);
          if (!attached.length) { callback(attached, failed.concat(names(files.slice(fileIndex))), false); return; }
        }
        nextFile();
      });
    }

    function attachOne(file, expected, done) {
      function transfer() {
        var data = new window.DataTransfer();
        data.items.add(file);
        return data;
      }
      function fire(target, type, Ctor, key) {
        var data = transfer();
        var init = { bubbles: true, cancelable: true };
        init[key] = data;
        var event;
        try { event = new Ctor(type, init); } catch (e) { event = new Event(type, init); }
        if (event[key] !== data) Object.defineProperty(event, key, { value: data });
        target.dispatchEvent(event);
      }
      // Paste is what Gemini accepts today (checked on gemini.google.com,
      // December 2026). The drop is a fallback in case that changes.
      var attempts = [
        function () {
          input.focus();
          fire(input, 'paste', window.ClipboardEvent || Event, 'clipboardData');
        },
        function () {
          var Drag = window.DragEvent || Event;
          fire(input, 'dragenter', Drag, 'dataTransfer');
          fire(input, 'dragover', Drag, 'dataTransfer');
          fire(input, 'drop', Drag, 'dataTransfer');
          dropzone.dispatchEvent(new Event('dragleave', { bubbles: true }));
        }
      ];
      // A site's own file picker input, given the file as if it were chosen
      // there. Claude ignores a pasted file while its tab is in the
      // background (checked on claude.ai, December 2026), but takes this.
      var picker = config.fileInput && (composer.querySelector(config.fileInput) || document.querySelector(config.fileInput));
      if (picker) {
        attempts.unshift(function () {
          try { picker.files = transfer().files; } catch (e) { return false; } // not taken: try the next way
          picker.dispatchEvent(new Event('input', { bubbles: true }));
          picker.dispatchEvent(new Event('change', { bubbles: true }));
        });
      }
      // In a background tab Gemini's own timers are throttled, so its preview
      // can take many seconds. Wait for the first way (about two minutes)
      // instead of trying another too, which could attach the file twice.
      var hidden = tabHidden();
      var maxPolls = hidden ? 600 : 20;

      var index = 0;
      function next() {
        if (index >= attempts.length) { done('rejected'); return; }
        if (attempts[index++]() === false) { next(); return; }
        var polls = 0;
        (function check() {
          var count = composer.querySelectorAll(config.attachment).length;
          if (count === expected) { done('attached'); return; }
          if (count > expected || count < expected - 1 || readInput(input).trim()) { done('aborted'); return; }
          if (++polls < maxPolls) later(check, 200);
          else if (hidden) done('rejected');
          else next();
        })();
      }
      next();
    }

    nextFile();
  }

  // folderScope and unrestricted are mutually exclusive: at most one
  // automation mode is active in a chat.
  // ------------------------------------------------- Agentic, saved per chat
  // Agentic mode is saved for each chat's address, so it stays on when the
  // page reloads (an extension update, Reload in the app) and when you come
  // back to the chat. Turning it off forgets it; moving to another chat
  // does not.
  var AGENTIC_KEY = 'agenticChats';
  var AGENTIC_KEEP = 200;
  function chatKey(url) {
    try {
      var u = new URL(url || window.location.href);
      var p = u.pathname.replace(/\/+$/, '');
      // Gemini /app/<id>, ChatGPT /c/<id>, Claude /chat/<id>, DeepSeek /a/chat/s/<id>.
      if (!/\/(app|c|chat|s)\/[^/]+$/.test(p) || /\/local-[^/]*$/.test(p)) return '';
      return u.origin + p;
    } catch (e) {
      return '';
    }
  }
  function savedAgentic(done) {
    try {
      chrome.storage.local.get([AGENTIC_KEY], function (r) { done((r && r[AGENTIC_KEY]) || {}); });
    } catch (e) {
      done({});
    }
  }
  function rememberAgentic(on, url) {
    var key = chatKey(url);
    if (!key) return;
    savedAgentic(function (chats) {
      if (on) chats[key] = Date.now();
      else if (chats[key]) delete chats[key];
      else return;
      var keys = Object.keys(chats);
      if (keys.length > AGENTIC_KEEP) {
        keys.sort(function (a, b) { return chats[a] - chats[b]; });
        keys.slice(0, keys.length - AGENTIC_KEEP).forEach(function (k) { delete chats[k]; });
      }
      var next = {};
      next[AGENTIC_KEY] = chats;
      try { chrome.storage.local.set(next); } catch (e) { /* not an extension */ }
    });
  }

  // Turn Agentic back on for a chat that had it, once the page has finished
  // drawing its earlier replies (so none of them runs again).
  var agenticRestore = { timer: null, key: '' };
  function scheduleAgenticRestore() {
    clearTimeout(agenticRestore.timer);
    var key = chatKey();
    agenticRestore.key = key;
    if (!key || !state.config.autoRun) return;
    savedAgentic(function (chats) {
      if (!chats[key] || agenticRestore.key !== key) return;
      var started = Date.now();
      var lastCount = -1;
      function step() {
        if (chatKey() !== key || (state.autoRun && state.autoRun.unrestricted)) return;
        var count = document.querySelectorAll(state.config.autoRun.response).length;
        var settling = Date.now() - started < 2500 || count !== lastCount || busyButton();
        lastCount = count;
        if (settling && Date.now() - started < 30000) { agenticRestore.timer = setTimeout(step, 700); return; }
        setAgenticFromDesktop(true, function (reply) {
          if (reply && reply.ok) { agenticRestore.key = ''; reportTabState(true); }
          // Not connected yet: try again when the bridge connects.
        }, 'restore');
      }
      agenticRestore.timer = setTimeout(step, 700);
    });
  }

  function setAutoRun(enabled, folderScope, unrestricted, keepSaved) {
    var before = state.autoRun;
    if (before && before.unrestricted && !keepSaved && !(enabled && unrestricted)) rememberAgentic(false, before.url);
    if (state.autoRun) clearInterval(state.autoRun.timer);
    state.autoRun = null;
    if (enabled) {
      var limit = unrestricted ? AUTO_RUN_ANY_LIMIT : AUTO_RUN_LIMIT;
      state.autoRun = {
        url: window.location.href,
        folderScope: folderScope || null,
        unrestricted: !folderScope && unrestricted === true,
        seen: new WeakSet(document.querySelectorAll(state.config.autoRun.response)),
        // An existing chat whose replies the page has not drawn yet: they are
        // old, and must not run when they show up (see markOldReplies).
        undrawn: Boolean(chatKey()) && !latestGeminiResponse() && !(historyMode() && stored.turns),
        since: Date.now(),
        candidate: null,
        pending: null,
        limit: limit,
        remaining: limit,
        timer: setInterval(checkForAutomaticCommand, 350)
      };
      if (state.autoRun.unrestricted) rememberAgentic(true, state.autoRun.url);
    }
    var active = state.autoRun;
    state.panel.querySelector('[data-awt="autorun"]')?.setAttribute('aria-pressed', String(isReadOnlyAutoRun(active)));
    state.panel.querySelector('[data-awt="autorunany"]')?.setAttribute('aria-pressed', String(Boolean(active?.unrestricted)));
    state.panel.querySelector('[data-awt="folderwrites"]')?.setAttribute('aria-pressed', String(Boolean(active?.folderScope)));
    reportTabState();
    updateTicks();
  }

  function isReadOnlyAutoRun(autoRun) {
    return Boolean(autoRun && !autoRun.folderScope && !autoRun.unrestricted);
  }

  function toggleAutoRunAny(button) {
    if (state.autoRun?.unrestricted) {
      setAutoRun(false);
      return;
    }
    var url = window.location.href;
    var previous = state.autoRun;
    button.disabled = true;
    sendRuntime({ type: 'awt:status', waitForBridge: true }, function (reply) {
      button.disabled = false;
      if (!sameChat(url, window.location.href) || state.autoRun !== previous) return;
      if (!reply || !reply.connected) {
        setConnected(false);
        appendOut('[LLM2Shell] Agentic mode needs the local bridge. Start it and try again.\n', 'stderr');
        return;
      }
      setConnected(true);
      state.allowAnyCommand = reply.allowAnyCommand === true;
      if (!state.allowAnyCommand) {
        appendOut(
          '[LLM2Shell] The bridge does not allow Agentic mode. Restart it with `npm run start:agentic`, then try again.\n',
          'stderr'
        );
        return;
      }
      var confirmed = window.confirm(
        'Agentic mode runs the first shell block in each new ' + ai() + ' reply on this computer ' +
          'without asking, with no command limit, until you turn it off. That includes commands that ' +
          'delete files, install software, or send data off this machine. ' + ai() + ' can also take ' +
          'screenshots, attach your files to the chat, and call your MCP tools.\n\n' +
          'Text ' + ai() + ' reads from web pages or files can steer what it writes. Turn this on only ' +
          'in a chat you are watching.\n\n' +
          'Safety net: commands that would change Windows system folders (such as System32), installed ' +
          'programs, machine-wide registry, disks, boot or security settings, accounts or services, need ' +
          'administrator rights, or delete a whole drive are held instead of run. Reading and scanning ' +
          'anything still runs. The panel says why; press Run on the block to run one yourself.\n\nTurn on Agentic mode?'
      );
      if (!confirmed || !sameChat(url, window.location.href) || state.autoRun !== previous) return;
      setAutoRun(true, null, true);
      // The agent prompt promises that results come back on their own.
      if (state.config.autoSend && !state.autoSend) setAutoSend(true);
      appendOut(
        '[LLM2Shell] Agentic mode and Auto-send output are on for this chat. ' +
          'Click Prompt and send it so ' + ai() + ' knows it is working as a local agent.\n',
        'stderr'
      );
    });
  }

  function toggleFolderWrites(button) {
    if (state.autoRun?.folderScope) {
      setAutoRun(false);
      return;
    }
    var url = window.location.href;
    var previous = state.autoRun;
    button.disabled = true;
    sendRuntime({ type: 'awt:folder.status' }, function (reply) {
      button.disabled = false;
      if (!sameChat(url, window.location.href) || state.autoRun !== previous) return;
      if (!reply?.scope) {
        appendOut('[LLM2Shell] ' + (reply?.message || 'Select a folder in the LLM2Shell extension options first.') + '\n', 'stderr');
        return;
      }
      setAutoRun(true, reply.scope);
      appendOut('[LLM2Shell] Folder writes is on. Click Prompt for the file request format.\n', 'stdout');
    });
  }

  // The replies of an existing chat appeared after Agentic came on. Only one
  // that follows a message sent since then is new.
  function markOldReplies(autoRun) {
    autoRun.undrawn = false;
    var mirror = state.config.mirror;
    var users = mirror ? document.querySelectorAll(mirror.user) : [];
    var asked = state.lastSentAt > autoRun.since ? users[users.length - 1] : null;
    var replies = Array.from(document.querySelectorAll(state.config.autoRun.response));
    if (historyMode()) replies.push(latestGeminiResponse());
    replies.forEach(function (reply) {
      if (asked && asked.isConnected && (asked.compareDocumentPosition(reply) & 4)) return; // it follows the message
      autoRun.seen.add(reply);
      var key = responseKey(reply);
      if (key) (autoRun.seenKeys || (autoRun.seenKeys = new Set())).add(key);
    });
  }

  // The browser can drop the extension's answer to this page, and a step would
  // wait for it forever. Asking whether the bridge is ready changes nothing, so
  // that is simply done again. A command that was already handed over may have
  // run: it is never sent twice, and the AI is told to check.
  var ASK_MS = 10000;
  var HANDOVER_MS = 20000;
  function readAgain(autoRun, response) {
    autoRun.pending = null;
    autoRun.seen.delete(response);
    var key = responseKey(response);
    if (key && autoRun.seenKeys) autoRun.seenKeys.delete(key);
  }
  function checkLostStep() {
    var autoRun = state.autoRun;
    var step = autoRun && autoRun.pending;
    if (!step || step.reqId) return;
    if (step.askedAt && Date.now() - step.askedAt > ASK_MS) {
      readAgain(autoRun, step.response);
      appendOut('[LLM2Shell] The extension did not answer, so ' + automationLabel(autoRun) + ' tries this step again.\n', 'stdout');
    } else if (step.sentAt && Date.now() - step.sentAt > HANDOVER_MS) {
      autoRun.pending = null;
      var autoSend = state.autoSend;
      if (autoSend && autoSend.pending && autoSend.pending === step.send) autoSend.pending = null;
      deliver({ reqId: 'lost_' + step.sentAt, command: step.command, exitCode: null, stdout: '',
        stderr: 'WebLLM lost track of this step, so its result is not known. It may have run: check what it did, then carry on.' });
    }
  }

  // DeepSeek's page can still be drawing a reply after the answer has ended,
  // so a long command would be read cut off in the middle. Its own data has
  // the whole reply: nothing runs until the page shows as much. If the page
  // stays behind, the reply is read from that data instead.
  var DRAW_MS = 10000;
  function stillDrawing(autoRun, response, replyKey) {
    if (!state.config.history || !stored.turns || stored.failed || historyMode() || response.dataset.awtKey) return false;
    var wait = autoRun.drawing;
    if (!wait || wait.key !== replyKey) wait = autoRun.drawing = { key: replyKey, at: Date.now() };
    var late = Date.now() - wait.at > DRAW_MS;
    var last = stored.turns[stored.turns.length - 1];
    var known = last && !last.user && last.done && chatIdFromUrl() + ':' + last.key === replyKey;
    if (!known) { // its data does not have this reply yet
      if (Date.now() - stored.at > 1000) stored.at = 0;
      return !late;
    }
    var squash = function (t) { return String(t).replace(/\s+/g, ''); };
    var pres = Array.from(response.querySelectorAll('pre'));
    var whole = squash(last.markdown);
    var cut = (last.markdown.match(/```[^\n`]*\n[\s\S]*?```/g) || []).length > pres.length || pres.some(function (pre) {
      var code = squash(blockText(pre));
      var at = code ? whole.lastIndexOf(code) : -1;
      var after = whole.slice(at + code.length);
      return at !== -1 && after && !/^(```|~~~)/.test(after);
    });
    if (cut && late) { state.readStored = replyKey; return true; }
    return cut;
  }

  function checkForAutomaticCommand() {
    resetModesForNavigation();
    noteReplyEnd();
    checkLoop();
    checkFailedSend();
    checkUnanswered();
    checkLostStep();
    var autoRun = state.autoRun;
    if (!autoRun || autoRun.pending) return;

    var composer = activeComposer();
    if (!composer || composer.querySelector(state.config.autoSend.busy)) {
      autoRun.candidate = null;
      return;
    }
    var response = latestGeminiResponse();
    if (response && autoRun.undrawn) markOldReplies(autoRun);
    if (!response || autoRun.seen.has(response) || loopHeld(response)) return;
    var replyKey = responseKey(response);
    if (replyKey && autoRun.seenKeys && autoRun.seenKeys.has(replyKey)) { autoRun.seen.add(response); return; }
    // Only the answer to a message from this PC runs.
    if (!answersOwn(response, replyKey)) { autoRun.candidate = null; return; }

    if (autoRun.unrestricted && stillDrawing(autoRun, response, replyKey)) { autoRun.candidate = null; return; }

    // Agentic runs one shell block per reply. A reply with more runs none of
    // them, and the AI is told why, once the reply has settled.
    if (autoRun.unrestricted) {
      var count = runnableBlockCount(response);
      if (count > 1) {
        var sig = count + ':' + (response.textContent || '').length;
        var seen = autoRun.candidate;
        if (!seen || seen.response !== response || seen.command !== sig || seen.lang !== 'multiple') {
          autoRun.candidate = { response: response, command: sig, lang: 'multiple' };
          return;
        }
        autoRun.seen.add(response);
        autoRun.candidate = null;
        refuseMultipleBlocks(count);
        return;
      }
    }

    var block = firstAutomationBlock(response, autoRun);
    if (!block) {
      if (autoRun.unrestricted) checkToolFormat(autoRun, response, replyKey);
      return;
    }
    var pre = block.pre;
    var lang = block.lang;
    var command = blockText(pre);
    var candidate = autoRun.candidate;
    if (!candidate || candidate.response !== response || candidate.command !== command || candidate.lang !== lang) {
      autoRun.candidate = { response: response, command: command, lang: lang };
      return;
    }

    autoRun.seen.add(response);
    if (replyKey) (autoRun.seenKeys = autoRun.seenKeys || new Set()).add(replyKey);
    autoRun.candidate = null;
    if (autoRun.folderScope) {
      prepareAutomaticCommand(autoRun, response, pre, command, lang, block.request);
      return;
    }
    if (autoRun.unrestricted) {
      prepareAutomaticCommand(autoRun, response, pre, command, lang);
      return;
    }
    if (!window.LLM2ShellAutoCommand(command)) {
      appendOut('[LLM2Shell] Auto-run skipped the first shell block because its command requires manual Run.\n', 'stdout');
      return;
    }
    if (state.sessions.some(function (session) { return session.id === state.sessionId && session.type === 'ssh'; })) {
      appendOut('[LLM2Shell] Auto-run skipped. Select a local session to run automatically.\n', 'stdout');
      return;
    }
    prepareAutomaticCommand(autoRun, response, pre, command, lang);
  }

  // The site's own number for a reply, when it has one: the same reply read
  // from the page or from stored history has the same number.
  function responseKey(response) {
    if (response.dataset && response.dataset.awtKey) return chatIdFromUrl() + ':' + response.dataset.awtKey;
    var attr = state.config.mirror && state.config.mirror.key;
    var item = attr && response.closest && response.closest('[' + attr + ']');
    var value = item && item.getAttribute(attr);
    return value && !/^-/.test(value) ? chatIdFromUrl() + ':' + value : '';
  }

  function latestGeminiResponse() {
    if (historyMode()) return storedReply();
    var responses = document.querySelectorAll(state.config.autoRun.response);
    var drawn = responses[responses.length - 1];
    // The page never finished drawing this one: read the site's own copy.
    if (state.readStored && drawn && responseKey(drawn) === state.readStored) return storedReply() || drawn;
    return drawn;
  }

  function firstAutomationBlock(response, autoRun) {
    var folderScope = autoRun.folderScope;
    for (var pre of response.querySelectorAll('pre')) {
      var lang = normLang(detectLang(pre, pre.querySelector('code')));
      if (autoRun.unrestricted) {
        // Only blocks tagged as a runnable shell. Transcript tags such as
        // `console` mix prompts with output and are left for manual Run.
        if (AUTO_RUN_ANY_LANGS.indexOf(lang) !== -1) return { pre: pre, lang: lang };
      } else if (folderScope && lang === 'json') {
        try {
          var request = JSON.parse(blockText(pre));
          if (request?.action === 'write_file') return { pre: pre, lang: lang, request: request };
        } catch (error) {
          // Gemini may include ordinary JSON examples, or an unfinished block.
        }
      } else if (!folderScope && ['bash', 'sh', 'zsh', 'shell'].includes(lang)) {
        return { pre: pre, lang: lang };
      }
    }
    return null;
  }

  function runnableBlockCount(response) {
    var count = 0;
    response.querySelectorAll('pre').forEach(function (pre) {
      if (AUTO_RUN_ANY_LANGS.indexOf(normLang(detectLang(pre, pre.querySelector('code')))) !== -1) count++;
    });
    return count;
  }

  // An app the AI started with `llm2shell start` stopped. Its output goes
  // back as a result once nothing else is on its way and the AI is idle.
  function deliverBackgroundDone(p) {
    var app = p.app || {};
    var how = p.stoppedByUser ? 'was stopped by the user' : 'exited';
    appendOut('[LLM2Shell] Background app ' + app.id + ' (' + app.command + ') ' + how + ' after ' + duration(p.seconds) + ', exit code ' + p.exitCode + '.\n', 'stdout');
    if (!state.autoSend) return;
    state.held.push({
      reqId: 'bg_' + app.id + '_' + Date.now(), command: app.command, exitCode: p.exitCode,
      stdout: p.stdout || '', stderr: p.stderr || '', timedOut: false,
      background: { id: app.id, how: how, seconds: p.seconds }
    });
    flushHeld();
  }
  function duration(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    if (s < 60) return s + ' s';
    var m = Math.floor(s / 60);
    return m < 60 ? m + ' min ' + (s % 60) + ' s' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
  }

  function multipleNote(rec) {
    return 'Not executed: your reply had ' + rec.multiple + ' shell blocks, and WebLLM runs only one shell block per reply. ' +
      'None of them ran. This may have been unintentional, or you may have lost track of the WebLLM instructions.';
  }

  // ---------------------------------------------------------- loop guard
  // A reply can get stuck repeating the same text until the site cuts it
  // off. WebLLM stops it and asks again for the same message (the site's
  // regenerate), up to LOOP_TRIES times; nothing in a looping reply runs.
  var LOOP_TRIES = 2;
  // The same 12 to 300 characters eight times or more, ending near the end
  // of the reply (the site may cut the last one off midway).
  function loops(text) {
    var tail = String(text || '').slice(-4000);
    var re = /([\s\S]{12,300}?)\1{7,}/g;
    var m;
    while ((m = re.exec(tail))) {
      if (m.index + m[0].length < tail.length - m[1].length) continue;
      var chars = {};
      m[1].replace(/\s/g, '').split('').forEach(function (c) { chars[c] = true; });
      if (Object.keys(chars).length >= 3) return true; // not a ruler like ----
    }
    return false;
  }
  function loopHeld(response) {
    var g = state.loop;
    return Boolean(g && g.response === response && (g.step !== 'done' || g.text === (response.textContent || '')));
  }
  function loopNotice(text) {
    appendOut('[WebLLM] ' + text + '\n', 'stderr');
    quietRuntime({ type: 'awt:notice', level: 'info', text: text });
  }
  function checkLoop() {
    var cfg = state.config;
    if (!cfg.autoSend || !cfg.autoRun) return;
    var response = latestGeminiResponse();
    if (!response) return;
    var g = state.loop;
    var text = response.textContent || '';
    // One reply caught looping: stop it, then ask again once it has stopped.
    if (g && g.response === response && g.step !== 'done') {
      g.text = text;
      if (geminiBusy()) { if (g.step === 'stop') { var stop = busyButton(); if (stop) stop.click(); g.step = 'stopping'; } return; }
      g.step = 'done';
      if (g.tries > LOOP_TRIES) {
        loopNotice(ai() + '’s reply kept repeating itself, so WebLLM stopped it. Try rewording your message.');
        return;
      }
      var again = cfg.regenerate ? cfg.regenerate(response) : null;
      if (!again) {
        loopNotice(ai() + '’s reply started repeating itself, so WebLLM stopped it.');
        return;
      }
      // The new reply may reuse this one's place on the page: let it run.
      if (state.autoRun) {
        state.autoRun.seen.delete(response);
        var key = responseKey(response);
        if (key && state.autoRun.seenKeys) state.autoRun.seenKeys.delete(key);
        state.autoRun.candidate = null;
      }
      again.click();
      loopNotice(ai() + '’s reply started repeating itself, so WebLLM stopped it and asked again.');
      return;
    }
    var now = Date.now();
    if (now - (state.loopCheckedAt || 0) < 1000) return;
    state.loopCheckedAt = now;
    if (g && g.text === text) return;
    if (!loops(text)) return;
    // Tries count per message: the same reply place, asked again.
    var count = document.querySelectorAll(cfg.autoRun.response).length;
    var tries = g && g.count === count && g.chat === chatIdFromUrl() ? g.tries + 1 : 1;
    state.loop = { response: response, text: text, step: 'stop', tries: tries, count: count, chat: chatIdFromUrl() };
    checkLoop();
  }

  // ------------------------------------------------------ failed sends
  // DeepSeek sometimes does not take a message ("Validation failed") and
  // puts a retry button on it. WebLLM clicks it, a few seconds apart, up to
  // SEND_TRIES times for the same message.
  var SEND_TRIES = 3;
  function checkFailedSend() {
    var cfg = state.config;
    if (!cfg.retrySend || !cfg.mirror || geminiBusy() || humanCheck()) return;
    var turns = document.querySelectorAll(cfg.mirror.turn);
    var last = turns[turns.length - 1];
    var retry = last && last.matches(cfg.mirror.user) ? last.querySelector(cfg.retrySend) : null;
    var now = Date.now();
    if (last && !last.matches(cfg.mirror.user)) state.failedSend = null; // it was answered
    if (!retry) { // tries stay with the message, which may fail again
      if (last && last.matches(cfg.mirror.user)) checkRefusedSend(last, now);
      return;
    }
    // By its text: the page gives a message a new number each time it is sent.
    var body = (last.querySelector(cfg.mirror.userText) || last).textContent || '';
    var key = body.length + ':' + body.slice(0, 200);
    var f = state.failedSend;
    if (!f || f.key !== key) f = state.failedSend = { key: key, tries: 0, at: now };
    var why = (siteWords(last).match(/[^\n]*(failed|error|frequent)[^\n]*/i) || [''])[0].trim().slice(0, 120);
    // Sending again at once would only keep a rate limit going.
    var limited = /frequent/i.test(why);
    if (now - f.at < (limited ? 10000 * (f.tries + 1) : f.tries ? 5000 : 2000)) return; // let the page settle first
    if (f.tries >= (limited ? 6 : SEND_TRIES)) {
      if (!f.told) {
        f.told = true;
        loopNotice(ai() + ' still did not take your message' + (why ? ' (' + why + ')' : '') + '. Send it again in a moment.');
      }
      return;
    }
    f.tries++;
    f.at = now;
    retry.click();
    loopNotice(ai() + ' did not take your message' + (why ? ' (' + why + ')' : '') + ', so WebLLM sent it again.');
  }

  // The site's own words on a message of yours, without the message itself
  // (a result can say "failed").
  function siteWords(turn) {
    var about = turn.cloneNode(true);
    var all = state.config.answersAll;
    about.querySelectorAll(all ? all.message : state.config.mirror.userText).forEach(function (n) { n.remove(); });
    // Not the "2 / 3" between the versions of an edited message.
    return (about.textContent || '').replace(/\d+\s*\/\s*\d+/g, '').trim();
  }
  // DeepSeek can refuse a message for good, such as in a long chat left alone
  // for a week. It only says so on its page, so the app passes it on, once.
  function checkRefusedSend(turn, now) {
    if (!state.config.refusedSend) return;
    var words = siteWords(turn);
    if (!state.config.refusedSend.test(words)) { state.refusedSend = null; return; }
    if (state.refusedSend === words) return;
    state.refusedSend = words;
    if (state.outgoing) return; // checkUnanswered says so
    // Old news when the chat is only being opened.
    if (now - state.lastSentAt < 60000) loopNotice(ai() + ' did not take your message: ' + words.slice(0, 240));
  }

  // --------------------------------------------- where a message comes from
  // Whoever is signed in to your account in another browser can write in your
  // chats, and the AI would answer with commands for this PC. So WebLLM keeps,
  // for each chat, which messages were sent from here: by the app, the
  // terminal, or typed on this very page. Before a command runs, the site's own
  // copy of the chat is compared with that. One message from elsewhere stops
  // everything in the chat, because what it says can also work on later
  // answers: no command runs and nothing is sent until you say it was you.
  // What a chat already held when WebLLM first saw it is taken as it is.
  var ORIGINS_KEY = 'chatOrigins';
  var ORIGINS_KEEP = 300;
  var origins = { chat: null, ids: null, waiting: [], loading: false };
  var ownTexts = []; // sent from this page since it opened
  // Letters and digits only: a site can change spaces and signs.
  function squashed(text) { return String(text || '').normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '') || String(text || '').replace(/\s+/g, '') || '(only files)'; }
  function noteOwn(text) {
    if (!state.config.history) return;
    text = squashed(text);
    ownTexts = ownTexts.concat(text).slice(-60);
    followOrigins();
    origins.waiting = origins.waiting.concat(text).slice(-10);
    saveOrigins();
  }
  // Typed on the page: only a real key or click counts, which nobody can send
  // from another browser.
  function noteTyped(event) {
    if (!event.isTrusted || !state.config || !state.config.history || (event.type === 'keydown' && event.key !== 'Enter')) return;
    if (event.target && event.target.nodeType === 1 && insidePanel(event.target)) return;
    var composer = activeComposer();
    document.querySelectorAll('textarea').forEach(function (box) {
      var files = composer && composer.contains(box) && composer.querySelector(state.config.autoSend.attachment);
      if (!insidePanel(box) && (box.value.trim() || files) && origins.waiting.indexOf(squashed(box.value)) === -1) noteOwn(box.value);
    });
  }
  document.addEventListener('keydown', noteTyped, true);
  document.addEventListener('click', noteTyped, true);
  function saveOrigins() {
    var id = origins.chat;
    if (!origins.ids || !id || id === 'new') return;
    var mine = { at: Date.now(), ids: Object.keys(origins.ids), waiting: origins.waiting };
    try {
      chrome.storage.local.get([ORIGINS_KEY], function (r) {
        var all = (r && r[ORIGINS_KEY]) || {};
        all[id] = mine;
        var keys = Object.keys(all).sort(function (a, b) { return all[b].at - all[a].at; });
        keys.slice(ORIGINS_KEEP).forEach(function (k) { delete all[k]; });
        var next = {};
        next[ORIGINS_KEY] = all;
        chrome.storage.local.set(next);
      });
    } catch (e) { /* not an extension */ }
  }
  // The record of the chat this page shows now.
  function followOrigins() {
    var id = chatIdFromUrl();
    if (origins.chat === id) return;
    // A new chat got its address: its messages so far are those from here.
    var began = origins.chat === 'new' && origins.waiting.length ? origins.waiting : null;
    var own = origins = { chat: id, ids: id === 'new' ? {} : null, waiting: began || [], loading: false, began: Boolean(began) };
    state.foreign = null;
    if (id === 'new') return;
    own.loading = true;
    try {
      chrome.storage.local.get([ORIGINS_KEY], function (r) {
        var saved = ((r && r[ORIGINS_KEY]) || {})[id];
        own.loading = false;
        if (!saved) return;
        own.ids = {};
        (saved.ids || []).forEach(function (k) { own.ids[k] = 1; });
        own.waiting = (saved.waiting || []).concat(own.waiting).slice(-10);
      });
    } catch (e) { own.loading = false; }
  }
  // Compares the site's copy of the chat with the record.
  function checkOrigins() {
    if (!state.config.history) return;
    followOrigins();
    var id = origins.chat;
    if (id === 'new' || origins.loading || stored.chatId !== id || !stored.turns || stored.failed) return;
    var yours = stored.turns.filter(function (t) { return t.user; });
    if (!origins.ids) {
      origins.ids = {};
      // Not seen before. One that began here has only messages from here.
      var here = origins.began && yours[0] && origins.waiting.indexOf(squashed(yours[0].markdown)) !== -1;
      if (!here) yours.forEach(function (t) { if (origins.waiting.indexOf(squashed(t.markdown)) === -1) origins.ids[t.key] = 1; });
    }
    var before = Object.keys(origins.ids).length;
    var other = null;
    yours.forEach(function (t) {
      if (origins.ids[t.key]) return;
      var at = origins.waiting.indexOf(squashed(t.markdown));
      if (at === -1) { other = t; return; }
      origins.waiting.splice(at, 1);
      origins.ids[t.key] = 1;
    });
    if (Object.keys(origins.ids).length !== before || !origins.saved) { origins.saved = true; saveOrigins(); }
    if (other) blockForeign(other.markdown || (other.files || []).join(', '));
    else if (state.foreign && state.foreign.stored) state.foreign = null; // deleted, or another branch is shown
  }
  function blockForeign(text, unsure) {
    if (state.foreign) return;
    state.foreign = { chat: chatIdFromUrl(), text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'a message without text', stored: !unsure };
    if (state.autoRun) state.autoRun.candidate = null;
    appendOut('[WebLLM] ' + foreignText() + '\n', 'stderr');
    reportTabState(true);
  }
  function foreignText() {
    return 'A message in this chat was not sent from this PC: "' + state.foreign.text + '". WebLLM runs and sends nothing here until you say that it was you.';
  }
  // Is this reply the answer to a message from here? False also while that is
  // not known yet.
  function answersOwn(response, replyKey) {
    if (!state.config.history) return true;
    checkOrigins();
    if (state.foreign) return false;
    if (!stored.failed && chatIdFromUrl() !== 'new') {
      var list = stored.chatId === chatIdFromUrl() && stored.turns ? stored.turns : [];
      for (var i = list.length - 1; i > 0; i--) {
        if (chatIdFromUrl() + ':' + list[i].key !== replyKey) continue;
        for (var j = i - 1; j >= 0; j--) if (list[j].user) return Boolean(origins.ids && origins.ids[list[j].key]);
        return false;
      }
      // Its copy does not have the reply yet: it is asked again.
      var autoRun = state.autoRun;
      if (!autoRun.origin || autoRun.origin.response !== response) autoRun.origin = { response: response, at: Date.now() };
      if (Date.now() - autoRun.origin.at < DRAW_MS) { if (Date.now() - stored.at > 1000) stored.at = 0; refreshHistory(); return false; }
    }
    // The site gives no copy: the message above the reply on the page counts.
    var cfg = state.config.mirror;
    var asked = null;
    document.querySelectorAll(cfg.user).forEach(function (turn) { if (turn.compareDocumentPosition(response) & 4) asked = turn; });
    var text = asked ? (asked.querySelector(cfg.userText) || asked).textContent : '';
    if (asked && ownTexts.indexOf(squashed(text)) !== -1) return true;
    blockForeign(text, true);
    return false;
  }
  // It was you. What was answered so far does not run anymore; what follows does.
  function trustChat() {
    if (!state.foreign) return;
    var list = stored.chatId === chatIdFromUrl() && stored.turns ? stored.turns : [];
    origins.ids = origins.ids || {};
    list.forEach(function (t) { if (t.user) origins.ids[t.key] = 1; });
    state.foreign = null;
    saveOrigins();
    if (state.autoRun) { state.autoRun.candidate = null; markAllReplies(state.autoRun); }
    reportTabState(true);
  }
  function markAllReplies(autoRun) {
    var replies = Array.from(document.querySelectorAll(state.config.autoRun.response));
    if (historyMode()) replies.push(storedReply());
    autoRun.seenKeys = autoRun.seenKeys || new Set();
    replies.filter(Boolean).forEach(function (reply) {
      autoRun.seen.add(reply);
      var key = responseKey(reply);
      if (key) autoRun.seenKeys.add(key);
    });
  }

  // ------------------------------------------------ the AI's last word
  // Where the AI answers every message (config.answersAll), it always has the
  // last word. When a message WebLLM sent is still the last one and nothing is
  // being written, it did not arrive, whatever the page looks like. WebLLM
  // then sends it again: as it was when the site was only busy, and a result
  // the site refuses as text, then without its output. What still does not
  // arrive is shown as not sent, so no chat waits for an answer that never comes.
  var REFUSED_MS = 2000;  // the page says why: let it settle
  var LOST_MS = 20000;    // it says nothing: then its own data is asked
  var LOST_LONG_MS = 60000;
  var RESEND_TRIES = 2;
  function noteSent(message) {
    if (!state.config.answersAll) return;
    state.unsent = null;
    state.outgoing = Object.assign({ at: Date.now(), chat: chatIdFromUrl(), tries: 0, quiet: 0, checks: 0, reply: state.replyBefore }, message);
    if (message.recs) state.outgoing.tries = Math.max.apply(null, message.recs.map(function (r) { return r.tries || 0; }));
  }
  function checkUnanswered() {
    var out = state.outgoing;
    if (state.unsent && geminiBusy()) state.unsent = null; // a new try is being answered
    if (state.unsent && state.unsent.chat !== chatIdFromUrl()) state.unsent = null;
    if (!out) return;
    var now = Date.now();
    var id = chatIdFromUrl();
    if (out.chat === 'new') out.chat = id;
    if (out.chat !== id) { state.outgoing = null; return; } // you went to another chat
    if (out.again) {
      if (now < out.again || humanCheck()) return;
      out.again = 0;
      sendAgain(out);
      return;
    }
    if (geminiBusy() || humanCheck() || state.aside || (state.autoSend && state.autoSend.pending)) { out.quiet = 0; out.checks = 0; return; }
    var cfg = state.config;
    var turns = document.querySelectorAll(cfg.mirror.turn);
    var last = turns[turns.length - 1];
    var yours = last && last.matches(cfg.mirror.user) ? last : null;
    // A reply that was not there before: answered.
    if (last && !yours && (!out.reply || lastReplyKey() !== out.reply)) { state.outgoing = null; return; }
    if (!out.quiet) out.quiet = now;
    out.checks++;
    var quiet = out.checks > 3 ? now - out.quiet : 0; // a page that was asleep gets a moment
    if (yours && yours.querySelector(cfg.retrySend)) {
      // Its retry button is checkFailedSend's, until that has tried enough.
      if (state.failedSend && state.failedSend.told) notTaken(out, siteWords(yours), true);
      return;
    }
    var words = yours ? siteWords(yours) : '';
    if (/[^\W\d_]{3}/.test(words)) {
      // Still the message from before: the page may not show the new one yet.
      if (quiet < (yours === state.refusedTurn ? 4 * REFUSED_MS : REFUSED_MS)) return;
      state.refusedTurn = yours;
      notTaken(out, words);
      return;
    }
    if (quiet < LOST_MS) return;
    // Nothing on the page. Its data knows whether the message is there.
    if (cfg.history && id !== 'new') {
      if (stored.chatId !== id || stored.at < out.quiet + LOST_MS) { stored.at = 0; refreshHistory(); return; }
      var end = !stored.failed && stored.turns && stored.turns[stored.turns.length - 1];
      if (end && !end.user) {
        var mine = stored.turns.filter(function (t) { return t.user; }).pop();
        // Answered after all, or being answered: only the page is behind.
        if (!end.done || (mine && out.text && squashed(mine.markdown) === squashed(out.text))) {
          if (end.done) state.outgoing = null;
          return;
        }
      } else if (quiet < LOST_LONG_MS) return; // it has the message: it may still answer
    } else if (quiet < LOST_LONG_MS) return;
    notTaken(out, '');
  }
  function lastReplyKey() {
    var cfg = state.config.mirror;
    if (!cfg || !cfg.key) return '';
    var turns = document.querySelectorAll(cfg.turn);
    for (var i = turns.length - 1; i >= 0; i--) if (!turns[i].matches(cfg.user)) return turns[i].getAttribute(cfg.key) || '';
    return '';
  }
  function notTaken(out, words, tried) {
    var why = words.replace(/\s+/g, ' ').slice(0, 160).replace(/[.\s]+$/, '');
    var said = why ? ' (' + why + ')' : '';
    var what = out.recs ? 'the result' : 'your message';
    var cfg = state.config;
    out.quiet = 0;
    out.checks = 0;
    out.why = why;
    // Said about the message itself, so the same once more would not help.
    var refused = /violat|terms|polic|sensitive|invalid|too long|unsupported|not support|unavailable with|file limit|content/i.test(why);
    var final = (cfg.refusedSend && cfg.refusedSend.test(why)) || /limit reached|suspended|quota/i.test(why);
    if (!final && !refused && !tried && out.tries < RESEND_TRIES) {
      out.tries++;
      out.again = Date.now() + (why ? 10000 * out.tries : 0);
      loopNotice(ai() + ' did not take ' + what + said + ', so WebLLM sends it again' + (why ? ' in ' + 10 * out.tries + ' seconds' : '') + '.');
    } else if (!final && out.recs && state.autoSend && !out.recs.every(function (r) { return r.as === 'note'; })) {
      // The output itself, or its file, is what the site refuses.
      var as = out.files ? 'text' : 'note';
      out.recs.forEach(function (r) { r.as = r.as === 'text' ? 'note' : as; r.refused = why; r.tries = 0; });
      out.tries = 0;
      out.again = Date.now();
      out.dropFiles = true;
      loopNotice(ai() + ' did not take the result' + said + ', so WebLLM sends it ' + (out.recs[0].as === 'text' ? 'as text.' : 'without the output.'));
    } else {
      state.outgoing = null;
      state.unsent = { chat: chatIdFromUrl(), why: ai() + ' did not take ' + what + said + '. It is not answered.' };
    }
    reportTabState(true);
  }
  function sendAgain(out) {
    if (out.recs) {
      state.outgoing = null;
      out.recs.forEach(function (r) { r.tries = out.tries; });
      if (out.queued) restoreQueue({ text: out.queued.text, files: out.dropFiles ? [] : out.queued.files });
      state.held = out.recs.concat(state.held);
      state.heldSince = state.heldSince || Date.now();
      saveHeld();
      flushHeld();
      return;
    }
    out.at = Date.now();
    sendFromDesktop(out.text, out.list, function (reply) {
      if (reply.ok) return;
      state.outgoing = null;
      state.unsent = { chat: chatIdFromUrl(), why: ai() + ' did not take your message. ' + (reply.message || '') };
      reportTabState(true);
    }, 1, 0, out.tries);
  }
  // A result whose output the site does not take: the AI goes on without it.
  function refusedNote(rec) {
    return '### LLM2Shell result\n\n**Status:** ' + (rec.timedOut ? 'timed out' : rec.exitCode === 0 ? 'success' : 'failed') +
      (rec.exitCode != null ? ' · **Exit code:** ' + rec.exitCode : '') + '\n\nThe command ran, but this site refused the message with its output' +
      (rec.refused ? ' ("' + rec.refused + '")' : '') + ', so the output is not here. Do not print the same again. ' +
      'If you need it, look at a small part of it, count or filter the lines, or do the step another way.';
  }
  function whoseTurn() {
    if (state.foreign || state.unsent || humanCheck()) return 'you';
    if (geminiBusy()) return 'ai';
    var autoRun = state.autoRun;
    if (state.held.length || state.draft || state.aside || (state.outgoing && state.outgoing.again) ||
        (state.autoSend && state.autoSend.pending) || (autoRun && (autoRun.pending || autoRun.candidate))) return 'app';
    return state.outgoing ? 'ai' : '';
  }

  // Some models (DeepSeek) sometimes write their own built-in tool-call
  // markup instead of a shell block. Nothing runs; once the reply has
  // settled, the AI is told to send the step as a shell block.
  function toolFormatName(response) {
    var text = response.textContent || '';
    if (!/DSML|<\s*\/?\s*(?:function_calls|tool_calls?)\b/i.test(text)) return null;
    if (!/invoke\s+name\s*=|function_calls|tool_calls?\b/i.test(text)) return null;
    var name = /invoke\s+name\s*=\s*["']([\w.-]+)/i.exec(text);
    return name ? name[1] : 'tool call';
  }
  function checkToolFormat(autoRun, response, replyKey) {
    var name = toolFormatName(response);
    if (!name) return;
    var sig = (response.textContent || '').length;
    var seen = autoRun.candidate;
    if (!seen || seen.response !== response || seen.command !== sig || seen.lang !== 'toolformat') {
      autoRun.candidate = { response: response, command: sig, lang: 'toolformat' };
      return;
    }
    autoRun.seen.add(response);
    if (replyKey) (autoRun.seenKeys = autoRun.seenKeys || new Set()).add(replyKey);
    autoRun.candidate = null;
    var text = 'Agentic mode did not run this reply: it used a built-in tool call instead of a shell block. ' + ai() + ' was told.';
    appendOut('[LLM2Shell] ' + text + '\n', 'stderr');
    quietRuntime({ type: 'awt:notice', level: 'info', text: text });
    deliver({ reqId: 'toolformat_' + Date.now(), toolFormat: name, exitCode: null, stdout: '', stderr: '' });
  }
  function toolFormatNote(rec) {
    var tool = /^llm2shell[_-]/i.test(rec.toolFormat) ? '`llm2shell ' + rec.toolFormat.replace(/^llm2shell[_-]/i, '').replace(/_/g, '-') + ' ...`' : 'the command';
    return 'Not executed: your reply used a built-in tool call (' + rec.toolFormat + '), which WebLLM cannot run. ' +
      'WebLLM runs only a fenced shell code block. Send the step again as one shell block with ' + tool + ' in it.';
  }

  function refuseMultipleBlocks(count) {
    var text = 'Agentic mode did not run this reply: it has ' + count + ' shell blocks and only one is accepted. ' + ai() + ' was told.';
    appendOut('[LLM2Shell] ' + text + '\n', 'stderr');
    quietRuntime({ type: 'awt:notice', level: 'info', text: text });
    deliver({ reqId: 'multiple_' + Date.now(), multiple: count, exitCode: null, stdout: '', stderr: '' });
  }

  function prepareAutomaticCommand(autoRun, response, pre, command, lang, fileRequest) {
    var pending = { reqId: null, askedAt: Date.now(), response: response };
    autoRun.pending = pending;
    sendRuntime({ type: 'awt:status', waitForBridge: true }, function (reply) {
      resetModesForNavigation();
      if (state.autoRun !== autoRun || autoRun.pending !== pending) return;
      pending.askedAt = 0;
      if (!reply || !reply.connected) {
        setConnected(false);
        setAutoRun(false);
        appendOut('[LLM2Shell] ' + automationLabel(autoRun) + ' paused because the local bridge could not reconnect.\n', 'stderr');
        return;
      }
      setConnected(true);
      var composer = activeComposer();
      var currentBlock = firstAutomationBlock(response, autoRun);
      if (!composer || composer.querySelector(state.config.autoSend.busy) ||
          latestGeminiResponse() !== response || !currentBlock ||
          currentBlock.pre !== pre || currentBlock.lang !== lang || blockText(pre) !== command) {
        readAgain(autoRun, response); // it may have finished only now
        appendOut('[LLM2Shell] The ' + ai() + ' reply changed while connecting, so ' + automationLabel(autoRun) + ' reads it again.\n', 'stdout');
        return;
      }
      autoRun.remaining--;
      if (autoRun.folderScope) applyFolderWrite(autoRun, fileRequest);
      else runCommand(command, lang, true, autoRun);
    });
  }

  function applyFolderWrite(autoRun, request) {
    sendRuntime({ type: 'awt:folder.write', scope: autoRun.folderScope, request: request }, function (reply) {
      if (state.autoRun !== autoRun) return;
      if (reply?.ok) appendOut('[LLM2Shell] Wrote ' + request.path + '.\n', 'stdout');
      else appendOut('[LLM2Shell] ' + (reply?.message || 'The file write was not acknowledged.') + '\n', 'stderr');
      if (reply?.stale) setAutoRun(false);
      else completeAutomationStep(autoRun);
    });
  }

  function automationLabel(autoRun) {
    if (autoRun.folderScope) return 'Folder writes';
    return autoRun.unrestricted ? 'Agentic mode' : 'Auto-run';
  }

  function finishAutomaticCommand(reqId) {
    var autoRun = state.autoRun;
    if (!reqId || !autoRun || !autoRun.pending || autoRun.pending.reqId !== reqId) return;
    completeAutomationStep(autoRun);
  }

  function completeAutomationStep(autoRun) {
    autoRun.pending = null;
    if (autoRun.remaining === 0) {
      setAutoRun(false);
      appendOut('[LLM2Shell] ' + automationLabel(autoRun) + ' stopped after ' + autoRun.limit +
        ' requests. Turn it on again to continue.\n', 'stdout');
    }
  }

  // ------------------------------------------------------------- insert mode
  function setInsertMode(mode, persist) {
    state.insertMode = mode === 'replace' ? 'replace' : 'append';
    if (state.panel) {
      var sel = state.panel.querySelector('.awt-mode');
      if (sel && sel.value !== state.insertMode) sel.value = state.insertMode;
    }
    if (persist !== false) {
      try { chrome.storage.local.set({ awtInsertMode: state.insertMode }); } catch (e) {}
    }
    return state.insertMode;
  }

  function loadInsertMode(done) {
    try {
      chrome.storage.local.get({ awtInsertMode: 'append' }, function (cfg) {
        if (cfg && cfg.awtInsertMode) setInsertMode(cfg.awtInsertMode, false);
        if (typeof done === 'function') done(state.insertMode);
      });
    } catch (e) {
      if (typeof done === 'function') done(state.insertMode);
    }
  }

  // ----------------------------------------------------------- prompt button
  function promptText() {
    if (state.autoRun?.folderScope) return window.LLM2ShellFolderWritePrompt;
    if (state.autoRun?.unrestricted) return autoRunAnyPrompt();
    if (state.autoRun) return window.LLM2ShellAutoRunPrompt;
    if (state.config.prompt) return state.config.prompt;
    if (typeof window.LLM2ShellPrompt === 'string' && window.LLM2ShellPrompt) {
      return window.LLM2ShellPrompt;
    }
    return typeof window.LLM2ShellPromptShort === 'string'
      ? window.LLM2ShellPromptShort
      : 'For each terminal step, reply with exactly one shell-tagged fenced code block and nothing outside it.';
  }

  // Tell the agent where its commands run. The bridge executes with bash on
  // macOS and Linux and with PowerShell on Windows, whatever the block's tag.
  // The folder the desktop app opened for this tab, while its session is the
  // one in use.
  function currentWorkspace() {
    return state.workspace && state.workspaceSession === state.sessionId ? state.workspace : '';
  }

  // withTask: the instructions go out together with the first task.
  function autoRunAnyPrompt(withTask) {
    var build = window.LLM2ShellAutoRunAnyPrompt;
    if (typeof build !== 'function') return build;
    var session = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.sessionId) session = state.sessions[i];
    }
    if (session && session.type === 'ssh') return build({ remote: true, task: withTask });
    var workspace = currentWorkspace();
    var platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/win/i.test(platform)) return build({ os: 'Windows', shell: 'powershell', workspace: workspace, task: withTask });
    if (/mac/i.test(platform)) return build({ os: 'macOS', shell: 'bash', workspace: workspace, task: withTask });
    return build({ os: 'Linux', shell: 'bash', workspace: workspace, task: withTask });
  }

  function sendPrompt() {
    expandPanel();
    var text = promptText();
    if (!text) {
      appendOut('[LLM2Shell] The formatting prompt is unavailable. Reload this tab and try again.\n', 'stderr');
      return;
    }
    // Clicking twice in append mode would stack two copies of the prompt.
    var probe = text.slice(0, 40);
    var el = findInput();
    if (el && state.insertMode === 'append' && readInput(el).indexOf(probe) !== -1) {
      appendOut('\n[LLM2Shell] The prompt is already in the input box.\n', 'stderr');
      return;
    }
    var res = fillInput(text);
    if (!res.ok) {
      appendOut('\n[LLM2Shell] Could not find the AI input box.\n', 'stderr');
      return;
    }
    appendOut(
      '\n[LLM2Shell] ' + (res.mode === 'append' ? 'Appended' : 'Inserted') +
        ' the formatting prompt. Send it for the active mode.\n',
      'stderr'
    );
  }

  // ------------------------------------------------------------ new chat
  function newChatUrl() {
    if (state.config.newChatUrl) return state.config.newChatUrl;
    try {
      return window.location.origin + '/';
    } catch (e) {
      return '';
    }
  }

  function openNewChat() {
    var url = newChatUrl();
    if (!url) {
      appendOut('\n[LLM2Shell] No new-chat URL for this site.\n', 'stderr');
      return;
    }
    var win = null;
    try {
      win = window.open(url, '_blank', 'noopener');
    } catch (e) {
      win = null;
    }
    appendOut(
      '\n[LLM2Shell] ' + (win ? 'Opened' : 'Could not open') + ' a new conversation: ' + url + '\n',
      win ? 'stdout' : 'stderr'
    );
  }

  // ---------------------------------------------------------------- SSH form
  function connectSSH() {
    if (!state.panel) return;
    var host = state.panel.querySelector('.awt-ssh-host').value.trim();
    var port = parseInt(state.panel.querySelector('.awt-ssh-port').value, 10) || 22;
    var username = state.panel.querySelector('.awt-ssh-user').value.trim();
    var password = state.panel.querySelector('.awt-ssh-pass').value;
    var identityFile = state.panel.querySelector('.awt-ssh-key').value.trim();

    if (!host) {
      appendOut('\n[LLM2Shell] SSH host (or ~/.ssh/config alias) is required.\n', 'stderr');
      return;
    }

    expandPanel();
    appendOut('\n[LLM2Shell] Connecting to ' + (username ? username + '@' : '') + host + ':' + port + '…\n', 'stdout');
    state.panel.querySelector('.awt-ssh-pass').value = '';
    state.panel.querySelector('.awt-sshform').style.display = 'none';

    sendRuntime(
      {
        type: 'awt:createSession',
        session: {
          sessionType: 'ssh',
          name: (username ? username + '@' : '') + host,
          host: host,
          port: port,
          username: username,
          password: password,
          identityFile: identityFile
        }
      },
      function (resp) {
        if (resp && !resp.ok && !resp.contextInvalidated) appendOut('[LLM2Shell] Bridge unavailable.\n', 'stderr');
      }
    );
  }

  // --------------------------------------------------------- SSH disconnect
  function disconnectSession() {
    if (!state.panel) return;
    var id = state.sessionId;
    var sess = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === id) { sess = state.sessions[i]; break; }
    }
    if (!sess) {
      appendOut('\n[LLM2Shell] No session selected to disconnect.\n', 'stderr');
      return;
    }
    if (sess.type !== 'ssh') {
      appendOut(
        '\n[LLM2Shell] Only SSH sessions can be disconnected — local sessions are stateless.\n',
        'stderr'
      );
      return;
    }
    appendOut('\n[LLM2Shell] Disconnecting "' + (sess.name || sess.id) + '"…\n', 'stdout');
    sendRuntime({ type: 'awt:killSession', sessionId: sess.id });
  }

  // -------------------------------------------------------------- detection
  function makeButton(label, title, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'awt-run-btn';
    b.textContent = label;
    b.title = title || label;
    b.setAttribute('data-awt-btn', '1');
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      fn(ev);
    });
    return b;
  }

  // Read the block at click time, not when the toolbar was injected. ChatGPT and
  // Gemini stream code into the DOM, so a toolbar can be created while the block
  // is still being written; using the captured snapshot then runs a truncated
  // command (typically ending in an unterminated quote).
  function blockText(pre) {
    if (!pre) return '';
    // ChatGPT keeps the exact code on the block's wrapper (its Copy button's
    // text); its <pre> holds one highlighted <span> per token.
    var holder = pre.closest && pre.closest('[data-chatgpt-copy-code]');
    if (holder) return String(holder.getAttribute('data-chatgpt-copy-code') || '').replace(/\n+$/, '');
    var code = pre.querySelector('code') || pre;
    var t = code.innerText;
    if (typeof t !== 'string') t = code.textContent || '';
    return t.replace(/\n+$/, '');
  }

  function buildToolbar(pre, lang) {
    var bar = document.createElement('div');
    bar.className = 'awt-toolbar';
    bar.setAttribute('data-awt-toolbar', '1');
    var tag = document.createElement('span');
    tag.className = 'awt-tag';
    tag.textContent = 'LLM2Shell';
    bar.appendChild(tag);

    bar.appendChild(makeButton('Run', 'Run in the selected terminal', function (event) {
      runCommand(blockText(pre), lang, event.isTrusted);
    }));
    bar.appendChild(makeButton('Run All', 'Run this block', function (event) {
      runCommand(blockText(pre), lang, event.isTrusted);
    }));
    bar.appendChild(makeButton('Copy', 'Copy to clipboard', function () {
      try { navigator.clipboard.writeText(blockText(pre)); } catch (e) {}
    }));
    bar.appendChild(makeButton('Select Terminal', 'Choose which session runs this', function () {
      if (state.panel) {
        expandPanel();
        var sel = state.panel.querySelector('.awt-session');
        if (sel) sel.focus();
      }
    }));
    return bar;
  }

  // fromDesktop: run from the desktop app, which shows the output itself.
  function runCommand(command, lang, fromCodeBlock, autoRun, fromDesktop) {
    if (!command || !String(command).trim()) return;
    if (state.autoRun?.folderScope) {
      appendOut('[LLM2Shell] Turn off Folder writes to use the terminal in this chat.\n', 'stderr');
      return;
    }
    // Open the panel for a command you ran here; automatic steps (Agentic,
    // Auto-run) and runs from the desktop app leave it as it is.
    if (!autoRun && !fromDesktop) expandPanel();
    // The panel is a transcript: previous commands and their output stay, each
    // new one is introduced by its own `$ command` header. Clear it manually
    // with the Clear button.
    state.pinned = true;
    appendCommandHeader(command);
    if (/^\s*ssh\s/i.test(command)) {
      var cur = null;
      for (var i = 0; i < state.sessions.length; i++) {
        if (state.sessions[i].id === state.sessionId) cur = state.sessions[i];
      }
      if (!cur || cur.type !== 'ssh') {
        appendOut(
          '[LLM2Shell] Tip: a local `ssh host "cmd"` is one-shot — it reconnects every time, prints\n' +
            'the "Pseudo-terminal will not be allocated" warning, and cannot answer a password prompt.\n' +
            'Use + SSH for a persistent, authenticated session (or add -T to silence the warning).\n',
          'stderr'
        );
      }
    }
    state.lastResult = null;
    if (!state.connected) {
      appendOut('[LLM2Shell] Bridge not connected. Start it with `npm start` and set the token in the extension options.\n', 'stderr');
    }
    resetModesForNavigation();
    var autoSend = fromCodeBlock ? state.autoSend : null;
    var pending = null;
    var follows = Boolean(autoSend && autoSend.pending); // its result goes after the one on its way
    if (autoSend && !follows) {
      pending = { reqId: null };
      autoSend.pending = pending;
    }
    var step = autoRun && autoRun.pending;
    if (step) { step.sentAt = Date.now(); step.command = command; step.send = pending; }
    sendRuntime(
      {
        type: autoRun ? (autoRun.unrestricted ? 'awt:run.any' : 'awt:run.auto') : 'awt:run',
        command: command,
        lang: lang,
        sessionId: state.sessionId
      },
      function (resp) {
        if (step && state.autoRun === autoRun && autoRun.pending === step) {
          if (resp && resp.ok && resp.reqId) {
            autoRun.pending.reqId = resp.reqId;
            if (autoRun.unrestricted) saveStep({ command: command });
          }
          else setAutoRun(false);
        }
        if (follows && resp && (resp.ok || resp.queued) && resp.reqId) autoSend.wanted[resp.reqId] = true;
        if (pending && autoSend.pending === pending) {
          if (resp && (resp.ok || resp.queued) && resp.reqId) pending.reqId = resp.reqId;
          else autoSend.pending = null;
        }
        if (resp && !resp.ok && !resp.queued && !resp.contextInvalidated) {
          appendOut('[LLM2Shell] Bridge unavailable.\n', 'stderr');
        }
      }
    );
  }

  // ChatGPT and Gemini often lay a code block out as a flex row. Dropped in as a
  // plain sibling, the toolbar becomes a flex item that the wide <pre> squeezes
  // down to a few pixels — the buttons then wrap one letter per line. Give the
  // toolbar a full-width line of its own instead of letting it share the row.
  function placeToolbar(bar, pre) {
    var parent = pre.parentNode;
    if (!parent || parent.nodeType !== 1) return;

    var cs = null;
    try { cs = window.getComputedStyle(parent); } catch (e) {}
    var disp = cs ? String(cs.display || '') : '';

    if (disp === 'flex' || disp === 'inline-flex') {
      var dir = String((cs && cs.flexDirection) || 'row').toLowerCase();
      if (dir.indexOf('column') === -1) {
        var others = 0;
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i] !== pre) others++;
        }
        if (others === 0) {
          // Only the code block lives in this row: allow wrapping and claim a line.
          try { parent.style.flexWrap = 'wrap'; } catch (e) {}
          bar.style.flex = '0 0 100%';
          bar.style.width = '100%';
        } else if (parent.parentNode) {
          // Something else shares the row (a gutter, a line-number column) —
          // put the toolbar above the whole row rather than reflowing it.
          parent.parentNode.insertBefore(bar, parent);
          return;
        }
      }
    } else if (disp === 'grid' || disp === 'inline-grid') {
      bar.style.gridColumn = '1 / -1';
    }

    // Code cards clip at a rounded corner; line the toolbar up with the code
    // text so the label is not shaved off by the curve.
    var pad = 0;
    try {
      var pcs = window.getComputedStyle(pre);
      pad = parseFloat(pcs.paddingLeft) || 0;
    } catch (e) {}
    if (pad > 0) {
      bar.style.paddingLeft = pad + 'px';
      bar.style.paddingRight = pad + 'px';
    }

    parent.insertBefore(bar, pre);
  }

  // The panel's own output <pre> is NOT a code block and must be ignored by the
  // code-block scanner. Crucially it must also be excluded from the page-wide
  // MutationObserver: every streamed SSH/output chunk would otherwise force a
  // full reflow of the (growing) panel, which scales O(n^2) over a session and
  // pegs CPU / memory.
  function insidePanel(node) {
    if (!state.panel || !node) return false;
    if (node === state.panel) return true;
    var el = node.nodeType === 1 ? node : (node.parentElement || node.parentNode);
    return !!(el && state.panel.contains(el));
  }

  function processPre(pre) {
    if (!pre || pre.getAttribute('data-awt') === '1') return;
    if (insidePanel(pre)) return;
    var code = pre.querySelector('code') || pre;
    var text = code.innerText || code.textContent || '';
    if (!text.trim()) return;
    var lang = detectLang(pre, code);
    if (!shouldRun(lang, text)) return;
    pre.setAttribute('data-awt', '1');
    var bar = buildToolbar(pre, lang);
    placeToolbar(bar, pre);
  }

  function scan(root) {
    var scope = root || document;
    // A newly added node may itself be a <pre>; process it before descendants.
    if (scope.nodeType === 1 && scope.tagName === 'PRE' && !insidePanel(scope)) processPre(scope);
    var pres = scope.querySelectorAll ? scope.querySelectorAll('pre') : [];
    for (var i = 0; i < pres.length; i++) {
      if (!insidePanel(pres[i])) processPre(pres[i]);
    }
  }

  // -------------------------------------------------------------- messaging
  function onMessage(message, sender, sendResponse) {
    if (!message || !message.type) return;
    if (message.type === 'awt:tick') {
      onTick();
      return;
    }
    if (message.type === 'awt:tab.request') {
      if (!state.config.mirror) return;
      handleTabRequest(message, sendResponse || function () {});
      return true; // the response is asynchronous
    }
    var p = message.payload || {};
    switch (message.type) {
      case 'awt:run.started':
        break;
      case 'awt:output':
        appendOut(p.data || '', p.stream);
        break;
      case 'awt:result':
        // Keep file names in the history, not megabytes of base64.
        var stored = p.attachments ? Object.assign({}, p, {
          attachments: p.attachments.map(function (file) { return { name: file.name, type: file.type, size: file.size }; })
        }) : p;
        state.lastResult = stored;
        state.history.push(stored);
        if (state.history.length > 50) state.history.shift();
        if (p.sandbox) {
          appendOut('[WebLLM] Not allowed: the sandbox is on.' + (p.reason ? ' It refused this command because ' + p.reason + '.' : '') + '\n', 'stderr');
          quietRuntime({ type: 'awt:notice', level: 'warn', text: 'Sandbox: the AI tried to write outside its folder' + (p.reason ? ' (' + p.reason + ')' : '') + '. Nothing ran.' });
        } else if (p.invalid) {
          appendOut('[LLM2Shell] Nothing was executed: the command is malformed.\n', 'stderr');
        } else if (p.timedOut) {
          appendOut(
            '[LLM2Shell] Timed out. A password prompt or an interactive program cannot be answered\n' +
              'from this panel — use + SSH for a remote host.\n',
            'stderr'
          );
        }
        appendOut('\n[exit ' + p.exitCode + ' · ' + p.status + ']\n', p.exitCode === 0 ? 'stdout' : 'stderr');
        sendResultAutomatically(p);
        finishAutomaticCommand(p.reqId);
        break;
      case 'awt:error':
        var agentic = Boolean(p.reqId && state.autoRun && state.autoRun.unrestricted && state.autoRun.pending && state.autoRun.pending.reqId === p.reqId);
        finishAutomaticCommand(p.reqId);
        if (p.reqId && state.autoSend && state.autoSend.pending && state.autoSend.pending.reqId === p.reqId) {
          state.autoSend.pending = null;
        }
        if (p.held) {
          // The safety net held a command: say what and why, here and in the
          // desktop app. Agentic mode stays on; running it by hand sends its
          // result back as usual.
          appendOut('\n[WebLLM] ' + p.message + '\n' +
            '[WebLLM] The step it held: ' + (p.line || (p.command || '').split('\n')[0]).slice(0, 160) + '\n', 'stderr');
          quietRuntime({ type: 'awt:notice', level: 'warn', text: p.message });
          break;
        }
        appendOut('\n[error] ' + (p.message || 'unknown') + '\n', 'stderr');
        // The AI waits for this step: tell it that it did not run.
        if (agentic) deliver({ reqId: 'error_' + p.reqId, exitCode: null, stdout: '', stderr: 'WebLLM could not run this step: ' + (p.message || 'unknown error') });
        break;
      case 'awt:sessions':
        setSessions(p.sessions);
        break;
      case 'awt:session.created':
        if (p.session) {
          state.sessionId = p.session.id;
          appendOut(
            '\n[LLM2Shell] Session "' + (p.session.name || p.session.id) + '" ready (' + p.session.type + ').\n',
            'stdout'
          );
        }
        sendRuntime({ type: 'awt:sessions' });
        break;
      case 'awt:background.done':
        deliverBackgroundDone(p);
        break;
      case 'awt:session.killed':
        if (state.sessionId === p.sessionId) state.sessionId = null;
        appendOut('\n[LLM2Shell] Session "' + (p.sessionId || '?') + '" disconnected.\n', 'stdout');
        sendRuntime({ type: 'awt:sessions' });
        break;
      case 'awt:status':
        if (state.connected && !p.connected) {
          if (state.autoSend) state.autoSend.pending = null;
          if (state.autoRun) {
            var label = automationLabel(state.autoRun);
            // Paused, not forgotten: Agentic comes back when the bridge does.
            setAutoRun(false, null, false, true);
            appendOut('[LLM2Shell] ' + label + ' paused because the local bridge disconnected.' +
              (label === 'Agentic mode' ? ' It turns back on when the bridge is back.' : '') + '\n', 'stderr');
          }
        }
        if (typeof p.desktops === 'number') { state.desktops = p.desktops; updateTicks(); }
        if (typeof p.allowAnyCommand === 'boolean') {
          state.allowAnyCommand = p.allowAnyCommand;
          if (!p.allowAnyCommand && state.autoRun?.unrestricted) {
            setAutoRun(false, null, false, true);
            appendOut('[LLM2Shell] Agentic mode is paused because the bridge does not allow it right now.\n', 'stderr');
          }
        }
        var cameBack = p.connected && !state.connected;
        setConnected(p.connected);
        if (cameBack || (p.connected && p.allowAnyCommand === true && !(state.autoRun && state.autoRun.unrestricted))) scheduleAgenticRestore();
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------- desktop mirror
  // The LLM2Shell desktop app shows each Gemini tab as a session. This tab
  // reports its state and mirrors its conversation as Markdown, and carries
  // out requests the desktop sends through the bridge.
  var mirror = { chatId: undefined, sent: new Map(), count: 0, busy: false, stateJson: '', cache: new WeakMap(), lastBeat: 0,
    order: new Map(), min: 0, max: -1, lastKey: '' };

  // Fire-and-forget: these run every second, so a dead extension context
  // must not print an error into the panel each time.
  function quietRuntime(message) {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;
      chrome.runtime.sendMessage(message, function () { void chrome.runtime.lastError; });
    } catch (e) { /* context invalidated */ }
  }

  // The AI site's name for messages: "Gemini", "ChatGPT".
  var SITE_LABELS = { gemini: 'Gemini', chatgpt: 'ChatGPT', claude: 'Claude', deepseek: 'DeepSeek' };
  function ai() {
    var config = state.config || {};
    return config.label || SITE_LABELS[config.site] || 'the AI';
  }

  // Gemini: /app/<id>. ChatGPT: /c/<id> (signed in), /uc/<id> (signed out),
  // and /g/<gpt>/c/<id> inside a GPT.
  function chatIdFromUrl() {
    var path = window.location.pathname;
    var match = path.match(/\/app\/([^/?#]+)/) || path.match(/\/u?c\/([^/?#]+)/) || path.match(/^\/chat\/([^/?#]+)/) ||
      path.match(/^\/a\/chat\/s\/([^/?#]+)/);
    return match ? match[1] : 'new';
  }

  // The tab title without the site's suffix.
  function chatTitle() {
    if (historyMode() && stored.title && stored.chatId === chatIdFromUrl()) return stored.title;
    var title = (document.title || '').trim();
    title = title.replace(/\s*[-|]\s*Google Gemini\s*$/i, '').replace(/^Google Gemini$/i, '');
    if (/^ChatGPT(\s*[:\-|].*)?$/i.test(title)) title = '';
    title = title.replace(/\s*[-|]\s*ChatGPT\s*$/i, '');
    // Claude: "<chat> - Claude"; a new one is "New session - Claude" or "Claude".
    title = title.replace(/\s*[-|]\s*Claude\s*$/i, '').replace(/^(Claude|New session)$/i, '');
    // DeepSeek: "<chat> - DeepSeek"; its start page is "DeepSeek - Into the Unknown".
    title = title.replace(/^DeepSeek\s*[-|].*$/i, '').replace(/\s*[-|]\s*DeepSeek\s*$/i, '').replace(/^DeepSeek$/i, '');
    return title || 'New chat';
  }

  function geminiBusy() {
    var config = state.config.autoSend;
    return Boolean(config && busyButton());
  }

  // ------------------------------------------------------- model picker
  // The current model comes from the picker button's label, so reporting it
  // never opens a menu. The list needs the menu open for a moment, so it is
  // read only when the desktop app asks.
  function modelPicker() {
    var cfg = state.config.models;
    if (!cfg) return null;
    // The first match with a label: ChatGPT's composer has several buttons
    // that open something, and only the model one shows text.
    var buttons = document.querySelectorAll(cfg.button);
    for (var i = 0; i < buttons.length; i++) {
      if ((buttons[i].textContent || '').trim()) return buttons[i];
    }
    return null;
  }

  // ChatGPT's free plan has no model menu, only a "Think" switch in the
  // composer. It is offered as two models: off and on.
  function modelToggle() {
    var cfg = state.config.models;
    if (!cfg || !cfg.toggle) return null;
    var buttons = document.querySelectorAll(cfg.toggle.button);
    for (var i = 0; i < buttons.length; i++) {
      if ((buttons[i].textContent || '').trim().toLowerCase() === cfg.toggle.label.toLowerCase()) return buttons[i];
    }
    return null;
  }
  function toggleModels(button) {
    var t = state.config.models.toggle;
    var on = button.getAttribute('aria-pressed') === 'true';
    return [
      { id: t.off.id, label: t.off.label, detail: t.off.detail, locked: false, selected: !on },
      { id: t.on.id, label: t.on.label, detail: t.on.detail, locked: false, selected: on }
    ];
  }

  // ------------------------------------------------------------- switches
  // A site's on/off switches by the message box, found by their label.
  function pageSwitches() {
    var cfg = state.config.switches;
    if (!cfg) return [];
    var buttons = document.querySelectorAll(cfg.button);
    return cfg.items.map(function (item) {
      var found = null;
      for (var i = 0; i < buttons.length && !found; i++) {
        if ((buttons[i].textContent || '').trim().toLowerCase() === item.label.toLowerCase()) found = buttons[i];
      }
      return { id: item.id, label: item.label, detail: item.detail || '', button: found, on: Boolean(found && found.getAttribute('aria-pressed') === 'true') };
    });
  }
  function currentSwitches() {
    if (!state.config.switches) return null;
    return pageSwitches().filter(function (s) { return s.button; })
      .map(function (s) { return { id: s.id, label: s.label, detail: s.detail, on: s.on }; });
  }
  function setSwitch(id, on, respond, tries) {
    var item = pageSwitches().filter(function (s) { return s.id === id; })[0];
    if (!item || !item.button) {
      // A page that just opened may not show its switches yet.
      if (item && (tries || 0) < 25) { later(function () { setSwitch(id, on, respond, (tries || 0) + 1); }, 200); return; }
      respond({ ok: false, message: ai() + ' shows no ' + (item ? item.label : id) + ' switch here.' });
      return;
    }
    if (item.on !== on) item.button.click();
    later(function () {
      var now = pageSwitches().filter(function (s) { return s.id === id; })[0];
      var ok = Boolean(now && now.on === on);
      respond({ ok: ok, on: Boolean(now && now.on), switches: currentSwitches(), message: ok ? '' : ai() + ' did not change ' + item.label + '.' });
    }, 250);
  }

  function currentModel() {
    var button = modelPicker();
    if (!button) {
      var toggle = modelToggle();
      if (!toggle) return '';
      return toggleModels(toggle).filter(function (m) { return m.selected; })[0].label;
    }
    if (isPlanButton(button)) return planCurrent(button);
    // Claude: the model and its effort in separate spans: "Opus 5.5 · Medium".
    if (state.config.models.joinParts) return textLines(button).join(' · ');
    var match = (button.getAttribute('aria-label') || '').match(/currently\s+(.+?)\s*$/i);
    return (match ? match[1] : button.textContent || '').trim();
  }

  function closeModelMenu(button) {
    try { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
    if (button.getAttribute('aria-expanded') === 'true') button.click();
  }

  function withModelMenu(work, done) {
    var cfg = state.config.models;
    var button = modelPicker();
    if (!button) { done({ ok: false, message: 'This ' + ai() + ' page has no model picker.' }); return; }
    if (button.getAttribute('aria-expanded') !== 'true') button.click();
    var tries = 0;
    (function wait() {
      var items = document.querySelectorAll(cfg.item);
      if (items.length) {
        var result = work(items);
        if (!result.closesItself) closeModelMenu(button);
        done(result);
        return;
      }
      if (++tries < 20) { later(wait, 100); return; }
      closeModelMenu(button);
      done({ ok: false, message: ai() + '’s model menu did not open.' });
    })();
  }

  function readModelItem(item) {
    var cfg = state.config.models;
    var label = cfg.label && item.querySelector(cfg.label);
    var detail = cfg.sublabel && item.querySelector(cfg.sublabel);
    var text = label ? label.textContent.trim() : item.textContent.trim();
    var id = item.getAttribute('data-test-id') || item.getAttribute('data-testid') || text;
    return {
      id: id,
      label: text,
      detail: detail ? detail.textContent.trim() : '',
      locked: Boolean(cfg.locked && id.toLowerCase().indexOf(cfg.locked) !== -1) || item.getAttribute('aria-disabled') === 'true',
      selected: item.getAttribute('aria-checked') === 'true'
    };
  }

  // ChatGPT's paid plans (read from chatgpt.com, December 2026). The
  // composer's "Select ChatGPT model" button opens one menu with two views:
  // the main view has a header with the model and effort ("GPT-6.2 Sol ·
  // Light") and a Power slider moved with the arrow keys; clicking the header
  // switches to the model list. Both go to the app, as two groups.
  var EFFORT_ID = 'effort:';
  function effortConfig() { return state.config.models && state.config.models.effort; }
  function isPlanButton(button) {
    var effort = effortConfig();
    return Boolean(effort && button.matches(effort.button));
  }

  function pollFor(find, done, tries) {
    var found = find();
    if (found || (tries || 0) >= 20) { done(found || null); return; }
    later(function () { pollFor(find, done, (tries || 0) + 1); }, 100);
  }

  function planMenu() {
    var e = effortConfig();
    var menus = document.querySelectorAll(e.menu);
    for (var i = menus.length - 1; i >= 0; i--) {
      if (menus[i].querySelector(e.toggle + ', ' + e.control + ', ' + e.modelItem)) return menus[i];
    }
    return null;
  }

  // Escape closes the top view; the button closes what is left.
  function closePlan(button, done) {
    var rounds = 0;
    (function step() {
      if (button.getAttribute('aria-expanded') !== 'true' || rounds >= 3) {
        if (button.getAttribute('aria-expanded') === 'true') button.click();
        if (done) later(done, 100);
        return;
      }
      rounds++;
      var target = planMenu() || document;
      try { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); } catch (e) {}
      later(step, 150);
    })();
  }

  // A page that just opened can miss the first click while it starts up, so
  // click again each second, for up to five seconds.
  function openPlanMenu(button, done, tries) {
    tries = tries || 0;
    if (!button.isConnected) {
      var fresh = modelPicker();
      if (fresh) button = fresh;
    }
    if (button.getAttribute('aria-expanded') !== 'true') button.click();
    pollFor(planMenu, function (menu) {
      if (menu || tries >= 4) { done(menu); return; }
      openPlanMenu(button, done, tries + 1);
    }, 10);
  }

  // Where the Power slider is: { index, count, label }, or null without one.
  function readEffort(menu) {
    var e = effortConfig();
    var control = menu.querySelector(e.control);
    if (!control) return null;
    var slider = control.querySelector(e.slider);
    var status = menu.querySelector(e.status);
    var match = status && (status.textContent || '').match(/^\s*(.+?),\s*(\d+)\s+of\s+(\d+)/i);
    var min = slider ? Number(slider.getAttribute('aria-valuemin') || 0) : 0;
    var count = slider ? Number(slider.getAttribute('aria-valuemax')) - min + 1 : (match ? Number(match[3]) : 0);
    var index = slider ? Number(slider.getAttribute('aria-valuenow')) - min : (match ? Number(match[2]) - 1 : -1);
    if (!(count > 0) || !(index >= 0)) return null;
    return { control: control, index: index, count: count, label: match ? match[1].trim() : '' };
  }

  // The current stop's name: the button keeps the effort as data-selected-
  // reasoning-effort, with the names of all efforts in hidden spans. A stop
  // of ChatGPT's Power slider can change the model too, so when the button
  // shows the model, a stop is named by both ("GPT-6.2 Sol · Light").
  function effortLabel(button, menu) {
    var e = effortConfig();
    // While the menu is open the button reads "Select model"; the menu's
    // header shows the model and effort instead.
    var header = menu.querySelector(e.toggle);
    var lines = header ? textLines(header) : [];
    if (header && lines.length > 1 && header.querySelector(e.modelLabel)) lines[0] = fullModelName(lines[0]);
    if (lines.length) return lines.join(' · ');
    var key = button.getAttribute(e.effortAttr);
    var named = key && button.querySelector('[data-reasoning-effort="' + key + '"]');
    if (named && named.textContent.trim()) return button.querySelector(e.modelLabel) ? planCurrent(button) : named.textContent.trim();
    var at = readEffort(menu);
    return at ? at.label : '';
  }

  function stepEffort(button, menu, target, done) {
    var steps = 0;
    (function step() {
      var now = readEffort(menu);
      if (!now) { done(null); return; }
      if (now.index === target || ++steps > 30) {
        if (now.index !== target) { done(null); return; }
        // Let the page catch up before its labels are read.
        later(function () { done({ index: now.index, count: now.count, label: effortLabel(button, menu) }); }, 250);
        return;
      }
      var key = now.index < target ? 'ArrowRight' : 'ArrowLeft';
      try { now.control.focus(); } catch (e) {}
      now.control.dispatchEvent(new window.KeyboardEvent('keydown', { key: key, code: key, bubbles: true, cancelable: true }));
      var before = now.index;
      pollFor(function () { var r = readEffort(menu); return r && r.index !== before ? r : null; }, function () { step(); });
    })();
  }

  // ChatGPT shortens some model names on its button and menu header ("6" for
  // GPT-6); the model list has the full name.
  function fullModelName(shown) {
    var full = state.planModel || '';
    if (full && full !== shown && full.toLowerCase().slice(-shown.length) === shown.toLowerCase()) return full;
    return shown;
  }

  // When every stop has the same model (Chat mode), the stops are named by
  // effort alone: "Instant, Medium, High".
  function sameModelDropped(names) {
    var parts = names.map(function (n) { return n.split(' · '); });
    var same = parts.length > 0 && parts.every(function (p) { return p.length === 2 && p[0] === parts[0][0]; });
    return same ? parts.map(function (p) { return p[1]; }) : names;
  }

  // The names of the slider's stops depend on the model ("Instant, Medium,
  // High" or "Minimal … Extra High") and only the current one is shown, so
  // they are read once per model by stepping through, then put back.
  state.effortNames = state.effortNames || {};
  function effortNames(button, menu, key, done) {
    var start = readEffort(menu);
    if (!start) { done([]); return; }
    var known = state.effortNames[key];
    if (known && known.length === start.count && known[start.index] === effortLabel(button, menu)) { done(sameModelDropped(known)); return; }
    var names = [];
    names[start.index] = effortLabel(button, menu);
    var order = [];
    for (var i = start.index - 1; i >= 0; i--) order.push(i);
    for (var j = start.index + 1; j < start.count; j++) order.push(j);
    (function next() {
      if (!order.length) {
        stepEffort(button, menu, start.index, function () {
          for (var k = 0; k < start.count; k++) if (!names[k]) names[k] = 'Level ' + (k + 1);
          state.effortNames[key] = names;
          done(sameModelDropped(names));
        });
        return;
      }
      var target = order.shift();
      stepEffort(button, menu, target, function (at) {
        if (at) names[target] = at.label;
        next();
      });
    })();
  }
  // Each text run inside an element, in order: "GPT-5.6 Sol", "Leaving on…".
  function textLines(node) {
    var lines = [];
    (function walk(el) {
      var own = '';
      for (var c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { own += c.nodeValue; continue; }
        if (c.nodeType !== 1 || /^(svg|style|script)$/i.test(c.tagName)) continue;
        if (own.trim()) { lines.push(own.trim()); own = ''; }
        walk(c);
      }
      if (own.trim()) lines.push(own.trim());
    })(node);
    return lines;
  }

  function itemLocked(item) {
    if (item.getAttribute('aria-disabled') === 'true' || item.hasAttribute('data-disabled')) return true;
    var ids = (item.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    return ids.some(function (id) {
      var note = document.getElementById(id);
      return Boolean(note && /locked|limit/i.test(note.textContent || ''));
    });
  }

  function planModels(menu) {
    var e = effortConfig();
    var out = [];
    Array.prototype.forEach.call(menu.querySelectorAll(e.modelItem), function (el) {
      var lines = textLines(el);
      if (!lines.length) return;
      out.push({ el: el, model: {
        id: el.getAttribute('data-testid') || lines[0],
        label: lines[0],
        detail: lines.slice(1).join(' · '),
        group: 'Model',
        locked: itemLocked(el),
        selected: el.getAttribute('aria-checked') === 'true'
      } });
    });
    return out;
  }

  // The model list is the menu's second view: shown by clicking the header.
  function showModelList(menu, done) {
    var e = effortConfig();
    var shown = function () {
      var item = menu.querySelector(e.modelItem);
      return item && !item.closest('[inert], [aria-hidden="true"]') ? item : null;
    };
    if (shown()) { done(true); return; }
    var toggle = menu.querySelector(e.toggle);
    if (!toggle) { done(Boolean(menu.querySelector(e.modelItem))); return; }
    toggle.click();
    pollFor(shown, function (item) { done(Boolean(item)); });
  }

  // "gpt-6-thinking" -> "GPT-6": the name ChatGPT's button shortens to "6".
  function slugModelName(slug, shown) {
    var match = /^gpt-(\d[\d.]*)/i.exec(slug || '');
    var name = match ? 'GPT-' + match[1] : '';
    return name && shown && name.toLowerCase().slice(-shown.length) === shown.toLowerCase() ? name : '';
  }

  // While ChatGPT's menu is open its button reads "Select model": keep the
  // last name read.
  function planCurrent(button) {
    if (button.getAttribute('aria-expanded') === 'true') {
      // You opened it in the browser: note the checked model's full name,
      // once, before a pick there could change it. The open button names no
      // model, so it goes under the key read while it was closed.
      var menu = !state.planMenuSeen && planMenu();
      var chosen = menu && planModels(menu).filter(function (x) { return x.model.selected; })[0];
      if (chosen && state.lastPlanKey) {
        state.planMenuSeen = true;
        state.planNames = state.planNames || {};
        state.planNames[state.lastPlanKey] = chosen.model.label;
      }
      if (state.lastPlanCurrent) return state.lastPlanCurrent;
    }
    state.planMenuSeen = false;
    state.lastPlanKey = modelKey(button);
    var current = planCurrentNow(button);
    if (current) state.lastPlanCurrent = current;
    return current;
  }

  function planCurrentNow(button) {
    var e = effortConfig();
    var modelEl = button.querySelector(e.modelLabel);
    var shortName = modelEl ? (modelEl.textContent || '').trim() : '';
    var slugName = modelEl && slugModelName(modelEl.getAttribute('data-model-selection-label'), shortName);
    // A button that names no model shows ChatGPT's default one, named only
    // in the menu: use the name read there for that case alone.
    var model = shortName ? (slugName || fullModelName(shortName)) : ((state.planNames || {})['default'] || '');
    var key = button.getAttribute(e.effortAttr);
    var effortEl = key && button.querySelector('[data-reasoning-effort="' + key + '"]');
    var effort = effortEl ? (effortEl.textContent || '').trim() : '';
    if (!effort) {
      // Otherwise the shown effort is the first text that is not the model.
      var shown = textLines(button).filter(function (l) { return l !== model && l !== shortName; });
      effort = shown[0] || '';
    }
    return [model, effort].filter(Boolean).join(' · ');
  }

  function modelKey(button) {
    var el = button.querySelector(effortConfig().modelLabel);
    return (el && (el.getAttribute('data-model-selection-label') || el.textContent.trim())) || 'default';
  }

  function listPlanModels(button, respond) {
    var key = modelKey(button);
    openPlanMenu(button, function (menu) {
      if (!menu) { closePlan(button); respond({ ok: false, message: ai() + '’s model menu did not open.' }); return; }
      effortNames(button, menu, key, function (names) {
        var at = readEffort(menu);
        // Stops that also change the model use the page's name for the slider
        // ("Power"); effort-only stops are "Thinking effort", as Chat mode says.
        var mixed = names.some(function (n) { return n.indexOf(' · ') !== -1; });
        var group = mixed ? (at && at.control.getAttribute('aria-label')) || 'Power' : effortConfig().label;
        var efforts = names.map(function (label, i) {
          return { id: EFFORT_ID + i, label: label, detail: '', group: group, locked: false, selected: Boolean(at && at.index === i) };
        });
        showModelList(menu, function () {
          var models = planModels(menu).map(function (x) { return x.model; });
          var chosen = models.filter(function (m) { return m.selected; })[0];
          if (chosen) {
            state.planModel = chosen.label;
            state.planNames = state.planNames || {};
            state.planNames[key] = chosen.label;
          }
          closePlan(button, function () {
            if (!models.length && !efforts.length) { respond({ ok: false, message: ai() + '’s model menu did not open.' }); return; }
            respond({ ok: true, current: planCurrent(button), models: models.concat(efforts) });
          });
        });
      });
    });
  }

  function selectPlanModel(button, id, respond) {
    var effort = String(id).indexOf(EFFORT_ID) === 0 ? Number(String(id).slice(EFFORT_ID.length)) : -1;
    var finish = function (result) {
      closePlan(button, function () { respond(result.ok ? { ok: true, current: planCurrent(button) } : result); });
    };
    openPlanMenu(button, function (menu) {
      if (!menu) { finish({ ok: false, message: ai() + '’s model menu did not open.' }); return; }
      if (effort >= 0) {
        var now = readEffort(menu);
        if (!now) { finish({ ok: false, message: 'This ' + ai() + ' model has no thinking effort to set.' }); return; }
        if (effort >= now.count) { finish({ ok: false, message: 'That thinking effort is not available for this model.' }); return; }
        stepEffort(button, menu, effort, function (at) {
          finish(at ? { ok: true } : { ok: false, message: 'Could not move ' + ai() + '’s thinking effort slider.' });
        });
        return;
      }
      showModelList(menu, function () {
        var match = planModels(menu).filter(function (x) { return x.model.id === id; })[0];
        if (!match) { finish({ ok: false, message: 'That model is not in ' + ai() + '’s menu any more.' }); return; }
        if (match.model.locked) { finish({ ok: false, message: 'That model is not available on this ' + ai() + ' plan right now.' }); return; }
        match.el.click();
        state.planModel = match.model.label;
        later(function () { finish({ ok: true }); }, 300);
      });
    });
  }

  // Troubleshooting: what the composer's buttons and any open popup look
  // like, so a changed page layout can be matched again. Reads only.
  function inspectControls() {
    var describe = function (el) {
      var attrs = Array.prototype.map.call(el.attributes, function (a) {
        return a.name === 'class' ? '' : a.name + '=' + a.value.slice(0, 80);
      }).filter(Boolean).join(' | ');
      return '<' + el.tagName.toLowerCase() + '> ' + attrs + ' :: ' + (el.textContent || '').trim().slice(0, 60);
    };
    var strip = function (html, max) {
      return html.replace(/\sclass="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').slice(0, max);
    };
    var composer = activeComposer();
    // No known composer: climb from the text box to the box holding its buttons.
    var input = findInput();
    if (!composer && input) {
      composer = input;
      for (var i = 0; i < 10 && composer.parentElement; i++) {
        composer = composer.parentElement;
        if (composer.querySelectorAll('button').length >= 3) break;
      }
    }
    var open = function (p) {
      try { if (p.matches(':popover-open')) return true; } catch (e) {}
      return p.offsetParent !== null && !p.closest('[popover]:not(:popover-open)');
    };
    var popups = Array.prototype.filter.call(document.querySelectorAll('[data-radix-popper-content-wrapper], [popover], [role="menu"], [role="dialog"], [role="listbox"]'), open);
    return {
      ok: true,
      url: window.location.pathname + window.location.search,
      input: input ? describe(input).slice(0, 200) : '',
      composer: composer ? strip(composer.outerHTML, 12000) : '',
      picker: modelPicker() ? describe(modelPicker()) : '',
      popups: popups.map(function (p) { return strip(p.outerHTML, 8000); }).slice(0, 4)
    };
  }

  // One troubleshooting step on the model picker, then a description:
  // { open } clicks the picker, { clickText } clicks the open popup's entry
  // that starts with that text, { escape } closes the top popup.
  function inspectStep(payload, done) {
    payload = payload || {};
    var visibleIn = function (root) {
      return Array.prototype.filter.call(root.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"], [role="slider"]'), function (el) {
        return el.offsetParent !== null;
      });
    };
    if (payload.open) {
      var picker = modelPicker() || document.querySelector('[data-composer-model-picker] button');
      if (picker) picker.click();
    }
    if (payload.clickText) {
      var want = String(payload.clickText).toLowerCase();
      var popups = document.querySelectorAll('[data-radix-popper-content-wrapper], [role="menu"], [role="dialog"], [role="listbox"]');
      var hit = null;
      for (var i = popups.length - 1; i >= 0 && !hit; i--) {
        hit = visibleIn(popups[i]).filter(function (el) { return (el.textContent || '').trim().toLowerCase().indexOf(want) === 0; })[0] || null;
      }
      if (hit) hit.click();
    }
    if (payload.escape) {
      var target = document.activeElement || document.body;
      try { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); } catch (e) {}
    }
    later(function () {
      var report = inspectControls();
      // { selector } also returns those elements' markup, icons included.
      if (payload.selector) {
        try {
          report.matches = Array.prototype.slice.call(document.querySelectorAll(payload.selector), 0, 6).map(function (el) {
            return el.outerHTML.replace(/\sclass="[^"]*"/g, '').replace(/\sd="[^"]{40,}"/g, ' d="…"').slice(0, Number(payload.max) || 3000);
          });
        } catch (e) { report.matches = ['bad selector: ' + e.message]; }
      }
      done(report);
    }, Number(payload.wait) || 700);
  }

  // A tab that just opened may not have drawn its model button yet: wait up
  // to five seconds for it before asking.
  function whenModelsReady(run, tries) {
    tries = tries || 0;
    var ready = modelPicker() || modelToggle();
    if (ready || tries >= 25) { run(); return; }
    later(function () { whenModelsReady(run, tries + 1); }, 200);
  }

  function listModels(respond) {
    whenModelsReady(function () { listModelsNow(respond); });
  }

  function selectModel(id, respond) {
    whenModelsReady(function () { selectModelNow(id, respond); });
  }

  function listModelsNow(respond) {
    // A site whose model is only shown (Claude): report it, offer no list.
    if (state.config.models && state.config.models.joinParts) { respond({ ok: true, current: currentModel(), models: [] }); return; }
    var button = modelPicker();
    if (button && isPlanButton(button)) { listPlanModels(button, respond); return; }
    var toggle = !button && modelToggle();
    if (toggle) { respond({ ok: true, current: currentModel(), models: toggleModels(toggle) }); return; }
    withModelMenu(function (items) {
      return { ok: true, current: currentModel(), models: Array.prototype.map.call(items, readModelItem) };
    }, respond);
  }

  function selectModelNow(id, respond) {
    if (state.config.models && state.config.models.joinParts) {
      respond({ ok: false, message: 'Change ' + ai() + '’s model in the browser tab.' });
      return;
    }
    var button = modelPicker();
    if (button && isPlanButton(button)) { selectPlanModel(button, id, respond); return; }
    var toggle = !button && modelToggle();
    if (toggle) {
      var t = state.config.models.toggle;
      if (id !== t.on.id && id !== t.off.id) { respond({ ok: false, message: 'That model is not available here.' }); return; }
      var on = toggle.getAttribute('aria-pressed') === 'true';
      if ((id === t.on.id) !== on) toggle.click();
      later(function () { respond({ ok: true, current: currentModel() }); }, 200);
      return;
    }
    withModelMenu(function (items) {
      var item = Array.prototype.find.call(items, function (el) { return readModelItem(el).id === id; });
      if (!item) return { ok: false, message: 'That model is not in ' + ai() + '’s menu any more.' };
      if (readModelItem(item).locked) return { ok: false, message: 'That model needs a paid ' + ai() + ' plan.' };
      item.click();
      return { ok: true, closesItself: true };
    }, function (result) {
      if (!result.ok) { respond(result); return; }
      later(function () { respond({ ok: true, current: currentModel() }); }, 300);
    });
  }

  // ------------------------------------------- Gemini images and live pages
  // Generated images live behind page-local blob: URLs and interactive
  // previews run in a sandboxed frame, so neither reaches the app as
  // Markdown. Read them here once each and send them as files. Only while a
  // desktop app is connected: reading a preview's source briefly switches it
  // to its Code view.
  var media = { seen: new Set(), chips: new WeakMap(), queue: Promise.resolve(), pending: 0 };

  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function sha1(buffer) {
    return window.crypto.subtle.digest('SHA-1', buffer).then(hex);
  }
  function toBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var parts = [];
    for (var i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
    return window.btoa(parts.join(''));
  }

  // Copy the loaded image's pixels at full size. Gemini's CSP blocks
  // fetch() of its blob: URLs, but the blob is same-origin, so the canvas
  // is not tainted (checked on gemini.google.com, December 2026).
  function readImage(img) {
    return new Promise(function (resolve, reject) {
      if (!img.naturalWidth) { reject(new Error('not loaded')); return; }
      try {
        var canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        canvas.toBlob(function (blob) { if (blob) resolve(blob); else reject(new Error('no pixels')); }, 'image/png');
      } catch (e) {
        reject(e);
      }
    }).catch(function () {
      return window.fetch(img.src).then(function (res) {
        if (!res.ok) throw new Error('fetch failed');
        return res.blob();
      });
    }).then(function (blob) {
      return blob.arrayBuffer().then(function (buffer) { return { buffer: buffer, type: blob.type || 'image/png' }; });
    });
  }

  function toggleNamed(chip, label) {
    var cfg = state.config.mirror;
    var toggles = chip.querySelectorAll(cfg.immersiveToggle);
    for (var i = 0; i < toggles.length; i++) {
      if ((toggles[i].textContent || '').trim().toLowerCase() === label) return toggles[i];
    }
    return null;
  }

  // Ask pageMain.js (page world) for the source in the chip's code editor.
  function askPageForSource(index) {
    return new Promise(function (resolve) {
      var nonce = Math.random().toString(36).slice(2);
      function onMessage(event) {
        var data = event.data;
        if (event.source !== window || !data || data.source !== 'llm2shell-main' || data.nonce !== nonce) return;
        window.removeEventListener('message', onMessage);
        resolve(typeof data.code === 'string' ? data.code : null);
      }
      window.addEventListener('message', onMessage);
      window.postMessage({ source: 'llm2shell', type: 'read-immersive', index: index, nonce: nonce }, '*');
      later(function () { window.removeEventListener('message', onMessage); resolve(null); }, 800);
    });
  }

  function readImmersive(chip, index) {
    var code = toggleNamed(chip, 'code');
    var preview = toggleNamed(chip, 'preview');
    var wasPreview = preview && /checked/.test(preview.className);
    var button = code && (code.querySelector('button') || code);
    if (!button) return Promise.resolve(null);
    button.click();
    var tries = 0;
    function attempt() {
      return askPageForSource(index).then(function (source) {
        if (source || ++tries >= 8) return source;
        return new Promise(function (r) { later(r, 400); }).then(attempt);
      });
    }
    return attempt().then(function (source) {
      if (wasPreview) { var back = preview.querySelector('button') || preview; back.click(); }
      return source;
    });
  }

  function slug(text) {
    return String(text || 'gemini-page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'gemini-page';
  }

  function sendMedia(chatId, messageId, items) {
    if (!items.length) return;
    quietRuntime({ type: 'awt:media.put', chatId: chatId, messageId: messageId, items: items });
  }

  // Queue work so only one preview is switched at a time.
  function enqueue(job) {
    media.pending++;
    media.queue = media.queue.then(job).catch(function () {}).then(function () { media.pending--; });
  }

  function scanMedia() {
    var cfg = state.config.mirror;
    if (!cfg || !cfg.images || !state.connected || !state.desktops || geminiBusy()) return;
    var chatId = chatIdFromUrl();
    var nodes = document.querySelectorAll(cfg.turn);
    var chips = Array.prototype.slice.call(document.querySelectorAll(cfg.immersive));
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].matches(cfg.user)) continue;
      var messageId = 'm' + i;
      Array.prototype.forEach.call(nodes[i].querySelectorAll(cfg.images), function (img) {
        if (!img.src || !img.naturalWidth) return; // still loading
        var seenKey = chatId + '|' + img.src;
        if (media.seen.has(seenKey)) return;
        media.seen.add(seenKey);
        enqueue(function () {
          return readImage(img).then(function (file) {
            return sha1(file.buffer).then(function (hash) {
              var ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
              sendMedia(chatId, messageId, [{ kind: 'image', hash: hash, name: 'gemini-image-' + hash.slice(0, 10) + '.' + ext,
                type: file.type, data: toBase64(file.buffer), title: (img.alt || '').replace(/^,\s*/, '') }]);
            });
          }).catch(function () { media.seen.delete(seenKey); });
        });
      });
      Array.prototype.forEach.call(nodes[i].querySelectorAll(cfg.immersive), function (chip) {
        var titleEl = chip.querySelector(cfg.immersiveTitle);
        var title = titleEl ? titleEl.textContent.trim() : ai() + ' page';
        if (media.chips.get(chip) === chatId + '|' + title) return;
        media.chips.set(chip, chatId + '|' + title);
        var index = chips.indexOf(chip);
        enqueue(function () {
          return readImmersive(chip, index).then(function (source) {
            if (!source) { media.chips.delete(chip); return; }
            var bytes = new window.TextEncoder().encode(source);
            return sha1(bytes).then(function (hash) {
              sendMedia(chatId, messageId, [{ kind: 'html', hash: hash, name: slug(title) + '-' + hash.slice(0, 8) + '.html',
                type: 'text/html', text: source, title: title }]);
            });
          });
        });
      });
    }
  }

  function resetMediaScan() {
    media.seen = new Set();
    media.chips = new WeakMap();
  }

  function queuedNow() {
    var all = [state.aside, hasQueue() ? state.queued : null].filter(Boolean);
    if (!all.length) return null;
    return { text: all.map(function (q) { return q.text; }).filter(Boolean).join('\n\n'), files: all.reduce(function (n, q) { return n.concat(q.files.map(function (f) { return f.name; })); }, []) };
  }
  function tabState() {
    return {
      // Gemini answering, or a command running or on its way back to it.
      working: geminiBusy() || Boolean((state.outgoing && state.outgoing.again) || (state.autoSend && state.autoSend.pending) || (state.autoRun && state.autoRun.pending) || state.held.length || state.draft || state.aside),
      // Whose turn it is: the AI's, WebLLM's (a command runs, or its result is
      // on its way), yours, or nobody's.
      turn: whoseTurn(),
      // Why the AI did not take your last message, after all that could be tried.
      unsent: state.unsent ? state.unsent.why : '',
      // A message in this chat that was not sent from this PC.
      foreign: state.foreign ? state.foreign.text : '',
      queued: queuedNow(),
      model: currentModel(),
      resultsAsText: Boolean(state.resultsAsText),
      // On/off switches next to the message box (DeepSeek's DeepThink and Search).
      switches: currentSwitches(),
      site: state.config.site,
      title: chatTitle(),
      url: window.location.href,
      chatId: chatIdFromUrl(),
      agentic: Boolean(state.autoRun && state.autoRun.unrestricted),
      autoRun: isReadOnlyAutoRun(state.autoRun),
      folderWrites: Boolean(state.autoRun && state.autoRun.folderScope),
      autoSend: Boolean(state.autoSend),
      busy: geminiBusy(),
      connected: state.connected,
      allowAnyCommand: state.allowAnyCommand,
      sessionId: state.sessionId,
      workspace: currentWorkspace(),
      sessions: state.sessions.map(function (s) { return { id: s.id, name: s.name || s.id, type: s.type, cwd: s.cwd || '' }; }),
      // Something on the page the user should look at (an error, signed
      // out, no message box), and whether the tab is in the background.
      problem: pageProblem(),
      // 'human' while the site asks whether you are human, and whether its
      // message box is there: the app shows the page, or waits for it.
      needs: humanCheck() ? 'human' : '',
      ready: Boolean(findInput()),
      // This version can send the instructions with the first message.
      briefs: true,
      hidden: Boolean(document.hidden),
      // This account does not have the chat at this address.
      missing: stored.missing > 1 && stored.chatId === chatIdFromUrl() && !stored.turns && !document.querySelector(state.config.mirror.turn),
      // The site's own count of this chat's tokens, where it gives one.
      usage: state.config.contextMax && stored.chatId === chatIdFromUrl() && typeof stored.tokens === 'number'
        ? { tokens: stored.tokens, max: state.config.contextMax } : null
    };
  }

  // Errors the sites show: in alerts, toasts and error banners. Text inside
  // replies is never read here (the AI may be talking about an error).
  var PROBLEM_TEXT = /something went wrong|an error occurred|error (occurred|generating)|network error|connection (was )?(lost|interrupted)|unable to (load|connect|reach)|failed to (load|send|generate|fetch)|try again later|too many (requests|messages)|rate limit|usage limit|you(’|')ve (hit|reached)|reached (your|the) (\w+ )?limit|at capacity|temporarily unavailable|session (has )?expired|(log|sign) ?in again|verify you are (a )?human|are you a robot|you('|’)re offline|no internet/i;
  var PROBLEM_PLACES = '[role="alert"], [role="alertdialog"], [aria-live="assertive"], [data-testid*="error"], [class*="error-message"], [class*="errorMessage"], [class*="snackbar"], [class*="toast"]';
  // The site asks whether you are human. Only you can answer that: WebLLM
  // points you to the page, and sends nothing until it is done.
  function humanCheck() {
    var frames = document.querySelectorAll('iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"]');
    return Array.from(frames).some(function (frame) {
      return frame.offsetWidth >= 250 && frame.offsetHeight >= 250 && window.getComputedStyle(frame).visibility !== 'hidden';
    });
  }
  function pageProblem() {
    if (state.foreign) return foreignText();
    if (state.unsent) return state.unsent.why;
    if (humanCheck()) return ai() + ' asks you to confirm that you are human. Do that on its page, and the chat goes on.';
    if (!findInput()) {
      if (!mirror.noInputSince) mirror.noInputSince = Date.now();
      if (Date.now() - mirror.noInputSince > 8000) {
        return 'The ' + ai() + ' message box is not on the page: the chat may still be loading, signed out, or showing an error.';
      }
    } else {
      mirror.noInputSince = 0;
    }
    // Some sites (DeepSeek) draw a chat's messages only while its tab is in
    // front: in a background tab the page stays empty, so neither the app nor
    // Agentic mode can read it. Say so instead of showing an empty chat.
    if (state.config.drawsOnlyWhenShown && tabHidden() && chatIdFromUrl() !== 'new' && state.config.mirror &&
        !document.querySelector(state.config.mirror.turn) && !(state.config.history && stored.turns && !stored.failed)) {
      if (!mirror.blankSince) mirror.blankSince = Date.now();
      if (Date.now() - mirror.blankSince > 4000) {
        return ai() + ' only shows this chat while its tab is in front. Bring the ' + ai() + ' tab to the front in your browser (its window can stay behind others).';
      }
    } else {
      mirror.blankSince = 0;
    }
    var places = document.querySelectorAll(PROBLEM_PLACES);
    for (var i = 0; i < places.length; i++) {
      var node = places[i];
      if (insidePanel(node) || node.closest(state.config.autoRun ? state.config.autoRun.response : 'model-response')) continue;
      var text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text.length < 300 && PROBLEM_TEXT.test(text)) return ai() + ' shows: "' + text.slice(0, 160) + '"';
    }
    return '';
  }

  function reportTabState(force) {
    if (!state.config.mirror) return;
    var current = tabState();
    var json = JSON.stringify(current);
    var now = Date.now();
    // A heartbeat every few seconds refills the list after the extension's
    // service worker restarts, and tells the app the page is awake.
    if (!force && json === mirror.stateJson && now - mirror.lastBeat < 5000) return;
    mirror.stateJson = json;
    mirror.lastBeat = now;
    quietRuntime({ type: 'awt:tab.state', state: Object.assign({ beat: now }, current) });
  }

  function turnFromNode(node, index, cfg, last, busy) {
    var isUser = node.matches(cfg.user);
    var think = !isUser && typeof cfg.thinking === 'function' ? cfg.thinking(node) : null;
    var signature = (node.textContent || '').length + ':' + node.querySelectorAll('img').length + ':' + (think ? think.done + ':' + think.seconds : '');
    var cached = mirror.cache.get(node);
    var markdown, thinking;
    if (cached && cached.signature === signature) {
      markdown = cached.markdown;
      thinking = cached.thinking;
    } else {
      var body = node.querySelector(isUser ? cfg.userText : cfg.responseBody) ||
        (!isUser && cfg.responseFallback ? node.querySelector(cfg.responseFallback) : null);
      markdown = body && window.LLM2ShellToMarkdown ? window.LLM2ShellToMarkdown(body) : '';
      thinking = think && think.el && window.LLM2ShellToMarkdown ? window.LLM2ShellToMarkdown(think.el) : '';
      mirror.cache.set(node, { signature: signature, markdown: markdown, thinking: thinking });
    }
    var files = [];
    if (isUser) {
      node.querySelectorAll(cfg.userFiles).forEach(function (el) {
        var name = (el.textContent || '').trim();
        if (name) files.push(name);
      });
      var images = node.querySelectorAll(cfg.userImages).length;
      for (var i = 0; i < images; i++) files.push('image');
    }
    var turn = {
      id: (isUser ? 'u' : 'm') + index,
      role: isUser ? 'user' : 'model',
      markdown: markdown,
      files: files,
      done: isUser || !(last && busy)
    };
    if (think) {
      turn.thinking = thinking;
      turn.thinkSecs = think.seconds;
      turn.thinkDone = think.done || Boolean(markdown);
    }
    return turn;
  }

  // ChatGPT keeps only the turns near the viewport in the page and drops the
  // rest, so a turn's position changes as you scroll. Where the site gives
  // each turn a key, number turns by key instead: the first ones seen count
  // up from 0, ones that appear above them later count down from -1.
  function turnIndexes(nodes, cfg) {
    if (!cfg.key) return Array.prototype.map.call(nodes, function (_, i) { return i; });
    var keys = Array.prototype.map.call(nodes, function (node) { return node.getAttribute(cfg.key) || ''; });
    var order = mirror.order;
    var first = -1;
    for (var i = 0; i < keys.length; i++) if (order.has(keys[i])) { first = i; break; }
    if (first === -1) {
      keys.forEach(function (key) { order.set(key, ++mirror.max); });
    } else {
      for (var j = first - 1; j >= 0; j--) if (!order.has(keys[j])) order.set(keys[j], --mirror.min);
      for (var k = first + 1; k < keys.length; k++) if (!order.has(keys[k])) order.set(keys[k], ++mirror.max);
    }
    return keys.map(function (key) { return order.get(key); });
  }

  // ------------------------------------------------------ stored history
  // A site that draws a chat only while its tab shows (DeepSeek) can give
  // the chat as data instead. In a background tab with nothing drawn, the
  // mirror and Agentic mode read that.
  var stored = { chatId: null, turns: null, title: '', at: 0, loading: false, failed: false, els: new Map() };
  function historyMode() {
    var cfg = state.config;
    if (!cfg.history || !cfg.mirror || !tabHidden() || chatIdFromUrl() === 'new') return false;
    return !document.querySelector(cfg.mirror.turn);
  }
  function refreshHistory() {
    var id = chatIdFromUrl();
    if (stored.chatId !== id) stored = { chatId: id, turns: null, title: '', at: 0, loading: false, failed: false, els: new Map() };
    var last = stored.turns && stored.turns[stored.turns.length - 1];
    var every = geminiBusy() || (last && !last.done) ? 1500 : 8000;
    if (stored.missing === 1) every = 1500; // asked twice: a new chat can take a moment
    if (state.replyDoneAt > stored.at) every = 600; // a reply just ended: its final text and count
    if (stored.loading || Date.now() - stored.at < every) return;
    stored.loading = true;
    var mine = stored;
    state.config.history(id).then(function (res) {
      if (stored !== mine) return;
      mine.turns = res.turns;
      mine.title = res.title || '';
      mine.tokens = typeof res.tokens === 'number' ? res.tokens : null;
      mine.failed = false;
      mine.missing = 0;
    }, function (error) {
      if (stored !== mine) return;
      mine.failed = true;
      mine.missing = error && error.missing ? (mine.missing || 0) + 1 : 0;
    }).then(function () {
      mine.loading = false;
      mine.at = Date.now();
    });
  }
  // DeepSeek's latest finished reply as an element the Agentic code can read:
  // its code blocks marked up the way the page draws them. The same reply
  // keeps the same element, so it runs once.
  function storedReply() {
    var turns = stored.turns;
    var last = turns && turns[turns.length - 1];
    if (!last || last.user || !last.done) return null;
    var key = last.key + ':' + last.markdown.length;
    var el = stored.els.get(key);
    if (el) return el;
    el = document.createElement('div');
    el.dataset.awtKey = last.key;
    var fence = /```([^\n`]*)\n([\s\S]*?)```/g;
    var at = 0;
    var match;
    var text = function (t) { if (t.trim()) { var p = document.createElement('p'); p.textContent = t.trim(); el.appendChild(p); } };
    while ((match = fence.exec(last.markdown))) {
      text(last.markdown.slice(at, match.index));
      var block = document.createElement('div');
      block.className = 'md-code-block';
      var banner = document.createElement('div');
      banner.className = 'md-code-block-banner';
      var label = document.createElement('span');
      label.textContent = match[1].trim() || 'text';
      banner.appendChild(label);
      var pre = document.createElement('pre');
      pre.textContent = match[2].replace(/\n$/, '');
      block.appendChild(banner);
      block.appendChild(pre);
      el.appendChild(block);
      at = fence.lastIndex;
    }
    text(last.markdown.slice(at));
    stored.els.set(key, el);
    return el;
  }

  // A site whose page draws only the messages near the view (DeepSeek) gives
  // the whole chat as data. Every turn comes from there; the turns the page
  // has drawn take their place in it (matched by the page's keys, which are
  // the site's message ids; a message you just sent has a temporary key and
  // follows the turn before it), and the page gives the reply being written.
  function fullMode() {
    var cfg = state.config;
    return Boolean(cfg.history && cfg.mirror && cfg.mirror.full && chatIdFromUrl() !== 'new');
  }
  function storedTurn(t, i, last, busy) {
    var turn = { id: (t.user ? 'u' : 'm') + i, role: t.user ? 'user' : 'model', markdown: t.markdown, files: t.files || [],
      done: t.user || (t.done && !(last && busy)) };
    if (!t.user && t.thinking) { turn.thinking = t.thinking; turn.thinkSecs = Math.round(t.thinkSecs || 0); turn.thinkDone = true; }
    return turn;
  }
  function fullTurns(busy) {
    var cfg = state.config.mirror;
    var list = stored.turns || [];
    var at = {};
    list.forEach(function (t, i) { at[t.key] = i; });
    var out = list.map(function (t, i) { return storedTurn(t, i, i === list.length - 1, busy); });
    var nodes = document.querySelectorAll(cfg.turn);
    var keys = Array.prototype.map.call(nodes, function (n) { return n.getAttribute(cfg.key) || ''; });
    var known = function (k) { return /^\d+$/.test(k) && at[k] != null; };
    var first = -1;
    for (var i = 0; i < keys.length; i++) if (known(keys[i])) { first = i; break; }
    var prev = (first === -1 ? list.length : at[keys[first]] - first) - 1;
    for (var j = 0; j < nodes.length; j++) {
      var pos = known(keys[j]) ? at[keys[j]] : prev + 1;
      prev = pos;
      if (pos < 0) continue;
      var lastNode = j === nodes.length - 1;
      var live = turnFromNode(nodes[j], pos, cfg, lastNode, busy);
      var have = list[pos];
      // A finished turn from the data has the site's own Markdown: keep it.
      if (have && have.done && have.user === (live.role === 'user') && !(lastNode && busy)) continue;
      // The page may not show a finished reply's thinking time.
      if (have && !have.user && live.thinking != null && live.thinkSecs == null && have.thinkSecs) live.thinkSecs = Math.round(have.thinkSecs);
      out[pos] = live;
    }
    return out.filter(Boolean);
  }

  function collectTurns(busy) {
    if (fullMode() && stored.turns && stored.chatId === chatIdFromUrl()) return fullTurns(busy);
    if (historyMode()) {
      var list = stored.turns || [];
      return list.map(function (t, i) {
        return { id: (t.user ? 'u' : 'm') + i, role: t.user ? 'user' : 'model', markdown: t.markdown, files: t.files, done: t.user || (t.done && !(i === list.length - 1 && busy)) };
      });
    }
    var cfg = state.config.mirror;
    var nodes = document.querySelectorAll(cfg.turn);
    var indexes = turnIndexes(nodes, cfg);
    var turns = [];
    for (var i = 0; i < nodes.length; i++) turns.push(turnFromNode(nodes[i], indexes[i], cfg, i === nodes.length - 1, busy));
    return turns;
  }

  function lastTurnKey() {
    var cfg = state.config.mirror;
    if (!cfg || !cfg.key) return '';
    var nodes = document.querySelectorAll(cfg.turn);
    return nodes.length ? nodes[nodes.length - 1].getAttribute(cfg.key) || '' : '';
  }

  function sentKey(turn) {
    return turn.markdown + '\u0000' + turn.done + '\u0000' + turn.files.join('|') +
      (turn.thinking != null ? '\u0000' + turn.thinking + '\u0000' + turn.thinkSecs + '\u0000' + turn.thinkDone : '');
  }

  function updateMirror() {
    noteReplyEnd();
    if (!state.config.mirror) return;
    var fromStore = historyMode();
    var full = fullMode();
    if (fromStore || full) { refreshHistory(); checkOrigins(); }
    if (fromStore && !stored.turns) return;
    var whole = full && stored.turns && stored.chatId === chatIdFromUrl();
    // Moving between the drawn page and the stored chat sends everything again.
    var source = whole ? 'full' : fromStore ? 'stored' : 'page';
    if (mirror.source !== source) { mirror.source = source; mirror.chatId = undefined; }
    var busy = geminiBusy();
    var chatId = chatIdFromUrl();
    var keyed = Boolean(state.config.mirror.key) && source === 'page';
    if (chatId !== mirror.chatId) {
      mirror.order = new Map();
      mirror.min = 0;
      mirror.max = -1;
    }
    // Keyed turns: an edit or regenerate removes the latest turn (scrolling
    // only drops turns far from the bottom). Unkeyed: fewer turns than before.
    var lastKey = keyed ? lastTurnKey() : '';
    var lastGone = keyed && mirror.lastKey && lastKey !== mirror.lastKey && !document.querySelector('[' + state.config.mirror.key + '="' + mirror.lastKey.replace(/"/g, '\\"') + '"]');
    if (lastGone && chatId === mirror.chatId) {
      mirror.order = new Map();
      mirror.min = 0;
      mirror.max = -1;
    }
    var turns = collectTurns(busy);
    // A new chat, or turns removed by an edit or regenerate: send everything.
    var reset = chatId !== mirror.chatId || (keyed ? lastGone : turns.length < mirror.count);
    mirror.lastKey = lastTurnKey();
    if (reset) {
      mirror.chatId = chatId;
      mirror.sent = new Map();
    }
    var changed = turns.filter(function (turn) {
      return mirror.sent.get(turn.id) !== sentKey(turn);
    });
    if (!reset && !changed.length && busy === mirror.busy) return;
    changed.forEach(function (turn) {
      mirror.sent.set(turn.id, sentKey(turn));
    });
    mirror.count = turns.length;
    mirror.busy = busy;
    quietRuntime({ type: 'awt:chat.update', chatId: chatId, reset: reset, busy: busy, whole: source !== 'page', messages: reset ? turns : changed });
    reportTabState();
  }

  // ChatGPT keeps a draft of what was typed on its start page and can put it
  // back once a new chat moves to its own address, though it was sent. Clear
  // the box when it fills again with the message just sent.
  function clearRestoredDraft(text) {
    if (!text || !text.trim()) return;
    [1000, 2500, 5000, 9000].forEach(function (delay) {
      later(function () {
        var input = findInput();
        if (!input || !inputHolds(input, text)) return;
        try {
          input.focus();
          selectContents(input);
          document.execCommand('delete', false, null);
        } catch (e) { /* left as it is */ }
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, delay);
    });
  }

  // Put text (and files) in the composer and press Send once it is ready.
  // A note the desktop app asked to pass on with the next message, which
  // the app keeps out of its view: "(WebLLM note: ...)".
  function withHiddenNote(text) {
    if (!state.hiddenNote) return text;
    var out = String(text || '').replace(/\s+$/, '') + '\n\n' + state.hiddenNote;
    state.hiddenNote = '';
    return out;
  }

  // `again`: how many times this message went out before.
  function sendFromDesktop(text, files, respond, tries, wait, again) {
    if (state.foreign) { respond({ ok: false, message: foreignText(), code: 'foreign' }); return; }
    if (!tries) text = withHiddenNote(text);
    var config = state.config.autoSend;
    var input = findInput();
    var composer = input && config && input.closest(config.composer);
    if (!composer) {
      // A page that just opened may still be building its message box; in a
      // background tab that can take much longer.
      if ((tries || 0) < (tabHidden() ? 150 : 25)) { later(function () { sendFromDesktop(text, files, respond, (tries || 0) + 1, wait, again); }, 200); return; }
      respond({ ok: false, message: 'The ' + ai() + ' message box was not found.' });
      return;
    }
    // A new chat's first message can arrive while the answer to the briefing
    // is still closing on the page: wait for it.
    if (wait > 0 && composer.querySelector(config.busy)) { later(function () { sendFromDesktop(text, files, respond, (tries || 0) + 1, wait - 1, again); }, 250); return; }
    if (composer.querySelector(config.busy)) { respond({ ok: false, message: ai() + ' is still answering. Wait for it, or press Stop.' }); return; }
    if (composer.querySelector(config.attachment)) {
      respond({ ok: false, message: ai() + ' already has a file in its message box. Send or remove it in the browser first.' });
      return;
    }
    text = String(text || '');
    files = files || [];
    if (!text.trim() && !files.length) { respond({ ok: false, message: 'The message is empty.' }); return; }

    // A result of ours still in the box makes way, and goes with the next message.
    if (state.draft) { state.held = state.draft.recs.concat(state.held); state.draft = null; }

    function typeAndSend(attachments, note) {
      input.focus();
      typeMessage(input, text);
      var attempts = 0;
      var retypes = 0;
      var retries = { tries: 0 };
      var settle = attachments ? SETTLE_POLLS : 0; // see typeAndSubmit
      (function submit() {
        // A page that is still starting up can swap its message box, or put
        // back a saved draft, after we typed. Never send what we did not type.
        if (!attachments && (!input.isConnected || !inputHolds(input, text))) {
          var fresh = findInput();
          if (fresh && config.composer && fresh.closest(config.composer)) { input = fresh; composer = fresh.closest(config.composer); }
          if (++retypes > 10) {
            respond({ ok: false, message: ai() + ' kept changing its message box. The message was not sent.' });
            return;
          }
          typeMessage(input, text);
          later(submit, 300);
          return;
        }
        var broken = attachments && failedUpload(composer, config);
        if (broken) {
          if (retryUpload(broken, retries)) { later(submit, 3000); return; }
          respond({ ok: false, message: ai() + ' could not take a file (' + broken.reason + ') after ' + retries.tries + ' tries. Retry it in the ' + ai() + ' tab, or send it again.' });
          return;
        }
        var button = composer.querySelector(config.sendButton);
        var uploading = attachments && uploadingNow(composer, config);
        if (!uploading && button && button.offsetParent !== null && !button.matches(':disabled, [aria-disabled="true"]')) {
          if (settle > 0) { settle--; later(submit, 250); return; }
          pressSend(composer, input, config, function (ok) {
            if (ok) { clearRestoredDraft(text); noteSent({ text: text, list: files, files: attachments, tries: again || 0 }); }
            respond(ok ? { ok: true, message: note || '' } :
              { ok: false, message: ai() + ' did not take the message after several tries. It is in the ' + ai() + ' tab; press Send there.' });
            later(updateMirror, 300);
          });
        } else if (++attempts < (tabHidden() ? 720 : attachments ? 480 : 40)) {
          later(submit, attachments ? 250 : 50);
        } else {
          respond({ ok: false, message: ai() + '’s Send button stayed disabled. The message is in the browser tab.' });
        }
      })();
    }

    if (!files.length) { typeAndSend(0); return; }
    var fileObjects = [];
    for (var i = 0; i < files.length; i++) {
      try {
        fileObjects.push(new window.File([base64Bytes(files[i].data)], files[i].name, { type: files[i].type || 'application/octet-stream' }));
      } catch (e) {
        respond({ ok: false, message: 'Could not read ' + files[i].name + '.' });
        return;
      }
    }
    attachFiles(fileObjects, composer, input, config, function (attached, failed, aborted) {
      if (aborted) { respond({ ok: false, message: 'The ' + ai() + ' message box changed while attaching files.' }); return; }
      if (!attached.length) { respond({ ok: false, message: ai() + ' did not accept ' + failed.join(', ') + '.' }); return; }
      typeAndSend(attached.length, failed.length ? ai() + ' did not accept ' + failed.join(', ') + '.' : '');
    });
  }

  function setAgenticFromDesktop(on, respond, why) {
    if (!on) {
      if (state.autoRun && state.autoRun.unrestricted) {
        setAutoRun(false);
        appendOut('[LLM2Shell] Agentic mode was turned off from the desktop app.\n', 'stdout');
      }
      respond({ ok: true });
      return;
    }
    if (state.autoRun && state.autoRun.unrestricted) { respond({ ok: true }); return; }
    var url = window.location.href;
    sendRuntime({ type: 'awt:status', waitForBridge: true }, function (reply) {
      if (!sameChat(url, window.location.href)) { respond({ ok: false, message: 'The tab moved to another chat.' }); return; }
      if (!reply || !reply.connected) { respond({ ok: false, message: 'The tab is not connected to the bridge.' }); return; }
      setConnected(true);
      state.allowAnyCommand = reply.allowAnyCommand === true;
      if (!state.allowAnyCommand) {
        respond({ ok: false, message: 'The bridge does not allow Agentic mode. Restart it with `npm run start:agentic`.' });
        return;
      }
      setAutoRun(true, null, true);
      if (state.config.autoSend && !state.autoSend) setAutoSend(true);
      if (why === 'restore') resumeStep();
      appendOut(why === 'restore'
        ? '[WebLLM] Agentic mode is back on for this chat, as you left it.\n'
        : '[LLM2Shell] Agentic mode and Auto-send output were turned on from the desktop app.\n', 'stderr');
      respond({ ok: true });
    });
  }

  // The app's Stop button: stop Gemini's answer and the step in progress.
  // Agentic mode stays on for the next message.
  function stopWork() {
    var stopped = [];
    var stopButton = busyButton();
    if (stopButton) { stopButton.click(); stopped.push('answer'); }
    var autoRun = state.autoRun;
    if (autoRun) {
      // A reply cut off mid-command must never run: mark it as handled.
      var latest = latestGeminiResponse();
      if (latest) autoRun.seen.add(latest);
      autoRun.candidate = null;
      if (autoRun.pending) { autoRun.pending = null; stopped.push('step'); }
    }
    // A command still running keeps running on the computer, but its
    // result is not sent back, so Gemini does not carry on.
    if (state.autoSend && state.autoSend.pending) {
      state.autoSend.pending = null;
      if (stopped.indexOf('step') === -1) stopped.push('step');
    }
    if (state.outgoing) state.outgoing = null;
    saveStep(null);
    if (state.held.length || state.draft) { dropHeld(); if (stopped.indexOf('step') === -1) stopped.push('step'); }
    if (!stopped.length) return { ok: false, message: ai() + ' is not working on anything right now.' };
    appendOut('[LLM2Shell] Stopped from the desktop app' + (stopped.indexOf('step') !== -1 ? '; the current step’s result will not be sent' : '') + '.\n', 'stdout');
    reportTabState(true);
    return { ok: true, stopped: stopped };
  }

  function handleTabRequest(message, respond) {
    var payload = message.payload || {};
    var done = function (result) {
      respond(result);
      reportTabState(true);
    };
    switch (message.action) {
      case 'history':
        mirror.chatId = undefined;
        resetMediaScan();
        updateMirror();
        done({ ok: true });
        return;
      case 'send': {
        var first = payload.text;
        // A new chat's first message carries the Agentic instructions.
        if (payload.brief === true) {
          if (!state.autoRun || !state.autoRun.unrestricted) { done({ ok: false, message: 'Agentic mode is not on in this chat.' }); return; }
          first = window.LLM2ShellFirstMessage(withHiddenNote(first), (payload.files || []).map(function (f) { return f.name; }), autoRunAnyPrompt(true));
        }
        sendFromDesktop(first, payload.files, done, 0, payload.wait === true ? 80 : 0);
        return;
      }
      // You say that the messages from elsewhere in this chat are yours.
      case 'trust':
        trustChat();
        done({ ok: true });
        return;
      case 'stop':
        done(stopWork());
        return;
      case 'agentic':
        setAgenticFromDesktop(payload.on === true, done);
        return;
      case 'inspect':
        inspectStep(payload, done);
        return;
      case 'autosend':
        if (state.config.autoSend) setAutoSend(payload.on === true);
        done({ ok: true });
        return;
      case 'prompt':
        sendFromDesktop(promptText(), [], done);
        return;
      // Run from the desktop app on a code block, as if Run were pressed on it
      // here: you run it, and with Auto-send on its result goes back to the AI.
      case 'run': {
        var command = String(payload.command || '');
        if (!command.trim()) { done({ ok: false, message: 'Nothing to run.' }); return; }
        runCommand(command, String(payload.lang || ''), true, null, true);
        done({ ok: true });
        return;
      }
      case 'queue': {
        var text = String(payload.text || '');
        var files = Array.isArray(payload.files) ? payload.files : [];
        if (!text.trim() && !files.length) { done({ ok: false, message: 'The message is empty.' }); return; }
        state.queued = {
          text: [state.queued.text, text].filter(function (t) { return t && t.trim(); }).join('\n\n'),
          files: state.queued.files.concat(files)
        };
        done({ ok: true });
        return;
      }
      case 'unqueue':
        state.queued = { text: '', files: [] };
        done({ ok: true });
        return;
      case 'models':
        listModels(done);
        return;
      // Settings from the desktop app: results as text or a .md file, and a
      // note to pass on with the next message.
      case 'prefs':
        if (typeof payload.resultsAsText === 'boolean') state.resultsAsText = payload.resultsAsText;
        if (payload.note) state.hiddenNote = [state.hiddenNote, '(WebLLM note: ' + String(payload.note).replace(/[()]/g, '') + ')'].filter(Boolean).join(' ');
        done({ ok: true, resultsAsText: state.resultsAsText });
        return;
      case 'switch':
        if (geminiBusy()) { done({ ok: false, message: 'Wait for ' + ai() + ' to finish before changing this.' }); return; }
        setSwitch(String(payload.id || ''), payload.on === true, done);
        return;
      case 'model':
        if (geminiBusy()) { done({ ok: false, message: 'Wait for ' + ai() + ' to finish before switching models.' }); return; }
        selectModel(String(payload.id || ''), done);
        return;
      case 'session': {
        // The desktop app's Open folder creates a session in the bridge and
        // hands it over here, before this tab's session list has caught up.
        var given = payload.session && payload.session.id === payload.sessionId ? payload.session : null;
        var exists = state.sessions.some(function (s) { return s.id === payload.sessionId; });
        if (!exists && !given) { done({ ok: false, message: 'That terminal session does not exist.' }); return; }
        if (!exists) setSessions(state.sessions.concat([given]));
        state.sessionId = payload.sessionId;
        if (payload.workspace !== undefined) {
          state.workspace = payload.workspace ? String(payload.workspace) : '';
          state.workspaceSession = payload.sessionId;
        }
        var sel = state.panel && state.panel.querySelector('.awt-session');
        if (sel) sel.value = payload.sessionId;
        if (!exists) sendRuntime({ type: 'awt:sessions' });
        reportTabState(true);
        done({ ok: true, sessionId: state.sessionId, workspace: currentWorkspace() });
        return;
      }
      default:
        done({ ok: false, message: 'Unknown request: ' + message.action });
    }
  }

  // ------------------------------------------------------------------ install
  function install(config) {
    state.config = config || {};
    if (!document.body) {
      setTimeout(function () { install(config); }, 300);
      return;
    }
    buildPanel();
    loadInsertMode();
    if (state.config.autoSend) {
      window.addEventListener('popstate', resetModesForNavigation);
      if (window.navigation) window.navigation.addEventListener('currententrychange', resetModesForNavigation);
    }

    try {
      chrome.runtime.onMessage.addListener(onMessage);
      sendRuntime({ type: 'awt:status' }, function (r) {
        if (r && typeof r.connected === 'boolean') setConnected(r.connected);
        if (r && typeof r.desktops === 'number') state.desktops = r.desktops;
      });
      sendRuntime({ type: 'awt:sessions' });
      // While the bridge is away, nudge the extension every few seconds: the
      // browser puts its background worker to sleep, and a message wakes it
      // to try the bridge again, so the desktop app connects soon after it
      // opens.
      var nudge = function () {
        if (state.connected) return;
        sendRuntime({ type: 'awt:status' }, function (r) {
          if (r && typeof r.connected === 'boolean' && r.connected !== state.connected) setConnected(r.connected);
        });
      };
      setInterval(nudge, 1500);
      // Coming back to the tab or the window nudges at once.
      document.addEventListener('visibilitychange', function () { if (!document.hidden) nudge(); });
      window.addEventListener('focus', nudge);
      state.lastChatUrl = window.location.href;
      scheduleAgenticRestore();
    } catch (e) {
      // Not running as an extension (e.g. manual injection): stay usable but
      // without a Bridge connection.
      setConnected(false);
    }

    // Streaming replies fill an already-mounted <code> with text instead of
    // adding a new <pre>. Without re-checking on text mutations those blocks are
    // seen once while empty and never get a toolbar.
    function recheck(node) {
      if (!node) return;
      var el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
      if (!el || el.nodeType !== 1) return;
      var pre = el.tagName === 'PRE' ? el : el.closest ? el.closest('pre') : null;
      if (pre && pre.getAttribute('data-awt') !== '1') processPre(pre);
    }

    var pendingMuts = [];
    var flushScheduled = false;
    function flushObserver() {
      flushScheduled = false;
      var batch = pendingMuts;
      pendingMuts = [];
      for (var i = 0; i < batch.length; i++) {
        var mut = batch[i];
        if (insidePanel(mut.target)) continue;
        if (mut.type === 'characterData') {
          recheck(mut.target);
          continue;
        }
        var added = mut.addedNodes;
        if (!added) continue;
        for (var j = 0; j < added.length; j++) {
          if (insidePanel(added[j])) continue;
          if (added[j].nodeType === 1) scan(added[j]);
          else if (added[j].nodeType === 3) recheck(added[j]);
        }
      }
    }
    // Debounce: in a real browser collapse every mutation burst into a single
    // pass per animation frame (requestAnimationFrame). Without this, a streamed
    // reply / output chunk triggers one full page re-scan per character, and the
    // panel's own growth would reflow O(n^2). Where rAF is unavailable (jsdom /
    // tests) fall back to flushing synchronously so behaviour is unchanged.
    var hasRAF = typeof requestAnimationFrame === 'function';
    var observer = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) pendingMuts.push(muts[i]);
      if (flushScheduled) return;
      flushScheduled = true;
      if (hasRAF) requestAnimationFrame(flushObserver);
      else flushObserver();
    });
    try {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    } catch (e) {}

    scan(document);
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      scan(document);
      if (tries >= 10) clearInterval(timer);
    }, 1000);

    // Desktop app mirror: poll instead of observing, so a long streamed
    // reply costs one Markdown pass per tick at most.
    if (state.config.mirror) {
      reportTabState(true);
      setInterval(function () {
        try {
          resetModesForNavigation();
          updateMirror();
          reportTabState();
          scanMedia();
          if (!state.autoRun) { checkFailedSend(); checkUnanswered(); }
          flushHeld();
          flushQueueIfIdle();
        } catch (e) { /* a page update mid-read; try again next tick */ }
      }, 600);
    }
  }

  // `LLM2Shell.debug()` in the page console explains why a block has no buttons:
  // detected language, whether it passed the shell check, and its text length.
  function debug() {
    var rows = [];
    var pres = document.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      var code = pre.querySelector('code') || pre;
      var text = code.innerText || code.textContent || '';
      var lang = detectLang(pre, code);
      rows.push({
        injected: pre.getAttribute('data-awt') === '1',
        lang: lang || '(none)',
        shell: shouldRun(lang, text),
        chars: text.length,
        head: text.replace(/\s+/g, ' ').slice(0, 60)
      });
    }
    if (console.table) console.table(rows);
    return rows;
  }

  window.LLM2Shell = {
    install: install,
    rescan: function () { scan(document); },
    debug: debug
  };
})();
