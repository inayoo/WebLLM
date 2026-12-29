'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * `npm run build:cli [folder]`: puts together the npm package webllm-cli, the
 * terminal without the WebLLM app, in dist/npm. Try it with
 * `npm install -g ./dist/npm`.
 *
 * It is for DeepSeek only: the extension in it knows no other site. With
 * --try it can also open Gemini, which answers without a sign-in, for
 * scripts/try-cli.js. That one is not for publishing, and npm refuses it.
 */

const fs = require('fs');
const { builtinModules } = require('module');
const path = require('path');

const root = path.join(__dirname, '..');
const FILES = [
  'LICENSE', 'cli', 'browser', 'src/bridge', 'webllm-home', 'bridge/server.js', 'bridge/mcp.example.json', 'docs/HARNESS_API.md',
  ...['accounts', 'appBrowser', 'bridgeClient', 'bridgeHost', 'buildStamp', 'cliService', 'clipboard', 'needPreload', 'savedChats', 'webllmHome'].map((name) => 'desktop/' + name + '.js'),
  'desktop/renderer/need.html', 'desktop/renderer/need.js', 'desktop/assets/icon.png'
];
// For the installer of the app.
const LEAVE_OUT = ['cli/bin', 'cli/installer.nsh', 'cli/path.ps1'];
// Asked for only by an SSH session, which the terminal has none of.
const NOT_NEEDED = ['ssh2'];

// The extension, for these sites only.
function narrow(out, sites, version) {
  const hosts = { deepseek: 'https://chat.deepseek.com/*', gemini: 'https://gemini.google.com/*' };
  const keep = sites.map((site) => hosts[site]);
  const file = path.join(out, 'browser', 'manifest.json');
  const it = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = (list) => list.filter((host) => keep.includes(host));
  it.version = version;
  it.description = 'The part of webllm that works in DeepSeek’s page.';
  it.host_permissions = mine(it.host_permissions);
  it.content_scripts = it.content_scripts.map((s) => ({ ...s, matches: mine(s.matches) })).filter((s) => s.matches.length);
  fs.writeFileSync(file, JSON.stringify(it, null, 2) + '\n');
  const used = new Set(it.content_scripts.flatMap((s) => s.js));
  for (const name of fs.readdirSync(path.join(out, 'browser', 'content'))) if (!used.has('content/' + name)) fs.rmSync(path.join(out, 'browser', 'content', name));
}

function manifest() {
  const app = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
  return {
    name: 'webllm-cli',
    version: app.version,
    description: 'DeepSeek in your terminal: it works in your folder, edits files and runs commands. With your own account, no API key.',
    bin: { webllm: 'cli/webllm.js' },
    author: app.author,
    license: app.license,
    repository: app.repository,
    homepage: app.homepage,
    bugs: app.bugs,
    keywords: ['deepseek', 'cli', 'terminal', 'ai-agent', 'coding-agent'],
    engines: { node: '>=22.12.0' },
    os: ['win32', 'darwin', 'linux'],
    cpu: ['x64', 'arm64'],
    // The one it was tested with: the browser that is downloaded has its version.
    dependencies: { electron: lock['node_modules/electron'].version, ws: app.dependencies.ws }
  };
}

// Every file that a packed file asks for is packed too.
function check(out, dependencies) {
  const missing = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? walk(path.join(dir, f.name)) : [path.join(dir, f.name)]));
  for (const file of ['cli', 'desktop', 'bridge', 'src'].flatMap((dir) => walk(path.join(out, dir))).filter((f) => f.endsWith('.js'))) {
    if (file.endsWith('harness.js')) continue; // an example
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/\brequire\('([^']+)'\)/g)) {
      if (name.startsWith('.')) {
        const at = path.resolve(path.dirname(file), name);
        if (![at, at + '.js', path.join(at, 'index.js')].some((f) => fs.existsSync(f) && fs.statSync(f).isFile())) missing.push(path.relative(out, file) + ' -> ' + name);
      } else if (!builtinModules.includes(name.replace(/^node:/, '')) && !dependencies[name.split('/')[0]] && !NOT_NEEDED.includes(name)) missing.push(path.relative(out, file) + ' -> ' + name);
    }
  }
  if (missing.length) throw new Error('Not in the package:\n' + missing.join('\n'));
}

function build(out = path.join(root, 'dist', 'npm'), { forTrying = false } = {}) {
  // Only a folder that this made before is replaced.
  if (fs.existsSync(out) && fs.readdirSync(out).length) {
    let name = '';
    try { name = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).name; } catch (_) { /* something else */ }
    if (name !== 'webllm-cli') throw new Error(out + ' has other files in it.');
    for (const item of fs.readdirSync(out)) fs.rmSync(path.join(out, item), { recursive: true }); // the folder itself can be open somewhere
  }
  const without = new Set(LEAVE_OUT.map((name) => path.join(root, name)));
  for (const name of FILES) {
    fs.cpSync(path.join(root, name), path.join(out, name), { recursive: true, filter: (from) => !without.has(from) && !/[\\/](\.[^\\/]+|__pycache__)$/.test(from) });
  }
  fs.copyFileSync(path.join(root, 'cli', 'NPM.md'), path.join(out, 'README.md'));
  fs.rmSync(path.join(out, 'cli', 'NPM.md'));
  const pkg = manifest();
  narrow(out, forTrying ? ['deepseek', 'gemini'] : ['deepseek'], pkg.version);
  if (forTrying) pkg.private = true;
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  check(out, pkg.dependencies);
  return { out, version: pkg.version };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const to = args.find((a) => !a.startsWith('-'));
  const { out, version } = build(to && path.resolve(to), { forTrying: args.includes('--try') });
  console.log('webllm-cli ' + version + ' is in ' + out);
}

module.exports = { build };
