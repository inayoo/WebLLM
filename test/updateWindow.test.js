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

  it('is started through WMI before the app quits to install, so it outlives the app', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
    // The install waits for the window's launcher.
    expect(main).toMatch(/showUpdateWindow\(updateState\.version\)\.then\(\(\) => \{\s*setTimeout\(\(\) => autoUpdater\.quitAndInstall\(true, true\)/);
    // Not a child of the app: Node's children end with it, and a detached
    // PowerShell has no console and never runs the script.
    const src = /function updateWindowCommand[\s\S]*?\n}\n/.exec(main)[0];
    const build = new Function('process', src + '; return updateWindowCommand;')({ pid: 4242 });
    const command = build('0.3.13', 'C:\\Temp\\webllm-update-window.ps1', "D:\\Data\\o'neil\\update.log");
    expect(command).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(command).toContain('ShowWindow = [uint16]0');
    expect(command).toContain('-File "C:\\Temp\\webllm-update-window.ps1" -Version "0.3.13" -AppPid 4242');
    // A quote in the user name is doubled inside the PowerShell string.
    expect(command).toContain("o''neil");
  });
});
