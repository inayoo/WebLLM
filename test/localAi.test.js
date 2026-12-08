import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';

const require = createRequire(import.meta.url);
const L = require('../desktop/localAi.js');
const H = require('../desktop/renderer/localAi.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-local-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pc = (ramGB, gpus, freeGB) => ({ ramGB, cpu: 'Test CPU', threads: 12, gpus, freeGB });
const rtx3060 = { name: 'NVIDIA GeForce RTX 3060', vendor: 'nvidia', vramGB: 12, driver: '621.24' };

describe('local AI: this PC', () => {
  it('reads graphics cards from nvidia-smi and the registry, without virtual ones', () => {
    const nvidia = 'NVIDIA GeForce RTX 3060, 12288, 621.24\r\n';
    const registry = JSON.stringify([
      { name: 'NVIDIA GeForce RTX 3060', bytes: 12884901888, driver: '32.0.16.2124' },
      { name: 'Parsec Virtual Display Adapter', bytes: 0 },
      { name: 'AMD Radeon RX 7800 XT', bytes: 17179869184, driver: '31.0' }
    ]);
    expect(L.parseGpus(nvidia, registry)).toEqual([
      { name: 'NVIDIA GeForce RTX 3060', vendor: 'nvidia', vramGB: 12, driver: '621.24' },
      { name: 'AMD Radeon RX 7800 XT', vendor: 'amd', vramGB: 16, driver: '31.0' }
    ]);
    expect(L.parseGpus('', 'not json')).toEqual([]);
    expect(L.parseGpus('', JSON.stringify({ name: 'Intel(R) Arc(TM) A770', bytes: 17179869184 }))[0]).toMatchObject({ vendor: 'intel', vramGB: 16 });
  });

  it('checks memory, graphics and free space through the system tools', async () => {
    const calls = [];
    const execFile = (cmd, args, opts, cb) => {
      calls.push(cmd);
      cb(null, cmd === 'nvidia-smi' ? 'NVIDIA GeForce RTX 3060, 12288, 621.24\n' : '[]');
    };
    const sys = await L.detectSystem({ execFile, home: 'C:\\Users\\me', cpus: () => Array(12).fill({ model: 'AMD Ryzen 5 5500  ' }),
      totalmem: () => 34253836288, statfs: () => ({ bavail: 30000000, bsize: 4096 }) });
    expect(sys).toEqual({ ramGB: 31.9, cpu: 'AMD Ryzen 5 5500', threads: 12, gpus: [rtx3060], freeGB: 122.9 });
    expect(calls.sort()).toEqual(['nvidia-smi', 'powershell.exe']);
  });

  it('picks the llama.cpp build for the graphics card', () => {
    expect(L.pickBuild(rtx3060)).toBe('cuda-13.5');
    expect(L.pickBuild({ vendor: 'nvidia', driver: '552.44' })).toBe('cuda-12.4');
    expect(L.pickBuild({ vendor: 'nvidia', driver: '472.12' })).toBe('vulkan');
    expect(L.pickBuild({ vendor: 'amd' })).toBe('vulkan');
    expect(L.pickBuild(null)).toBe('cpu');
  });

  it('recommends the biggest size that fits, and marks the others', () => {
    const a = L.assess(pc(31.9, [rtx3060], 130), null);
    expect(a.build).toBe('cuda-13.5');
    expect(a.budgetGB).toBe(43.9);
    expect(a.variants.map((v) => [v.bits, v.fit])).toEqual([[2, 'fits'], [3, 'fits'], [4, 'tight'], [6, 'big']]);
    expect(a.recommended).toBe('UD-Q3_K_XL');
    expect(a.belowMinimum).toBe(false);
    // The download includes llama.cpp for NVIDIA the first time.
    expect(a.variants[1].downloadGB).toBe(31.5);
    // A 64 GB PC with a 24 GB card gets the 6-bit model.
    expect(L.assess(pc(64, [{ name: 'RTX 4090', vendor: 'nvidia', vramGB: 24, driver: '600.1' }], 400), null).recommended).toBe('UD-Q6_K_XL');
    // Free space is checked where it installs, not here.
    const full = L.assess(pc(64, [], 20), null);
    expect(full.belowMinimum).toBe(false);
    expect(full.recommended).not.toBeNull();
  });

  it('says when a PC is below the minimum', () => {
    const weak = L.assess(pc(16, [{ name: 'GTX 1650', vendor: 'nvidia', vramGB: 4, driver: '560.1' }], 58), null);
    expect(weak.belowMinimum).toBe(true);
    expect(weak.reasons[0]).toBe('It needs at least 32 GB of memory and graphics memory together; this PC has 16 GB + 4 GB.');
    expect(weak.recommended).toBeNull();
    const tiny = L.assess(pc(8, [], 500), null);
    expect(tiny.reasons[0]).toBe('It needs at least 16 GB of memory; this PC has 8 GB.');
    // A 32 GB PC with no graphics card: only the smallest is tight.
    const cpuOnly = L.assess(pc(32, [], 500), null);
    expect(cpuOnly.build).toBe('cpu');
    expect(cpuOnly.recommended).toBe('UD-IQ2_XXS');
  });
});

describe('local AI: downloads', () => {
  let server;
  afterEach(() => new Promise((r) => (server ? server.close(r) : r())));
  const serve = (handler) => new Promise((resolve) => {
    server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });

  it('follows redirects, checks the checksum, and resumes a part file', async () => {
    const body = Buffer.from('x'.repeat(5000) + 'y'.repeat(5000));
    const ranges = [];
    const base = await serve((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: '/file' }); res.end(); return; }
      const m = /bytes=(\d+)-/.exec(req.headers.range || '');
      ranges.push(req.headers.range || 'none');
      if (m) { res.writeHead(206); res.end(body.slice(Number(m[1]))); } else { res.writeHead(200); res.end(body); }
    });
    const dir = tmp();
    const dest = path.join(dir, 'm', 'a.gguf');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.part', body.slice(0, 4000)); // left from before
    let bytes = 0;
    const entry = { url: base + '/redirect', size: body.length, sha256: sha(body) };
    expect(await L.download(entry, dest, { onBytes: (n) => { bytes += n; } })).toBe('downloaded');
    expect(fs.readFileSync(dest).equals(body)).toBe(true);
    expect(fs.existsSync(dest + '.part')).toBe(false);
    expect(ranges).toEqual(['bytes=4000-']);
    expect(bytes).toBe(body.length);
    // Already there: kept.
    expect(await L.download(entry, dest, {})).toBe('kept');
  });

  it('deletes a file that does not match its published checksum', async () => {
    const base = await serve((req, res) => { res.writeHead(200); res.end('tampered!!'); });
    const dest = path.join(tmp(), 'b.gguf');
    await expect(L.download({ url: base + '/f', size: 10, sha256: sha(Buffer.from('original!!')) }, dest, {})).rejects.toThrow('did not match its published checksum');
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(dest + '.part')).toBe(false);
  });

  it('says when the server refuses', async () => {
    const base = await serve((req, res) => { res.writeHead(404); res.end(); });
    await expect(L.download({ url: base + '/f', size: 3, sha256: 'x' }, path.join(tmp(), 'c'), {})).rejects.toThrow('HTTP 404');
  });
});

