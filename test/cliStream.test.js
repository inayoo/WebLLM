import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { stream, PROTOCOL } = require('../cli/stream.js');
const { parseArgs } = require('../cli/webllm.js');
const root = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const dirs = [];
const folder = () => { const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stream-'))); dirs.push(dir); return dir; };
afterEach(() => { dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })); });

// The harness on one side, the app on the other.
function start({ trusted = () => false, connect, cwd = folder() } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const got = [];
  let rest = '';
  output.on('data', (d) => { rest += d; const lines = rest.split('\n'); rest = lines.pop(); got.push(...lines.map((l) => JSON.parse(l))); });
  const app = new EventEmitter();
  Object.assign(app, { hello: { sandbox: true }, old: false, sent: [], ended: 0, send: (m) => app.sent.push(m), end: () => { app.ended++; },
    next: (type) => new Promise((resolve) => { const on = (m) => { if (m.type === type) { app.off('message', on); resolve(m); } }; app.on('message', on); }) });
  const done = stream({ input, output, cwd, version: '1.2.3', trusted, connect: connect || (async () => app) });
  const say = async (...msgs) => { for (const m of msgs) input.write((typeof m === 'string' ? m : JSON.stringify(m)) + '\n'); await wait(15); };
  const from = async (...msgs) => { for (const m of msgs) app.emit('message', m); await wait(15); };
  const last = () => got.at(-1);
  return { input, output, got, app, done, say, from, last, cwd };
}
const opened = { type: 'opened', agentic: false, history: [], moved: false };

