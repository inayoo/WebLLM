'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The terminal window: the message box always on the last rows, and the chat
 * above it, which scrolls by itself. That takes a window of our own, without
 * the terminal's scrollback, and the mouse: so selecting text is done here too.
 * When it ends, the terminal is as it was, with the chat below.
 */

const { width, cut, lay, mark, slice, unmark, reflow, wordAt } = require('./text');

const CLEAR = '\x1b[2J\x1b[H';
const ON = '\x1b[?1049h\x1b[?1002h\x1b[?1006h'; // a window of our own, and the mouse
// Apple's Terminal keeps what was there before above a window of our own, and
// scrolls the message box away to show it. This takes it out, once ours is open.
const alone = () => (process.env.TERM_PROGRAM === 'Apple_Terminal' ? '\x1b[3J' : '');
const OFF = '\x1b[?1006l\x1b[?1002l\x1b[?1049l';

class Screen {
  /** @param {{ more?: (lines: number) => string }} [options]  what to say when there is more below */
  constructor(out, { more = (n) => '↓ ' + n + ' more lines' } = {}) {
    this.out = out;
    this.more = more;
    this.entries = [];  // { make, count }: what makes the lines of the chat, for a new width
    this.rows = [];     // its rows
    this.shown = [];    // the rows now in the window
    this.cursor = '';
    this.top = null;    // the first row you scrolled to; null: the end, also when more comes
    this.view = { body: [], start: 0, count: 0, below: false };
    this.selected = null; // { from, to }: places { row, col }, both in it
    this.measure();
  }
  measure() {
    this.columns = Math.max(20, this.out.columns || 80);
    this.height = Math.max(8, this.out.rows || 24);
  }
  fit(line) { return width(line) <= this.columns ? line : cut(line, this.columns); }

  start() { this.on = true; this.out.write(ON + alone()); }
  // The terminal as it was before.
  restore() {
    if (!this.on) return;
    this.on = false;
    this.out.write(OFF + '\x1b[?25h');
  }
  // Leaves the chat in the terminal and the cursor below it.
  end() {
    this.restore();
    if (this.rows.length) this.out.write(this.rows.map(unmark).map((l) => l + (l.includes('\x1b') ? '\x1b[0m' : '') + '\n').join(''));
  }

  // Adds lines to the chat. `again` makes them anew after the window changed.
  print(lines, again) {
    const list = Array.isArray(lines) ? lines : [lines];
    this.entries.push({ make: again || (() => list), count: list.length });
    this.rows.push(...list.map((l) => this.fit(l)));
  }
  // An empty window.
  clear() {
    this.entries = [];
    this.top = null;
    this.redraw();
  }
  // The whole chat once more, for the size the window has now.
  redraw() {
    this.measure();
    // You stay at the same part of the chat, though it can have other rows now.
    let left = this.top;
    let top = null;
    this.rows = [];
    for (const entry of this.entries) {
      const lines = entry.make().map((l) => this.fit(l));
      if (left !== null && top === null) {
        if (left < entry.count) top = this.rows.length + Math.min(left, Math.max(0, lines.length - 1));
        else left -= entry.count;
      }
      entry.count = lines.length;
      for (const line of lines) this.rows.push(line);
    }
    this.top = top;
    this.selected = null;
    this.shown = new Array(this.height).fill('');
    this.cursor = '';
    this.out.write('\x1b[?25l' + CLEAR + alone());
  }

  // ---------------------------------------------------------- scrolling
  scroll(lines) {
    const { body, start, count, below } = this.view;
    const last = Math.max(0, body.length - count - (below ? 1 : 0));
    const top = Math.max(0, Math.min(last, start + lines));
    this.top = top < last ? top : null;
  }
  page(pages) { this.scroll(pages * Math.max(1, this.view.count - 2)); }
  first() { this.scroll(-this.view.body.length); }
  last() { this.top = null; }

