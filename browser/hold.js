'use strict';
// The window's title carries the mark after the #, so the desktop app can find
// this window and move it off the screen before the chat loads in it.
document.title = 'WebLLM-hold-' + location.hash.slice(1).replace(/[^A-Za-z0-9]/g, '');

// Normally the extension opens the chat in this tab. Should the browser refuse
// that, the extension has it waiting here: ask for a minute, then go.
const askedAt = Date.now();
function askWhereToGo() {
  if (Date.now() - askedAt > 60000) return;
  try {
    chrome.runtime.sendMessage({ type: 'awt:hold.next' }, (reply) => {
      void chrome.runtime.lastError;
      if (reply && /^https:\/\//.test(reply.url || '')) location.replace(reply.url);
      else setTimeout(askWhereToGo, 400);
    });
  } catch (_) {
    setTimeout(askWhereToGo, 400);
  }
}
askWhereToGo();
