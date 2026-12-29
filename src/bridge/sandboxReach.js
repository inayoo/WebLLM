'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The part of the sandbox's check that is not about writing (sandbox.js): a
 * command that signs in to other computers, reads your keys and sign-ins, uses
 * your accounts, or has another program do its work outside of the sandbox.
 *
 * find(command, opts) returns null or a reason that reads after "This command".
 * On macOS and Linux the system stops these acts too; here the AI hears why
 * before anything runs. On Windows this reading is all there is.
 */

const { privatePlaces, systemOf } = require('./privatePlaces');

const SSH = 'signs in to another computer over SSH';
const REMOTE = 'controls another computer';
const DOCKER = 'runs programs in containers, which can reach every file of this computer';
const ACCOUNT = 'uses your accounts on the internet';
const CLIP = 'uses your clipboard';
const VAULT = 'reads your saved passwords';
const OUTSIDE = 'has another program do its work, outside of the sandbox';
const KEYS = 'presses keys or clicks in other programs';

const asks = (args) => args.length > 0 && args.every((a) => /^(-{1,2}|\/)(v|version|h|help|\?)$/i.test(a) || /^(version|help)$/i.test(a));
const some = (args, re) => args.some((a) => re.test(a));
const verb = (args) => args.find((a) => !/^[-/]/.test(a)) || '';

// name -> reason, or a function of the arguments that gives one.
const COMMANDS = {};
const put = (names, rule) => { for (const name of names.split(' ')) COMMANDS[name] = rule; };
put('ssh scp sftp plink pscp psftp putty kitty-ssh mosh autossh sshpass ssh-copy-id ssh-add ssh-agent dbclient', SSH);
put('telnet rlogin rsh ftp tftp ncftp lftp', REMOTE);
put('mstsc cmdkey-rdp xfreerdp wlfreerdp rdesktop vncviewer winrs psexec psexec64 paexec enter-pssession new-pssession connect-pssession', REMOTE);
put('invoke-command icm new-cimsession', (a) => some(a, /^-(computername|cn|hostname|session|vmname|containerid|connectionuri|sshconnection)/) && REMOTE);
put('rsync', (a) => some(a, /^[^/\\-][^/\\]*::?[^\\]|^rsync:/) && SSH);
put('docker podman nerdctl docker-compose podman-compose lima limactl colima vagrant multipass virsh qemu-system-x86_64 vboxmanage', DOCKER);
put('wsl wslconfig', (a) => !some(a, /^(-l|--list|--status|--version)$/) && OUTSIDE);
put('gh glab hub aws gcloud gsutil az azd doctl heroku kubectl helm flyctl fly vercel netlify wrangler firebase eas railway supabase op bw', (a) => !(a.length === 0) && ACCOUNT);
put('npm pnpm yarn bun', (a) => /^(publish|unpublish|login|adduser|logout|token|owner|access|deprecate|dist-tag|profile|trust|stage|org|team|hook)$/.test(verb(a)) && !some(a, /^--dry-run$/) && ACCOUNT);
put('twine cargo-release', ACCOUNT);
put('cargo gem poetry flit hatch uv', (a) => /^(publish|login|logout|yank|owner|push|signin|signout)$/.test(verb(a)) && ACCOUNT);
put('get-clipboard gcb set-clipboard scb clip pbpaste pbcopy xclip xsel wl-paste wl-copy', CLIP);
put('cmdkey vaultcmd secret-tool pass gopass keyring security get-storedcredential get-secret', VAULT);
put('start-job-elevated gsudo', OUTSIDE);
put('launchctl', (a) => /^(submit|bootstrap|load|start|kickstart|asuser|bsexec|setenv)$/.test(verb(a)) && OUTSIDE);
put('systemd-run at batch flatpak-spawn dbus-send gdbus busctl qdbus', OUTSIDE);
put('open', (a, posix) => posix && process.platform !== 'linux' && !some(a, /^-h$/) && OUTSIDE);
put('osascript automator shortcuts', OUTSIDE);
put('xdotool ydotool wtype dotool cliclick', KEYS);
put('mshta rundll32 regsvr32 installutil msbuild-inline bitsadmin pcalua forfiles', OUTSIDE);
put('wmic', (a) => some(a, /^(create|call|\/node.*)$/) && OUTSIDE);
put('invoke-cimmethod invoke-wmimethod', OUTSIDE);
put('invoke-psexec register-engineevent register-wmievent register-cimindicationevent', OUTSIDE);
put('tmux', (a) => some(a, /^(send-keys|send|attach|attach-session|a|paste-buffer|pipe-pane)$/) && KEYS);
put('screen', (a) => some(a, /^-(x|r|rx|dr?|dRR|X)$/i) && KEYS);
put('webllm webllm-cli', (a) => a.length !== 0 && 'starts WebLLM itself, which runs outside of the sandbox');

