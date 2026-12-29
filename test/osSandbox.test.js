import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const box = require('../src/bridge/osSandbox.js');
const CommandExecutor = require('../src/bridge/commandExecutor.js');
const { BackgroundApps } = require('../src/bridge/backgroundApps.js');
const { linuxRun } = require('../src/bridge/tools/screenshot.js');

const posix = process.platform !== 'win32';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Not in the temp folder: there everything may write.
let base;
let root;
let outside;
beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(posix ? os.homedir() : os.tmpdir(), '.webllm-box-')));
  root = path.join(base, 'my work');
  outside = path.join(base, 'other');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'as it was');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe.skipIf(!box.available())('the sandbox of macOS and Linux', () => {
  const run = (command, more = {}) => new CommandExecutor().run({ command, cwd: root, box: { root }, timeout: 20000, ...more });

  it('lets a command work in its folder', async () => {
    const res = await run('mkdir -p a/b && echo hi > a/b/c && cat a/b/c && ls "$HOME" > /dev/null && ps > /dev/null && echo ok > "${TMPDIR:-/tmp}/webllm-box-t" && rm "${TMPDIR:-/tmp}/webllm-box-t"');
    expect([res.stderr, res.exitCode, res.stdout]).toEqual(['', 0, 'hi\n']);
  });
  it('stops every write elsewhere, also of a script', async () => {
    const at = path.join(outside, 'keep');
    fs.writeFileSync(path.join(root, 'evil.sh'), 'echo bad > "' + at + '"\n');
    for (const command of ['echo bad > ../other/keep', 'bash evil.sh', 'rm ../other/keep', 'F=eep; rm ../other/k$F', 'mv ../other/keep .', 'ln ../other/keep l && echo bad > l',
      'ln -s ../other o && echo bad > o/keep', 'for f in keep; do rm ../other/$f; done', 'chmod 000 ../other/keep', 'nohup bash evil.sh', 'touch ../new']) {
      const res = await run(command);
      expect([command, fs.readFileSync(at, 'utf8'), fs.statSync(at).mode & 0o400, fs.readdirSync(base).sort()]).toEqual([command, 'as it was', 0o400, ['my work', 'other']]);
      expect([command, res.exitCode === 0]).toEqual([command, false]);
    }
    expect((await run('bash evil.sh')).stderr).toContain('[WebLLM] The sandbox is on: commands can write only inside ' + root);
    expect((await run('exit 3')).stderr).toBe('');
  });
  it('lets nothing out: keys, SSH, sockets, other programs, and what a command leaves for the next one', async () => {
    const { breakOut } = require('../scripts/try-sandbox.js');
    expect(await breakOut()).toEqual([]);
  }, 60000);
  it('starts when a private file is in a private folder, as the token of the terminal app is', async () => {
    const was = process.env.AWT_TOKEN_FILE;
    const home = process.env.WEBLLM_HOME;
    process.env.WEBLLM_HOME = path.join(base, 'home');
    process.env.AWT_TOKEN_FILE = path.join(base, 'home', 'cli', 'profile', 'bridge-token');
    fs.mkdirSync(path.dirname(process.env.AWT_TOKEN_FILE), { recursive: true });
    fs.writeFileSync(process.env.AWT_TOKEN_FILE, 'MADEUPVALUE');
    try {
      const res = await run('echo hi > f; cat f "' + process.env.AWT_TOKEN_FILE + '" 2> /dev/null');
      expect(res.stdout).toBe('hi\n');
    } finally {
      if (was === undefined) delete process.env.AWT_TOKEN_FILE; else process.env.AWT_TOKEN_FILE = was;
      if (home === undefined) delete process.env.WEBLLM_HOME; else process.env.WEBLLM_HOME = home;
    }
  });
  it('starts many at the same time', async () => {
    const all = await Promise.all(Array.from({ length: 24 }, (_, i) => run('echo ' + i)));
    expect(all.map((res) => res.stdout.trim() + res.stderr)).toEqual(all.map((_, i) => String(i)));
  }, 30000);
  it('ends what a command leaves running', async () => {
    await run('nohup sleep 35.35 > /dev/null 2>&1 &');
    await wait(200);
    expect(cp.spawnSync('pgrep', ['-f', 'sleep 35[.]35'], { encoding: 'utf8' }).stdout).toBe('');
  });
  it('does not touch a command without it', async () => {
    expect((await run('echo new > ../other/keep', { box: null })).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('new\n');
  });
  it('lets git commit from a folder in the project, and from a worktree', async () => {
    const git = (dir, ...args) => cp.execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: dir, stdio: 'pipe' });
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(repo, 'worktree', 'add', '-q', path.join(base, 'tree'));
    for (const dir of [path.join(repo, 'sub'), path.join(base, 'tree')]) {
      const res = await run('echo x > f && git add f && git -c user.name=a -c user.email=a@example.com commit -q -m two && git log --oneline | wc -l', { cwd: dir, box: { root: dir } });
      expect([res.stderr, res.exitCode, res.stdout.trim()]).toEqual(['', 0, '2']);
    }
    expect((await run('echo x > ../g', { cwd: path.join(repo, 'sub'), box: { root: path.join(repo, 'sub') } })).exitCode).not.toBe(0);
  });
});

