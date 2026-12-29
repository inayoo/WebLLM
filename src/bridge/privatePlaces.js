'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What a command in the sandbox may not see: the places of keys, passwords and
 * sign-ins, WebLLM's own files that let one run commands without the sandbox,
 * and the variables that hold tokens. Used by the system's sandbox
 * (osSandbox.js), by the check of the command's text (sandbox.js) and by the
 * tools that send a file to the AI (tools/index.js).
 */

const nodePath = require('path');
const os = require('os');

// In the home folder of every system.
const HOME = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.oci', '.password-store', '.terraform.d',
  '.config/gh', '.config/hub', '.config/glab-cli', '.config/gcloud', '.config/doctl', '.config/heroku', '.config/rclone',
  '.config/ngrok', '.config/op', '.config/1Password', '.config/Bitwarden', '.config/containers', '.config/sops', '.config/age',
  '.config/git/credentials', '.git-credentials', '.netrc', '_netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.pgpass', '.my.cnf', '.vault-token', '.s3cfg', '.boto',
  '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties', '.nuget/NuGet',
  '.claude/.credentials.json', '.claude.json', '.codex/auth.json', '.gemini/oauth_creds.json', '.config/github-copilot',
  '.bash_history', '.zsh_history', '.zsh_sessions', '.sh_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history',
  '.local/share/fish/fish_history',
  // WebLLM: its sign-in and token, the way to its terminals, your chats and inputs.
  '.WebLLM/cli', '.WebLLM/run', '.WebLLM/chats', '.WebLLM/cli.json', '.WebLLM/cli-history.json'
];
const BY_SYSTEM = {
  darwin: [
    'Library/Keychains', 'Library/Cookies', 'Library/Safari', 'Library/Messages', 'Library/Mail', 'Library/Calendars',
    'Library/Application Support/AddressBook', 'Library/Application Support/com.apple.TCC', 'Library/Application Support/MobileSync',
    ...['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Firefox', 'Arc', 'Vivaldi', 'com.operasoftware.Opera', 'com.operasoftware.OperaGX', 'Orion', 'zen',
      '1Password', 'Bitwarden', 'KeePassXC', 'Signal', 'Slack', 'discord', 'Telegram Desktop', 'Claude', 'WebLLM', 'LLM2Shell'].map((name) => 'Library/Application Support/' + name),
    'Library/Group Containers', 'Library/Containers/com.apple.Safari', 'Library/Containers/com.apple.mail', 'Library/Containers/com.apple.Notes'
  ],
  linux: [
    '.mozilla', '.thunderbird', '.pki', '.Xauthority', '.ICEauthority', '.local/share/keyrings', '.local/share/kwalletd', 'snap/firefox', 'snap/chromium', '.var/app',
    ...['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'BraveSoftware', 'microsoft-edge', 'vivaldi', 'opera', 'KeePassXC', 'keepassxc', 'Signal', 'Slack', 'discord', 'Claude', 'WebLLM', 'LLM2Shell'].map((name) => '.config/' + name)
  ],
  win32: [
    ...['Mozilla', 'Thunderbird', 'Opera Software', 'gnupg', 'GitHub CLI', 'gcloud', 'NuGet', 'Bitwarden', '1Password', 'KeePass', 'KeePassXC', 'Signal', 'Slack', 'discord', 'Telegram Desktop', 'Claude', 'WebLLM', 'LLM2Shell',
      'Microsoft/Credentials', 'Microsoft/Protect', 'Microsoft/Crypto', 'Microsoft/Vault', 'Microsoft/Windows/PowerShell/PSReadLine'].map((name) => 'AppData/Roaming/' + name),
    ...['Google/Chrome/User Data', 'Google/Chrome Beta/User Data', 'Chromium/User Data', 'BraveSoftware', 'Microsoft/Edge/User Data', 'Vivaldi/User Data', 'Opera Software', 'Mozilla', 'Arc',
      'Microsoft/Credentials', 'Microsoft/Vault', '1Password', 'WebLLM', 'LLM2Shell'].map((name) => 'AppData/Local/' + name)
  ]
};

const systemOf = (platform) => (/^win/i.test(platform) ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux');

/** The full paths of the private places, whether or not they are there. */
function privatePlaces({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const system = systemOf(platform);
  const P = system === 'win32' ? nodePath.win32 : nodePath.posix;
  const list = [...HOME, ...BY_SYSTEM[system]].map((name) => P.join(home, ...name.split('/')));
  if (system === 'linux') list.push('/etc/shadow', '/etc/gshadow', '/etc/sudoers.d', '/etc/ssh');
  if (system === 'darwin') list.push('/Library/Keychains', '/private/etc/master.passwd');
  // Where WebLLM keeps its files when told so.
  if (env.WEBLLM_HOME) for (const name of ['cli', 'run', 'chats', 'cli.json', 'cli-history.json']) list.push(P.join(env.WEBLLM_HOME, name));
  if (env.AWT_TOKEN_FILE) list.push(env.AWT_TOKEN_FILE);
  if (env.AWT_MCP_CONFIG) list.push(env.AWT_MCP_CONFIG);
  return [...new Set(list.filter((at) => P.isAbsolute(at)))];
}

// Files that run by themselves later: when a terminal opens, at sign-in, or with git.
const STARTUP = ['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.zlogout', '.config/fish', '.config/autostart', '.config/systemd',
  '.config/environment.d', '.config/git', '.gitconfig', '.xprofile', '.xinitrc', '.xsessionrc', '.vimrc', '.config/nvim', '.tmux.conf', 'Library/LaunchAgents', '.WebLLM/cli', '.WebLLM/run', '.WebLLM/cli.json', '.WebLLM/.empty'];
function startupFiles({ home = os.homedir() } = {}) { return STARTUP.map((name) => nodePath.join(home, ...name.split('/'))); }

// ------------------------------------------------------------ environment
const SECRET = /(^|_)(TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|CREDENTIALS?|APIKEY|PAT|COOKIE)(_|\d|$)|TOKEN$|SECRET$|PASSWORD$|(API|ACCESS|PRIVATE|SECRET|SIGNING|ENCRYPTION|AUTH|SERVICE|ACCOUNT|MASTER|DEPLOY|LICENSE)_?KEY/i;
const KEEP = /^(PWD|OLDPWD)$/i;
// The ways to programs outside: an agent that signs in with your keys, a bus, a terminal.
const LINKS = /^(SSH_|GPG_|GNOME_KEYRING|DBUS_|DOCKER_|KUBECONFIG|WSL_INTEROP|TMUX|STY$|VSCODE_|GIT_ASKPASS|GIT_SSH|SUDO_ASKPASS|XAUTHORITY|SESSION_MANAGER|ICEAUTHORITY|AWT_|WEBLLM_|AWS_|AZURE_|GOOGLE_APPLICATION|KITTY_LISTEN_ON|ALACRITTY_SOCKET|WEZTERM_UNIX_SOCKET|NVIM|ITERM_SESSION|TERM_SESSION_ID|BASH_ENV$|ENV$|PROMPT_COMMAND$)/i;

const NO_SSH = '[WebLLM] The sandbox does not allow SSH, so git cannot use it either.';

/**
 * The environment of a command in the sandbox: without tokens, without the way
 * to your keys, and with git that uses no saved sign-in.
 */
function cleanEnv(env, { platform = process.platform } = {}) {
  const win = /^win/i.test(platform);
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || LINKS.test(name) || (SECRET.test(name) && !KEEP.test(name))) continue;
    // An address with a password in it. A proxy is needed to reach the internet.
    if (/^[a-z][\w+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i.test(value) && !/_proxy$/i.test(name)) continue;
    out[name] = value;
  }
  if (win) {
    // Windows' own ssh, for programs that start it. Git's folder has more in it.
    for (const name of Object.keys(out)) if (/^path$/i.test(name)) out[name] = out[name].split(';').filter((dir) => !/[\\/]OpenSSH[\\/]?$/i.test(dir.trim().replace(/"/g, ''))).join(';');
  }
  out.GIT_SSH_COMMAND = "sh -c 'echo \"" + NO_SSH + "\" >&2; exit 1' --";
  out.GIT_TERMINAL_PROMPT = '0';
  out.GCM_INTERACTIVE = 'never';
  // The last word on this for git, after its files.
  const count = Number(out.GIT_CONFIG_COUNT) || 0;
  out.GIT_CONFIG_COUNT = String(count + 1);
  out['GIT_CONFIG_KEY_' + count] = 'credential.helper';
  out['GIT_CONFIG_VALUE_' + count] = '';
  return out;
}

module.exports = { privatePlaces, startupFiles, cleanEnv, systemOf, NO_SSH };
