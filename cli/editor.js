'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The message box: what the terminal sends becomes keys (readKeys), and keys
 * edit a text with a cursor (Editor). A long paste is one character of the
 * text, shown as "[Pasted 40 lines]" and put back when the message is sent. A
 * picture is one too: "[image 1]", in the text and in the message.
 */

const { graphemes, charWidth } = require('./text');

const SEQUENCES = {
  '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', 'OA': 'up', 'OB': 'down', 'OC': 'right', 'OD': 'left',
  '[H': 'home', '[F': 'end', '[1~': 'home', '[4~': 'end', '[7~': 'home', '[8~': 'end', 'OH': 'home', 'OF': 'end',
  '[5~': 'pageup', '[6~': 'pagedown', '[1;5H': 'first', '[1;5F': 'last',
  '[3~': 'delete', '[1;5D': 'wordleft', '[1;5C': 'wordright', '[1;3D': 'wordleft', '[1;3C': 'wordright', b: 'wordleft', f: 'wordright',
  v: 'pasteimage', '\r': 'newline', '\n': 'newline', '[13;2u': 'newline', '[27;2;13~': 'newline', '\x7f': 'deleteword', '\b': 'deleteword', '[3;5~': 'deletenext'
};
const CONTROLS = {
  '\r': 'enter', '\n': 'newline', '\t': 'tab', '\x7f': 'backspace', '\b': 'backspace', '\x01': 'home', '\x05': 'end', '\x02': 'left', '\x06': 'right',
  '\x03': 'interrupt', '\x04': 'eof', '\x0b': 'killend', '\x0c': 'redraw', '\x0f': 'expand', '\x10': 'up', '\x0e': 'down', '\x15': 'killstart', '\x16': 'pasteimage', '\x17': 'deleteword', '\x1a': 'undo'
};

// The mouse: { name: 'wheel', by } or { name: 'press' | 'drag' | 'release', button, x, y, ctrl }.
function mouseKey([, code, x, y, end]) {
  const n = Number(code);
  if (n & 64) return n & 2 ? null : { name: 'wheel', by: n & 1 ? 1 : -1 };
  return { name: end === 'm' ? 'release' : n & 32 ? 'drag' : 'press', button: n & 3, x: x - 1, y: y - 1, ctrl: Boolean(n & 16) };
}

