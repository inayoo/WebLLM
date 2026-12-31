# webllm

DeepSeek in a terminal. It works in the current folder: it reads and writes
files, runs commands, and goes on until the task is done. It uses your own
DeepSeek account on chat.deepseek.com. No API key is needed.

It comes with the WebLLM app for Windows. There is also one without the app, for
Windows, macOS and Linux: `npm install -g webllm-cli`. The two do the same here.
Each has its own sign-in, and both show the chats that are saved on this computer.

## For agents and scripts

Use print mode. It takes one task, waits until DeepSeek is done, and prints
the answer:

```powershell
webllm -p --yes "fix the failing tests"
webllm -p --json --yes "add a --version option"
webllm -p -c "now write the README"
webllm -p --yes "explain this error" -f error.log
```

- **Output.** The answer is on stdout. Notes and problems are on stderr;
  `--quiet` leaves the notes out. `--json` prints one object: `ok`, `answer`,
  `error`, `commands` (each with `command` and `exitCode`) and `seconds`.
- **Exit codes.** 0 done, 1 DeepSeek or WebLLM failed, 2 wrong options or a
  folder where commands are not allowed yet, 130 stopped.
- **Time.** A task can take many minutes. Give the call a long timeout or run
  it in the background. Do not start it again while it runs.
- **Permission.** `--yes` lets DeepSeek run commands in this folder from now
  on, without asking. Only use it when the person you work for wants that.
- **Context.** Each call is a new chat; `-c` goes on with the last one in this
  folder. DeepSeek reads `AGENTS.md` (or `CLAUDE.md`) by itself.
- **Check the work.** Read the changes and run the tests yourself.
- **Sign-in.** If it says that DeepSeek needs a sign-in or a check that you
  are human, a window has opened on this computer. Only the person at the
  computer can do that: ask them, and wait.

## Known issues

- A command is stopped after 60 seconds. DeepSeek starts servers and apps in
  the background instead.
- Commands run in Windows PowerShell 5.1, or in bash on macOS and Linux, and
  cannot ask for input.
- In the sandbox a command writes only in the folder, the temp folder and the
  project's `.git`. It cannot use SSH, your keys, saved sign-ins and accounts,
  Docker, the clipboard, or programs outside. `git push` needs `/sandbox` off, or
  run it yourself: `!git push`. Packages are downloaded to a cache of its own,
  `~/.WebLLM/box`, so the first install takes longer.
- On macOS and Linux the system itself sees to that, also for what a command
  starts, and ends all of it with the command. Linux needs bubblewrap (`bwrap`)
  for that. On Windows, and on Linux without it, WebLLM only reads each command:
  a script it starts can still do these things.
- `/sandbox` turns that off and on, for all chats. On a Mac, a program with a
  sandbox of its own (Chrome, `swift build`) may need it off. On Linux, windows
  need Wayland: X11 lets a program press keys in others.
- A chat with a message that was not sent from this PC is blocked: nothing runs
  there until the person says it was theirs, or starts a new chat.
  Reading is not limited. Keep your work in git.
- DeepSeek can say that something works when it does not.
- DeepSeek's own limits apply. After many messages it can be busy, slow, or
  ask whether you are human.
- Servers that DeepSeek started stop when the chat closes. With `-p` that is
  when the answer is there: start what should stay yourself.
- When you send only stderr to a file or `nul` in a console window, nothing
  shows at all. Send both, or use `--quiet`.
- One chat can be open in one terminal at a time.
- In most terminals shift+enter sends. Use ctrl+j for a new line.
- Ctrl+v pastes a picture as `[image 1]`. The older Windows console window does
  not pass that on: use alt+v there. What DeepSeek can see in a picture is up to
  DeepSeek.
- A long chat makes DeepSeek forget its start. `/compact` goes on in a new
  chat with a summary.
- Only chats that were open in a WebLLM that saves them have a copy. An older
  one goes on in another account after you open it once in its own.
- After an update, a `webllm` that is still open keeps the older version running,
  also for new terminals. They say so; close them all and start again.
- Without a screen (a Linux server) DeepSeek cannot show its sign-in or check.
  Run `webllm login` once at the computer's desktop or over `ssh -X`.
- A chat that goes on in another DeepSeek account starts with a summary and the
  last messages, not all of it. Files you attached do not go along.

## Saved accounts

DeepSeek's sign-in window has the switch **Save email and password**, off at
first. With it on, WebLLM keeps what you sign in with, once it has worked,
encrypted by the system for your user (on Linux only where there is a keyring). Next time, click the account at the top of
the window: it fills in the fields, and you press Log in. `/accounts` lists them
and forgets one. `/logout` or `webllm logout` signs out, to use another account.
Signing in with Google or Apple is not saved.

## Saved chats

DeepSeek chats are kept on this computer, in `~/.WebLLM/chats`, one folder per
chat: `summary.md`, the messages, and `chat.md` with the whole chat once it has
gone on elsewhere. `/resume` lists the chats of all folders and works in the
folder of the one you pick; `webllm -c` takes the last one of this folder. If the
DeepSeek account you are signed in to does not have the chat, it goes on in a new
one that gets the summary with your next message. Delete a chat's folder to
forget it.

## Updates

The `webllm` of the WebLLM app updates with the app. The one without the app looks
for a newer version when you open a terminal, once an hour at most, installs it
and says so; the next `webllm` is the new one. `webllm update` does it at once.
Where npm may not write without `sudo`, it only tells you the command. `-p` and
`--stream` never look. Set `WEBLLM_NO_UPDATES=1` to turn it off.

## When something does not work

`webllm log` or `/log` shows what went wrong and what led to it. It is in
`~/.WebLLM/cli/webllm.log`, with the older part in `webllm.log.1`. Your chats,
tokens and email addresses are not in it, so you can send it along with a bug
report. What the browser itself said is in `engine.log` next to it.

An engine that hangs is ended and started again by the next `webllm`, which can
take half a minute.

## Your own harness

`webllm --stream` lets a program of yours use DeepSeek: your own instructions,
tools and rules, with the answers as they are written. `/api harness` or `webllm
docs harness` has all of it, and `cli/examples/harness.js` is one to start from.

## Your own phone app

The WebLLM app has an API with which a phone app can do the sign-ins and human
checks that wait on this computer. `webllm` from npm does not. It is off until you turn it on in **Settings →
Accounts**. `/api phone` or `webllm docs phone` has all of it.

## In the chat

While a command runs you can write: DeepSeek answers, and the command's result
follows. While DeepSeek writes, your message waits.

The wheel or Page Up scrolls the chat; the message box stays. Dragging selects,
and ctrl+c or a right-click then copies it. Without a selection a right-click pastes. Hold Shift to select the way your terminal does.

Type `/` for the commands, `@` for a file, `!` to run a command yourself, and
`/help` for the keys.

## More

- Options: `webllm --help`
- Documentation: <https://github.com/inayoo/WebLLM#7-in-a-terminal>
- Report a problem: <https://github.com/inayoo/WebLLM/issues>
