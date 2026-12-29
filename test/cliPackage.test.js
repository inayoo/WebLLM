import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { build } = require('../scripts/build-cli.js');
const standalone = require('../cli/standalone.js');
const { pipePath } = require('../cli/pipe.js');
const { buildStamp } = require('../desktop/buildStamp.js');
const { createBridgeHost } = require('../desktop/bridgeHost.js');
const app = require('../package.json');
const electron = require('electron/package.json').version;

const dirs = [];
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-cli-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('the npm package', () => {
  let out;
  beforeAll(() => { out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'npm-pkg-')), 'npm'); build(out); });
  afterAll(() => fs.rmSync(path.dirname(out), { recursive: true, force: true }));
  const run = (...args) => cp.spawnSync(process.execPath, [path.join(out, 'cli', 'webllm.js'), ...args], { encoding: 'utf8', env: { ...process.env, WEBLLM_HOME: path.join(out, '..', 'home') } });

  it('has the terminal and none of the app’s window', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
    expect(pkg).toMatchObject({ name: 'webllm-cli', version: app.version, bin: { webllm: 'cli/webllm.js' }, os: ['win32', 'darwin', 'linux'] });
    // Its checksums are of one version.
    expect(pkg.dependencies).toEqual({ electron, ws: app.dependencies.ws });
    expect(pkg.scripts).toBeUndefined();
    expect(pkg.private).toBeUndefined();
    const has = (file) => fs.existsSync(path.join(out, file));
    for (const file of ['README.md', 'LICENSE', 'cli/engine.js', 'cli/GUIDE.md', 'browser/manifest.json', 'bridge/server.js', 'webllm-home/skills', 'docs/HARNESS_API.md']) expect([file, has(file)]).toEqual([file, true]);
    for (const file of ['desktop/main.js', 'desktop/localAi.js', 'desktop/renderer/index.html', 'cli/bin', 'cli/installer.nsh', 'bridge/.token', 'bridge/mcp.json', 'test']) expect([file, has(file)]).toEqual([file, false]);
    // A #! line that ends in \r does not start on macOS and Linux.
    expect(fs.readFileSync(path.join(out, 'cli', 'webllm.js'), 'utf8')).toMatch(/^#!\/usr\/bin\/env node\n/);
  });
  it('runs with Node, and says what is only in the app', () => {
    expect(run('--version').stdout.trim()).toBe(app.version);
    expect(run('docs').stdout).toContain('one without the app, for\nWindows, macOS and Linux');
    expect(run('docs', 'harness').stdout).toContain('# Harness API');
    expect(run('docs', 'phone').stdout).toContain('Only the WebLLM app for Windows');
    expect(run('-p', 'hi').status).toBe(2);
  });
  it('is for DeepSeek only', () => {
    const content = (dir) => fs.readdirSync(path.join(dir, 'browser', 'content')).sort();
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'browser', 'manifest.json'), 'utf8'));
    expect(manifest.version).toBe(app.version);
    expect(manifest.host_permissions).toEqual(['https://chat.deepseek.com/*']);
    expect(manifest.content_scripts.map((s) => s.matches)).toEqual([['https://chat.deepseek.com/*'], ['https://chat.deepseek.com/*']]);
    expect(content(out)).toEqual(['adapter.js', 'autoCommands.js', 'deepseek.js', 'markdown.js', 'pageMain.js', 'prompt.js']);
    // The one for trying it out can do more, and cannot be published.
    const other = path.join(temp(), 'npm');
    build(other, { forTrying: true });
    expect(content(other)).toContain('gemini.js');
    expect(JSON.parse(fs.readFileSync(path.join(other, 'package.json'), 'utf8')).private).toBe(true);
  });
  it('takes a task from a pipe', () => {
    const at = temp();
    const piped = cp.spawnSync(process.execPath, [path.join(out, 'cli', 'webllm.js')], { cwd: at, input: 'fix it', encoding: 'utf8', env: { ...process.env, WEBLLM_HOME: path.join(at, 'home') } });
    expect(piped.stderr).toContain('may not run commands in');
    expect(piped.status).toBe(2);
  });
  it('is made again in its own folder only', () => {
    fs.writeFileSync(path.join(out, 'left-over.txt'), 'x');
    build(out);
    expect(fs.existsSync(path.join(out, 'left-over.txt'))).toBe(false);
    const other = temp();
    fs.writeFileSync(path.join(other, 'yours.txt'), 'x');
    expect(() => build(other)).toThrow('has other files');
    expect(fs.readFileSync(path.join(other, 'yours.txt'), 'utf8')).toBe('x');
  });
});

