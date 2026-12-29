'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Opens a page the way chats wait (desktop/appBrowser.js) and checks that its
 * window is on no screen and that the page still draws: sites stop showing new
 * replies when it does not. Run with Electron. Not on a locked computer: macOS
 * draws nothing behind the lock.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, WebContentsView, session, screen, shell } = require('electron');
const { createAppBrowser, OCCLUSION_SWITCH } = require('../desktop/appBrowser');

app.commandLine.appendSwitch(...OCCLUSION_SWITCH);
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-hidden-')));
if (process.platform === 'darwin') app.setActivationPolicy('accessory');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const end = (problem) => { console.log(problem ? 'FAILED: ' + problem : 'The browser is out of sight and draws.'); app.exit(problem ? 1 : 0); };

app.whenReady().then(async () => {
  const browser = createAppBrowser({
    electron: { session, WebContentsView, BrowserWindow, screen, shell },
    extensionDir: path.join(__dirname, '..', 'browser'), getWindow: () => null, emit: () => {}
  });
  const opened = await browser.open('gemini');
  if (!opened.ok) return end(opened.message);
  const page = browser.contents(opened.tabId);
  await page.loadURL('data:text/html,<p id=t></p><script>var n=0;(function f(){t.textContent=++n;requestAnimationFrame(f)})()</script>');
  await wait(8000); // the system notices a covered window only after a while
  const frames = () => page.executeJavaScript('n');
  const before = await frames();
  await wait(3000);
  const drawn = await frames() - before;
  const at = BrowserWindow.getAllWindows()[0].getBounds();
  const seen = screen.getAllDisplays().some(({ bounds: d }) => at.x < d.x + d.width && at.x + at.width > d.x && at.y < d.y + d.height && at.y + at.height > d.y);
  console.log(process.platform, process.arch, 'window', JSON.stringify(at), 'frames in 3 s:', drawn);
  if (seen) return end('the window is on a screen');
  end(drawn < 30 ? 'the page does not draw' : '');
}).catch((error) => end(error.stack));
