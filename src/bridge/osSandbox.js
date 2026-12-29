'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The sandbox that macOS and Linux have themselves. sandbox.js reads a command
 * and says early what it may not do; this one stops the write itself, also of a
 * script that the command starts. A command runs in it with everything readable
 * and the network as usual, and can write only
 *
 * - in its chat's folder, and the .git of the project that folder is in
 * - in the temp folders and /dev
 * - in the caches of package managers, which `npm install` and others fill
 *
 * macOS: sandbox-exec, always there. Linux: bubblewrap (bwrap), where it is
 * installed and may be used. Windows has nothing of the kind for this.
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAC = '/usr/bin/sandbox-exec';
const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap', '/run/current-system/sw/bin/bwrap'];
const CACHES = {
  darwin: ['.npm', '.cache', 'Library/Caches', 'Library/pnpm', 'Library/Developer/Xcode/DerivedData'],
  linux: ['.npm', '.cache', '.local/share/pnpm']
};
const ALL_CACHES = ['.yarn', '.bun/install/cache', '.cargo/registry', '.cargo/git', 'go/pkg', '.gradle', '.m2/repository', '.nuget/packages', '.pub-cache'];

const real = (dir) => { try { return fs.realpathSync.native(dir); } catch (_) { return null; } };

// The .git that a commit in this folder writes to: of a folder above it, or
// elsewhere for a worktree.
function gitFolders(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const file = path.join(at, '.git');
    let stat = null;
    try { stat = fs.statSync(file); } catch (_) { /* not here */ }
    if (stat && stat.isDirectory()) return [file];
    if (stat) {
      try {
        const git = path.resolve(at, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(file, 'utf8'))[1].trim());
        let common = git;
        try { common = path.resolve(git, fs.readFileSync(path.join(git, 'commondir'), 'utf8').trim()); } catch (_) { /* a submodule */ }
        return [git, common];
      } catch (_) { return []; }
    }
    if (path.dirname(at) === at) return [];
  }
}

function writable({ root, cwd, platform = process.platform, home = os.homedir(), tmp = os.tmpdir() }) {
  const caches = [...(CACHES[platform] || []), ...ALL_CACHES].map((name) => path.join(home, name));
  // On a Mac the temp folder has a neighbour, C, for caches of the system's tools.
  const temps = platform === 'darwin' ? ['/private/tmp', '/private/var/tmp', tmp, path.join(tmp, '..', 'C')] : ['/tmp', '/var/tmp', tmp];
  const list = [];
  for (const dir of [root, ...temps, ...gitFolders(cwd || root), ...caches]) {
    const at = real(dir);
    if (at && at !== '/' && !list.includes(at)) list.push(at);
  }
  // Not there yet: npm makes it.
  if (platform === 'darwin') for (const dir of caches) if (!real(dir)) list.push(dir);
  return list;
}

// ----------------------------------------------------------------- Linux
let found;
// Whether bubblewrap is there and allowed: some systems have it and refuse it.
function bwrap() {
  if (found === undefined) {
    found = BWRAP.find((file) => {
      if (!fs.existsSync(file)) return false;
      const tried = cp.spawnSync(file, ['--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--', '/bin/sh', '-c', 'exit 0'], { stdio: 'ignore', timeout: 5000 });
      return tried.status === 0;
    }) || null;
  }
  return found;
}

/** Whether this system keeps commands in the folder itself. */
function available(platform = process.platform) {
  if (platform === 'darwin') return fs.existsSync(MAC);
  return platform === 'linux' && Boolean(bwrap());
}

/**
 * How to run a bash command in the sandbox.
 * @returns {{ file: string, args: string[] } | null}  null: there is none here
 */
function wrap({ command, root, cwd, platform = process.platform, home, tmp }) {
  if (!root || !available(platform)) return null;
  const dirs = writable({ root, cwd, platform, home, tmp });
  if (platform === 'darwin') {
    // ps and top run as root, which the sandbox refuses. They only show things.
    const rule = '(version 1)(allow default)(allow process-exec (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top"))(deny file-write*)(allow file-write* (subpath "/dev")' + dirs.map((_, i) => '(subpath (param "W' + i + '"))').join('') + ')';
    return { file: MAC, args: [...dirs.flatMap((dir, i) => ['-D', 'W' + i + '=' + dir]), '-p', rule, '/bin/bash', '-c', command] };
  }
  return { file: bwrap(), args: ['--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', ...dirs.flatMap((dir) => ['--bind', dir, dir]), '--die-with-parent', '--chdir', cwd || root, '--', 'bash', '-c', command] };
}

// What to add for the AI when the system may have refused a write.
const REFUSED = /Operation not permitted|Read-only file system|\bEPERM\b|\bEROFS\b/i;
function hint(text, root) {
  return REFUSED.test(text) ? '\n[WebLLM] The sandbox is on: commands can write only inside ' + root + ', the temp folder and the caches of package managers. If that is what stopped it, work inside that folder, or ask the user to turn off the sandbox in WebLLM.\n' : '';
}

/** For Linux without it: what to tell, or ''. */
function missing({ platform = process.platform, has = available, exists = fs.existsSync } = {}) {
  if (platform !== 'linux' || has(platform)) return '';
  const less = 'The sandbox can only read each command here, not stop what a script does. ';
  if (BWRAP.some((file) => exists(file))) return less + 'This Linux does not let bubblewrap work: see webllm docs.';
  const line = [['/usr/bin/apt-get', 'sudo apt-get install bubblewrap'], ['/usr/bin/dnf', 'sudo dnf install bubblewrap'], ['/usr/bin/pacman', 'sudo pacman -S bubblewrap']].find(([file]) => exists(file));
  return less + 'For that, install bubblewrap' + (line ? ': ' + line[1] : '.');
}

module.exports = { missing, available, wrap, writable, gitFolders, hint };
