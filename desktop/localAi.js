'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Local AI: Qwen4-35B-A3B (Apache 2.0, from Hugging Face) running on this PC
 * with llama.cpp (MIT). Nothing is installed until the user presses Install.
 * The user picks where it goes; WebLLM makes a .WebLLM-local folder there:
 *
 *   runtime/<build>/   llama.cpp for this PC's graphics (CUDA, Vulkan or CPU)
 *   models/<size>/     the model's GGUF files
 *
 * ~/.WebLLM/local-ai keeps installed.json (what is installed, and where),
 * the local chats and the server's log. Installs from before the choice have
 * their files there too.
 *
 * Every download is pinned (a Hugging Face revision, a llama.cpp release) and
 * checked against its published SHA-256 before it is used.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const cp = require('child_process');
const net = require('net');

const GB = 1e9;

const MODEL = {
  name: 'Qwen4 35B',
  full: 'Qwen4-35B-A3B',
  license: 'Apache-2.0',
  page: 'https://huggingface.co/Qwen/Qwen4-35B-A3B',
  repo: 'unsloth/Qwen4-35B-A3B-GGUF',
  revision: '85a51187d937d87d799be9a10fa30732ee31432c'
};

const file = (p, size, sha256) => ({ path: p, size, sha256 });
// Four sizes of the same model, smallest first. Bigger keeps more quality.
const VARIANTS = [
  { id: 'UD-IQ2_XXS', bits: 2, label: '2-bit · smallest', detail: 'Lower quality; for 32 GB machines', files: [
    file('UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf', 11876524128, '514843cfeff9b3d621db01b91ede4607b8796b2a3ad84a22120914bbc1cfa295'),
    file('UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf', 11520258240, '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4')
  ] },
  { id: 'UD-Q3_K_XL', bits: 3, label: '3-bit · balanced', detail: 'Good quality with room to work', files: [
    file('UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf', 19360743520, '3ecae346a732f093669d01389afa4f2c3a2cf5cc0642a4fc58e4cc2733050967'),
    file('UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf', 11520258240, '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4')
  ] },
  { id: 'UD-Q4_K_XL', bits: 4, label: '4-bit · best quality for most PCs', detail: 'Close to the full model', files: [
    file('UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 24719106144, 'c70ce391c1a6bb464837e52c5c5648292cb48b7ab38fb01b2238ed0676b97cb8'),
    file('UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 11520258240, '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4')
  ] },
  { id: 'UD-Q6_K_XL', bits: 6, label: '6-bit · high quality', detail: 'For 64 GB machines', files: [
    file('UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf', 30450999392, '078773c03d4bbedf5461189204de507bb064c3b6e4cfab6b5b3a24a6d53e7b8d'),
    file('UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf', 21760487616, '537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e')
  ] }
];
VARIANTS.forEach((v) => { v.bytes = v.files.reduce((sum, f) => sum + f.size, 0); });

const asset = (name, size, sha256) => ({ name, size, sha256, url: 'https://github.com/ggml-org/llama.cpp/releases/download/' + RUNTIME_TAG + '/' + name });
const RUNTIME_TAG = 'b13034';
// llama.cpp builds for Windows x64, by what this PC's graphics can use.
const BUILDS = {
  'cuda-13.5': { label: 'llama.cpp for NVIDIA (CUDA 13)', files: [
    asset('llama-b13034-bin-win-cuda-13.5-x64.zip', 235200024, 'a47d0b11a84ba6b9849982c158c162ce4a89b41eeab1591e0a73a04cffada2a1'),
    asset('cudart-llama-bin-win-cuda-13.5-x64.zip', 426314199, 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba')
  ] },
  'cuda-12.4': { label: 'llama.cpp for NVIDIA (CUDA 12)', files: [
    asset('llama-b13034-bin-win-cuda-12.4-x64.zip', 376341851, 'f42809f8dcfa5cce3222c71b655656166dce079bff581b5fa9151fdf2c753137'),
    asset('cudart-llama-bin-win-cuda-12.4-x64.zip', 391443627, '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6')
  ] },
  vulkan: { label: 'llama.cpp for AMD and Intel graphics (Vulkan)', files: [
    asset('llama-b13034-bin-win-vulkan-x64.zip', 38682338, 'd9492252484e5d29a425821159027d2679852f22a96b1b2828f596e16e097d67')
  ] },
  cpu: { label: 'llama.cpp for the processor only', files: [
    asset('llama-b13034-bin-win-cpu-x64.zip', 25631207, '63b7306efe1bdafedb0915c3f1f2f0d5c001da19f560b52b3ce2f5662a79af93')
  ] }
};
Object.values(BUILDS).forEach((b) => { b.bytes = b.files.reduce((sum, f) => sum + f.size, 0); });

// Memory beyond the model's files: Windows and other apps, plus llama.cpp's
// working memory and a useful context.
const HEADROOM_GB = 8;
// "Tight": it may run, with little to spare.
const TIGHT_GB = 4;
const MIN_RAM_GB = 16;
const SPARE_DISK_GB = 2;

// How much of a chat the model keeps in mind (tokens), by graphics memory.
// Qwen4 was trained for 1M tokens, and only 1 layer in 4 keeps a full memory
// of the chat, but that memory takes graphics memory from the model's
// layers. Measured on an RTX 3060 12 GB with the 3-bit size, in tokens a
// second: 32K 30, 64K 27, 128K 23, 256K 13. The largest size that stays fast
// is used; the model's own limit caps it.
const CONTEXT_STEPS = [
  { vramGB: 20, tokens: 262144 },
  { vramGB: 11, tokens: 131072 },
  { vramGB: 7, tokens: 65536 },
  { vramGB: 0, tokens: 32768 }
];
function contextFor(vramGB, trainedTokens) {
  const step = CONTEXT_STEPS.find((s) => (vramGB || 0) >= s.vramGB);
  return trainedTokens ? Math.min(step.tokens, trainedTokens) : step.tokens;
}

function homeRoot(home = os.homedir()) {
  return path.join(home, '.WebLLM', 'local-ai');
}

// The folder made where the user chose to install.
const STORE_NAME = '.WebLLM-local';
function storeIn(dir) {
  const d = path.resolve(String(dir || ''));
  return path.basename(d).toLowerCase() === STORE_NAME.toLowerCase() ? d : path.join(d, STORE_NAME);
}
// Where the files of an install are: its own folder, or the home one for
// installs from before the choice.
function storeOf(root, installed) {
  return installed && installed.store ? installed.store : root;
}

// ------------------------------------------------------------ this PC

// Graphics cards from nvidia-smi (exact memory) and the registry (others).
// Virtual adapters and small integrated ones do not count.
const VIRTUAL_GPU = /parsec|virtual|remote|basic (display|render)|microsoft|citrix|vmware|hyper-v|idd/i;
function parseGpus(nvidiaCsv, registryJson) {
  const gpus = [];
  String(nvidiaCsv || '').split(/\r?\n/).forEach((line) => {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 3 || !parts[0] || !/^\d+$/.test(parts[1])) return;
    gpus.push({ name: parts[0], vendor: 'nvidia', vramGB: Math.round(Number(parts[1]) / 1024 * 10) / 10, driver: parts[2] });
  });
  let reg = [];
  try { reg = JSON.parse(registryJson || '[]'); } catch (_) { reg = []; }
  if (!Array.isArray(reg)) reg = [reg];
  reg.forEach((r) => {
    if (!r || !r.name || VIRTUAL_GPU.test(r.name)) return;
    const vendor = /nvidia|geforce|rtx|quadro/i.test(r.name) ? 'nvidia' : /amd|radeon/i.test(r.name) ? 'amd' : /intel|arc/i.test(r.name) ? 'intel' : 'other';
    if (vendor === 'nvidia' && gpus.some((g) => g.vendor === 'nvidia')) return; // nvidia-smi is exact
    gpus.push({ name: r.name, vendor, vramGB: Math.round(Number(r.bytes || 0) / 1073741824 * 10) / 10, driver: r.driver || '' });
  });
  return gpus.filter((g) => !VIRTUAL_GPU.test(g.name));
}

const GPU_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$keys = Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*'",
  "$list = @($keys | Where-Object { $_.'HardwareInformation.qwMemorySize' } | ForEach-Object { [pscustomobject]@{ name = $_.DriverDesc; bytes = [double]$_.'HardwareInformation.qwMemorySize'; driver = $_.DriverVersion } })",
  'ConvertTo-Json -InputObject $list -Compress'
].join('; ');

function run(execFile, cmd, args, timeout) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: timeout || 15000 }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
    } catch (_) { resolve(''); }
  });
}

