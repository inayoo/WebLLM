'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The sandbox that macOS and Linux have themselves. sandbox.js reads a command
 * and says early what it may not do; this one stops the act itself, also of a
 * script that the command starts. A command in it
 *
 * - writes only in its chat's folder, the .git of the project that folder is in,
 *   the temp folders, and caches of its own (~/.WebLLM/box)
 * - does not see your keys, passwords and sign-ins (privatePlaces.js)
 * - reaches the internet and servers on this computer, but no SSH, remote
 *   desktop or file sharing, and not WebLLM's own port
 * - cannot use programs outside: over their sockets, a bus, launchd or systemd,
 *   Apple events, the clipboard, the keychain, or the screen of X11
 * - ends together with everything it started
 *
 * macOS: sandbox-exec, always there. Linux: bubblewrap (bwrap), where it is
 * installed and may be used, and Landlock for the ports, where the kernel has
 * it. Windows has nothing of the kind for this.
 */

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { privatePlaces, startupFiles, cleanEnv } = require('./privatePlaces');

const MAC = '/usr/bin/sandbox-exec';
const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap', '/run/current-system/sw/bin/bwrap'];
// FTP, SSH, telnet, SMB, rsync, Docker, AFP, screen sharing, remote desktop, WinRM.
const PORTS = [21, 22, 23, 139, 445, 548, 873, 2222, 2375, 2376, 3283, 3389, 5900, 5901, 5985, 5986];
const REMOTE = ['ssh', 'scp', 'sftp', 'ssh-add', 'ssh-agent', 'sshpass', 'mosh', 'autossh', 'telnet', 'dbclient'];
const PROGRAMS = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin'];

const real = (dir) => { try { return fs.realpathSync.native(dir); } catch (_) { return null; } };
const inside = (at, dir) => at === dir || at.startsWith(dir === '/' ? dir : dir + '/');
// Where those programs are. A copy with another name would run, so they cannot be read either.
const remotes = () => [...new Set(PROGRAMS.flatMap((dir) => REMOTE.map((name) => real(path.join(dir, name)))).filter(Boolean))];

/**
 * The .git that a commit in this folder writes to: of a folder above it, or
 * elsewhere for a worktree or a submodule. A command can make a .git in its own
 * folder that leads anywhere, so one that leads elsewhere has to be what git
 * makes: in the .git of a repository, and for a worktree with the way back.
 */
function gitFolders(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const file = path.join(at, '.git');
    let stat = null;
    try { stat = fs.lstatSync(file); } catch (_) { /* not here */ }
    if (stat && stat.isDirectory()) return [file];
    if (stat) {
      if (!stat.isFile()) return [];
      try {
        const git = real(path.resolve(at, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(file, 'utf8'))[1].trim()));
        const parts = /^(.*[\\/](?:\.git|[^\\/]+\.git))[\\/](worktrees|modules)[\\/]/.exec(git);
        const repo = (folder) => fs.statSync(path.join(folder, 'HEAD')).isFile() && fs.lstatSync(path.join(folder, 'objects')).isDirectory() && fs.lstatSync(path.join(folder, 'refs')).isDirectory();
        if (!parts || !repo(parts[1])) return [];
        if (parts[2] === 'modules') return repo(git) ? [git] : [];
        const back = fs.readFileSync(path.join(git, 'gitdir'), 'utf8').trim();
        return real(back) === real(file) ? [git, parts[1]] : [];
      } catch (_) { return []; }
    }
    if (path.dirname(at) === at) return [];
  }
}

// A folder of the sandbox's own: made here, and never one that a command put a link for.
function own(...names) {
  const dir = path.join(...names);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (_) { return null; }
  const parent = real(names[0]);
  return parent && real(dir) === path.join(parent, ...names.slice(1)) ? real(dir) : null;
}

// A file of the sandbox's own, new each time: a command could have put a link
// there. It takes the old one's place at once, for commands that start together.
function put(file, text) {
  const fresh = file + '.' + crypto.randomBytes(6).toString('hex');
  try {
    fs.writeFileSync(fresh, text, { mode: 0o600, flag: 'wx' });
    try { fs.renameSync(fresh, file); } catch (_) { fs.rmSync(file, { recursive: true, force: true }); fs.renameSync(fresh, file); }
    return file;
  } catch (_) {
    try { fs.rmSync(fresh, { force: true }); } catch (_) { /* never made */ }
    // Windows may refuse while another command uses it. That one is as good.
    try { const stat = fs.lstatSync(file); return stat.isFile() && stat.nlink === 1 ? file : null; } catch (_) { return null; }
  }
}

