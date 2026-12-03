import { describe, it, expect } from 'vitest';
import sandbox from '../src/bridge/sandbox.js';

const env = { USERPROFILE: 'C:\\Users\\me', TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp', TMP: 'C:\\Users\\me\\AppData\\Local\\Temp', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' };
const root = 'C:\\Users\\me\\LLM2Shell\\projects\\app';
const opts = { root, cwd: root, platform: 'win32', env, home: 'C:\\Users\\me' };
const check = (cmd, extra) => sandbox.check(cmd, { ...opts, ...extra });
const ok = (cmd, extra) => expect(check(cmd, extra), cmd).toBeNull();
const no = (cmd, extra) => { const r = check(cmd, extra); expect(r, cmd).not.toBeNull(); return r; };

describe('sandbox', () => {
  it('allows reading anywhere', () => {
    ok('Get-ChildItem C:\\Users\\me\\Desktop');
    ok('Get-Content C:\\Users\\me\\.gitconfig');
    ok('cat /etc/hosts', { platform: 'linux', root: '/home/me/app', cwd: '/home/me/app', env: { HOME: '/home/me' }, home: '/home/me' });
    ok('dir ..');
    ok('Copy-Item C:\\Users\\me\\Desktop\\a.png .\\assets\\a.png');
  });

  it('allows writing inside the folder', () => {
    ok('New-Item -ItemType Directory -Path src -Force');
    ok('Set-Content -Path index.html -Value "<h1>hi</h1>"');
    ok('echo hi > notes.txt');
    ok('"x" | Out-File -FilePath .\\out\\log.txt -Append');
    ok('mkdir -p a/b && touch a/b/c.txt');
    ok('Remove-Item -Recurse -Force node_modules');
    ok('npm install');
    ok('git init; git add .; git commit -m "first"');
    ok('Set-Content "$HOME\\LLM2Shell\\projects\\app\\a.txt" "hi"');
    ok('$f = Join-Path $PWD "x.txt"; Set-Content $f "hi"');
    ok('cd sub; New-Item b.txt');
    ok('python -m venv .venv; .venv\\Scripts\\pip install requests');
    ok('[IO.File]::WriteAllText("$PWD\\a.txt", "x")');
  });

  it('allows the temp folder', () => {
    ok('Set-Content $env:TEMP\\scratch.txt "x"');
    ok('Remove-Item -Recurse "$env:TEMP\\build-cache"');
    ok('echo x > %TEMP%\\a.txt');
  });

  it('ignores stream merges and the null device', () => {
    ok('npm test 2>&1');
    ok('Get-Process > $null');
    ok('dir > nul');
    ok('ls *> $null');
  });

  it('blocks writes outside the folder', () => {
    const r = no('Set-Content C:\\Users\\me\\Desktop\\a.txt "hi"');
    expect(r.target).toBe('C:\\Users\\me\\Desktop\\a.txt');
    expect(r.reason).toMatch(/outside this chat's folder/);
    no('echo hi > ..\\other.txt');
    no('New-Item -ItemType Directory -Path ~\\Documents\\x');
    no('Remove-Item -Recurse C:\\Users\\me\\Downloads\\old');
    no('rm -rf ../sibling');
    no('mkdir D:\\data');
    no('Copy-Item .\\a.txt C:\\Users\\me\\Desktop\\');
    no('Move-Item C:\\Users\\me\\Desktop\\a.txt .');
    no('cd ..; Set-Content x.txt "hi"');
    no('Invoke-WebRequest https://example.com/a.zip -OutFile C:\\Users\\me\\a.zip');
    no('curl -o C:\\Users\\me\\a.zip https://example.com/a.zip');
    no('$dir = "C:\\Users\\me\\Desktop"; New-Item "$dir\\x.txt"');
    no('[IO.File]::WriteAllText("C:\\Users\\me\\a.txt", "x")');
    no('cmd /c "echo hi > C:\\Users\\me\\a.txt"');
    no('Expand-Archive a.zip', { cwd: 'C:\\Users\\me' });
  });

  it('blocks writes into a starting folder outside the root', () => {
    no('npm install', { cwd: 'C:\\Users\\me' });
    no('git clone https://example.com/x.git', { cwd: 'C:\\Users\\me' });
    no('touch a.txt', { cwd: 'C:\\Users\\me' });
    ok('git status', { cwd: 'C:\\Users\\me' });
  });

  it('blocks installs and settings for the whole computer', () => {
    expect(no('npm install -g typescript').reason).toMatch(/globally/);
    no('pip install requests');
    no('python -m pip install --user requests');
    no('winget install Git.Git');
    no('choco install nodejs');
    no('Install-Module PSReadLine -Scope CurrentUser');
    no('setx PATH "%PATH%;C:\\tools"');
    no('git config --global user.name x');
    expect(no('Set-ItemProperty HKCU:\\Software\\X -Name a -Value 1').reason).toMatch(/registry/);
    no('[Environment]::SetEnvironmentVariable("X", "1", "User")');
    ok('git config user.name x');
    ok('pip install --target .\\lib requests');
  });

  it('skips text inside here-strings and heredocs', () => {
    ok("Set-Content index.html @'\n<a href=\"x\">C:\\Users\\me\\Desktop > y</a>\n'@");
    ok("cat > notes.md <<'EOF'\nrm -rf /home/me\necho > /etc/x\nEOF", { platform: 'linux', root: '/home/me/app', cwd: '/home/me/app', env: { HOME: '/home/me' }, home: '/home/me' });
  });

  it('works with POSIX paths', () => {
    const lx = { platform: 'linux', root: '/home/me/app', cwd: '/home/me/app', env: { HOME: '/home/me' }, home: '/home/me', tmp: '/tmp' };
    ok('echo hi > ./a.txt', lx);
    ok('echo hi > /tmp/a.txt', lx);
    no('echo hi > ~/a.txt', lx);
    no('cp a.txt /home/me/Desktop/', lx);
  });

  it('does nothing without a root', () => {
    expect(sandbox.check('rm -rf C:\\x', { cwd: 'C:\\', platform: 'win32', env })).toBeNull();
  });
});
