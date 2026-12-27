'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A page as pictures, and your taps and typing in it: how a phone shows a
 * sign-in or a human check (remoteAccess.js). Through the browser's debugger,
 * which also reaches the frames of other sites that such checks are in.
 */

const KEYS = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 }
};
const MAX_TEXT = 2000;
const QUALITY = 70;
const share = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null);

/**
 * @param {object} wc  Electron's webContents of the page
 * @param {object} options
 * @param {() => { width: number, height: number }} options.size  the page's size now
 * @param {(jpeg: Buffer) => Promise} [options.onFrame]  the next picture comes when it is done
 * @param {() => void} [options.onEnd]  the page went away, or something else took the debugger
 */
async function controlPage(wc, { size, onFrame, onEnd = () => {} }) {
  const bug = wc.debugger;
  bug.attach('1.3');
  let on = true;
  let down = false;
  const send = (method, params) => bug.sendCommand(method, params);
  const onMessage = (_event, method, params) => {
    if (method !== 'Page.screencastFrame') return;
    Promise.resolve(onFrame(Buffer.from(params.data, 'base64'))).catch(() => { /* the phone is gone */ })
      .then(() => (on ? send('Page.screencastFrameAck', { sessionId: params.sessionId }) : null)).catch(() => { /* so is the page */ });
  };
  const onDetach = () => { if (on) { on = false; onEnd(); } };
  bug.on('message', onMessage);
  bug.on('detach', onDetach);

  const mouse = (type, x, y, more = {}) => {
    const { width, height } = size();
    return send('Input.dispatchMouseEvent', { type, x: Math.round(x * width), y: Math.round(y * height), button: 'none', ...more });
  };
  const LEFT = { button: 'left', clickCount: 1 };
  /** Places are shares of the picture: 0 to 1 from its left and its top. */
  async function input(msg) {
    if (!on) return false;
    const x = share(msg.x);
    const y = share(msg.y);
    const placed = x !== null && y !== null;
    switch (msg.type) {
      case 'tap':
        if (!placed) return false;
        await mouse('mouseMoved', x, y);
        await mouse('mousePressed', x, y, { ...LEFT, buttons: 1 });
        await mouse('mouseReleased', x, y, LEFT);
        return true;
      case 'down': if (!placed) return false; down = true; await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y, { ...LEFT, buttons: 1 }); return true;
      case 'move': if (!placed) return false; await mouse('mouseMoved', x, y, down ? { button: 'left', buttons: 1 } : {}); return true;
      case 'up': if (!placed) return false; down = false; await mouse('mouseReleased', x, y, LEFT); return true;
      case 'scroll': {
        const { width, height } = size();
        if (!placed) return false;
        await mouse('mouseWheel', x, y, { deltaX: (Number(msg.dx) || 0) * width, deltaY: (Number(msg.dy) || 0) * height });
        return true;
      }
      case 'text': if (typeof msg.text !== 'string' || !msg.text || msg.text.length > MAX_TEXT) return false; await send('Input.insertText', { text: msg.text }); return true;
      case 'key': {
        const key = Object.hasOwn(KEYS, msg.key) ? { key: msg.key, ...KEYS[msg.key] } : null;
        if (!key) return false;
        await send('Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', ...key });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, text: undefined });
        return true;
      }
      default: return false;
    }
  }
  function stop() {
    if (!on) return;
    on = false;
    bug.off('message', onMessage);
    bug.off('detach', onDetach);
    if (wc.isDestroyed()) return;
    try { bug.detach(); } catch (_) { /* detached already */ }
  }
  try {
    // The page takes keys also while its window is not in front.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (onFrame) {
      await send('Page.enable');
      await send('Page.startScreencast', { format: 'jpeg', quality: QUALITY });
    }
  } catch (error) { stop(); throw error; }
  return { input, stop };
}

module.exports = { controlPage };
