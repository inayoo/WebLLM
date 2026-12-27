// DeepSeek site profile. adapter.js runs first and defines window.LLM2Shell.
// Selectors read from chat.deepseek.com while signed in (December 2026). Most
// of DeepSeek's class names are generated; these use its named "ds-" classes,
// the page structure and the icons where nothing else marks an element.
(function () {
  // DeepSeek's round send button turns into Stop while it answers; only its
  // icon changes (a rounded square instead of an arrow).
  var STOP_ICON = 'path[d^="M2 4.88"]';
  var ROUND = '.ds-button--primary.ds-button--circle';

  // The open chat as DeepSeek stores it: a tree of messages (an edit starts a
  // branch), followed from the current message back to the first. Your
  // messages are REQUEST (and FILE) parts; DeepSeek's are THINK (left out) and
  // RESPONSE, in Markdown.
  function readHistory(chatId) {
    var token = null;
    try {
      var raw = window.localStorage.getItem('userToken');
      try { token = JSON.parse(raw).value || raw; } catch (e) { token = raw; }
    } catch (e) { /* no storage */ }
    if (!token) return Promise.reject(new Error('DeepSeek is signed out in this tab.'));
    return window.fetch('/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(chatId), {
      headers: { authorization: 'Bearer ' + token }
    }).then(function (r) { return r.json(); }).then(function (j) {
      var data = j && j.data && j.data.biz_data;
      if (!data || !Array.isArray(data.chat_messages)) {
        var error = new Error((j && j.msg) || 'DeepSeek sent no chat.');
        // It answered, and signed in: another account's chat, or a deleted one.
        error.missing = Boolean(j && j.code === 0);
        throw error;
      }
      var byId = {};
      data.chat_messages.forEach(function (m) { byId[m.message_id] = m; });
      var path = [];
      var current = byId[data.chat_session && data.chat_session.current_message_id];
      for (var guard = 0; current && guard < 100000; guard++) {
        path.unshift(current);
        current = current.parent_id != null ? byId[current.parent_id] : null;
      }
      var last = path[path.length - 1];
      return {
        title: (data.chat_session && data.chat_session.title) || '',
        // DeepSeek's own count of the chat so far (what its Usage cost shows).
        tokens: last && typeof last.accumulated_token_usage === 'number' ? last.accumulated_token_usage : null,
        turns: path.map(function (m) {
          var user = m.role === 'USER';
          var parts = m.fragments || [];
          var files = [];
          parts.forEach(function (f) { (f.files || []).forEach(function (file) { files.push(file.is_image ? 'image' : file.file_name || 'file'); }); });
          var think = user ? [] : parts.filter(function (f) { return f.type === 'THINK'; });
          return {
            key: String(m.message_id),
            user: user,
            markdown: parts.filter(function (f) { return f.type === (user ? 'REQUEST' : 'RESPONSE'); })
              .map(function (f) { return f.content || ''; }).join('\n\n'),
            // DeepThink's reasoning, and how long it took.
            thinking: think.map(function (f) { return f.content || ''; }).join('\n\n'),
            thinkSecs: think.reduce(function (sum, f) { return sum + (Number(f.elapsed_secs) || 0); }, 0),
            files: files,
            done: m.status === 'FINISHED'
          };
        })
      };
    });
  }
  window.LLM2Shell.install({
    site: 'deepseek',
    label: 'DeepSeek',
    newChatUrl: 'https://chat.deepseek.com/',
    autoSend: {
      // The box around the message, its attachments and its buttons: three
      // levels above the textarea.
      composer: 'div:has(> div > div > textarea):has(' + ROUND + ')',
      // One card per attached file.
      attachment: '.ds-animated-size-item',
      // A file DeepSeek could not take shows this on its card; clicking the
      // card tries again.
      failedUpload: /server busy|upload failed|failed to upload|network error|try again/i,
      uploadRetries: 10,
      // Send results as an attached .md file, falling back to text.
      attachResults: true,
      fileInput: 'input[type="file"]',
      uploading: '.ds-animated-size-item [role="progressbar"], .ds-animated-size-item .ds-loading',
      busy: ROUND + ':not(.ds-button--disabled) ' + STOP_ICON,
      sendButton: ROUND + ':not(.ds-button--disabled):not(:has(' + STOP_ICON + '))'
    },
    // The reply itself, not the DeepThink reasoning above it (.ds-think-content):
    // code in the reasoning never runs.
    autoRun: { response: '.ds-assistant-message-main-content', folderWrites: true },
    // A message DeepSeek did not take ("Validation failed") gets a yellow
    // round retry button; clicking it sends the message again.
    retrySend: '.ds-button--warning.ds-button--circle',
    refusedSend: /can no longer continue|start a new chat/i,
    // Every message gets an answer here, so one that got none did not arrive.
    // DeepSeek shows a message it did not take like any other, and says why
    // below it ("The image or file may violate terms"), often without a retry
    // button. What it says is in the message's item, outside this:
    answersAll: { message: '.ds-message' },
    // Regenerate under a reply: of its icon buttons only this one has
    // aria-disabled (under your own message, that one is Edit). Used when a
    // reply gets stuck repeating itself.
    regenerate: function (response) {
      var item = response.closest('[data-virtual-list-item-key]');
      return item && item.querySelector('.ds-button--icon[aria-disabled="false"]');
    },
    // DeepSeek lays out its messages only in a tab that is showing. In a
    // background tab the chat is read from the data DeepSeek's own page loads
    // it from, with this tab's sign-in; it stays in this browser and goes only
    // to the WebLLM app on this computer.
    drawsOnlyWhenShown: true,
    history: readHistory,
    // DeepSeek's context window, in tokens (its Usage cost gives the share).
    contextMax: 1048576,
    // DeepThink and Search are switches under the message box. The desktop
    // app shows them and can flip them.
    switches: {
      button: '.ds-toggle-button[aria-pressed]',
      items: [
        { id: 'deepthink', label: 'DeepThink', detail: 'Reasons before answering' },
        { id: 'search', label: 'Search', detail: 'Searches the web' }
      ]
    },
    // Mirror of the conversation for the desktop app. Messages are items of a
    // virtual list, and items far from view leave the page. Keys do not say
    // whose a message is (a new one is "-2" and its reply "2"; a chat loaded
    // from history counts 1, 2, 3...): yours holds your text, or only a
    // picture, and never DeepSeek's reply or reasoning. A reply that searches the
    // web starts with a "Found N web pages" block of site logos before any
    // text: those pictures are DeepSeek's (site_logo_img), never yours.
    mirror: {
      turn: '[data-virtual-list-item-key]',
      user: '[data-virtual-list-item-key]:has(.ds-collapsible-text):not(:has(.ds-markdown, .ds-think-content, .site_logo_img)), ' +
        '[data-virtual-list-item-key]:has(.ds-message img:not(.site_logo_img)):not(:has(.ds-markdown, .ds-think-content, .site_logo_img))',
      key: 'data-virtual-list-item-key',
      userText: '.ds-collapsible-text',
      userFiles: '.ds-message [class*="file-name"], .ds-message .ds-file-name',
      userImages: '.ds-message img:not(.site_logo_img)',
      responseBody: '.ds-assistant-message-main-content',
      responseFallback: '.ds-markdown:not(.ds-think-content .ds-markdown)',
      // The page draws only messages near the view; the whole chat comes from
      // DeepSeek's data, and the page gives the reply being written.
      full: true,
      // DeepThink's reasoning above a reply, under "Thinking…" or
      // "Thought for N seconds".
      thinking: function (node) {
        var box = node.querySelector('.ds-think-content');
        if (!box) return null;
        var head = box.parentElement ? (box.parentElement.innerText || box.parentElement.textContent || '').split('\n')[0] : '';
        var mins = /(\d+)\s*minute/i.exec(head);
        var secs = /(\d+(?:\.\d+)?)\s*second/i.exec(head);
        var done = /Thought for/i.test(head);
        return { el: box.querySelector('.ds-markdown') || box, done: done,
          seconds: done ? (mins ? Number(mins[1]) * 60 : 0) + (secs ? Number(secs[1]) : 0) : null };
      }
    },
    inputSelectors: [
      'textarea[placeholder*="DeepSeek"]',
      'textarea'
    ]
  });
})();
