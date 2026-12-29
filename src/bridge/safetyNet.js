'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Safety net for commands the AI runs on its own (Agentic mode and Auto-run).
 * A command that would change a critical part of the computer is held
 * instead of run: the user reads it and presses Run on the code block to run
 * it themselves. Commands the user runs never pass through here.
 *
 * It judges what each step does, not which words appear: reading, listing,
 * searching or measuring anything (System32, a whole drive, the registry,
 * services, disks, the firewall) runs; changing or deleting critical places,
 * and actions on disks, boot, security, accounts, services or power, are held.
 *
 * check(command, { cwd, platform, env, home }) returns null, or
 * { reason, line } where reason reads after "it would", e.g.
 * "delete everything in C:\ (a whole drive)", and line is the step that
 * triggered it.
 */

const nodePath = require('path');
const sandbox = require('./sandbox');

function isWin(platform) { return /^win/i.test(platform || process.platform); }

// --------------------------------------------------------------- actions
// Commands that act on the machine itself. Each rule gets the step's
// lower-cased arguments and returns a reason when the step changes
// something, or nothing when it only reads.
function has(args, re) { return args.some((a) => re.test(a)); }
function first(args) { return args.find((a) => !/^[-/]/.test(a)) || ''; }

const ACTIONS = {
  format: (a) => has(a, /^[a-z]:$/) && 'format drive ' + a.find((x) => /^[a-z]:$/.test(x)).toUpperCase(),
  diskpart: () => 'change disks and partitions (diskpart)',
  // bcdedit alone, or with /enum, lists the boot entries.
  bcdedit: (a) => a.length > 0 && !has(a, /^\/enum$/) && !(a.length === 1 && a[0] === '/v') && 'change how Windows starts (bcdedit ' + a[0] + ')',
  bootrec: () => 'change how Windows starts (bootrec)',
  bcdboot: () => 'change how Windows starts (bcdboot)',
  mountvol: (a) => has(a, /^\/[dprn]$/) && 'change which drives are mounted (mountvol)',
  'format-volume': () => 'format a drive (Format-Volume)',
  'clear-disk': () => 'erase a disk (Clear-Disk)',
  'initialize-disk': () => 'initialize a disk (Initialize-Disk)',
  'remove-partition': () => 'delete a partition (Remove-Partition)',
  'new-partition': () => 'create a partition (New-Partition)',
  'set-partition': () => 'change a partition (Set-Partition)',
  'resize-partition': () => 'resize a partition (Resize-Partition)',
  'set-disk': () => 'change a disk (Set-Disk)',
  wipefs: () => 'erase a disk signature (wipefs)',
  fdisk: (a) => !has(a, /^-l$|^--list$/) && 'change disk partitions (fdisk)',
  parted: (a) => !has(a, /^-l$|^--list$|^print$/) && 'change disk partitions (parted)',
  dd: (a) => has(a, /^of=/) && 'write raw data with dd (' + a.find((x) => /^of=/.test(x)) + ')',
  vssadmin: (a) => /^(delete|resize|create|revert)$/.test(first(a)) && 'change restore points (vssadmin ' + first(a) + ')',
  wbadmin: (a) => /^(delete|start|enable|disable|stop)$/.test(first(a)) && 'change backups (wbadmin ' + first(a) + ')',
  cipher: (a) => has(a, /^\/w(:|$)/) && 'wipe free disk space (cipher /w)',
  shutdown: (a) => !has(a, /^[-/]a$/) && !has(a, /^\/\?$/) && 'shut down or restart the computer',
  'restart-computer': () => 'restart the computer',
  'stop-computer': () => 'shut down the computer',
  reboot: () => 'restart the computer',
  poweroff: () => 'shut down the computer',
  halt: () => 'shut down the computer',
  systemctl: (a) => /^(reboot|poweroff|halt|stop|disable|mask|kill)$/.test(first(a)) && 'change system services (systemctl ' + first(a) + ')',
  'set-executionpolicy': () => 'change a PowerShell security setting (Set-ExecutionPolicy)',
  'set-mppreference': () => 'change Microsoft Defender settings (Set-MpPreference)',
  'add-mppreference': () => 'change Microsoft Defender settings (Add-MpPreference)',
  'remove-mppreference': () => 'change Microsoft Defender settings (Remove-MpPreference)',
  netsh: (a) => has(a, /^(firewall|advfirewall)$/) && has(a, /^(set|add|delete|reset|import)$/) && 'change the firewall (netsh)',
  'set-netfirewallprofile': () => 'change the firewall (Set-NetFirewallProfile)',
  'new-netfirewallrule': () => 'add a firewall rule (New-NetFirewallRule)',
  'set-netfirewallrule': () => 'change a firewall rule (Set-NetFirewallRule)',
  'remove-netfirewallrule': () => 'remove a firewall rule (Remove-NetFirewallRule)',
  'disable-netfirewallrule': () => 'turn off a firewall rule (Disable-NetFirewallRule)',
  'enable-netfirewallrule': () => 'turn on a firewall rule (Enable-NetFirewallRule)',
  sudo: () => 'run with administrator rights (sudo)',
  doas: () => 'run with administrator rights (doas)',
  runas: () => 'run as another user (runas)',
  gsudo: () => 'run with administrator rights (gsudo)',
  'start-process': (a, raw) => /-verb\s+['"]?runas\b/i.test(raw) && 'run with administrator rights (Start-Process -Verb RunAs)',
  takeown: () => 'take ownership of files (takeown)',
  icacls: (a) => has(a, /^\/(grant|deny|remove|setowner|reset|inheritance|restore|setintegritylevel)/) && 'change who may use files (icacls)',
  cacls: (a) => has(a, /^\/[egrpd]$/) && 'change who may use files (cacls)',
  'set-acl': () => 'change who may use files (Set-Acl)',
  sfc: (a) => !has(a, /^\/(verifyonly|verifyfile)/) && a.length > 0 && 'repair Windows system files (sfc)',
  dism: (a) => has(a, /^\/(add|remove|enable|disable|set|apply|restorehealth|startcomponentcleanup|resetbase|import|commit|unmount|mount|cleanup-mountpoints|revert)/) && 'change Windows itself (dism)',
  reg: (a) => /^(add|delete|import|restore|load|unload|copy)$/.test(first(a)) && 'change the Windows registry (reg ' + first(a) + ')',
  regedit: (a) => has(a, /^\/s$|\.reg$/) && 'import registry settings (regedit)',
  wevtutil: (a) => /^(cl|clear-log|sl|set-log|um|uninstall-manifest)$/.test(first(a)) && 'clear or change Windows event logs (wevtutil ' + first(a) + ')',
  'clear-eventlog': () => 'clear a Windows event log (Clear-EventLog)',
  auditpol: (a) => has(a, /^\/(set|clear|remove|restore)$/) && 'change Windows audit settings (auditpol)',
  sc: (a) => /^(delete|config|stop|create|failure|sdset|pause)$/.test(first(a)) && 'change a Windows service (sc ' + first(a) + ')',
  'stop-service': () => 'stop a Windows service (Stop-Service)',
  'set-service': () => 'change a Windows service (Set-Service)',
  'remove-service': () => 'remove a Windows service (Remove-Service)',
  'new-service': () => 'create a Windows service (New-Service)',
  'suspend-service': () => 'pause a Windows service (Suspend-Service)',
  net: (a) => (first(a) === 'stop' && 'stop a Windows service (net stop)') ||
    (/^(user|localgroup|accounts)$/.test(first(a)) && has(a, /^\/(add|delete|active|passwordreq|expires)/) && 'change user accounts (net ' + first(a) + ')'),
  'new-localuser': () => 'create a user account (New-LocalUser)',
  'remove-localuser': () => 'delete a user account (Remove-LocalUser)',
  'set-localuser': () => 'change a user account (Set-LocalUser)',
  'add-localgroupmember': () => 'change who is an administrator or group member (Add-LocalGroupMember)',
  'remove-localgroupmember': () => 'change group members (Remove-LocalGroupMember)',
  msiexec: (a) => has(a, /^\/(x|uninstall)$/) && 'uninstall a program (msiexec /x)',
  'disable-computerrestore': () => 'turn off System Restore',
  'disable-windowsoptionalfeature': () => 'turn off a Windows feature',
  'enable-windowsoptionalfeature': () => 'turn on a Windows feature',
  diskutil: (a) => /^(erase|partition|delete|zero|random|secureerase|unmount|eject|resize|reformat|apfs)/.test(first(a)) && !(first(a) === 'apfs' && has(a, /^list/)) && 'change disks and partitions (diskutil ' + first(a) + ')',
  tmutil: (a) => /^(delete|disable|removedestination|setdestination|deletelocalsnapshots|restore)$/.test(first(a)) && 'change Time Machine backups (tmutil ' + first(a) + ')',
  csrutil: (a) => first(a) !== 'status' && 'change the protection of macOS (csrutil)',
  spctl: (a) => has(a, /^--(master-disable|global-disable|disable|add|remove)$/) && 'change the protection of macOS (spctl)',
  nvram: (a) => (has(a, /=|^-[cd]$/)) && 'change how the Mac starts (nvram)',
  dscl: (a) => has(a, /^-(create|delete|append|change|passwd|merge)$/) && 'change user accounts (dscl)',
  pfctl: (a) => has(a, /^-[a-z]*[defF]/) && 'change the firewall (pfctl)',
  launchctl: (a) => /^(bootout|disable|remove|unload|reboot)$/.test(first(a)) && 'stop background services (launchctl ' + first(a) + ')',
  useradd: () => 'create a user account (useradd)',
  userdel: () => 'delete a user account (userdel)',
  usermod: () => 'change a user account (usermod)',
  passwd: () => 'change a password (passwd)',
  ufw: (a) => !/^(status|version|show|)$/.test(first(a)) && 'change the firewall (ufw)',
  iptables: (a) => !has(a, /^-[a-z]*[ls]/) && 'change the firewall (iptables)',
  chmod: (a) => has(a, /^-[a-z]*r/i) && a.includes('/') && 'change permissions of the whole disk',
  chown: (a) => has(a, /^-[a-z]*r/i) && a.includes('/') && 'change owners on the whole disk'
};
for (const n of ['mkfs', 'mkfs.ext4', 'mkfs.ext3', 'mkfs.xfs', 'mkfs.vfat', 'mkfs.ntfs', 'mkfs.btrfs']) ACTIONS[n] = () => 'format a disk (' + n + ')';

function commandName(word) {
  return String(word || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '');
}

// The actions in a command, including commands nested in cmd /c, bash -c
// or powershell -Command.
function actionIn(text, depth, win) {
  for (const words of sandbox.statements(sandbox._dropHereDocs(text), !win)) {
    let plain = words.filter((w) => !w.redirect);
    while (plain.length && !plain[0].quoted && /^[&.]$/.test(plain[0].text)) plain.shift();
    if (!plain.length) continue;
    if (!win) plain = sandbox.unprefix(plain);
    const name = commandName(plain[0].text);
    const args = plain.slice(1).map((w) => String(w.text).toLowerCase());
    const raw = plain.map((w) => w.text).join(' ');
    if (depth < 3) {
      let nested = null;
      if (name === 'cmd') { const i = args.findIndex((x) => /^\/[ck]$/.test(x)); if (i >= 0) nested = plain.slice(i + 2).map((w) => w.text).join(' '); }
      if (/^(powershell|pwsh)$/.test(name)) { const i = args.findIndex((x) => /^-(c|command)$/.test(x)); if (i >= 0) nested = plain.slice(i + 2).map((w) => w.text).join(' '); }
      if (/^(bash|sh|zsh)$/.test(name)) { const i = args.findIndex((x) => /^-[a-z]*c$/.test(x)); if (i >= 0 && plain[i + 2]) nested = plain[i + 2].text; }
      if (nested) { const hit = actionIn(nested, depth + 1, win); if (hit) return hit; continue; }
    }
    // -WhatIf only says what would happen.
    if (args.includes('-whatif')) continue;
    const rule = Object.prototype.hasOwnProperty.call(ACTIONS, name) ? ACTIONS[name] : null;
    const reason = rule && rule(args, raw);
    if (reason) return { reason, line: raw.slice(0, 160) };
  }
  return null;
}

// --------------------------------------------------------------- places
function places(opts) {
  const win = isWin(opts.platform);
  const env = opts.env || process.env;
  const get = (name) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : undefined;
  };
  const home = opts.home || get('USERPROFILE') || get('HOME') || require('os').homedir();
  const windir = get('windir') || get('SystemRoot') || 'C:\\Windows';
  return { win, home, windir, P: win ? nodePath.win32 : nodePath.posix };
}

