'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What the AI writes and does, as terminal lines. Finished parts go out
 * through print(), once; live() gives the part still changing.
 */

const { wrap, cut, clean, indent } = require('./text');
const { splitBlocks, renderBlock, isCommand, signature } = require('./markdown');
const { follow } = require('./actions');

const OUTPUT_LINES = 5;  // of a command's output
const COMMAND_LINES = 4; // of a long command
const EDIT_LINES = 8;    // of what changed in a file
const STEPS = 8;

const seconds = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  return s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
};
const brief = (ms) => (ms < 9950 ? (ms / 1000).toFixed(1) + 's' : seconds(ms));

class Transcript {
  /** @param {{ st: object, columns: () => number, print: (lines: string[], again: () => string[]) => void }} deps */
  constructor({ st, columns, print }) {
    this.st = st;
    this.columns = columns;
    // Out it goes, with what makes it again when the window changes.
    this.put = (make) => print(make(), make);
    this.agentic = true;
    this.reset();
  }
  reset() { this.replies = new Map(); this.sizes = new Map(); this.current = null; this.run = null; this.lastRun = null; this.answer = ''; }
  get max() { return this.columns() - 1; }

  user(text) {
    const st = this.st;
    this.put(() => {
      const lines = clean(text).split('\n').flatMap((l) => wrap(l, this.max, { first: '  ', rest: '  ', mark: this.st.flow }));
      lines[0] = st.blue('› ') + st.bold(lines[0].slice(2));
      return [...lines, ''];
    });
  }
  note(text, color = 'dim') { this.put(() => [...String(text).split('\n').flatMap((l) => wrap(this.st[color](clean(l)), this.max, { first: '  ', rest: '  ', mark: this.st.flow })), '']); }
  problem(text) {
    this.settle();
    this.put(() => [...wrap(clean(text), this.max, { first: this.st.red('● '), rest: '  ', mark: this.st.flow }), '']);
  }