describe('the browser of webllm from npm', () => {
  const fake = (log = []) => ({
    platform: 'linux',
    fetchZip: async (o) => { log.push(o); await o.downloadOptions.getProgressCallback({ percent: 0.426 }); return path.join(o.tempDirectory, 'e.zip'); },
    extract: async (_zip, dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'electron'), 'program'); }
  });
  it('is downloaded once, checked, and takes the place of the older one', async () => {
    const dir = temp();
    fs.mkdirSync(path.join(dir, '1.2.3'));
    fs.mkdirSync(path.join(dir, 'yours'));
    const log = [];
    const percents = [];
    const exe = await standalone.browser({ dir, ...fake(log), onProgress: (p) => percents.push(p) });
    expect(exe).toBe(path.join(dir, electron, 'electron'));
    expect(percents).toEqual([42]);
    expect(log[0]).toMatchObject({ version: electron, platform: 'linux' });
    expect(log[0].checksums['electron-v' + electron + '-linux-x64.zip']).toMatch(/^[0-9a-f]{64}$/);
    expect(log[0].unsafelyDisableChecksums).toBeUndefined();
    expect(fs.readdirSync(dir).sort()).toEqual([electron, 'yours']);
    expect(await standalone.browser({ dir, ...fake(log) })).toBe(exe);
    expect(log).toHaveLength(1);
  });
  it('leaves nothing half done, and says why', async () => {
    const dir = temp();
    await expect(standalone.browser({ dir, ...fake(), fetchZip: async () => { throw Object.assign(new Error('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND github.com') }); } }))
      .rejects.toThrow(/ENOTFOUND github\.com\. Check your internet/);
    await expect(standalone.browser({ dir, ...fake(), extract: async (_z, to) => { fs.mkdirSync(to); } })).rejects.toThrow('not complete');
    expect(fs.readdirSync(dir)).toEqual([]);
    await expect(standalone.browser({ dir, platform: 'sunos' })).rejects.toThrow('does not run on this kind of computer');
  });
  it('is the one for an Apple chip, also when Node is for Intel', () => {
    expect(standalone.cpu('darwin', 'x64', () => '1\n')).toBe('arm64');
    expect(standalone.cpu('darwin', 'x64', () => '')).toBe('x64');
    expect(standalone.cpu('linux', 'x64', () => { throw new Error('not asked'); })).toBe('x64');
  });
  it('draws on the screen of a Linux desktop, and nowhere on a server', () => {
    const flags = (env, more) => standalone.flags({ platform: 'linux', env, ...more });
    expect(flags({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toEqual(['--ozone-platform=x11']);
    expect(flags({})).toEqual(['--ozone-platform=headless']);
    expect(flags({ DISPLAY: ':9' }, { screenless: true })).toEqual(['--ozone-platform=headless']);
    expect(flags({ WEBLLM_NO_BROWSER_SANDBOX: '1' })).toContain('--no-sandbox');
    expect(standalone.flags({ platform: 'darwin', env: {} })).toEqual([]);
    expect(standalone.hasScreen('linux', {})).toBe(false);
    expect(standalone.hasScreen('darwin', {})).toBe(true);
  });
  it('says what helps when it does not start', () => {
    const why = (text) => standalone.whyNot(text, '/h/browser/electron', { install: () => 'sudo apt-get install libnss3' });
    expect(why('electron: error while loading shared libraries: libnss3.so: cannot open shared object file')).toMatch(/missing \(libnss3\.so\)[\s\S]*sudo apt-get install libnss3/);
    expect(why('FATAL: The SUID sandbox helper binary was found, but is not configured correctly.')).toContain('sudo chmod 4755');
    expect(why('Running as root without --no-sandbox is not supported.')).toContain('does not run as root');
    expect(why('one\nlast words\n')).toContain('last words');
    const line = (name, t64) => standalone.installLine((n) => n === name, () => t64);
    expect(line('apt-get', true)).toMatch(/libgtk-3-0t64 libasound2t64$/);
    expect(line('apt-get', false)).toMatch(/libgtk-3-0 libasound2$/);
    expect(line('dnf')).toContain('alsa-lib');
    expect(line('')).toBe('');
  });
});

describe('next to the app', () => {
  it('has a meeting place of its own, on macOS and Linux in a folder of yours', () => {
    const home = path.resolve('/h/a');
    const at = (o) => pipePath({ home, platform: 'linux', ...o });
    expect(path.dirname(at({ standalone: true }))).toBe(path.join(home, '.WebLLM', 'run'));
    expect(new Set([at({ standalone: true }), at({ packaged: true }), at({})]).size).toBe(3);
    expect(path.dirname(at({ home: path.resolve('/' + 'long/'.repeat(30)) }))).toBe(os.tmpdir());
  });
  it('sees an update from npm, where every file has the same date', () => {
    const root = temp();
    const put = (version) => { fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version })); fs.utimesSync(path.join(root, 'package.json'), 1000, 1000); return buildStamp(root); };
    const first = put('0.3.30');
    expect(put('0.3.31')).not.toBe(first);
    expect(put('0.3.30')).toBe(first);
  });
  it('gets a bridge also when both start at the same moment', async () => {
    const was = process.env.AWT_TOKEN_FILE;
    const [a, b] = [temp(), temp()];
    process.env.AWT_TOKEN_FILE = path.join(a, 'token');
    const hosts = [a, b].map((dir) => createBridgeHost({ dir, getClient: () => null }));
    try {
      await Promise.all(hosts.map((h) => h.start(true)));
      const listens = (dir) => (/Listening : (\S+)/.exec(fs.readFileSync(path.join(dir, 'bridge.log'), 'utf8')) || [])[1];
      for (const end = Date.now() + 20000; Date.now() < end && !(listens(a) && listens(b));) await new Promise((r) => setTimeout(r, 50));
      expect(listens(a)).toMatch(/^ws:/);
      expect(listens(b)).toMatch(/^ws:/);
      expect(listens(a)).not.toBe(listens(b));
      // Each app looks for its own first.
      expect([hosts[0].urls()[0], hosts[1].urls()[0]]).toEqual([listens(a), listens(b)]);
    } finally {
      await Promise.all(hosts.map((h) => (h.owned() ? h.stop() : null)));
      if (was === undefined) delete process.env.AWT_TOKEN_FILE; else process.env.AWT_TOKEN_FILE = was;
    }
  });
});
