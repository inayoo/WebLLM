'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Tries for real that webllm from npm updates itself. Needs only Node and npm:
 *
 *   node scripts/try-update.js
 *
 * It builds the package as 0.0.1 and 0.0.2, serves both from an npm registry on
 * this computer (the rest comes from the real one), installs the older one in a
 * temporary folder and has it look for an update while its engine runs. Nothing
 * of yours is changed.
 */

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { build } = require('./build-cli');
const { npmProgram } = require('../cli/update');

const WIN = process.platform === 'win32';
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'try-update-')));
const prefix = path.join(dir, 'global');
const root = path.join(prefix, WIN ? '' : 'lib', 'node_modules', 'webllm-cli');
const packs = {};
let latest = '0.0.1';

const env = { ...process.env, npm_config_prefix: prefix, npm_config_cache: path.join(dir, 'cache'), WEBLLM_HOME: path.join(dir, 'home'), WEBLLM_PIPE: WIN ? '\\\\.\\pipe\\try-update-' + process.pid : path.join(dir, 'pipe'), AWT_TOKEN_FILE: path.join(dir, 'token') };
delete env.WEBLLM_NO_UPDATES;
const run = (file, args) => new Promise((resolve) => {
  const [program, ...before] = file === 'npm' ? npmProgram() : [file];
  cp.execFile(program, [...before, ...args], { env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, out, err) => resolve({ code: error ? error.code || 1 : 0, out: String(out).trim(), err: String(err).trim() }));
});
const webllm = (...args) => run(process.execPath, [path.join(root, 'cli', 'webllm.js'), ...args]);
const installed = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

let bad = 0;
function check(what, ok, more = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok ? '' : ': ' + more));
  if (!ok) bad += 1;
}

async function pack(version, change = {}) {
  const at = path.join(dir, 'build-' + version);
  build(at);
  const file = path.join(at, 'package.json');
  const pkg = { ...JSON.parse(fs.readFileSync(file, 'utf8')), version, ...change };
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2));
  const said = await run('npm', ['pack', at, '--pack-destination', dir]);
  if (said.code) throw new Error(said.err);
  const data = fs.readFileSync(path.join(dir, 'webllm-cli-' + version + '.tgz'));
  packs[version] = { pkg, data };
}

function registry() {
  const server = http.createServer((req, res) => {
    const base = 'http://127.0.0.1:' + server.address().port;
    const name = decodeURIComponent(req.url.split('?')[0]);
    const tgz = /^\/webllm-cli\/-\/webllm-cli-(.+)\.tgz$/.exec(name);
    if (tgz && packs[tgz[1]]) { res.end(packs[tgz[1]].data); return; }
    if (name !== '/webllm-cli') { res.writeHead(302, { location: 'https://registry.npmjs.org' + req.url }); res.end(); return; }
    const versions = {};
    for (const [version, { pkg, data }] of Object.entries(packs)) {
      versions[version] = { ...pkg, dist: { tarball: base + '/webllm-cli/-/webllm-cli-' + version + '.tgz', integrity: 'sha512-' + crypto.createHash('sha512').update(data).digest('base64') } };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'webllm-cli', 'dist-tags': { latest }, versions }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// The engine of the installed one, as its terminal starts it.
const ENGINE = `const { connect } = require(process.argv[1] + '/cli/client.js');
connect().then((c) => { console.log(JSON.stringify({ old: c.old })); c.end(); setTimeout(() => process.exit(0), 300); }, (e) => { console.error(e.message); process.exit(1); });`;
const engine = () => run(process.execPath, ['-e', ENGINE, root]);
function stopEngine() {
  const mark = path.join(root, 'cli', 'engine.js');
  if (WIN) {
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:MARK) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], { env: { ...process.env, MARK: mark }, windowsHide: true });
  } else cp.spawnSync('pkill', ['-f', mark]);
}

async function main() {
  await Promise.all([pack('0.0.1'), pack('0.0.2'), pack('0.0.3', { engines: { node: '>=999.0.0' } })]);
  const server = await registry();
  env.npm_config_registry = 'http://127.0.0.1:' + server.address().port + '/';
  try {
    const first = await run('npm', ['install', '-g', 'webllm-cli@0.0.1', '--no-audit', '--no-fund']);
    check('the older one is installed', installed() === '0.0.1', first.err);
    let said = await webllm('update');
    check('it says when it is the newest', said.code === 0 && said.out === 'webllm 0.0.1 is the newest.', said.out + said.err);
    said = await engine();
    check('its engine runs', said.code === 0, said.err);

    latest = '0.0.2';
    const at = Date.now();
    said = await run(process.execPath, [path.join(root, 'cli', 'update.js')]); // what an open terminal starts
    check('it updates while its engine runs (' + Math.round((Date.now() - at) / 1000) + ' s)', said.code === 0 && installed() === '0.0.2', said.err + fs.readFileSync(path.join(env.WEBLLM_HOME, 'cli', 'update.log'), 'utf8'));
    said = await webllm('--version');
    check('the command is the new one', said.out === '0.0.2', said.out + said.err);
    said = await engine();
    check('the new one starts an engine of its own', said.code === 0 && said.out.includes('"old":false'), said.out + said.err);

    latest = '0.0.3';
    said = await webllm('update');
    check('one that needs a newer Node is left alone', said.code === 1 && installed() === '0.0.2' && /newer Node/.test(said.err), said.out + said.err);
    check('and webllm still works', (await webllm('--version')).out === '0.0.2');
    latest = '0.0.1';
    said = await webllm('update');
    check('it never goes back to an older one', said.code === 0 && installed() === '0.0.2', said.out + said.err);
  } finally {
    stopEngine();
    server.close();
    server.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { console.log('Left behind: ' + dir + ' (' + error.message + ')'); }
  }
  console.log(bad ? bad + ' failed.' : 'webllm updates itself.');
  return bad ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