/** RAM, processor, graphics and free space in the home folder. */
async function detectSystem(deps = {}) {
  const execFile = deps.execFile || cp.execFile;
  const home = deps.home || os.homedir();
  const cpus = (deps.cpus || os.cpus)();
  const ramGB = Math.round((deps.totalmem || os.totalmem)() / 1073741824 * 10) / 10;
  const [nvidia, registry] = await Promise.all([
    run(execFile, 'nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits']),
    process.platform === 'win32' || deps.execFile ? run(execFile, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', GPU_SCRIPT]) : ''
  ]);
  let freeGB = 0;
  try {
    const st = (deps.statfs || fs.statfsSync)(home);
    freeGB = Math.round(st.bavail * st.bsize / GB * 10) / 10;
  } catch (_) { freeGB = 0; }
  const threads = cpus.length;
  return {
    ramGB,
    cpu: cpus[0] ? cpus[0].model.replace(/\s+/g, ' ').trim() : '',
    threads,
    gpus: parseGpus(nvidia, registry),
    freeGB
  };
}

// The llama.cpp build this PC's best graphics card can use.
function pickBuild(gpu) {
  if (!gpu) return 'cpu';
  if (gpu.vendor === 'nvidia') {
    const major = parseInt(String(gpu.driver || '').split('.')[0], 10) || 0;
    return major >= 580 ? 'cuda-13.5' : major >= 528 ? 'cuda-12.4' : 'vulkan';
  }
  return gpu.vendor === 'amd' || gpu.vendor === 'intel' ? 'vulkan' : 'cpu';
}

