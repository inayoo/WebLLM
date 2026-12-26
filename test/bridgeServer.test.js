const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

// Keep tool files out of the real %TEMP%\LLM2Shell\media folder.
process.env.AWT_MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-media-test-'));
const { createBridgeServer } = require('../bridge/server');
const SessionStore = require('../src/bridge/sessionStore');

const isWin = process.platform === 'win32';

function open(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('open timeout')), 5000);
  });
}

function nextMessage(ws, predicate, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs);
    const onMessage = (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (_) { return; }
      if (!predicate || predicate(m)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(m);
      }
    };
    ws.on('message', onMessage);
  });
}

describe('Bridge server (WebSocket integration)', () => {
  let bridge;

  beforeAll(async () => {
    bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      sessions: new SessionStore({ cwd: process.cwd() })
    });
  });

  afterAll(async () => {
    if (bridge) await bridge.close();
  });

  it('rejects a wrong token', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'wrong' }));
    const m = await nextMessage(ws, (x) => x.type === 'auth.error' || x.type === 'closed');
    expect(['auth.error']).toContain(m.type);
    ws.close();
  });

  it('accepts the right token and lists sessions', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    const hello = await nextMessage(ws, (x) => x.type === 'hello.ok');
    expect(hello.version).toBeTruthy();
    expect(Array.isArray(hello.sessions)).toBe(true);
    expect(hello.sessions.length).toBeGreaterThan(0);
    ws.close();
  });

  it('runs a command and streams output + a result', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (x) => x.type === 'hello.ok');

    const reqId = 'test-run-1';
    const command = isWin ? 'Write-Output "bridge-ok"' : 'echo bridge-ok';

    const outputs = [];
    ws.on('message', (raw) => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.type === 'output' && m.reqId === reqId) outputs.push(m);
      } catch (_) {}
    });

    ws.send(JSON.stringify({ type: 'run', reqId, command }));
    const result = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === reqId);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('bridge-ok');
    expect(result.status).toBe('success');
    expect(outputs.length).toBeGreaterThan(0);
    ws.close();
  }, 45000);

  it('moves the folder for a plain cd without running it a second time from the new folder', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-cd-test-'));
    fs.mkdirSync(path.join(base, 'test'));
    const store = new SessionStore({ cwd: base });
    const local = await createBridgeServer({ host: '127.0.0.1', port: 0, token: 'cd-token', sessions: store });
    try {
      const ws = await open(`ws://127.0.0.1:${local.port}`);
      ws.send(JSON.stringify({ type: 'hello', token: 'cd-token' }));
      await nextMessage(ws, (x) => x.type === 'hello.ok');
      ws.send(JSON.stringify({ type: 'run', reqId: 'cd-1', command: 'cd test' }));
      const moved = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === 'cd-1');
      expect(moved).toMatchObject({ exitCode: 0, stderr: '' });
      expect(moved.stdout).toBe('Now in ' + path.join(base, 'test') + '\n');
      expect(store.resolveCwd(store.list()[0].id)).toBe(path.join(base, 'test'));
      // A folder that does not exist runs in the shell, which reports it.
      ws.send(JSON.stringify({ type: 'run', reqId: 'cd-2', command: 'cd missing-folder' }));
      const missing = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === 'cd-2');
      expect(missing.stderr + missing.stdout).toMatch(/missing-folder/);
      expect(store.resolveCwd(store.list()[0].id)).toBe(path.join(base, 'test'));
      ws.close();
    } finally {
      await local.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 45000);

  it('moves to a folder and then runs an llm2shell tool written after it', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-cd-tool-'));
    fs.mkdirSync(path.join(base, 'app'));
    const store = new SessionStore({ cwd: base });
    const local = await createBridgeServer({ host: '127.0.0.1', port: 0, token: 'cd-tool-token', sessions: store });
    try {
      const ws = await open(`ws://127.0.0.1:${local.port}`);
      ws.send(JSON.stringify({ type: 'hello', token: 'cd-tool-token' }));
      await nextMessage(ws, (m) => m.type === 'hello.ok');
      for (const [i, command] of ['cd app; llm2shell stop 7', 'Set-Location "' + path.join(base, 'app') + '"\nllm2shell stop 7'].entries()) {
        store.list()[0].cwd = base;
        store.get(store.list()[0].id).cwd = base;
        ws.send(JSON.stringify({ type: 'run', reqId: 'ct-' + i, command }));
        const res = await nextMessage(ws, (m) => m.type === 'result' && m.reqId === 'ct-' + i);
        expect(res.stderr).toContain('No background app 7 is running.');
        expect(store.resolveCwd(store.list()[0].id)).toBe(path.join(base, 'app'));
      }
      ws.close();
    } finally {
      await local.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reports a non-zero exit code', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (x) => x.type === 'hello.ok');

    const reqId = 'test-run-2';
    ws.send(JSON.stringify({ type: 'run', reqId, command: 'exit 5' }));
    const result = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === reqId);
    expect(result.exitCode).toBe(5);
    expect(result.status).toBe('failed');
    ws.close();
  }, 45000);

  it('reports a malformed command as invalid without executing it', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (x) => x.type === 'hello.ok');

    const reqId = 'test-run-bad-quote';
    ws.send(JSON.stringify({ type: 'run', reqId, command: 'ssh myserver "unterminated' }));
    const result = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === reqId);

    expect(result.invalid).toBe(true);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('Refusing to run');
    expect(result.stderr).not.toContain('ParserError');
    ws.close();
  }, 45000);

  it('separates approved auto-run commands from unrestricted manual execution', async () => {
    const ws = await open('ws://127.0.0.1:' + bridge.port);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (message) => message.type === 'hello.ok');

    async function autoRun(reqId, command) {
      ws.send(JSON.stringify({ type: 'run.auto', reqId, command }));
      return nextMessage(ws, (message) => message.type === 'result' && message.reqId === reqId);
    }

    const approved = await autoRun('auto-allowed', 'pwd');
    expect(approved.exitCode).toBe(isWin ? -1 : 0);
    if (!isWin) expect(approved.stdout.trim()).toBeTruthy();

    const listing = await autoRun('auto-listing', 'ls -lh');
    expect(listing.exitCode).toBe(isWin ? -1 : 0);
    if (!isWin) expect(listing.stdout).toContain('package.json');

    const outside = await autoRun('auto-listing-path', 'ls -lh /');
    expect(outside.exitCode).toBe(-1);
    expect(outside.stdout).toBe('');

    const blocked = await autoRun('auto-blocked', 'pwd; date');
    expect(blocked.exitCode).toBe(-1);
    expect(blocked.stdout).toBe('');
    expect(blocked.stderr).toContain('requires Run');
    ws.close();
  });

  it('refuses run.any unless the bridge was started with Agentic mode allowed', async () => {
    const ws = await open('ws://127.0.0.1:' + bridge.port);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    const hello = await nextMessage(ws, (message) => message.type === 'hello.ok');
    expect(hello.allowAnyCommand).toBe(false);

    ws.send(JSON.stringify({ type: 'run.any', reqId: 'any-off', command: 'echo should-not-run' }));
    const reply = await nextMessage(ws, (message) => message.reqId === 'any-off');
    expect(reply.type).toBe('error');
    expect(reply.message).toContain('npm run start:agentic');
    ws.close();
  });

  it('handles llm2shell tool commands itself and returns their attachments', async () => {
    const ws = await open('ws://127.0.0.1:' + bridge.port);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (message) => message.type === 'hello.ok');

    ws.send(JSON.stringify({ type: 'run', reqId: 'tool-attach', command: 'llm2shell attach package.json' }));
    const result = await nextMessage(ws, (message) => message.type === 'result' && message.reqId === 'tool-attach');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('package.json');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({ name: 'package.json', type: 'application/json' });
    const json = JSON.parse(Buffer.from(result.attachments[0].data, 'base64').toString('utf8'));
    expect(json.name).toBe('webllm');

    // The read-only allowlist never reaches the tools.
    ws.send(JSON.stringify({ type: 'run.auto', reqId: 'tool-auto', command: 'llm2shell help' }));
    const refused = await nextMessage(ws, (message) => message.type === 'result' && message.reqId === 'tool-auto');
    expect(refused.exitCode).toBe(-1);
    expect(refused.attachments).toBeUndefined();
    ws.close();
  });

  it('reports a port that is already in use as a failed start, without crashing', async () => {
    const holder = require('net').createServer();
    await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const { port } = holder.address();
    let uncaught = null;
    const onUncaught = (error) => { uncaught = error; };
    process.on('uncaughtException', onUncaught);
    try {
      await expect(createBridgeServer({ host: '127.0.0.1', port, token: 'fake-token-port', sessions: new SessionStore({ cwd: process.cwd() }) }))
        .rejects.toMatchObject({ code: 'EADDRINUSE' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toBe(null);
    } finally {
      process.off('uncaughtException', onUncaught);
      holder.close();
    }
  });

  it('starts chats without a folder in the default folder, and follows the one picked in Settings', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-default-'));
    const first = path.join(base, 'LLM2Shell', 'projects');
    const picked = path.join(base, 'work');
    const sessions = new SessionStore(); // starts in the home folder
    const b = await createBridgeServer({ host: '127.0.0.1', port: 0, token: 'folder-token', sandboxRoot: first, useDefaultFolder: true, sessions });
    try {
      expect(sessions.list()[0].cwd).toBe(first);
      expect(fs.statSync(first).isDirectory()).toBe(true);
      const desk = await open('ws://127.0.0.1:' + b.port);
      desk.send(JSON.stringify({ type: 'hello', token: 'folder-token', client: 'desktop' }));
      await nextMessage(desk, (m) => m.type === 'hello.ok');
      desk.send(JSON.stringify({ type: 'sandbox.set', reqId: 'pick', defaultRoot: picked }));
      await nextMessage(desk, (m) => m.reqId === 'pick');
      expect(sessions.list()[0].cwd).toBe(picked);
      // Back to the built-in default.
      desk.send(JSON.stringify({ type: 'sandbox.set', reqId: 'reset', defaultRoot: '' }));
      await nextMessage(desk, (m) => m.reqId === 'reset');
      expect(sessions.list()[0].cwd).toBe(first);
      desk.close();
    } finally {
      await b.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
    // A bridge embedded elsewhere keeps the folder it was given.
    const kept = new SessionStore({ cwd: process.cwd() });
    const c = await createBridgeServer({ host: '127.0.0.1', port: 0, token: 'x', sandboxRoot: first, useDefaultFolder: true, sessions: kept });
    try { expect(kept.list()[0].cwd).toBe(process.cwd()); } finally { await c.close(); }
  });

  it('runs any command through run.any when the bridge allows it', async () => {
    const permissive = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      token: 'any-token',
      allowAnyCommand: true,
      sessions: new SessionStore({ cwd: process.cwd() })
    });
    try {
      const ws = await open('ws://127.0.0.1:' + permissive.port);
      ws.send(JSON.stringify({ type: 'hello', token: 'any-token' }));
      const hello = await nextMessage(ws, (message) => message.type === 'hello.ok');
      expect(hello.allowAnyCommand).toBe(true);

      // A chained command the read-only allowlist refuses.
      const command = isWin ? 'Write-Output one; Write-Output two' : 'echo one && echo two | tr a-z A-Z';
      ws.send(JSON.stringify({ type: 'run.any', reqId: 'any-on', command }));
      const result = await nextMessage(ws, (message) => message.type === 'result' && message.reqId === 'any-on');
      expect(result.exitCode).toBe(0);
      expect(result.stdout.replace(/\r/g, '')).toBe(isWin ? 'one\ntwo\n' : 'one\nTWO\n');

      // The safety net holds a critical command the AI would run on its own,
      // says why, and runs nothing; the same command run by hand is allowed.
      const critical = isWin ? 'Set-Content C:\\Windows\\System32\\webllm-test.txt x' : 'echo x > /etc/webllm-test';
      ws.send(JSON.stringify({ type: 'run.any', reqId: 'any-held', command: critical }));
      const held = await nextMessage(ws, (message) => message.reqId === 'any-held');
      expect(held).toMatchObject({ type: 'error', held: true, line: expect.stringContaining('webllm-test') });
      expect(held.reason).toMatch(isWin ? /^change files in C:\\Windows\\System32, a Windows system folder$/i : /\/etc, a system folder/);
      expect(held.message).toMatch(/^WebLLM held a command for you: it would change files in .*Nothing ran\. Reading, listing and scanning anything is fine.*press Run on its code block/);
      // Reading the same folder runs.
      const reading = isWin ? 'Write-Output (Test-Path C:\\Windows\\System32)' : 'ls /etc > /dev/null; echo ok';
      ws.send(JSON.stringify({ type: 'run.any', reqId: 'any-read', command: reading }));
      expect((await nextMessage(ws, (message) => message.reqId === 'any-read' && message.type === 'result')).exitCode).toBe(0);
      ws.send(JSON.stringify({ type: 'run', reqId: 'by-hand', command: isWin ? 'Write-Output (Test-Path C:\\Windows\\System32)' : 'echo /etc' }));
      const byHand = await nextMessage(ws, (message) => message.type === 'result' && message.reqId === 'by-hand');
      expect(byHand.exitCode).toBe(0);

      // The sandbox keeps the AI's writes inside the session's folder: a
      // write outside comes back as a result that says it is not allowed.
      const outside = isWin
        ? 'Remove-Item -ErrorAction SilentlyContinue ..\\webllm-sandbox-missing.txt'
        : 'rm -f ../webllm-sandbox-missing.txt';
      ws.send(JSON.stringify({ type: 'run.any', reqId: 'sbx', command: outside }));
      const blocked = await nextMessage(ws, (message) => message.reqId === 'sbx' && message.type === 'result');
      expect(blocked).toMatchObject({ status: 'blocked', sandbox: true, exitCode: -1, sandboxRoot: process.cwd() });
      expect(blocked.stderr).toMatch(/^Not allowed: the sandbox is on/);
      expect(blocked.stderr).toMatch(/webllm-sandbox-missing\.txt, which is outside/);
      // Run by hand, the same command runs.
      ws.send(JSON.stringify({ type: 'run', reqId: 'sbx-hand', command: outside }));
      expect((await nextMessage(ws, (message) => message.reqId === 'sbx-hand' && message.type === 'result')).status).not.toBe('blocked');

      // Only the desktop app can turn it off.
      ws.send(JSON.stringify({ type: 'sandbox.set', reqId: 'sbx-ext', enabled: false }));
      expect(await nextMessage(ws, (message) => message.reqId === 'sbx-ext')).toMatchObject({ type: 'error' });
      const desk = await open('ws://127.0.0.1:' + permissive.port);
      desk.send(JSON.stringify({ type: 'hello', token: 'any-token', client: 'desktop' }));
      const deskHello = await nextMessage(desk, (message) => message.type === 'hello.ok');
      expect(deskHello.sandbox.enabled).toBe(true);
      desk.send(JSON.stringify({ type: 'sandbox.set', reqId: 'sbx-off', enabled: false }));
      expect(await nextMessage(desk, (message) => message.reqId === 'sbx-off')).toMatchObject({ type: 'sandbox', enabled: false });
      ws.send(JSON.stringify({ type: 'run.any', reqId: 'sbx-free', command: outside }));
      expect((await nextMessage(ws, (message) => message.reqId === 'sbx-free' && message.type === 'result')).status).not.toBe('blocked');
      desk.close();
      ws.close();
    } finally {
      await permissive.close();
    }
  }, 45000);

  it('prints literal text through auto-run and refuses shell expressions', async () => {
    const ws = await open('ws://127.0.0.1:' + bridge.port);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (message) => message.type === 'hello.ok');

    const examples = [
      { command: "printf '%s\\n' \"hello\"", output: 'hello\n' },
      { command: "printf 'hello again\\n'", output: 'hello again\n' },
      { command: 'echo "Hello from" the terminal', output: 'Hello from the terminal\n' },
      { command: 'echo -n "literal output"', output: 'literal output' },
      { command: 'printf "%s\\n" "$HOME"' },
      { command: "printf '%s\\n' hello; date" },
      { command: 'echo hello > output.txt' },
      { command: "printf '%b\\n' 'hello'" }
    ];
    for (const [index, { command, output }] of examples.entries()) {
      const reqId = 'auto-print-' + index;
      ws.send(JSON.stringify({ type: 'run.auto', reqId, command }));
      const result = await nextMessage(ws, (message) => message.type === 'result' && message.reqId === reqId);
      if (isWin || output === undefined) {
        expect(result.exitCode).toBe(-1);
        expect(result.stdout).toBe('');
      } else {
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(output);
      }
    }
    ws.close();
  });

  it('creates a local session in an existing folder and refuses a missing one', async () => {
    const ws = await open(`ws://127.0.0.1:${bridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token' }));
    await nextMessage(ws, (x) => x.type === 'hello.ok');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-ws-'));
    try {
      ws.send(JSON.stringify({ type: 'session.create', reqId: 'ws-1', name: 'shop', cwd: folder }));
      const created = await nextMessage(ws, (x) => x.reqId === 'ws-1');
      expect(created).toMatchObject({ type: 'session.created', session: { name: 'shop', type: 'local', cwd: path.resolve(folder) } });

      ws.send(JSON.stringify({ type: 'run', reqId: 'ws-run', sessionId: created.session.id,
        command: isWin ? '(Get-Location).Path' : 'pwd' }));
      const result = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === 'ws-run');
      expect(fs.realpathSync(result.stdout.trim())).toBe(fs.realpathSync(folder));

      const missing = path.join(folder, 'nope');
      ws.send(JSON.stringify({ type: 'session.create', reqId: 'ws-2', name: 'nope', cwd: missing }));
      const refused = await nextMessage(ws, (x) => x.reqId === 'ws-2');
      expect(refused).toMatchObject({ type: 'error', message: expect.stringContaining('does not exist') });
    } finally {
      ws.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('creates an SSH session and runs over the persistent connection', async () => {
    const fakeSsh = {
      connect: async () => {},
      exec: async () => ({ exitCode: 0, stdout: 'ssh-ok', stderr: '' }),
      close: () => {}
    };
    const store = new SessionStore({
      cwd: process.cwd(),
      sshFactory: () => fakeSsh,
      sshConfigResolver: () => null
    });
    const sshBridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      token: 'ssh-token',
      sessions: store
    });

    const ws = await open(`ws://127.0.0.1:${sshBridge.port}`);
    ws.send(JSON.stringify({ type: 'hello', token: 'ssh-token' }));
    await nextMessage(ws, (x) => x.type === 'hello.ok');

    const createReq = 'ssh-create-1';
    ws.send(
      JSON.stringify({
        type: 'session.create',
        reqId: createReq,
        sessionType: 'ssh',
        host: 'example.com',
        username: 'root'
      })
    );
    const created = await nextMessage(
      ws,
      (x) => x.type === 'session.created' && x.reqId === createReq
    );
    expect(created.session.type).toBe('ssh');
    expect(created.session.host).toBe('example.com');
    expect(created.session.password).toBeUndefined();

    const runReq = 'ssh-run-1';
    ws.send(
      JSON.stringify({ type: 'run', reqId: runReq, sessionId: created.session.id, command: 'echo hi' })
    );
    const result = await nextMessage(ws, (x) => x.type === 'result' && x.reqId === runReq);
    expect(result.stdout).toBe('ssh-ok');
    expect(result.exitCode).toBe(0);

    ws.send(JSON.stringify({ type: 'run.auto', reqId: 'ssh-auto', sessionId: created.session.id, command: 'pwd' }));
    const blocked = await nextMessage(ws, (message) => message.type === 'error' && message.reqId === 'ssh-auto');
    expect(blocked.message).toContain('requires a local session');

    ws.close();
    await sshBridge.close();
  }, 45000);
});
