'use strict';
// The window's title carries the mark after the #, so the desktop app can find
// this window and move it off the screen before the chat loads in it.
document.title = 'WebLLM-hold-' + location.hash.slice(1).replace(/[^A-Za-z0-9]/g, '');
