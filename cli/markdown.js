'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The AI's Markdown as terminal lines. A reply is cut into blocks (a
 * paragraph, a list, a table, a code block): while it is written, the blocks
 * before the last one are final and can already go to the scrollback.
 */

const { width, wrap, cut } = require('./text');

const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const SHELL = /^(bash|sh|zsh|shell|powershell|pwsh|ps1|cmd|bat|batch)$/i;

function splitBlocks(markdown) {
  const blocks = [];
  let current = null;
  const end = () => { if (current) blocks.push(current); current = null; };
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    if (current && current.fence) {
      const close = FENCE.exec(line);
      if (close && !close[2] && close[1][0] === current.fence[0] && close[1].length >= current.fence.length) { current.closed = true; end(); } else current.lines.push(line);
      continue;
    }
    const open = FENCE.exec(line);
    if (open) { end(); current = { type: 'code', lang: open[2], fence: open[1], lines: [], closed: false }; continue; }
    if (!line.trim()) { end(); continue; }
    if (/^\s{0,3}#{1,6}\s/.test(line)) { end(); blocks.push({ type: 'heading', lines: [line] }); continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { end(); blocks.push({ type: 'rule', lines: [line] }); continue; }
    // A row still being written may lack its last bar.
    const type = /^\s*\|/.test(line) ? 'table' : 'text';
    if (current && current.type !== type) end();
    if (!current) current = { type, lines: [] };
    current.lines.push(line);
  }
  end();
  return blocks;
}
const isCommand = (block) => block.type === 'code' && SHELL.test(block.lang || '');
// The words of a block, to recognise it when the site's own copy of the
// finished reply takes the place of what was read from the page.
const signature = (block) => block.lines.join('').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

function inline(text, st) {
  const kept = [];
  const keep = (s) => { kept.push(s); return '\u0000' + (kept.length - 1) + '\u0000'; };
  let out = String(text)
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_all, _ticks, code) => keep(st.blue(code.replace(/^ (.*) $/, '$1'))))
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~$])/g, (_all, c) => keep(c))
    .replace(/!?\[([^\]]*)\]\((<[^>]*>|[^)\s]+)[^)]*\)/g, (_all, label, url) => {
      const to = url.replace(/^<|>$/g, '');
      return label && label !== to ? label + ' ' + keep(st.dim('(' + to + ')')) : keep(st.underline(to));
    })
    .replace(/<(https?:\/\/[^\s>]+)>/g, (_all, url) => keep(st.underline(url)))
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, (_all, _m, s) => st.bold(s))
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?!\w)/g, (_all, before, s) => before + st.italic(s))
    .replace(/(^|[^\w_])_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, (_all, before, s) => before + st.italic(s))
    .replace(/<br\s*\/?>/gi, ' ');
  for (let i = 0; i < 3 && out.includes('\u0000'); i++) out = out.replace(/\u0000(\d+)\u0000/g, (_all, n) => kept[n]);
  return out;
}

function table(lines, max, st) {
  const rows = lines.map((l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim()));
  const ruled = rows.length > 1 && rows[1].every((c) => /^:?-+:?$/.test(c));
  const body = ruled ? [rows[0], ...rows.slice(2)] : rows;
  const cells = body.map((r, i) => r.map((c) => (ruled && i === 0 ? st.bold(inline(c, st)) : inline(c, st))));
  const count = Math.max(...cells.map((r) => r.length));
  const natural = Array.from({ length: count }, (_, i) => Math.max(3, ...cells.map((r) => width(r[i] || ''))));
  const room = max - 3 * (count - 1);
  // The widest columns give way until the table fits; their cells wrap.
  const widths = natural.slice();
  while (widths.reduce((a, b) => a + b, 0) > room && Math.max(...widths) > 6) widths[widths.indexOf(Math.max(...widths))]--;
  const out = [];
  cells.forEach((r, i) => {
    const wrapped = widths.map((w, c) => wrap(r[c] || '', w));
    const height = Math.max(...wrapped.map((w) => w.length));
    for (let y = 0; y < height; y++) {
      out.push(cut(widths.map((w, c) => { const s = wrapped[c][y] || ''; return s + ' '.repeat(Math.max(0, w - width(s))); }).join(st.dim(' │ ')).replace(/ +$/, ''), max));
    }
    if (ruled && i === 0) out.push(st.dim(widths.map((w) => '─'.repeat(w)).join('─┼─')));
  });
  return out;
}

function renderBlock(block, max, st) {
  if (block.type === 'code') {
    const lines = block.lines.map((l) => l.replace(/\t/g, '    '));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.flatMap((l) => wrap(l, max, { first: st.dim('│ '), rest: st.dim('│ '), mark: st.flow }));
  }
  if (block.type === 'heading') return wrap(st.bold(inline(block.lines[0].replace(/^\s*#+\s+|\s+#+\s*$/g, ''), st)), max, { mark: st.flow });
  if (block.type === 'rule') return [st.dim('─'.repeat(Math.min(max, 40)))];
  if (block.type === 'table') return table(block.lines, max, st);
  const out = [];
  let paragraph = '';
  let indent = { first: '', rest: '' };
  const flush = () => { if (paragraph) out.push(...wrap(inline(paragraph, st), max, { ...indent, mark: st.flow })); paragraph = ''; };
  for (const line of block.lines) {
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (item) {
      flush();
      const pad = ' '.repeat(Math.min(12, item[1].replace(/\t/g, '    ').length));
      const mark = /\d/.test(item[2]) ? item[2] : '•';
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
      indent = { first: pad + mark + ' ', rest: pad + ' '.repeat(mark.length + 1) };
      paragraph = task ? (task[1] === ' ' ? '[ ] ' : '[x] ') + task[2] : item[3];
    } else if (quote) {
      flush();
      indent = { first: st.dim('│ '), rest: st.dim('│ ') };
      paragraph = quote[1];
    } else {
      if (!paragraph) indent = { first: '', rest: '' };
      paragraph += (paragraph ? ' ' : '') + line.trim();
      if (/ {2,}$|\\$/.test(line)) { paragraph = paragraph.replace(/\\$/, ''); flush(); indent = { first: indent.rest, rest: indent.rest }; }
    }
  }
  flush();
  return out;
}

module.exports = { splitBlocks, renderBlock, isCommand, signature, inline };
