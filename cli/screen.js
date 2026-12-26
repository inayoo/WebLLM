'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The terminal window: the chat from the top, the message box always on the
 * last rows. Rows of the chat that no longer fit go to the terminal's own
 * scrollback, once, so the mouse wheel, search and copying work as usual.
 */

const { width, cut } = require('./text');

const CLEAR = '\x1b[2J\x1b[3J\x1b[H';

class Screen {
  constructor(out) {
    this.out = out;
    this.entries = [];  // what makes the lines of the chat, for a new width
    this.rows = [];     // its rows that are not in the scrollback yet
    this.shown = [];    // the rows now in the window
    this.cursor = '';
    this.measure();
  }
  measure() {
    this.columns = Math.max(20, this.out.columns || 80);
    this.height = Math.max(8, this.out.rows || 24);
  }
  fit(line) { return width(line) < this.columns ? line : cut(line, this.columns - 1); }

  // Adds lines to the chat. `again` makes them anew after the window changed.
  print(lines, again) {
    const list = Array.isArray(lines) ? lines : [lines];
    this.entries.push(again || (() => list));
    this.rows.push(...list.map((l) => this.fit(l)));
  }
  // An empty window: nothing of before, also not when you scroll up.
  clear() {
    this.entries = [];
    this.redraw();
  }
  // The whole chat once more, for the size the window has now.
  redraw() {
    this.measure();
    this.rows = this.entries.flatMap((make) => make()).map((l) => this.fit(l));
    this.shown = new Array(this.height).fill('');
    this.cursor = '';
    this.out.write('\x1b[?25l' + CLEAR);
  }

  set(at, line) {
    if (this.shown[at] === line) return '';
    this.shown[at] = line;
    return '\x1b[' + (at + 1) + ';1H' + line + (line.includes('\x1b') ? '\x1b[0m' : '') + '\x1b[K';
  }
  // Moves the first rows of the chat to the scrollback.
  push(count) {
    let s = '';
    for (let left = count; left > 0;) {
      const step = Math.min(left, this.height);
      for (let i = 0; i < step; i++) s += this.set(i, this.rows[i]);
      s += '\x1b[' + this.height + ';1H' + '\n'.repeat(step);
      this.shown = [...this.shown.slice(step), ...new Array(step).fill('')];
      this.rows.splice(0, step);
      left -= step;
    }
    return s;
  }
  /**
   * @param {{ upper?: string[], over?: string[], lower?: string[], cursor?: { row: number, col: number } }} parts
   *   upper: follows the chat and still changes; lower: the last rows of the
   *   window; over: lies on the chat right above them, and moves nothing.
   */
  frame({ upper = [], over = [], lower = [], cursor = null }) {
    const low = lower.slice(-(this.height - 1)).map((l) => this.fit(l));
    const room = this.height - low.length;
    const up = upper.slice(-room).map((l) => this.fit(l));
    let s = this.push(Math.min(this.rows.length, Math.max(0, this.rows.length + up.length - room)));
    const body = [...this.rows, ...up];
    while (body.length < room) body.push('');
    const lid = over.slice(-room).map((l) => this.fit(l));
    if (lid.length) body.splice(room - lid.length, lid.length, ...lid);
    [...body, ...low].forEach((line, i) => { s += this.set(i, line); });
    const row = cursor ? room + cursor.row - (lower.length - low.length) : -1;
    const at = row >= room ? '\x1b[' + (row + 1) + ';' + (Math.min(cursor.col, this.columns - 1) + 1) + 'H\x1b[?25h' : '\x1b[?25l';
    if (!s && at === this.cursor) return;
    this.cursor = at;
    this.out.write('\x1b[?2026h' + (s ? '\x1b[?25l' + s : '') + at + '\x1b[?2026l');
  }
  // Leaves the chat in the terminal and the cursor below it.
  end() {
    this.frame({ lower: [''] });
    this.out.write('\x1b[' + (this.rows.length + 1) + ';1H\x1b[J\x1b[?25h');
  }
}

module.exports = { Screen };
