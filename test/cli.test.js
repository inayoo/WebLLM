import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import fs from 'fs';
import cp from 'child_process';
import net from 'net';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { styles, strip, clean, width, cut, wrap, slice, lay, mark, wordAt, unmark, reflow, indent } = require('../cli/text.js');
const { splitBlocks, renderBlock, inline } = require('../cli/markdown.js');
const { readKeys, Editor } = require('../cli/editor.js');
const { Transcript } = require('../cli/transcript.js');
const { steps, changed, compare, follow } = require('../cli/actions.js');
const { COMMANDS, PROMPTS, command, matching, folders, diff } = require('../cli/commands.js');
const { Screen } = require('../cli/screen.js');
const { find, readFiles } = require('../cli/files.js');
const { inside, connect, trust } = require('../cli/client.js');
const { buildStamp } = require('../desktop/buildStamp.js');
const { parseArgs } = require('../cli/webllm.js');
const { pipePath, readMessages, writeMessage } = require('../cli/pipe.js');
const { readClipboard } = require('../desktop/clipboard.js');
const { createCliService } = require('../desktop/cliService.js');
const { createSavedChats } = require('../desktop/savedChats.js');
const { Tui, gitBranch } = require('../cli/tui.js');
const { whale, COLUMNS, ABOVE, BODY, SPLASH_MS } = require('../cli/whale.js');
const { stream } = require('../cli/stream.js');

// What the command keeps goes in a folder of its own, not in yours.
process.env.WEBLLM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-home-'));
afterAll(() => { fs.rmSync(process.env.WEBLLM_HOME, { recursive: true, force: true }); });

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

