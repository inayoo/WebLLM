# webllm

DeepSeek in a terminal. It works in the current folder: it reads and writes
files, runs commands, and goes on until the task is done. It uses the WebLLM
app and your own DeepSeek account on chat.deepseek.com. No API key is needed.

## For agents and scripts

Use print mode. It takes one task, waits until DeepSeek is done, and prints
the answer:

```powershell
webllm -p --yes "fix the failing tests"
webllm -p --json --yes "add a --version option"
webllm -p -c "now write the README"
webllm -p --chat "explain this error" -f error.log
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
  `--chat` runs no commands.
- **Context.** Each call is a new chat; `-c` goes on with the last one in this
  folder. DeepSeek reads `AGENTS.md` (or `CLAUDE.md`) by itself.
- **Check the work.** Read the changes and run the tests yourself.
- **Sign-in.** If it says that DeepSeek needs a sign-in or a check that you
  are human, a window has opened on this computer. Only the person at the
  computer can do that: ask them, and wait.

## Known issues

- A command is stopped after 60 seconds. DeepSeek starts servers and apps in
  the background instead.
- Commands run in Windows PowerShell 5.1 and cannot ask for input.
- The sandbox checks what a command writes, not what a script it starts does.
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
- A long chat makes DeepSeek forget its start. `/compact` goes on in a new
  chat with a summary.

## In the chat

Type `/` for the commands, `@` for a file, `!` to run a command yourself, and
`/help` for the keys.

## More

- Options: `webllm --help`
- Documentation: <https://github.com/inayoo/WebLLM#7-in-a-terminal>
- Report a problem: <https://github.com/inayoo/WebLLM/issues>
