'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Safety net for commands the AI runs on its own (Agentic mode and Auto-run).
 * A command that touches a critical part of the computer is held instead of
 * run: the user reads it and presses Run on the code block to run it
 * themselves. Commands the user runs never pass through here.
 *
 * check(command) returns null, or { reason } in plain words, e.g.
 * "it touches C:\Windows\System32, a critical Windows system folder".
 */

// Places that hold the operating system. Any command that names them is held,
// even one that only reads: the user decides.
const SYSTEM_PATHS = [
  { re: /\b[a-z]:[\\/]+windows[\\/]+(system32|syswow64|winsxs|boot)\b/i, reason: 'it touches $0, a critical Windows system folder' },
  { re: /\b[a-z]:[\\/]+windows(?=[\\/\s'"`;|)]|$)/i, reason: 'it touches the Windows folder ($0)' },
  { re: /(\$env:(windir|systemroot)|%(windir|systemroot)%)/i, reason: 'it touches the Windows folder ($0)' },
  { re: /\b(system32|syswow64)\b/i, reason: 'it touches $0, a critical Windows system folder' },
  { re: /\b[a-z]:[\\/]+(boot|recovery|system volume information)\b/i, reason: 'it touches $0, which Windows needs to start' },
  { re: /\b(hklm|hkey_local_machine)\b/i, reason: 'it changes or reads machine-wide registry settings ($0)' },
  { re: /(^|[\s'"=(])\/(etc|boot|bin|sbin|lib|lib64|usr\/(bin|sbin|lib))(\/|(?=[\s'";|)]|$))/i, reason: 'it touches $0, a system folder' },
  { re: /(^|[\s'"=(])\/(System|Library)(\/|(?=[\s'";|)]|$))/, reason: 'it touches $0, a macOS system folder' },
  { re: /\/dev\/(sd[a-z]|nvme\d|disk\d|hd[a-z])/i, reason: 'it writes to a disk device ($0)' }
];

// Programs and cmdlets that change disks, boot, security, or the whole machine.
const DANGEROUS = [
  { re: /(^|[\s;&|(])(format(\.com)?)\s+[a-z]:/i, reason: 'it formats a drive' },
  { re: /\b(diskpart|bcdedit|bootrec|bcdboot|mountvol)\b/i, reason: 'it changes disks or how Windows starts ($0)' },
  { re: /\b(format-volume|clear-disk|initialize-disk|remove-partition|set-partition|resize-partition)\b/i, reason: 'it changes disks or partitions ($0)' },
  { re: /\b(mkfs(\.\w+)?|fdisk|parted|wipefs)\b/i, reason: 'it changes disks or partitions ($0)' },
  { re: /\bdd\b[^|;&]*\bof=/i, reason: 'it writes raw data with dd' },
  { re: /\b(vssadmin|wbadmin)\b/i, reason: 'it changes backups or restore points ($0)' },
  { re: /\bcipher\b[^|;&]*\/w\b/i, reason: 'it wipes free disk space (cipher /w)' },
  { re: /\b(shutdown|restart-computer|stop-computer|reboot|poweroff|halt)\b/i, reason: 'it shuts down or restarts the computer ($0)' },
  { re: /\bset-executionpolicy\b/i, reason: 'it changes a PowerShell security setting (Set-ExecutionPolicy)' },
  { re: /\b(set-mppreference|add-mppreference|remove-mppreference)\b/i, reason: 'it changes Microsoft Defender settings ($0)' },
  { re: /\bnetsh\b[^|;&]*\b(advfirewall|firewall)\b/i, reason: 'it changes the firewall (netsh)' },
  { re: /\b(set-netfirewallprofile|new-netfirewallrule|remove-netfirewallrule|disable-netfirewallrule)\b/i, reason: 'it changes the firewall ($0)' },
  { re: /(^|[\s;&|(])(sudo|doas|runas)\b/i, reason: 'it asks for administrator rights ($0)' },
  { re: /-verb\s+['"]?runas\b/i, reason: 'it asks for administrator rights (Start-Process -Verb RunAs)' },
  { re: /\b(takeown|icacls|cacls)\b/i, reason: 'it changes who owns or may use files ($0)' },
  { re: /\b(sfc|dism)(\.exe)?\s+\//i, reason: 'it repairs or changes Windows system files ($0)' },
  { re: /\b(chmod|chown)\b\s+(-[a-z]*r[a-z]*\s+)?\S*\s+\/(\s|$)/i, reason: 'it changes permissions of the whole disk' },
  { re: /\b(reg)(\.exe)?\s+(add|delete|import|restore|load|unload)\b/i, reason: 'it changes the Windows registry (reg $3)' },
  { re: /\b(bitsadmin|wevtutil\s+cl|auditpol)\b/i, reason: 'it changes Windows logging or system services ($0)' },
  { re: /\b(sc(\.exe)?\s+(delete|config|stop)|stop-service|set-service|remove-service)\b/i, reason: 'it stops or changes a Windows service ($0)' }
];

// Deleting a whole drive, the home folder, or everything in it.
const WIPE_TARGET = String.raw`(?:[a-z]:[\\/]*\*?|\/\*?|~[\\/]?\*?|\$home[\\/]?\*?|\$env:userprofile[\\/]?\*?|%userprofile%[\\/]?\*?)`;
const WIPES = [
  { re: new RegExp(String.raw`\brm\b[^|;&]*\s-[a-z]*r[a-z]*\b[^|;&]*\s['"]?` + WIPE_TARGET + String.raw`['"]?(\s|$|;|&|\|)`, 'i'), reason: 'it deletes a whole drive or your home folder' },
  { re: new RegExp(String.raw`\b(remove-item|ri|del|erase|rd|rmdir)\b[^|;&]*\s['"]?` + WIPE_TARGET + String.raw`['"]?(\s|$|;|&|\|)`, 'i'), reason: 'it deletes a whole drive or your home folder' },
  { re: /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+--no-preserve-root\b/i, reason: 'it deletes the whole disk' }
];

// Installed programs: reading or running them is fine; changing them is held.
const PROGRAM_FOLDERS = /\b[a-z]:[\\/]+(program files( \(x86\))?|programdata)\b/i;
const MODIFYING = /\b(remove-item|ri|del|erase|rd|rmdir|rm|move-item|mv|move|rename-item|ren|set-content|add-content|out-file|copy-item|cp|copy|xcopy|robocopy|new-item|ni|mkdir|md)\b|>{1,2}/i;

function quote(match) {
  return match.trim().replace(/^['"(=]+|['"]+$/g, '').replace(/(.)[\\/]+$/, '$1');
}

function check(command) {
  const text = String(command || '');
  if (!text.trim()) return null;
  for (const list of [WIPES, DANGEROUS, SYSTEM_PATHS]) {
    for (const rule of list) {
      const m = rule.re.exec(text);
      if (m) {
        return { reason: rule.reason.replace(/\$(\d)/g, (all, n) => quote(m[Number(n)] || m[0])) };
      }
    }
  }
  const folder = PROGRAM_FOLDERS.exec(text);
  if (folder && MODIFYING.test(text)) {
    return { reason: 'it changes files in ' + quote(folder[0]) + ', where installed programs live' };
  }
  return null;
}

module.exports = { check };
