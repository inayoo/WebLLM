# webllm

DeepSeek in your terminal, for Windows, macOS and Linux. It works in the folder
you are in: it reads and writes files, runs commands, and goes on until the task
is done. It uses your own DeepSeek account on chat.deepseek.com. No API key is
needed.

```sh
npm install -g webllm-cli
webllm
```

It needs Node 22.12 or newer. The first start downloads the browser that
DeepSeek's page runs in, once (about 120 MB), into `~/.WebLLM/cli`. That browser
stays out of sight. It opens a small window only when DeepSeek wants you to sign
in or to confirm that you are human.

```sh
webllm "fix the failing tests"  # start with a task
webllm -c                       # go on with the last chat here
webllm -p "what does this do?"  # print the answer and exit
webllm docs                     # the guide, with known issues
```

## What it may do

The first time in a folder, `webllm` asks if DeepSeek may run commands there.
It writes only inside that folder, and cannot use SSH, your keys or your accounts,
unless you turn that off (`/sandbox`).
On macOS the system itself sees to that, also for what a command starts; on Linux
it does with bubblewrap installed (`sudo apt-get install bubblewrap`). On Windows,
and on Linux without it, `webllm` only reads each command, so a script can still
do these things. Other files can be read. Keep your work in git.

## Linux

- The browser needs a few system libraries that a desktop usually has. If one is
  missing, `webllm` says which, with the command that installs them.
- It works without a screen, as on a server, but signing in needs one: run
  `webllm login` once at the computer's desktop, or over `ssh -X`.
- It does not run as root.

## Update and remove

`webllm` keeps itself up to date: when you open it, it looks for a newer version,
once an hour at most, and installs it for the next time. If your npm needs
`sudo`, it only tells you the command. Set `WEBLLM_NO_UPDATES=1` to turn it off.

```sh
webllm update                # now
npm uninstall -g webllm-cli
```

Your sign-in, settings, chats and the browser are in `~/.WebLLM`. Delete that
folder too if you want nothing left. The WebLLM app for Windows keeps its own
chats and files there as well.

## More

This is the terminal of [WebLLM](https://github.com/inayoo/WebLLM), for DeepSeek
only, without its app for Windows. The two do not need each other, and each has
its own sign-in. Report a problem: <https://github.com/inayoo/WebLLM/issues>