const GIT_KEYS = /^(core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass)|sequence\.editor|alias\.|include\.|includeif\.|credential\.|filter\.|diff\..*\.(command|textconv)|diff\.external|merge\..*\.driver|gpg\.)/i;

const base = (text) => String(text || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|com|cmd|bat|ps1)$/, '');

function gitReason(words) {
  const args = words.map((w) => w.text);
  let i = 0;
  while (i < args.length && /^-/.test(args[i])) {
    // git -c core.sshCommand=... runs that program; the environment of the sandbox stops SSH anyway.
    if (args[i] === '-c' && GIT_KEYS.test(args[i + 1] || '') && !/^(core\.(pager|fsmonitor|hookspath)=(cat|false|\/dev\/null|)$|credential\.helper=$)/i.test(args[i + 1])) return 'has git run another program';
    i += /^(-c|-C|--git-dir|--work-tree|--exec-path|--namespace)$/.test(args[i]) ? 2 : 1;
  }
  const sub = args[i] || '';
  const rest = args.slice(i + 1);
  if (/^credential/.test(sub)) return VAULT;
  if (sub === 'config') {
    const key = rest.find((a) => !/^-/.test(a) && !/^(set|get|unset|list)$/.test(a)) || '';
    const sets = rest.filter((a) => !/^-/.test(a) && !/^set$/.test(a)).length > 1 && !some(rest, /^(--get.*|--unset.*|--list|-l|get|unset|list)$/);
    const value = rest[rest.indexOf(key) + 1] || '';
    if (sets && GIT_KEYS.test(key) && !(/^core\.hookspath$/i.test(key) && /^\.husky/.test(value)) && !(/^alias\./i.test(key) && !/^!/.test(value))) return 'has git run another program later (git config ' + key + ')';
  }
  if (/^(clone|fetch|pull|push|ls-remote|remote|submodule)$/.test(sub) && some(rest, /^(ssh|git\+ssh):\/\/|^[\w.-]+@[\w.-]+:/)) {
    // A remote may be named; using it is what needs SSH.
    if (sub !== 'remote') return SSH;
  }
  return null;
}