  // ------------------------------------------------------------- replies
  reply(msg) {
    let r = this.replies.get(msg.id);
    if (!r) {
      if (this.current && !this.current.done) this.flush(this.current, true);
      r = { id: msg.id, sent: [], started: false, done: false, blocks: [], thinking: '', command: null };
      this.replies.set(msg.id, r);
    }
    this.sizes.set(msg.id, (msg.markdown || '').length + (msg.thinking || '').length);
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
  lines(started, block) {
    const body = renderBlock(block, this.max - 2, this.st);
    return body.map((l, i) => indent(i || started ? '  ' : '● ', l));
  }
  block(r, block) {
    const started = r.started;
    if (!this.lines(started, block).length) return;
    if (!started && r.thinkSecs >= 1) this.put(() => [this.st.dim('  Thought for ' + seconds(r.thinkSecs * 1000)), '']);
    r.started = true;
    this.put(() => [...this.lines(started, block), '']);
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
    this.sizes = new Map();
    if (text) this.answer = text;
  }
  // What the AI has written in this turn, as tokens: about four characters each.
  tokens() { let n = 0; for (const size of this.sizes.values()) n += size; return Math.round(n / 4); }

  // ------------------------------------------------------------ commands
  started({ id, command, cwd }) {
    if (this.current) { this.flush(this.current, true); this.current.command = null; this.current.ran = true; }
    const text = clean(command || '');
    this.run = { id, command: text, output: '', at: Date.now(), does: follow(text, cwd || this.cwd) };
  }
  output({ id, data }) { if (this.run && this.run.id === id) this.run.output = (this.run.output + data).slice(-400000); }
  head(run, color) {
    const st = this.st;
    const steps = [...run.does.steps, ...(run.edits || [])];
    const wide = steps.length > 1 ? 7 : 0; // verbs in a column
    const out = steps.slice(0, STEPS).flatMap((step) => (!step.file ? this.command(step, wide) : this.file(step, wide, steps.length)));
    if (steps.length > STEPS) out.push('  ' + st.dim('… ' + (steps.length - STEPS) + ' more steps'));
    return out.map((l, i) => (i ? '' : st[color]('● ')) + (i ? l : l.slice(2)));
  }
  command(step, wide) {
    const all = step.text.split('\n');
    const lines = all.slice(0, COMMAND_LINES).map((l) => cut(l, this.max - 9));
    if (all.length > COMMAND_LINES) lines.push(this.st.dim('… ' + (all.length - COMMAND_LINES) + ' more lines'));
    const verb = step.verb.padEnd(wide || step.verb.length + 2);
    return lines.map((l, i) => '  ' + (i ? ' '.repeat(verb.length) : this.st.bold(verb)) + l);
  }
  // A file: how many lines came and went, and for an edit which.
  file(step, wide, count) {
    const st = this.st;
    const size = (step.added || !step.removed ? st.green('+' + step.added) : '') + (step.removed ? (step.added ? ' ' : '') + st.red('-' + step.removed) : '');
    const head = '  ' + st.bold(step.verb.padEnd(wide || step.verb.length + 2)) + cut(clean(step.file), this.max - 24) + '  ' + (step.verb === 'Edit' && !step.lines.length ? st.dim('no change') : size);
    const most = count > 1 ? Math.max(2, Math.floor(EDIT_LINES / Math.min(count, 3))) : EDIT_LINES;
    const lines = step.lines.slice(0, most).map((l) => '    ' + st.dim(String(l.at).padStart(4) + ' ') + st[l.sign === '+' ? 'green' : 'red'](cut(l.sign + ' ' + l.text, this.max - 10)));
    if (step.lines.length > most) lines.push('    ' + st.dim('     … ' + (step.lines.length - most) + ' more'));
    return [head, ...lines];
  }
  tail(run, end) {
    const st = this.st;
    let all = clean(run.output).split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean);
    // The rest of that is for the AI.
    const app = /^Started in the background as app \d+/.exec(all[0] || '');
    if (app) { all = [app[0]]; end = ''; }
    if ((run.does.steps[0] || {}).verb === 'Stopped') end = ''; // you or the AI stopped it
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
      this.put(() => [...this.head(run, 'yellow'), this.st.yellow(cut('  └ Not run: it writes outside this folder' + (reason ? ' (' + reason + ')' : ''), this.max)), '']);
      return;
    }
    run.edits = run.does.after();
    const took = brief(ms == null ? Date.now() - run.at : ms);
    const ok = exitCode === 0 || (run.does.steps[0] || {}).verb === 'Stopped';
    const code = exitCode > 0x7fffffff ? exitCode | 0 : exitCode; // Windows says -1 as 4294967295
    const end = status === 'stopped' ? 'stopped' : timedOut ? 'timed out after ' + took : ok ? took : 'exit ' + code + ' · ' + took;
    this.lastRun = run;
    this.put(() => [...this.head(run, ok ? 'green' : 'red'), ...this.tail(run, end),
      ...(files || []).flatMap((f) => wrap(this.st.blue(clean(f)), this.max, { first: '    ', rest: '    ', mark: this.st.flow })), '']);
  }
  expand() {
    const run = this.lastRun;
    if (!run) return false;
    const lines = clean(run.output).replace(/\s+$/, '').split('\n');
    this.put(() => [this.st.bold('  $ ') + cut(run.command.split('\n')[0], this.max - 4), ...lines.slice(-2000).flatMap((l) => wrap(l, this.max, { first: '  ', rest: '  ', mark: this.st.flow })), '']);
    return true;
  }

  // ----------------------------------------------------- what is changing
  live(room) {
    const r = this.current;
    let lines = this.run ? [...this.head(this.run, 'yellow'), ...this.tail(this.run)] : [];
    // An answer can come while a command still runs.
    if (r && !r.done) {
      const block = r.blocks[this.next(r)];
      if (block && !(this.agentic && isCommand(block))) lines.push(...(lines.length ? [''] : []), ...this.lines(r.started, block));
    }
    if (lines.length > room) lines = lines.slice(-Math.max(1, room));
    return lines.length ? [...lines, ''] : [];
  }
  doing() {
    const r = this.current;
    if (this.run && (!r || r.done || !r.blocks.length)) return 'Running a command';
    if (!r || r.done) return '';
    if (!r.blocks.length) return r.thinking ? 'Thinking' : '';
    return this.agentic && isCommand(r.blocks[r.blocks.length - 1]) ? 'Writing a command' : 'Writing';
  }
}

module.exports = { Transcript, seconds };
