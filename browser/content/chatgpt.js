// ChatGPT site profile. adapter.js runs first and defines window.LLM2Shell.
// Selectors read from chatgpt.com while signed in (December 2026).
window.LLM2Shell.install({
  site: 'chatgpt',
  label: 'ChatGPT',
  newChatUrl: 'https://chatgpt.com/',
  autoSend: {
    composer: 'form[data-chatgpt-composer]',
    // One chip with a "Remove <name>" button per attached file.
    attachment: '[data-composer-attachments] button[aria-label^="Remove "]',
    // Send results as an attached .md file (paste), falling back to text.
    attachResults: true,
    uploading: '[data-composer-attachments] [role="progressbar"]',
    busy: 'form[data-chatgpt-composer] button[aria-label="Stop"], form[data-chatgpt-composer] button[data-testid="stop-button"]',
    sendButton: 'button[type="submit"][aria-label="Send"], button[data-testid="send-button"]'
  },
  autoRun: { response: '[data-chatgpt-assistant-response]', folderWrites: true },
  models: {
    // Paid plans: the composer's "Select ChatGPT model" button opens a menu
    // with a Power slider (thinking effort) and, behind its header, the model
    // list. Older layouts had a model menu in the page header.
    button: '[data-composer-model-picker] button, button[aria-label="Select ChatGPT model"], ' +
      'button[data-testid="model-switcher-dropdown-button"], button[aria-label^="Model selector"]',
    item: '[data-radix-menu-content] [role="menuitemradio"], [role="menu"] [data-testid^="model-switcher-"]',
    effort: {
      button: '[data-composer-model-picker] button, button[aria-label="Select ChatGPT model"]',
      menu: '[data-radix-menu-content][role="menu"]',
      toggle: '[data-model-picker-view-toggle]',
      control: '[data-reasoning-slider]',
      slider: '[role="slider"]',
      status: '[role="status"]',
      modelItem: '[role="menuitemradio"]',
      modelLabel: '[data-model-selection-label]',
      effortAttr: 'data-selected-reasoning-effort',
      label: 'Thinking effort'
    },
    // Free plan: the composer's "Think" switch, offered as two models.
    toggle: {
      button: 'form[data-chatgpt-composer] button[aria-pressed]',
      label: 'Think',
      off: { id: 'chatgpt-auto', label: 'Auto', detail: 'Answers right away' },
      on: { id: 'chatgpt-think', label: 'Think', detail: 'Thinks longer for harder questions' }
    }
  },
  // Mirror of the conversation for the LLM2Shell desktop app. A turn holds
  // your message (unit key ending ":user") and ChatGPT's reply (one or more
  // units). Turns far from the viewport are dropped from the page, so each is
  // numbered by its unit key, not its position.
  mirror: {
    turn: '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-assistant-response]',
    user: '[data-chatgpt-search-unit-key$=":user"]',
    key: 'data-chatgpt-search-unit-key',
    userText: '[data-user-message-bubble]',
    // Files sent with a message: a chip above the bubble with the name as title.
    userFiles: 'span[title]',
    userImages: 'img[alt="Uploaded image"]',
    responseBody: '[data-response-body]',
    responseFallback: '[data-markdown-text-style="assistant-message"]'
  },
  inputSelectors: [
    'form[data-chatgpt-composer] div[contenteditable="true"][role="textbox"]',
    '#prompt-textarea',
    'form div[contenteditable="true"].ProseMirror',
    'textarea#prompt-textarea',
    'form textarea'
  ]
});
