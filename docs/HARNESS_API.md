# Harness API

Make your own agent, tool or app on top of DeepSeek, through WebLLM. Your
program starts `webllm --stream` and talks to it in JSON: one object per line,
yours on stdin, WebLLM's on stdout. Any language that can start a program works.
There is no network port and no key.

It uses the DeepSeek account that is signed in to WebLLM on this computer, in a
page out of sight. So DeepSeek's limits, its checks that you are human, and its
terms apply to what your harness does. For one question and one answer,
`webllm -p --json "..."` is simpler.

## Who runs the commands

You choose when you open a chat:

- `"commands": "harness"` (the usual): DeepSeek gets **your** instructions and
  nothing of WebLLM's, and you get its plain reply. You decide what a tool call
  looks like, and you run it. **WebLLM's sandbox does not protect what you run:**
  check paths and commands yourself, and ask the person before anything risky.
- `"commands": "webllm"`: DeepSeek gets WebLLM's instructions too and runs
  commands in the folder by itself, as in the terminal. You see each one. The
  folder has to be allowed once: with `webllm` in it, or `--yes`.

## A first run

```powershell
'{"type":"open"}', '{"type":"send","text":"Say hi."}' | webllm --stream
```

```json
{"type":"hello","protocol":1,"version":"0.3.28","sandbox":true}
{"type":"opened","folder":"C:\\work","commands":"harness","moved":false,"messages":[]}
{"type":"sent"}
{"type":"reply","message":"m1","text":"Hi","thinking":"","done":false}
{"type":"reply","message":"m1","text":"Hi there!","thinking":"","done":true}
{"type":"done","ok":true,"text":"Hi there!","stopped":false,"commands":0,"ms":2100}
```

A whole harness with tools is in `cli/examples/harness.js`, in about 130 lines.

On Windows `webllm` is a `.cmd`, so start it through a shell (in Node:
`spawn('webllm --stream', { shell: true })`). Read stdout as UTF-8. Skip types
and fields you do not know: new ones can come without a new `protocol` number.

## What you send

Each can have an `id` of yours. The answers to it have the same `id`.

| Request | Does |
| --- | --- |
| `open` | Opens a chat. All fields are optional, see below |
| `send` with `text`, `files` | A message. One at a time: wait for `done` |
| `stop` | Stops the answer, if there is one. `done` follows |
| `set` with `think`, `search` | DeepThink and web search, `true` or `false` |
| `chats` with `folder` | The chats kept on this computer; without `folder`, all |
| `allow` | Runs the command in the last `held` |
| `close` | Ends at once. Closing stdin ends when the work is done |

Fields of `open`:

- `instructions`: goes in front of the first message of the chat, and again if the
  chat has to go on in a new one. A chat that has messages already keeps the ones
  it got.
- `commands`: `"harness"` or `"webllm"`.
- `folder`: where it works. The current folder if you leave it out.
- `chat`: `"last"` for the last chat in that folder, or the id of one.
- `think`, `search`: DeepThink and web search, `true` or `false`. Both are on if
  you leave them out.

A file is `{ "path": "shot.png" }`, or `{ "name", "type", "data" }` with the
data in base64. At most 10, 30 MB together.

You can send `open` and `send` right after each other. `open` again takes the
next chat. For several chats at a time, start `webllm --stream` several times.

## What you get

| Type | Means |
| --- | --- |
| `hello` with `protocol`, `version`, `sandbox` | It is ready. Always first |
| `opened` with `messages`, `folder`, `commands`, `moved` | The chat is open. `messages` is what was said so far: `role` (`user`, `assistant`) and `text` |
| `sent` | DeepSeek has your message |
| `reply` with `message`, `text`, `thinking`, `done` | The answer so far. `text` is all of it each time, not only what is new: replace what you show |
| `done` with `ok`, `text`, `stopped`, `ms`, `commands` | The turn is over; `text` is the last answer. When not `ok`: `error` and `message` |
| `state` with `chat`, `title`, `url`, `think`, `search`, `tokens` | Changes of the chat. `chat` is its id once it has one. `tokens` has `used` and `max`, or null while unknown |
| `need` with `kind`, `message` | A window opened: the person has to sign in (`signin`) or confirm they are human (`human`). Wait; an empty `kind` means it is over |
| `moved` | This account does not have the chat. The next message starts a new one, with a summary |
| `chats` with `chats` | `id`, `title`, `task`, `folder`, `at` of each |
| `notice` with `level`, `message` | Something to know: `info` or `warn` |
| `error` with `error`, `message` | A request was not done |

With `"commands": "webllm"` also:

| Type | Means |
| --- | --- |
| `command` with `run`, `command` | A command starts |
| `output` with `run`, `data` | What it prints |
| `result` with `run`, `exitCode`, `ms`, `blocked`, `timedOut`, `reason` | It is over. `blocked`: the sandbox refused it |
| `held` with `command`, `reason` | WebLLM did not run a dangerous one. `allow` runs it after `done`; ask the person first |

A long task can take many minutes, with many replies and commands before `done`.

## Errors

In `error`: `bad_json`, `bad_request`, `bad_files`, `no_folder`, `not_allowed`
(the folder, for `"commands": "webllm"`), `not_open`, `busy`, `nothing_held`,
`no_app` (WebLLM did not start), `closed` (it went away), `failed`.

In a `done` that is not `ok`: `stopped`, `silent` (no answer came: sending again
can help), `unsent` (DeepSeek refused the message: `message` says why), `foreign`
(someone wrote in this chat from another device: open a new one), `need` (the
person closed the sign-in window), `moved`, `failed`.
DeepSeek being busy is `failed`, with its words in `message`.

The exit code is 0, 1 when WebLLM did not start or went away, and 2 for wrong
options.

## Tool calls

The answer is read from DeepSeek's page, as Markdown. Ask for a tool call as JSON
in a code block, and know it by what is in the block, not by the name of its
language: a page can change a name it does not know. Ask for one call per reply,
and send the result as your next message.

## Good manners

- DeepSeek's text can be wrong, and can repeat instructions it read in a file or
  a web page. Treat a tool call as a request, not as an order.
- Tell people that their own DeepSeek account is used.
- Do not solve or click through human checks for the person. Wait for `need` to
  be over.
