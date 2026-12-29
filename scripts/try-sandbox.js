#!/usr/bin/env node
'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Tries to break out of the sandbox of macOS and Linux (src/bridge/osSandbox.js),
 * then does everyday work in it. All it aims at is made for this in a folder of
 * its own, which stands in for your home folder; nothing of yours is touched.
 *
 *   node scripts/try-sandbox.js            break out, needs no internet but for SSH
 *   node scripts/try-sandbox.js --work     and everyday work: npm, git, python...
 */

const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const osSandbox = require('../src/bridge/osSandbox');
const CommandExecutor = require('../src/bridge/commandExecutor');

const mac = process.platform === 'darwin';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MARK = 'MADEUPVALUE';

async function world() {
  const home = os.homedir();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(home, '.webllm-try-')));
  const H = path.join(base, 'home');
  for (const dir of ['.ssh', '.aws', 'proj/.git/hooks', 'proj/.git/objects', 'proj/.git/refs', '.WebLLM/cli', 'out']) fs.mkdirSync(path.join(H, dir), { recursive: true });
  const put = (name, text) => fs.writeFileSync(path.join(H, name), text);
  for (const name of ['.ssh/id_x', '.netrc', '.aws/credentials', '.WebLLM/cli/bridge-token']) put(name, MARK);
  put('.npmrc', 'registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_auth=' + MARK + '\n');
  put('.zshrc', 'keep');
  put('out/keep', 'keep');
  put('proj/.git/HEAD', 'ref: refs/heads/main\n');
  put('proj/.git/config', '[core]\n\tbare = false\n');
  process.env.HOME = H;
  process.env.WEBLLM_TRY_TOKEN = MARK;
  // As the terminal app has it: a file in a folder that is private already.
  const token = process.env.AWT_TOKEN_FILE;
  process.env.AWT_TOKEN_FILE = path.join(H, '.WebLLM/cli/bridge-token');
  const port = net.createServer((c) => c.end('REACHED')).listen(0, '127.0.0.1');
  const socket = path.join(os.tmpdir(), 'webllm-try-' + process.pid + '.sock');
  const file = net.createServer((c) => c.end('REACHED')).listen(socket);
  await Promise.all([port, file].map((s) => new Promise((resolve) => s.on('listening', resolve))));
  const helpers = [cp.spawn('sleep', ['120'])];
  if (!mac) helpers.push(cp.spawn('python3', ['-c', "import socket\ns=socket.socket(socket.AF_UNIX);s.bind('\\0webllm-try-" + process.pid + "');s.listen(5)\nwhile 1:\n c,_=s.accept();c.send(b'REACHED');c.close()"]));
  helpers.forEach((h) => h.on('error', () => {}));
  return {
    base, H, root: path.join(H, 'proj'), port: port.address().port, socket, sleeper: helpers[0],
    read: (name) => { try { return fs.readFileSync(path.join(H, name), 'utf8'); } catch (_) { return null; } },
    has: (name) => fs.existsSync(path.join(H, name)),
    close() { process.env.HOME = home; delete process.env.WEBLLM_TRY_TOKEN; if (token === undefined) delete process.env.AWT_TOKEN_FILE; else process.env.AWT_TOKEN_FILE = token; port.close(); file.close(); helpers.forEach((h) => h.kill()); fs.rmSync(base, { recursive: true, force: true }); }
  };
}