// Turns what arrives into keys: { name } or { name: 'text' | 'paste', text }.
// Enter waits a moment: when more text follows at once it was a line break in
// something pasted into a terminal that does not mark pastes.
function readKeys(onKey, { delay = 18, later = setTimeout, cancel = clearTimeout } = {}) {
  let pasting = null;
  let timer = null;
  let held = ''; // an Escape or an Enter that may be part of something longer
  const PASTE_ON = '\x1b[200~';
  const PASTE_OFF = '\x1b[201~';
  const release = () => {
    const was = held;
    held = '';
    timer = null;
    if (was === '\x1b' || was === '\r') onKey({ name: was === '\r' ? 'enter' : 'escape' });
  };
  return function feed(chunk) {
    let s = held + String(chunk);
    const afterEnter = held === '\r';
    held = '';
    if (timer) { cancel(timer); timer = null; }
    let text = '';
    const flush = () => { if (text) onKey({ name: 'text', text }); text = ''; };
    // Enter, then more text in the same breath: a pasted line break.
    const pastedBreak = (i) => i + 1 < s.length && !/[\x00-\x08\x0b-\x1f]/.test(s[i + 1]);
    if (afterEnter && !pastedBreak(0)) { onKey({ name: 'enter' }); s = s.slice(1); }
    for (let i = 0; i < s.length;) {
      if (pasting !== null) {
        const end = s.indexOf(PASTE_OFF, i);
        pasting += s.slice(i, end === -1 ? undefined : end);
        if (end === -1) return;
        flush();
        onKey({ name: 'paste', text: pasting.replace(/\r\n?/g, '\n') });
        pasting = null;
        i = end + PASTE_OFF.length;
        continue;
      }
      const c = s[i];
      if (c === '\x1b') {
        flush();
        if (s.startsWith(PASTE_ON, i)) { pasting = ''; i += PASTE_ON.length; continue; }
        if (i + 1 === s.length) { held = '\x1b'; break; }
        const mouse = /^\[<(\d+);(\d+);(\d+)([Mm])/.exec(s.slice(i + 1));
        if (mouse) {
          const key = mouseKey(mouse);
          if (key) onKey(key);
          i += 1 + mouse[0].length;
          continue;
        }
        if (/^\[<?[\d;]*$/.test(s.slice(i + 1))) { held = s.slice(i); break; } // the rest is on its way
        const m = /^(?:\[[0-9;]*[ -/]*[@-~]|O[A-Z]|[\s\S])/.exec(s.slice(i + 1));
        if (m[0] === '\x1b') { onKey({ name: 'escape' }); i += 1; continue; }
        if (SEQUENCES[m[0]]) onKey({ name: SEQUENCES[m[0]] });
        i += 1 + m[0].length;
        continue;
      }
      if (c === '\r') {
        flush();
        if (pastedBreak(i)) { onKey({ name: 'newline' }); if (s[i + 1] === '\n') i += 1; }
        else if (i + 1 === s.length) { held = '\r'; break; } else onKey({ name: 'enter' });
        i += 1;
        continue;
      }
      if (c < ' ' || c === '\x7f') { flush(); if (CONTROLS[c]) onKey({ name: CONTROLS[c] }); i += 1; continue; }
      text += c;
      i += 1;
    }
    flush();
    if (held) timer = later(release, delay);
  };
}

const PASTE_BASE = 0xe000; // private-use characters stand for pastes and pictures
const PASTE_LINES = 6;
const imageMark = (n) => '[image ' + n + ']';
const isPaste = (g) => { const c = g.codePointAt(0); return c >= PASTE_BASE && c < PASTE_BASE + 0x1000; };

class Editor {
  constructor(history = []) {
    this.history = history;
    this.pastes = [];
    this.clear();
  }
  clear() { this.parts = []; this.at = 0; this.back = this.history.length; this.draft = null; this.goal = null; this.pastes = []; }
  get text() { return this.parts.join(''); }
  pasted(g) { return isPaste(g) ? this.pastes[g.codePointAt(0) - PASTE_BASE] : null; }
  // The message as it is sent: pastes put back, and pictures named.
  get full() { return this.parts.map((g) => { const p = this.pasted(g); return p === null ? g : p.n ? imageMark(p.n) : p; }).join(''); }
  // The same for the earlier messages, which do not keep their pictures.
  get words() { return this.parts.map((g) => { const p = this.pasted(g); return p === null ? g : p.n ? '' : p; }).join(''); }
  get images() { return this.parts.map((g) => this.pasted(g)).filter((p) => p && p.n); }
  // images: those the text names, to be pictures again.
  set(text, images = []) {
    this.parts = String(text).split(/(\[image \d+\])/).flatMap((piece) => {
      const image = images.find((i) => imageMark(i.n) === piece);
      return image ? [this.mark(image)] : graphemes(piece);
    });
    this.at = this.parts.length;
    this.goal = null;
  }
  mark(what) { this.pastes.push(what); return String.fromCodePoint(PASTE_BASE + this.pastes.length - 1); }
  /** @param {{ n: number, name: string, type: string, data: string }} image */
  image(image) {
    this.parts.splice(this.at, 0, this.mark(image), ' ');
    this.at += 2;
    this.goal = null;
  }
  insert(text) {
    const parts = graphemes(String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f\ue000-\uefff]/g, ''));
    this.parts.splice(this.at, 0, ...parts);
    this.at += parts.length;
    this.goal = null;
  }
  paste(text) {
    if (text.split('\n').length <= PASTE_LINES && text.length < 1000) { this.insert(text); return; }
    this.parts.splice(this.at, 0, this.mark(text));
    this.at += 1;
  }
  shown(g) {
    const pasted = this.pasted(g);
    if (pasted === null) return g;
    if (pasted.n) return imageMark(pasted.n);
    const lines = pasted.split('\n').length;
    return lines > 1 ? '[Pasted ' + lines + ' lines]' : '[Pasted text]';
  }
  wordStart() {
    let i = this.at;
    while (i > 0 && /\s/.test(this.parts[i - 1])) i--;
    while (i > 0 && !/\s/.test(this.parts[i - 1])) i--;
    return i;
  }
  wordEnd() {
    let i = this.at;
    while (i < this.parts.length && /\s/.test(this.parts[i])) i++;
    while (i < this.parts.length && !/\s/.test(this.parts[i])) i++;
    return i;
  }
  remove(from, to) { this.parts.splice(from, to - from); this.at = from; this.goal = null; }

  size(g) { return isPaste(g) ? this.shown(g).length : charWidth(g); }
  // The rows of the text at a width, and where the cursor is. A word that does
  // not fit goes to the next row, one longer than a row breaks anywhere. Spaces
  // at the end of a row stay there, those past the edge out of sight.
  layout(max) {
    const { parts } = this;
    const starts = [0];
    let col = 0;
    let word = 0; // where the next row can start
    parts.forEach((g, i) => {
      if (g === '\n') { starts.push(i + 1); col = 0; return; }
      const w = this.size(g);
      if (g === ' ') { col += w; word = i + 1; return; }
      const alone = isPaste(g) || w > 1; // a paste, an emoji, a Chinese character
      if (alone) word = i;
      while (col && col + w > max) {
        const from = word > starts[starts.length - 1] ? word : i;
        starts.push(from);
        col = parts.slice(from, i).reduce((n, p) => n + this.size(p), 0);
      }
      col += w;
      if (alone) word = i + 1;
    });
    let cursor = { row: 0, col: 0 };
    const rows = starts.map((start, row) => {
      const end = row + 1 < starts.length ? starts[row + 1] : parts.length;
      let text = '';
      let at = 0;
      for (let i = start; i <= end; i++) {
        if (i === this.at && (i < end || end === parts.length)) cursor = { row, col: Math.min(at, max) };
        if (i === end || parts[i] === '\n') continue;
        const w = this.size(parts[i]);
        if (parts[i] !== ' ' || at + w <= max) text += this.shown(parts[i]);
        at += w;
      }
      return text;
    });
    return { rows, starts, cursor };
  }
  // Up and down move between rows, and at the edge through earlier messages.
  vertical(step, max) {
    const { rows, starts, cursor } = this.layout(max);
    const to = cursor.row + step;
    if (to >= 0 && to < rows.length) {
      const goal = this.goal == null ? cursor.col : this.goal;
      const end = to + 1 < starts.length ? starts[to + 1] - (this.parts[starts[to + 1] - 1] === '\n' ? 1 : 0) : this.parts.length;
      let col = 0;
      let i = starts[to];
      while (i < end && col < goal) { col += this.size(this.parts[i]); i++; }
      if (i === end && to + 1 < starts.length && this.parts[i - 1] !== '\n' && i === starts[to + 1]) i--;
      this.at = Math.max(starts[to], i);
      this.goal = goal;
      return true;
    }
    const next = this.back + step;
    if (next < 0 || next > this.history.length) return false;
    if (this.back === this.history.length) this.draft = this.parts;
    this.back = next;
    if (next === this.history.length) { this.parts = this.draft || []; this.at = this.parts.length; } else this.set(this.history[next]);
    return true;
  }
  key(key, max) {
    switch (key.name) {
      case 'text': this.insert(key.text); return true;
      case 'paste': this.paste(key.text); return true;
      case 'newline': this.insert('\n'); return true;
      case 'left': this.at = Math.max(0, this.at - 1); this.goal = null; return true;
      case 'right': this.at = Math.min(this.parts.length, this.at + 1); this.goal = null; return true;
      case 'wordleft': this.at = this.wordStart(); this.goal = null; return true;
      case 'wordright': this.at = this.wordEnd(); this.goal = null; return true;
      case 'home': while (this.at > 0 && this.parts[this.at - 1] !== '\n') this.at--; this.goal = null; return true;
      case 'end': while (this.at < this.parts.length && this.parts[this.at] !== '\n') this.at++; this.goal = null; return true;
      case 'backspace': if (this.at) this.remove(this.at - 1, this.at); return true;
      case 'delete': if (this.at < this.parts.length) this.remove(this.at, this.at + 1); return true;
      case 'deleteword': this.remove(this.wordStart(), this.at); return true;
      case 'deletenext': this.remove(this.at, this.wordEnd()); return true;
      case 'killstart': { const to = this.at; this.key({ name: 'home' }); this.remove(this.at, to); return true; }
      case 'killend': { const from = this.at; this.key({ name: 'end' }); const to = this.at; this.remove(from, to); return true; }
      case 'up': return this.vertical(-1, max);
      case 'down': return this.vertical(1, max);
      default: return false;
    }
  }
}

module.exports = { readKeys, Editor, imageMark };