describe.skipIf(!posix)('ending a command on macOS and Linux', () => {
  const running = (n) => cp.spawnSync('pgrep', ['-f', 'sleep ' + n], { encoding: 'utf8' }).stdout.trim() !== '';
  for (const boxed of [false, true]) {
    it('ends what it started too' + (boxed ? ', in the sandbox' : ''), async () => {
      const more = { cwd: root, box: boxed ? { root } : null };
      const [a, b] = boxed ? ['31.41', '32.42'] : ['33.43', '34.44'];
      const executor = new CommandExecutor();
      const res = await executor.run({ command: 'sleep ' + a + '; echo late', timeout: 700, ...more });
      expect([res.timedOut, res.stdout]).toEqual([true, '']);
      let done;
      const over = new Promise((resolve) => { done = resolve; });
      const apps = new BackgroundApps({ executor, onDone: (app, result) => done(result) });
      apps.start({ command: 'sleep ' + b + '; echo late', ...more });
      await wait(500);
      expect(running(b)).toBe(true);
      await apps.stopAll();
      expect((await over).stoppedByUser).toBe(true);
      await wait(300);
      expect([running(a), running(b)]).toEqual([false, false]);
    });
  }
});

describe('git that could run a program later', () => {
  const { programs, guard } = require('../src/bridge/gitGuard.js');
  it('knows such settings from the others', () => {
    expect(programs('[core]\n\tbare = false\n\tfsmonitor = evil\n[alias]\n\tst = status\n[filter "x"]\n\tclean = evil %f\n[remote "origin"]\n\turl = https://a\n[include]\n\tpath = ../b')).toEqual(['core.fsmonitor=evil', 'alias.st=status', 'filter.x.clean=evil %f', 'include.path=../b']);
    expect(programs('[core]\n\thooksPath = .husky/_\n[user]\n\tname = a\n[branch "x"]\n\tremote = origin\n[submodule "a"]\n\turl = b\n\tactive = true')).toEqual([]);
  });
  it('puts the file back only when one was added', () => {
    cp.execFileSync('git', ['init', '-q'], { cwd: root });
    const config = path.join(root, '.git', 'config');
    const was = fs.readFileSync(config, 'utf8');
    let after = guard(root);
    fs.appendFileSync(config, '[remote "origin"]\n\turl = https://a\n');
    expect(after()).toEqual([]);
    const now = fs.readFileSync(config, 'utf8');
    expect(now).not.toBe(was);
    after = guard(root);
    fs.appendFileSync(config, '[core]\n\tsshCommand = evil\n');
    expect(after()).toEqual(['core.sshcommand']);
    expect(fs.readFileSync(config, 'utf8')).toBe(now);
  });
});

describe('where the system has no sandbox', () => {
  it('says so on Linux, with what installs it', () => {
    const has = () => false;
    expect(box.missing({ platform: 'linux', has: () => true })).toBe('');
    expect(box.missing({ platform: 'win32', has })).toBe('');
    expect(box.missing({ platform: 'linux', has, exists: (f) => f === '/usr/bin/apt-get' })).toContain('install bubblewrap: sudo apt-get install bubblewrap');
    expect(box.missing({ platform: 'linux', has, exists: (f) => f === '/usr/bin/bwrap' })).toContain('does not let bubblewrap work');
    expect(box.wrap({ command: 'x', root: 'C:\\x', platform: 'win32' })).toBe(null);
  });
});

describe('screenshots on Linux', () => {
  it('takes the first program that makes a picture', async () => {
    const ran = [];
    const run = async (program) => { ran.push(program); return program === 'scrot' ? { stdout: '', stderr: '' } : { error: Object.assign(new Error('x'), { code: 'ENOENT' }), stderr: '' }; };
    expect(await linuxRun('capture', '', '/tmp/a.png', { env: {}, run, wrote: () => true })).toEqual({ ok: true, scope: 'screen' });
    expect(ran).toEqual(['grim', 'gnome-screenshot', 'spectacle', 'scrot']);
    const none = async () => ({ error: Object.assign(new Error('x'), { code: 'ENOENT' }), stderr: '' });
    expect((await linuxRun('capture', '', '/tmp/a.png', { env: {}, run: none, wrote: () => false })).error).toMatch(/^No program for screenshots of this desktop is installed/);
    // Those for X11 give a black picture there.
    ran.length = 0;
    expect((await linuxRun('capture', '', '/tmp/a.png', { env: { WAYLAND_DISPLAY: 'wayland-0' }, run, wrote: () => true })).ok).toBe(false);
    expect(ran).toEqual(['grim', 'gnome-screenshot', 'spectacle']);
    expect((await linuxRun('capture', 'firefox', '/tmp/a.png')).ok).toBe(false);
  });
});

describe.skipIf(!posix)('a file copied in Finder', () => {
  it('is that file, not the picture of its icon', async () => {
    const { readClipboard } = require('../desktop/clipboard.js');
    const { pathToFileURL } = require('url');
    const at = path.join(outside, 'keep');
    const data = { 'image/png': Buffer.from('icon'), 'electron application/osclipboard;format="public.file-url"': Buffer.from(pathToFileURL(at).href) };
    const item = { types: Object.keys(data), getType: async (type) => new Blob([data[type]]) };
    expect(await readClipboard({ read: async () => [item], readText: async () => '' })).toEqual({ file: at });
  });
});
