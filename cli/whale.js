'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * DeepSeek's whale, which shows what DeepSeek does: it swims while DeepSeek
 * works, thinks, waits for a command, and falls asleep when there is nothing
 * to do. Drawn from the outlines of DeepSeek's logo, moved a little for each
 * picture, in blocks of which four fit in one character.
 */

const OUTLINES = {
  body: 'M33.75 4.32C33.39 4.14 33.23 4.48 33.02 4.65C32.95 4.7 32.89 4.78 32.83 4.84C32.31 5.4 31.69 5.77 30.89 5.73C29.72 5.66 28.72 6.03 27.84 6.93C27.65' +
    ' 5.82 27.02 5.16 26.07 4.74C25.58 4.52 25.07 4.3 24.73 3.82C24.48 3.48 24.42 3.1 24.3 2.73C24.22 2.5 24.14 2.27 23.88 2.23C23.6 2.19 23.49 2.43 23.38' +
    ' 2.62C22.94 3.43 22.77 4.32 22.78 5.22C22.82 7.25 23.68 8.87 25.38 10.01C25.57 10.15 25.62 10.28 25.56 10.47C25.44 10.87 25.31 11.25 25.19 11.65C25.11' +
    ' 11.9 24.99 11.95 24.72 11.84C23.79 11.45 22.98 10.88 22.27 10.18C21.06 9.01 19.96 7.72 18.6 6.71C18.28 6.47 17.96 6.25 17.63 6.04C16.24 4.69 17.81' +
    ' 3.58 18.17 3.45C18.56 3.31 18.31 2.84 17.08 2.84C15.84 2.85 14.72 3.26 13.28 3.81C13.07 3.89 12.85 3.95 12.62 4C11.32 3.75 9.97 3.7 8.55 3.86C5.89' +
    ' 4.16 3.76 5.41 2.2 7.56C0.32 10.15 -0.12 13.08 0.42 16.14C0.99 19.37 2.64 22.04 5.17 24.13C7.79 26.29 10.81 27.35 14.26 27.15C16.35 27.03 18.68 26.75' +
    ' 21.31 24.52C21.98 24.85 22.67 24.98 23.83 25.08C24.71 25.16 25.57 25.04 26.23 24.9C27.27 24.68 27.2 23.72 26.83 23.54C23.78 22.13 24.45 22.7 23.84' +
    ' 22.24C25.39 20.41 27.75 17.15 28.48 12.72C28.55 12.24 28.64 11.55 28.63 11.15C28.63 10.91 28.68 10.82 28.96 10.79C29.72 10.7 30.46 10.49 31.14 10.12' +
    'C33.11 9.04 33.91 7.27 34.1 5.15C34.12 4.83 34.09 4.49 33.75 4.32Z',
  belly: 'M16.56 23.41C13.61 21.09 12.18 20.33 11.59 20.36C11.04 20.39 11.14 21.03 11.26 21.44C11.39 21.85 11.55 22.13 11.78 22.48C11.94 22.72 12.05 23.07 11.62' +
    ' 23.34C10.67 23.92 9.02 23.14 8.94 23.1C7.02 21.97 5.41 20.47 4.28 18.43C3.19 16.46 2.55 14.35 2.45 12.1C2.42 11.55 2.58 11.36 3.12 11.26C3.83 11.13' +
    ' 4.57 11.1 5.28 11.21C8.29 11.65 10.85 12.99 13 15.13C14.23 16.34 15.16 17.79 16.11 19.21C17.13 20.71 18.22 22.15 19.62 23.32C20.11 23.74 20.5 24.05' +
    ' 20.88 24.28C19.74 24.41 17.85 24.44 16.56 23.41V23.41Z'
};
const WIDE = 34.4;
const HIGH = 29;
const FINE = 8; // points of the drawing per unit
const COLORS = { body: [77, 107, 254], belly: [222, 230, 255], lid: [16, 22, 60], pupil: [16, 22, 60], water: [58, 92, 190], drop: [140, 170, 255], sleep: [142, 145, 143], alert: [253, 214, 99] };
const BLOCKS = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█'; // by which of its quarters are full: 1 2 4 8
const SIZES = { large: 19, small: 14 }; // columns

const [NONE, BODY, BELLY] = [0, 1, 2];