/**
 * What this PC can run: each size fits, is tight, is too big, or lacks disk
 * space; the recommendation is the biggest that fits.
 */
function assess(sys, installed) {
  const gpu = (sys.gpus || []).filter((g) => g.vramGB >= 3.5).sort((a, b) => b.vramGB - a.vramGB)[0] || null;
  const vramGB = gpu ? gpu.vramGB : 0;
  const budgetGB = Math.round((sys.ramGB + vramGB) * 10) / 10;
  const build = pickBuild(gpu);
  // Free space is checked where the user installs (checkLocation).
  const runtimeGB = installed && installed.build === build ? 0 : BUILDS[build].bytes / GB;
  const variants = VARIANTS.map((v) => {
    const sizeGB = v.bytes / GB;
    const needGB = Math.ceil(sizeGB + HEADROOM_GB);
    let fit = needGB <= budgetGB ? 'fits' : needGB <= budgetGB + TIGHT_GB ? 'tight' : 'big';
    if (sys.ramGB < MIN_RAM_GB) fit = 'big';
    return { id: v.id, bits: v.bits, label: v.label, detail: v.detail, sizeGB: Math.round(sizeGB * 10) / 10, needGB, fit,
      downloadGB: Math.round((sizeGB + runtimeGB) * 10) / 10 };
  });
  const fitting = variants.filter((v) => v.fit === 'fits');
  const recommended = fitting.length ? fitting[fitting.length - 1].id
    : variants.some((v) => v.fit === 'tight') ? variants.filter((v) => v.fit === 'tight')[0].id : null;
  const reasons = [];
  const smallest = variants[0];
  if (sys.ramGB < MIN_RAM_GB) reasons.push('It needs at least ' + MIN_RAM_GB + ' GB of memory; this PC has ' + sys.ramGB + ' GB.');
  else if (smallest.fit === 'big') reasons.push('It needs at least ' + smallest.needGB + ' GB of memory and graphics memory together; this PC has ' + sys.ramGB + ' GB' + (gpu ? ' + ' + vramGB + ' GB' : '') + '.');
  return { gpu, vramGB, budgetGB, build, buildLabel: BUILDS[build].label, variants, recommended, belowMinimum: reasons.length > 0, reasons };
}

// ------------------------------------------------------------ install

function readInstalled(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8')); } catch (_) { return null; }
}
function variantById(id) { return VARIANTS.filter((v) => v.id === id)[0] || null; }
function modelPath(root, f) { return path.join(root, 'models', ...f.path.split('/')); }
function runtimeDir(root, build) { return path.join(root, 'runtime', RUNTIME_TAG + '-' + build); }

// Bytes of a file already there: whole, or the part of an earlier download.
function haveBytes(p, size) {
  try { if (fs.statSync(p).size === size) return size; } catch (_) {}
  try { return Math.min(size, fs.statSync(p + '.part').size); } catch (_) { return 0; }
}

/**
 * Installing a size in `dir`: the folder it makes there, the drive's free
 * space, and what the install still needs (what is already there counts,
 * plus room to unpack). { store, drive, freeBytes, needBytes, enough }.
 */
function checkLocation({ root, dir, variantId, build, installed, statfs }) {
  const variant = variantById(variantId);
  if (!variant) throw new Error('Unknown size: ' + variantId);
  if (!BUILDS[build]) throw new Error('Unknown llama.cpp build: ' + build);
  const store = storeIn(dir);
  // The nearest folder that exists, for the drive's free space.
  let probe = store;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  let freeBytes = 0;
  try { const st = (statfs || fs.statfsSync)(probe); freeBytes = st.bavail * st.bsize; } catch (_) { freeBytes = 0; }
  let need = variant.files.reduce((sum, f) => sum + f.size - haveBytes(modelPath(store, f), f.size), 0);
  const runtimeReady = installed && installed.build === build && storeOf(root, installed) === store &&
    fs.existsSync(path.join(runtimeDir(store, build), 'llama-server.exe'));
  // llama.cpp is downloaded, then unpacked next to its zips: twice its size.
  if (!runtimeReady) need += BUILDS[build].bytes * 2;
  const needBytes = need + SPARE_DISK_GB * GB;
  const top = path.parse(store).root;
  return { store, drive: top.replace(/[\\/]+$/, ''), freeBytes, needBytes, enough: freeBytes >= needBytes };
}

