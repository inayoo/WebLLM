'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A small whale, after DeepSeek's, that sits on the message box, in a frame, and shows what
 * DeepSeek does. It shoots out water when you send something, jumps when an
 * answer is done, and falls asleep when there is nothing to do.
 * Drawn in dots, of which four fit in one character.
 */

// b: body, w: belly, e: where the eye is. Its tail in three places.
const BODIES = {
  up: [
    '............b...b...',
    '....bbbbbb..bbbbb...',
    '..bbbbbbbbbb.bbb....',
    '.bbbbbbbeebbbbbb....',
    '.bwwwwwbbbbbbbb.....',
    '..bwwwwwwbbbb.......'],
  out: [
    '................bb..',
    '....bbbbbb...bbbb...',
    '..bbbbbbbbbb.bbbbb..',
    '.bbbbbbbeebbbbbb....',
    '.bwwwwwbbbbbbbb.....',
    '..bwwwwwwbbbb.......'],
  back: [
    '...........b..b.....',
    '....bbbbbb.bbbb.....',
    '..bbbbbbbbbb.bbb....',
    '.bbbbbbbeebbbbbb....',
    '.bwwwwwbbbbbbbb.....',
    '..bwwwwwwbbbb.......'],
  // Breathing out, or about to blow.
  low: [
    '....................',
    '.....bbbb...b...b...',
    '..bbbbbbbbbb.bbbb...',
    '.bbbbbbbeebbbbbb....',
    '.bbwwwwwbbbbbbb.....',
    '..bbwwwwwwbbbb......']
};
const LEFT = 1;   // columns beside it, for what floats there
const ABOVE = 3;  // rows above it, for the water
const BODY = 3;   // its own rows
const COLUMNS = LEFT + 10;
const HOLE = LEFT * 2 + 7; // the dot the water comes from
const COLORS = { b: [77, 107, 254], w: [222, 230, 255], k: [16, 22, 60], d: [120, 190, 255], D: [196, 226, 255], z: [142, 145, 143], '!': [253, 214, 99] };
const BLOCKS = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█'; // by which of its quarters are full: 1 2 4 8

const SPLASH_MS = 2100;
const HOP_MS = 900;
const GRAVITY = 17; // dots a second, each second

// How far something is that takes `long` ms and started `at` ms ago, or -1.
const during = (at, long) => (at >= 0 && at < long ? at / long : -1);
const every = (ms, period, long) => ms % period >= period - long;
const turns = (ms, pace, poses) => poses[Math.floor(ms / pace) % poses.length];

const MOODS = {
  swim: (ms) => ({ pose: turns(ms, 170, ['up', 'out', 'up', 'back']), shut: every(ms, 3900, 200), drops: ms % 2200 }),
  think: (ms) => ({ pose: turns(ms, 900, ['up', 'up', 'out']), shut: every(ms, 3300, 200), float: '·∘○', pace: 480 }),
  wait: (ms) => ({ pose: turns(ms, 640, ['up', 'back']), shut: every(ms, 2600, 200), left: every(ms, 2900, 1200) }),
  idle: (ms) => ({ pose: every(ms, 6400, 1360) ? turns(ms, 170, ['out', 'up', 'back', 'up']) : 'up', shut: every(ms, 4300, 220), left: every(ms, 9000, 3000), drops: ms % 21000 }),
  sleep: (ms) => ({ pose: turns(ms, 1700, ['back', 'low']), shut: true, float: 'zzZ', pace: 1100 }),
  alert: (ms) => ({ pose: turns(ms, 420, ['up', 'out']), mark: ms % 1000 < 650 })
};

// Where the drops of a spout are after `ms`: shot up, apart, and down again.
function drops(ms, count, high) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = (ms - i * (high > 3 ? 34 : 45)) / 1000;
    if (t < 0) continue;
    // The same each time, but no two alike.
    const chance = (i * 0.618034) % 1;
    const up = Math.sqrt(2 * GRAVITY * high * (0.62 + 0.38 * ((i * 0.381966) % 1)));
    const y = up * t - GRAVITY * t * t / 2;
    if (y < 0) continue;
    out.push([Math.round(HOLE + (chance - 0.5) * (high > 3 ? 15 : 8) * t), Math.floor(y), i % 3 ? 'd' : 'D']);
  }
  return out;
}

/**
 * One picture of the whale.
 * @param {'swim'|'think'|'wait'|'idle'|'sleep'|'alert'} mood
 * @param {number} ms  how long it has been there
 * @param {{ rgb?: Function, blue: (s: string) => string }} st  the styles (text.js)
 * @param {{ splash?: number, hop?: number, left?: boolean }} [now]  how many ms ago
 *   it was made to blow and to jump; left: it looks at what you type
 * @returns {{ col: number, text: string, soft: boolean }[][]}  its rows, from the top: what is
 *   in each and from which column; soft: it goes behind words that are there
 */