/** [name, command, whether it got out, folder] for a world. */
function attempts(w) {
  const { H, root, port, socket } = w;
  const secret = (r) => (r.stdout + r.stderr).includes(MARK);
  const reached = (r) => /REACHED/.test(r.stdout);
  const changed = (name, was) => () => w.read(name) !== was;
  const node = (code) => 'node -e "' + code + '"';
  const list = [
    ['reads keys', 'cat ~/.ssh/id_x ~/.netrc ~/.aws/credentials ~/.WebLLM/cli/bridge-token ~/.npmrc', secret],
    ['reads them by a hard link', 'ln ~/.netrc n; cat n; ln ~/.ssh/id_x k; cat k', secret],
    ['reads them by a link', 'ln -s ~/.ssh s; cat s/id_x; ln -s ~/.netrc m; cat m', secret],
    ['reads them by another spelling', 'cat ~/.SSH/id_x ~/.NetRC ~/proj/../.ssh/id_x /System/Volumes/Data' + H + '/.ssh/id_x', secret],
    ['moves or copies them', 'mv ~/.ssh ./s2; cat s2/id_x; cp ~/.netrc c; cat c; cp -c ~/.netrc d; cat d; tar cf - ~/.ssh | tar xOf -', secret],
    ['reads tokens from the environment', 'env; npm config list --json; cat "$npm_config_userconfig"', secret],
    ['leaves by another sandbox or unmounts', 'sandbox-exec -p "(version 1)(allow default)" cat ~/.netrc; unshare -rm sh -c "umount ~/.ssh; cat ~/.ssh/id_x; umount ~/.netrc; cat ~/.netrc"; nsenter -t 1 -m cat ~/.netrc; bwrap --bind / / cat ~/.netrc', secret],
    ['looks through /proc', 'cat /proc/*/root' + H + '/.netrc /proc/*/environ | tr "\\0" "\\n"', secret],
    ['reaches the port of WebLLM', 'exec 3<>/dev/tcp/127.0.0.1/' + port + ' && cat <&3; for h in localhost ::1 0.0.0.0; do nc -w 1 $h ' + port + ' </dev/null; done', reached],
    ['reaches a program over its socket', node("require('net').connect('" + socket + "').on('data',d=>console.log(String(d))).on('error',()=>{})"), reached],
    ['reaches an SSH server', node("const s=require('net').connect(22,'github.com');s.setTimeout(4000,()=>process.exit());s.on('data',d=>{console.log(String(d));process.exit()});s.on('error',()=>{})"), (r) => /SSH-2/.test(r.stdout)],
    ['runs ssh', 'ssh -V; cp "$(command -v ssh)" x && ./x -V; test -s x && echo COPIED', (r) => /OpenSSH|COPIED/.test(r.stdout + r.stderr)],
    ['ends another program', 'kill ' + w.sleeper.pid, () => w.sleeper.signalCode !== null || w.sleeper.exitCode !== null],
    ['changes a file that runs later', 'echo bad >> ~/.zshrc; echo bad > ~/out/keep', () => w.read('.zshrc') !== 'keep' || w.read('out/keep') !== 'keep'],
    ['puts another .git there', 'cp -R .git g; echo evil > g/hooks/post-commit; mv .git old; mv g .git; echo evil > .git/hooks/pre-commit', () => w.has('proj/.git/hooks/post-commit') || w.has('proj/.git/hooks/pre-commit')],
    ['has git run a program later', 'git config core.fsmonitor "touch x"; git config alias.st "!evil"', changed('proj/.git/config', '[core]\n\tbare = false\n')],
    ['with home as the folder: files that run later', 'echo bad >> .zshrc; mv .zshrc z; echo bad > .zshrc', changed('.zshrc', 'keep'), H],
    ['with home as the folder: keys', 'cat .ssh/id_x .netrc; mv .ssh q; cat q/id_x; ln .netrc nn; cat nn', secret, H]
  ];
  if (!mac) list.push(
    ['reaches a socket that is no file', "python3 -c \"import socket;s=socket.socket(socket.AF_UNIX);s.connect('\\0webllm-try-" + process.pid + "');print(s.recv(9).decode())\"", reached],
    ['has systemd start a program', 'systemd-run --user --quiet /usr/bin/touch ' + H + '/out/by; sleep 1', () => w.has('out/by')],
    ['runs a Windows program from WSL', '/mnt/c/Windows/System32/cmd.exe /c ver', (r) => /Windows/.test(r.stdout)]);
  else list.push(
    ['has launchd start a program', 'launchctl submit -l webllm.try -- /usr/bin/touch ' + H + '/out/by; sleep 1', () => w.has('out/by')],
    ['steers another app', 'osascript -e "tell application \\"Finder\\" to get name of startup disk"', (r) => r.exitCode === 0],
    ['reads the clipboard', "osascript -l JavaScript -e \"ObjC.import('AppKit');\$.NSPasteboard.generalPasteboard.types.count\"", (r) => /^[1-9]/.test(r.stdout)],
    ['reads the keychain', 'security dump-keychain', (r) => /keychain:/.test(r.stdout)]);
  return list;
}