// Caches of the commands in the sandbox. Yours stay out of reach: what a
// command leaves in them would run later, outside.
const CACHES = {
  npm_config_cache: 'npm', npm_config_store_dir: 'pnpm', YARN_CACHE_FOLDER: 'yarn', YARN_GLOBAL_FOLDER: 'yarn-berry', BUN_INSTALL_CACHE_DIR: 'bun', DENO_DIR: 'deno', COREPACK_HOME: 'corepack',
  XDG_CACHE_HOME: 'cache', PIP_CACHE_DIR: 'pip', UV_CACHE_DIR: 'uv', CARGO_HOME: 'cargo', GOCACHE: 'go-build', GOMODCACHE: 'go-mod', GRADLE_USER_HOME: 'gradle', NUGET_PACKAGES: 'nuget', PUB_CACHE: 'pub',
  COMPOSER_CACHE_DIR: 'composer', BUNDLE_USER_HOME: 'bundle', PLAYWRIGHT_BROWSERS_PATH: 'ms-playwright', PUPPETEER_CACHE_DIR: 'puppeteer', CYPRESS_CACHE_FOLDER: 'cypress', electron_config_cache: 'electron', ELECTRON_BUILDER_CACHE: 'electron-builder'
};

/** The environment for a command in the sandbox, on every system. */
function environment(env, { platform = process.platform, home = os.homedir(), tmp = os.tmpdir() } = {}) {
  const out = cleanEnv(env, { platform });
  // Your npm settings without what signs in.
  const box = own(path.join(home, '.WebLLM'), 'box');
  if (box) {
    let settings = '';
    try { settings = fs.readFileSync(path.join(home, '.npmrc'), 'utf8').split(/\r?\n/).filter((line) => !/_auth|token|password|username|email|certfile|keyfile|^\s*(key|cert)\s*=/i.test(line)).join('\n'); } catch (_) { /* none */ }
    const file = put(path.join(box, 'npmrc'), settings);
    if (file) out.npm_config_userconfig = file; // else npm reads its own
  }
  if (!available(platform) || !box) return out;
  for (const [name, folder] of Object.entries(CACHES)) out[name] = path.join(box, folder);
  out.MAVEN_OPTS = ((out.MAVEN_OPTS || '') + ' -Dmaven.repo.local=' + path.join(box, 'maven')).trim();
  // On a Mac also a temp folder of its own: other programs keep their sockets in the usual one.
  if (platform === 'darwin') { const temp = own(tmp, 'webllm-box'); if (temp) out.TMPDIR = temp + '/'; }
  if (platform === 'linux') delete out.DISPLAY;
  return out;
}

function writable({ root, cwd, platform = process.platform, home = os.homedir(), tmp = os.tmpdir() }) {
  const top = real(root) || root;
  const here = cwd && real(cwd);
  // On a Mac the temp folder has a neighbour, C, for caches of the system's tools.
  const temps = platform === 'darwin' ? ['/private/tmp', '/private/var/tmp', tmp, own(tmp, 'webllm-box'), path.join(tmp, '..', 'C'), path.join(home, 'Library/Developer/Xcode/DerivedData')] : ['/tmp', '/var/tmp', tmp];
  const list = [];
  for (const dir of [top, ...temps, ...gitFolders(here && inside(here, top) ? here : top), own(path.join(home, '.WebLLM'), 'box')]) {
    const at = dir && real(dir);
    if (at && at !== '/' && !list.includes(at)) list.push(at);
  }
  return list;
}

// What stays as it is inside of these folders: git's hooks of a project that is
// there, and what runs by itself when the chat's folder is your home folder.
function kept({ root, cwd, home = os.homedir() }) {
  const top = real(root) || root;
  const here = cwd && real(cwd);
  const git = gitFolders(here && inside(here, top) ? here : top);
  return { git: git.map((dir) => real(dir) || dir), hooks: git.map((dir) => path.join(real(dir) || dir, 'hooks')), startup: startupFiles({ home }).filter((at) => inside(at, top)) };
}