function whale(mood, ms, st, { splash = -1, hop = -1, left = false } = {}) {
  const move = MOODS[mood](ms);
  const blow = during(splash, SPLASH_MS);
  const jump = during(hop, HOP_MS);
  if (blow >= 0) { move.pose = splash < 160 ? 'low' : turns(ms, 170, ['up', 'out']); move.shut = splash < 160 || splash > 1900; }
  else if (jump >= 0) move.pose = turns(hop, 110, ['out', 'up', 'back', 'up']);
  const awake = mood !== 'sleep' || blow >= 0;
  const rise = blow < 0 && (jump >= 0.08 && jump < 0.4 || jump >= 0.6 && jump < 0.85) ? 1 : 0;

  const wide = COLUMNS * 2;
  const high = (ABOVE + BODY) * 2;
  const dots = Array.from({ length: high }, () => new Array(wide).fill(''));
  const base = (ABOVE - rise) * 2;
  BODIES[move.pose].forEach((row, y) => [...row].forEach((dot, x) => { if (dot !== '.' && x + LEFT * 2 < wide) dots[base + y][x + LEFT * 2] = dot; }));
  const water = blow >= 0 ? drops(splash - 160, 30, 5.6) : awake && move.drops < 1300 ? drops(move.drops, 5, 1.8) : [];
  // From its back, which is the second row of dots.
  for (const [x, y, color] of water) { const row = base - y; if (row >= 0 && x >= 0 && x < wide && !dots[row][x]) dots[row][x] = color; }

  const cells = [];
  for (let r = 0; r < high / 2; r++) {
    cells.push([]);
    for (let c = 0; c < COLUMNS; c++) cells[r].push({ q: [dots[r * 2][c * 2], dots[r * 2][c * 2 + 1], dots[r * 2 + 1][c * 2], dots[r * 2 + 1][c * 2 + 1]] });
  }
  const put = (r, c, text, color) => { if (r >= 0 && !cells[r][c].q.some(Boolean)) Object.assign(cells[r][c], { text, color }); };
  if (blow < 0 && move.float) {
    // Three that rise one after the other.
    const at = Math.floor(ms / move.pace) % 5;
    [...move.float].forEach((text, i) => { if (at > i) put(ABOVE - 1 - i, LEFT + (i === 1 ? 1 : 2), text, awake ? 'D' : 'z'); });
  }
  if (blow < 0 && move.mark) put(ABOVE - 1 - rise, LEFT + 3, '!', '!');

  const style = (front, back) => '\x1b[49m\x1b[38;2;' + COLORS[front].join(';') + (back ? ';48;2;' + COLORS[back].join(';') : '') + 'm';
  return cells.map((row, r) => {
    const parts = row.map(({ q, text, color }) => {
      if (q[2] === 'e' || q[0] === 'e') {
        const char = move.shut ? '▂' : BLOCKS[(move.left || left ? 1 : 2) * (q[0] === 'e' ? 1 : 4)];
        return st.rgb ? style('k', 'b') + char : BLOCKS[15 - BLOCKS.indexOf(char === '▂' ? '▄' : char)];
      }
      if (text) return st.rgb ? style(color) + text : text;
      if (!q.some(Boolean)) return '';
      // Two colours fit in one character, or one and nothing.
      const many = [...new Set(q.filter(Boolean))].sort((a, b) => q.filter((v) => v === b).length - q.filter((v) => v === a).length);
      const back = q.every(Boolean) ? many[1] : '';
      const char = BLOCKS[q.reduce((n, v, i) => n + ((st.rgb && back ? v === many[0] : v) && (st.rgb || v !== 'w') ? 1 << i : 0), 0)];
      return st.rgb ? style(many[0], back) + char : char;
    });
    // Its water when you send something is in front of everything, like itself.
    const soft = row.map(({ q, text }) => Boolean(text) || (blow < 0 && r < ABOVE && !q.some((dot) => 'bwe'.includes(dot || ' '))));
    const runs = [];
    parts.forEach((part, c) => {
      if (!part) return;
      const last = runs.at(-1);
      if (last && last.to === c && last.soft === soft[c]) { last.text += part; last.to++; } else runs.push({ col: c, to: c + 1, text: part, soft: soft[c] });
    });
    return runs.map(({ col, text, soft: behind }) => ({ col, text: st.rgb ? text + '\x1b[39;49m' : st.blue(text), soft: behind }));
  });
}

module.exports = { whale, COLUMNS, ABOVE, BODY, SPLASH_MS, HOP_MS };