describe('local AI: install', () => {
  // Downloads made by a stand-in that writes the right number of bytes.
  const fakeDownload = (log) => async (entry, dest, opts) => {
    log.push(path.basename(dest));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'x');
    opts.onBytes(entry.size);
    return 'downloaded';
  };
  const fakeExtract = (cmd, args, opts, cb) => { fs.writeFileSync(path.join(args[3], 'llama-server.exe'), 'exe'); cb(null); };

  it('puts llama.cpp and the model in its folder, and records it', async () => {
    const root = tmp();
    const log = [];
    const progress = [];
    const rec = await L.install({ root, variantId: 'UD-Q3_K_XL', build: 'cuda-13.5', downloadFile: fakeDownload(log), execFile: fakeExtract, onProgress: (p) => progress.push(p.phase) });
    expect(log).toEqual(['llama-b13034-bin-win-cuda-13.5-x64.zip', 'cudart-llama-bin-win-cuda-13.5-x64.zip',
      'Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf', 'Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf']);
    expect(fs.existsSync(path.join(L.runtimeDir(root, 'cuda-13.5'), 'llama-server.exe'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'downloads', 'llama-b13034-bin-win-cuda-13.5-x64.zip'))).toBe(false); // zips are removed
    expect(rec).toMatchObject({ model: 'Qwen4-35B-A3B', variant: 'UD-Q3_K_XL', build: 'cuda-13.5', runtime: 'b13034' });
    expect(L.readInstalled(root)).toMatchObject({ variant: 'UD-Q3_K_XL' });
    expect(progress).toContain('unpack');
    expect(progress.at(-1)).toBe('done');

    // Another size: llama.cpp is kept, the shared second part is linked, the old size goes.
    const log2 = [];
    await L.install({ root, variantId: 'UD-Q4_K_XL', build: 'cuda-13.5', downloadFile: fakeDownload(log2), execFile: fakeExtract });
    expect(log2).toEqual(['Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf']);
    expect(fs.existsSync(path.join(root, 'models', 'UD-Q4_K_XL', 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'models', 'UD-Q3_K_XL'))).toBe(false);

    L.uninstall(root);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('installs into a .WebLLM-local folder where the user chooses, and moves when asked', async () => {
    const root = tmp();
    const place = tmp();
    const store = L.storeIn(place);
    expect(store).toBe(path.join(place, '.WebLLM-local'));
    expect(L.storeIn(store)).toBe(store); // picking the folder itself does not nest it
    await L.install({ root, store, variantId: 'UD-IQ2_XXS', build: 'cpu', downloadFile: fakeDownload([]), execFile: fakeExtract });
    expect(fs.existsSync(path.join(store, 'models', 'UD-IQ2_XXS'))).toBe(true);
    expect(fs.existsSync(path.join(L.runtimeDir(store, 'cpu'), 'llama-server.exe'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    const rec = L.readInstalled(root);
    expect(rec.store).toBe(store);
    expect(L.storeOf(root, rec)).toBe(store);
    // Somewhere else: the files go there and the old place is emptied.
    const other = L.storeIn(tmp());
    await L.install({ root, store: other, variantId: 'UD-IQ2_XXS', build: 'cpu', downloadFile: fakeDownload([]), execFile: fakeExtract });
    expect(fs.existsSync(store)).toBe(false);
    expect(L.readInstalled(root).store).toBe(other);
    L.uninstall(root);
    expect(fs.existsSync(other)).toBe(false);
    expect(fs.existsSync(path.join(root, 'installed.json'))).toBe(false);
    // An install from before the choice keeps its files in the home folder.
    expect(L.storeOf(root, { variant: 'UD-IQ2_XXS', build: 'cpu' })).toBe(root);
  });

  it('checks the free space where it would install, counting what is already there', () => {
    const root = tmp();
    const dir = path.join(tmp(), 'not', 'made', 'yet');
    const variant = L.VARIANTS.find((v) => v.id === 'UD-Q3_K_XL');
    const runtime = L.BUILDS.cpu.bytes * 2;
    const statfs = (p) => { statted = p; return { bavail: 50e9 / 4096, bsize: 4096 }; };
    let statted = '';
    const c = L.checkLocation({ root, dir, variantId: variant.id, build: 'cpu', installed: null, statfs });
    expect(c.store).toBe(path.join(dir, '.WebLLM-local'));
    expect(fs.existsSync(statted)).toBe(true); // the nearest folder that exists
    expect(c.needBytes).toBe(variant.bytes + runtime + 2e9);
    expect(c.freeBytes).toBe(50e9);
    expect(c.enough).toBe(true);
    expect(L.checkLocation({ root, dir, variantId: 'UD-Q6_K_XL', build: 'cpu', installed: null, statfs }).enough).toBe(false);
    // Half of the first file downloaded already: that half is not needed again.
    const first = L.modelPath(c.store, variant.files[0]);
    fs.mkdirSync(path.dirname(first), { recursive: true });
    fs.writeFileSync(first + '.part', Buffer.alloc(1000));
    expect(L.checkLocation({ root, dir, variantId: variant.id, build: 'cpu', installed: null, statfs }).needBytes).toBe(c.needBytes - 1000);
  });

  it("unpacks with Windows' own tar, not one found first on PATH", () => {
    expect(L.tarCommand('win32', { SystemRoot: 'D:\\Win' }, () => true)).toBe('D:\\Win\\System32\\tar.exe');
    expect(L.tarCommand('win32', {}, () => false)).toBe('tar');
    expect(L.tarCommand('linux', {}, () => true)).toBe('tar');
  });

  it('refuses unknown sizes and builds', async () => {
    await expect(L.install({ root: tmp(), variantId: 'huge', build: 'cpu' })).rejects.toThrow('Unknown size');
    await expect(L.install({ root: tmp(), variantId: 'UD-Q3_K_XL', build: 'tpu' })).rejects.toThrow('Unknown llama.cpp build');
  });
});

describe('local AI: the model server', () => {
  it('starts llama.cpp on this PC only, with a key, fitting the model to memory', () => {
    const args = L.serverArgs({ model: 'C:\\m.gguf', port: 5123, key: 'k', threads: 12 });
    expect(args).toEqual(['-m', 'C:\\m.gguf', '--host', '127.0.0.1', '--port', '5123', '--api-key', 'k', '-c', '32768', '--fit', 'on', '--fit-ctx', '8192', '--jinja', '--no-webui', '-t', '6']);
  });

  it('reads the streamed answer', () => {
    const events = [];
    const feed = L.sseParser((e) => events.push(e));
    feed('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"rea');
    feed('soning_content":"hmm"}}]}\n\ndata: [DONE]\n');
    expect(events).toEqual([{ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { reasoning_content: 'hmm' } }] }, null]);
  });

  it('sets the context from graphics memory, within what the model was trained for', () => {
    expect(L.contextFor(24)).toBe(262144);
    expect(L.contextFor(12)).toBe(131072);
    expect(L.contextFor(8)).toBe(65536);
    expect(L.contextFor(4)).toBe(32768);
    expect(L.contextFor(0)).toBe(32768);
    expect(L.contextFor(24, 65536)).toBe(65536);
  });

  it('reports its context, exact token use, live speed and token counts', async () => {
    const root = tmp();
    const variant = L.VARIANTS.find((v) => v.id === 'UD-Q3_K_XL');
    fs.mkdirSync(L.runtimeDir(root, 'cpu'), { recursive: true });
    fs.writeFileSync(path.join(L.runtimeDir(root, 'cpu'), 'llama-server.exe'), 'exe');
    fs.writeFileSync(path.join(root, 'installed.json'), JSON.stringify({ variant: variant.id, build: 'cpu' }));
    let fake = null;
    let asked = null;
    let chatBody = null;
    // A stand-in llama-server on the port the app picks.
    const spawn = (exe, args) => {
      const port = Number(args[args.indexOf('--port') + 1]);
      const key = args[args.indexOf('--api-key') + 1];
      asked = Number(args[args.indexOf('-c') + 1]);
      fake = http.createServer((req, res) => {
        if (req.url === '/health') { res.writeHead(200); res.end('{}'); return; }
        if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401); res.end(); return; }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          if (req.url === '/v1/models') { res.writeHead(200); res.end(JSON.stringify({ data: [{ meta: { n_ctx: asked, n_ctx_train: 1048576 } }] })); return; }
          if (req.url === '/tokenize') { res.writeHead(200); res.end(JSON.stringify({ tokens: new Array(JSON.parse(body).content.length).fill(1) })); return; }
          chatBody = JSON.parse(body);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (chatBody.tools) {
            res.write('data: {"choices":[{"delta":{"content":"Checking."}}]}\n\n');
            res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"run_command","arguments":"{\\"comm"}}]}}]}\n\n');
            res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\\":\\"Get-Date\\"}"}}]}}]}\n\n');
            res.end('data: [DONE]\n\n');
            return;
          }
          res.write('data: {"choices":[{"delta":{"content":"Hi"}}],"timings":{"predicted_per_second":24.5}}\n\n');
          res.write('data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":2,"total_tokens":122}}\n\n');
          res.end('data: [DONE]\n\n');
        });
      });
      fake.listen(port, '127.0.0.1');
      const child = new (require('events').EventEmitter)();
      child.pid = 4242;
      child.kill = () => { fake.close(); child.emit('exit', 0); };
      return child;
    };
    const states = [];
    const srv = L.createServer({ root, spawn, context: async () => L.contextFor(12), onState: (st) => states.push(st) });
    expect(await srv.tokenize(['x'])).toMatchObject({ ok: false }); // counting never loads the model
    expect(await srv.start()).toMatchObject({ ok: true, ctx: 131072, ctxTrain: 1048576 });
    expect(asked).toBe(131072);
    expect(states.at(-1)).toMatchObject({ state: 'running', ctx: 131072, ctxTrain: 1048576 });
    const speeds = [];
    const r = await srv.chat({ messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hello' }], onSpeed: (v) => speeds.push(v) });
    expect(r).toEqual({ ok: true, text: 'Hi', usage: { prompt: 120, completion: 2, total: 122 }, ctx: 131072, toolCalls: [] });
    expect(speeds).toEqual([24.5]);
    expect(chatBody).toMatchObject({ stream: true, stream_options: { include_usage: true }, timings_per_token: true });
    // With tools it may call them; the streamed pieces come back whole.
    const t = await srv.chat({ messages: [{ role: 'user', content: 'date?' }], tools: H.TOOLS });
    expect(t.text).toBe('Checking.');
    expect(t.toolCalls).toEqual([{ id: 'c1', name: 'run_command', arguments: '{"command":"Get-Date"}' }]);
    expect(chatBody.tool_choice).toBe('auto');
    expect(chatBody.tools.map((x) => x.function.name)).toEqual(['run_command', 'start_app', 'stop_app', 'show_files', 'mcp']);
    expect(await srv.tokenize(['hello', 'abc'])).toEqual({ ok: true, counts: [5, 3] });
    srv.stop();
    expect(srv.limits()).toBe(null);
  });

  it('says when nothing is installed', async () => {
    const srv = L.createServer({ root: tmp() });
    expect(await srv.start()).toMatchObject({ ok: false, message: expect.stringContaining('not installed') });
    expect(srv.running()).toBe(false);
  });

  it('keeps its files in ~/.WebLLM/local-ai', () => {
    expect(L.homeRoot('C:\\Users\\me')).toBe(path.join('C:\\Users\\me', '.WebLLM', 'local-ai'));
  });
});

