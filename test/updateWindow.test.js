import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const script = path.join(__dirname, '..', 'desktop', 'update-window.ps1');
const isWin = process.platform === 'win32';

describe('update window', () => {
  it('is plain ASCII, so Windows PowerShell reads it the same in any code page', () => {
    expect(/[^\x00-\x7f]/.test(fs.readFileSync(script, 'utf8'))).toBe(false);
  });

  it.skipIf(!isWin)('parses without errors in Windows PowerShell', () => {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:WEBLLM_PS1, [ref]$null, [ref]$e); $e.Count'],
    { encoding: 'utf8', timeout: 30000, env: { ...process.env, WEBLLM_PS1: script } });
    expect(out.trim()).toBe('0');
  }, 40000);

  it('is started by the app before it quits to install', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
    expect(main).toMatch(/showUpdateWindow\(updateState\.version\);\s*\n[\s\S]*quitAndInstall\(true, true\)/);
    expect(main).toMatch(/'-AppPid', String\(process\.pid\)/);
  });
});
