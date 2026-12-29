'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Pictures on the clipboard, through Electron's `clipboard` (which has no
 * readImage or writeImage any more: it reads and writes ClipboardItems).
 */

const fs = require('fs');
const { fileURLToPath } = require('url');

const MAC_FILE = 'electron application/osclipboard;format="public.file-url"';
const FILE = 'electron application/osclipboard;format="FileNameW"';

/**
 * What is on the clipboard, for a terminal that pastes only text.
 * @returns {Promise<{ image?: string, file?: string, text?: string }>} image: base64 of a PNG
 */
async function readClipboard(clipboard) {
  for (const item of await clipboard.read()) {
    const bytes = async (type) => Buffer.from(await (await item.getType(type)).arrayBuffer());
    // A file copied in Finder. Before the picture: that is then only its icon.
    if (item.types.includes(MAC_FILE)) {
      const file = fileURLToPath((await bytes(MAC_FILE)).toString('utf8').replace(/\0+$/, ''));
      try { return { file: fs.realpathSync.native(file) }; } catch (_) { return { file }; } // Finder names it by a number
    }
    if (item.types.includes('image/png')) return { image: (await bytes('image/png')).toString('base64') };
    // A file copied in Explorer.
    if (item.types.includes(FILE)) return { file: (await bytes(FILE)).toString('utf16le').split('\0')[0] };
  }
  return { text: await clipboard.readText() };
}

/** @param {Buffer} png */
function writeImage({ clipboard, ClipboardItem }, png) {
  return clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
}

module.exports = { readClipboard, writeImage };