describe('local AI: use of this PC', () => {
  const totals = { totalBytes: 32 * 1073741824, freeBytes: 6 * 1073741824, vramTotalGB: 12, systemDrive: 'C:' };
  const GiB = 1073741824;

  it('shows the model\'s share and the whole system\'s use of memory, graphics memory and the GPU', () => {
    const u = L.usageFrom({ pid: 4242, gpu: 74.4, qgpu: 71.2, vram: 10.6 * GiB, qvram: 9.5 * GiB, qram: 19.8 * GiB, pages: 12, pagefile: 'C:\\pagefile.sys', pagefileMB: 210, pagefileSizeMB: 2048 }, totals);
    expect(u).toEqual({
      running: true,
      ram: { totalGB: 32, usedGB: 26, usedPct: 81, qwenGB: 19.8, qwenPct: 62 },
      vram: { totalGB: 12, usedGB: 10.6, usedPct: 88, qwenGB: 9.5, qwenPct: 79 },
      gpu: { usedPct: 74, qwenPct: 71 },
      paging: { drive: 'C:', systemDrive: true, fileUsedGB: 0.2, fileSizeGB: 2, filePct: 10, readsPerSec: 12, active: false }
    });
  });

  it('says when the system is paging, and to which drive', () => {
    const u = L.usageFrom({ pid: 0, pages: 840, pagefile: 'C:\\pagefile.sys', pagefileMB: 2970, pagefileSizeMB: 4096 }, totals);
    expect(u.running).toBe(false);
    expect(u.paging).toEqual({ drive: 'C:', systemDrive: true, fileUsedGB: 2.9, fileSizeGB: 4, filePct: 73, readsPerSec: 840, active: true });
    expect(L.usageFrom({ pages: 0, pagefile: 'D:\\pagefile.sys' }, totals).paging.systemDrive).toBe(false);
  });

  it('never shows in use below the model\'s share, and no graphics memory without a card', () => {
    const u = L.usageFrom({ pid: 1, vram: 1 * GiB, qvram: 2.4 * GiB, qram: 0 }, totals);
    expect(u.vram.usedGB).toBe(2.4);
    expect(L.usageFrom({ pid: 1 }, Object.assign({}, totals, { vramTotalGB: 0 })).vram).toBeNull();
  });

  it('reads the monitor\'s lines, even split, and stops it', () => {
    const { EventEmitter } = require('events');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    let killed = false;
    child.kill = () => { killed = true; };
    const seen = [];
    let spawned = null;
    const m = L.createMonitor({ root: 'C:\\r', spawn: (cmd, args, opts) => { spawned = { cmd, env: opts.env.WEBLLM_PID_FILE }; return child; },
      onSample: (u) => seen.push(u), totals: () => totals });
    m.start();
    m.start(); // once
    expect(spawned).toEqual({ cmd: 'powershell.exe', env: path.join('C:\\r', 'server.pid') });
    child.stdout.emit('data', 'WARNING: noise\n{"pid":7,"gpu":5,"qgpu":3,"vram":0,"qvram":0,"qram":0,"pa');
    child.stdout.emit('data', 'ges":1,"pagefile":"C:\\\\pagefile.sys"}\n');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ running: true, gpu: { usedPct: 5, qwenPct: 3 } });
    expect(m.watching()).toBe(true);
    m.stop();
    expect(killed).toBe(true);
    expect(m.watching()).toBe(false);
  });

  it('reads Windows counters by their English names, per GPU engine', () => {
    expect(L.MONITOR_SCRIPT).toContain("'\\GPU Engine(*)\\Utilization Percentage'");
    expect(L.MONITOR_SCRIPT).toContain('luid_(.+)_phys_(\\d+)_eng_(\\d+)');
    expect(L.MONITOR_SCRIPT).toContain('Win32_PageFileUsage');
  });
});

