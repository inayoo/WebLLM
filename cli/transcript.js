'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What the AI writes and does, as terminal lines. Finished parts go out
 * through print(), once; live() gives the part still changing.
 */

const { wrap, cut, clean } = require('./text');
const { splitBlocks, renderBlock, isCommand, signature } = require('./markdown');

const OUTPUT_LINES = 5;  // of a command's output
const COMMAND_LINES = 4; // of a long command

const seconds = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  return s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
};
const brief = (ms) => (ms < 9950 ? (ms / 1000).toFixed(1) + 's' : seconds(ms));

// A command that only writes a file from a here-string is shown as that:
// the file's name, then how it starts.
function describe(command) {
  const m = /^\s*@(['"])\n([\s\S]*?)\n\1@\s*\|\s*(?:Set-Content|Out-File)\b([^\n|;]*)\s*$/i.exec(command);
  if (!m) return { verb: 'Run', text: command };
  const words = (m[3].match(/"[^"]*"|'[^']*'|\S+/g) || []);
  const flag = words.findIndex((w) => /^-(literalpath|path|filepath)$/i.test(w));
  let file = flag !== -1 ? words[flag + 1] : '';
  for (let i = 0; !file && i < words.length; i++) {
    if (/^-(nonewline|force|append)$/i.test(words[i])) continue;
    if (words[i].startsWith('-')) i++; else file = words[i];
  }
  return file ? { verb: 'Write', text: file.replace(/^["']|["']$/g, '') + '\n' + m[2] } : { verb: 'Run', text: command };
}

class Transcript {
  /** @param {{ st: object, columns: () => number, print: (lines: string[]) => void }} deps */
  constructor({ st, columns, print }) {
    this.st = st;
    this.columns = columns;
    this.print = print;
    this.agentic = true;
    this.reset();
  }
  reset() { this.replies = new Map(); this.current = null; this.run = null; this.lastRun = null; this.answer = ''; }
  get max() { return Math.min(this.columns() - 1, 120); }

  user(text) {
    const st = this.st;
    const lines = clean(text).split('\n').flatMap((l) => wrap(l, this.max, { first: '  ', rest: '  ' }));
    lines[0] = st.blue('› ') + lines[0].slice(2);
    this.print([...lines, '']);
  }
  note(text, color = 'dim') { this.print([...String(text).split('\n').flatMap((l) => wrap(this.st[color](clean(l)), this.max, { first: '  ', rest: '  ' })), '']); }
  problem(text) {
    this.settle();
    this.print([...wrap(clean(text), this.max, { first: this.st.red('● '), rest: '  ' }), '']);
  }

  // ------------------------------------------------------------- replies
  reply(msg) {
    let r = this.replies.get(msg.id);
    if (!r) {
      if (this.current && !this.current.done) this.flush(this.current, true);
      r = { id: msg.id, sent: [], started: false, done: false, blocks: [], thinking: '', command: null };
      this.replies.set(msg.id, r);
    }
    if (r.done && r.sent.length >= splitBlocks(msg.markdown).length) return; // a late copy of what is out already
    r.blocks = splitBlocks(msg.markdown);
    r.thinking = msg.thinking || '';
    r.thinkSecs = msg.thinkSecs;
    r.done = msg.done;
    this.current = r;
    if (msg.markdown) this.answer = msg.markdown;
    this.flush(r, msg.done);
  }
  // Where the blocks that are not out yet start. The finished reply can be
  // the site's own copy, whose blocks may be cut a little differently.
  next(r) {
    if (!r.sent.length) return 0;
    const now = r.blocks.map(signature);
    if (r.sent.every((s, i) => s === now[i])) return r.sent.length;
    const last = r.sent[r.sent.length - 1];
    const at = last ? now.lastIndexOf(last) : -1;
    return at !== -1 ? at + 1 : Math.min(r.sent.length, r.blocks.length);
  }
  flush(r, all) {
    const from = this.next(r);
    const to = all ? r.blocks.length : r.blocks.length - 1;
    for (let i = from; i < to; i++) {
      const block = r.blocks[i];
      r.sent.push(signature(block));
      // In Agentic mode a command shows when it runs, with its output.
      if (this.agentic && isCommand(block)) { r.command = r.ran ? null : block; continue; }
      this.block(r, block);
    }
  }
  lines(r, block) {
    const body = renderBlock(block, this.max - 2, this.st);
    return body.map((l, i) => (i || r.started ? '  ' : '● ') + l);
  }
  block(r, block) {
    const lines = this.lines(r, block);
    if (!lines.length) return;
    if (!r.started && r.thinkSecs >= 1) this.print([this.st.dim('  Thought for ' + seconds(r.thinkSecs * 1000)), '']);
    r.started = true;
    this.print([...lines, '']);
  }
  // The command of this reply was not run by itself: you are asked about it.
  held() { if (this.current) { this.flush(this.current, true); this.current.command = null; this.current.ran = true; } }
  // The turn is over, or something else comes first: nothing stays behind.
  settle() {
    const r = this.current;
    if (r) {
      this.flush(r, true);
      if (r.command) { const block = r.command; r.command = null; this.block(r, block); }
    }
    this.current = null;
    if (this.run) this.ran({ id: this.run.id, status: 'stopped' });
  }

  // Ready for the next turn; the last answer and command stay at hand.
  over(text) {
    this.settle();
    this.replies = new Map();
    if (text) this.answer = text;
  }

  // ------------------------------------------------------------ commands
  started({ id, command }) {
    if (this.current) { this.flush(this.current, true); this.current.command = null; this.current.ran = true; }
    this.run = { id, command: clean(command || ''), output: '', at: Date.now() };
  }
  output({ id, data }) { if (this.run && this.run.id === id) this.run.output = (this.run.output + data).slice(-400000); }
  head(run, color) {
    const { verb, text } = describe(run.command);
    const all = text.replace(/\s+$/, '').split('\n');
    const lines = all.slice(0, COMMAND_LINES).map((l) => cut(l, this.max - 7));
    if (all.length > COMMAND_LINES) lines.push(this.st.dim('… ' + (all.length - COMMAND_LINES) + ' more lines'));
    return lines.map((l, i) => (i ? '       ' : this.st[color]('● ') + this.st.bold(verb) + '  ') + l);
  }
  tail(run, end) {
    const st = this.st;
    const all = clean(run.output).split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean);
    const shown = all.slice(-OUTPUT_LINES);
    const hidden = all.length - shown.length;
    const out = [];
    if (hidden > 0) out.push('… ' + hidden + ' earlier line' + (hidden === 1 ? '' : 's') + (end ? ' (ctrl+o shows all)' : ''));
    out.push(...shown);
    if (end) out.push(end);
    return out.map((l, i) => st.dim(cut((i ? '    ' : '  └ ') + l, this.max)));
  }
  ran({ id, exitCode, status, ms, blocked, reason, timedOut, files }) {
    const run = this.run;
    if (!run || run.id !== id) return;
    this.run = null;
    if (blocked) {
      this.print([...this.head(run, 'yellow'), this.st.yellow(cut('  └ Not run: it writes outside this folder' + (reason ? ' (' + reason + ')' : ''), this.max)), '']);
      return;
    }
    const took = brief(ms == null ? Date.now() - run.at : ms);
    const ok = exitCode === 0;
    const end = status === 'stopped' ? 'stopped' : timedOut ? 'timed out after ' + took : ok ? took : 'exit ' + exitCode + ' · ' + took;
    this.lastRun = run;
    this.print([...this.head(run, ok ? 'green' : 'red'), ...this.tail(run, end),
      ...(files || []).flatMap((f) => wrap(this.st.blue(clean(f)), this.max, { first: '    ', rest: '    ' })), '']);
  }
  expand() {
    const run = this.lastRun;
    if (!run) return false;
    const lines = clean(run.output).replace(/\s+$/, '').split('\n');
    this.print([this.st.bold('  $ ') + cut(run.command.split('\n')[0], this.max - 4), ...lines.slice(-2000).map((l) => '  ' + l), '']);
    return true;
  }

  // ----------------------------------------------------- what is changing
  live(room) {
    const r = this.current;
    let lines = [];
    if (this.run) lines = [...this.head(this.run, 'yellow'), ...this.tail(this.run)];
    else if (r && !r.done) {
      const block = r.blocks[this.next(r)];
      if (block && !(this.agentic && isCommand(block))) lines = this.lines(r, block);
    }
    if (lines.length > room) lines = lines.slice(-Math.max(1, room));
    return lines.length ? [...lines, ''] : [];
  }
  doing() {
    if (this.run) return 'Running a command';
    const r = this.current;
    if (!r || r.done) return '';
    if (!r.blocks.length) return r.thinking ? 'Thinking' : '';
    return this.agentic && isCommand(r.blocks[r.blocks.length - 1]) ? 'Writing a command' : 'Writing';
  }
}

module.exports = { Transcript, seconds, describe };