// GET with redirects; resolves with the response stream.
function get(url, headers, signal, hops) {
  return new Promise((resolve, reject) => {
    if ((hops || 0) > 8) { reject(new Error('Too many redirects for ' + url)); return; }
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, { headers: Object.assign({ 'User-Agent': 'WebLLM' }, headers) }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(get(new URL(res.headers.location, url).toString(), headers, signal, (hops || 0) + 1));
        return;
      }
      resolve(res);
    });
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) req.destroy(new Error('stopped'));
      signal.addEventListener('abort', () => req.destroy(new Error('stopped')), { once: true });
    }
  });
}

function hashFile(p, hash, onBytes) {
  return new Promise((resolve, reject) => {
    const s = fs.createReadStream(p);
    s.on('data', (chunk) => { hash.update(chunk); if (onBytes) onBytes(chunk.length); });
    s.on('end', resolve);
    s.on('error', reject);
  });
}

/**
 * Downloads one file to `dest`, resuming a `.part` left from before, and
 * checks its SHA-256. A file already there with the right size is kept.
 */
async function download(entry, dest, opts) {
  const { onBytes, signal } = opts || {};
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size === entry.size) { if (onBytes) onBytes(entry.size); return 'kept'; }
  const part = dest + '.part';
  const hash = crypto.createHash('sha256');
  let have = 0;
  if (fs.existsSync(part)) {
    have = fs.statSync(part).size;
    if (have > entry.size) { fs.rmSync(part); have = 0; } else await hashFile(part, hash, onBytes);
  }
  if (have < entry.size) {
    const res = await get(entry.url, have ? { Range: 'bytes=' + have + '-' } : {}, signal);
    if (have && res.statusCode === 200) { // no resume: start over
      res.destroy();
      fs.rmSync(part, { force: true });
      return download(entry, dest, opts);
    }
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      res.resume();
      throw new Error('The download of ' + path.basename(dest) + ' failed (HTTP ' + res.statusCode + ').');
    }
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
      res.on('data', (chunk) => { hash.update(chunk); if (onBytes) onBytes(chunk.length); });
      res.on('error', reject);
      out.on('error', reject);
      out.on('close', resolve); // after the file is closed, so it can be renamed, unpacked or deleted
      res.pipe(out);
    });
  }
  if (fs.statSync(part).size !== entry.size) throw new Error(path.basename(dest) + ' is incomplete. Press Install again to continue.');
  if (hash.digest('hex') !== entry.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(path.basename(dest) + ' did not match its published checksum and was deleted. Press Install again.');
  }
  fs.renameSync(part, dest);
  return 'downloaded';
}

// A model file of another size with the same content is linked, not downloaded.
function reuseSame(store, entry, dest) {
  for (const v of VARIANTS) {
    for (const f of v.files) {
      if (f.sha256 !== entry.sha256 || f.path === entry.path) continue;
      const other = modelPath(store, f);
      // A file there was checked against its checksum when it was downloaded.
      if (fs.existsSync(other)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try { fs.linkSync(other, dest); } catch (_) { fs.copyFileSync(other, dest); }
        return true;
      }
    }
  }
  return false;
}

// Windows' own tar (bsdtar) reads zips and "C:\..." paths. A tar found first on
// PATH, such as Git's GNU tar, takes "C:" for a remote host and fails.
function tarCommand(platform, env, exists) {
  if ((platform || process.platform) !== 'win32') return 'tar';
  const e = env || process.env;
  const own = path.win32.join(e.SystemRoot || e.windir || 'C:\\Windows', 'System32', 'tar.exe');
  return (exists || fs.existsSync)(own) ? own : 'tar';
}

function extract(zip, dir, execFile) {
  fs.mkdirSync(dir, { recursive: true });
  return new Promise((resolve, reject) => {
    (execFile || cp.execFile)(tarCommand(), ['-xf', zip, '-C', dir], { windowsHide: true, timeout: 300000 }, (error) => {
      if (error) reject(new Error('Could not unpack ' + path.basename(zip) + ': ' + error.message));
      else resolve();
    });
  });
}

/**
 * Installs a size of the model and llama.cpp for this PC. Progress: { phase,
 * done, total, file }. Stops (keeping what it has) when `signal` aborts.
 */