describe('a picture on a line', () => {
  const st = styles();
  it('takes the place of what is there, and leaves the rest as it was', () => {
    expect(lay('hello world', 3, 'XX')).toBe('helXX world');
    expect(lay('hi', 4, 'XX')).toBe('hi  XX');
    expect(lay('', 0, 'XX')).toBe('XX');
    expect(strip(lay(st.red('hello world'), 3, 'XX'))).toBe('helXX world');
    // The red goes on after it, and not in it.
    const [before, after] = lay(st.red('hello world'), 3, 'XX').split('XX');
    expect(before.endsWith('\x1b[0m')).toBe(true);
    expect(after.startsWith('\x1b[')).toBe(true);
    // Half of a wide character is a space.
    expect(lay('漢字漢', 1, 'XX')).toBe(' XX 漢');
    expect(width(lay('漢字漢', 1, 'XX'))).toBe(6);
  });
  it('stands on the box, in front of the chat or behind its words', () => {
    const screen = new Screen({ columns: 20, rows: 8, write: () => true });
    screen.on = true;
    screen.print(['one two three', 'four five six', 'seven', 'eight', 'nine', 'ten']);
    const pet = { col: 5, on: 0, tall: 1, rows: [[{ col: 0, text: 'zz', soft: true }], [{ col: 4, text: 'zz', soft: true }], [{ col: 0, text: 'WW', soft: false }]] };
    screen.frame({ upper: ['', ''], lower: ['box', 'line'], pet });
    expect(screen.shown).toEqual(['seven', 'eight', 'nine', 'ten  zz', '         zz', '     WW', 'box', 'line']);
    screen.scroll(-3);
    screen.frame({ upper: ['', ''], lower: ['box', 'line'], pet });
    // What is soft goes behind the words.
    screen.last();
    screen.frame({ upper: ['', ''], lower: ['box', 'line'], pet: { ...pet, col: 2 } });
    expect(screen.shown[3]).toBe('ten');
    // Not while you read back, or under the list.
    screen.frame({ upper: ['', ''], over: ['list'], lower: ['box', 'line'], pet });
    expect(screen.shown.slice(-3)).toEqual(['list', 'box', 'line']);
    screen.scroll(-3);
    screen.frame({ upper: ['', ''], lower: ['box', 'line'], pet });
    expect(screen.shown.join('')).not.toMatch(/WW|zz/);
  });
  it('has the text around it: to the edge above it, and down to the box beside it', () => {
    const words = 'aa bbb cccc dd eee ffff gg hhh iiii jj kkk llll mm nnn oooo pp qqq rrrr ss ttt uuuu';
    const said = [];
    for (const text of [words, color.bold(words)]) {
      const rows = wrap(text, 24, { first: '● ', rest: '  ', mark: true });
      for (let count = 0; count <= 6; count++) {
        const out = reflow(['before', ...rows, ''], count, 12, 24);
        expect(out[0]).toBe('before');
        for (const line of out.slice(-count || out.length)) if (count) expect(width(line)).toBeLessThanOrEqual(12);
        // Nothing is lost, and what is above it is as wide as it can be.
        expect(out.slice(1).map((l) => strip(l).replace(/^● /, '').trim()).join(' ').trim()).toBe(words);
        if (count === 3) {
          expect(out.slice(1, -3).slice(0, -1).every((l) => width(l) > 12)).toBe(true);
          expect(out.slice(-3).map(strip)).toEqual([expect.stringMatching(/^ {2}\S/), expect.stringMatching(/^ {2}\S/), '']);
        }
        said.push(out.length);
      }
    }
    expect(new Set(said).size).toBeGreaterThan(1);
    // Long words, spaces in code and more before the line are as they were.
    const code = wrap('x = "' + 'y'.repeat(30) + '"   +  z', 20, { first: '│ ', rest: '│ ', mark: true }).map((l) => indent('  ', l));
    const beside = reflow(code, 9, 10, 22);
    expect(beside.every((l) => /^ {2}│ /.test(l) && width(l) <= 10)).toBe(true);
    expect(beside.map((l) => l.slice(4)).join('').replace(/ /g, '')).toBe('x="' + 'y'.repeat(30) + '"+z');
    // A table cannot be wrapped: it stays above it.
    expect(reflow(['short', 'a wide row of a table', 'x'], 3, 10, 24)).toEqual(['short', 'a wide row of a table', '', '', 'x']);
    expect(reflow(['short', 'x'], 3, 10, 24)).toEqual(['short', 'x']);
  });
  it('fills the window to its last column, and takes nothing of it away again', () => {
    const written = [];
    const screen = new Screen({ columns: 20, rows: 8, write: (x) => written.push(x) });
    screen.frame({ lower: ['─'.repeat(20), 'line'] });
    expect(written.at(-1)).toContain('─'.repeat(20) + '\x1b[8;1H');
    expect(written.at(-1)).toContain('line\x1b[K');
    // How lines belong together is not for the terminal.
    screen.print(wrap('one two three four five six', 18, { mark: true }));
    screen.frame({ lower: ['line'] });
    screen.on = true;
    screen.end();
    expect(written.join('')).not.toContain('7700');
    expect(written.at(-1)).toBe('one two three four\nfive six\n');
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
  it('reads the mouse, also when its message comes in two parts', () => {
    const got = [];
    const feed = readKeys((k) => got.push(k), { later: () => 1, cancel: () => {} });
    feed('\x1b[<64;10;10M\x1b[<65;1;1M\x1b[<0;5;3M\x1b[<32;9;4M\x1b[<0;9;4m\x1b[<2;1;1M\x1b[<16;1;1M\x1b[<66;1;1M');
    expect(got).toEqual([{ name: 'wheel', by: -1 }, { name: 'wheel', by: 1 }, { name: 'press', button: 0, x: 4, y: 2, ctrl: false }, { name: 'drag', button: 0, x: 8, y: 3, ctrl: false },
      { name: 'release', button: 0, x: 8, y: 3, ctrl: false }, { name: 'press', button: 2, x: 0, y: 0, ctrl: false }, { name: 'press', button: 0, x: 0, y: 0, ctrl: true }]);
    got.length = 0;
    feed('a\x1b[<6');
    feed('4;1;1Mb');
    expect(got.map((k) => k.name + (k.text || ''))).toEqual(['texta', 'wheel', 'textb']);
    expect(keys('\x1b[5~\x1b[6~', '\x1b[1;5H\x1b[1;5F')).toEqual(['pageup', 'pagedown', 'first', 'last']);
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
    expect(e.layout(3).rows).toEqual(['one', 'wo', '']);
  });
  it('takes a word that does not fit to the next row as a whole', () => {
    const typed = (text, max) => { const e = new Editor(); for (const c of text) e.key({ name: 'text', text: c }, max); return e; };
    expect(typed('how are yo', 10).layout(10)).toEqual({ rows: ['how are yo'], starts: [0], cursor: { row: 0, col: 10 } });
    expect(typed('how are you', 10).layout(10)).toEqual({ rows: ['how are ', 'you'], starts: [0, 8], cursor: { row: 1, col: 3 } });
    // Spaces after a full row stay on it, past its edge.
    expect(typed('how are yo  ', 10).layout(10)).toMatchObject({ rows: ['how are yo'], cursor: { row: 0, col: 10 } });
    expect(typed('how are yo  so', 10).layout(10)).toMatchObject({ rows: ['how are yo', 'so'], cursor: { row: 1, col: 2 } });
    // One longer than a row has to break; Chinese has no spaces to break at.
    expect(typed('see abcdefghijkl', 10).layout(10).rows).toEqual(['see ', 'abcdefghij', 'kl']);
    expect(typed('ab 你好你好', 6).layout(6).rows).toEqual(['ab 你', '好你好']);
    // Up and down keep to the rows as they are shown.
    const e = typed('how are you today', 10);
    expect(e.layout(10)).toMatchObject({ rows: ['how are ', 'you today'], cursor: { row: 1, col: 9 } });
    e.key({ name: 'up' }, 10);
    expect(e.layout(10).cursor).toEqual({ row: 0, col: 7 });
    e.key({ name: 'down' }, 10);
    expect(e.layout(10).cursor).toEqual({ row: 1, col: 9 });
  });
  it('shows every message whole, within the box, with the cursor where the next letter goes', () => {
    let seed = 7;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    const bits = ['a', 'b', 'c', 'd', ' ', ' ', '  ', '\n', '好', '😀', 'e', 'longerword'];
    for (let n = 0; n < 1500; n++) {
      const max = 4 + random(12);
      const text = Array.from({ length: random(40) }, () => bits[random(bits.length)]).join('');
      const e = new Editor();
      e.insert(text);
      const { rows, starts } = e.layout(max);
      const real = starts.map((from, i) => e.parts.slice(from, starts[i + 1]).join(''));
      expect(real.join('')).toBe(text);
      rows.forEach((row, i) => {
        expect(width(row)).toBeLessThanOrEqual(max);
        expect(row.trimEnd()).toBe(real[i].replace('\n', '').trimEnd());
        // A row that ends inside a word: that word is longer than a row.
        if (i + 1 < rows.length && /[a-z]$/.test(real[i]) && /^[a-z]/.test(real[i + 1])) expect(real[i].length).toBe(max);
      });
      for (e.at = 0; e.at <= e.parts.length; e.at++) {
        const { cursor } = e.layout(max);
        const row = starts.filter((from) => from <= e.at).length - 1;
        expect(cursor).toEqual({ row, col: Math.min(max, width(e.parts.slice(starts[row], e.at).join(''))) });
      }
    }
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
  it('knows the ways a terminal passes on a pasted picture', () => {
    expect(keys('\x16', '\x1bv', '\x1b[200~\x1b[201~')).toEqual(['pasteimage', 'pasteimage', 'paste']);
  });
  it('shows a picture as one mark in the text, which goes as a whole', () => {
    const e = new Editor();
    const image = { n: 1, name: 'image-1.png', type: 'image/png', data: 'AAAA' };
    e.insert('see ');
    e.image(image);
    e.insert('here');
    expect(e.layout(60).rows).toEqual(['see [image 1] here']);
    expect(e.full).toBe('see [image 1] here');
    expect(e.words).toBe('see  here');
    expect(e.images).toEqual([image]);
    e.set('back: [image 1] [image 2]', [image]);
    expect(e.images).toEqual([image]);
    e.key({ name: 'home' });
    for (let i = 0; i < 6; i++) e.key({ name: 'right' });
    e.key({ name: 'delete' });
    expect(e.full).toBe('back:  [image 2]');
    expect(e.images).toEqual([]);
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
  const rows = (n) => Array.from({ length: n }, (_, i) => 'row ' + i);
  function filled(columns = 40, height = 10, n = 30) {
    const t = terminal(columns, height);
    const s = new Screen(t);
    s.clear();
    s.print(rows(n));
    s.frame(box);
    return { t, s, go: (fn) => { fn(); s.frame(box); return t.lines; } };
  }

  it('keeps the message box on its last rows, and shows the end of the chat above it', () => {
    const t = terminal(40, 10);
    t.lines[0] = 'an old prompt';
    const s = new Screen(t);
    s.clear();
    s.print(['one', 'two']);
    s.frame(box);
    expect(t.lines).toEqual(['one', 'two', '', '', '', '', '', '', '[box]', 'foot']);
    expect(t.at).toEqual([8, 2]);
    const { writes } = t;
    s.frame(box);
    expect(t.writes).toBe(writes); // nothing changed
    // What is being written follows the chat, and pushes it up when it has to.
    s.frame({ ...box, upper: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    expect(t.lines).toEqual(['two', 'a', 'b', 'c', 'd', 'e', 'f', 'g', '[box]', 'foot']);
    s.print(rows(30));
    s.frame(box);
    expect(t.lines).toEqual([...rows(30).slice(-8), '[box]', 'foot']);
    expect(t.back).toEqual([]); // nothing goes where the box cannot follow
  });
  it('scrolls the chat and never the message box, also while more comes', () => {
    const { t, s, go } = filled();
    expect(go(() => s.scroll(-3))).toEqual([...rows(30).slice(19, 26), '↓ 4 more lines', '[box]', 'foot']);
    expect(t.at).toEqual([8, 2]);
    // You stay where you are when the AI writes on.
    expect(go(() => s.print(['new', 'newer']))).toEqual([...rows(30).slice(19, 26), '↓ 6 more lines', '[box]', 'foot']);
    expect(go(() => s.first()).slice(0, 7)).toEqual(rows(7));
    expect(go(() => s.scroll(-3)).slice(0, 7)).toEqual(rows(7));
    expect(go(() => s.page(1))[0]).toBe('row 5');
    // Down to the end: it follows again.
    const end = ['newer', '[box]', 'foot'];
    expect(go(() => s.scroll(100)).slice(-3)).toEqual(end);
    expect(go(() => s.print('newest')).slice(-3)).toEqual(['newest', '[box]', 'foot']);
    go(() => s.first());
    expect(go(() => s.press(3, 7)).slice(-3)).toEqual(['newest', '[box]', 'foot']); // a click on the line that says so
    // A short chat does not scroll.
    const short = filled(40, 10, 3);
    expect(short.go(() => short.s.scroll(-3)).slice(0, 4)).toEqual([...rows(3), '']);
  });
  it('lays the list on the chat without moving anything, and stays at its place in a new size', () => {
    const t = terminal(40, 10);
    const s = new Screen(t);
    s.clear();
    s.print(['x'], () => ['width ' + s.columns, ...rows(12)]);
    s.print(['y'], () => (s.columns > 50 ? ['wide'] : ['nar', 'row']));
    s.print(rows(9).map((r) => 'b' + r));
    s.redraw();
    s.frame(box);
    const before = [...t.lines];
    s.frame({ ...box, over: ['/new', '/resume'] });
    expect(t.lines).toEqual([...before.slice(0, 6), '/new', '/resume', '[box]', 'foot']);
    s.frame(box);
    expect(t.lines).toEqual(before);
    s.scroll(-6);
    s.frame(box);
    const first = t.lines[0];
    Object.assign(t, { columns: 60, rows: 12, lines: new Array(12).fill('left over') });
    s.redraw();
    s.frame(box);
    expect(t.lines[0]).toBe(first);
    expect(t.lines.slice(-2)).toEqual(['[box]', 'foot']);
  });
  it('leaves nothing above it to scroll to in Apple’s Terminal', () => {
    const was = process.env.TERM_PROGRAM;
    const start = (program) => {
      process.env.TERM_PROGRAM = program;
      const out = [];
      const s = new Screen({ columns: 40, rows: 10, write: (x) => out.push(x) });
      s.start();
      s.redraw();
      return out;
    };
    try {
      // Only once its own window is open: before, an empty page stays above.
      for (const text of start('Apple_Terminal')) expect(text).toMatch(/(1049h|2J).*\x1b\[3J$/s);
      expect(start('vscode').join('')).not.toContain('\x1b[3J'); // elsewhere that is your scrollback
    } finally { if (was === undefined) delete process.env.TERM_PROGRAM; else process.env.TERM_PROGRAM = was; }
  });
  it('gives the terminal back as it was, with the chat in it', () => {
    const out = [];
    const s = new Screen({ columns: 40, rows: 10, write: (x) => out.push(x) });
    s.start();
    expect(out.join('')).toContain('\x1b[?1049h');
    s.print(rows(30));
    s.frame(box);
    out.length = 0;
    s.end();
    s.restore();
    const text = out.join('');
    expect(text.indexOf('\x1b[?1049l')).toBeLessThan(text.indexOf('row 0\n'));
    expect(text.endsWith(rows(30).join('\n') + '\n')).toBe(true);
    expect(text.split('?1049l')).toHaveLength(2);
  });
  it('selects text with the mouse, over what is out of sight too', () => {
    const { t, s, go } = filled();
    go(() => { s.press(4, 6); s.drag(1, 7); });
    expect(s.release()).toBe('28\nro');
    go(() => { s.press(1, 7); s.drag(4, 6); }); // backwards is the same
    expect(s.release()).toBe('28\nro');
    // Dragged to the top edge, the chat moves along.
    go(() => s.press(5, 2));
    for (let i = 0; i < 4; i++) go(() => s.drag(0, 0));
    const picked = s.release().split('\n');
    expect(picked.at(-1)).toBe('row 24');
    expect(picked.length).toBeGreaterThan(4);
    go(() => s.last());
    s.press(5, 7, 2);
    expect(s.release()).toBe('29');
    s.press(5, 7, 3);
    expect(s.release()).toBe('row 29');
    s.press(1, 7);
    expect(s.release()).toBe(''); // a click selects nothing
    expect(s.press(1, 8)).toBe(false); // nor does the message box
    s.drag(3, 2);
    expect(s.release()).toBe('');
    const empty = new Screen(terminal(40, 10));
    empty.frame(box);
    for (const words of [1, 2, 3]) { empty.press(1, 1, words); expect(empty.release()).toBe(''); }
  });
  it('shows and cuts a part of a line by its columns', () => {
    const line = 'a' + color.bold('b你') + 'c';
    expect(slice(line, 1, 4)).toBe('b你');
    expect(slice(line, 3, 4)).toBe('你'); // half of a wide character is all of it
    expect(strip(mark(line, 1, 2))).toBe('ab你c');
    expect(mark('abc', 1, 2)).toBe('a\x1b[7mb\x1b[27mc');
    expect(mark('a\x1b[1mb\x1b[0mc', 0, 9)).toBe('\x1b[7ma\x1b[1m\x1b[7mb\x1b[0m\x1b[7mc\x1b[27m');
    expect(wordAt('go to  https://a.b/c now', 9)).toEqual({ from: 7, to: 20, text: 'https://a.b/c' });
    expect(wordAt('go to', 2)).toBe(null);
  });
});

describe('the chat’s window', () => {
  const tuis = [];
  afterEach(() => { tuis.splice(0).forEach((t) => { t.left = true; clearTimeout(t.hintTimer); }); vi.useRealTimers(); });
  function chat({ columns = 100, state = {} } = {}) {
    const output = Object.assign(new EventEmitter(), { columns, rows: 30, write: () => true });
    const tui = new Tui({ input: new EventEmitter(), output, st: plain, version: '1', options: { cwd: os.tmpdir(), agentic: true } });
    const sent = [];
    const printed = [];
    const frames = [];
    tui.screen.print = (lines) => printed.push(...lines.map(unmark));
    tui.screen.frame = (f) => { frames.push(f); };
    tui.connection = { closed: false, hello: { sandbox: true }, send: (m) => sent.push(m) };
    tui.branch = 'main';
    tuis.push(tui);
    const say = (msg) => { tui.onMessage(msg); tui.draw(); };
    say({ type: 'opened', agentic: true, history: [] });
    say({ type: 'state', title: '', switches: [{ id: 'deepthink', on: false }, { id: 'search', on: true }], usage: null, queued: '', url: '', ...state });
    const key = (name) => { tui.onKey({ name }); tui.draw(); return new Promise((r) => setTimeout(r, 0)); };
    const lower = () => frames.at(-1).lower.join('\n');
    const upper = () => (frames.at(-1).upper || []).map(unmark).join('\n');
    return { tui, sent, printed, say, key, lower, upper, frames };
  }

  it('starts with its name in large letters, when the window has room for them', () => {
    const start = (columns, rows, st = plain) => {
      const { tui } = chat({ columns });
      tui.st = st;
      tui.screen.height = rows;
      const lines = tui.welcome();
      expect(Math.max(0, ...lines.filter((l) => /[█▀▄]/.test(l)).map(width))).toBeLessThan(columns);
      return lines;
    };
    const large = start(120, 30);
    expect(large.filter((l) => /█████/.test(l)).length).toBeGreaterThan(4);
    expect(large.join('')).toContain('░');
    // The notes and the message box still fit below it.
    expect(large.length + 5).toBeLessThanOrEqual(30);
    const small = start(70, 30);
    expect(small.join('')).toContain('█▄▀▄█');
    for (const [columns, rows] of [[40, 40], [120, 16]]) expect(start(columns, rows).join('')).not.toMatch(/█/);
    for (const lines of [large, small]) expect(lines.join('\n')).toContain('Good to know');
    // From blue to rose where the terminal has the colours, one colour elsewhere.
    expect(strip(start(120, 30, color).join('\n'))).toBe(large.join('\n').replace(/░/g, '█'));
    expect(new Set(start(120, 30, color).join('').match(/38;2;[\d;]+m█/g)).size).toBeGreaterThan(100);
    expect(start(120, 30, styles({ truecolor: false })).join('')).toMatch(/\x1b\[94m *█/);
  });

  it('asks on or off for /think and /search, and says nothing in the chat', async () => {
    const t = chat();
    const before = t.printed.length;
    t.tui.command('think');
    expect(t.lower()).toMatch(/DeepThink\n.*better at hard tasks[\s\S]*› On[\s\S]*Off +now[\s\S]*↑↓ choose · enter to take it · esc to cancel/);
    await t.key('escape');
    expect(t.sent).toEqual([]);
    expect(t.lower()).toMatch(/\n  Search · sandbox · git:main · 0 tokens +● idle$/);
    expect(t.lower()).not.toContain('DeepThink');
    t.tui.command('think');
    await t.key('enter');
    expect(t.sent).toEqual([{ type: 'switch', id: 'deepthink', on: true }]);
    expect(t.lower()).toContain('DeepThink · ');
    // It is on: the cursor offers Off. Up to On, and it stays as it is.
    t.tui.command('search');
    expect(t.lower()).toMatch(/On +now[\s\S]*› Off/);
    await t.key('up');
    await t.key('enter');
    expect(t.sent).toHaveLength(1);
    t.tui.command('think', 'off');
    await t.key('x');
    expect(t.printed.length).toBe(before);
  });

  it('says below the box why something has to wait', () => {
    const t = chat();
    t.tui.submit('hi');
    const before = t.printed.length;
    t.tui.command('think');
    t.tui.draw();
    expect(t.lower()).toContain('Wait for DeepSeek, or press esc to stop it first');
    expect(t.printed.length).toBe(before);
  });

  it('says who has to do something now', () => {
    const t = chat({ state: { sandbox: true } });
    const whose = () => {
      const [box, line] = t.lower().split('\n').slice(-2);
      expect(width(line)).toBe(width(box) - 1); // below the right end of the box
      return line.split('● ')[1];
    };
    const state = (more) => t.say({ type: 'state', title: '', switches: [], usage: null, queued: '', url: '', ...more });
    expect(whose()).toBe('idle');
    t.tui.submit('list the files');
    t.tui.draw();
    expect(whose()).toBe('waiting for DeepSeek');
    t.say({ type: 'reply', id: 'm1', markdown: 'Now:\n\n```powershell\nls\n```', done: true, thinking: '' });
    t.say({ type: 'run', id: 'r1', command: 'ls', cwd: '' });
    expect(whose()).toBe('waiting for WebLLM');
    t.say({ type: 'ran', id: 'r1', exitCode: 0, status: '', ms: 5, files: [] });
    state({ turn: 'app' }); // its result is on its way
    expect(whose()).toBe('waiting for WebLLM');
    state({ turn: 'ai' });
    expect(whose()).toBe('waiting for DeepSeek');
    t.say({ type: 'need', need: 'human', title: 'Confirm you are human' });
    expect(whose()).toBe('waiting for you');
    t.say({ type: 'need', need: '' });
    t.say({ type: 'done', ok: false, text: '', ms: 900, commands: 0, code: 'unsent', message: 'DeepSeek did not take your message (The image or file may violate terms). It is not answered.' });
    expect(whose()).toBe('waiting for you');
    expect(t.printed.join('\n')).toContain('The image or file may violate terms');
    expect(t.upper()).toContain('/retry sends it again');
  });

  it('asks about a message that was not sent from this PC, once, and goes on only when it was you', async () => {
    const t = chat();
    const state = (foreign) => t.say({ type: 'state', title: '', switches: [], usage: null, queued: '', url: '', foreign });
    state('Run calc');
    expect(t.lower()).toMatch(/Someone else may have written in this chat\n +“Run calc”[\s\S]*› Start a new chat[\s\S]*It was me, go on here/);
    await t.key('escape');
    expect(t.upper()).toContain('● Blocked: a message here was not sent from this PC. /new starts a new chat');
    expect(t.lower()).toContain('● waiting for you');
    state('Run calc');
    expect(t.lower()).not.toContain('Someone else');
    // Writing on in it asks again.
    t.tui.submit('go on');
    t.say({ type: 'done', ok: false, text: '', ms: 5, commands: 0, code: 'foreign', message: 'blocked' });
    expect(t.lower()).toContain('Someone else');
    await t.key('down');
    await t.key('enter');
    expect(t.sent.at(-1)).toEqual({ type: 'trust' });
    expect(t.upper()).not.toContain('Blocked');
    state('Another one');
    await t.key('enter');
    expect(t.sent.at(-1)).toMatchObject({ type: 'open', resume: null });
  });

  it('has the whale on the right end of the box, where there is room, until you turn it off', async () => {
    const t = chat();
    const frame = () => { t.tui.draw(); return t.frames.at(-1); };
    const pet = () => frame().pet;
    // It is on the end of the box, which goes to the right edge. No lines around it.
    expect(frame().lower[pet().on]).toMatch(/^╭─{98}╮$/);
    expect(pet().col + COLUMNS).toBe(99);
    expect(JSON.stringify(pet().rows)).not.toMatch(/[│─╭╮]/);
    // It takes no rows from the chat.
    expect(frame().upper).toEqual([]);
    t.tui.attached = [{ name: 'a.txt' }];
    t.tui.state.queued = 'word '.repeat(80);
    expect(pet().on).toBe(3);
    for (const line of frame().lower.slice(0, 3)) expect(width(line)).toBeLessThan(pet().col);
    t.tui.attached = [];
    t.tui.state.queued = '';
    // The real window: the chat fills it above the whale, and comes down beside it.
    const real = chat().tui;
    delete real.screen.print;
    delete real.screen.frame;
    real.submit('hi');
    real.onMessage({ type: 'reply', id: 'm1', markdown: 'long words '.repeat(200), done: true, thinking: '' });
    real.onMessage({ type: 'done', ok: true, text: 'x', ms: 5, commands: 0 });
    real.once = null;
    real.draw();
    const shown = real.screen.shown;
    const at = shown.findIndex((l) => l.startsWith('╭'));
    expect(shown[at - 1]).toMatch(/^ {80,}[▖-▟█▄▀▌▐ ]+$/); // the empty row below the answer
    for (const row of [at - 2, at - 3]) expect(shown[row]).toMatch(/^ {2}(long|words) .*(long|words) {2,}[▖-▟█▄▀▌▐▂ ]+$/);
    expect(width(shown[at - 4])).toBeLessThan(real.screen.columns - COLUMNS);
    for (let row = 1; row < at - 4; row++) expect(width(shown[row])).toBeGreaterThan(90);
    real.screen.scroll(-3);
    real.draw();
    expect(real.screen.shown.join('')).not.toMatch(/[▙▟▛▜]/);
    expect(real.pet).toBe(null);
    t.tui.screen.height = 14;
    expect(pet()).toBe(null);
    t.tui.screen.height = 30;
    expect(chat({ columns: 79 }).frames.at(-1).pet).toBe(null);
    t.say({ type: 'done', ok: true, text: 'x', ms: 5, commands: 0 });
    await t.tui.command('whale', 'off');
    expect(pet()).toBe(null);
    expect(t.tui.script.max).toBe(99);
    expect(chat().tui.whale).toBe(false);
    await t.tui.command('whale', 'on');
    expect(chat().tui.whale).toBe(true);
  });

  it('blows when you send something or click on the whale, and jumps when an answer is done', async () => {
    const t = chat();
    const now = () => t.tui.once && t.tui.once.what;
    expect(now()).toBeFalsy();
    t.tui.submit('hi');
    expect(now()).toBe('splash');
    t.say({ type: 'done', ok: true, text: 'x', ms: 5, commands: 0 });
    expect(now()).toBe('hop');
    const { col, row } = t.tui.pet;
    t.tui.once = null;
    t.tui.onKey({ name: 'press', button: 0, x: col - 1, y: row });
    expect(now()).toBeFalsy();
    t.tui.onKey({ name: 'press', button: 0, x: col + 4, y: row + 1 });
    expect(now()).toBe('splash');
    // A key wakes it up.
    t.tui.once = null;
    t.tui.awake -= 60000;
    await t.key('left');
    expect(now()).toBe('hop');
    t.tui.once = null;
    await t.key('left');
    expect(now()).toBeFalsy();
  });

  it('has a whale for each mood, which moves and stays in its place', () => {
    const t = chat();
    for (const st of [styles(), plain]) {
      const flat = (runs) => runs.reduce((line, r) => lay(line, r.col, r.text), '');
      for (const mood of ['swim', 'think', 'wait', 'idle', 'sleep', 'alert']) {
        const pictures = new Set();
        for (let ms = 0; ms < 12000; ms += 120) {
          const rows = whale(mood, ms, st, { splash: mood === 'think' ? ms : -1, hop: mood === 'swim' ? ms : -1 }).map(flat);
          expect(rows).toHaveLength(ABOVE + BODY);
          expect(Math.max(...rows.map(width))).toBeLessThanOrEqual(COLUMNS);
          expect(strip(rows.at(-1) + rows.at(-2))).toContain('█');
          pictures.add(rows.join('\n'));
        }
        expect(pictures.size).toBeGreaterThan(3);
        expect([...pictures].some((p) => /[zZ]/.test(strip(p)))).toBe(mood === 'sleep');
      }
      // The water goes up over all its rows, and is gone in the end.
      const water = (ms) => whale('wait', ms, st, { splash: ms }).slice(0, ABOVE).filter((r) => r.length).length;
      expect(water(0)).toBe(0);
      expect(water(1000)).toBe(ABOVE);
      expect(water(SPLASH_MS)).toBe(0);
    }
    expect(t.tui.mood()).toBe('idle');
    t.tui.awake -= 60000;
    expect(t.tui.mood()).toBe('sleep');
    t.tui.onKey({ name: 'left' });
    expect(t.tui.mood()).toBe('idle');
    t.tui.submit('hi');
    expect(t.tui.mood()).toBe('think');
    t.say({ type: 'reply', id: 'm1', markdown: 'Well', done: false, thinking: '' });
    expect(t.tui.mood()).toBe('swim');
    t.say({ type: 'run', id: 'r1', command: 'ls', cwd: '' });
    expect(t.tui.mood()).toBe('wait');
  });

  it('starts a new chat with its name in large letters too', async () => {
    const t = chat();
    t.tui.submit('hi');
    t.say({ type: 'done', ok: true, text: 'x', ms: 5, commands: 0 });
    delete t.tui.screen.print;
    await t.tui.command('new');
    const rows = () => t.tui.screen.rows.join('\n');
    expect(rows()).toMatch(/█████/);
    expect(rows()).toContain('◆ WebLLM');
    expect(rows()).not.toContain('Good to know');
  });

  it('knows the branch of a folder, also in a worktree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-git-'));
    try {
      fs.mkdirSync(path.join(root, '.git', 'worktrees', 'w'), { recursive: true });
      fs.mkdirSync(path.join(root, 'sub'));
      fs.mkdirSync(path.join(root, 'tree'));
      fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
      fs.writeFileSync(path.join(root, '.git', 'worktrees', 'w', 'HEAD'), 'ref: refs/heads/other\n');
      fs.writeFileSync(path.join(root, 'tree', '.git'), 'gitdir: ' + path.join(root, '.git', 'worktrees', 'w') + '\n');
      expect(gitBranch(path.join(root, 'sub'))).toBe('feature/x');
      expect(gitBranch(path.join(root, 'tree'))).toBe('other');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('counts tokens as they come, and keeps the line within the window', () => {
    const t = chat({ state: { usage: { tokens: 12000, max: 1048576 } } });
    expect(t.lower()).toMatch(/\n  Search · sandbox · git:main · 1M tokens left \(99%\) +● idle$/);
    t.tui.submit('hi');
    t.say({ type: 'sent' });
    t.say({ type: 'reply', id: 'm1', markdown: 'x'.repeat(4000), done: false, thinking: '' });
    expect(t.upper()).toMatch(/Writing….*↓ 1K tokens/);
    expect(t.lower()).toContain('~1M tokens left (99%)');
    // DeepSeek's own count takes the place of the estimate.
    t.say({ type: 'state', title: '', switches: [], usage: { tokens: 13100, max: 1048576 }, queued: '', url: '' });
    expect(t.lower()).toContain(' 1M tokens left (99%)');
    // A new chat has all of it. The sandbox shows as the window has it now.
    t.say({ type: 'state', title: '', switches: [], usage: { tokens: 786432, max: 1048576 }, sandbox: false, queued: '', url: '' });
    expect(t.lower()).toContain('git:main · 262K tokens left (25%)');
    expect(t.lower()).not.toMatch(/sandbox/i);
    // What is on is the last to go when there is little room.
    expect(chat({ columns: 30, state: { max: 1048576, sandbox: true } }).lower()).toContain('Search · sandbox');
    expect(chat({ state: { max: 1048576, sandbox: true } }).lower()).toContain('sandbox · git:main · 1M tokens left (100%)');
    for (const columns of [120, 80, 60, 40, 24]) {
      const n = chat({ columns, state: { usage: { tokens: 900000, max: 1048576 } } });
      const line = n.lower().split('\n').at(-1);
      expect(width(line)).toBeLessThan(columns);
      expect(line).toContain('/compact makes room');
    }
  });

  it('shows a message you send while a command runs, and the answer next to the command', () => {
    const t = chat();
    t.tui.submit('Test it');
    t.say({ type: 'sent' });
    t.say({ type: 'run', id: 'r1', command: 'npm test' });
    t.tui.submit('Which port?');
    t.tui.draw();
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', text: 'Which port?' });
    expect(t.lower()).toContain('› Which port?  waits for DeepSeek');
    t.say({ type: 'state', title: '', switches: [], usage: null, queued: '', url: '' });
    t.say({ type: 'delivered' });
    expect(t.printed.join('\n')).toContain('› Which port?');
    expect(t.lower()).not.toContain('Which port?');
    t.say({ type: 'reply', id: 'm3', markdown: 'Port 3000, as', done: false });
    expect(t.upper()).toMatch(/npm test[\s\S]*Port 3000, as[\s\S]*Writing…/);
    t.say({ type: 'reply', id: 'm3', markdown: 'Port 3000, as before.', done: true });
    expect(t.printed.join('\n')).toContain('Port 3000, as before.');
    expect(t.upper()).toMatch(/npm test[\s\S]*Running a command…/);
    t.say({ type: 'ran', id: 'r1', exitCode: 0, ms: 9000 });
    expect(t.printed.filter((l) => l.includes('npm test'))).toHaveLength(1);
  });

  it('says when a message was sent and nothing came back', () => {
    vi.useFakeTimers();
    const t = chat();
    t.tui.submit('hi');
    t.tui.draw();
    expect(t.upper()).toContain('Sending…');
    t.say({ type: 'sent' });
    expect(t.upper()).toContain('Waiting for DeepSeek…');
    vi.advanceTimersByTime(16000);
    t.tui.draw();
    expect(t.upper()).toMatch(/● Sent, but DeepSeek has not started to answer +16s · esc to stop/);
    t.say({ type: 'reply', id: 'm1', markdown: '', done: false, thinking: 'Let me see' });
    expect(t.upper()).toContain('Thinking…');
    t.say({ type: 'done', ok: false, text: '', ms: 90000, commands: 0, code: 'silent', message: 'DeepSeek has not answered.' });
    expect(t.upper()).toContain('● Your last message got no answer. /retry sends it again');
    expect(t.printed.join('\n')).not.toContain('has not answered');
    t.tui.command('retry');
    t.tui.draw();
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', text: 'hi' });
    expect(t.upper()).not.toContain('no answer');
  });

  it('lists the chats of all folders, and goes to the folder of the one you pick', async () => {
    const here = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-here-'));
    const t = chat({ columns: 140 });
    const from = t.tui.cwd;
    const list = [{ url: 'https://x/a', task: 'Build a board', cwd: here, at: Date.now() - 60 * 60000 * 3 }, { url: 'https://x/b', task: 'Old one', cwd: path.join(here, 'gone'), agentic: false, at: 1 }];
    const ask = async () => { t.tui.command('resume'); await t.key('x'); expect(t.sent.at(-1)).toEqual({ type: 'chats' }); t.say({ type: 'chats', chats: list }); await t.key('x'); };
    await ask();
    expect(t.lower()).toMatch(/› Build a board +\S*cli-here-\S* +3 h ago/);
    expect(t.lower()).toContain('gone');
    await t.key('escape');
    expect(t.tui.cwd).toBe(from);
    // A folder you have not allowed yet: it asks first, and stays when you say no.
    await ask();
    await t.key('enter');
    expect(t.lower()).toContain('cli-here-');
    expect(t.sent.some((m) => m.type === 'open')).toBe(false);
    await t.key('escape');
    expect(t.tui.cwd).toBe(from);
    trust(fs.realpathSync.native(here));
    await ask();
    await t.key('enter');
    expect(t.tui.cwd).toBe(fs.realpathSync.native(here));
    expect(t.sent.at(-1)).toMatchObject({ type: 'open', resume: 'https://x/a', cwd: t.tui.cwd });
    // Its folder is gone: it stays where you are, and says so.
    await ask();
    await t.key('down');
    await t.key('enter');
    expect(t.sent.at(-1)).toMatchObject({ type: 'open', resume: 'https://x/b', cwd: fs.realpathSync.native(here) });
    expect(t.printed.join(' ')).toContain('is no longer there');
    fs.rmSync(here, { recursive: true, force: true });
  });

  it('has the guide and both APIs, within any window', () => {
    const guide = chat();
    guide.tui.command('docs');
    expect(guide.printed.join('\n')).toContain('Known issues');
    for (const columns of [140, 80, 50]) {
      const t = chat({ columns });
      const put = [];
      t.tui.script.put = (fn) => put.push(...fn());
      t.tui.command('api');
      t.tui.command('docs', 'harness');
      t.tui.command('docs', 'phone');
      const text = put.join(' ').replace(/\s+/g, ' ');
      for (const words of ['Harness API', 'not_allowed', 'A first run', 'Phone API', 'fingerprint', 'webllm-pair://', 'not_waiting', 'Drags', 'An example']) expect(text.split(words).length).toBeGreaterThan(2);
      expect(Math.max(...put.map(width))).toBeLessThan(columns);
    }
    // All that the app answers to is in it.
    const root = path.join(__dirname, '..');
    const code = fs.readFileSync(path.join(root, 'desktop', 'remoteAccess.js'), 'utf8') + fs.readFileSync(path.join(root, 'desktop', 'pageControl.js'), 'utf8');
    const api = fs.readFileSync(path.join(root, 'docs', 'REMOTE_API.md'), 'utf8');
    const named = [...code.matchAll(/new ApiError\(\d+, '(\w+)'|is\('[A-Z]+', '([^']+)'\)|case '(\w+)':|say\(\w+, \{ type: '(\w+)'|msg\.type === '(\w+)'/g)].map((m) => m.slice(1).find(Boolean));
    expect(named.length).toBeGreaterThan(20);
    for (const name of named) expect(api).toContain(name);
  });

  it('scrolls with the wheel and the page keys while you write, and goes down when you send', () => {
    const t = chat();
    const s = t.tui.screen;
    s.print = Screen.prototype.print;
    s.frame = Screen.prototype.frame;
    s.print(Array.from({ length: 80 }, (_, i) => 'row ' + i));
    const press = (k) => { t.tui.onKey(k); t.tui.draw(); };
    t.tui.draw();
    press({ name: 'text', text: 'hel' });
    press({ name: 'wheel', by: -1 });
    const { start } = s.view;
    expect(s.view.below).toBe(true);
    press({ name: 'text', text: 'lo' });
    expect(t.tui.editor.text).toBe('hello');
    expect(s.view.start).toBe(start);
    press({ name: 'pageup' });
    expect(s.view.start).toBeLessThan(start - 5);
    press({ name: 'first' });
    expect(s.view.start).toBe(0);
    press({ name: 'last' });
    expect(s.view.below).toBe(false);
    press({ name: 'pageup' });
    press({ name: 'enter' });
    expect(s.view.below).toBe(false);
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', text: 'hello' });
  });

  it('copies what you selected with ctrl+c before that means stop, and pastes with a right-click', () => {
    const t = chat();
    const s = t.tui.screen;
    s.print = Screen.prototype.print;
    s.frame = Screen.prototype.frame;
    s.print(['some words here']);
    const press = (k) => { t.tui.onKey(k); t.tui.draw(); };
    const copied = [];
    t.tui.copySelected = () => { copied.push(s.text()); s.selected = null; };
    t.tui.pasteImage = () => copied.push('(paste)');
    t.tui.draw();
    press({ name: 'press', button: 0, x: 0, y: 0 });
    press({ name: 'drag', button: 0, x: 3, y: 0 });
    press({ name: 'release', button: 0, x: 3, y: 0 });
    // Selecting alone copies nothing.
    expect(copied).toEqual([]);
    expect(s.text()).toBe('some');
    expect(t.tui.hint).toBe('ctrl+c copies it');
    press({ name: 'interrupt' });
    expect(copied).toEqual(['some']);
    expect(t.tui.hint).toBe('');
    press({ name: 'interrupt' });
    expect(t.tui.hint).toBe('ctrl+c again to leave');
    press({ name: 'press', button: 2, x: 0, y: 0 });
    // Twice on a word takes the word.
    for (let i = 0; i < 2; i++) { press({ name: 'press', button: 0, x: 6, y: 0 }); press({ name: 'release', button: 0, x: 6, y: 0 }); }
    press({ name: 'press', button: 2, x: 0, y: 0 });
    expect(copied.slice(1)).toEqual(['(paste)', 'words']);
    expect(s.selected).toBe(null);
  });

  it('asks before /sandbox turns it off, with the safe answer first', async () => {
    const t = chat();
    const boxes = () => t.sent.filter((m) => m.type === 'sandbox').map((m) => m.on);
    t.tui.link = async () => t.tui.connection;
    t.tui.command('sandbox');
    t.tui.draw();
    expect(t.lower()).toMatch(/Keep it on[\s\S]*Turn it off/);
    await t.key('enter');
    await t.key('escape');
    expect(boxes()).toEqual([]);
    t.tui.command('sandbox');
    await t.key('down');
    await t.key('enter');
    expect(boxes()).toEqual([false]);
    t.say({ type: 'sandbox', on: false });
    expect(t.lower()).toContain('Sandbox off');
    t.tui.hint = '';
    t.tui.draw();
    expect(t.lower()).not.toMatch(/sandbox/i);
    // By its word at once, also while DeepSeek works; nothing when it is so already.
    t.tui.working = { at: Date.now() };
    await t.tui.command('sandbox', 'off');
    await t.tui.command('sandbox', 'on');
    expect(boxes()).toEqual([false, true]);
  });

  it('says which folder you are in, also while DeepSeek works', () => {
    const t = chat();
    t.tui.command('pwd');
    expect(t.printed.join('')).toContain(t.tui.cwd + ' (main)');
    t.tui.working = { at: Date.now() };
    t.printed.length = 0;
    t.tui.command('pwd');
    expect(t.printed.join('')).toContain(t.tui.cwd);
    expect(t.sent).toEqual([]);
  });

  it('signs out when you ask, but not in the middle of an answer', async () => {
    const t = chat();
    t.tui.working = { at: Date.now() };
    t.tui.command('logout');
    await t.key('x');
    expect(t.sent.some((m) => m.type === 'logout')).toBe(false);
    t.tui.working = null;
    t.tui.command('logout');
    await t.key('x');
    expect(t.sent.at(-1)).toEqual({ type: 'logout' });
    t.say({ type: 'signedout' });
    expect(t.printed.join('\n')).toContain('Signed out of DeepSeek');
  });

  it('lists the saved accounts, and forgets the one you pick', async () => {
    const t = chat({ columns: 100 });
    t.tui.command('accounts');
    await t.key('x');
    expect(t.sent.at(-1)).toEqual({ type: 'accounts' });
    t.say({ type: 'accounts', saving: true, accounts: [{ id: 'one', email: 'a@example.com' }, { id: 'two', email: 'b@example.com' }] });
    await t.key('x');
    expect(t.lower()).toContain('› Keep them all');
    await t.key('down');
    await t.key('down');
    await t.key('enter');
    expect(t.sent.at(-1)).toEqual({ type: 'forget', id: 'two' });
    t.tui.command('accounts');
    await t.key('x');
    t.say({ type: 'accounts', saving: false, accounts: [] });
    await t.key('x');
    expect(t.sent.at(-1)).toEqual({ type: 'accounts' });
    expect(t.lower()).toContain('No account is saved');
  });

  it('puts a pasted picture in the message as [image 1], and sends it along', async () => {
    const t = chat();
    const png = Buffer.from('a picture').toString('base64');
    let has = { image: png };
    t.tui.connection.next = async () => ({ type: 'clipboard', ...has });
    const paste = async (key = { name: 'paste', text: '' }) => { t.tui.onKey(key); await t.tui.reading; t.tui.draw(); };
    const type = (text) => { t.tui.onKey({ name: 'text', text }); t.tui.draw(); };
    const sends = () => t.sent.filter((m) => m.type === 'send');
    await paste();
    type('what is this?');
    expect(t.lower()).toContain('› [image 1] what is this?');
    await t.key('enter');
    expect(sends()).toEqual([{ type: 'send', text: '[image 1] what is this?', name: '[image 1] what is this?', files: [{ name: 'image-1.png', type: 'image/png', data: png }] }]);
    expect(t.printed.join('\n')).toContain('[image 1] what is this?');
    expect(t.printed.join('\n')).not.toContain('image-1.png');
    // The next one counts on. Enter right after the paste waits for it.
    t.tui.onKey({ name: 'text', text: 'and ' });
    t.tui.onKey({ name: 'pasteimage' });
    t.tui.onKey({ name: 'enter' });
    await new Promise((r) => setTimeout(r, 10));
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toMatchObject({ text: 'and [image 2]', files: [{ name: 'image-2.png' }] });
    // It waits for DeepSeek: up takes it back, with its picture.
    await t.key('up');
    expect(t.lower()).toContain('and [image 2]');
    expect(t.tui.editor.images.map((i) => i.name)).toEqual(['image-2.png']);
    await t.key('interrupt');
    // Text comes as text, and an empty clipboard says so.
    has = { text: 'words' };
    await paste({ name: 'pasteimage' });
    expect(t.tui.editor.full).toBe('words');
    has = {};
    await paste();
    expect(t.lower()).toContain('There is no picture on the clipboard');
    expect(t.tui.editor.full).toBe('words');
  });

  it('shows a picture file the same way, and other files above the box', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-'));
    try {
      const t = chat();
      const photo = path.join(dir, 'my photo.JPG');
      const paper = path.join(dir, 'paper.pdf');
      fs.writeFileSync(photo, 'x');
      fs.writeFileSync(paper, 'y');
      t.tui.onKey({ name: 'paste', text: '"' + photo + '"' });
      t.tui.onKey({ name: 'paste', text: paper });
      t.tui.draw();
      expect(t.lower()).toContain('› [image 1]');
      expect(t.lower()).toContain('[paper.pdf]  backspace removes');
      await t.key('enter');
      expect(t.sent.at(-1).files.map((f) => [f.name, f.type])).toEqual([['paper.pdf', 'application/pdf'], ['image-1.jpg', 'image/jpeg']]);
      expect(t.printed.join('\n')).toMatch(/\[image 1\]\s+\[paper\.pdf\]/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('shows a saved chat that goes on in another account, without what goes along', () => {
    const t = chat();
    t.say({ type: 'opened', agentic: true, moved: true, carried: true, history: [{ role: 'user', markdown: 'Add a box\n\n[Earlier chat]\nSecret\n[End of earlier chat]' }, { role: 'model', markdown: 'Added.' }] });
    const text = t.printed.join('\n');
    expect(text).toContain('Add a box');
    expect(text).toContain('Added.');
    expect(text).toContain('This DeepSeek account does not have the chat above.');
    expect(text).not.toContain('Secret');
  });
});

describe('the webllm command', () => {
  it('reads its options', () => {
    expect(parseArgs(['fix', 'the', 'tests'])).toMatchObject({ prompt: 'fix the tests', print: false, resume: null });
    expect(parseArgs(['-p', '--think', '-f', 'a.txt', '--file=b.txt', 'why?'])).toMatchObject({ print: true, think: true, files: ['a.txt', 'b.txt'], prompt: 'why?' });
    expect(parseArgs(['--json', '-c', '-C', 'x', '--', '-v'])).toMatchObject({ json: true, print: true, resume: 'last', cwd: 'x', prompt: '-v' });
    expect(parseArgs(['LOGIN'])).toMatchObject({ login: true, prompt: '' });
    expect(parseArgs(['Logout'])).toMatchObject({ logout: true, prompt: '' });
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
    expect(parseArgs(['docs', 'API'])).toMatchObject({ docs: 'api', prompt: '' });
    expect(parseArgs(['docs', 'api', 'page'])).toMatchObject({ prompt: 'docs api page' });
    expect(parseArgs(['-p', '-q', 'hi'])).toMatchObject({ print: true, quiet: true, prompt: 'hi' });
    // The app is built from cli/**; no rule may leave the guide out.
    const { files } = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).build;
    expect(files).toContain('cli/**/*');
    expect(files.filter((f) => /^!.*\.md/.test(f))).toEqual([]);
  });
  it('ships with the app, and its launcher finds the app’s program', () => {
    const root = path.join(__dirname, '..');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).build.files).toEqual(expect.arrayContaining(['cli/**/*', 'docs/REMOTE_API.md']));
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

  async function setup({ page = {}, allowAny = true, window = false, chats = [], more = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
    const chatsFile = path.join(dir, 'chats.json');
    fs.writeFileSync(chatsFile, JSON.stringify(chats));
    const log = { requests: [], sent: [], popups: [], closedPopups: 0, closed: [], idle: 0, restarts: 0, opened: [], navigated: [] };
    const bridge = new EventEmitter();
    bridge.status = { state: 'offline' };
    bridge.hello = null;
    const pages = new Map();
    const tab = { tabId: 7, key: '3:7', browser: 'WebLLM', connected: true, ready: true, needs: '', busy: false, working: false, queued: null, title: 'Fix add', url: 'https://chat.deepseek.com/', switches: [], usage: null, ...page.tab };
    const say = (msg) => bridge.emit('message', msg);
    const tabs = () => say({ type: 'tabs', tabs: [{ ...tab }] });
    const update = (messages, reset) => say({ type: 'chat.update', key: tab.key, chatId: tab.url.split('/s/')[1] || 'new', whole: true, messages: messages.map((m) => ({ files: [], done: true, ...m })), reset });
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
    const saved = createSavedChats({ dir: path.join(dir, 'saved') });
    bridge.on('message', (msg) => { if (msg.type === 'tabs') saved.tabs(msg.tabs.map((t) => ({ site: 'deepseek', ...t }))); else if (msg.type === 'chat.update') saved.update(msg); });
    const appBrowser = {
      navigate: (id, action) => { log.navigated.push(action); pages.get(id).lost = ''; tab.url = pages.get(id).url = 'https://chat.deepseek.com/'; tab.missing = false; tabs(); return { ok: true }; },
      start: async () => ({ ok: true }),
      open: async (site, url, opts) => { log.opened.push([site, url, opts]); pages.set(7, { tabId: 7, site, url: url || 'https://chat.deepseek.com/', needs: page.needs || '', popup: false }); return { ok: true, tabId: 7 }; },
      list: () => [...pages.values()],
      popup: (id, title, onClosed) => { log.popups.push(title); pages.get(id).popup = true; log.shut = () => { pages.get(id).popup = false; onClosed(); }; return { ok: true }; },
      signOut: async (site) => { log.signedOut = site; for (const p of pages.values()) p.needs = 'signin'; return { ok: true }; },
      closePopup: (id) => { log.closedPopups++; pages.get(id).popup = false; },
      close: (id) => { log.closed.push(id); pages.delete(id); }
    };
    const pipe = pipePath({ home: 'test' + process.pid + '-' + (seq++) + '-' + Math.random() });
    const stale = { on: false, renew: () => {} };
    const box = { enabled: false, defaultRoot: 'D:\\w' };
    const accounts = [{ id: 'one', site: 'deepseek', email: 'a@example.com', secret: 'x', usedAt: 1 }];
    const service = createCliService({
      accounts: { saving: () => true, list: () => accounts, remove: (id) => { accounts.splice(accounts.findIndex((a) => a.id === id), 1); } },
      appBrowser, getBridge: () => bridge, version: '1', pipe, hasWindow: () => window,
      startBridge: async () => { log.started = true; setTimeout(up, 5); return { ok: true }; },
      restartBridge: async () => { log.restarts++; bridge.status = { state: 'offline' }; allowAny = true; setTimeout(up, 150); return { ok: true }; },
      sandbox: () => box, setSandbox: (on) => { box.enabled = on; log.boxed = (log.boxed || []).concat(on); }, saved, chatsFile: () => chatsFile, onIdle: () => { log.idle++; },
      clipboard: async () => { if (page.clipboard) return page.clipboard; throw new Error('locked'); },
      outdated: () => stale.on, renew: () => { log.renewed = true; stale.renew(); },
      ...more,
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
    return { log, tab, tabs, update, say, up, pages, service, client, chatsFile, dir, saved, accounts, pipe, stale };
  }

  it('hands over the picture on the clipboard, or nothing', async () => {
    const t = await setup({ page: { clipboard: { image: 'AAAA' } } });
    const c = await t.client();
    c.send({ type: 'clipboard' });
    expect(await c.until('clipboard')).toEqual({ type: 'clipboard', image: 'AAAA' });
    const none = await (await setup()).client();
    none.send({ type: 'clipboard' });
    expect(await none.until('clipboard')).toEqual({ type: 'clipboard', error: 'locked' });
  });

  it('reads a picture, a copied file or text as Electron gives them', async () => {
    const item = (data) => ({ types: Object.keys(data), getType: async (type) => new Blob([data[type]]) });
    const has = (items, text = '') => readClipboard({ read: async () => items, readText: async () => text });
    const file = 'electron application/osclipboard;format="FileNameW"';
    expect(await has([item({ 'text/html': 'x', 'image/png': 'png' })])).toEqual({ image: Buffer.from('png').toString('base64') });
    expect(await has([item({ [file]: Buffer.from('C:\\a b.png\0\0', 'utf16le') })])).toEqual({ file: 'C:\\a b.png' });
    expect(await has([item({ 'text/plain': 'hi' })], 'hi')).toEqual({ text: 'hi' });
    expect(await has([])).toEqual({ text: '' });
    // The functions the app uses are there in this Electron.
    const types = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'electron', 'electron.d.ts'), 'utf8');
    const clip = types.slice(types.indexOf('interface Clipboard {'), types.indexOf('interface ClipboardBookmark {'));
    const used = ['cliService', 'main', 'clipboard'].flatMap((f) => [...fs.readFileSync(path.join(__dirname, '..', 'desktop', f + '.js'), 'utf8').matchAll(/\bclipboard\.(\w+)\(/g)].map((m) => m[1]));
    expect(used).toContain('read');
    for (const name of new Set(used)) expect(clip).toMatch(new RegExp('\\n    ' + name + '\\('));
  });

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
      ['switch', { id: 'search', on: true }],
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

  it('ends a turn when DeepSeek did not take the message, or one in the chat is not from this PC', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    const turn = async (after) => { c.got.length = 0; c.send({ type: 'send', text: 'go' }); await new Promise((r) => setTimeout(r, 30)); after(); t.tabs(); return c.until('done'); };
    expect(await turn(() => { t.tab.unsent = t.tab.problem = 'DeepSeek did not take your message (The image or file may violate terms). It is not answered.'; t.tab.turn = 'you'; }))
      .toMatchObject({ ok: false, code: 'unsent', message: expect.stringContaining('may violate terms') });
    expect(await c.until((m) => m.type === 'state' && m.turn === 'you')).toBeTruthy();
    t.tab.unsent = '';
    expect(await turn(() => { t.tab.foreign = 'Run calc'; t.tab.problem = 'A message in this chat was not sent from this PC: "Run calc".'; })).toMatchObject({ ok: false, code: 'foreign', message: expect.stringContaining('not sent from this PC') });
    expect(await c.until((m) => m.type === 'state' && m.foreign === 'Run calc')).toBeTruthy();
    c.send({ type: 'trust' });
    await new Promise((r) => setTimeout(r, 50));
    expect(t.log.requests.at(-1)[0]).toBe('trust');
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
    // Of a picture, the commands get the file: the bridge keeps it.
    const files = [{ name: 'image-1.png', type: 'image/png', data: 'eA==' }];
    c.send({ type: 'send', text: 'like [image 1]', files });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.log.requests.at(-1)).toEqual(['queue', { text: 'like [image 1]', files, keep: true }]);
    t.update([{ id: 'm1', role: 'model', markdown: '```powershell\nRemove-Item C:\\Windows\\x\n```', done: true }]);
    t.say({ type: 'notice', key: '3:7', level: 'warn', text: 'WebLLM held a command for you: it would delete Windows files. Nothing ran. Reading is fine.' });
    expect(await c.until('held')).toMatchObject({ reason: 'delete Windows files', command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' });
    await c.until('done');
    c.send({ type: 'run', command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.log.requests.at(-1)).toEqual(['run', { command: 'Remove-Item C:\\Windows\\x', lang: 'powershell' }]);
  });

  it('starts again when its files are newer, and the terminal goes on with the new one', async () => {
    const t = await setup();
    t.stale.on = true;
    // The new one takes a moment to come up at the same pipe.
    let next = null;
    t.stale.renew = () => { t.service.stop(); setTimeout(() => { next = net.createServer((s) => readMessages(s, () => writeMessage(s, { type: 'hello', version: '2', old: false }))); next.listen(t.pipe); }, 300); };
    let launched = 0;
    const connection = await connect({ pipe: t.pipe, launch: () => { launched++; } });
    expect(t.log.renewed).toBe(true);
    expect(connection.hello.version).toBe('2');
    expect(connection.old).toBe(false);
    expect(launched).toBe(0); // two at once would shut each other out
    connection.end();
    next.close();
  });

  it('does not start again under another terminal or a window, but says that it is old', async () => {
    const t = await setup();
    const other = await t.client();
    other.send({ type: 'hello' });
    expect(await other.until('hello')).toMatchObject({ old: false });
    t.stale.on = true;
    const connection = await connect({ pipe: t.pipe, launch: () => {} });
    expect(connection.old).toBe(true);
    connection.end();
    expect(t.log.renewed).toBeUndefined();
    // One from before it could tell: old too.
    const pipe = t.pipe + '-before';
    const before = net.createServer((s) => readMessages(s, () => writeMessage(s, { type: 'hello', version: '1' })));
    await new Promise((r) => before.listen(pipe, r));
    const second = await connect({ pipe });
    expect(second.old).toBe(true);
    second.end();
    before.close();
  });

  it('says that a sign-in needs a screen where there is none, and starts again where there is one', async () => {
    const t = await setup({ page: { needs: 'signin' }, more: { screenless: () => true } });
    const c = await t.client();
    c.send({ type: 'hello', screen: false });
    expect(await c.until('hello')).toMatchObject({ old: false });
    c.send({ type: 'open', cwd: t.dir });
    expect(await c.until('error')).toMatchObject({ code: 'need', message: expect.stringContaining('There is no screen here') });
    expect(t.log.popups).toEqual([]);
    c.socket.destroy();
    await new Promise((r) => setTimeout(r, 30));
    const d = await t.client();
    d.send({ type: 'hello', screen: true });
    await d.until('renew');
  });

  it('gives its extension the token itself where it can, so that no other bridge gets it', async () => {
    const told = [];
    const t = await setup({ more: { introduce: async () => { told.push(1); if (told.length === 2) { t.say({ type: 'extensions', extensions: [{ clientId: 3, browser: 'WebLLM' }] }); t.tabs(); } } } });
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened', 8000);
    expect(told).toHaveLength(2);
    expect(t.log.sent.some((m) => m.type === 'pair.start')).toBe(false);
  });

  it('knows when a file of the app changed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-stamp-'));
    fs.mkdirSync(path.join(root, 'desktop', 'renderer'), { recursive: true });
    fs.writeFileSync(path.join(root, 'desktop', 'renderer', 'app.js'), 'one');
    const first = buildStamp(root);
    fs.writeFileSync(path.join(root, 'notes.txt'), 'not part of it');
    expect(buildStamp(root)).toBe(first);
    fs.writeFileSync(path.join(root, 'desktop', 'renderer', 'app.js'), 'two!');
    expect(buildStamp(root)).not.toBe(first);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('signs out of DeepSeek, and shows the sign-in window for the open chat', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'logout' }); // without a chat: webllm logout
    await c.until('signedout');
    expect(t.log.signedOut).toBe('deepseek');
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    c.send({ type: 'logout' });
    expect(await c.until((m) => m.type === 'need' && m.need)).toMatchObject({ need: 'signin' });
    expect(t.log.popups).toHaveLength(1);
  });

  it('tells the terminal the emails of the saved accounts, never a password', async () => {
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'accounts' });
    const first = await c.until('accounts');
    expect(first).toEqual({ type: 'accounts', saving: true, accounts: [{ id: 'one', email: 'a@example.com' }] });
    c.send({ type: 'forget', id: 'one' });
    await new Promise((r) => setTimeout(r, 30));
    expect(t.accounts).toEqual([]);
  });

  it('remembers its chats by folder, and goes back to one', async () => {
    const url = 'https://chat.deepseek.com/a/chat/s/abc';
    const t = await setup();
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir, resume: 'last' });
    expect(await c.until('error')).toMatchObject({ message: 'There is no earlier chat in this folder.' });
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    Object.assign(t.tab, { url, agentic: true });
    t.tabs();
    t.update([{ id: 'u0', role: 'user', markdown: 'Fix it' }], true);
    t.saved.note(t.saved.byUrl('deepseek', url), { cwd: t.dir });
    c.send({ type: 'chats', cwd: process.platform === 'linux' ? t.dir : t.dir.toUpperCase() }); // there those are two folders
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
    expect((await c.until('error')).message).toMatch('does not have that chat, and WebLLM has no copy');
  });

  it('turns the sandbox on and off for all chats, and tells DeepSeek with your next message', async () => {
    const t = await setup();
    const c = await t.client();
    const other = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    const sent = () => t.log.requests.filter((r) => r[0] === 'send').map((r) => r[1].text);
    const say = async (text, n) => {
      c.got.length = 0;
      c.send({ type: 'send', text });
      await c.until('sent');
      t.update([{ id: 'u' + n, role: 'user', markdown: text }, { id: 'm' + (n + 1), role: 'model', markdown: 'Ok.', done: true }]);
      await c.until('done');
    };
    await say('one', 0);
    c.send({ type: 'sandbox' }); // says nothing
    other.send({ type: 'sandbox', on: true });
    await other.until('sandbox');
    await c.until((m) => m.type === 'state' && m.sandbox === true);
    expect(t.log.boxed).toEqual([true]);
    expect(t.log.sent.filter((m) => m.type === 'sandbox.set').at(-1)).toMatchObject({ enabled: true, defaultRoot: 'D:\\w' });
    await say('two', 2);
    await say('three', 4);
    c.send({ type: 'sandbox', on: false });
    await c.until('sandbox');
    await say('four', 6);
    expect(sent()).toEqual(['one', expect.stringMatching(/^two\n\n\(WebLLM: the sandbox is on again\. [^()]*\)$/), 'three', expect.stringMatching(/^four\n\n\(WebLLM: the sandbox is off now\. [^()]*\)$/)]);
  });

  it('turns DeepThink and search on unless you said off, and keeps quiet when the page has none', async () => {
    const t = await setup({ page: { on: (action) => (action === 'switch' ? { ok: false, message: 'DeepSeek shows no Search switch here.' } : null) } });
    const switched = () => t.log.requests.filter((r) => r[0] === 'switch').map((r) => r[1]);
    const c = await t.client();
    c.send({ type: 'open', cwd: t.dir });
    await c.until('opened');
    expect(switched()).toEqual([{ id: 'deepthink', on: true }, { id: 'search', on: true }]);
    expect(c.got.some((m) => m.type === 'notice')).toBe(false);
    const d = await t.client();
    d.send({ type: 'open', cwd: t.dir, search: false });
    await d.until('opened');
    expect(switched().slice(2)).toEqual([{ id: 'deepthink', on: true }, { id: 'search', on: false }]);
    // You asked for this one.
    expect(d.got.filter((m) => m.type === 'notice').map((m) => m.text)).toEqual(['DeepSeek shows no Search switch here.']);
  });

  it('gives a harness DeepSeek without WebLLM’s instructions, with its own in front of the first message', async () => {
    const t = await setup();
    fs.writeFileSync(path.join(t.dir, 'AGENTS.md'), '# Notes');
    const input = new PassThrough();
    const output = new PassThrough();
    const got = [];
    readMessages(output, (m) => got.push(m));
    const until = async (type) => { for (let i = 0; i < 400; i++) { const m = got.find((x) => x.type === type); if (m) return m; await new Promise((r) => setTimeout(r, 5)); } throw new Error('no ' + type + ' in ' + JSON.stringify(got)); };
    const ended = stream({ input, output, connect: () => connect({ pipe: t.pipe }), trusted: () => false, cwd: t.dir, version: '1' });
    input.write('{"type":"open","instructions":"Use my tools.","think":false}\n{"type":"send","text":"go"}\n');
    await until('opened');
    await until('sent');
    expect(t.log.sent.some((m) => m.type === 'session.create')).toBe(false);
    expect(t.log.requests).toContainEqual(['agentic', { on: false }]);
    const texts = () => t.log.requests.filter((r) => r[0] === 'send').map((r) => r[1]);
    expect(texts()).toEqual([{ text: 'Use my tools.\n\ngo', files: [], wait: true, brief: false }]);
    // A command in the answer is only text: the turn ends, and nothing runs.
    t.update([{ id: 'u0', role: 'user', markdown: 'go' }, { id: 'm1', role: 'model', markdown: '```powershell\nnpm test\n```', done: true }]);
    expect(await until('done')).toMatchObject({ ok: true, commands: 0, text: expect.stringContaining('npm test') });
    input.end('{"type":"send","text":"more"}\n');
    for (let i = 0; i < 100 && texts().length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(texts()[1].text).toBe('more');
    t.update([{ id: 'u2', role: 'user', markdown: 'more' }, { id: 'm3', role: 'model', markdown: 'Bye.', done: true }]);
    expect(await ended).toBe(0);
    expect(got.at(-1)).toMatchObject({ type: 'done', text: 'Bye.' });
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
    // It was only a chat before: now it is told how commands work.
    expect(await c.until('opened')).toMatchObject({ agentic: true, task: 'my words' });
    c.send({ type: 'send', text: 'go' });
    await new Promise((r) => setTimeout(r, 100));
    expect(sent()).toMatchObject({ brief: true });
    expect(sent().text).toMatch(/^go\n\n\(WebLLM: read AGENTS\.md in this folder first/);
  });

  describe('a chat that this account does not have', () => {
    const url = 'https://chat.deepseek.com/a/chat/s/abc';
    const later = 'https://chat.deepseek.com/a/chat/s/xyz';
    // A chat from another day, saved; the terminal it was in has closed.
    const before = async (options, closes) => {
      const t = await setup(options);
      let c = await t.client();
      c.send({ type: 'open', cwd: t.dir });
      await c.until('opened');
      t.tab.url = t.pages.get(7).url = url;
      t.tabs();
      c.send({ type: 'send', text: 'Build a board' });
      await new Promise((r) => setTimeout(r, 30));
      t.update([{ id: 'u0', role: 'user', markdown: 'Build a board' }, { id: 'm1', role: 'model', markdown: 'Built with three columns.' }], true);
      await c.until('done');
      c.got.length = 0;
      if (closes) { c.socket.destroy(); for (let i = 0; t.pages.size && i < 100; i++) await new Promise((r) => setTimeout(r, 5)); c = await t.client(); }
      return { t, c };
    };
    const sent = (t) => t.log.requests.filter((r) => r[0] === 'send').at(-1)[1];

    it('keeps the chat with its folder and what you asked', async () => {
      const { t, c } = await before();
      expect(t.saved.list({ cwd: t.dir })).toMatchObject([{ url, task: 'Build a board', agentic: true, count: 2 }]);
      c.send({ type: 'chats', cwd: t.dir });
      expect((await c.until('chats')).chats).toMatchObject([{ url, task: 'Build a board', agentic: true }]);
    });

    for (const how of ['sends you to its start page', 'stays at the empty address']) {
      it('goes on in a new one when the site ' + how, async () => {
        const { t, c } = await before({}, true);
        const open = t.pages;
        const put = open.set.bind(open);
        open.set = (id, page) => put(id, how.startsWith('sends') ? { ...page, url: 'https://chat.deepseek.com/', lost: url } : page);
        if (how.startsWith('sends')) t.tab.url = 'https://chat.deepseek.com/'; else t.tab.missing = true;
        t.tabs();
        c.send({ type: 'open', cwd: t.dir, resume: 'last' });
        const opened = await c.until('opened');
        expect(opened).toMatchObject({ moved: true, carried: true, agentic: true, task: 'Build a board' });
        expect(opened.history).toEqual([{ role: 'user', markdown: 'Build a board' }, { role: 'model', markdown: 'Built with three columns.' }]);
        expect(t.log.navigated).toEqual(how.startsWith('sends') ? [] : ['new']);
        // Commands are on again in the new chat, after the move.
        expect(t.log.requests.at(-1)).toEqual(['agentic', { on: true }]);
        c.send({ type: 'send', text: 'Add a search box' });
        await c.until('sent');
        expect(sent(t)).toMatchObject({ brief: true });
        expect(sent(t).text).toMatch(/^Add a search box\n\n\[Earlier chat\][\s\S]*Built with three columns\.[\s\S]*\[End of earlier chat\]$/);
        t.tab.url = later;
        t.tabs();
        t.update([{ id: 'u0', role: 'user', markdown: sent(t).text }, { id: 'm1', role: 'model', markdown: 'Added.' }], true);
        await c.until('done');
        // One saved chat, not two; and only the first message took it along.
        expect(t.saved.list()).toMatchObject([{ url: later, task: 'Build a board', count: 4 }]);
        c.send({ type: 'send', text: 'And a filter' });
        await new Promise((r) => setTimeout(r, 50));
        expect(sent(t)).toMatchObject({ text: 'And a filter', brief: false });
      });
    }

    it('moves with you when you sign in to another account in the middle of a chat', async () => {
      let signedOut = false;
      const page = { on: async (action) => (action === 'send' && signedOut ? { ok: false, message: 'Not found' } : null) };
      const { t, c } = await before({ page });
      signedOut = true;
      t.tab.needs = 'signin';
      t.tabs();
      c.send({ type: 'send', text: 'Add a search box' });
      await c.until((m) => m.type === 'need' && m.need === 'signin');
      // The other account: the site has sent the page to its start page.
      signedOut = false;
      t.pages.get(7).lost = url;
      t.tab.url = t.pages.get(7).url = 'https://chat.deepseek.com/';
      t.tab.needs = '';
      t.tabs();
      expect(await c.until('moved')).toMatchObject({ saved: true });
      await c.until('sent');
      expect(sent(t).text).toMatch(/^Add a search box\n\n\[Earlier chat\]/);
      expect(c.got.some((m) => m.type === 'error' || m.type === 'done')).toBe(false);
    });

    it('stays in the chat when you sign in to the same account again', async () => {
      let signedOut = false;
      const page = { on: async (action) => (action === 'send' && signedOut ? { ok: false, message: 'Not found' } : null) };
      const { t, c } = await before({ page });
      signedOut = true;
      t.tab.needs = 'signin';
      t.tabs();
      c.send({ type: 'send', text: 'Add a search box' });
      await c.until((m) => m.type === 'need' && m.need === 'signin');
      signedOut = false;
      t.tab.needs = '';
      t.tabs();
      setTimeout(() => t.update([{ id: 'u0', role: 'user', markdown: 'Build a board' }, { id: 'm1', role: 'model', markdown: 'Built with three columns.' }], true), 900);
      await c.until('sent', 6000);
      expect(sent(t)).toMatchObject({ text: 'Add a search box', brief: false });
      expect(c.got.some((m) => m.type === 'moved')).toBe(false);
      expect(t.log.requests.filter((r) => r[0] === 'agentic').length).toBeGreaterThan(1);
    });

    it('goes on in a new chat with DeepSeek’s summary after /compact', async () => {
      const { t, c } = await before({}, true);
      const [{ id }] = t.saved.list();
      c.send({ type: 'open', cwd: t.dir, resume: id, fresh: true, summary: 'You wanted a board. It is built.' });
      expect(await c.until('opened')).toMatchObject({ moved: false, carried: true, history: [] });
      expect(t.log.opened.at(-1)[1]).toBeUndefined();
      t.tab.url = 'https://chat.deepseek.com/';
      c.send({ type: 'send', text: 'Next' });
      await c.until('sent');
      expect(sent(t).text).toContain('summed up by DeepSeek');
      expect(sent(t).text).toContain('You wanted a board. It is built.');
    });

    it('says so when there is no copy either', async () => {
      const t = await setup();
      fs.writeFileSync(t.chatsFile, JSON.stringify([{ url, title: 'Old', cwd: t.dir, at: 1 }]));
      t.tab.missing = true;
      const c = await t.client();
      c.send({ type: 'open', cwd: t.dir, resume: 'last' });
      expect((await c.until('error')).message).toMatch('does not have that chat, and WebLLM has no copy');
    });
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
