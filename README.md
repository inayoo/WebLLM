# WebLLM

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-282%20passing-brightgreen.svg)](#tests)
[![Platform](https://img.shields.io/badge/platform-Windows%2011%20%7C%20PowerShell-lightgrey.svg)](#how-to-use)

> **Let ChatGPT, Gemini or Claude run commands on your computer, from the chat
> you already use in your browser.**

WebLLM adds **Run** buttons to the shell commands an AI writes, runs them in a
local terminal, and sends the output back into the chat. In **Agentic** mode the
AI works on its own: every command it writes runs, and its result goes back
automatically, until you switch back to Chat. A desktop app puts all your AI chats,
their terminals and their files in one window.

WebLLM is a fork of [LLM2Shell](https://github.com/lose-yourcode/llm2shell). It
adds Claude (claude.ai), DeepSeek (chat.deepseek.com) and ChatGPT support next to Gemini, the desktop app, a
bridge switch and token popup, and fixes for background tabs.

It uses **your own browser session**: you stay signed in to the AI sites as
usual, and nothing is sent anywhere except the chat you are in.

---

## How to use

### What you need

- **Windows 11** with PowerShell (macOS and Linux work for the bridge, with
  fewer tools).
- **Node.js 18 or newer** ([nodejs.org](https://nodejs.org)).
- A Chromium browser: **Chrome, Edge, Opera / Opera GX or Brave**.
- An account on at least one of **ChatGPT**, **Gemini** or **Claude**.

### 1. Install

**Easiest: the installer.** Download `WebLLM-Setup-<version>.exe` from
[Releases](https://github.com/inayoo/WebLLM/releases/latest) and run it. It
installs for your Windows user only (no administrator rights) and opens
WebLLM, which walks you through the rest:

1. **Pick your browser.** WebLLM lists the Chromium browsers on your PC
   (Chrome, Edge, Opera, Opera GX, Brave, Vivaldi).
2. **Add the extension.** Browsers only let you add an extension like this
   yourself, so WebLLM shows three steps: open the browser's extensions page
   (the address is copied for you), turn on **Developer mode**, and drag the
   **WebLLM extension** folder from the app onto the page.
3. **Done.** WebLLM turns its bridge on and connects to the extension by
   itself: there is no token to paste. When it says **Connected**, click
   **Open WebLLM**.

You can run the setup again from the app's empty screen (**Set up a
browser**) while no browser is connected.

> The installer is not code-signed yet. Windows SmartScreen may say
> "Windows protected your PC": click **More info**, then **Run anyway**. On a
> PC with **Smart App Control** turned on, Windows blocks unsigned apps
> entirely; use the source install below instead.

**From source** (any OS with Node.js):

```powershell
git clone https://github.com/inayoo/WebLLM.git
cd WebLLM
npm.cmd install
```

(`npm.cmd` because Windows PowerShell may block `npm.ps1`; `npm` works in other shells.)
With a source install, follow steps 2 to 4 below.

### 2. Turn the bridge on

The **bridge** is a small local program that runs the commands. It listens on
`127.0.0.1` only and accepts only clients that know its token.

**Option A: the desktop app (easiest).**

```powershell
npm.cmd run desktop
```

Click the switch next to **Bridge is off** at the bottom left. The light turns
green when it is running. From then on the bridge starts with the app, until
you switch it off. To allow Agentic mode, use **Start with Agentic** on the
empty screen, or turn on Agentic in a chat and accept the restart.

**Option B: a terminal.**

```powershell
npm.cmd start
```

Or `npm.cmd run start:agentic` to allow Agentic mode. Keep the window open. It
prints the token.

### 3. Load the browser extension

1. Open `chrome://extensions` (Edge: `edge://extensions`, Opera: `opera://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the **`browser`** folder of this repository.
4. Pin **LLM2Shell** to the toolbar (from the extensions menu) and click it.
5. Paste the bridge token into the field. Pasting connects at once.
   - **Desktop app:** click the **key** button next to the bridge status to
     copy the token.
   - **Terminal:** copy the token the bridge printed. It is also in
     `bridge\.token`.

The popup shows **Connected to the bridge**. You only do this once; the
extension remembers the token. If the popup says **Token rejected** or **Bridge
not running**, it tells you what to do.

### 4. Chat and run commands

1. Open [chatgpt.com](https://chatgpt.com), [gemini.google.com](https://gemini.google.com)
   [claude.ai](https://claude.ai) or [chat.deepseek.com](https://chat.deepseek.com) and sign in as usual. A floating
   **LLM2Shell** panel appears at the bottom right.
2. Click **Prompt** in the panel and send it. It tells the AI how to format
   commands so WebLLM can find them.
3. Ask for something, for example: *"Give me a PowerShell command that lists the
   5 largest files in my Downloads folder."*
4. Each shell code block in the reply gets **Run**, **Run All** and **Copy**.
   Click **Run**: the output streams into the panel.
5. Click **Send Output** to put the result in the message box, then send it.
   **Send All** sends every result in the panel.

You can also type a command in the panel's `$` box and press Enter.

### 5. Agentic mode (the AI works on its own)

In Agentic mode, every shell block the AI writes **runs without asking**, and its
result goes back to the AI as an attached file, so it keeps going until the
task is done.

- **In the desktop app:** new chats start with the **Agentic** switch under the
  message box on (it asks once to confirm); type the task. For a new chat, choose the AI under
  **Models**; WebLLM opens the tab and sends your message, with the agent
  briefing as its second part.
- **In the browser panel:** turn on **Agentic**, click **Prompt**, send it, then
  give the task.

It needs a bridge started with Agentic allowed (see step 2). It stays on for
that chat until you switch back to **Chat**: WebLLM saves it per chat, so it
comes back after the page reloads, when you return to the chat, and when the
bridge reconnects after the app was closed (it pauses while the bridge is
away). It keeps working while the AI tab is in the background. Chats without a
folder of their own start in `~\.WebLLM` unless you pick another folder in
Settings.

**`~\.WebLLM`.** WebLLM's own folder, made on first start. Its top level holds
only folders:

- `skills`: skills the AI reads before a task that fits one. WebLLM ships
  `docx`, `xlsx`, `pptx`, `pdf`, `frontend-design`, `webapp-testing`,
  `mcp-builder` and `skill-creator` from
  [anthropics/skills](https://github.com/anthropics/skills) (Apache 2.0, each
  with its license). Add your own: a folder with a `SKILL.md`.
- `examples`: things to try, and the project layout the AI keeps.
- `preferences`: `preferences.md`, your standing preferences; the AI reads it
  at the start of an Agentic chat.
- `projects`: the AI's work, one folder per project.

Each start adds shipped files that are missing; it never overwrites yours.

**Local AI.** Settings, under **Local AI**, can run
[Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) (Apache 2.0) on
this PC with [llama.cpp](https://github.com/ggml-org/llama.cpp) (MIT). Nothing
is installed until you press **Install**. WebLLM first checks this PC (memory,
graphics card and its memory) and recommends the biggest of four
sizes that fits: 2-bit (23.4 GB), 3-bit (30.9 GB), 4-bit (36.2 GB) or 6-bit
(52.2 GB), from
[unsloth/Qwen4-35B-A3B-GGUF](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF).
Below the minimum (about 32 GB of memory and graphics memory together, 16 GB
of memory), it warns you. Install asks where: it shows the free space on that
drive, does not download without room for all of it, and makes a
`.WebLLM-local` folder there for the model and the llama.cpp build for your
graphics (CUDA, Vulkan or CPU); every file is
pinned and checked against its published SHA-256, and a paused download
continues where it stopped. Once installed, pick **Qwen4 35B** under Models
for a new chat: it answers on this PC, its chats are kept in
`~\.WebLLM\local-ai\chats`, and in Agentic mode its commands run through the
bridge with the same safety net and sandbox. The model starts with the first
chat and stops 10 minutes after the last answer.

Turning Agentic on shows what it does and what the AI can do with it, every
time, until you tick **Don't show this again**.

**Safety net.** A command the AI would run on its own is held instead of run
when it would *change* a critical part of the computer: writing to or deleting
in Windows system folders such as System32, Program Files or ProgramData;
machine-wide registry (HKLM); disks, partitions and boot settings; security
settings (execution policy, Defender, firewall, file permissions); user
accounts and services; administrator rights (`sudo`, RunAs); shutting down;
uninstalling programs; or deleting a whole drive or your home folder.

It looks at what each step of the command does, not at the words in it, so
reading never gets held: listing or searching System32, scanning every drive
for large folders and saving the list to temp, reading the registry, checking
services, the firewall, boot entries (`bcdedit /enum`) or permissions
(`icacls` with no changes), dry runs with `-WhatIf`, and text that only
mentions a dangerous command all run.

When it holds one, WebLLM says what the command would do and which step, in
the panel and the app; nothing runs. Read it, and press **Run** on its code
block to run it yourself: its result then goes back to the AI as usual.
Commands you run yourself are never held. The rules are in
[`src/bridge/safetyNet.js`](src/bridge/safetyNet.js).

**Sandbox.** On by default. While it is on, a command the AI runs on its own
may write only inside its chat's folder (the workspace from the folder chip,
or the default folder, `~\.WebLLM` unless you change it in
Settings) and the temp folder. It cannot use SSH or control other computers,
read your keys, passwords, browser data or sign-ins, use your accounts (`gh`,
`npm publish`, `git push`), Docker or the clipboard, or have a program outside do
its work. Its environment has no tokens. Other files can be read, and the
internet and servers on this computer work. A command that writes
elsewhere, installs packages for the whole computer (`npm -g`, `pip install`
outside a virtual environment, `winget`, `choco`, `Install-Module`), or
changes account settings (`setx`, `git config --global`, the registry) does
not run: the AI gets a result that starts with "Not allowed: the sandbox is on"
and why, so it can find a way inside the folder. The **lock** under the message
box (dim yellow while on) and the switch in **Settings** turn it off; turning
it off first explains what that allows, until you tick **Don't show this
again**. The check reads the command text, so it catches the usual ways
PowerShell, cmd and bash do these things, not what a script it runs does inside.
On Windows that is all there is: a guard rail, not a security boundary. On macOS,
and on Linux with bubblewrap, commands also run in the system's own sandbox, which
stops the act itself, whatever does it. What it does not cover is in
[SECURITY.md](SECURITY.md). The rules are in
[`src/bridge/sandbox.js`](src/bridge/sandbox.js),
[`src/bridge/sandboxReach.js`](src/bridge/sandboxReach.js),
[`src/bridge/privatePlaces.js`](src/bridge/privatePlaces.js) and
[`src/bridge/osSandbox.js`](src/bridge/osSandbox.js). A bridge started outside
the app has it on too; set `AWT_SANDBOX=0` to turn it off there, or
`AWT_SANDBOX_ROOT` to change its default folder.

> **Be careful.** Commands run with your permissions and can change or delete
> files, install software or send data online. Text the AI reads on web pages
> or in files can steer what it writes. Use Agentic mode in a chat you are
> watching, ideally in a workspace folder (the folder chip in the desktop app).

### 6. The desktop app

`npm.cmd run desktop` opens one window for all your AI tabs:

- **Chats** in the sidebar, one per AI tab, with the site's logo. `Ctrl+1`…`Ctrl+9` switch.
- **Send messages and files** to any chat, and watch replies stream in.
- **Shell commands stay compact**: each one is a single gray line that fades
  out toward its copy, run and expand icons. While the AI writes it, the line
  shows each new line of the command; while it runs, it steps through the
  command's lines with a slow ripple of light. Expand shows the whole command.
- **Paths are links**: a file or folder path in a reply (`C:\…` or any other
  drive, `~\…`, `%VAR%\…`, and macOS / Linux paths such as `/Users/…`,
  `/home/…`, `~/…`) is underlined. Click it to open the folder, or to show
  the file selected in its folder; files are never opened or run from a link.
  A place that does not exist yet opens its nearest existing folder. Network
  paths (`\\server\share`) are not linked, since opening one can send your
  Windows sign-in to that server.
- **Chat mode shows only what applies**: the Sandbox lock and Refresh memory
  appear when the chat is in Agentic mode.
- **Check the browser tab**: some trouble happens in the browser, out of the
  app's reach. When the page shows an error (in an alert or banner), the
  message box is missing (signed out, or the page did not load), the AI has
  not started answering after about 25 seconds, it looks busy for minutes
  with no new text, the tab stops checking in while it works (the browser
  paused it in the background, or the computer slept), the tab does not
  answer the app, or a result could not go back to the AI, a bar above the
  message box says what is wrong, with **Open the tab**. The chat's card in
  the sidebar gets a **!**, and you get a notification when you are looking
  elsewhere.
- **Stop** an answer, or **Queue** a message that goes in with the next step.
- The **folder chip** under the message box gives a chat its own workspace
  folder; its terminal and Agentic commands run there.
- **Terminal** and **Media** side panels show each chat's commands and the
  screenshots and files it produced.
- **Models**: Gemini's model is picked in the app; for ChatGPT and Claude the
  app shows the current model, which you change in the browser tab.

All features are described in [Desktop app](#desktop-app) below.

### 7. In a terminal

The installer adds the command `webllm` (any case) for DeepSeek. It also runs
without the app, on Windows, macOS and Linux (Node 22.12 or newer), and keeps
itself up to date:

```sh
npm install -g webllm-cli
```

Open a new terminal, go to a folder and type it:

```powershell
webllm                          # start a chat in this folder
webllm "fix the failing tests"  # start with a task
webllm -c                       # go on with the last chat here
webllm -p "what does this do?"  # print the answer and exit
webllm docs                     # the guide, with known issues
```

The message box stays on the last rows, also when you scroll up in the chat with
the wheel or Page Up. Drag to select, then ctrl+c or a right-click copies it; with
nothing selected a right-click pastes. Ctrl+click opens a link. When you leave, the chat stays in the terminal.

DeepSeek runs commands by itself in the folder you are in; the first time in a
folder, `webllm` asks if that is all right. It writes only inside that folder,
unless you turn the sandbox off (`/sandbox`).

**Only you.** Someone who is signed in to your DeepSeek account elsewhere could
write in your chats and have DeepSeek answer with commands. WebLLM knows which
messages were sent from this PC, by the app, the terminal or on the page it
shows. With any other message in a chat, no command runs and nothing is sent
there until you say that it was you. That is also so when you wrote it yourself
on your phone. What a chat already held when WebLLM first opened it is not checked.

**Messages that do not arrive.** DeepSeek sometimes shows a message as sent and
then does not take it, for example because a file "may violate terms". WebLLM sees
that, and sends a command's result again as text or without its output, so the
task goes on. When it is your own message, it says so.

If DeepSeek wants you to sign in or to confirm you are human, a small window
opens. WebLLM itself does not have to be open.

**Saved accounts.** The sign-in window, here and in the app, has the switch
**Save email and password** (off at first). Accounts you sign in with are then
offered the next time: click one and it fills in the fields, and you press Log
in. The passwords are encrypted by Windows for your user, stay on this PC, and
are never shown again. **Settings → Accounts** or `/accounts` removes one. This
is for DeepSeek's email sign-in, not Google's or Apple's.

**Your own harness.** `webllm --stream` lets a program of yours use DeepSeek with
its own instructions, tools and rules, in JSON over stdin and stdout: see
[Harness API](docs/HARNESS_API.md) and the example in `cli/examples/harness.js`.

**From your phone.** **Settings → Accounts → Sign in from your phone** turns on an
API with which a phone app can do the sign-ins and human checks that wait in
WebLLM. It is off by default, and there is no such app yet: see
[Phone API](docs/REMOTE_API.md).

Type `/` for the commands, `@` to add a file and `!` to run a command yourself.
Paste a picture with ctrl+v (alt+v where the terminal does not pass that on): it
shows as `[image 1]` in your message, and goes along with it.
Some of the commands:

| Command | What it does |
| --- | --- |
| `/new`, `/resume` | A new chat, or an earlier one of any folder; it goes on in that folder |
| `/sandbox` | Turns the sandbox off or on, for all chats and the WebLLM window |
| `/think`, `/search` | DeepThink and web search, on or off; both start on |
| `/compact` | Goes on in a new chat with a summary of this one |
| `/init` | Writes `AGENTS.md`, which DeepSeek reads in every new chat here |
| `/review`, `/diff` | Looks for mistakes in your changes, or shows them |
| `/attach` | Sends a file or picture along |
| `/cd`, `/pwd` | Works in another folder, shows the one you are in |
| `/apps` | What DeepSeek left running, to stop it |
| `/whale` | The whale, on or off |
| `/accounts`, `/logout` | The saved sign-ins, to forget one; signs out, to use another account |
| `/docs`, `/api`, `/help` | The guide with known issues, how to build on WebLLM, and the keys |

The line under the message box ends with who has to do something now: `idle`,
`waiting for DeepSeek`, `waiting for WebLLM` (a command runs, or its result is on
its way) or `waiting for you`. Before that it shows which of DeepThink, Search and the
sandbox (yellow) are on, the folder's git branch and how many tokens the chat has
left. The whale on the box shows the same: it blows water when you send something
or click on it, jumps when an answer is done, and sleeps when nothing happens.
While a command runs you can go on writing: DeepSeek answers, and the command's result follows.

**Saved chats.** WebLLM keeps your DeepSeek chats on this PC, in
`~\.WebLLM\chats`: the messages and a summary, one folder per chat. When the
DeepSeek account you are signed in to does not have a chat, `/resume`,
`webllm -c` and the app's list of saved chats show it from there, and it goes on
in a new chat: your next message takes the summary and the last messages along.
The app's **×** on a chat deletes the copy; so does deleting its folder.

**Agents and scripts** use `webllm -p`. `webllm docs`
([cli/GUIDE.md](cli/GUIDE.md)) has the exit codes, the JSON output and the
known issues.

`webllm --help` lists the options. From the source, run `cli\bin\webllm.cmd`.

### Updating

**Installed app: automatic.** WebLLM checks GitHub Releases when it starts,
every 30 minutes, when you come back to its window after 10 minutes, and when
you click **Check for updates** under the bridge status. It downloads a
new version in the background and shows **Update ready** above the bridge
status (and on the setup screen while that is open). Click **Restart**, or it installs
the next time you close WebLLM. After **Restart**, a small window follows the
update (closing the old version, installing, starting the new one) and closes
when the new WebLLM opens. After updating, it reloads the browser
extension so it runs the new version (when the extension was added from the
app's own folder, `%APPDATA%\WebLLM\browser-extension`). Version 0.3.0 has no
updater: install a newer release once by hand.

**Source:**

```powershell
git pull
npm.cmd install
```

Then click the **reload** button next to the bridge status in the desktop app
(or reload the extension on the extensions page) so your AI tabs run the new
version.

### Building the installer

```powershell
npm.cmd run dist
```

writes `dist\WebLLM-Setup-<version>.exe` (Windows, x64).

**Releases are automatic.** Every push to `main` runs the
[Release workflow](.github/workflows/release.yml) on GitHub (about five
minutes): it runs the tests, builds the installer, installs it silently and
checks the app and its bridge, then publishes a release with the installer and
the two files the auto-update uses (`latest.yml`, `.blockmap`). The installer
carries the browser extension; the app's setup screen hands it to the browser.
A second job installs the previous release and checks that it updates itself
to the new one.

- The version is `major.minor` from `package.json` plus the build number as
  the patch (`0.3.1`, `0.3.2`, …). Change `major.minor` in `package.json` for a
  bigger step.
- Pushes that only change `*.md` files or `docs/`, or whose commit message
  contains `[skip release]`, do not make a release.

`WEBLLM_PACKAGED=1 npm.cmd run desktop` runs a source copy the way the
installed app runs (its own data folder in `%APPDATA%\WebLLM` and the
first-run setup).

---

## Reference

| Document | Purpose |
|---|---|
| [`CHANGELOG.md`](CHANGELOG.md) | Release history, newest first |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Dev setup, tests, commit conventions |
| [`SECURITY.md`](SECURITY.md) | Threat model and how to report a vulnerability |
| [`LICENSE`](LICENSE) | GNU GPL v3.0 |
| [`docs/`](docs/) | Architecture, SSH notes, test report, known issues, LLM prompt |

---

## Architecture

```
ChatGPT / Gemini / Claude tab  (your normal Chrome/Edge session)
  └─ content script (browser/content/adapter.js)
        • detects shell code blocks → Run / Run All / Copy / Select Terminal
        • floating panel: live output, manual command input, Send Output
        • fillInput() puts results back into the AI input box
              ↕ chrome.runtime messaging
  extension service worker (browser/background.js)
        • owns the WebSocket, reconnects, routes replies to the right tab
              ↕ ws://127.0.0.1:8765  (token handshake, localhost only)
  local Bridge (bridge/server.js, Node.js)
        • executes PowerShell, captures stdout / stderr / exit code separately
        • logical sessions with emulated `cd` working directory
```

Full details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Browser panel in detail

The floating panel in each AI tab works without the desktop app.

- Drag the **top-left grip** to resize the panel; click **– / +** (or
  double-click the title) to collapse and restore it.
- **New Chat** opens a fresh conversation with the AI in a new tab, for when
  the thread has grown long. **Clear** empties the panel and its history.
- Each code block gets **Run / Run All / Copy / Select Terminal**.
- If you switch modes, click **Prompt** again and send the prompt for the new mode.

**Auto-send output** is off by default. Turn it on to send the
result of a code block you run from Gemini. The result is attached as a
Markdown file (`llm2shell-result-1.md`, `-2.md`, …) with a one-line note, and
sent once Gemini finishes the upload. The file holds a `### LLM2Shell result`
heading, the status and exit code, the command, and its output and stderr in
fenced blocks, redacted for common secret patterns and capped at 100,000
characters (20,000 for stderr). It never includes the session id or working
directory. If Gemini does not show the attachment within a few seconds, the
same report is pasted as text instead (capped at 10,000 and 4,000 characters).
If Gemini already has a draft or attachment, the result stays in the panel.

**Auto-run read-only** is a separate option for local macOS and Linux sessions.
It checks the first Bash or shell block in each new Gemini reply, up to five
commands per activation. Eligible commands are pwd, date, uname, ls with
optional short flags from a, A, h, and l, and literal-text echo and printf
forms. Use **Run** for other commands.
Both toggles reset when you switch chats or reload the page.

**Agentic** mode turns Gemini into a local agent. It runs the first `bash`,
`sh`, `zsh`, `shell`, `powershell`, `pwsh` or `cmd` block in each new Gemini
reply with no click, no allowlist and no command limit. It works with local and
SSH sessions, follows `cd` like a manual Run, and turns on **Auto-send output**
as well, so each result goes back to Gemini and the loop runs hands-off.
Click **Prompt** and send it first: it tells Gemini it is acting as an agent
on your computer, which OS and shell it has, which tools it has, how results
come back, and what it must ask you about before doing. It is off unless you
start the bridge with:

```bash
npm run start:agentic
```

(or `node bridge/server.js --agentic`, or `AWT_AGENTIC=1`; the older
`start:any`, `--allow-any-command` and `AWT_ALLOW_ANY_COMMAND=1` still work).
A normal `npm start` bridge refuses these requests, even if the extension asks.
Turning it on in a chat asks for confirmation, and it stays on until you turn
it off, switch chats, reload, or the bridge disconnects. Anything Gemini writes runs
with your user's permissions, and text Gemini reads from web pages or files
can steer what it writes, so use it only in a chat you are watching.

**Gemini in the background.** Agentic mode, Auto-send and the desktop app
keep working while the Gemini tab is in the background or the browser is
minimized or covered. Browsers slow down a hidden tab's timers (to once a
minute after a few minutes), which slows both LLM2Shell and Gemini's own
upload. So a hidden Gemini tab with work to do asks the extension's service
worker to wake it about four times a second; each wake-up runs LLM2Shell's
waits and Gemini's own timers that are due (`content/pageMain.js`), and
the tab is kept from being discarded until it is idle. Attaching a result
waits up to two minutes for Gemini's preview in a hidden tab. If your
browser has its own tab sleeping feature (Opera's tab snoozing, Edge's
sleeping tabs), exclude `gemini.google.com` from it, because a sleeping tab
runs no code at all.

A new chat keeps Agentic mode and Auto-send when Gemini moves it from `/app`
to its own address after the first message; switching to another chat turns
them off.

### Agent tools

A command whose first word is `llm2shell` is handled by the bridge itself
instead of the shell. Gemini writes it in the same code block as any command,
and any file it produces is attached to the chat next to the `.md` report
(pasted one at a time; a file Gemini refuses is named in the note). The tools
run on the computer with the browser, also in an SSH session. They work with a
manual **Run** too, but files reach Gemini only through **Auto-send output**.

| Command | What it does |
|---|---|
| `llm2shell windows` | Lists open application windows (process, pid, title). |
| `llm2shell screenshot` | Captures the whole screen as a PNG. |
| `llm2shell screenshot <app or title>` | Captures one window, matched by process name, then title, e.g. `llm2shell screenshot notepad`. |
| `llm2shell attach <path> [<path> …]` | Attaches files (images, PDFs, Office files, code). Up to 10 files, 20 MB each, 30 MB in total. |
| `llm2shell show <path> [<path> …]` | Shows files to you in the [desktop app](#desktop-app) as a message from Gemini (images, code with a preview, other files with Open). Gemini only gets a confirmation. |
| `llm2shell mcp` | Lists the configured MCP servers and their tools. |
| `llm2shell mcp <server>` | Shows each tool's description and input schema. |
| `llm2shell mcp <server> <tool> {"arg":"value"}` | Calls a tool with a JSON object (bare or in single quotes). Images and files it returns are attached. |

**Screenshots.** On Windows a window is captured with `PrintWindow`, so it can
be behind other windows. A minimized window is shown without focus, captured
and minimized again. Apps that draw only to the screen (some games, protected
video) fall back to their area of the screen. macOS uses `screencapture` and
needs the Screen Recording permission for the app running the bridge (not yet
tested on macOS). Linux is not supported yet.

**MCP servers.** List them in `bridge/mcp.json` (git-ignored, because entries
can hold API keys) in the same `mcpServers` format as Claude Desktop. Copy
[`bridge/mcp.example.json`](bridge/mcp.example.json) to start. stdio servers
(`command`, `args`, `env`, `cwd`) start on first use and stop with the bridge;
remote servers use `url` and optional `headers` (Streamable HTTP, no OAuth).
Add `"disabled": true` to skip one. The file is read on each use, so edits
apply without a restart. Set `AWT_MCP_CONFIG` to use another file.

**Media folder.** Every file a tool produces (screenshots, attached files, MCP
images, files shown with `show`) is also saved to `%TEMP%\LLM2Shell\media\<date>\`
(`$TMPDIR/LLM2Shell/media` on macOS and Linux) for the desktop app. Day folders
older than a week are deleted when the bridge starts. Set `AWT_MEDIA_DIR` to
use another folder.

**Folder writes** applies Gemini text-file requests to a local directory.
In the LLM2Shell extension options, enter an existing absolute path and choose
**Use folder**. Turn on **Folder writes** in Gemini, click **Prompt**, and send
the format to Gemini before asking it to create a file. Use a relative path.
Parent folders must exist, and replacing an existing text file requires an
explicit replace request. Each activation handles up to five requests.
Use **Clear folder** in options to revoke the selection. A local bridge restart
clears it too. The bridge requires /usr/bin/python3 on macOS or Linux.

**The panel is a transcript.** Each command keeps its own header line (`$ <command>`, blue, with a
left bar) and its output stays underneath, so a session of ten commands never loses track of which
output belongs to which command. Nothing is wiped automatically — the panel only clears when you
press **Clear**.

**Scrolling.** The panel follows new output only while you are already at the bottom. Scroll up to
read something and it stays put; a **↓ latest** pill appears in the corner, and clicking it jumps
back to the newest line.

**Append vs Replace.** The `Append` / `Replace` selector next to the session picker controls what
happens to text already in the AI box. `Append` (default) adds the new result *below* what is
already there, so several commands' outputs accumulate into one message; `Replace` overwrites the
box. The choice is remembered across reloads.

---

## Desktop app

`desktop/` is a Windows app (Electron) that puts all your Gemini, ChatGPT and
Claude tabs in one window. The browser panel keeps working as before; the app is a
second view of the same tabs. Everything below works the same on both sites
unless it says otherwise; the app names the right AI in each chat.

```powershell
npm.cmd run desktop
```

(`npm.cmd` because Windows PowerShell may block `npm.ps1`.) The app reads
`bridge/.token` itself, so there is nothing to paste, and connects to the bridge
as soon as it runs.

- **Bridge switch.** The switch in the bridge status card at the bottom left
  turns the bridge on and off; its light is green when connected and amber
  while starting. While the bridge is off, the empty screen also offers
  **Start bridge** and **Start with Agentic** (the second asks first). A bridge
  turned on here logs to `%APPDATA%\LLM2Shell\bridge.log`, stops when the app
  closes, and starts again, in the same mode, the next time the app opens,
  until you turn it off with the switch (which asks first, since running
  commands stop). The app cannot turn off a bridge you started yourself with
  `npm start`; it says so. Turning on Agentic in a chat while the app's bridge
  does not allow it offers to restart that bridge with Agentic allowed.
- **Token for the extension.** The key button in the status card copies the
  bridge token to the clipboard (the window never shows it). Paste it into
  the popup of the LLM2Shell button in your browser's toolbar.

- **Chats.** Each Gemini, ChatGPT, Claude (claude.ai) or DeepSeek (chat.deepseek.com) tab with the extension (in any browser you
  loaded it in) is a chat in the sidebar, marked with its site's icon. While
  the AI answers, Gemini's star turns its colours and spins, Claude's mark
  becomes a walking Claude, and ChatGPT shows a spinner. The same moving icon
  stands beside a reply while it is being written. An amber
  dot in Agentic mode, and a blue dot for an unread reply. `Ctrl+1`…`Ctrl+9`
  switch chats. A Windows notification appears when a reply finishes in a chat
  you are not looking at.
- **New chat.** **New chat** (`Ctrl+N`) shows an empty screen. Choose the AI
  under **Models**, below the message box: it lists Gemini, ChatGPT and
  Claude, then, for Gemini, its models. Choosing is required for every new
  chat: until you do, Send stays gray and pressing it opens the list. Your
  first message opens a tab on that site, switches it to the model you picked,
  and sends your message. New chats start in **Agentic** mode: the message
  then has two parts, your task and the agent briefing, and the app shows only
  yours. In **Chat** mode it just sends the message. In Agentic mode the folder the chat will work in shows
  under the message box.
- **Messages.** Press Enter to send; Gemini's reply streams in as it is
  written. Add files with **+**, by dropping them on the window, or by pasting
  an image (up to 10 files, 30 MB). An image shows as a thumbnail and as
  `[image 1]` in your text; taking out one takes out the other. The briefing
  and LLM2Shell's result notes are folded into short lines.
- **Stop.** While Gemini is answering, or a command is running or on its way
  back, the send button becomes **Stop** (■) as long as the box is empty.
  Clicking it stops Gemini's answer; a command Gemini was cut off while
  writing is never run, and a command already running finishes but its result
  is not sent back. Agentic mode stays on. Enter never stops.
- **Queue while Gemini works.** Once you type, **Stop** becomes **Queue** (amber). The queued
  message (and any files) shows as the last message in the chat, with **Cancel**
  under it, and goes in front of the next result LLM2Shell sends back, so Gemini reads it
  with that step. If Gemini finishes without running anything else, the queued
  message is sent on its own once Gemini is idle. While a command has been
  running for a moment, the message goes out right away: Gemini answers it, the
  command keeps running, and its result follows.
- **Workspace folder.** The folder under the message box (or `Ctrl+O`)
  picks a folder as the chat's workspace.
  The chat gets its own terminal session that starts in that folder, so the
  terminal, Run buttons, and Agentic commands all run there, and other chats
  keep their own folder. The Agentic briefing names the folder and tells Gemini
  to work inside it instead of `~/.WebLLM/projects`. In a chat that already
  has the briefing, your next message (sent or queued) starts with a one-line
  note about the new folder. On the New chat screen the chosen folder is
  remembered for new chats (× forgets it) and is opened before the briefing.
- **DeepSeek.** DeepSeek chats show its **DeepThink** and **Search** switches
  as chips next to **+**: they show the state in the tab and turn it
  on or off there. A new DeepSeek chat keeps your last choice and sets both once
  its tab opens. Agentic mode runs only code in DeepSeek's reply, never in its
  DeepThink reasoning, which the app leaves out of the chat.
  DeepSeek draws a chat only while its tab is in front, so in a background
  tab the extension reads the open chat from the data DeepSeek's own page loads
  it from, with that tab's sign-in; it goes only to the app on this computer.
- **Models.** The model button lists only the models your Gemini plan can use,
  read from Gemini's own menu when you open it (a free plan shows Auto only;
  paid plans also list models such as Hydrogen and Neon). Picking one switches
  the tab. For **ChatGPT** the app only shows the chat's current model and
  thinking effort ("GPT-6 · Medium"; on ChatGPT's default model its button
  names only the effort, shown as "ChatGPT · High"). To change either, use the
  model menu in the ChatGPT tab in your browser: the app's label follows. A new
  ChatGPT chat uses the model last picked in ChatGPT. **Claude** works the same
  way: the label shows the model and effort from Claude's model button ("Opus
  5.5 · Medium"), and you change them in the Claude tab. Hover or click the
  label for this hint.
- **Refresh memory.** In a long chat the AI can forget the instructions it got
  at the start. **Refresh memory** under the message box explains this, then
  sends the instructions for the chat's mode again.
- **Close a chat's tab.** Hover a chat in the sidebar and click its **×** to
  close its browser tab; the conversation stays in the AI site's history.
- **Settings** (`Ctrl+,`): a card for this repository (stars, forks, open
  issues, version, and links to report a problem or read release notes), the
  **Sandbox** switch, the warnings switch, the **default folder** new chats
  work in, which AIs run inside WebLLM (DeepSeek does unless you turn it
  off), the browsers with the extension connected plus **Add browser**
  (the first-run setup steps for another browser), and the colour of **your
  chat bubble** (ChatGPT greens, blues, neutrals, warm and pastel shades, plus
  red, orange, yellow, lime, pink, rose, purple, indigo, brown and slate; the
  text on it turns dark or light to stay readable).
- **Typing.** A reply the AI is writing appears word by word behind a caret,
  catching up with the text the site has sent.
- **GitHub.** The icon next to the WebLLM name opens this repository.
- **Agentic.** The switch under the message box turns Agentic mode on or off
  for the chat. Turning it on asks for confirmation the first time, turns it
  on in the tab, and sends the agent briefing if the chat does not have it yet
  (an empty chat gets it with your first message).
  If the bridge was started without Agentic mode and the app started it, the
  app offers to restart it with Agentic allowed.
- **Gemini's images and live pages.** Images Gemini generates appear inside
  its reply. Interactive pages (Gemini's live HTML previews) appear as a card
  with **Preview** (the page running in the app) and **Code**, plus open in
  browser, show in folder, and full size. The extension copies each image's
  pixels and reads each page's source from Gemini's code view, switching that
  preview to Code for a moment, and only while the desktop app is connected.
  Both are saved to the media folder. Previews run sandboxed: scripts work, but
  the page cannot reach the app, its files, or LLM2Shell. HTML files shown
  with `llm2shell show` get the same live preview. ChatGPT's generated images
  and canvases are not captured yet; its text and code are.
- **Gemini's files.** Screenshots and files from `llm2shell screenshot`,
  `attach`, `show` and MCP tools appear under the reply that asked for them,
  and in **Media**. Click an image to enlarge it; right-click it for **Copy
  image**, **Save image as…**, **Open**, **Show in folder** and **Copy file
  path**. These are remembered per chat.
- **Reload extension.** The button next to the bridge status reloads the
  extension in every connected browser and refreshes its Gemini, ChatGPT, Claude and DeepSeek tabs, for
  after you update LLM2Shell. Agentic mode turns off in those tabs.
- **Terminal.** The terminal is a side panel you can hide (`Ctrl+``, the
  sidebar's **Terminal**, or the panel button at the top right).
- **Environment.** The side panel opens on **Environment** (then Terminal and
  Media). For the chat's folder it shows the git repository and branch when it
  has a remote; pick another branch to switch, and the AI is told with your
  next message, out of view. Below it is a rough estimate of how much of the
  AI's context the chat uses (0 to 250K tokens), split into messages, WebLLM's
  instructions, command results, images and reminders, with a nudge to start a
  new chat near the limit. Last come the apps running in the background, with
  how long each has run and a **Stop** button.
- **Background apps.** For anything that keeps running (a dev server, a game, a
  GUI app, a watcher) the AI uses `llm2shell start <command>`. It runs in its
  own hidden terminal with no time limit; the AI hears back with the output and
  exit code when the app exits or you stop it in Environment.
- **Replies as text or a file.** Settings → Replies sets, per AI, whether
  command results go back as a .md file or as text (free plans limit uploads).
  Screenshots still go as images.
- **Hide the sidebar.** The panel button next to the GitHub icon folds the
  sidebar away; the same button at the top left brings it back. The choice is
  remembered, and so are the window's size, place and maximized state. Each chat has
  its own, with every command its tab runs as it streams, labelled by who
  started it. Type a command to run it in that chat's shell, or press **Run**
  on a shell code block in a reply.

The extension mirrors each Gemini conversation as Markdown through the bridge;
the app renders it with its own styles and escapes everything, and links open
in your default browser.

---

## Prompt button

The panel's **Prompt** button inserts rules for the active mode. Manual mode
asks for one shell-tagged block per step. Read-only Auto-run asks for one
allowlisted command in one Bash block. Agentic mode briefs Gemini as an
autonomous local agent: it names your OS and shell (or the SSH host), explains
that the shell block in each reply runs at once (a reply with more than one
runs none of them, and the AI is told why) and the Markdown result comes
back automatically, lists the `llm2shell` tools, and sets the working rules and
the steps that need your go-ahead. Folder writes asks for one JSON object
in one JSON block. Each prompt uses plain text for clarification and final results.

- Source of the text: [`browser/content/prompt.js`](browser/content/prompt.js) — edit it to
  customise (e.g. a Chinese version), then reload the extension.
- Format reference and an example exchange:
  [`docs/LLM_PROMPT.md`](docs/LLM_PROMPT.md).


---

## Remote SSH (persistent)

Typing `ssh user@host "cmd"` into the **local** session is one-shot: it reconnects every time and
prints `Pseudo-terminal will not be allocated because stdin is not a terminal`. That is OpenSSH's
command mode, not a bug.

For a persistent connection:

1. In the panel, click **+ SSH**.
2. Enter host / port / username / password, click **Connect**.
3. The session becomes active; every **Run** executes on that host over one open `ssh2` connection.
4. `cd` typed in the panel updates the tracked working directory for later commands.

The **host** field accepts an `~/.ssh/config` alias: typing `myserver` resolves HostName, User,
Port and IdentityFile from your config, and the **key** field takes a private key path
(`~/.ssh/id_ed25519`). Password and key auth both work; ssh-agent and host-key pinning do not.

Details and troubleshooting: [`docs/SSH_NOTES.md`](docs/SSH_NOTES.md).

If a local `ssh host "cmd"` prints the warning and then appears to do nothing, it is waiting for a
password or host-key confirmation that the panel cannot answer (there is no stdin). It ends as
`[exit 124 · failed]` after the timeout. Use **+ SSH** instead.

## The LLM prompt (important)

For reliable detection, tell the AI how to format commands. Ready-to-paste prompt:
[`docs/LLM_PROMPT.md`](docs/LLM_PROMPT.md). Short version:

> Put each runnable command batch in a fenced block tagged `powershell`, `bash`, or `sh`.
> One batch per block. No prompts or commentary inside the block.

---

## Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| `Pseudo-terminal will not be allocated because stdin is not a terminal` | OpenSSH command mode: a local `ssh host "cmd"` is one-shot | Use **+ SSH** for a persistent session, or add `-T` to silence it |
| `The string is missing the terminator: "` / `ParserError` | The block was captured truncated, or the model emitted an unbalanced quote | Fixed: the Bridge now refuses the command with the exact line/column and never spawns a shell. Re-copy the block and run again |
| `[exit 124 · failed]` with no output | The command waited for stdin (password prompt, `read`, a TUI program) | Use **+ SSH**, or make the command non-interactive |
| No **Run** buttons on a block | The block is not tagged as a shell language and the heuristic skipped it | Click **Prompt** once, or tag the block `powershell` / `bash` / `sh` |
| No **Run** buttons on **Gemini** specifically | Fixed: Gemini puts the language in a header span, and its `<pre class="code-block-internal">` used to be read as a language tag | Reload the extension, then reload the Gemini tab |
| A block still has no buttons | The site changed its DOM | Run `LLM2Shell.debug()` in the console (DevTools → Console → context dropdown → the LLM2Shell content script). It lists every `<pre>` with the detected language, whether it passed the shell check, and its text length |
| "The bridge could not start: listen EADDRINUSE" or "EACCES" | Another program uses port 8765 (AnkiConnect does), or Windows reserved it (Hyper-V, WSL and Docker reserve port ranges) | The desktop app takes the next free port of 8765–8769, 18765, 28765 by itself, and the extension finds it. For a source bridge, set `AWT_PORT` and put the same port in the extension's options |
| The status dot stays red | Bridge not running, or the token does not match | Turn the bridge on (desktop app switch, or `npm start`), then click **LLM2Shell** in the browser toolbar: it says what is wrong, and takes the token (the app's key button copies it) |
| `Extension context invalidated` when you click Connect / Run | You reloaded the extension (or it auto-reloaded) but the AI tab was left open, so its injected script still points at the dead service worker | **Refresh the ChatGPT / Gemini tab itself** (F5 / Ctrl+R) — this re-injects the current content script. The panel now also prints a Chinese reminder to refresh instead of the raw Chrome error |
| Edge memory / CPU spikes (e.g. 1 GB+, 30% CPU) after a few SSH commands | The panel's own output `<pre>` lived inside `document.body`, so the page-wide MutationObserver re-scanned it on every streamed chunk and forced a full panel reflow → O(n²) over the session | Fixed: the panel is excluded from the observer/scanner, the observer is debounced to one pass per animation frame, and scroll updates are coalesced. No change to behaviour |

---

## Features

| Area | Status |
|---|---|
| ChatGPT / Gemini / Claude content-script injection | Implemented |
| Shell code-block detection + Run buttons | Implemented (heuristic + language tag) |
| Local PowerShell execution | Implemented, real-execution tested |
| stdout / stderr / exit code capture | Implemented, tested |
| Streaming output panel | Implemented |
| Transcript view (per-command headers, nothing auto-cleared) | Implemented |
| Manual command input | Implemented |
| Send Output / Send All / Send Selected / Copy | Implemented |
| Auto-scroll that respects manual scrolling + "↓ latest" | Implemented |
| Prompt button (one-click formatting prompt) | Implemented |
| New Chat button | Implemented (site URL, new tab) |
| Multiple logical sessions + `cd` tracking | Implemented |
| Token-authenticated localhost Bridge | Implemented |
| Persistent SSH sessions | Implemented via `ssh2` — one connection, per-command channels |
| SSH session disconnect | Implemented — the **Disconnect** button closes the persistent connection and refreshes the session list |
| Interactive PTY / installer | **Not in browser MVP** (see known issues) |

---

## Security model

- Bridge binds to **127.0.0.1 only**.
- A **token handshake** is required; the token is generated on first run and stored in
  `bridge/.token` (gitignored).
- Connections with a normal web-page `Origin` are **rejected**; only extension origins and
  no-origin local clients are allowed.
- Content scripts never execute anything themselves — they send a request; the Bridge runs it.
- **Pairing.** An extension without a working token can ask the bridge for
  it, but only while the desktop app is setting up a browser (the app opens a
  window of a few minutes), and only from a browser-extension origin. Outside
  that window the bridge refuses and closes the connection.
- The installed app keeps its token in `%APPDATA%\WebLLM\bridge-token`; a
  source copy keeps it in `bridge/.token`.
- The desktop app connects with the same token as a `desktop` client. Only
  desktop clients can send messages to a tab or change its modes, and only the
  extension can report tabs. Its window is sandboxed and can open only files in
  the media folder and http(s) links.
- The model never gets execution power: **you** click Run.
- Output sent back to AI is redacted for common secret patterns and truncated.

---

## Project layout

```
browser/                 Chrome/Edge extension (MV3)
  manifest.json
  background.js          service worker: WebSocket client + routing
  content/adapter.js     detection, panel, insert (append/replace), messaging, desktop mirror
  content/markdown.js    Gemini/ChatGPT/Claude reply HTML -> Markdown for the desktop app
  content/pageMain.js    page-world helper: keeps hidden tabs working, reads Gemini's live preview source
  content/prompt.js      text injected by the Prompt button (editable)
  content/chatgpt.js     ChatGPT profile (composer, send/stop, Think switch, mirror)
  content/gemini.js      Gemini profile
  content/claude.js      Claude (claude.ai) profile: composer, send/stop, model label, mirror
  content/deepseek.js    DeepSeek profile: composer, send/stop, DeepThink and Search switches, mirror
  panel.css              floating panel + run-button styles
  popup.html/js          toolbar popup: bridge status + token field
  options.html/js        Bridge URL + token, folder writes
bridge/
  server.js              local WebSocket Bridge (CLI + createBridgeServer()), desktop relay
  mcp.example.json       MCP server list template (copy to mcp.json)
desktop/                 Windows desktop app (Electron)
  main.js                window, bridge connection, file and notification access
  bridgeClient.js        desktop client for the bridge (token, reconnect, requests)
  preload.js             the API the sandboxed page gets
  bridgeHost.js          starts and stops the bridge for the app
  cliService.js          DeepSeek chats for the webllm command
  renderer/              index.html, styles.css, app.js, markdown.js; need.html (sign-in window)
cli/                     the webllm terminal command
  webllm.js              options, print mode
  tui.js                 the chat in the terminal; screen.js draws it
  commands.js            the commands after "/"
  standalone.js, engine.js  webllm from npm, without the app
  GUIDE.md               the guide that `webllm docs` prints
  path.ps1, installer.nsh  put webllm on the PATH, and take it off
src/
  bridge/tools/                llm2shell tools: screenshot, attach, show, mcp
  bridge/mediaStore.js         media folder for tool files
  bridge/commandDetector.js    language classification + heuristics
  bridge/commandExecutor.js    accurate stdout/stderr/exit capture
  bridge/quoteGuard.js         refuses a command with an unterminated quote
  bridge/resultCollector.js    F06 result records
  bridge/sessionStore.js       logical sessions + cd tracking
  bridge/sshSession.js         persistent ssh2 connection (connect once, exec per command)
  bridge/sshConfig.js          ~/.ssh/config alias -> host/user/port/key
scripts/run-tests.js     test launcher (workspace-local temp dir)
test/                    Vitest suite
docs/                    architecture, feasibility, test report, known issues, LLM prompt
electron/ + renderer/    legacy desktop shell (superseded by desktop/)
CHANGELOG.md             release history
CONTRIBUTING.md          how to build, test and submit changes
SECURITY.md              threat model + disclosure process
VERSION                  authoritative version string
LICENSE                  GNU General Public License v3.0
```

---

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the local Bridge |
| `npm run start:agentic` | Start the Bridge with Agentic mode allowed |
| `npm run desktop` | Open the desktop app |
| `npm test` | Run the Vitest suite |
| `npm run test:watch` | Watch mode |
| `npm run scan:secrets` | Scan **every commit, every commit message and the working tree** for private data |

### Before you push

`npm run scan:secrets` looks for real public IPs, home-directory paths that leak a
user name, API tokens, private-key material, non-placeholder e-mail addresses and
anything listed in your local `.secret-denylist`.

It scans the **whole history**, not just `HEAD`, because rewriting a branch does
not delete objects from a remote — a commit that was pushed once stays readable by
its SHA even after a force-push. Exits `1` on any finding, so it can gate a push:

```bash
npm run scan:secrets && git push
```

Put your own identifiers (SSH alias, server hostname, client name) in
`.secret-denylist` — it is gitignored. Copy `.secret-denylist.example` to start.
Never put real values in a tracked file, including this one.

---

## Tests

```powershell
npm.cmd test
```

- **282 automated tests pass**, including real PowerShell execution, a WebSocket
  end-to-end bridge test, the desktop app, the toolbar popup, and each site's
  adapter against markup captured from ChatGPT, Gemini, Claude and DeepSeek.
- The site adapters were also checked live in Opera GX on chatgpt.com,
  gemini.google.com and claude.ai: Run buttons, Agentic round trips with the
  result sent back as a file, and background tabs. The sites change their
  pages often, so a site update can break an adapter until its selectors are
  updated (`browser/content/<site>.js`).

---

## Legacy desktop shell

`electron/` and `renderer/` contain an Electron shell built earlier that embedded the chat
sites. It is superseded by the [desktop app](#desktop-app) in `desktop/`, which works with
the extension instead, and its other dependencies (`node-pty`, `@xterm/*`) are not in
`package.json`. Keep it for reference only.

---

## License

Copyright (C) 2026 WorkBuddy AI

WebLLM is a modified version of [LLM2Shell](https://github.com/lose-yourcode/llm2shell),
changed in December 2026. Both are under the same license.

This program is free software: you can redistribute it and/or modify it under
the terms of the **GNU General Public License** as published by the Free Software
Foundation, either **version 3** of the License, or (at your option) any later
version.

This program is distributed in the hope that it will be useful, but **WITHOUT ANY
WARRANTY**; without even the implied warranty of **MERCHANTABILITY** or **FITNESS
FOR A PARTICULAR PURPOSE**. See the GNU General Public License for more details.

You should have received a copy of the GNU General Public License along with this
program. If not, see <https://www.gnu.org/licenses/>.

The full text is in [`LICENSE`](LICENSE). SPDX identifier:
`GPL-3.0-or-later`.

### A note on running commands

This tool executes shell commands you approve, on your machine, with your
privileges. The GPL's warranty disclaimer is not boilerplate here — please read
[`SECURITY.md`](SECURITY.md) before pointing it at a production host.