describe('webllm --stream', () => {
  it('opens a chat for a harness that runs its own commands, and passes the answer on as it comes', async () => {
    const t = start();
    await t.say({ type: 'open', id: 1, instructions: 'You are a poet.', think: false }, { type: 'send', id: 2, text: 'Hi' });
    expect(t.got[0]).toEqual({ type: 'hello', protocol: PROTOCOL, version: '1.2.3', sandbox: true });
    // The message waits for the chat.
    expect(t.app.sent).toEqual([{ type: 'open', cwd: t.cwd, agentic: false, resume: null, think: false, search: undefined, instructions: 'You are a poet.' }]);
    await t.from({ ...opened, history: [{ role: 'user', markdown: 'a' }, { role: 'model', markdown: 'b' }] });
    expect(t.last()).toEqual({ type: 'opened', id: 1, folder: t.cwd, commands: 'harness', moved: false, messages: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] });
    expect(t.app.sent.at(-1)).toEqual({ type: 'send', text: 'Hi', name: 'Hi', files: [] });
    await t.from({ type: 'sent' }, { type: 'reply', id: 'm1', markdown: 'Ro', done: false, thinking: 'hm' }, { type: 'done', ok: true, text: 'Roses', commands: 0, ms: 5 });
    expect(t.got.slice(-3)).toEqual([
      { type: 'sent', id: 2 },
      { type: 'reply', id: 2, message: 'm1', text: 'Ro', thinking: 'hm', done: false },
      { type: 'done', id: 2, ok: true, text: 'Roses', stopped: false, commands: 0, ms: 5 }]);
    t.input.end();
    expect(await t.done).toBe(0);
    expect(t.app.ended).toBe(1);
  });

  it('tells the chat, its switches and tokens, and when the person is needed', async () => {
    const t = start();
    await wait(10);
    await t.from({ type: 'state', saved: 'c1', title: 'T', url: 'u', switches: [{ id: 'deepthink', on: true }], usage: null, max: 1000, apps: ['not told'] });
    expect(t.last()).toEqual({ type: 'state', chat: 'c1', title: 'T', url: 'u', think: true, search: null, tokens: { used: null, max: 1000 } });
    await t.from({ type: 'state', switches: [], usage: { tokens: 7, max: 9 } });
    expect(t.last().tokens).toEqual({ used: 7, max: 9 });
    await t.from({ type: 'need', need: 'human', title: 'Confirm that you are human' }, { type: 'need', need: '', title: 'x' }, { type: 'signedin' });
    expect(t.got.slice(-2)).toEqual([{ type: 'need', kind: 'human', message: 'Confirm that you are human' }, { type: 'need', kind: '', message: '' }]);
  });

  it('lets WebLLM run commands only in a folder you allowed', async () => {
    const t = start();
    await t.say({ type: 'open', id: 'a', commands: 'webllm' });
    expect(t.last()).toMatchObject({ type: 'error', error: 'not_allowed', id: 'a' });
    expect(t.app.sent).toEqual([]);

    const u = start({ trusted: () => true });
    await u.say({ type: 'allow' });
    expect(u.last().error).toBe('nothing_held');
    await u.say({ type: 'open', commands: 'webllm', chat: 'last' });
    expect(u.app.sent[0]).toMatchObject({ agentic: true, resume: 'last' });
    await u.from(opened);
    await u.say({ type: 'send', text: 'go' });
    await u.from({ type: 'run', id: 'r1', command: 'dir', cwd: 'x' }, { type: 'output', id: 'r1', data: 'a.txt' }, { type: 'ran', id: 'r1', exitCode: 0, status: 'ok', ms: 3, files: [] });
    expect(u.got.slice(-3)).toEqual([{ type: 'command', command: 'dir', run: 'r1' }, { type: 'output', run: 'r1', data: 'a.txt' },
      { type: 'result', run: 'r1', exitCode: 0, ms: 3, blocked: false, timedOut: false, reason: '' }]);
    // A held command waits for the end of the turn, and runs once.
    await u.from({ type: 'held', command: 'format c:', lang: 'bat', reason: 'erase a disk' });
    await u.say({ type: 'allow' });
    expect(u.last().error).toBe('nothing_held');
    await u.from({ type: 'done', ok: true, text: '' });
    await u.say({ type: 'allow', id: 5 }, { type: 'allow' });
    expect(u.app.sent.filter((m) => m.type === 'run')).toEqual([{ type: 'run', command: 'format c:', lang: 'bat' }]);
    await u.from({ type: 'done', ok: true, text: 'Done' });
    expect(u.last()).toMatchObject({ id: 5, text: 'Done' });
  });

  it('answers what it cannot do with an error, and goes on', async () => {
    const t = start();
    const error = async (msg) => { await t.say(msg); return t.last().error; };
    expect(await error('{nope')).toBe('bad_json');
    expect(await error('[1]')).toBe('bad_json');
    for (const type of ['fly', 'constructor', undefined]) expect(await error({ type, id: 1 })).toBe('bad_request');
    expect(await error({ type: 'send', text: 'x' })).toBe('not_open');
    expect(await error({ type: 'set', think: true })).toBe('not_open');
    for (const bad of [{ commands: 'all' }, { think: 'yes' }, { chat: '' }, { instructions: 4 }]) expect(await error({ type: 'open', ...bad })).toBe('bad_request');
    expect(await error({ type: 'open', folder: 'missing' })).toBe('no_folder');
    await t.say({ type: 'open' });
    await t.from({ type: 'error', message: 'No such chat.' });
    expect(t.last()).toEqual({ type: 'error', error: 'failed', message: 'No such chat.' });
    expect(await error({ type: 'send', text: 'x' })).toBe('not_open');

    await t.say({ type: 'open' });
    await t.from(opened);
    expect(await error({ type: 'send', text: ' ' })).toBe('bad_request');
    for (const files of ['a', [{}], [{ path: 'missing.txt' }], new Array(11).fill({ name: 'a', data: '' })]) expect(await error({ type: 'send', text: 'x', files })).toBe('bad_files');
    fs.writeFileSync(path.join(t.cwd, 'a.txt'), 'hello');
    await t.say({ type: 'set', think: true, search: false }, { type: 'send', files: [{ path: 'a.txt' }, { name: '../b.png', type: 'image/png', data: 'AAAA' }] });
    expect(t.app.sent.slice(-3, -1)).toEqual([{ type: 'switch', id: 'deepthink', on: true }, { type: 'switch', id: 'search', on: false }]);
    expect(t.app.sent.at(-1).files).toMatchObject([{ name: 'a.txt', data: 'aGVsbG8=' }, { name: 'b.png', type: 'image/png', data: 'AAAA' }]);
    for (const type of ['send', 'open', 'set']) expect(await error({ type, text: 'y' })).toBe('busy');
    await t.say({ type: 'stop' });
    expect(t.app.sent.at(-1)).toEqual({ type: 'stop' });
    await t.from({ type: 'done', ok: false, stopped: true, message: 'Stopped.' });
    expect(t.last()).toMatchObject({ type: 'done', ok: false, stopped: true, error: 'stopped' });
    // A message that did not go out ends its turn too.
    await t.say({ type: 'send', text: 'y', id: 9 });
    await t.from({ type: 'error', message: 'Sign in.', code: 'need' });
    expect(t.last()).toMatchObject({ type: 'done', id: 9, ok: false, error: 'need', message: 'Sign in.' });
  });

  it('finishes what it was asked before it leaves, and lists chats one after the other', async () => {
    const t = start();
    await t.say({ type: 'chats', id: 1, folder: '.' }, { type: 'chats', id: 2 });
    t.input.end();
    await wait(20);
    expect(t.app.sent).toEqual([{ type: 'chats', cwd: t.cwd }]);
    await t.from({ type: 'chats', chats: [{ id: 'c', url: 'u', title: 'T', task: 'do', cwd: 'D:\\x', at: 0 }] });
    expect(t.last()).toEqual({ type: 'chats', id: 1, chats: [{ id: 'c', title: 'T', task: 'do', folder: 'D:\\x', at: '1970-01-01T00:00:00.000Z' }] });
    expect(t.app.sent.at(-1)).toEqual({ type: 'chats' });
    await t.from({ type: 'chats', chats: [] });
    expect(t.last()).toEqual({ type: 'chats', id: 2, chats: [] });
    expect(await t.done).toBe(0);

    const u = start();
    u.input.end('{"type":"open"}\n{"type":"send","text":"a"}\n');
    await wait(20);
    await u.from(opened);
    expect(u.app.ended).toBe(0);
    await u.from({ type: 'done', ok: true, text: 'b' });
    expect(await u.done).toBe(0);
    expect(u.last().text).toBe('b');
  });

  it('ends with 1 when WebLLM does not start or goes away', async () => {
    const t = start({ connect: async () => { throw new Error('It did not start.'); } });
    expect(await t.done).toBe(1);
    expect(t.last()).toEqual({ type: 'error', error: 'no_app', message: 'It did not start.' });
    const u = start();
    await wait(10);
    u.app.emit('close');
    expect(await u.done).toBe(1);
    expect(u.last().error).toBe('closed');
  });

  it('has its options, its files in the installer, and all of it in the guide', () => {
    expect(parseArgs(['--stream', '--yes', '-C', 'x'])).toMatchObject({ stream: true, yes: true, cwd: 'x' });
    expect(parseArgs(['docs', 'harness'])).toMatchObject({ docs: 'harness', prompt: '' });
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).build.files).toContain('docs/HARNESS_API.md');
    const code = fs.readFileSync(path.join(root, 'cli/stream.js'), 'utf8');
    const guide = fs.readFileSync(path.join(root, 'docs/HARNESS_API.md'), 'utf8');
    const named = [...code.matchAll(/say\((?:tag\()?\{ type: '(\w+)'|new Refused\('(\w+)'|error: '(\w+)'|^ {6}(\w+)\((?:msg)?\) \{/gm)].map((m) => m.slice(1).find(Boolean)).filter((n) => n !== 'if');
    expect(new Set(named).size).toBeGreaterThan(25);
    for (const name of named) expect(guide).toContain('`' + name + '`');
  });
});

describe('the example harness', () => {
  const run = (cwd, answers, typed = '') => new Promise((resolve) => {
    // A stand-in for webllm: it gives these answers, and keeps what it is sent.
    const fake = path.join(cwd, '..', path.basename(cwd) + '-fake.js');
    fs.writeFileSync(fake, 'const a=' + JSON.stringify(answers) + ';const fs=require("fs");const say=(m)=>console.log(JSON.stringify(m));say({type:"hello"});' +
      'require("readline").createInterface({input:process.stdin}).on("line",(l)=>{fs.appendFileSync(' + JSON.stringify(fake + '.log') + ',l+"\\n");const m=JSON.parse(l);say(m.type==="open"?{type:"opened"}:{type:"done",ok:true,text:a.shift()})});');
    const env = { ...process.env, WEBLLM_COMMAND: '"' + process.execPath + '" "' + fake + '"' };
    const child = cp.spawn(process.execPath, [path.join(root, 'cli/examples/harness.js'), 'look', 'around'], { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; if (typed && /\[y\/N\]/.test(String(d))) child.stdin.write(typed.shift() + '\n'); });
    child.on('close', (code) => {
      const sent = fs.readFileSync(fake + '.log', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      fs.rmSync(fake); fs.rmSync(fake + '.log');
      resolve({ code, out, sent });
    });
  });
  const call = (name, args) => 'Ok.\n```codesnippet\n' + JSON.stringify({ name, arguments: args }) + '\n```';

  it('gives DeepSeek its own tools, reads by itself, and asks before it writes', async () => {
    const cwd = folder();
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'forty-two');
    const r = await run(cwd, [call('read_file', { file: 'a.txt' }), call('read_file', { file: '../../x' }), call('write_file', { file: 'no.txt', text: '1' }), call('write_file', { file: 'sub/yes.txt', text: '2' }), call('constructor', {}), 'It says 42:\n```json\n{"name": "a.txt"}\n```'], ['n', 'y']);
    expect(r.code).toBe(0);
    expect(r.sent[0]).toMatchObject({ type: 'open' });
    expect(r.sent[0].instructions).toContain('read_file {"file": "a.txt"}');
    const texts = r.sent.slice(1).map((m) => m.text);
    expect(texts[0]).toBe('look around');
    expect(texts[1]).toContain('forty-two');
    expect(texts[2]).toContain('outside of the folder');
    expect(texts[3]).toContain('The user said no.');
    expect(texts[4]).toContain('Written.');
    expect(texts[5]).toContain('There is no tool');
    expect(fs.existsSync(path.join(cwd, 'no.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(cwd, 'sub/yes.txt'), 'utf8')).toBe('2');
    expect(r.out).toContain('It says 42');
  }, 20000);
});
