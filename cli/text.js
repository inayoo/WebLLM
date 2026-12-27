'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Text in a terminal: colours, how many columns a string takes, wrapping.
 */

const ESC = '\x1b[';
const COLORS = { blue: '38;2;123;147;255', green: '38;2;129;201;149', red: '38;2;242;139;130', yellow: '38;2;253;214;99', dim: '38;2;142;145;143' };
const PLAIN = { blue: '94', green: '92', red: '91', yellow: '93', dim: '90' };

// The styles, for a terminal that shows them (NO_COLOR: https://no-color.org).
function styles({ color = true, truecolor = true } = {}) {
  const wrap = (on, off) => (color ? (s) => (s === '' ? '' : ESC + on + 'm' + s + ESC + off + 'm') : (s) => String(s));
  const set = truecolor ? COLORS : PLAIN;
  const out = { bold: wrap('1', '22'), italic: wrap('3', '23'), underline: wrap('4', '24') };
  for (const name of Object.keys(set)) out[name] = wrap(set[name], '39');
  if (color && truecolor) out.rgb = (c, s) => ESC + '38;2;' + c.join(';') + 'm' + s + ESC + '39m';
  return out;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const strip = (s) => String(s).replace(ANSI, '');
// A command's output as plain lines: no colours, no control characters, and
// of a line rewritten in place (a progress bar) only its last state.
function clean(s) {
  return strip(s).replace(/\r\n/g, '\n').split('\n')
    .map((line) => line.replace(/\r+$/, '').split('\r').pop().replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))
    .join('\n');
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (s) => Array.from(segmenter.segment(s), (x) => x.segment);
const WIDE = [[0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x3fffd]];
function charWidth(g) {
  const c = g.codePointAt(0);
  if (c < 32 || (c >= 0x7f && c < 0xa0)) return 0;
  if (c < 0x300) return 1;
  if (/^[\p{Mn}\p{Me}\u200b-\u200f\ufeff]+$/u.test(g)) return 0;
  if (/\p{Emoji_Presentation}/u.test(g) || g.includes('\ufe0f')) return 2;
  return WIDE.some(([a, b]) => c >= a && c <= b) ? 2 : 1;
}
function width(s) {
  const text = strip(s);
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  return graphemes(text).reduce((n, g) => n + charWidth(g), 0);
}

// Cuts a string to a number of columns, keeping its styles.
function cut(s, max, more = '…') {
  if (width(s) <= max) return s;
  const room = Math.max(0, max - width(more));
  let used = 0;
  let out = '';
  for (const part of String(s).split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) { out += part; continue; }
    if (used >= room) continue;
    for (const g of graphemes(part)) {
      const w = charWidth(g);
      if (used + w > room) { used = room; break; }
      out += g;
      used += w;
    }
  }
  return out + more;
}