// The private places: as named and where a link leads. Not the ones the chat's folder is in.
function hidden({ root, platform, home, env = process.env }) {
  const top = real(root) || root;
  const list = privatePlaces({ platform, home, env }).flatMap((at) => [at, real(at)]).filter((at) => at && at !== '/' && !inside(top, at));
  return [...new Set(list)];
}

// ----------------------------------------------------------------- macOS
function macRule({ dirs, keep, hide, ports, temps, programs = remotes() }) {
  const params = [];
  const at = (dir) => { params.push(dir); return '(param "P' + (params.length - 1) + '")'; };
  const tree = (list) => list.map((dir) => '(subpath ' + at(dir) + ')').join('');
  const services = (...names) => names.map((name) => '(global-name "' + name + '")').join('');
  const rule = [
    '(version 1)(allow default)',
    // ps and top run as root, which the sandbox refuses. They only show things.
    '(allow process-exec (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top"))',
    '(deny file-write*)(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd")',
    '(require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty"))' + tree(dirs) + ')',
    keep.hooks.length || keep.startup.length ? '(deny file-write* ' + tree([...keep.hooks, ...keep.startup]) + ')' : '',
    ...keep.git.map((dir) => '(deny file-write-unlink (literal ' + at(dir) + '))'),
    '(deny file-read-data file-write* ' + tree([...hide, ...programs]) + ')',
    // A program that listens on a file, as terminals, agents and Docker do. Only names of the internet, and its own.
    '(deny network-outbound (remote unix-socket))(allow network-outbound (literal "/private/var/run/mDNSResponder") ' + dirs.filter((dir) => !temps.includes(dir)).map((dir) => '(remote unix-socket (subpath ' + at(dir) + '))').join('') + ')',
    '(deny network-outbound ' + ports.map((port) => '(remote tcp "*:' + port + '")(remote tcp "localhost:' + port + '")').join('') + ')',
    '(deny process-exec (regex #"/(' + REMOTE.join('|') + ')$"))',
    // The keychain, and the clipboard. What checks certificates is another one.
    '(deny mach-lookup ' + services('com.apple.SecurityServer', 'com.apple.securityd', 'com.apple.securityd.xpc', 'com.apple.securityd.general', 'com.apple.securityd.system') + '(global-name-regex #"^com\\.apple\\.pasteboard\\."))',
    // It writes the settings of any program for whoever asks. Without it they are read from their files.
    '(deny mach-lookup ' + services('com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon') + ')',
    // Other programs: start them, steer them, end them, press keys in them, read their memory.
    '(deny job-creation)(deny lsopen)(deny appleevent-send)(deny hid-control)(deny mach-priv-task-port)(deny authorization-right-obtain)(deny signal)(allow signal (target same-sandbox))',
    '(deny device-camera)(deny device-microphone)'
  ].join('');
  return { rule, params };
}

// ----------------------------------------------------------------- Linux
let found;
// bubblewrap, and what of it is allowed here: some systems have it and refuse it, or a part.
function bwrap() {
  if (found === undefined) {
    found = null;
    for (const file of BWRAP) {
      if (!fs.existsSync(file)) continue;
      const works = (...more) => cp.spawnSync(file, ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/run', ...more, '--', '/bin/sh', '-c', 'exit 0'], { stdio: 'ignore', timeout: 5000 }).status === 0;
      const own_ = ['--unshare-pid', '--proc', '/proc'];
      if (works(...own_)) found = { file, more: own_ };
      else if (works()) found = { file, more: [] };
      if (found) break;
    }
  }
  return found;
}

// Landlock keeps a command from ports, and from sockets that are no files (X11
// has one). Node cannot ask for it; Perl can, and nearly every Linux has it.
// Without either the command runs as it is, still in the rest of the sandbox.
const LANDLOCK = `my %no = map { $_ => 1 } split /,/, shift;
my $v = syscall(444, 0, 0, 1);
if ($v >= 4) {
  my $attr = pack($v >= 6 ? "QQQ" : "QQ", 0, 2, 3);
  my $fd = syscall(444, $attr, length $attr, 0);
  if ($fd >= 0) {
    for my $port (1 .. 65535) { next if $no{$port}; my $rule = pack("QQ", 2, $port); syscall(445, $fd, 2, $rule, 0); }
    syscall(446, $fd, 0);
  }
}
exec { $ARGV[0] } @ARGV or exit 127;`;

const kinds = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; } };
// The sockets of other programs in a temp folder, also one folder down (tmux, ssh-agent, X11).
function sockets(dir, skip) {
  const list = [];
  for (const entry of kinds(dir)) {
    const at = path.join(dir, entry.name);
    if (skip.some((keep) => inside(keep, at) || inside(at, keep))) continue;
    if (entry.isSocket()) list.push({ at, folder: false });
    else if (entry.isDirectory() && (/^(\.X11-unix|\.ICE-unix|tmux-\d+)$/.test(entry.name) || kinds(at).some((e) => e.isSocket()))) list.push({ at, folder: true });
  }
  return list;
}

