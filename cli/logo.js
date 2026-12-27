'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The name in large letters, for the start of the terminal app: in colours
 * that run from blue to rose, with a shadow. A small one for a small window.
 */

const LARGE = {
  '>': ['███       ', '  ███     ', '    ███   ', '      ███ ', '    ███   ', '  ███     ', '███       '],
  W: ['█████   █████', ' ███     ███ ', ' ███     ███ ', ' ███  █  ███ ', ' ███ ███ ███ ', ' █████ █████ ', '  ███   ███  '],
  E: ['██████████', ' ███     █', ' ███  █   ', ' ██████   ', ' ███  █   ', ' ███     █', '██████████'],
  B: ['████████  ', ' ███  ███ ', ' ███  ███ ', ' ██████   ', ' ███  ███ ', ' ███  ███ ', '████████  '],
  L: ['█████     ', ' ███      ', ' ███      ', ' ███      ', ' ███     █', ' ███    ██', '██████████'],
  M: ['████     ████', ' ████   ████ ', ' █████ █████ ', ' ███ ███ ███ ', ' ███  █  ███ ', ' ███     ███ ', '█████   █████']
};
const SMALL = {
  '>': ['▀▄  ', ' ▄▀ ', '▀   '],
  W: ['█   █', '█▄▀▄█', '▀   ▀'],
  E: ['█▀▀▀', '█▀▀ ', '▀▀▀▀'],
  B: ['█▀▀▄', '█▀▀▄', '▀▀▀ '],
  L: ['█   ', '█   ', '▀▀▀▀'],
  M: ['█▄ ▄█', '█ ▀ █', '▀   ▀']
};
const WORD = '>WEBLLM';
const COLORS = [[77, 156, 255], [146, 124, 238], [224, 108, 140]];

function colorAt(share) {
  const at = Math.min(share, 0.9999) * (COLORS.length - 1);
  const i = Math.floor(at);
  return COLORS[i].map((c, n) => Math.round(c + (COLORS[i + 1][n] - c) * (at - i)));
}
const dark = (color) => color.map((c) => Math.round(c * 0.3 + 8));
const letters = (font, gap) => font['>'].map((_row, y) => [...WORD].map((c) => font[c][y]).join(gap));

/**
 * @param {'large'|'small'} size
 * @param {{ color?: boolean, truecolor?: boolean, blue: (s: string) => string }} st  the styles (text.js)
 * @returns {string[]}
 */
function logo(size, st) {
  let rows = letters(size === 'large' ? LARGE : SMALL, '  ');
  if (size === 'large') {
    // The shadow falls one down and one to the left.
    const face = [...rows.map((r) => ' ' + r), ' '.repeat(rows[0].length + 1)];
    rows = face.map((r, y) => [...r].map((c, x) => (c === ' ' && y > 0 && face[y - 1][x + 1] === '█' ? '░' : c)).join(''));
  }
  const wide = rows[0].length;
  return rows.map((row) => {
    const text = row.replace(/ +$/, '');
    if (!st.rgb) return st.blue(text);
    return text.replace(/[^ ]+/g, (run, at) => [...run].map((c, i) => {
      const color = colorAt((at + i) / wide);
      return c === '░' ? st.rgb(dark(color), '█') : st.rgb(color, c);
    }).join(''));
  });
}

module.exports = { logo };