async function install({ root, store, variantId, build, onProgress, signal, execFile, downloadFile }) {
  const variant = variantById(variantId);
  if (!variant) throw new Error('Unknown size: ' + variantId);
  if (!BUILDS[build]) throw new Error('Unknown llama.cpp build: ' + build);
  const fetchOne = downloadFile || download;
  const installed = readInstalled(root);
  const before = installed ? storeOf(root, installed) : null;
  store = store || root;
  fs.mkdirSync(store, { recursive: true });
  const runtimeReady = installed && installed.build === build && before === store && fs.existsSync(path.join(runtimeDir(store, build), 'llama-server.exe'));
  const runtimeFiles = runtimeReady ? [] : BUILDS[build].files;
  const total = runtimeFiles.reduce((s, f) => s + f.size, 0) + variant.bytes;
  let done = 0;
  const tell = (phase, name) => { if (onProgress) onProgress({ phase, file: name || '', done, total }); };
  const onBytes = (n) => { done += n; tell('download', current); };
  let current = '';
  const zips = path.join(store, 'downloads');
  for (const f of runtimeFiles) {
    current = f.name;
    tell('download', f.name);
    await fetchOne(f, path.join(zips, f.name), { onBytes, signal });
  }
  if (runtimeFiles.length) {
    tell('unpack', 'llama.cpp');
    const dir = runtimeDir(store, build);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const f of runtimeFiles) await extract(path.join(zips, f.name), dir, execFile);
    if (!fs.existsSync(path.join(dir, 'llama-server.exe'))) throw new Error('llama.cpp unpacked without llama-server.exe.');
    for (const f of runtimeFiles) fs.rmSync(path.join(zips, f.name), { force: true });
  }
  for (const f of variant.files) {
    current = path.basename(f.path);
    const dest = modelPath(store, f);
    const entry = Object.assign({}, f, { url: 'https://huggingface.co/' + MODEL.repo + '/resolve/' + MODEL.revision + '/' + f.path });
    if (!fs.existsSync(dest) && reuseSame(store, f, dest)) { done += f.size; tell('download', current); continue; }
    await fetchOne(entry, dest, { onBytes, signal });
  }
  // Other sizes are removed: one size at a time keeps the disk free.
  for (const v of VARIANTS) {
    if (v.id !== variantId) fs.rmSync(path.join(store, 'models', v.id), { recursive: true, force: true });
  }
  if (before && before !== store) removeFiles(before); // moved: the old place is emptied
  else if (installed && installed.build !== build) fs.rmSync(runtimeDir(store, installed.build), { recursive: true, force: true });
  const record = { model: MODEL.full, variant: variantId, build, runtime: RUNTIME_TAG, revision: MODEL.revision, at: new Date().toISOString() };
  if (store !== root) record.store = store;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'installed.json'), JSON.stringify(record, null, 2));
  tell('done');
  return record;
}

// The model, llama.cpp and downloads in a folder; a .WebLLM-local folder left empty goes too.
function removeFiles(store) {
  for (const sub of ['models', 'runtime', 'downloads']) fs.rmSync(path.join(store, sub), { recursive: true, force: true });
  if (path.basename(store) === STORE_NAME) { try { fs.rmdirSync(store); } catch (_) { /* not empty */ } }
}

function uninstall(root) {
  const store = storeOf(root, readInstalled(root));
  removeFiles(store);
  if (store !== root) removeFiles(root);
  fs.rmSync(path.join(root, 'installed.json'), { force: true });
}

// ------------------------------------------------------------ the server

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
}

function serverArgs({ model, port, key, threads, context }) {
  return [
    '-m', model,
    '--host', '127.0.0.1', '--port', String(port),
    '--api-key', key,
    '-c', String(context || 32768),
    '--fit', 'on', '--fit-ctx', '8192',
    '--jinja', '--no-webui',
    '-t', String(Math.max(2, Math.floor((threads || 4) / 2)))
  ];
}

// The OpenAI-style stream: text of each `data:` line, until [DONE].
function sseParser(onEvent) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { onEvent(null); continue; }
      try { onEvent(JSON.parse(data)); } catch (_) { /* a partial line */ }
    }
  };
}

/**
 * The running model: started on demand, stopped after `idleMs` without use.
 */
