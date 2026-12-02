WebLLM {{VERSION}} for Windows
========================

WebLLM lets ChatGPT, Gemini and Claude run commands on your computer, from
the chats you already use in your browser. It adds Run buttons to the shell
commands the AI writes, runs them in a local terminal, and sends the output
back into the chat. In Agentic mode the AI works on its own until you stop it.

What is in this zip
-------------------

  WebLLM-Setup-{{VERSION}}.exe   The installer for the WebLLM app.
  WebLLM extension\        The browser extension.
  README.txt               This guide.
  LICENSE.txt              The license (GNU GPL v3 or later).

You need Windows 10 or 11 and a Chromium browser: Google Chrome, Microsoft
Edge, Opera, Opera GX, Brave or Vivaldi. You also need an account on at least
one of ChatGPT, Gemini or Claude.


1. Install the app
------------------

1. Unzip this file (right-click > Extract All).
2. Run WebLLM-Setup-{{VERSION}}.exe. It installs for your Windows user only and
   does not need administrator rights.

   The installer is not code-signed yet, so Windows may warn you:
   - "Windows protected your PC" (SmartScreen): click More info, then
     Run anyway.
   - If Smart App Control is turned on, Windows blocks unsigned apps and
     there is no Run anyway button. Install from source instead (see
     "Source code" at the end).

3. WebLLM opens when the installer finishes.


2. Add the extension to your browser
------------------------------------

Browsers only let you add an extension like this one yourself, so this is a
one-time manual step. The app walks you through it the first time it opens:
pick your browser, then follow its three steps. Or do it by hand:

1. Move the "WebLLM extension" folder somewhere permanent first, for
   example Documents\WebLLM extension. The browser loads the extension from
   this folder every time it starts, so do not delete it or leave it in your
   Downloads folder.
2. Open your browser's extensions page. Type this into the address bar and
   press Enter:
     Chrome:            chrome://extensions
     Edge:              edge://extensions
     Opera / Opera GX:  opera://extensions
     Brave:             brave://extensions
     Vivaldi:           vivaldi://extensions
3. Turn on Developer mode (a switch on that page, at the top or in the
   sidebar).
4. Click "Load unpacked" and choose the "WebLLM extension" folder. You can
   also drag the folder onto the page.
5. Pin WebLLM to the toolbar from the browser's extensions menu (the puzzle
   piece or cube icon) so it is easy to find.

Tip: the app's own setup screen keeps an always up-to-date copy of the
extension in %APPDATA%\WebLLM\browser-extension and lets you drag it straight
from the app. Using that copy means the installer updates the extension too.


3. Connect the extension to the app
-----------------------------------

Usually nothing to do: while the app's setup screen is open, the extension
connects by itself and the app shows "Connected". Click Open WebLLM.

If it does not connect:
1. In the app, make sure the switch next to "Bridge" at the bottom left is
   on (green).
2. Click the key button next to it. This copies the connection token.
3. Click WebLLM in your browser's toolbar, paste the token into the field.
   It connects at once and shows "Connected to the bridge".

You can open the setup again from the app's empty screen ("Set up a
browser") while no browser is connected.


4. Use it
---------

In the browser:
1. Open chatgpt.com, gemini.google.com or claude.ai and sign in as usual.
   A small panel titled LLM2Shell appears at the bottom right.
2. Click Prompt in the panel and send it. It tells the AI how to format
   commands so WebLLM can find them.
3. Ask for something, for example: "Give me a PowerShell command that lists
   the 5 largest files in my Downloads folder."
4. Each shell code block in the reply gets Run, Run All and Copy. Click Run:
   the output appears in the panel.
5. Click Send Output to put the result in the message box, then send it.

In the WebLLM app:
- Every AI tab with the extension shows up as a chat in the sidebar. Send
  messages and files, watch replies, stop answers, and see each chat's
  terminal and files (Terminal and Media).
- New chat opens a chat on Gemini, ChatGPT or Claude (pick the site above
  the greeting).
- Open folder gives a chat its own working folder.
- For ChatGPT and Claude the app shows the current model; change it in the
  browser tab.

Agentic mode (the AI works on its own):
- Pick Agentic under the message box in the app (it asks you to confirm),
  then describe the task. Every shell command the AI writes runs at once and
  its result goes back to the AI, until you switch back to Chat.
- The bridge must allow it: use "Start with Agentic" on the app's empty
  screen, or turn on Agentic in a chat and accept the restart.

  BE CAREFUL. Commands run with your permissions and can change or delete
  files, install software or send data online. Text the AI reads on web
  pages or in files can steer what it writes. Use Agentic mode in a chat you
  are watching, ideally with a workspace folder (Open folder).


Updates
-------

WebLLM updates itself. While it runs, it checks GitHub for a new version
(at start and every few hours) and downloads it in the background. A card
above the bridge status then says "Update ready": click Restart, or the
update installs the next time you close WebLLM. After the update the app
reloads the browser extension so it runs the new version too.

This works when the extension was added from the app's own folder
(%APPDATA%\WebLLM\browser-extension, the one the setup screen lets you drag).
An extension loaded from this zip's folder does not change with updates;
load the app's folder instead, or copy the new zip's extension over it.


Troubleshooting
---------------

- The popup says "Bridge not running": turn the bridge on with the switch in
  the app.
- The popup says "Token rejected": paste the token from the app's key button
  again, or open the app's setup screen.
- No Run buttons in the chat: click Prompt in the panel and send it, then
  ask again. Reload the AI tab if the panel does not appear.
- The extension looks out of date after an update: click the reload button
  next to the bridge status in the app.
- If your browser puts tabs to sleep (Opera tab snoozing, Edge sleeping
  tabs), exclude chatgpt.com, gemini.google.com and claude.ai from it.


Uninstall
---------

- App: Windows Settings > Apps > Installed apps > WebLLM > Uninstall.
- Extension: open your browser's extensions page and remove WebLLM.
- Settings and the connection token stay in %APPDATA%\WebLLM; delete that
  folder to remove them.


Privacy
-------

WebLLM runs on your computer. The bridge listens only on this computer
(127.0.0.1) and accepts only the app and the extension, which share a token.
Nothing is sent anywhere except the chat you are in.


Source code and license
-----------------------

WebLLM is free software under the GNU General Public License v3 or later
(see LICENSE.txt). It is a fork of LLM2Shell
(https://github.com/lose-yourcode/llm2shell). Source code, full
documentation and new releases: https://github.com/inayoo/WebLLM