describe('local AI: chat helpers', () => {
  it('finds the shell blocks of a reply', () => {
    expect(H.shellBlocks('Plan.\n```powershell\nGet-Date\n```\n```text\nx\n```')).toEqual([{ lang: 'powershell', code: 'Get-Date' }]);
    expect(H.shellBlocks('none')).toEqual([]);
  });

  it('writes the same result report as the extension', () => {
    const r = H.report({ command: 'Get-Date', exitCode: 0, stdout: 'Saturday\n', stderr: '' });
    expect(r).toBe('### LLM2Shell result\n\n**Status:** success · **Exit code:** 0\n\n**Command**\n```\nGet-Date\n```\n\n**Output**\n```text\nSaturday\n```');
    expect(H.report({ multiple: 2 })).toContain('**Status:** not executed (more than one shell block)');
    expect(H.report({ held: 'WebLLM held a command for you.' })).toContain('held by the safety net');
    expect(H.report({ command: 'x', exitCode: 1, stdout: '', stderr: 'boom', sandbox: true })).toContain('**Status:** not allowed (sandbox)');
  });

  it('finds where a reply starts repeating itself', () => {
    const loop = 'Plan.\n\n' + '<!-- tool_use_id: toolu_01 -->\n\n'.repeat(12);
    expect(loop.slice(0, H.repeatsFrom(loop))).toBe('Plan.\n\n<!-- tool_use_id: toolu_01 -->\n\n');
    expect(H.repeatsFrom('Plan.\n' + '-'.repeat(200))).toBe(-1); // a ruler
    expect(H.repeatsFrom('One step.\n```powershell\nGet-Date\n```')).toBe(-1);
    expect(H.repeatsFrom('row one is here\n'.repeat(3))).toBe(-1); // a few repeats are fine
  });

  it('turns each tool call into one bridge command', () => {
    expect(H.toolCommand('run_command', '{"command":"Get-Date"}')).toEqual({ command: 'Get-Date' });
    expect(H.toolCommand('start_app', { command: 'npm run dev' })).toEqual({ command: 'llm2shell start npm run dev' });
    expect(H.toolCommand('stop_app', '{"number":2}')).toEqual({ command: 'llm2shell stop 2' });
    expect(H.toolCommand('show_files', '{"paths":["C:\\\\a b\\\\x.png","y.md"]}')).toEqual({ command: 'llm2shell show "C:\\a b\\x.png" "y.md"' });
    expect(H.toolCommand('mcp', '{}')).toEqual({ command: 'llm2shell mcp' });
    expect(H.toolCommand('mcp', '{"server":"fs","tool":"read","arguments":{"path":"a"}}')).toEqual({ command: 'llm2shell mcp "fs" "read" {"path":"a"}' });
    expect(H.toolCommand('run_command', '{bad')).toMatchObject({ error: expect.stringContaining('not valid JSON') });
    expect(H.toolCommand('run_command', '{}')).toEqual({ error: 'run_command needs a command.' });
    expect(H.toolCommand('screenshot', '{}').error).toContain('There is no tool named screenshot');
  });

  it('keeps the briefing and the newest messages that fit', () => {
    const msgs = [{ content: 'brief' }, { content: 'a'.repeat(50) }, { content: 'b'.repeat(50) }, { content: 'c'.repeat(50) }];
    expect(H.fit(msgs, 120).map((m) => m.content[0])).toEqual(['b', 'b', 'c']);
    expect(H.eta(0, 1000e6, 10e6)).toBe('under 2 min left');
    expect(H.eta(0, 30e9, 50e6)).toBe('about 10 min left');
    expect(H.gb(30880000000)).toBe('30.9 GB');
  });
});
