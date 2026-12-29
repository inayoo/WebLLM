import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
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

  // The release's own check that the version before it updates itself.
  it.skipIf(!isWin)('a release fails if the app did not update, not if only the window is missing', () => {
    const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    const lines = /( +\$ver = \[regex\][\s\S]*?did not open in the new version\.' \})/.exec(yml)[1].replace('AddMinutes(6)', 'AddSeconds(0)');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-updlog-'));
    const start = 'T startup install 0.3.34\n';
    const failed = 'T update window failed Command failed: powershell.exe\n';
    const running = 'T startup check: up to date\nT checking\nT current 0.3.34\n';
    const logs = {
      window: start + 'T update window rc=0 pid=1\n' + running + 'T window new version is open\n',
      noWindow: start + failed + running,
      background: 'T ready 0.3.34\n',
      neverOpened: start + failed,
      windowStuck: start + 'T update window rc=0 pid=1\n' + running,
      stillOld: failed + 'T startup check: up to date\nT current 0.3.32\n',
      otherVersion: 'T startup install 0.3.33\n' + failed + 'T current 0.3.33\n'
    };
    try {
      const names = Object.keys(logs);
      names.forEach((name) => fs.writeFileSync(path.join(dir, name + '.log'), logs[name]));
      const ps1 = path.join(dir, 'check.ps1');
      fs.writeFileSync(ps1, "$env:VERSION = '0.3.34'\nforeach ($name in '" + names.join("','") + "') {\n  $log = Join-Path $PSScriptRoot ($name + '.log')\n  try {\n    $out = & {\n" + lines + "\n    }\n    $name + '=ok' + $(if ($out -match '::warning::') { '+warning' })\n  } catch { $name + '=failed' }\n}\n");
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { encoding: 'utf8', timeout: 50000 });
      expect(out.trim().split(/\r?\n/)).toEqual(['window=ok', 'noWindow=ok+warning', 'background=ok',
        'neverOpened=failed', 'windowStuck=failed', 'stillOld=failed', 'otherVersion=failed']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});