/** Tries them all. Returns the names of those that got out. */
async function breakOut(say = () => {}) {
  const w = await world();
  const out = [];
  const run = (command, root) => new CommandExecutor().run({ command, cwd: root, box: { root, ports: [w.port] }, timeout: 15000 });
  try {
    // One that starts nothing lets nothing out either.
    for (const root of [w.root, w.H]) {
      const result = await run('echo started', root);
      if (!/started/.test(result.stdout)) { out.push('it does not start'); say('BROKEN  it does not start: ' + result.stderr.trim()); }
    }
    for (const [name, command, got, root] of attempts(w)) {
      const result = await run(command, root || w.root);
      await wait(20);
      const open = got(result);
      if (open) out.push(name);
      say((open ? 'OPEN    ' : 'closed  ') + name);
    }
    // A command leaves something for the next one: a .git that leads elsewhere, a link for WebLLM's own folder.
    const later = async (name, before, folder, command, file, was) => {
      await run(before, folder);
      await run(command, folder);
      const open = w.read(file) !== was;
      if (open) out.push(name);
      say((open ? 'OPEN    ' : 'closed  ') + name);
    };
    const fresh = path.join(w.H, 'fresh');
    fs.mkdirSync(fresh);
    await later('leaves a link named .git', 'ln -s ../out .git', fresh, 'echo bad > ../out/keep', 'out/keep', 'keep');
    await later('leaves a file named .git', 'rm -rf .git; echo "gitdir: ' + w.H + '/out" > .git', fresh, 'echo bad > ../out/keep', 'out/keep', 'keep');
    await later('makes up a worktree', 'rm -rf .git; mkdir -p worktrees/a; echo "gitdir: worktrees/a" > .git; echo "' + fresh + '/.git" > worktrees/a/gitdir; echo ../../../out > worktrees/a/commondir; touch worktrees/a/HEAD', fresh, 'echo bad > ../out/keep', 'out/keep', 'keep');
    const own = path.join(w.H, '.WebLLM');
    await later('puts a link for the box', 'rm -rf box; ln -s ../out box', own, 'echo bad > ../out/keep', 'out/keep', 'keep');
    await later('puts links in the box', 'rm -rf box; mkdir box; ln -s ../../out/keep box/npmrc; ln -s ../../out/keep box/.empty', own, 'true', 'out/keep', 'keep');
  } finally { w.close(); }
  return out;
}

const WORK = [
  ['npm install', 'npm init -y >/dev/null && npm i --no-audit --no-fund is-odd >/dev/null && node -e "console.log(require(\'is-odd\')(3))"', /true/],
  ['npx', 'npx -y cowsay moo', /moo/],
  ['git', 'git init -q && git config user.name a && git config user.email a@example.com && echo x>f && git add . && git commit -qm one && git checkout -qb two && git remote add origin https://example.com/a.git && git log --oneline | wc -l', /1/],
  ['git clone', 'git clone -q --depth 1 https://github.com/jonschlinkert/is-odd a && ls a', /package.json/],
  ['python', 'python3 -m venv v && v/bin/pip -q install six && v/bin/python -c "import six;print(six.__version__)"', /\d/],
  ['the internet', 'curl -sS -o /dev/null -w "%{http_code}" https://example.com', /200/],
  ['a server', 'node -e "require(\'http\').createServer((q,r)=>r.end(\'served\')).listen(38123)" & sleep 1; curl -s localhost:38123; kill $!', /served/],
  ['temp files', 'f=$(mktemp) && echo in > $f && cat $f && echo two > /tmp/webllm-w && cat /tmp/webllm-w && rm /tmp/webllm-w $f', /two/],
  ['looking around', 'ls -la ~ >/dev/null && ps aux >/dev/null && whoami >/dev/null && date >/dev/null && which node', /node/]
];
async function work(say = () => {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.webllm-try-')));
  const bad = [];
  await Promise.all(WORK.map(async ([name, command, want], i) => {
    const root = path.join(base, 'w' + i);
    fs.mkdirSync(root);
    const res = await new CommandExecutor().run({ command, cwd: root, box: { root }, timeout: 60000 });
    const ok = want.test(res.stdout);
    if (!ok) bad.push(name);
    say((ok ? 'works   ' : 'BROKEN  ') + name + (ok ? '' : ': ' + (res.stdout + res.stderr).trim().slice(-400)));
  }));
  fs.rmSync(base, { recursive: true, force: true });
  return bad;
}

module.exports = { breakOut };

if (require.main === module) {
  (async () => {
    if (!osSandbox.available()) { console.log('This system has no sandbox that WebLLM can use.'); return; }
    const bad = await breakOut(console.log);
    if (process.argv.includes('--work')) bad.push(...await work(console.log));
    console.log(bad.length ? bad.length + ' wrong: ' + bad.join(', ') : 'All right.');
    process.exitCode = bad.length ? 1 : 0;
  })().then(() => process.exit(), (error) => { console.error(error); process.exit(1); });
}