// Wraps one styled line at spaces, words longer than the line anywhere.
// Styles that are on at a break are closed there and opened again.
// max can also be a function that says how wide each line may be. With `mark` the
// lines say how they belong together, for reflow().
function wrap(s, max, { first = '', rest = '', mark: marked = false } = {}) {
  const lines = [];
  let on = [];
  let line = '';
  let used = 0;
  let blank = '';
  const prefix = () => (lines.length ? rest : first);
  const room = () => Math.max(4, (typeof max === 'function' ? max(lines.length) : max) - width(prefix()));
  const end = (next) => (on.length ? '\x1b[0m' : '') + (marked ? '\x1b[' + MARK + ';' + width(rest) + ';' + next + 'm' : '');
  const push = () => {
    lines.push(prefix() + line + end(blank.length + 1));
    line = on.join('');
    used = 0;
    blank = '';
  };
  const style = (code) => {
    line += code;
    const n = code.slice(2, -1);
    if (n === '0') on = [];
    else if (/^(22|23|24|39)$/.test(n)) {
      const same = { 22: /^1$/, 23: /^3$/, 24: /^4$/, 39: /^(38;|9\d)/ }[n];
      on = on.filter((c) => !same.test(c.slice(2, -1)));
    } else on.push(code);
  };
  // A word is all up to the next space, also when its style changes inside.
  for (const token of String(s).match(/ +|(?:\x1b\[[0-9;]*m|[^ ])+/g) || []) {
    if (token[0] === ' ') { blank += token; continue; }
    const w = width(token);
    if (used && w && used + blank.length + w > room()) push();
    else if (blank && w) { line += blank; used += blank.length; blank = ''; }
    for (const part of token.split(/(\x1b\[[0-9;]*m)/)) {
      if (part.startsWith('\x1b[')) { style(part); continue; }
      if (used + width(part) <= room()) { line += part; used += width(part); continue; }
      for (const g of graphemes(part)) {
        const n = charWidth(g);
        if (used && used + n > room()) push();
        line += g;
        used += n;
      }
    }
  }
  lines.push(prefix() + line + end(0));
  return lines;
}

// ------------------------------------------- lines around something else
// The mark at the end of a line: how wide what is before the text of the next one
// is, and how many spaces were at the break, plus one; 0 when no line follows.
// It never gets to the terminal.
const MARK = 7700;
// eslint-disable-next-line no-control-regex
const MARKS = /\x1b\[7700;(\d+);(\d+)m/;
const unmark = (s) => (s.includes('\x1b[7700;') ? s.replace(MARKS, '') : s);
const marks = (s) => { const m = MARKS.exec(s); return m ? { rest: Number(m[1]), next: Number(m[2]) } : null; };
// Something more before a line, of the same width for all that belong together.
const indent = (before, s) => before + s.replace(MARKS, (_all, rest, next) => '\x1b[7700;' + (Number(rest) + width(before)) + ';' + next + 'm');
// The first columns of a styled line, and the rest of it.
function split(s, at) {
  let col = 0;
  let [before, after] = ['', ''];
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) { if (col < at) before += part; else after += part; continue; }
    for (const g of graphemes(part)) { if (col < at) before += g; else after += g; col += charWidth(g); }
  }
  return [before + (before.includes('\x1b') ? '\x1b[0m' : ''), after];
}
// The same rows with the last `count` no wider than `max`, and the others up to
// `wide`: the text goes around something in the corner. Rows that cannot be
// wrapped, as of a table, stay above it.
function reflow(rows, count, max, wide) {
  const out = [];
  let end = rows.length;
  while (end > 0 && out.length < count) {
    let from = end - 1;
    while (from > 0 && (marks(rows[from - 1]) || { next: 0 }).next) from--;
    const group = rows.slice(from, end);
    end = from;
    const low = count - out.length; // so many of these are beside it
    if (group.slice(-low).every((l) => width(l) <= max)) { out.unshift(...group); continue; }
    const mark = marks(group[0]);
    if (!mark) { while (out.length < count) out.unshift(''); out.unshift(...group); continue; }
    const before = group.length > 1 ? split(group[1], mark.rest)[0] : ' '.repeat(mark.rest);
    const text = group.map((l, i) => { const { next } = marks(l) || { next: 0 }; return (i ? split(unmark(l), mark.rest)[1] : unmark(l)) + ' '.repeat(Math.max(0, next - 1)); }).join('');
    for (let full = group.length; full >= 0; full--) {
      const lines = wrap(text, (i) => (i < full ? wide : max), { rest: before });
      if (full && full > lines.length - low) continue;
      out.unshift(...lines);
      break;
    }
  }
  return [...rows.slice(0, end), ...out];
}

// ------------------------------------------- parts of a line, by its columns
// What takes the columns from `from` up to, not with, `to`.
function slice(s, from, to) {
  let col = 0;
  let out = '';
  for (const g of graphemes(strip(s))) {
    const w = charWidth(g);
    if (col < to && col + w > from) out += g;
    col += w;
  }
  return out;
}
// The same part, shown as selected. A style that ends in it does not end that.
function mark(s, from, to) {
  let col = 0;
  let out = '';
  let on = false;
  for (const part of String(s).split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) { out += part + (on ? '\x1b[7m' : ''); continue; }
    for (const g of graphemes(part)) {
      const w = charWidth(g);
      const within = col < to && col + w > from;
      if (within !== on) { out += within ? '\x1b[7m' : '\x1b[27m'; on = within; }
      out += g;
      col += w;
    }
  }
  return out + (on ? '\x1b[27m' : '');
}
// The line with something else from a column on. What follows it keeps its style.
function lay(s, at, text) {
  const to = at + width(text);
  let col = 0;
  let before = '';
  let after = '';
  let on = [];
  for (const part of String(s).split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) {
      if (after) after += part; else if (col < at) before += part;
      if (!after) on = part === '\x1b[0m' ? [] : [...on, part];
      continue;
    }
    for (const g of graphemes(part)) {
      const from = col;
      col += charWidth(g);
      if (col <= at) before += g;
      // Half of a wide character is a space.
      else if (from < at) before += ' '.repeat(at - from);
      if (col > to) after += (after ? '' : on.join('') + ' '.repeat(Math.max(0, Math.min(from, col) - to))) + (from < to ? ' '.repeat(col - to) : g);
    }
  }
  return before + ' '.repeat(Math.max(0, at - col)) + (on.length && before.includes('\x1b') ? '\x1b[0m' : '') + text + after;
}
// The word at a column, up to the next spaces.
function wordAt(s, at) {
  let col = 0;
  for (const [text] of strip(s).matchAll(/\s+|\S+/g)) {
    const to = col + width(text);
    if (at < to) return text.trim() ? { from: col, to, text } : null;
    col = to;
  }
  return null;
}

module.exports = { styles, strip, clean, graphemes, charWidth, width, cut, wrap, unmark, indent, reflow, slice, lay, mark, wordAt };
