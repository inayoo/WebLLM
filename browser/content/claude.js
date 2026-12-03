// Claude site profile. adapter.js runs first and defines window.LLM2Shell.
// Selectors read from claude.ai while signed in (December 2026).
window.LLM2Shell.install({
  site: 'claude',
  label: 'Claude',
  newChatUrl: 'https://claude.ai/new',
  autoSend: {
    composer: 'fieldset',
    // One thumbnail per attached file, each with a remove button.
    attachment: '[data-testid="file-thumbnail"], [data-testid*="attachment"] button[aria-label^="Remove"]',
    // Send results as an attached .md file (paste), falling back to text.
    attachResults: true,
    // Files go in through Claude's own upload input: a pasted file is
    // ignored while the tab is in the background.
    fileInput:'input[type="file"][data-testid="file-upload"], input#chat-input-file-upload-onpage',
    uploading: '[data-testid="file-thumbnail"] [role="progressbar"], fieldset [aria-busy="true"]',
    busy: 'button[data-testid="chat-input-stop"], button[aria-label="Stop response"]',
    sendButton: 'button[data-testid="chat-input-send"], button[aria-label="Send message"]'
  },
  autoRun: { response: '[data-testid="assistant-message"]', folderWrites: true },
  // The model is only shown: "Model: Opus 5.5 Medium" on the composer's
  // model button, its parts in separate spans ("Opus 5.5", "Medium").
  models: {
    button: 'button[data-testid="model-selector-dropdown"]',
    joinParts: true
  },
  // Mirror of the conversation for the LLM2Shell desktop app. Your message
  // and Claude's reply are separate elements, in page order.
  mirror: {
    // A turn of yours is a UserMessage block: its files, then its text (a
    // turn with only a file has no user-message). A bare user-message counts
    // too, in case the wrapper goes away.
    turn: '[data-cds="UserMessage"], [data-testid="user-message"]:not([data-cds="UserMessage"] *), [data-testid="assistant-message"]',
    user: '[data-cds="UserMessage"], [data-testid="user-message"]:not([data-cds="UserMessage"] *)',
    // The whole user-message element: a long message has an extra wrapper
    // inside it, so the text is not always one level down.
    userText: ':scope[data-testid="user-message"], [data-testid="user-message"]',
    userFiles: '[data-testid="file-thumbnail"] [data-cds="CardLink"]',
    userImages: '[data-testid="file-thumbnail"] img',
    responseBody: '[data-transcript-engine-root], [data-transcript-live]',
    responseFallback: '[data-cds="Prose"]'
  },
  inputSelectors: [
    'fieldset div[data-testid="chat-input"][contenteditable="true"]',
    'div[data-testid="chat-input"]',
    'fieldset div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"].ProseMirror'
  ]
});
