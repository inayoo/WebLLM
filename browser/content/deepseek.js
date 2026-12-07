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
      if (!data || !Array.isArray(data.chat_messages)) throw new Error((j && j.msg) || 'DeepSeek sent no chat.');
      var byId = {};
      data.chat_messages.forEach(function (m) { byId[m.message_id] = m; });
      var path = [];
      var current = byId[data.chat_session && data.chat_session.current_message_id];
      for (var guard = 0; current && guard < 100000; guard++) {
        path.unshift(current);
        current = current.parent_id != null ? byId[current.parent_id] : null;
      }
      return {
        title: (data.chat_session && data.chat_session.title) || '',
        turns: path.map(function (m) {
          var user = m.role === 'USER';
          var parts = m.fragments || [];
          var files = [];
          parts.forEach(function (f) { (f.files || []).forEach(function (file) { files.push(file.is_image ? 'image' : file.file_name || 'file'); }); });
          return {
            key: String(m.message_id),
            user: user,
            markdown: parts.filter(function (f) { return f.type === (user ? 'REQUEST' : 'RESPONSE'); })
              .map(function (f) { return f.content || ''; }).join('\n\n'),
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
      responseFallback: '.ds-markdown:not(.ds-think-content .ds-markdown)'
    },
    inputSelectors: [
      'textarea[placeholder*="DeepSeek"]',
      'textarea'
    ]
  });
})();
