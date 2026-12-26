import { describe, it, expect } from 'vitest';
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SRC = path.join(__dirname, '../src/bridge').replace(/\\/g, '/');

// In a process of its own, where nothing has changed the setting before.
function run(code, cwd) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(name)) delete env[name];
  return JSON.parse(cp.execFileSync(process.execPath, ['-e', code], { cwd, env, encoding: 'utf8', windowsHide: true }).trim().split('\n').pop());
}

describe.runIf(process.platform === 'win32')('programs that lie in the project', () => {
  it('do not run in place of git and PowerShell, and commands see the usual environment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-own-'));
    try {
      cp.execFileSync('git', ['init', '-q', dir], { cwd: os.homedir(), windowsHide: true });
      // Another program under those names: it knows neither's options.
      for (const name of ['git.exe', 'powershell.exe']) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(dir, name));
      const at = JSON.stringify(dir);
      const planted = run(`const r = require('child_process').spawnSync('git', ['rev-parse', '--git-dir'], { cwd: ${at} }); console.log(JSON.stringify(r.status))`, dir);
      expect(planted).not.toBe(0); // what this is about
      expect(run(`require('${SRC}/gitInfo.js').info(${at}).then((r) => console.log(JSON.stringify(Boolean(r))))`, dir)).toBe(true);
      const result = run(`const E = require('${SRC}/commandExecutor.js'); new E().run({ cwd: ${at}, command: 'Write-Output "[$env:NoDefaultCurrentDirectoryInExePath]"' }).then((r) => console.log(JSON.stringify(r)))`, dir);
      expect(result).toMatchObject({ exitCode: 0 });
      expect(result.stdout.trim()).toBe('[]');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
});
