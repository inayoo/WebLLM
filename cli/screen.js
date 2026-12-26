'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The terminal: finished lines go to its scrollback, once, and stay there;
 * below them a live part (the reply being written, the message box) is drawn
 * again on every change.
 */

const { width, cut } = require('./text');

class Screen {
  constructor(out) {
    this.out = out;
    this.rows = [];     // the widths of the live lines now on screen
    this.up = 0;        // how many of them are above the cursor
    this.last = '';
    this.printed = [];
  }
  get columns() { return Math.max(20, this.out.columns || 80); }
  get height() { return Math.max(8, this.out.rows || 24); }

  // Lines for the scrollback; drawn with the next live().
  print(lines) { this.printed.push(...(Array.isArray(lines) ? lines : [lines])); this.last = ''; }

  erase() {
    if (!this.rows.length) return '';
    // After the window got narrower a line can take more rows than it did.
    const cols = this.columns;
    let up = 0;
    for (let i = 0; i < this.up; i++) up += Math.max(1, Math.ceil(this.rows[i] / cols));
    return (up ? '\x1b[' + up + 'A' : '') + '\r\x1b[J';
  }
  live(lines, cursor) {
    // One column stays free, so no line wraps by itself.
    const max = this.columns - 1;
    // More lines than the window has could not be erased again.
    const fit = lines.slice(-(this.height - 1)).map((l) => cut(l, max));
    const at = cursor && { row: cursor.row - (lines.length - fit.length), col: Math.min(cursor.col, max) };
    const key = JSON.stringify([fit, at, this.columns]);
    if (key === this.last && !this.printed.length) return;
    let s = '\x1b[?2026h\x1b[?25l' + this.erase();
    if (this.printed.length) s += this.printed.map((l) => l + '\n').join('');
    this.printed = [];
    s += fit.join('\n');
    this.rows = fit.map(width);
    this.up = Math.max(0, fit.length - 1);
    if (at && at.row >= 0) {
      const back = fit.length - 1 - at.row;
      s += (back ? '\x1b[' + back + 'A' : '') + '\r' + (at.col ? '\x1b[' + at.col + 'C' : '') + '\x1b[?25h';
      this.up = at.row;
    }
    this.last = key;
    this.out.write(s + '\x1b[?2026l');
  }
  // Leaves the terminal as a program should: nothing live, cursor shown.
  end() {
    let s = this.erase();
    if (this.printed.length) s += this.printed.map((l) => l + '\n').join('');
    this.printed = [];
    this.rows = [];
    this.up = 0;
    this.last = '';
    this.out.write(s + '\x1b[?25h');
  }
  clear() { this.rows = []; this.up = 0; this.last = ''; this.out.write('\x1b[2J\x1b[3J\x1b[H'); }
}

module.exports = { Screen };