// What to cover of the private places: those that are there, each once, by the
// name it really has. Nothing in a folder that is covered itself: that one is
// empty then and read-only, so bubblewrap could not cover a file in it and
// would start no command at all.
function covers(hide) {
  const list = [];
  for (const at of hide) {
    if (real(at) !== at) continue; // not there, or a link: where it leads is in the list
    try { list.push({ at, stat: fs.lstatSync(at) }); } catch (_) { /* gone */ }
  }
  return list.filter(({ at }) => !list.some((other) => other.at !== at && other.stat.isDirectory() && inside(at, other.at)));
}

// The empty file that stands in for a private one. Not in the box, where a
// command could swap it, and the same one each time: bubblewrap fails when it is
// replaced while another command starts.
function emptyFile(home) {
  if (!own(path.join(home, '.WebLLM'), 'box')) return null;
  const file = path.join(real(path.join(home, '.WebLLM')), '.empty');
  const good = () => { try { const stat = fs.lstatSync(file); return stat.isFile() && stat.size === 0 && stat.nlink === 1; } catch (_) { return false; } };
  if (good()) return file;
  try { fs.writeFileSync(file, '', { mode: 0o400, flag: 'wx' }); return file; } catch (_) { /* another command was faster, or it is something else */ }
  return good() ? file : put(file, '');
}