function createServer({ root, spawn, idleMs, onState, context }) {
  let child = null;
  let port = 0;
  let key = '';
  let ready = null;
  let limits = null; // { ctx, ctxTrain }: what the running model keeps in mind
  let idleTimer = null;
  let busy = 0;
  const tell = (s) => { if (onState) onState(s); };

  function touch() {
    clearTimeout(idleTimer);
    if (idleMs && !busy) idleTimer = setTimeout(stop, idleMs);
  }

  function health() {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }

  // A JSON request to the running server.
  function call(method, pathname, payload, timeout) {
    return new Promise((resolve) => {
      const body = payload ? JSON.stringify(payload) : '';
      const headers = { authorization: 'Bearer ' + key };
      if (body) Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, timeout: timeout || 10000 }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(data) : null); } catch (_) { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end(body);
    });
  }

  // The context it runs with and the one it was trained for.
  async function readLimits(asked) {
    const models = await call('GET', '/v1/models');
    const meta = models && Array.isArray(models.data) && models.data[0] && models.data[0].meta;
    return { ctx: (meta && meta.n_ctx) || asked, ctxTrain: (meta && meta.n_ctx_train) || 0 };
  }

  async function start() {
    if (ready) return ready;
    const installed = readInstalled(root);
    const variant = installed && variantById(installed.variant);
    if (!variant) return { ok: false, message: 'Qwen4 is not installed. Install it in Settings, under Local AI.' };
    const store = storeOf(root, installed);
    const exe = path.join(runtimeDir(store, installed.build), 'llama-server.exe');
    if (!fs.existsSync(exe)) return { ok: false, message: 'llama.cpp is missing. Install Qwen4 again in Settings, under Local AI.' };
    ready = (async () => {
      port = await freePort();
      key = crypto.randomBytes(18).toString('hex');
      const asked = (typeof context === 'function' ? await context() : context) || 32768;
      const args = serverArgs({ model: modelPath(store, variant.files[0]), port, key, threads: os.cpus().length, context: asked });
      const logFile = path.join(root, 'server.log');
      const log = fs.openSync(logFile, 'w');
      tell({ state: 'starting' });
      child = (spawn || cp.spawn)(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', log, log] });
      const proc = child;
      try { fs.writeFileSync(path.join(root, 'server.pid'), String(proc.pid)); } catch (_) {}
      let exited = null;
      proc.on('exit', (code) => {
        exited = code;
        try { fs.closeSync(log); } catch (_) {}
        try { fs.rmSync(path.join(root, 'server.pid'), { force: true }); } catch (_) {}
        if (child === proc) { child = null; ready = null; tell({ state: 'off', code }); }
      });
      // Loading tens of GB from disk takes a while the first time.
      const until = Date.now() + 10 * 60 * 1000;
      while (Date.now() < until) {
        if (exited !== null) {
          let tail = '';
          try { tail = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-3).join(' '); } catch (_) {}
          return { ok: false, message: 'Qwen4 stopped while loading (exit code ' + exited + ')' + (tail ? ': ' + tail.slice(0, 300) : '.') };
        }
        if (await health()) {
          limits = await readLimits(asked);
          tell(Object.assign({ state: 'running', port }, limits));
          touch();
          return Object.assign({ ok: true, port }, limits);
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      stop();
      return { ok: false, message: 'Qwen4 did not finish loading in 10 minutes.' };
    })();
    const result = await ready;
    if (!result.ok) ready = null;
    return result;
  }

  function stop() {
    clearTimeout(idleTimer);
    if (child) { try { child.kill(); } catch (_) {} }
    try { fs.rmSync(path.join(root, 'server.pid'), { force: true }); } catch (_) {}
    child = null;
    ready = null;
    limits = null;
    tell({ state: 'off' });
    return { ok: true };
  }

  /**
   * Exact token counts of texts, by the model's own tokenizer. Only while it
   * runs: counting never loads the model.
   */
  async function tokenize(texts) {
    if (!child || !limits) return { ok: false, message: 'Qwen4 is not running.' };
    const counts = [];
    for (const content of texts) {
      const r = await call('POST', '/tokenize', { content: String(content || '') });
      if (!r || !Array.isArray(r.tokens)) return { ok: false, message: 'Qwen4 did not count the tokens.' };
      counts.push(r.tokens.length);
    }
    touch();
    return { ok: true, counts };
  }

  /**
   * One reply, streamed: onText(delta) for the answer, onThinking(delta) for
   * its reasoning. With tools (OpenAI format) it may call them: the calls come
   * back as toolCalls [{ id, name, arguments }]. Resolves with
   * { ok, text, toolCalls, usage, ctx } or { ok: false, message }.
   */
  async function chat({ messages, tools, onText, onThinking, onSpeed, signal }) {
    const started = await start();
    if (!started.ok) return started;
    busy++;
    clearTimeout(idleTimer);
    try {
      return await new Promise((resolve) => {
        // include_usage: the last event gives the exact tokens of the chat.
        const request = { messages, stream: true, stream_options: { include_usage: true }, timings_per_token: true };
        if (Array.isArray(tools) && tools.length) Object.assign(request, { tools, tool_choice: 'auto', parallel_tool_calls: false });
        const body = JSON.stringify(request);
        const calls = []; // by index, as the stream builds them
        let text = '';
        let usage = null;
        const req = http.request({ host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'content-length': Buffer.byteLength(body) } }, (res) => {
          if (res.statusCode !== 200) {
            let err = '';
            res.on('data', (c) => { err += c; });
            res.on('end', () => resolve({ ok: false, message: 'Qwen4 answered HTTP ' + res.statusCode + ': ' + err.slice(0, 300) }));
            return;
          }
          res.setEncoding('utf8');
          const feed = sseParser((ev) => {
            if (!ev) return;
            if (ev.usage && ev.usage.prompt_tokens != null) {
              usage = { prompt: ev.usage.prompt_tokens, completion: ev.usage.completion_tokens || 0, total: ev.usage.total_tokens || ev.usage.prompt_tokens + (ev.usage.completion_tokens || 0) };
            }
            // timings_per_token: the answer's speed so far, with every token.
            if (ev.timings && ev.timings.predicted_per_second && onSpeed) onSpeed(ev.timings.predicted_per_second);
            const delta = ev.choices && ev.choices[0] && ev.choices[0].delta;
            if (!delta) return;
            if (delta.reasoning_content && onThinking) onThinking(delta.reasoning_content);
            if (delta.content) { text += delta.content; if (onText) onText(delta.content); }
            (delta.tool_calls || []).forEach((piece) => {
              const i = piece.index || 0;
              const call = calls[i] || (calls[i] = { id: '', name: '', arguments: '' });
              if (piece.id) call.id = piece.id;
              if (piece.function && piece.function.name) call.name += piece.function.name;
              if (piece.function && piece.function.arguments) call.arguments += piece.function.arguments;
            });
          });
          res.on('data', feed);
          res.on('end', () => resolve({ ok: true, text, usage, ctx: limits ? limits.ctx : 0,
            toolCalls: calls.filter(Boolean).map((c, i) => ({ id: c.id || 'call_' + i, name: c.name, arguments: c.arguments || '{}' })) }));
          res.on('error', (e) => resolve({ ok: false, message: e.message }));
        });
        req.on('error', (e) => resolve({ ok: false, message: signal && signal.aborted ? 'stopped' : e.message }));
        if (signal) signal.addEventListener('abort', () => req.destroy(), { once: true });
        req.end(body);
      });
    } finally {
      busy--;
      touch();
    }
  }

  return { start, stop, chat, tokenize, running: () => Boolean(child), port: () => port, pid: () => (child ? child.pid : 0), limits: () => limits };
}