  // ---------------------------------------------------------- selecting
  // x and y are places in the window, from 0. Says if it was in the chat.
  press(x, y, words = 1) {
    this.selected = null;
    const { count, below } = this.view;
    if (below && y === count) { this.last(); return true; }
    const at = y < count ? this.place(x, y) : null;
    this.held = at;
    if (!at) return false;
    if (words === 1 || !this.view.body.length) return true;
    const line = this.view.body[at.row];
    const word = words === 2 ? wordAt(line, at.col) : { from: 0, to: width(line), text: line };
    if (word && word.text.trim()) this.selected = { from: { row: at.row, col: word.from }, to: { row: at.row, col: word.to - 1 } };
    return true;
  }
  drag(x, y) {
    if (!this.held) return;
    const { count } = this.view;
    const to = this.place(x, Math.max(0, Math.min(count - 1, y)));
    // Past an edge the chat moves along.
    if (y <= 0) this.scroll(-1); else if (y >= count) this.scroll(1);
    if (!this.selected && to.row === this.held.row && to.col === this.held.col) return;
    this.selected = { from: this.held, to };
  }
  // The text you selected.
  release() { this.held = null; return this.text(); }
  text() {
    if (!this.selected) return '';
    const [a, b] = this.range();
    return this.view.body.slice(a.row, b.row + 1)
      .map((l, i) => slice(l, i ? 0 : a.col, a.row + i === b.row ? b.col + 1 : Infinity).replace(/\s+$/, '')).join('\n').replace(/^\n+|\n+$/g, '');
  }
  word(x, y) {
    const at = y < this.view.count ? this.place(x, y) : null;
    const word = at && this.view.body.length && wordAt(this.view.body[at.row], at.col);
    return word ? word.text : '';
  }
  place(x, y) {
    const row = this.view.start + y;
    return row < this.view.body.length ? { row, col: x } : { row: Math.max(0, this.view.body.length - 1), col: this.view.body.length ? Infinity : 0 };
  }
  range() {
    const { from, to } = this.selected;
    return from.row < to.row || (from.row === to.row && from.col <= to.col) ? [from, to] : [to, from];
  }
  lit(line, row) {
    if (!this.selected) return line;
    const [a, b] = this.range();
    if (row < a.row || row > b.row) return line;
    return mark(line, row === a.row ? a.col : 0, row === b.row ? b.col + 1 : Infinity);
  }

  // ------------------------------------------------------------ drawing
  // The chat with its last rows less wide, beside the picture. A chat that does not
  // fill the window may not come down to it.
  around(rows, room, pet) {
    if (!pet) return rows;
    const beside = (n) => Math.max(0, pet.tall - pet.on - Math.max(0, room - n));
    let body = rows;
    for (let count = beside(rows.length); count > 0;) {
      body = reflow(rows, count, pet.col - 1, this.columns - 1);
      const now = beside(body.length);
      if (now <= count) break;
      count = now;
    }
    return body;
  }
  set(at, row) {
    const line = unmark(row);
    if (this.shown[at] === line) return '';
    this.shown[at] = line;
    return '\x1b[' + (at + 1) + ';1H' + line + (line.includes('\x1b') ? '\x1b[0m' : '') + (width(line) < this.columns ? '\x1b[K' : ''); // past the last column that would take it away
  }
  /**
   * @param {{ upper?: string[], over?: string[], lower?: string[], cursor?: { row: number, col: number }, pet?: { rows: object[][], col: number, on: number, tall: number } }} parts
   *   upper: follows the chat and still changes; lower: the last rows of the
   *   window; over: lies on the chat right above them, and moves nothing;
   *   pet: a picture (whale.js) that stands on row `on` of lower, at a column. The
   *   chat goes around its last `tall` rows.
   */
  frame({ upper = [], over = [], lower = [], cursor = null, pet = null }) {
    const low = lower.slice(-(this.height - 1)).map((l) => this.fit(l));
    const room = this.height - low.length;
    const body = this.around([...this.rows, ...upper.map((l) => this.fit(l))], room, pet);
    const end = Math.max(0, body.length - room);
    if (this.top !== null && this.top >= end) this.top = null;
    const below = this.top !== null && room > 1;
    const start = below ? this.top : end;
    const count = below ? room - 1 : room;
    this.view = { body, start, count, below };
    const chat = body.slice(start, start + count).map((l, i) => this.lit(l, start + i));
    while (chat.length < count) chat.push('');
    if (below) chat.push(this.fit(this.more(body.length - start - count)));
    const lid = over.slice(-room).map((l) => this.fit(l));
    if (lid.length) chat.splice(room - lid.length, lid.length, ...lid);
    const all = [...chat, ...low];
    // Not while you read back, or under the list.
    if (pet && !below && !lid.length) {
      const was = [...all];
      const top = this.height - lower.length + pet.on - pet.rows.length;
      pet.rows.forEach((runs, i) => {
        for (const { col, text, soft } of runs) {
          const [at, row] = [pet.col + col, top + i];
          if (row < 0 || (soft && slice(was[row], at, at + width(text)).trim())) continue;
          all[row] = this.fit(lay(all[row], at, text));
        }
      });
    }
    let s = '';
    all.forEach((line, i) => { s += this.set(i, line); });
    const row = cursor ? room + cursor.row - (lower.length - low.length) : -1;
    const at = row >= room ? '\x1b[' + (row + 1) + ';' + (Math.min(cursor.col, this.columns - 1) + 1) + 'H\x1b[?25h' : '\x1b[?25l';
    if (!s && at === this.cursor) return;
    this.cursor = at;
    this.out.write('\x1b[?2026h' + (s ? '\x1b[?25l' + s : '') + at + '\x1b[?2026l');
  }
}

module.exports = { Screen };
