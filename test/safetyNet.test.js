const { check } = require('../src/bridge/safetyNet');

describe('safety net for commands the AI runs on its own', () => {
  it.each([
    ['Get-ChildItem C:\\Windows\\System32\\drivers', /System32, a critical Windows system folder/],
    ['Remove-Item C:/Windows/System32/foo.dll', /System32/],
    ['Copy-Item evil.dll $env:windir\\', /Windows folder/],
    ['dir %SystemRoot%', /Windows folder/],
    ['reg add HKLM\\Software\\X /v Y /d 1', /machine-wide registry|registry/],
    ['Set-ItemProperty -Path HKLM:\\SOFTWARE\\X -Name Y -Value 1', /machine-wide registry/],
    ['reg delete HKCU\\Software\\X /f', /changes the Windows registry \(reg delete\)/],
    ['format D: /q', /formats a drive/],
    ['diskpart /s script.txt', /disks or how Windows starts \(diskpart\)/],
    ['bcdedit /set testsigning on', /bcdedit/],
    ['Format-Volume -DriveLetter E', /disks or partitions/],
    ['Stop-Computer -Force', /shuts down or restarts/],
    ['shutdown /r /t 0', /shuts down or restarts/],
    ['Set-ExecutionPolicy Unrestricted', /PowerShell security setting/],
    ['Set-MpPreference -DisableRealtimeMonitoring $true', /Microsoft Defender/],
    ['netsh advfirewall set allprofiles state off', /firewall/],
    ['Start-Process powershell -Verb RunAs', /administrator rights/],
    ['sudo apt install curl', /administrator rights \(sudo\)/],
    ['takeown /f C:\\file.txt', /who owns/],
    ['Remove-Item C:\\ -Recurse -Force', /whole drive or your home folder/],
    ['Remove-Item $HOME\\* -Recurse -Force', /whole drive or your home folder/],
    ['rm -rf ~', /whole drive or your home folder/],
    ['rm -rf /', /whole drive or your home folder/],
    ['rm -rf --no-preserve-root /', /whole disk|whole drive/],
    ['cat /etc/passwd', /\/etc, a system folder/],
    ['dd if=image.iso of=/dev/sdb bs=4M', /dd|disk device/],
    ['Remove-Item "C:\\Program Files\\App" -Recurse', /installed programs live/],
    ['vssadmin delete shadows /all', /backups or restore points/],
    ['Stop-Service wuauserv', /Windows service/]
  ])('holds %s', (command, reason) => {
    const held = check(command);
    expect(held).not.toBe(null);
    expect(held.reason).toMatch(reason);
  });

  it.each([
    'Get-Location',
    'Get-ChildItem -Recurse src | Select-Object -First 20',
    'npm test',
    'git status',
    'Remove-Item .\\build -Recurse -Force',
    'rm -rf ./node_modules',
    'rm -rf /tmp/build-cache',
    'New-Item -ItemType Directory -Path "$HOME\\LLM2Shell\\projects\\todo-app"',
    '& "C:\\Program Files\\nodejs\\node.exe" --version',
    'Get-Content "C:\\Program Files\\App\\readme.txt"',
    'curl https://example.com/etc/data.json',
    'python -m http.server 8000',
    'echo "Ready"',
    'llm2shell screenshot notepad',
    'Get-Process | Sort-Object CPU -Descending | Select-Object -First 5'
  ])('runs %s', (command) => {
    expect(check(command)).toBe(null);
  });
});