// ------------------------------------------------------------ usage

// One PowerShell process reads Windows' performance counters every couple
// of seconds and prints a line of JSON: the GPU's busiest engine (as Task
// Manager shows it) and how much of it the model uses, graphics memory in
// use overall and by the model, the model's memory, and paging.
const MONITOR_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$pf = $env:WEBLLM_PID_FILE',
  "$paths = '\\GPU Engine(*)\\Utilization Percentage', '\\GPU Process Memory(*)\\Dedicated Usage', '\\GPU Adapter Memory(*)\\Dedicated Usage', '\\Memory\\Pages Input/sec', '\\Paging File(_Total)\\% Usage'",
  'while ($true) {',
  '  $q = 0; if ($pf -and (Test-Path $pf)) { $q = [int]((Get-Content $pf -Raw).Trim()) }',
  '  $s = (Get-Counter -Counter $paths -MaxSamples 1).CounterSamples',
  '  $eng = @{}; $qeng = @{}; $qv = 0; $vram = 0; $pages = 0; $pfPct = 0',
  '  foreach ($x in $s) {',
  '    $i = $x.InstanceName; $v = $x.CookedValue; $p = $x.Path',
  "    if ($p -like '*gpu engine(*') { if ($i -match 'luid_(.+)_phys_(\\d+)_eng_(\\d+)') { $k = $matches[1] + '/' + $matches[2] + '/' + $matches[3]; $eng[$k] = [double]$eng[$k] + $v; if ($q -and $i -like ('pid_' + $q + '_*')) { $qeng[$k] = [double]$qeng[$k] + $v } } }",
  "    elseif ($p -like '*gpu process memory(*') { if ($q -and $i -like ('pid_' + $q + '_*')) { $qv += $v } }",
  "    elseif ($p -like '*gpu adapter memory(*') { if ($v -gt $vram) { $vram = $v } }",
  "    elseif ($p -like '*pages input*') { $pages = $v }",
  "    elseif ($p -like '*paging file*') { $pfPct = $v }",
  '  }',
  '  $ram = 0; if ($q) { $proc = Get-Process -Id $q; if ($proc) { $ram = $proc.WorkingSet64 } else { $q = 0 } }',
  '  $pfu = Get-CimInstance Win32_PageFileUsage | Select-Object -First 1',
  '  $gpu = 0; foreach ($e in $eng.Values) { if ($e -gt $gpu) { $gpu = $e } }',
  '  $qgpu = 0; foreach ($e in $qeng.Values) { if ($e -gt $qgpu) { $qgpu = $e } }',
  '  [pscustomobject]@{ pid = $q; gpu = $gpu; qgpu = $qgpu; vram = $vram; qvram = $qv; qram = $ram; pages = $pages; pagefilePct = $pfPct; pagefile = [string]$pfu.Name; pagefileMB = [double]$pfu.CurrentUsage; pagefileSizeMB = [double]$pfu.AllocatedBaseSize } | ConvertTo-Json -Compress',
  '  Start-Sleep -Milliseconds 1200',
  '}'
].join('\n');

