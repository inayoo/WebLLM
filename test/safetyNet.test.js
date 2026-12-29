const { check } = require('../src/bridge/safetyNet');

const env = { USERPROFILE: 'C:\\Users\\me', windir: 'C:\\Windows', TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp', APPDATA: 'C:\\Users\\me\\AppData\\Roaming', ProgramData: 'C:\\ProgramData' };
const win = { platform: 'win32', env, home: 'C:\\Users\\me', cwd: 'C:\\Users\\me\\LLM2Shell\\projects\\app' };
const linux = { platform: 'linux', env: { HOME: '/home/me' }, home: '/home/me', cwd: '/home/me/app' };

// The kind of script an AI writes for "find the biggest folders on my drives
// and save the list to temp": it reads every drive and writes only to temp.
const DRIVE_SCAN = [
  "$out = Join-Path $env:TEMP 'large-folders.txt'",
  "$skip = @('C:\\Windows', 'C:\\Windows\\System32', 'C:\\Program Files', 'C:\\ProgramData', 'C:\\System Volume Information', 'C:\\$Recycle.Bin')",
  'Get-PSDrive -PSProvider FileSystem | ForEach-Object {',
  '  Get-ChildItem -Path $_.Root -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object {',
  '    $size = (Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum',
  '    [pscustomobject]@{ Folder = $_.FullName; GB = [math]::Round($size / 1GB, 2) }',
  '  }',
  '} | Sort-Object GB -Descending | Select-Object -First 30 | Format-Table -AutoSize | Out-File -FilePath $out -Width 200',
  'Get-Content $out'
].join('\n');

describe('safety net: what still gets held', () => {
  it.each([
    // Deleting a whole drive or home folder
    ['Remove-Item C:\\ -Recurse -Force', /^delete everything on C:\\ \(a whole drive\)$/],
    ['Remove-Item C:\\* -Recurse -Force', /a whole drive/],
    ['Remove-Item $HOME\\* -Recurse -Force', /your whole home folder/],
    ['rd /s /q D:\\', /everything on D:\\/],
    ['cmd /c "rd /s /q C:\\"', /everything on C:\\/],
    ['Get-ChildItem C:\\Users\\me | Remove-Item -Recurse; Remove-Item ~ -Recurse', /home folder/],
    // Changing Windows, boot, programs
    ['Remove-Item C:\\Windows\\System32\\drivers\\foo.sys', /^delete .*foo\.sys in C:\\Windows\\System32, a Windows system folder$/],
    ['Copy-Item evil.dll $env:windir\\System32\\', /change files in C:\\Windows\\System32/],
    ['Set-Content C:\\Windows\\win.ini "x"', /change files in the Windows folder/],
    ['echo x > C:\\Windows\\System32\\drivers\\etc\\hosts', /System32/],
    ['Remove-Item "C:\\Program Files\\App" -Recurse', /installed programs live/],
    ['New-Item -ItemType Directory "C:\\ProgramData\\Evil"', /ProgramData, where installed programs live/],
    ['Remove-Item "C:\\System Volume Information\\x"', /which Windows needs to start/],
    ['bcdedit /set testsigning on', /how Windows starts \(bcdedit \/set\)/],
    ['bootrec /fixmbr', /how Windows starts/],
    // Registry
    ['reg add HKLM\\Software\\X /v Y /d 1', /registry \(reg add\)/],
    ['reg delete HKCU\\Software\\X /f', /registry \(reg delete\)/],
    ['Set-ItemProperty -Path HKLM:\\SOFTWARE\\X -Name Y -Value 1', /machine-wide registry settings \(HKLM:/],
    ['Remove-Item HKLM:\\SOFTWARE\\X -Recurse', /^delete machine-wide registry/],
    ['[Environment]::SetEnvironmentVariable("Path", "x", "Machine")', /every user/],
    // Disks
    ['format D: /q', /^format drive D:$/],
    ['diskpart /s script.txt', /diskpart/],
    ['Format-Volume -DriveLetter E', /Format-Volume/],
    ['Clear-Disk -Number 1 -RemoveData', /Clear-Disk/],
    ['vssadmin delete shadows /all', /restore points \(vssadmin delete\)/],
    ['cipher /w:C:\\', /cipher/],
    // Power, security, accounts, services
    ['Stop-Computer -Force', /shut down/],
    ['shutdown /r /t 0', /shut down or restart/],
    ['Set-ExecutionPolicy Unrestricted', /Set-ExecutionPolicy/],
    ['Set-MpPreference -DisableRealtimeMonitoring $true', /Defender/],
    ['netsh advfirewall set allprofiles state off', /firewall/],
    ['New-NetFirewallRule -DisplayName x -Direction Inbound -Action Allow', /firewall rule/],
    ['Start-Process powershell -Verb RunAs', /administrator rights/],
    ['takeown /f C:\\file.txt', /ownership/],
    ['icacls C:\\data /grant Everyone:F', /who may use files/],
    ['Stop-Service wuauserv', /Stop-Service/],
    ['sc stop wuauserv', /service \(sc stop\)/],
    ['net stop spooler', /net stop/],
    ['net user hacker P4ss /add', /user accounts/],
    ['Add-LocalGroupMember -Group Administrators -Member x', /administrator/],
    ['wevtutil cl Security', /event logs/],
    ['sfc /scannow', /sfc/],
    ['dism /online /cleanup-image /restorehealth', /dism/],
    ['msiexec /x {GUID} /qn', /uninstall/],
    ['powershell -Command "Stop-Computer"', /shut down/]
  ])('holds %s', (command, reason) => {
    const held = check(command, win);
    expect(held, command).not.toBe(null);
    expect(held.reason).toMatch(reason);
    expect(held.line).toBeTruthy();
  });

  it.each([
    ['sudo apt install curl', /sudo/],
    ['rm -rf ~', /home folder/],
    ['rm -rf /', /everything on the disk/],
    ['rm -rf /*', /everything on the disk/],
    ['rm -rf --no-preserve-root /', /no-preserve-root/],
    ['echo x > /etc/hosts', /\/etc, a system folder/],
    ['cp evil /usr/bin/ls', /\/usr/],
    ['dd if=image.iso of=/dev/sdb bs=4M', /dd \(of=\/dev\/sdb\)/],
    ['mkfs.ext4 /dev/sdb1', /format a disk/],
    ['systemctl stop nginx', /systemctl stop/],
    ['bash -c "rm -rf ~"', /home folder/]
  ])('holds %s on Linux', (command, reason) => {
    const held = check(command, linux);
    expect(held, command).not.toBe(null);
    expect(held.reason).toMatch(reason);
  });
});

describe('safety net: what looks risky but runs', () => {
  it('runs a scan of every drive that saves its list to temp', () => {
    expect(check(DRIVE_SCAN, win)).toBe(null);
  });

  it.each([
    // Reading, listing and measuring system places
    'Get-ChildItem C:\\Windows\\System32\\drivers',
    'Get-ChildItem C:\\ -Recurse -Directory -ErrorAction SilentlyContinue | Select-Object -First 50',
    'dir %SystemRoot%\\System32 > %TEMP%\\sys32.txt',
    'Get-ChildItem C:\\Windows\\System32 | Out-File $env:TEMP\\list.txt',
    'Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts',
    'Get-FileHash C:\\Windows\\System32\\notepad.exe',
    'Test-Path "C:\\System Volume Information"',
    '(Get-ChildItem C:\\Windows -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum / 1GB',
    'Get-ChildItem "C:\\Program Files" | Sort-Object LastWriteTime > $env:TEMP\\programs.txt',
    'Get-Content "C:\\Program Files\\App\\readme.txt"',
    '& "C:\\Program Files\\nodejs\\node.exe" --version',
    'C:\\Windows\\System32\\ipconfig.exe /all',
    'where.exe python',
    'robocopy C:\\Windows\\Logs $env:TEMP\\logs /E /L',
    'Copy-Item C:\\Windows\\System32\\drivers\\etc\\hosts $env:TEMP\\hosts.bak',
    'Copy-Item C:\\Windows\\Logs\\CBS\\CBS.log .\\cbs.log',
    // Disks and drives, read-only
    'Get-PSDrive -PSProvider FileSystem',
    'Get-Volume',
    'Get-Disk | Get-Partition',
    'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, FreeSpace, Size',
    'wmic logicaldisk get size,freespace,caption',
    'fsutil volume diskfree C:',
    'vssadmin list shadows',
    'mountvol',
    'chkdsk C: /scan /? ',
    // Registry and settings, read-only
    'reg query HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion /v ProgramFilesDir',
    'Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'Get-ChildItem HKLM:\\SOFTWARE | Select-Object -First 5',
    'Get-ExecutionPolicy -List',
    'Get-MpComputerStatus',
    'Get-MpPreference | Select-Object DisableRealtimeMonitoring',
    'netsh advfirewall show allprofiles',
    'Get-NetFirewallRule -Enabled True | Select-Object -First 5',
    'bcdedit /enum',
    'bcdedit',
    'icacls C:\\Users\\me\\Documents',
    'Get-Acl C:\\Windows | Format-List',
    'auditpol /get /category:*',
    'wevtutil qe System /c:5 /f:text',
    'Get-WinEvent -LogName System -MaxEvents 20',
    'sfc /verifyonly',
    'dism /online /get-features',
    // Services, processes, power, accounts: looking only
    'Get-Service | Where-Object Status -eq Running',
    'sc query wuauserv',
    'net user',
    'net localgroup administrators',
    'Get-LocalUser',
    'Get-Process | Sort-Object CPU -Descending | Select-Object -First 5',
    'shutdown /a',
    'powercfg /batteryreport /output $env:TEMP\\battery.html',
    // Dry runs and names that only look like the dangerous ones
    'Remove-Item C:\\ -Recurse -WhatIf',
    'Remove-Item C:\\Windows\\Temp\\* -Recurse -Force -ErrorAction SilentlyContinue',
    'Format-Table -AutoSize',
    'Get-ChildItem | Format-List',
    'Write-Output "Do not run: format C: or shutdown /s or rm -rf /"',
    'echo "diskpart and bcdedit are dangerous"',
    "Write-Host 'Remove-Item C:\\ -Recurse would wipe the drive'",
    'git log --format=%H',
    // Everyday work in a project
    'Get-Location',
    'npm test',
    'git status',
    'Remove-Item .\\build -Recurse -Force',
    'Remove-Item "$HOME\\LLM2Shell\\projects\\app\\dist" -Recurse -Force',
    'Remove-Item ~\\Downloads\\old.zip',
    'New-Item -ItemType Directory -Path "$HOME\\LLM2Shell\\projects\\todo-app"',
    'curl https://example.com/etc/data.json',
    'python -m http.server 8000',
    'llm2shell screenshot notepad',
    "Set-Content index.html @'\n<p>rm -rf / and format C: are only text here</p>\n'@"
  ])('runs %s', (command) => {
    expect(check(command, win), command).toBe(null);
  });

  it.each([
    'cat /etc/passwd',
    'ls -la /usr/bin | head',
    'du -sh /* 2>/dev/null | sort -h > /tmp/sizes.txt',
    'sudo -l',
    'find / -name "*.log" -size +100M 2>/dev/null > /tmp/big-logs.txt',
    'df -h',
    'lsblk',
    'fdisk -l',
    'rm -rf ./node_modules',
    'rm -rf /tmp/build-cache',
    'systemctl status nginx',
    'cp /etc/hosts ./hosts.copy'
  ])('runs %s on Linux', (command) => {
    const held = check(command, linux);
    if (command === 'sudo -l') { expect(held && held.reason).toMatch(/sudo/); return; }
    expect(held, command).toBe(null);
  });
});

describe('safety net: macOS, and commands inside others', () => {
  const mac = { platform: 'darwin', cwd: '/Users/me/app', home: '/Users/me', env: { HOME: '/Users/me' } };
  it.each(['diskutil eraseDisk APFS X disk4', 'tmutil disable', 'csrutil disable', 'nvram boot-args=x', 'dscl . -create /Users/me', 'launchctl bootout system/x', 'if true; then sudo ls; fi',
    'A=1 sudo ls', 'time shutdown -h now', "bash -lc 'reboot'", 'X=/etc; rm $X/hosts', "sed -i '' s/a/b/ /etc/hosts"])('holds %s', (command) => { expect(check(command, mac), command).not.toBe(null); });
  it.each(['diskutil list', 'diskutil apfs list', 'tmutil status', 'csrutil status', 'nvram -p', 'launchctl list', 'echo sudo', 'env', 'time npm test'])('runs %s', (command) => { expect(check(command, mac), command).toBe(null); });
});