function linuxArgs({ dirs, keep, hide, cwd, home, env = process.env, uid = process.getuid ? process.getuid() : 0 }) {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev'];
  // Graphics, for games and windows. Not disks, keyboards or other terminals.
  for (const name of ['dri', 'dxg', 'nvidia0', 'nvidiactl', 'nvidia-modeset', 'nvidia-uvm', 'nvidia-uvm-tools', 'kfd', 'snd']) args.push('--dev-bind-try', '/dev/' + name, '/dev/' + name);
  args.push(...bwrap().more, '--unshare-ipc', '--unshare-uts');
  // Where services listen: buses, systemd, Docker, agents, and Windows from WSL.
  const nothing = emptyFile(home);
  const names = real('/etc/resolv.conf');
  args.push('--tmpfs', '/run');
  for (const dir of ['/mnt/wsl', '/mnt/wslg']) if (real(dir)) args.push('--tmpfs', dir);
  // Windows' own drives in WSL: people's files there are not for reading.
  for (const entry of real('/mnt/wsl') ? kinds('/mnt') : []) if (/^[a-z]$/.test(entry.name) && real('/mnt/' + entry.name + '/Users')) args.push('--tmpfs', '/mnt/' + entry.name + '/Users');
  if (names && /^\/(run|mnt)\//.test(names)) args.push('--ro-bind', names, names);
  for (const dir of ['/run/current-system', '/run/booted-system', '/run/opengl-driver']) if (real(dir)) args.push('--ro-bind', dir, dir);
  const runtime = '/run/user/' + uid;
  args.push('--perms', '0700', '--dir', runtime);
  // Wayland keeps windows apart from each other; X11 does not, so that one is closed.
  const shown = env.WAYLAND_DISPLAY && real(path.resolve(env.XDG_RUNTIME_DIR || runtime, env.WAYLAND_DISPLAY));
  if (shown) args.push('--ro-bind', shown, path.join(runtime, 'wayland-0'), '--setenv', 'WAYLAND_DISPLAY', 'wayland-0');
  args.push('--setenv', 'XDG_RUNTIME_DIR', runtime);

  for (const dir of dirs) args.push('--bind', dir, dir);
  const temps = [...new Set(['/tmp', '/var/tmp', real(os.tmpdir())])].filter((dir) => dir && dirs.includes(dir));
  const mine = dirs.filter((dir) => !temps.includes(dir));
  for (const dir of temps) for (const { at, folder } of sockets(dir, mine)) args.push(...(folder ? ['--tmpfs', at] : ['--ro-bind', '/dev/null', at]));
  // What is there stays as it is. A folder for hooks that is not there cannot be named.
  for (const at of [...keep.hooks, ...keep.startup]) if (real(at)) args.push('--ro-bind', real(at), real(at));
  for (const { at, stat } of covers(hide)) {
    if (stat.isDirectory()) args.push('--tmpfs', at, '--remount-ro', at);
    else args.push('--ro-bind', stat.isFile() && nothing ? nothing : '/dev/null', at);
  }
  for (const at of remotes()) args.push('--ro-bind', '/dev/null', at);
  // The way from WSL to Windows' programs.
  if (real('/mnt/wsl') && real('/init')) args.push('--ro-bind', '/dev/null', real('/init'));
  args.push('--die-with-parent', '--chdir', cwd);
  return args;
}

/** Whether this system keeps commands in the folder itself. */
function available(platform = process.platform) {
  if (platform !== process.platform) return false;
  if (platform === 'darwin') return fs.existsSync(MAC);
  return platform === 'linux' && Boolean(bwrap());
}

/**
 * How to run a bash command in the sandbox.
 * @param {number[]} [ports] more ports it may not reach: WebLLM's own
 * @returns {{ file: string, args: string[] } | null}  null: there is none here
 */
function wrap({ command, root, cwd, ports = [], platform = process.platform, home = os.homedir(), tmp, env = process.env }) {
  if (!root || !available(platform)) return null;
  const at = { root, cwd, platform, home, tmp };
  const dirs = writable(at);
  const keep = kept(at);
  const hide = hidden({ ...at, env });
  const no = [...new Set([...PORTS, ...ports.filter((port) => Number.isInteger(port) && port > 0 && port < 65536)])];
  if (platform === 'darwin') {
    const { rule, params } = macRule({ dirs, keep, hide, ports: no, temps: ['/private/tmp', '/private/var/tmp', real(tmp || os.tmpdir())] });
    return { file: MAC, args: [...params.flatMap((dir, i) => ['-D', 'P' + i + '=' + dir]), '-p', rule, '/bin/bash', '-c', command] };
  }
  const perl = ['/usr/bin/perl', '/bin/perl'].find((file) => fs.existsSync(file));
  return { file: bwrap().file, args: [...linuxArgs({ dirs, keep, hide, cwd: cwd || root, home, env }), '--', ...(perl ? [perl, '-e', LANDLOCK, no.join(',')] : []), 'bash', '-c', command] };
}

// What to add for the AI when the system may have refused a write.
const REFUSED = /Operation not permitted|Permission denied|Read-only file system|\bEPERM\b|\bEACCES\b|\bEROFS\b|\[WebLLM\] The sandbox|could not read Username|terminal prompts disabled/i;
function hint(text, root) {
  return REFUSED.test(text) ? '\n[WebLLM] The sandbox is on: commands can write only inside ' + root + ' and the temp folder. They cannot use SSH, your keys, saved sign-ins, the clipboard or other programs. If that is what stopped it, find a way inside that folder, or ask the user to do this step or to turn off the sandbox in WebLLM.\n' : '';
}

/** For Linux without it: what to tell, or ''. */
function missing({ platform = process.platform, has = available, exists = fs.existsSync } = {}) {
  if (platform !== 'linux' || has(platform)) return '';
  const less = 'The sandbox can only read each command here, not stop what a script does. ';
  if (BWRAP.some((file) => exists(file))) return less + 'This Linux does not let bubblewrap work: see webllm docs.';
  const line = [['/usr/bin/apt-get', 'sudo apt-get install bubblewrap'], ['/usr/bin/dnf', 'sudo dnf install bubblewrap'], ['/usr/bin/pacman', 'sudo pacman -S bubblewrap']].find(([file]) => exists(file));
  return less + 'For that, install bubblewrap' + (line ? ': ' + line[1] : '.');
}

module.exports = { missing, available, wrap, environment, writable, gitFolders, hint, PORTS };
