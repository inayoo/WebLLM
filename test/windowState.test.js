import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const windowState = require('../desktop/windowState.js');

const SCREEN = [{ x: 0, y: 0, width: 1920, height: 1040 }];

describe('window state', () => {
  it('opens at the default size the first time', () => {
    expect(windowState.restore(null, SCREEN)).toEqual({ width: 1440, height: 900, maximized: false });
  });

  it('reopens at the saved size, place and maximized state', () => {
    const saved = { x: 100, y: 50, width: 1200, height: 800, maximized: true };
    expect(windowState.restore(saved, SCREEN)).toEqual({ x: 100, y: 50, width: 1200, height: 800, maximized: true });
  });

  it('keeps the size but drops a place no screen shows any more', () => {
    const saved = { x: 2500, y: 100, width: 1200, height: 800, maximized: false };
    expect(windowState.restore(saved, SCREEN)).toEqual({ width: 1200, height: 800, maximized: false });
  });

  it('never opens smaller than the window allows, and ignores a broken file', () => {
    expect(windowState.restore({ width: 300, height: 200 }, SCREEN)).toMatchObject({ width: 980, height: 620 });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-ws-')), 'window-state.json');
    fs.writeFileSync(file, '{not json');
    expect(windowState.read(file)).toBeNull();
    windowState.write(file, { x: 1, y: 2, width: 1300, height: 850, maximized: false });
    expect(windowState.read(file)).toEqual({ x: 1, y: 2, width: 1300, height: 850, maximized: false });
  });

  it('saves the normal size of a maximized window when it closes', () => {
    const handlers = {};
    let written = null;
    const win = {
      on: (e, fn) => { handlers[e] = fn; },
      isDestroyed: () => false, isMinimized: () => false, isMaximized: () => true, isFullScreen: () => false,
      getNormalBounds: () => ({ x: 10, y: 20, width: 1280, height: 820 }),
      getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1040 })
    };
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-ws-')), 'window-state.json');
    windowState.track(win, file);
    handlers.close();
    written = windowState.read(file);
    expect(written).toEqual({ x: 10, y: 20, width: 1280, height: 820, maximized: true });
  });
});