function polygon(d) {
  const t = d.match(/[MCHVZ]|-?[\d.]+/g);
  const out = [];
  let i = 0;
  let x = 0;
  let y = 0;
  let kind = '';
  const n = () => Number(t[i++]);
  while (i < t.length) {
    if (/[A-Z]/.test(t[i])) { kind = t[i++]; if (kind === 'Z') break; }
    if (kind === 'C') {
      const p = [x, y, n(), n(), n(), n(), n(), n()];
      for (let k = 1; k <= 6; k++) {
        const u = k / 6;
        const v = 1 - u;
        const at = (j) => v * v * v * p[j] + 3 * v * v * u * p[2 + j] + 3 * v * u * u * p[4 + j] + u * u * u * p[6 + j];
        out.push([at(0), at(1)]);
      }
      [x, y] = [p[6], p[7]];
    } else {
      if (kind !== 'V') x = n();
      if (kind !== 'H') y = n();
      out.push([x, y]);
    }
  }
  return out;
}
// What is at each point of the drawing. Made once, when it is first shown.
let points = null;
function drawing() {
  if (points) return points;
  const wide = Math.ceil(WIDE * FINE);
  const high = HIGH * FINE;
  points = { wide, high, at: new Uint8Array(wide * high) };
  for (const [name, value] of [['body', BODY], ['belly', BELLY]]) {
    const shape = polygon(OUTLINES[name]);
    for (let row = 0; row < high; row++) {
      const y = (row + 0.5) / FINE;
      const cross = [];
      shape.forEach(([x1, y1], i) => {
        const [x2, y2] = shape[(i + 1) % shape.length];
        if ((y1 > y) !== (y2 > y)) cross.push(x1 + (x2 - x1) * (y - y1) / (y2 - y1));
      });
      cross.sort((a, b) => a - b);
      for (let i = 0; i + 1 < cross.length; i += 2) {
        for (let col = Math.max(0, Math.round(cross[i] * FINE)); col < Math.min(wide, Math.round(cross[i + 1] * FINE)); col++) points.at[row * wide + col] = value;
      }
    }
  }
  return points;
}
const look = (x, y) => {
  const { wide, high, at } = drawing();
  const col = Math.floor(x * FINE);
  const row = Math.floor(y * FINE);
  return col < 0 || row < 0 || col >= wide || row >= high ? NONE : at[row * wide + col];
};

const wave = (ms, every) => Math.sin(ms / every * 2 * Math.PI);
// Of every `every` ms the last `long`: how far it is in that, or -1.
const now = (ms, every, long) => { const t = ms % every - (every - long); return t < 0 ? -1 : t / long; };
// How it moves in each mood: tail (radians), up and down, eyes, and the water.
const MOODS = {
  swim: (ms) => ({ tail: 0.34 * wave(ms, 1000), up: 0.75 * wave(ms, 2000), shut: now(ms, 5200, 200) >= 0, water: 260, spout: now(ms, 2400, 1500) }),
  think: (ms) => ({ tail: 0.14 * wave(ms, 2600), up: 0.5 * wave(ms, 3600), shut: now(ms, 3400, 200) >= 0, water: 520, float: ['·', '∘', '○'], pace: 700 }),
  wait: (ms) => ({ tail: 0.08 * wave(ms, 1800), up: 0, shut: now(ms, 2600, 200) >= 0, water: 420, side: true }),
  idle: (ms) => ({ tail: now(ms, 6500, 1500) >= 0 ? 0.3 * wave(ms, 750) : 0, up: 0.5 * wave(ms, 4200), shut: now(ms, 4300, 220) >= 0, water: 760, spout: now(ms, 17000, 1500) }),
  sleep: (ms) => ({ tail: -0.12, up: 0.75 * wave(ms, 5200) - 0.4, shut: true, water: 1200, float: ['z', 'z', 'Z'], pace: 1300 }),
  alert: (ms) => ({ tail: 0.2 * wave(ms, 700), up: 0.4 * wave(ms, 1400), shut: false, water: 420, mark: ms % 1000 < 650 })
};

/**
 * One picture of the whale.
 * @param {'large'|'small'} size
 * @param {'swim'|'think'|'wait'|'idle'|'sleep'|'alert'} mood
 * @param {number} ms  how long it has been in motion
 * @param {{ rgb?: Function, blue: (s: string) => string }} st  the styles (text.js)
 * @returns {string[]}  lines that are all as wide
 */
