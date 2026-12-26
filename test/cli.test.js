import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import fs from 'fs';
import cp from 'child_process';
import net from 'net';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { styles, strip, clean, width, cut, wrap } = require('../cli/text.js');
const { splitBlocks, renderBlock, inline } = require('../cli/markdown.js');
const { readKeys, Editor } = require('../cli/editor.js');
const { Transcript } = require('../cli/transcript.js');
const { steps, changed, compare, follow } = require('../cli/actions.js');
const { COMMANDS, PROMPTS, command, matching, folders, diff } = require('../cli/commands.js');
const { Screen } = require('../cli/screen.js');
const { find, mentioned, readFiles } = require('../cli/files.js');
const { inside } = require('../cli/client.js');
const { parseArgs } = require('../cli/webllm.js');
const { pipePath, readMessages, writeMessage } = require('../cli/pipe.js');
const { createCliService } = require('../desktop/cliService.js');

const plain = styles({ color: false });
const color = styles();

describe('terminal text', () => {
  it('counts columns and cleans what a command prints', () => {
    expect(width('abc')).toBe(3);
    expect(width('你好')).toBe(4);
    expect(width('🎉')).toBe(2);
    expect(width('e\u0301')).toBe(1);
    expect(width(color.blue('hi'))).toBe(2);
    expect(clean('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\r\na\tb\x07')).toBe('red\n100%\na    b');
    // A program cannot move the cursor or rename the window from its output.
    expect(clean('\x1b]0;title\x07x\x1b[2Jy')).toBe('xy');
  });
  it('cuts and wraps, with styles closed and opened again', () => {
    expect(cut('abcdef', 4)).toBe('abc…');
    expect(cut('你好吗', 5)).toBe('你好…');
    expect(wrap('one two three', 7)).toEqual(['one two', 'three']);
    expect(wrap('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrap('aa bb cc', 6, { first: '- ', rest: '  ' })).toEqual(['- aa', '  bb', '  cc']);
    const lines = wrap(color.bold('one two three'), 7);
    expect(lines.map(strip)).toEqual(['one two', 'three']);
    expect(lines[0].endsWith('\x1b[0m')).toBe(true);
    expect(lines[1].startsWith('\x1b[1m')).toBe(true);
  });
});

describe('Markdown in the terminal', () => {
  it('never breaks a word where its colour ends, nor writes past the edge', () => {
    const text = 'Reads `for (let i = 0; i <= items.length; i++)` past the end: `items[items.length]` is `undefined`, so `items[i].price` **throws**, and (`percent`), so.';
    const styled = inline(text, styles({}));
    for (let max = 24; max < 130; max++) {
      const lines = wrap(styled, max, { first: '  ', rest: '  ' });
      for (const line of lines) {
        expect(width(line)).toBeLessThanOrEqual(max);
        expect(strip(line)).not.toMatch(/^\s*[,.)]/);
      }
      expect(lines.map((l) => strip(l).trim()).join(' ')).toBe(strip(styled));
    }
  });
  const show = (md, max = 60) => splitBlocks(md).flatMap((b) => renderBlock(b, max, plain));
  it('shows headings, lists, tables, code and quotes', () => {
    expect(show('## What `changed`')).toEqual(['What changed']);
    expect(show('- one\n- two is long enough to wrap\n  1. in', 20)).toEqual(['• one', '• two is long enough', '  to wrap', '  1. in']);
    expect(show('| a | b |\n|---|--:|\n| **1** | x |')).toEqual(['a   │ b', '────┼────', '1   │ x']);
    expect(show('```js\nif (a) {\n  b();\n}\n```')).toEqual(['│ if (a) {', '│   b();', '│ }']);
    expect(show('> said')).toEqual(['│ said']);
    expect(show('see [docs](https://a.b/c) and `a_b_c` or snake_case_name, 2 * 3 * 4')).toEqual(['see docs (https://a.b/c) and a_b_c or snake_case_name, 2 * 3', '* 4']);
  });
  it('keeps a table together while its last row is being written', () => {
    expect(splitBlocks('| a | b |\n|---|-').map((b) => b.type)).toEqual(['table']);
  });
});

describe('the message box', () => {
  function keys(...chunks) {
    const out = [];
    const timers = [];
    const feed = readKeys((k) => out.push(k.text ? k.name + ':' + k.text : k.name), { later: (fn) => { timers.push(fn); return fn; }, cancel: (fn) => { timers.splice(timers.indexOf(fn), 1); } });
    for (const c of chunks) { if (c === null) timers.splice(0).forEach((fn) => fn()); else feed(c); }
    return out;
  }
  it('reads keys, and tells a pasted line break from Enter', () => {
    expect(keys('hi', '\x1b[A', '\x7f', '\x03')).toEqual(['text:hi', 'up', 'backspace', 'interrupt']);
    expect(keys('\r', null)).toEqual(['enter']);
    expect(keys('\x1b', null)).toEqual(['escape']);
    expect(keys('\x1b', '[A')).toEqual(['up']);
    expect(keys('\x1b[200~a\r\nb', 'c\x1b[201~')).toEqual(['paste:a\nbc']);
    // Not marked as a paste, but it came in one breath.
    expect(keys('one\r\ntwo\r', 'three', null)).toEqual(['text:one', 'newline', 'text:two', 'newline', 'text:three']);
    expect(keys('go\r', '\x03')).toEqual(['text:go', 'enter', 'interrupt']);
  });
  it('edits a message of several lines', () => {
    const e = new Editor(['earlier']);
    e.insert('one two');
    e.key({ name: 'newline' });
    e.insert('three');
    expect(e.layout(20)).toMatchObject({ rows: ['one two', 'three'], cursor: { row: 1, col: 5 } });
    e.key({ name: 'up' }, 20);
    expect(e.layout(20).cursor).toEqual({ row: 0, col: 5 });
    e.key({ name: 'deleteword' });
    expect(e.text).toBe('one wo\nthree'); // the start of the word before the cursor
    // At the top edge, earlier messages; and back to what you were writing.
    e.key({ name: 'up' }, 20);
    expect(e.text).toBe('earlier');
    e.key({ name: 'down' }, 20);
    expect(e.text).toBe('one wo\nthree');
    e.key({ name: 'killstart' });
    expect(e.text).toBe('one wo\n');
    expect(e.layout(3).rows).toEqual(['one', ' wo', '']);
  });
  it('shows a long paste as one mark, and sends all of it', () => {
    const e = new Editor();
    const text = Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\n');
    e.insert('look: ');
    e.paste(text);
    expect(e.layout(60).rows).toEqual(['look: [Pasted 40 lines]']);
    expect(e.full).toBe('look: ' + text);
    e.key({ name: 'backspace' });
    expect(e.full).toBe('look: ');
  });
});

describe('what the AI writes and does', () => {
  function script(agentic = true) {
    const out = [];
    const t = new Transcript({ st: plain, columns: () => 80, print: (lines) => out.push(...lines) });
    t.agentic = agentic;
    return { t, out };
  }
  it('sends finished parts to the scrollback once, also when the site’s own copy differs a little', () => {
    const { t, out } = script();
    t.reply({ id: 'm1', markdown: 'First **part**.\n\nSecond', done: false });
    expect(out).toEqual(['● First part.', '']);
    expect(t.live(10)).toEqual(['  Second', '']);
    expect(t.doing()).toBe('Writing');
    t.reply({ id: 'm1', markdown: 'First __part__.\n\nSecond part.\n\n* a', done: true });
    t.reply({ id: 'm1', markdown: 'First __part__.\n\nSecond part.\n\n* a', done: true });
    t.over('x');
    expect(out).toEqual(['● First part.', '', '  Second part.', '', '  • a', '']);
  });
  it('shows a command when it runs, with the end of its output', () => {
    const { t, out } = script();
    t.reply({ id: 'm1', markdown: 'Testing.\n\n```powershell\nnpm te', done: false });
    expect(t.doing()).toBe('Writing a command');
    t.reply({ id: 'm1', markdown: 'Testing.\n\n```powershell\nnpm test\n```', done: true });
    expect(out).toEqual(['● Testing.', '']);
    t.started({ id: 'r', command: 'npm test' });
    t.output({ id: 'r', data: Array.from({ length: 8 }, (_, i) => 'l' + i).join('\r\n') });
    t.ran({ id: 'r', exitCode: 1, ms: 1234 });
    t.over();
    expect(out.slice(2)).toEqual(['● Run  npm test', '  └ … 3 earlier lines (ctrl+o shows all)', '    l3', '    l4', '    l5', '    l6', '    l7', '    exit 1 · 1.2s', '']);
  });
  it('shows a command that did not run, one the sandbox refused, and code in a chat without commands', () => {
    const a = script();
    a.t.reply({ id: 'm1', markdown: '```bash\nls\n```', done: true });
    a.t.over();
    expect(a.out).toEqual(['● │ ls', '']);
    const b = script();
    b.t.started({ id: 'r', command: 'x > C:\\a' });
    b.t.ran({ id: 'r', exitCode: -1, blocked: true, reason: 'it writes to C:\\a' });
    expect(b.out[1]).toContain('Not run');
    const c = script(false);
    c.t.reply({ id: 'm1', markdown: '```bash\nls\n```', done: true });
    expect(c.out).toEqual(['● │ ls', '']);
  });
  it('names the file a command writes', () => {
    const write = (file, text, append = false) => ({ verb: 'Write', file, text, append });
    expect(steps("@'\nhello\n'@ | Set-Content -Path \"a b.txt\" -Encoding utf8")).toEqual([write('a b.txt', 'hello')]);
    expect(steps("New-Item src\n@'\nhello\n'@ | Out-File -Encoding utf8 a.txt\n@'\nx\n'@ | Add-Content b.txt; node a.js\nWrite-Host 'done'"))
      .toEqual([{ verb: 'Run', text: 'New-Item src' }, write('a.txt', 'hello'), write('b.txt', 'x', true), { verb: 'Run', text: "node a.js\nWrite-Host 'done'" }]);
    // That it wrote is shown already.
    expect(steps("@'\nhello\n'@ | Set-Content a.txt\nWrite-Host \"written\"")).toEqual([write('a.txt', 'hello')]);
    expect(steps('echo hi')).toEqual([{ verb: 'Run', text: 'echo hi' }]);
    // Text for something else, a name only PowerShell knows, no end: as it is.
    for (const c of ["@'\n1\n'@ | node -", "@'\n1\n'@ | Set-Content $file", "@'\n1"]) expect(steps(c)).toEqual([{ verb: 'Run', text: c }]);
    expect(changed("(Get-Content a.js) -replace 'x','y' | Set-Content a.js; node a.js")).toEqual(['a.js']);
  });
  it('shows what starts and stops in the background in a few words', () => {
    const { t, out } = script();
    t.started({ id: 'a', command: 'node serve.js' });
    t.output({ id: 'a', data: 'Started in the background as app 2: node serve.js\nIt keeps running in its own hidden terminal.\n' });
    t.ran({ id: 'a', exitCode: 0, ms: 9 });
    t.started({ id: 'b', command: '[background app 2 exited] node serve.js' });
    t.ran({ id: 'b', exitCode: 1, ms: 0 });
    expect(out).toEqual(['● Run  node serve.js', '  └ Started in the background as app 2', '', '● Ended  node serve.js', '  └ exit 1 · 0.0s', '']);
  });
  it('says what changed in a file', () => {
    expect(compare('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n')).toEqual({ added: 2, removed: 1, lines: [{ sign: '-', at: 2, text: 'b' }, { sign: '+', at: 2, text: 'B' }, { sign: '+', at: 5, text: 'e' }] });
    expect(compare('a\r\nb', 'a\nb\n').lines).toEqual([]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-edit-'));
    try {
      fs.writeFileSync(path.join(dir, 'old.js'), 'one\ntwo\n');
      fs.writeFileSync(path.join(dir, 'place.js'), 'x\n');
      const does = follow("@'\none\n2\n'@ | Set-Content old.js\n@'\na\nb\n'@ | Set-Content new.js\n(gc place.js) -replace 'x','y' | Set-Content place.js", dir);
      expect(does.steps.map((s) => [s.verb, s.file, s.added, s.removed])).toEqual([['Edit', 'old.js', 1, 1], ['Write', 'new.js', 2, 0], ['Run', undefined, undefined, undefined]]);
      expect(does.after()).toEqual([]);
      fs.writeFileSync(path.join(dir, 'place.js'), 'y\n');
      expect(does.after()).toMatchObject([{ verb: 'Edit', file: 'place.js', added: 1, removed: 1 }]);
      const { t, out } = script();
      t.cwd = dir;
      t.started({ id: 'r', command: "@'\none\n2\n'@ | Set-Content old.js\nnode old.js" });
      t.ran({ id: 'r', exitCode: 0, ms: 100 });
      expect(out).toEqual(['● Edit   old.js  +1 -1', '       2 - two', '       2 + 2', '  Run    node old.js', '  └ 0.1s', '']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('has the commands of the list, by other names too', async () => {
    expect(matching('').map((c) => c.name)).toEqual(COMMANDS.map((c) => c.name));
    expect(matching('co').map((c) => c.name).slice(0, 2)).toEqual(['compact', 'copy']);
    expect(command('clear').name).toBe('new');
    expect(command('nope')).toBe(null);
    const tui = fs.readFileSync(path.join(__dirname, '../cli/tui.js'), 'utf8');
    for (const c of COMMANDS) expect(tui, '/' + c.name).toContain("case '" + c.name + "'");
    expect(PROMPTS.review('the parser')).toMatch(/^Review the parser\. /);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-cd-'));
    try {
      fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'node_modules'));
      expect(folders('', dir)).toEqual(['..' + path.sep, 'src' + path.sep]);
      expect(folders('src/', dir)).toEqual(['src/', 'src/lib' + path.sep]);
      expect(folders('src/l', dir)).toEqual(['src/lib' + path.sep]);
      const git = (...args) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, windowsHide: true });
      git('init', '-q');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
      expect((await diff(dir, plain)).lines).toEqual(['New files', '+ a.txt']);
      git('add', '.');
      git('commit', '-qm', 'x');
      expect((await diff(dir, plain)).note).toContain('Nothing changed');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
      expect((await diff(dir, plain)).lines).toEqual(['a.txt', '@@ -1 +1 @@', '-one', '+two']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the window', () => {
  // As much of a terminal as the screen uses.
  function terminal(columns, rows) {
    const t = { columns, rows, back: [], lines: new Array(rows).fill(''), at: null, writes: 0 };
    let row = 0;
    t.write = (text) => {
      t.writes++;
      // eslint-disable-next-line no-control-regex
      for (const [, code, letter, word] of text.matchAll(/\x1b\[([?\d;]*)([A-Za-z])|(\n|[^\x1b\n]+)/g)) {
        if (letter === 'H') { const [r, c] = (code || '1;1').split(';').map(Number); row = r - 1; t.at = [r - 1, c - 1]; } else if (letter === 'K') { /* the whole row is written */ } else if (letter === 'J') {
          if (code === '3') t.back = []; else t.lines.fill('', code === '2' ? 0 : row);
        } else if (word === '\n') { if (row === t.rows - 1) { t.back.push(t.lines.shift()); t.lines.push(''); } else row++; } else if (word) t.lines[row] = word;
      }
    };
    return t;
  }
  const box = { lower: ['[box]', 'foot'], cursor: { row: 0, col: 2 } };
  it('keeps the message box on its last rows, and the chat in the scrollback once', () => {
    const t = terminal(40, 10);
    t.back = ['an old message'];
    t.lines[0] = 'an old prompt';
    const s = new Screen(t);
    s.clear();
    s.print(['one', 'two']);
    s.frame(box);
    expect(t.back).toEqual([]);
    expect(t.lines).toEqual(['one', 'two', '', '', '', '', '', '', '[box]', 'foot']);
    expect(t.at).toEqual([8, 2]);
    const { writes } = t;
    s.frame(box);
    expect(t.writes).toBe(writes); // nothing changed
    // What is being written follows the chat, and pushes it up when it has to.
    s.frame({ ...box, upper: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    expect(t.back).toEqual(['one']);
    expect(t.lines).toEqual(['two', 'a', 'b', 'c', 'd', 'e', 'f', 'g', '[box]', 'foot']);
    s.print(Array.from({ length: 30 }, (_, i) => 'row ' + i));
    s.frame(box);
    expect(t.lines.slice(-3)).toEqual(['row 29', '[box]', 'foot']);
    expect([...t.back, ...t.lines.slice(0, 8)]).toEqual(['one', 'two', ...Array.from({ length: 30 }, (_, i) => 'row ' + i)]);
  });
  it('lays the list on the chat without moving anything, and draws again for a new size', () => {
    const t = terminal(40, 10);
    const s = new Screen(t);
    s.clear();
    s.print(['x'], () => ['width ' + s.columns, ...Array.from({ length: 12 }, (_, i) => 'row ' + i)]);
    s.redraw();
    s.frame(box);
    const before = [...t.lines];
    const { length } = t.back;
    s.frame({ ...box, over: ['/new', '/resume'] });
    expect(t.lines).toEqual([...before.slice(0, 6), '/new', '/resume', '[box]', 'foot']);
    s.frame(box);
    expect(t.lines).toEqual(before);
    expect(t.back).toHaveLength(length);
    Object.assign(t, { columns: 60, rows: 12, lines: new Array(12).fill('left over') });
    s.redraw();
    s.frame(box);
    expect([...t.back, ...t.lines]).toEqual(['width 60', ...Array.from({ length: 12 }, (_, i) => 'row ' + i), '[box]', 'foot']);
    s.end();
    expect(t.lines.slice(-2)).toEqual(['', '']);
    expect(t.lines).not.toContain('[box]');
  });
});

describe('the webllm command', () => {
  it('reads its options', () => {
    expect(parseArgs(['fix', 'the', 'tests'])).toMatchObject({ prompt: 'fix the tests', agentic: true, print: false, resume: null });
    expect(parseArgs(['-p', '--chat', '--think', '-f', 'a.txt', '--file=b.txt', 'why?'])).toMatchObject({ print: true, agentic: false, think: true, files: ['a.txt', 'b.txt'], prompt: 'why?' });
    expect(parseArgs(['--json', '-c', '-C', 'x', '--', '-v'])).toMatchObject({ json: true, print: true, resume: 'last', cwd: 'x', prompt: '-v' });
    expect(parseArgs(['LOGIN'])).toMatchObject({ login: true, prompt: '' });
    expect(parseArgs(['login', 'fails'])).toMatchObject({ prompt: 'login fails' });
    expect(() => parseArgs(['--nope'])).toThrow('--nope');
    expect(() => parseArgs(['-f'])).toThrow('needs a value');
  });
  it('trusts a folder with what is in it, and nothing next to it', () => {
    const at = (...p) => path.join(os.homedir(), ...p);
    expect(inside(at('app'), at('app'))).toBe(true);
    expect(inside(at('app', 'src'), at('app'))).toBe(true);
    expect(inside(at('app2'), at('app'))).toBe(false);
    expect(inside(at(), at('app'))).toBe(false);
  });
  it('finds and sends files', () => {
    const files = ['src/app.js', 'test/app.test.js', 'src/map.js', 'README.md'];
    expect(find(files, 'app', 9)).toEqual(['src/app.js', 'test/app.test.js']);
    expect(find(files, 'src\\m', 9)).toEqual(['src/map.js']);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
    fs.writeFileSync(path.join(dir, 'a b.txt'), 'hi');
    expect(mentioned('look at @"a b.txt" and @none, me@a.b', dir)).toEqual([path.join(dir, 'a b.txt')]);
    expect(readFiles([path.join(dir, 'a b.txt')])).toEqual([{ name: 'a b.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }]);
    expect(() => readFiles([path.join(dir, 'gone')])).toThrow('no file');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it.runIf(process.platform === 'win32')('runs your git, not one that lies in the project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-git-'));
    try {
      // Any other program under that name: it does not know git's options.
      fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(dir, 'git.exe'));
      cp.execFileSync('git', ['init', '-q', dir], { cwd: os.homedir(), windowsHide: true });
      const env = { ...process.env };
      for (const name of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(name)) delete env[name];
      const ask = (before) => cp.execFileSync(process.execPath, ['-e', before + "require(process.argv[1] + '/commands.js').diff(process.cwd(), { bold: String, green: String, dim: String, red: String, blue: String }).then((r) => console.log(JSON.stringify(r)))", path.join(__dirname, '../cli')], { cwd: dir, env, encoding: 'utf8', windowsHide: true });
      expect(JSON.parse(ask("require(process.argv[1] + '/webllm.js');"))).toEqual({ lines: ['New files', '+ git.exe'] });
      expect(JSON.parse(ask(''))).toHaveProperty('note'); // so it does matter
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('tells agents what they need, also from an installed app', () => {
    const guide = fs.readFileSync(path.join(__dirname, '../cli/GUIDE.md'), 'utf8');
    for (const words of ['## For agents and scripts', '## Known issues', '--json', 'Exit codes']) expect(guide).toContain(words);
    expect(parseArgs(['docs']).docs).toBe(true);
    expect(parseArgs(['-p', '-q', 'hi'])).toMatchObject({ print: true, quiet: true, prompt: 'hi' });
    // The app is built from cli/**; no rule may leave the guide out.
    const { files } = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).build;
    expect(files).toContain('cli/**/*');
    expect(files.filter((f) => /^!.*\.md/.test(f))).toEqual([]);
  });
  it('ships with the app, and its launcher finds the app’s program', () => {
    const root = path.join(__dirname, '..');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).build.files).toContain('cli/**/*');
    const cmd = fs.readFileSync(path.join(root, 'cli/bin/webllm.cmd'), 'utf8');
    // <install>\resources\app\cli\bin -> <install>\WebLLM.exe
    expect(path.win32.join('C:\\W\\resources\\app\\cli\\bin', /%~dp0(\S+WebLLM\.exe)/.exec(cmd)[1])).toBe('C:\\W\\WebLLM.exe');
  });
  // In a key of its own: the PATH of whoever runs the tests is not touched.
  it.runIf(process.platform === 'win32')('goes on the PATH once, and off it, leaving the rest as it is', () => {
    const key = 'Software\\WebLLM-test-' + process.pid;
    const ps = (command) => cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { encoding: 'utf8', windowsHide: true }).trim();
    const script = path.join(__dirname, '../cli/path.ps1').replace(/'/g, "''");
    const bin = path.join(__dirname, '../cli/bin');
    const read = "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('" + key + "'); '' + $k.GetValueKind('Path') + '|' + $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')";
    try {
      const out = ps([
        "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('" + key + "'); $k.SetValue('Path', '%USERPROFILE%\\bin;;C:\\A b;', 'ExpandString')",
        "& '" + script + "' -Key '" + key + "'", "& '" + script + "' -Key '" + key + "'", read,
        "& '" + script + "' -Remove -Key '" + key + "'", read,
        "$k.Close(); $w = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('" + key + "', $true); $w.DeleteValue('Path')",
        "& '" + script + "' -Key '" + key + "'", read].join('\n'));
      expect(out.split(/\r?\n/)).toEqual([
        'ExpandString|%USERPROFILE%\\bin;;C:\\A b;' + bin,
        'ExpandString|%USERPROFILE%\\bin;;C:\\A b',
        'ExpandString|' + bin]);
    } finally {
      ps("[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree('" + key + "', $false)");
    }
  });
  it('has a pipe for each user and for a copy run from source', () => {
    const one = pipePath({ packaged: true, home: 'C:\\homes\\a', platform: 'win32' });
    expect(one).toMatch(/^\\\\\.\\pipe\\webllm-[0-9a-f]{12}$/);
    expect(pipePath({ packaged: true, home: 'c:\\homes\\A', platform: 'win32' })).toBe(one);
    expect(pipePath({ packaged: false, home: 'C:\\homes\\a', platform: 'win32' })).not.toBe(one);
    expect(pipePath({ packaged: true, home: 'C:\\homes\\b', platform: 'win32' })).not.toBe(one);
  });
});

// The app's side, over a real pipe, with a bridge and a DeepSeek page that
// do what the test says.
describe('the app’s side of the command', () => {
  const open = [];
  afterEach(() => { open.splice(0).forEach((fn) => fn()); });
  let seq = 0;

  async function setup({ page = {}, allowAny = true, window = false, chats = [] } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
    const chatsFile = path.join(dir, 'chats.json');
    fs.writeFileSync(chatsFile, JSON.stringify(chats));
    const log = { requests: [], sent: [], popups: [], closedPopups: 0, closed: [], idle: 0, restarts: 0, opened: [] };
    const bridge = new EventEmitter();
    bridge.status = { state: 'offline' };
    bridge.hello = null;
    const pages = new Map();
    const tab = { tabId: 7, key: '3:7', browser: 'WebLLM', connected: true, ready: true, needs: '', busy: false, working: false, queued: null, title: 'Fix add', url: 'https://chat.deepseek.com/', switches: [], usage: null, ...page.tab };
    const say = (msg) => bridge.emit('message', msg);
    const tabs = () => say({ type: 'tabs', tabs: [{ ...tab }] });
    const update = (messages, reset) => say({ type: 'chat.update', key: tab.key, messages, reset });
    const up = () => {
      bridge.status = { state: 'online' };
      bridge.hello = { allowAnyCommand: allowAny, tabs: [], extensions: [], apps: [] };
      bridge.emit('status', bridge.status);
    };
    bridge.send = (msg) => {
      log.sent.push(msg);
      if (msg.type === 'session.create') setTimeout(() => say({ type: 'session.created', reqId: msg.reqId, session: { id: 's1', cwd: msg.cwd } }), 1);
      if (msg.type === 'sandbox.set') setTimeout(() => say({ type: 'sandbox', reqId: msg.reqId }), 1);
      if (msg.type === 'pair.start') setTimeout(() => { say({ type: 'extensions', extensions: [{ clientId: 3, browser: 'WebLLM' }] }); tabs(); }, 5);
      return true;
    };
    bridge.request = async (msg) => {
      log.requests.push([msg.action, msg.payload]);
      return (page.on && await page.on(msg.action, msg.payload)) || { ok: true };
    };
    const appBrowser = {
      start: async () => ({ ok: true }),
      open: async (site, url, opts) => { log.opened.push([site, url, opts]); pages.set(7, { tabId: 7, site, url: url || 'https://chat.deepseek.com/', needs: page.needs || '', popup: false }); return { ok: true, tabId: 7 }; },
      list: () => [...pages.values()],
      popup: (id, title, onClosed) => { log.popups.push(title); pages.get(id).popup = true; log.shut = () => { pages.get(id).popup = false; onClosed(); }; return { ok: true }; },
      closePopup: (id) => { log.closedPopups++; pages.get(id).popup = false; },
      close: (id) => { log.closed.push(id); pages.delete(id); }
    };
    const pipe = pipePath({ home: 'test' + process.pid + '-' + (seq++) + '-' + Math.random() });
    const service = createCliService({
      appBrowser, getBridge: () => bridge, version: '1', pipe, hasWindow: () => window,
      startBridge: async () => { log.started = true; setTimeout(up, 5); return { ok: true }; },
      restartBridge: async () => { log.restarts++; bridge.status = { state: 'offline' }; allowAny = true; setTimeout(up, 150); return { ok: true }; },
      sandbox: () => ({ enabled: false, defaultRoot: 'D:\\w' }), chatsFile: () => chatsFile, onIdle: () => { log.idle++; },
      times: { tick: 10, settle: 60, command: 400, need: 30, needOver: 30, answer: 500, problem: 100, idle: 40, open: 1500, online: 50 }
    });
    const server = service.start();
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    open.push(() => { service.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    const client = async () => {
      const got = [];
      const socket = net.connect(pipe);
      await new Promise((r) => socket.once('connect', r));
      readMessages(socket, (m) => got.push(m));
      open.push(() => socket.destroy());
      const until = async (type, ms = 3000) => {
        for (const end = Date.now() + ms; Date.now() < end;) { const m = got.find((x) => (typeof type === 'function' ? type(x) : x.type === type)); if (m) return m; await new Promise((r) => setTimeout(r, 5)); }
        throw new Error('no ' + type + ' in ' + JSON.stringify(got));
      };
      return { got, until, socket, send: (m) => writeMessage(socket, m) };
    };
    return { log, tab, tabs, update, say, up, pages, service, client, chatsFile, dir };
  }

  it('starts the bridge, opens a chat in the folder with commands allowed, and answers', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'hello' });
    expect(await c.until('hello')).toMatchObject({ version: '1', sandbox: false });
    c.send({ type: 'open', cwd: t.dir, think: true });
    await c.until('opened');
    expect(t.log.started).toBe(true);
    expect(t.log.opened).toEqual([['deepseek', undefined, { own: true }]]);
    // A bridge started without the window gets the sandbox as you left it.
    expect(t.log.sent.find((m) => m.type === 'sandbox.set')).toMatchObject({ enabled: false, defaultRoot: 'D:\\w' });
    expect(t.log.requests).toEqual([
      ['prefs', { resultsAsText: true }],
      ['session', { sessionId: 's1', session: { id: 's1', cwd: t.dir }, workspace: t.dir }],
      ['switch', { id: 'deepthink', on: true }],
      ['agentic', { on: true }]
    ]);
    c.send({ type: 'send', text: 'fix it' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.log.requests.at(-1)).toEqual(['send', { text: 'fix it', files: [], wait: true, brief: true }]);

    // An answer with a command is not the end: the command runs, then the last answer.
    t.update([{ id: 'u0', role: 'user', markdown: 'fix it' }, { id: 'm1', role: 'model', markdown: 'Ok.\n```powershell\nnpm test\n```', done: true }]);
    await new Promise((r) => setTimeout(r, 150));
    expect(c.got.some((m) => m.type === 'done')).toBe(false);
    const term = (event) => t.say({ type: 'term', key: '3:7', event: { reqId: 'r', ...event } });
    term({ type: 'run.started', command: 'npm test' });
    term({ type: 'output', data: 'fail' });
    term({ type: 'result', exitCode: 1, status: 'failed' });
    t.update([{ id: 'u2', role: 'user', markdown: 'LLM2Shell result' }, { id: 'm3', role: 'model', markdown: 'Fixed.', done: true }]);
    expect(await c.until('done')).toMatchObject({ ok: true, text: 'Fixed.', commands: 1 });
    expect(c.got.filter((m) => m.type === 'reply').map((m) => m.id)).toEqual(['m1', 'm3']);
    expect(await c.until('ran')).toMatchObject({ exitCode: 1 });

    // The terminal closes: its page, session and the app's idle time end with it.
    c.socket.destroy();
    await new Promise((r) => setTimeout(r, 120));
    expect(t.log.closed).toEqual([7]);
    expect(t.log.sent.at(-1)).toMatchObject({ type: 'session.kill', sessionId: 's1' });
    expect(t.log.idle).toBe(1);
  });

  it('opens a small window when the page needs you, and goes on after it', async () => {
    const t = await setup({ page: { needs: 'signin', tab: { ready: false } } });
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    expect(await c.until((m) => m.type === 'need' && m.need)).toMatchObject({ need: 'signin', title: 'Sign in to DeepSeek' });
    expect(t.log.popups).toEqual(['Sign in to DeepSeek']);
    await new Promise((r) => setTimeout(r, 200));
    expect(c.got.some((m) => m.type === 'opened' || m.type === 'error')).toBe(false);
    t.pages.get(7).needs = '';
    t.tab.ready = true;
    t.tabs();
    await c.until('opened');
    await c.until((m) => m.type === 'need' && !m.need);
    expect(t.log.closedPopups).toBe(1);

    // A human check in the middle of a task: asked again, and the task waits.
    c.send({ type: 'send', text: 'go' });
    await new Promise((r) => setTimeout(r, 30));
    t.tab.needs = 'human';
    t.tabs();
    await c.until((m) => m.type === 'need' && m.need === 'human');
    await new Promise((r) => setTimeout(r, 700)); // longer than an answer may take
    expect(c.got.some((m) => m.type === 'done')).toBe(false);
    // You close the window instead: the task ends and says how to go on.
    t.log.shut();
    expect(await c.until('done')).toMatchObject({ ok: false, code: 'need' });
    // /login opens it again.
    c.send({ type: 'login' });
    await new Promise((r) => setTimeout(r, 100));
    expect(t.log.popups).toEqual(['Sign in to DeepSeek', 'Confirm you are human', 'Confirm you are human']);
  });

  it('signs in with webllm login, or says at once that you are', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'login' });
    await c.until('signedin');
    expect(t.log.popups).toEqual([]);
    expect(t.log.requests).toEqual([]);
  });

  it('ends a turn on an error of the page, on no answer, and when you stop it', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir, agentic: false });
    await c.until('opened');
    expect(t.log.sent.some((m) => m.type === 'session.create')).toBe(false);
    const turn = async (after) => { c.got.length = 0; c.send({ type: 'send', text: 'go' }); await new Promise((r) => setTimeout(r, 30)); after(); return c.until('done'); };
    expect(await turn(() => { t.tab.problem = 'DeepSeek shows: "Server busy"'; t.tabs(); })).toMatchObject({ ok: false, message: 'DeepSeek shows: "Server busy"' });
    t.tab.problem = '';
    t.tabs();
    expect(await turn(() => {})).toMatchObject({ ok: false, message: 'DeepSeek has not answered.' });
    t.tab.busy = true;
    t.tabs();
    expect(await turn(() => c.send({ type: 'stop' }))).toMatchObject({ ok: false, stopped: true });
    expect(t.log.requests.at(-1)[0]).toBe('stop');
  });

  it('queues a message while it works, and lets you decide about a held command', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    c.send({ type: 'send', text: 'clean up' });
    await new Promise((r) => setTimeout(r, 30));
    c.send({ type: 'send', text: 'and more' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.log.requests.at(-1)).toEqual(['queue', { text: 'and more', files: [] }]);
    t.update([{ id: 'm1', role: 'model', markdown: '```powershell\nRemove-Item C:\\Windows\\x\n```', done: true }]);
    t.say({ type: 'notice', key: '3:7', level: 'warn', text: 'WebLLM held a command for you: it would delete Windows files. Nothing ran. Reading is fine.' });
    expect(await c.until('held')).toMatchObject({ reason: 'delete Windows files', command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' });
    await c.until('done');
    c.send({ type: 'run', command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.log.requests.at(-1)).toEqual(['run', { command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' }]);
  });

  it('remembers its chats by folder, and goes back to one', async () => {
    const url = 'https://chat.deepseek.com/a/chat/s/abc';
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir, resume: 'last' });
    expect(await c.until('error')).toMatchObject({ message: 'There is no earlier chat in this folder.' });
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    t.tab.url = url;
    t.tabs();
    await new Promise((r) => setTimeout(r, 30));
    c.send({ type: 'chats', cwd: t.dir.toUpperCase() });
    expect((await c.until('chats')).chats).toMatchObject([{ url, title: 'Fix add', agentic: true }]);
    // Not twice at once: both would run its commands.
    t.pages.get(7).url = url;
    const second = await t.client();
    second.send({ type: 'open', cwd: t.dir, resume: 'last' });
    expect(await second.until('error')).toMatchObject({ message: 'That chat is open in another terminal.' });
  });

  it('waits for an earlier chat to load, sends only your words into it, and says when it is gone', async () => {
    const url = 'https://chat.deepseek.com/a/chat/s/abc';
    const old = [{ id: 'u0', role: 'user', markdown: 'before' }, { id: 'm1', role: 'model', markdown: 'Old answer.', done: true }];
    let there = true;
    const page = { on: async (action) => { if (action === 'history' && there) setTimeout(() => t.update(old, true), 5); } };
    const t = await setup({ page });
    fs.writeFileSync(t.chatsFile, JSON.stringify([{ url, title: 'Old', cwd: t.dir, agentic: true, at: 1 }]));
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir, resume: 'last' });
    expect(await c.until('opened')).toMatchObject({ title: 'Old', history: [{ role: 'user', markdown: 'before' }, { role: 'model', markdown: 'Old answer.' }] });
    expect(t.log.opened[0][1]).toBe(url);
    c.send({ type: 'send', text: 'and now?' });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.log.requests.at(-1)[1]).toMatchObject({ text: 'and now?', brief: false });
    // The old answer is not taken for the new one.
    expect(c.got.some((m) => m.type === 'done' || m.type === 'reply')).toBe(false);
    t.update([{ id: 'u2', role: 'user', markdown: 'and now?' }, { id: 'm3', role: 'model', markdown: 'New.', done: true }]);
    expect(await c.until('done')).toMatchObject({ ok: true, text: 'New.' });
    there = false;
    c.send({ type: 'open', cwd: t.dir, resume: url });
    expect((await c.until('error')).message).toMatch('did not load that chat');
  });

  it('points DeepSeek to the project’s notes, also in a chat that starts to run commands later', async () => {
    const url = 'https://chat.deepseek.com/a/chat/s/abc';
    const page = { on: async (action) => { if (action === 'history') setTimeout(() => t.update([{ id: 'u0', role: 'user', markdown: 'hi' }, { id: 'm1', role: 'model', markdown: 'Hi.', done: true }], true), 5); } };
    const t = await setup({ page });
    fs.writeFileSync(path.join(t.dir, 'AGENTS.md'), '# Notes');
    fs.writeFileSync(t.chatsFile, JSON.stringify([{ url, title: 'Bad title', task: 'my words', cwd: t.dir, agentic: false, at: 1 }]));
    const sent = () => t.log.requests.filter((r) => r[0] === 'send').at(-1)[1];
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir, resume: 'last' });
    expect(await c.until('opened')).toMatchObject({ agentic: false, task: 'my words' });
    // As /mode does it: the same chat again, on the same connection.
    c.send({ type: 'open', cwd: t.dir, resume: url, agentic: true, mode: true });
    await c.until((m) => m.type === 'opened' && m.agentic);
    c.send({ type: 'send', text: 'go' });
    await new Promise((r) => setTimeout(r, 100));
    expect(sent()).toMatchObject({ brief: true });
    expect(sent().text).toMatch(/^go\n\n\(WebLLM: read AGENTS\.md in this folder first/);
  });

  it('restarts a bridge without Agentic mode, but not while another chat works', async () => {
    const t = await setup({ allowAny: false });
    t.up();
    t.say({ type: 'tabs', tabs: [{ tabId: 1, key: '9:1', browser: 'Chrome', busy: true }] });
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    expect((await c.until('error')).message).toMatch('Another chat in WebLLM is working');
    t.say({ type: 'tabs', tabs: [] });
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    expect(t.log.restarts).toBe(1);
  });
});
