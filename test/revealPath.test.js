import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// revealPath() from desktop/main.js, run with a stand-in for Electron's shell.
const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
const src = /function expandUserPath[\s\S]*?\nfunction revealPath[\s\S]*?\n}\n/.exec(main)[0];
const calls = [];
const shell = {
  openPath: (p) => { calls.push(['openPath', p]); return Promise.resolve(''); },
  showItemInFolder: (p) => { calls.push(['showItemInFolder', p]); }
};
const revealPath = new Function('fs', 'path', 'os', 'shell', 'process', src + '; return revealPath;')(fs, path, os, shell, process);

describe('opening a path the AI mentioned', () => {
  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-reveal-'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('opens a folder, and only selects a file in its folder (never opens it)', () => {
    calls.length = 0;
    expect(revealPath(dir)).toMatchObject({ ok: true, missing: false });
    expect(revealPath(path.join(dir, 'notes.txt'))).toMatchObject({ ok: true });
    expect(calls).toEqual([['openPath', dir], ['showItemInFolder', path.join(dir, 'notes.txt')]]);
  });

  it('opens the nearest folder that exists when the place is not there', () => {
    calls.length = 0;
    const r = revealPath(path.join(dir, 'later', 'deeper', 'file.md') + '.');
    expect(r).toMatchObject({ ok: true, missing: true, opened: dir });
    expect(calls).toEqual([['openPath', dir]]);
  });

  it('refuses network paths and paths for another kind of computer', () => {
    calls.length = 0;
    expect(revealPath('\\\\server\\share\\x')).toMatchObject({ ok: false, message: expect.stringMatching(/Network paths/) });
    expect(revealPath('//server/share')).toMatchObject({ ok: false });
    if (process.platform === 'win32') {
      expect(revealPath('/home/me/notes.md')).toMatchObject({ ok: false, message: expect.stringMatching(/another kind of computer/) });
    } else {
      expect(revealPath('C:\\Users\\me')).toMatchObject({ ok: false, message: expect.stringMatching(/another kind of computer/) });
    }
    expect(revealPath('')).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it('understands ~ and environment variables', () => {
    calls.length = 0;
    expect(revealPath('~')).toMatchObject({ ok: true, opened: os.homedir() });
    if (process.platform === 'win32') expect(revealPath('%TEMP%')).toMatchObject({ ok: true });
  });
});