function whale(size, mood, ms, st) {
  const cols = SIZES[size];
  const step = WIDE / cols / 2;
  const tall = step * 2;
  const move = MOODS[mood](ms);
  const rows = Math.ceil(27.4 / tall / 2);
  const wide = cols + 3; // room for what floats beside it
  // The row above it is for what comes out of it.
  const top = -tall * 2 + 1.6;
  const dot = (px, py) => {
    const x = (px + 0.5) * step;
    let y = top + (py + 0.5) * tall + move.up;
    let sx = x;
    // The tail turns about where it starts, the more the further out.
    const far = Math.max(0, Math.min(1, (x - 22.5) / 6));
    if (far && y < 13) {
      const turn = -move.tail * far;
      const [dx, dy] = [x - 25, y - 11];
      sx = 25 + dx * Math.cos(turn) - dy * Math.sin(turn);
      y = 11 + dx * Math.sin(turn) + dy * Math.cos(turn);
    }
    // The most of what is in this quarter.
    const seen = [0, 0, 0];
    for (const ox of [-0.3, 0, 0.3]) for (const oy of [-0.3, 0, 0.3]) seen[look(sx + ox * step, y + oy * tall)]++;
    if (seen[NONE] > 4) return '';
    return seen[BELLY] >= seen[BODY] ? 'belly' : 'body';
  };
  const grid = [];
  for (let r = 0; r < rows; r++) {
    grid.push([]);
    for (let c = 0; c < wide; c++) grid[r].push({ q: [dot(c * 2, r * 2), dot(c * 2 + 1, r * 2), dot(c * 2, r * 2 + 1), dot(c * 2 + 1, r * 2 + 1)], text: '' });
  }
  const put = (r, c, text, color) => { const cell = grid[r] && grid[r][c]; if (cell && cell.q.every((q) => !q)) { cell.text = text; cell.color = color; } };
  // The eye is one character: half of it the pupil, or a line when it is shut.
  const eye = grid[Math.floor((14.6 - move.up - top) / tall / 2)][Math.floor(20.4 / step / 2)];
  Object.assign(eye, { q: ['body', 'body', 'body', 'body'], text: move.shut ? '▂' : move.side ? '▐' : '▌', color: move.shut ? 'lid' : 'pupil', under: move.shut ? 'body' : 'belly' });
  // Water beside and under it, on the last row.
  for (let c = 0; c < wide; c++) put(rows - 1, c, '~≈~-'[(c + Math.floor(ms / move.water)) % 4], 'water');
  const hole = Math.round(16 / step / 2);
  if (move.spout >= 0) {
    const s = move.spout;
    if (s > 0.1 && s < 0.9) put(0, hole, s < 0.5 ? '|' : '\'', 'drop');
    if (s > 0.3) { put(0, hole - 1, s < 0.6 ? '\\' : '.', 'drop'); put(0, hole + 1, s < 0.6 ? '/' : '.', 'drop'); }
    if (s > 0.6) { put(0, hole - 2, '\'', 'drop'); put(0, hole + 2, '\'', 'drop'); }
  }
  if (move.float) {
    // Three that rise one after the other, beside the tail.
    const at = Math.floor(ms / move.pace) % 5;
    move.float.forEach((text, i) => { if (at > i && at < 5) put(2 - i, cols + (i === 1 ? 1 : i), text, move.pace > 1000 ? 'sleep' : 'drop'); });
  }
  if (move.mark) for (let r = 0; r < 2; r++) put(r, cols + 1, '!', 'alert');
  return grid.map((row) => {
    if (!st.rgb) {
      const plain = row.map(({ q, text }) => text || BLOCKS[q.reduce((n, v, i) => n + (v && v !== 'belly' ? 1 << i : 0), 0)]).join('');
      return st.blue(plain);
    }
    let line = '';
    let on = '';
    for (const { q, text, color, under } of row) {
      let style = '';
      let char = ' ';
      if (text) { char = text; style = '38;2;' + COLORS[color].join(';') + (under ? ';48;2;' + COLORS[under].join(';') : ''); } else {
        // Two colours fit in one character: the two there is most of.
        const many = [...new Set(q)].sort((a, b) => q.filter((v) => v === b).length - q.filter((v) => v === a).length || (a ? -1 : 1));
        const [front, back] = many[0] ? many : [many[1], many[0]];
        if (front) {
          char = BLOCKS[q.reduce((n, v, i) => n + (v === front || (v && v !== back && !back) ? 1 << i : 0), 0)];
          style = '38;2;' + COLORS[front].join(';') + (back ? ';48;2;' + COLORS[back].join(';') : '');
        }
      }
      if (style !== on) { line += (on ? '\x1b[39;49m' : '') + (style ? '\x1b[' + style + 'm' : ''); on = style; }
      line += char;
    }
    return line + (on ? '\x1b[39;49m' : '');
  });
}

module.exports = { whale, SIZES };
