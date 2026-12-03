// DeepSeek site profile. adapter.js runs first and defines window.LLM2Shell.
// Selectors read from chat.deepseek.com while signed in (December 2026). Most
// of DeepSeek's class names are generated; these use its named "ds-" classes,
// the page structure and the icons where nothing else marks an element.
(function () {
  // DeepSeek's round send button turns into Stop while it answers; only its
  // icon changes (a rounded square instead of an arrow).
  var STOP_ICON = 'path[d^="M2 4.88"]';
  var ROUND = '.ds-button--primary.ds-button--circle';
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
    // virtual list: yours have negative keys ("-2"), DeepSeek's positive ones
    // ("2"), and items far from view leave the page.
    mirror: {
      turn: '[data-virtual-list-item-key]',
      user: '[data-virtual-list-item-key^="-"]',
      key: 'data-virtual-list-item-key',
      userText: '.ds-collapsible-text',
      userFiles: '.ds-message [class*="file-name"], .ds-message .ds-file-name',
      userImages: '.ds-message img',
      responseBody: '.ds-assistant-message-main-content',
      responseFallback: '.ds-markdown:not(.ds-think-content .ds-markdown)'
    },
    inputSelectors: [
      'textarea[placeholder*="DeepSeek"]',
      'textarea'
    ]
  });
})();
