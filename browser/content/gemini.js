// Gemini site profile. adapter.js runs first and defines window.LLM2Shell.
window.LLM2Shell.install({
  site: 'gemini',
  newChatUrl: 'https://gemini.google.com/app',
  autoSend: {
    composer: 'input-area-v2',
    attachment: 'uploader-file-preview, file-preview',
    // Send results as an attached .md file; falls back to text if Gemini
    // does not accept it. The drop handler sits on this ancestor.
    attachResults: true,
    dropzone: '.xap-uploader-dropzone',
    uploading: '[role="progressbar"], mat-progress-spinner, mat-progress-bar',
    busy: 'button.send-button.stop, button[aria-label="Stop response"], [data-test-id="stop-button"]',
    sendButton: 'button.send-button.submit, gem-icon-button.send-button.submit button, button[aria-label="Send message"]'
  },
  autoRun: { response: 'model-response', folderWrites: true },
  // Gemini's model picker (December 2026). Free accounts get Auto; the other
  // modes show as upsell items, which are locked.
  models: {
    button: '[data-test-id="bard-mode-menu-button"]',
    item: 'gem-menu-item[role="menuitemradio"]',
    label: '.label',
    sublabel: '.sublabel',
    locked: 'upsell'
  },
  // Mirror of the conversation for the LLM2Shell desktop app.
  mirror: {
    turn: 'user-query, model-response',
    user: 'user-query',
    userText: '.query-text',
    userFiles: 'user-query-file-preview .filename-label',
    userImages: 'user-query-file-preview img.preview-image',
    responseBody: 'message-content .markdown',
    responseFallback: 'message-content',
    // Generated images (blob: URLs) and interactive HTML previews.
    images: 'generated-image img',
    immersive: 'immersive-entry-chip',
    immersiveTitle: '.title',
    immersiveToggle: 'mat-button-toggle'
  },
  inputSelectors: [
    'rich-textarea div[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[role="textbox"]',
    'textarea',
    'div[contenteditable="true"]'
  ]
});