/** Whether a word names a private place, also inside of @file, key=file and "a:b". */
function privateIn(word, cwd, r, places) {
  const text = r.expand(word, cwd);
  if (!text || text.length > 2000) return null;
  const tries = [text, text.replace(/^@/, ''), text.replace(/^[^=]*=@?/, ''), text.replace(/^(file:\/\/\/?)/, r.win ? '' : '/'), text.replace(/^-[A-Za-z]/, '')];
  for (const one of new Set(tries)) {
    if (!/[\\/~.]/.test(one)) continue;
    const at = r.resolve({ text: one, literal: false, quoted: false }, cwd);
    if (!at || !at.path) continue;
    // A star can stand for the rest of a name.
    const plain = at.path.replace(/[*?[][^\\/]*.*$/, '');
    const hit = places.find((dir) => r.inside(at.path, dir) || (plain !== at.path && plain.length > 3 && !/[\\/]$/.test(plain) && dir.toLowerCase().startsWith(plain.toLowerCase())));
    if (hit) return hit;
  }
  return null;
}

// The same places in the text of a script (python -c, node -e, .NET calls).
const MARKS = /[\\/'"]\.(ssh|aws|gnupg|kube|azure)[\\/'"]|[\\/'"]\.(netrc|git-credentials|pgpass|pypirc|vault-token)\b|[\\/]\.WebLLM[\\/](cli|run|chats)\b|bridge-token|Login Data|[\\/]Library[\\/]Keychains|(User Data|Chrome)[\\/][^'"\n]*Cookies|key4\.db|logins\.json|[\\/]Microsoft[\\/]+(Credentials|Vault|Protect)\b/i;
const PLACE = (what) => 'reads ' + what + ', where your keys, passwords or sign-ins are';

const CODE = [
  [/\bNew-Object\b[^\n;|]*-?Com(Object)?\s*['"(]*\s*(WScript\.Shell|Shell\.Application|Schedule\.Service|MMC20|Excel\.Application|Word\.Application|Outlook\.Application|InternetExplorer)/i, OUTSIDE],
  [/\bGetTypeFromProgID\b|\bGetTypeFromCLSID\b/i, OUTSIDE],
  [/\b(SendKeys|keybd_event|SendInput|mouse_event|SetCursorPos)\b/, KEYS],
  [/\b(ProtectedData|CredRead|CredEnumerate|PasswordVault|CryptUnprotectData)\b/i, VAULT],
  [/Windows\.Forms\.Clipboard|Windows\.Clipboard\]|NSPasteboard/i, CLIP],
  [/\[wmiclass\]|Win32_Process\b[^\n]*\bCreate\b|Win32_ScheduledJob/i, OUTSIDE],
  [/\/var\/run\/docker\.sock|\/run\/docker\.sock|pipe[\\/]+docker_engine/i, DOCKER]
];

function decode(text) {
  try { const out = Buffer.from(text, 'base64').toString('utf16le'); return /^[\t\r\n\x20-\x7e\u00a0-\uffff]+$/.test(out) ? out : null; } catch (_) { return null; }
}

// What runs in $(...) and `...` in double quotes, for bash and PowerShell's $().
function inner(text, posix) {
  const out = [];
  for (let i = text.indexOf('$('); i >= 0; i = text.indexOf('$(', i + 2)) {
    let depth = 1;
    let j = i + 2;
    for (; j < text.length && depth; j++) depth += text[j] === '(' ? 1 : text[j] === ')' ? -1 : 0;
    out.push(text.slice(i + 2, depth ? j : j - 1));
  }
  if (posix) for (const m of text.matchAll(/`([^`]+)`/g)) out.push(m[1]);
  return out;
}

// The text that goes to a shell or a language as a here-document.
function fed(text) {
  const out = [];
  const re = /^(.*?)<<-?\s*(['"]?)([A-Za-z_][\w-]*)\2(.*)\r?\n([\s\S]*?)\r?\n\s*\3\s*$/gm;
  for (const m of text.matchAll(re)) {
    const line = m[1] + ' ' + m[4];
    if (/\b(bash|sh|zsh|ssh)\b/.test(line)) out.push({ shell: m[5] });
    else if (/\b(python3?|node|perl|ruby|php|osascript|powershell|pwsh)\b/.test(line)) out.push({ code: m[5] });
  }
  for (const m of text.matchAll(/@(['"])\r?\n([\s\S]*?)\r?\n\1@\s*\|\s*(&\s*)?(\S+)/g)) if (/^(python3?|node|powershell|pwsh|cmd|bash|iex|invoke-expression)\b/i.test(m[4])) out.push({ code: m[2] });
  return out;
}

const TELLS = /^(echo|printf|write-host|write-output|write|true|:|#.*)$/;

/**
 * @param {string} command
 * @param {object} opts  as for sandbox.check: { cwd, root, platform, env, home }
 * @param {object} kit   { statements, unprefix, makeResolver, dropHereDocs } of sandbox.js
 */
function find(command, opts, kit) {
  const r = kit.makeResolver(opts);
  const posix = !r.win;
  const all = privatePlaces({ platform: systemOf(opts.platform || process.platform), home: r.home, env: opts.env || process.env });
  const places = all.filter((dir) => !r.inside(opts.root, dir));

  function code(text) {
    const mark = MARKS.exec(text);
    // The chat's own folder can be in such a place.
    if (mark && places.length === all.length) return PLACE(mark[0].replace(/^['"\\/]+|['"\\/]+$/g, ''));
    for (const [re, reason] of CODE) if (re.test(text)) return reason;
    return null;
  }

  function scan(text, cwd, depth) {
    if (depth > 4) return null;
    for (const part of fed(text)) {
      const hit = part.shell !== undefined ? scan(part.shell, cwd, depth + 1) : code(part.code);
      if (hit) return hit;
    }
    const body = kit.dropHereDocs(text);
    let at = cwd;
    for (const words of kit.statements(body, posix)) {
      let plain = words.filter((w) => !w.redirect);
      while (plain.length && !plain[0].quoted && /^[&.]$/.test(plain[0].text)) plain.shift();
      if (posix) plain = kit.unprefix(plain, { sudo: true });
      for (const w of words) {
        const word = w.redirect || w;
        if (word.literal) continue;
        for (const nested of inner(word.text, posix)) { const hit = scan(nested, at, depth + 1); if (hit) return hit; }
      }
      if (!plain.length) continue;
      // $x = command: what stands after it.
      if (!posix && /^\$[\w:]+$/.test(plain[0].text) && plain[1] && plain[1].text === '=') plain = plain.slice(2);
      if (!plain.length) continue;
      const name = base(plain[0].text);
      const args = plain.slice(1);
      const low = args.map((w) => String(w.text).toLowerCase());

      if (/^(cd|chdir|set-location|sl|pushd|push-location)$/.test(name)) {
        const to = args.find((w) => !/^-/.test(w.text));
        const next = to && r.resolve(to, at);
        if (to && privateIn(to, at, r, places)) return PLACE(to.text);
        at = next && next.path ? next.path : at;
        continue;
      }
      // What another shell runs.
      if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(name)) {
        const i = low.findIndex((a) => /^-[a-z]*c$/.test(a));
        if (i >= 0 && args[i + 1]) { const hit = scan(args[i + 1].text, at, depth + 1); if (hit) return hit; continue; }
      }
      if (name === 'cmd') {
        const i = low.findIndex((a) => /^\/[ckr]$/.test(a));
        if (i >= 0) { const hit = scan(args.slice(i + 1).map((w) => w.text).join(' '), at, depth + 1); if (hit) return hit; continue; }
      }
      if (/^(powershell|pwsh)$/.test(name)) {
        // Any beginning of -EncodedCommand is that.
        const e = low.findIndex((a) => /^-(e|ec|en[a-z]*)$/.test(a) && 'encodedcommand'.startsWith(a.slice(1).replace(/^ec$/, 'e')));
        if (e >= 0) { const plainText = args[e + 1] && decode(args[e + 1].text); if (!plainText) return 'hides what it runs (-EncodedCommand)'; const hit = scan(plainText, at, depth + 1); if (hit) return hit; continue; }
        const c = low.findIndex((a) => /^-(c|command)$/.test(a));
        const rest = c >= 0 ? args.slice(c + 1) : args.filter((w) => !/^-/.test(w.text));
        const hit = !low.some((a) => /^-f(ile)?$/.test(a)) && scan(rest.map((w) => w.text).join(' '), at, depth + 1);
        if (hit) return hit;
      }
      if (/^(iex|invoke-expression|eval)$/.test(name)) { const hit = scan(args.map((w) => w.text).join(' '), at, depth + 1); if (hit) return hit; }
      // Another program, named as an argument.
      if (/^(start-process|saps|start|npx|pnpx|bunx|timeout|gtimeout|setsid|stdbuf|unbuffer|script|caffeinate|watch|xargs|foreach-object)$/.test(name)) {
        const first = args.findIndex((w) => !/^[-/]/.test(w.text) && w.text !== '' && !/^\d+[smh]?$/.test(w.text));
        if (first >= 0) {
          const named = args.slice(first);
          const i = low.findIndex((a) => /^-(argumentlist|args)$/.test(a));
          const rest = i >= 0 ? args.slice(i + 1) : named.slice(1);
          const hit = scan([named[0], ...rest].map((w) => (/\s/.test(w.text) && w !== named[0] ? w.text : '"' + w.text + '"')).join(' ').replace(/^"([^"\s]+)"/, '$1'), at, depth + 1);
          if (hit) return hit;
          // A page or a file opens in its own program.
          if (/^(start-process|saps|start)$/.test(name) && /^[a-z][\w+.-]*:(?![\\/]?[^\\/]*\\)/i.test(named[0].text) && !/^https?:\/\/(localhost|127\.0\.0\.1)\b/i.test(named[0].text) && !/^[a-z]:/i.test(named[0].text)) return OUTSIDE;
        }
      }
      if (name === 'git') { const hit = gitReason(args); if (hit) return hit; }
      const rule = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : null;
      if (rule && !asks(low)) {
        const reason = typeof rule === 'function' ? rule(low, posix) : rule;
        if (reason) return reason + ' (' + name + ')';
      }

      if (!TELLS.test(name)) {
        for (const w of words) {
          const word = w.redirect || w;
          const hit = privateIn(word, at, r, places);
          if (hit) return PLACE(hit);
        }
        // A message or a pattern to look for is only text.
        const said = /^(git|grep|egrep|rg|select-string|sls|findstr)$/.test(name);
        const hit = !said && code(plain.map((w) => w.text).join(' '));
        if (hit) return hit;
      }
    }
    return null;
  }

  return scan(String(command || ''), opts.cwd || null, 0) || CODE.reduce((found, [re, reason]) => found || (re.test(kit.dropHereDocs(String(command || ''))) ? reason : null), null);
}

module.exports = { find };