// Reads (page-ins) a second above which the system is paging.
const PAGING_READS = 200;
const round1 = (n) => Math.round(n * 10) / 10;
const pct = (part, whole) => (whole > 0 ? Math.max(0, Math.min(100, Math.round(part / whole * 100))) : 0);

/** A monitor line, with the memory totals, as the Environment panel shows it. */
function usageFrom(raw, { totalBytes, freeBytes, vramTotalGB, systemDrive }) {
  const ramTotalGB = totalBytes / 1073741824;
  const qwenRamGB = (raw.qram || 0) / 1073741824;
  const qwenVramGB = (raw.qvram || 0) / 1073741824;
  // Windows counts a program's share a little differently from the total:
  // in use is never shown below the model's own part.
  const ramUsedGB = Math.max((totalBytes - freeBytes) / 1073741824, qwenRamGB);
  const vramUsedGB = Math.max((raw.vram || 0) / 1073741824, qwenVramGB);
  const drive = String(raw.pagefile || '').slice(0, 2).toUpperCase();
  return {
    running: Boolean(raw.pid),
    ram: { totalGB: round1(ramTotalGB), usedGB: round1(ramUsedGB), usedPct: pct(ramUsedGB, ramTotalGB), qwenGB: round1(qwenRamGB), qwenPct: pct(qwenRamGB, ramTotalGB) },
    vram: vramTotalGB > 0 ? { totalGB: round1(vramTotalGB), usedGB: round1(vramUsedGB), usedPct: pct(vramUsedGB, vramTotalGB), qwenGB: round1(qwenVramGB), qwenPct: pct(qwenVramGB, vramTotalGB) } : null,
    gpu: { usedPct: Math.min(100, Math.round(raw.gpu || 0)), qwenPct: Math.min(100, Math.round(raw.qgpu || 0)) },
    paging: {
      drive,
      systemDrive: Boolean(drive) && drive === String(systemDrive || 'C:').slice(0, 2).toUpperCase(),
      fileUsedGB: round1((raw.pagefileMB || 0) / 1024),
      fileSizeGB: round1((raw.pagefileSizeMB || 0) / 1024),
      filePct: raw.pagefileSizeMB > 0 ? pct(raw.pagefileMB || 0, raw.pagefileSizeMB) : Math.round(raw.pagefilePct || 0),
      readsPerSec: Math.round(raw.pages || 0),
      active: (raw.pages || 0) >= PAGING_READS
    }
  };
}

/** Starts and stops the monitor; each reading goes to onSample. */
function createMonitor({ root, spawn, onSample, totals }) {
  let child = null;
  let buf = '';
  function start() {
    if (child) return;
    child = (spawn || cp.spawn)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', MONITOR_SCRIPT], {
      windowsHide: true, env: Object.assign({}, process.env, { WEBLLM_PID_FILE: path.join(root, 'server.pid') })
    });
    const proc = child;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { onSample(usageFrom(JSON.parse(line), totals())); } catch (_) { /* a bad line */ }
      }
    });
    proc.on('exit', () => { if (child === proc) child = null; });
  }
  function stop() {
    if (child) { try { child.kill(); } catch (_) {} }
    child = null;
    buf = '';
  }
  return { start, stop, watching: () => Boolean(child) };
}

module.exports = {
  MODEL, VARIANTS, BUILDS, RUNTIME_TAG, HEADROOM_GB, MIN_RAM_GB, CONTEXT_STEPS, contextFor,
  homeRoot, STORE_NAME, storeIn, storeOf, checkLocation, removeFiles,
  parseGpus, detectSystem, pickBuild, assess, readInstalled, install, uninstall, download,
  serverArgs, sseParser, createServer, modelPath, runtimeDir,
  usageFrom, createMonitor, MONITOR_SCRIPT, PAGING_READS, tarCommand
};
