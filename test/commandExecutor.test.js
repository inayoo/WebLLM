const CommandExecutor = require('../src/bridge/commandExecutor');

const isWin = process.platform === 'win32';

describe('CommandExecutor (real child process)', () => {
  it('captures stdout and a zero exit code', async () => {
    const ex = new CommandExecutor();
    const cmd = isWin ? 'Write-Output "hello-awt"' : 'echo hello-awt';
    const res = await ex.run({ command: cmd, timeout: 30000 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('hello-awt');
    expect(res.timedOut).toBe(false);
  }, 40000);

  it('separates stdout and stderr', async () => {
    const ex = new CommandExecutor();
    const cmd = isWin
      ? 'Write-Output "OUT-LINE"; [Console]::Error.WriteLine("ERR-LINE")'
      : 'echo OUT-LINE; echo ERR-LINE 1>&2';
    const res = await ex.run({ command: cmd, timeout: 30000 });
    expect(res.stdout).toContain('OUT-LINE');
    expect(res.stderr).toContain('ERR-LINE');
    // Ensure they are not mixed into each other.
    expect(res.stdout).not.toContain('ERR-LINE');
    expect(res.stderr).not.toContain('OUT-LINE');
  }, 40000);

  it('returns the real non-zero exit code', async () => {
    const ex = new CommandExecutor();
    const cmd = isWin ? 'exit 3' : 'exit 3';
    const res = await ex.run({ command: cmd, timeout: 30000 });
    expect(res.exitCode).toBe(3);
  }, 40000);

  it('streams output through onData', async () => {
    const ex = new CommandExecutor();
    let streamed = '';
    const cmd = isWin ? 'Write-Output "stream-me"' : 'echo stream-me';
    await ex.run({ command: cmd, timeout: 30000, onData: (d) => { streamed += d; } });
    expect(streamed).toContain('stream-me');
  }, 40000);

  it('refuses a command with an unterminated quote instead of spawning it', async () => {
    const ex = new CommandExecutor();
    const cmd = 'ssh myserver "systemctl status nginx --no-pager';
    let streamed = '';
    const res = await ex.run({ command: cmd, timeout: 30000, onData: (d) => { streamed += d; } });

    expect(res.invalid).toBe(true);
    expect(res.exitCode).toBe(-1);
    expect(res.stderr).toContain('Refusing to run');
    expect(res.stderr).toContain('unterminated');
    // Nothing was executed, so there is no parser dump from the shell.
    expect(res.stderr).not.toContain('ParserError');
    expect(streamed).toContain('Refusing to run');
  }, 40000);

  it('still runs a multi-line quoted command', async () => {
    const ex = new CommandExecutor();
    const cmd = isWin
      ? 'Write-Output "line one;\nline two"'
      : 'echo "line one;\nline two"';
    const res = await ex.run({ command: cmd, timeout: 30000 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('line one');
    expect(res.stdout).toContain('line two');
  }, 40000);
});

describe('CommandExecutor: honest results', () => {
  it('drops PowerShell bookkeeping around an error and keeps the message', () => {
    const raw = [
      "Get-Item : Cannot find path 'C:\\x\\nothing' because it does not",
      'exist.',
      'At C:\\Users\\me\\AppData\\Local\\Temp\\awt_1796359686002_55h4hrzjrgk.ps1:1 char:1',
      '+ Get-Item nothing',
      '+ ~~~~~~~~~~~~~~~~',
      '    + CategoryInfo          : ObjectNotFound: (C:\\x\\nothing:String) [Get-Item], ItemNotFoundExcep',
      '   tion',
      '    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand',
      ''
    ].join('\n');
    expect(CommandExecutor.cleanPowerShellErrors(raw).trim()).toBe("Get-Item : Cannot find path 'C:\\x\\nothing' because it does not\nexist.");
    // Other text is left alone.
    expect(CommandExecutor.cleanPowerShellErrors('fatal: not a git repository\n')).toBe('fatal: not a git repository\n');
  });

  (isWin ? it : it.skip)('reports a failed last PowerShell command as failed, not exit 0', async () => {
    const ex = new CommandExecutor();
    const missing = await ex.run({ command: 'Get-Item this-file-is-not-here-' + Date.now(), timeout: 30000 });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('Cannot find path');
    expect(missing.stderr).not.toMatch(/awt_\w+\.ps1|CategoryInfo|FullyQualifiedErrorId/);
    const native = await ex.run({ command: 'cmd /c exit 7', timeout: 30000 });
    expect(native.exitCode).toBe(7);
    const fine = await ex.run({ command: 'Get-Item this-file-is-not-here; Write-Output done', timeout: 30000 });
    expect(fine.exitCode).toBe(0);
  }, 60000);
});