function under(p, dir, win) {
  let a = String(p).replace(/[\\/]+$/, '');
  let b = String(dir).replace(/[\\/]+$/, '');
  if (win) { a = a.toLowerCase().replace(/\//g, '\\'); b = b.toLowerCase().replace(/\//g, '\\'); }
  const sep = win ? '\\' : '/';
  return a === b || a.startsWith(b + sep);
}

// Where a path is, when that place is critical: { what, whole } or null.
function criticalPlace(path, pl) {
  const p = String(path);
  if (pl.win) {
    const sys = /^(.*?[\\/]windows)[\\/](system32|syswow64|winsxs|boot|servicing|systemapps)(?=[\\/]|$)/i.exec(p);
    if (sys && under(sys[1], pl.windir, true)) return { what: pl.windir + '\\' + sys[2] + ', a Windows system folder' };
    if (under(p, pl.windir, true)) {
      // Temp and logs inside Windows are scratch space.
      if (under(p, pl.windir + '\\Temp', true)) return null;
      return { what: 'the Windows folder (' + pl.windir + ')' };
    }
    const top = /^([a-z]:)\\(boot|recovery|system volume information|bootmgr|pagefile\.sys|hiberfil\.sys|swapfile\.sys)(?=\\|$)/i.exec(p);
    if (top) return { what: top[1].toUpperCase() + '\\' + top[2] + ', which Windows needs to start' };
    const prog = /^([a-z]:\\(program files( \(x86\))?|programdata))(?=\\|$)/i.exec(p);
    if (prog) return { what: prog[1] + ', where installed programs live' };
    return null;
  }
  const sys = /^\/(etc|boot|bin|sbin|lib|lib32|lib64|usr|opt|var\/lib|System|Library|private\/etc)(?=\/|$)/.exec(p);
  if (sys) return { what: '/' + sys[1] + ', a system folder' };
  if (/^\/dev\/(sd[a-z]|nvme\d|disk\d|hd[a-z]|mmcblk\d)/.test(p)) return { what: 'the disk device ' + p };
  return null;
}

// Deleting a whole drive, the home folder, or everything in them.
function wipeOf(path, pl) {
  const p = String(path).replace(/[\\/]\*(\.\*)?$/, '').replace(/[\\/]+$/, '');
  if (pl.win) {
    if (/^[a-z]:$/i.test(p)) return 'everything on ' + p.toUpperCase() + '\\ (a whole drive)';
    if (under(p, pl.home, true) && p.toLowerCase() === String(pl.home).toLowerCase().replace(/[\\/]+$/, '')) return 'your whole home folder (' + pl.home + ')';
    if (/^[a-z]:\\users$/i.test(p)) return 'every user\'s files (' + p + ')';
    return null;
  }
  if (p === '' || p === '/') return 'everything on the disk (/)';
  if (p === String(pl.home).replace(/\/+$/, '')) return 'your whole home folder (' + pl.home + ')';
  if (/^\/(home|Users)$/.test(p)) return 'every user\'s files (' + p + ')';
  return null;
}

// ----------------------------------------------------------------- check
function check(command, opts = {}) {
  const text = String(command || '');
  if (!text.trim()) return null;
  const pl = places(opts);

  if (/\brm\b[^|;&\n]*--no-preserve-root/.test(text)) return { reason: 'delete everything on the disk (rm --no-preserve-root)', line: text.split('\n')[0].slice(0, 160) };
  const machineEnv = /\[(?:system\.)?environment\]::setenvironmentvariable\s*\([^)]*['"]machine['"]\s*\)/i.exec(text);
  if (machineEnv) return { reason: 'change environment variables for every user on this computer', line: machineEnv[0].slice(0, 160) };

  let writes = [];
  try {
    writes = sandbox.writes(text, { cwd: opts.cwd, platform: opts.platform, env: opts.env, home: opts.home });
  } catch (_) {
    writes = [];
  }

  // Deleting a whole drive or the home folder comes first: it is the worst.
  for (const w of writes) {
    if (w.kind !== 'path' || !w.del) continue;
    const wipe = wipeOf(w.path, pl);
    if (wipe) return { reason: 'delete ' + wipe, line: w.line };
  }

  const action = actionIn(text, 0, pl.win);
  if (action) return action;

  for (const w of writes) {
    if (w.kind === 'registry') {
      if (/^(hklm|hkey_local_machine|registry::hkey_local_machine|hkcr|hkey_classes_root|hku|hkey_users)/i.test(w.text)) {
        return { reason: (w.del ? 'delete' : 'change') + ' machine-wide registry settings (' + w.text + ')', line: w.line };
      }
      continue;
    }
    if (w.kind !== 'path' || !w.path) continue;
    const place = criticalPlace(w.path, pl);
    if (place) return { reason: (w.del ? 'delete ' + w.path + ' in ' : 'change files in ') + place.what, line: w.line };
  }
  return null;
}

module.exports = { check };
