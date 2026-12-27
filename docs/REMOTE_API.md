# Phone API

Do the sign-ins and human checks that wait in WebLLM from your phone. This is
the API for a phone app; WebLLM does not have such an app yet.

It covers the pages in WebLLM's own browser (DeepSeek and the other AIs that
run inside the app, and the `webllm` command). A page can be seen and used only
while it waits for a sign-in or a check. Chats never can.

## Turn it on and pair

1. In WebLLM: **Settings → Accounts → Sign in from your phone**. Windows may ask
   about the firewall: allow private networks only.
2. **Pair a phone** shows a code, an address, and a link with both:
   `webllm-pair://192.168.1.20:8799/?code=12345678&fingerprint=<sha256>`
   (`&also=` has the PC's other addresses). It works once, for 5 minutes.

The phone has to reach the PC: on the same network, or away from home over a
private network such as Tailscale. Other addresses get no answer, so do not
forward the port on your router. WebLLM or a `webllm` terminal has to be open.

**Certificate.** Everything is HTTPS with a certificate that the PC signed
itself. The app has to accept exactly the certificate whose SHA-256 (of its DER,
lower-case hex) is `fingerprint`, and no other. Without that check somebody on
the network could read your password.

## Requests

Send and get JSON. All but `/v1/pair` need `Authorization: Bearer <token>`.

| Request | Body | Answer |
| --- | --- | --- |
| `POST /v1/pair` | `{ code, name }` | `{ token, device }`. Keep the token in the phone's keychain |
| `GET /v1/status` | | `{ name, version, device }` |
| `GET /v1/needs` | | `{ needs: [need] }` |
| `POST /v1/needs/<id>/sign-in` | `{ email, password, submit }` or `{ account, submit }` | `{ filled, submitted }` |
| `DELETE /v1/device` | | Forgets this phone |

A need:

```json
{ "id": "7", "site": "deepseek", "kind": "signin", "since": "2026-01-01T10:00:00.000Z",
  "host": "chat.deepseek.com", "form": true, "accounts": [{ "id": "4f2a", "email": "me@example.com" }] }
```

- `kind` is `signin` or `human`.
- `form`: the page has email and password fields that `sign-in` can fill in.
  That is DeepSeek only. Use the live page for everything else.
- `accounts`: the ones saved in WebLLM. Only the emails; the PC fills in the
  password.
- `submit: true` presses Enter in the form. It does not say whether you are
  signed in: the need goes away when you are.

Errors have a status, and `{ error, message }`: `not_paired` (401), `no_code`
and `wrong_code` (403), `not_waiting` and `not_found` (404), `no_form` (409),
`missing` and `not_json` (400), `too_big` (413).

## The live page

`wss://<address>:<port>/v1/live`, with the same `Authorization` header or with
`{ "type": "auth", "token": "…" }` as the first message, within 5 seconds.

From the PC:

| Message | Means |
| --- | --- |
| `hello` | You are in |
| `needs` with `needs` | What waits now; again at each change |
| `view` with `id`, `width`, `height` | The size of the pictures that follow |
| a binary message | The page as a JPEG |
| `done` | The page no longer waits: it worked, or it closed |
| `taken` | Another phone shows this page now |
| `error` with `error`, `message` | As above, or `not_watching`, `bad_input`, `busy` |

To the PC. Places are shares of the picture: `x` 0 is its left edge and 1 its
right, `y` 0 its top and 1 its bottom.

| Message | Does |
| --- | --- |
| `{ type: "watch", id, width, height }` | Shows a page. Give the size of your view in points |
| `{ type: "unwatch" }` | Stops |
| `{ type: "tap", x, y }` | Taps |
| `{ type: "down", x, y }`, then `move` and `up` | Drags, for checks with a slider |
| `{ type: "scroll", x, y, dx, dy }` | Scrolls by shares of the picture |
| `{ type: "text", text }` | Types where the cursor is |
| `{ type: "key", key }` | `Enter`, `Tab`, `Backspace`, `Delete`, `Escape` or an arrow (`ArrowLeft`…) |

A human check is for you to do: the app shows it and passes on your taps. Do not
use this API to have a program solve one.

## An example

In Node, with the `ws` package:

```js
const pin = (socket) => socket.getPeerCertificate().fingerprint256.replace(/:/g, '').toLowerCase();
const ws = new WebSocket(`wss://${host}:${port}/v1/live`, { rejectUnauthorized: false });
let known = false;
ws.on('upgrade', (res) => { known = pin(res.socket) === fingerprint; if (!known) ws.terminate(); });
ws.on('open', () => { if (known) ws.send(JSON.stringify({ type: 'auth', token })); });
ws.on('message', (data, isPicture) => {
  if (isPicture) return show(data);
  const msg = JSON.parse(data);
  if (msg.type === 'needs' && msg.needs[0]) ws.send(JSON.stringify({ type: 'watch', id: msg.needs[0].id, width: 390, height: 700 }));
});
```
