'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Sandbox for commands the AI runs on its own (Agentic mode and Auto-run).
 * While it is on, such a command may write only inside its chat's folder
 * (the workspace, or the default folder for new projects) and the temp
 * folder. It may not sign in to other computers, read your keys and sign-ins,
 * use your accounts, or have a program outside work for it (sandboxReach.js).
 * Other reading is not limited. Commands the user runs never pass here.
 *
 * check(command, { cwd, root, platform, env }) returns null, or
 * { target, reason } in plain words.
 *
 * This reads the command text, the way a careful person would: it knows the
 * common ways PowerShell, cmd, and bash write files (cmdlets, their aliases,
 * redirection, installers, git, npm, pip). A program that writes files on
 * its own (a script it runs) is not seen. It is a guard rail for an AI that
 * is told the rule, not a security boundary. On macOS and Linux the system's
 * own sandbox is one (osSandbox.js).
 */

const nodePath = require('path');
const os = require('os');
const sandboxReach = require('./sandboxReach');

// PowerShell parameters that take a value. Every other -Name is a switch.
const VALUED = new Set([
  'path', 'literalpath', 'filepath', 'destination', 'destinationpath', 'outfile', 'name', 'itemtype',
  'value', 'encoding', 'filter', 'include', 'exclude', 'newname', 'type', 'target', 'credential',
  'delimiter', 'inputobject', 'width', 'uri', 'method', 'headers', 'body', 'contenttype', 'useragent',
  'timeoutsec', 'stream', 'compressionlevel', 'property', 'propertytype', 'erroraction',
  'warningaction', 'informationaction', 'outvariable', 'errorvariable', 'scope', 'version',
  'requiredversion', 'minimumversion', 'source', 'as', 'childpath', 'workingdirectory', 'argumentlist',
  'repository', 'depth', 'pipelinevariable', 'outbuffer', 'count', 'tail', 'totalcount', 'readcount'
]);

// How each command names the files it writes.
//   named:  PowerShell parameters that hold a target
//   pos:    'all' positionals, 'last', or a list of positional indexes
const WRITERS = {};
function writer(names, spec) { for (const n of names) WRITERS[n] = spec; }
writer(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'unlink', 'shred'],
  { named: ['path', 'literalpath'], pos: 'all', del: true });
writer(['touch', 'mkdir', 'md', 'truncate'], { named: ['path', 'literalpath'], pos: 'all' });
writer(['new-item', 'ni'], { named: ['path', 'literalpath'], pos: [0], newItem: true });
writer(['set-content', 'add-content', 'ac', 'clear-content', 'clc', 'export-csv', 'epcsv', 'export-clixml', 'set-acl'],
  { named: ['path', 'literalpath'], pos: [0] });
writer(['out-file'], { named: ['filepath', 'literalpath'], pos: [0] });
writer(['tee-object', 'tee'], { named: ['filepath', 'literalpath'], pos: 'all' });
writer(['rename-item', 'rni', 'ren', 'rename'], { named: ['path', 'literalpath'], pos: [0] });
writer(['move-item', 'mi', 'move', 'mv'], { named: ['path', 'literalpath', 'destination'], pos: 'all' });
writer(['copy-item', 'cpi', 'copy', 'cp', 'xcopy', 'robocopy'], { named: ['destination'], pos: 'last', cmdlet: 'copy-item' });
writer(['expand-archive'], { named: ['destinationpath'], pos: [1], defaultCwd: true });
writer(['compress-archive'], { named: ['destinationpath'], pos: [1] });
writer(['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer'], { named: ['outfile', 'destination'], pos: [] });
writer(['set-itemproperty', 'sp', 'new-itemproperty', 'remove-itemproperty', 'rp', 'set-item', 'si', 'clear-item', 'cli'],
  { named: ['path', 'literalpath'], pos: [0] });
writer(['mklink'], { pos: [0] });
writer(['ln'], { pos: 'last' });
writer(['chmod', 'chown', 'chgrp'], { pos: 'rest' });

const GLOBAL_INSTALLERS = {
  winget: /^(install|uninstall|upgrade|update|remove|import|configure|repair)$/i,
  choco: /^(install|uninstall|upgrade|update|pin)$/i,
  scoop: /^(install|uninstall|update|reset)$/i,
  pipx: /^(install|uninstall|upgrade|inject|reinstall)/i,
  brew: /^(install|uninstall|upgrade|reinstall|remove|link|tap)$/i,
  'apt-get': /^(install|remove|purge|upgrade|dist-upgrade)$/i,
  apt: /^(install|remove|purge|upgrade|full-upgrade)$/i,
  dnf: /^(install|remove|upgrade|erase)$/i,
  yum: /^(install|remove|upgrade|erase)$/i,
  pacman: /^-(s|r|u)/i,
  snap: /^(install|remove|refresh)$/i,
  gem: /^(install|uninstall|update)$/i,
  cargo: /^(install|uninstall)$/i,
  go: /^install$/i,
  dotnet: /^tool$/i
};
const MODULE_INSTALLERS = /^(install-module|install-package|install-script|update-module|uninstall-module|uninstall-package|install-psresource|update-psresource|register-psrepository|register-scheduledtask|unregister-scheduledtask|new-service|new-psdrive)$/i;

function isWin(platform) { return /^win/i.test(platform || process.platform); }

// -------------------------------------------------------------- tokenizer

// Here-strings and heredocs are data: their text never runs as commands.
function dropHereDocs(text) {
  let out = text.replace(/@'\r?\n[\s\S]*?\r?\n'@/g, "''").replace(/@"\r?\n[\s\S]*?\r?\n"@/g, "''");
  const lines = out.split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(lines[i]);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== m[2]) j++;
    i = j;
  }
  out = kept.join('\n');
  return out;
}

/**
 * Split into statements, each a list of words. A word is
 * { text, literal } (literal: single-quoted, so no variables), and a
 * redirection becomes { redirect: word }.
 */
function statements(text, posix = false) {
  const result = [];
  let words = [];
  let cur = null;
  const flush = () => { if (cur) { words.push(cur); cur = null; } };
  const end = () => { flush(); if (words.length) result.push(words); words = []; };
  const word = () => (cur = cur || { text: '', literal: false, quoted: false });
  let redirectNext = false;
  const pushWord = () => {
    if (!cur) return;
    if (redirectNext) { words.push({ redirect: cur }); redirectNext = false; cur = null; return; }
    flush();
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // bash: a\ b is one word, and a line that ends in \ goes on.
    if (posix && c === '\\' && i + 1 < text.length) { i += 1; if (text[i] !== '\n') word().text += text[i]; continue; }
    if (c === "'") {
      const close = text.indexOf("'", i + 1);
      const part = close < 0 ? text.slice(i + 1) : text.slice(i + 1, close);
      const w = word(); w.text += part; w.literal = true; w.quoted = true;
      i = close < 0 ? text.length : close;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let part = '';
      while (j < text.length && text[j] !== '"') {
        if (posix ? text[j] === '\\' && /["\\$`\n]/.test(text[j + 1] || '') : text[j] === '`' && j + 1 < text.length) { part += text[j + 1]; j += 2; continue; }
        part += text[j++];
      }
      const w = word(); w.text += part; w.quoted = true;
      i = j;
      continue;
    }
    if (c === '$' && text[i + 1] === '{') {
      const close = text.indexOf('}', i);
      const w = word(); w.text += close < 0 ? text.slice(i) : text.slice(i, close + 1);
      i = close < 0 ? text.length : close;
      continue;
    }
    if (c === '>') {
      // 2>&1, >&2: stream merges, not files.
      const prefix = cur && !cur.quoted && /^(\d|\*|&)?$/.test(cur.text);
      if (prefix) cur = null; else pushWord();
      let j = i + 1;
      if (text[j] === '>') j++;
      if (text[j] === '&' && /\d/.test(text[j + 1] || '')) { i = j + 1; continue; }
      redirectNext = true;
      i = j - 1;
      continue;
    }
    if (c === '&' && text[i + 1] === '>') { pushWord(); continue; }
    if (c === '\n' || c === '\r' || c === ';' || c === '|' || c === '&' || c === '{' || c === '}' || c === '(' || c === ')') {
      pushWord(); redirectNext = false; end();
      continue;
    }
    if (c === ' ' || c === '\t' || c === ',') { pushWord(); continue; }
    if (c === '<') { pushWord(); continue; }
    word().text += c;
  }
  pushWord();
  end();
  return result;
}

// ----------------------------------------------------------------- paths

function makeResolver(opts) {
  const win = isWin(opts.platform);
  const P = win ? nodePath.win32 : nodePath.posix;
  const env = opts.env || process.env;
  const home = opts.home || env.USERPROFILE || env.HOME || os.homedir();
  const envGet = (name) => {
    if (!win) return env[name];
    const key = Object.keys(env).find((k) => k.toLowerCase() === String(name).toLowerCase());
    return key ? env[key] : undefined;
  };
  const vars = new Map();

  function expand(w, cwd) {
    if (!w) return null;
    let t = w.text;
    if (!w.literal) {
      t = t.replace(/%([A-Za-z_][\w()]*)%/g, (all, v) => (envGet(v) !== undefined ? envGet(v) : all));
      t = t.replace(/\$\{env:([^}]+)\}|\$env:([A-Za-z_]\w*)/gi, (all, a, b) => {
        const v = envGet(a || b);
        return v === undefined ? all : v;
      });
      t = t.replace(/\$\{([^}]+)\}|\$([A-Za-z_]\w*)(\.Path\b)?/g, (all, a, b) => {
        const name = String(a || b).toLowerCase();
        if (name === 'home') return home;
        if (name === 'pwd') return cwd || all;
        if (name === 'null') return '$null';
        if (vars.has(name)) return vars.get(name);
        return all;
      });
    }
    if (!w.quoted || !w.literal) {
      if (t === '~') t = home;
      else if (/^~[\\/]/.test(t)) t = home + t.slice(1);
    }
    return t;
  }

  // An absolute, normalised path; null when it cannot be known or is not a file.
  function resolve(w, cwd) {
    const t = typeof w === 'string' ? w : expand(w, cwd);
    if (t === null || t === undefined) return null;
    const s = t.trim();
    if (!s || s === '-' || s === '$null') return null;
    if (/\$/.test(s)) return null; // a variable we cannot follow
    if (/^(nul|con|\/dev\/(null|stdout|stderr|tty))$/i.test(s)) return null;
    if (/^[a-z][\w+.-]*:\/\//i.test(s)) return null; // URL
    if (/^(hk(lm|cu|cr|u|cc)|hkey_[a-z_]+|registry::)/i.test(s)) return { registry: true, text: s };
    if (/^(env|function|variable|alias|cert|wsman):/i.test(s)) return null;
    if (/^-/.test(s)) return null;
    let p = s;
    if (win && /^\/[a-z]\//i.test(p)) p = p[1] + ':' + p.slice(2); // /c/Users from Git Bash
    if (!P.isAbsolute(p) || (win && /^[\\/](?![\\/])/.test(p) && cwd)) {
      if (!cwd) return null;
      p = P.resolve(cwd, p);
    }
    return { path: P.normalize(p) };
  }

  function inside(p, dir) {
    if (!p || !dir) return false;
    let a = P.normalize(p).replace(/[\\/]+$/, '');
    let b = P.normalize(dir).replace(/[\\/]+$/, '');
    if (win) { a = a.toLowerCase(); b = b.toLowerCase(); }
    return a === b || a.startsWith(b + P.sep);
  }

  return { win, P, home, envGet, vars, expand, resolve, inside };
}

function tempFolders(r, opts) {
  const list = [];
  const add = (p) => { if (p && !list.includes(p)) list.push(p); };
  add(opts.tmp);
  add(r.envGet('TEMP'));
  add(r.envGet('TMP'));
  if (!opts.env) add(os.tmpdir());
  if (!r.win) for (const dir of ['/tmp', '/var/tmp']) { add(dir); add('/private' + dir); } // on a Mac they are links
  return list.filter(Boolean);
}

// --------------------------------------------------------------- commands

function commandName(w) {
  const raw = String(w.text || '');
  const base = raw.split(/[\\/]/).pop().toLowerCase();
  const exe = /\.(exe|cmd|bat|com)$/.test(base);
  return { name: base.replace(/\.(exe|cmd|bat|com|ps1)$/, ''), exe, hasDir: /[\\/]/.test(raw) };
}

// Positional words and named values of one statement (after the command).
function parseArgs(words, win) {
  const positional = [];
  const named = {};
  const flags = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.redirect) continue;
    const t = w.text;
    if (!w.quoted && /^--[\w-]/.test(t)) {
      const eq = t.indexOf('=');
      flags.push(eq > 0 ? t.slice(0, eq).toLowerCase() : t.toLowerCase());
      if (eq > 0) named[t.slice(2, eq).toLowerCase()] = { text: t.slice(eq + 1), literal: w.literal, quoted: w.quoted };
      continue;
    }
    if (!w.quoted && /^-[A-Za-z]/.test(t)) {
      const colon = t.indexOf(':');
      const name = (colon > 0 ? t.slice(1, colon) : t.slice(1)).toLowerCase();
      flags.push('-' + name);
      if (colon > 0) { named[name] = { text: t.slice(colon + 1), literal: w.literal, quoted: w.quoted }; continue; }
      if (VALUED.has(name) && i + 1 < words.length && !words[i + 1].redirect) {
        named[name] = words[++i];
      }
      continue;
    }
    if (win && !w.quoted && /^\/[A-Za-z?]{1,5}(:.*)?$/.test(t)) { flags.push(t.toLowerCase()); continue; }
    positional.push(w);
  }
  return { positional, named, flags };
}

// bash: what stands before the command that a step runs. `sudo` too, when asked.
const BEFORE = /^(if|then|do|else|elif|while|until|time|nohup|exec|command|builtin|!|env|nice|xargs|stdbuf)$/;
const ASSIGN = /^([A-Za-z_]\w*)=([\s\S]*)$/;
function unprefix(plain, { sudo = false } = {}) {
  const words = plain.slice();
  for (let first = true; words.length > 1; first = false) {
    const t = words[0].text;
    if (!BEFORE.test(t) && !(sudo && /^(sudo|doas)$/.test(t)) && !ASSIGN.test(t) && !(!first && /^-/.test(t) && !words[0].quoted)) break;
    words.shift();
  }
  return words;
}

// Commands of macOS and Linux that write. Gives whether it knew the command.
function posixTargets(name, args, a, ctx, out) {
  const pos = a.positional.filter((w) => w.text);
  const after = (flag) => { const i = args.findIndex((w) => !w.quoted && w.text === flag); return i >= 0 ? args[i + 1] : null; };
  const has = (re) => args.some((w) => !w.quoted && re.test(w.text));
  const put = (list) => { for (const word of list) if (word) out.push({ word }); };
  const verb = pos[0] ? pos[0].text.toLowerCase() : '';
  switch (name) {
    case 'eval': out.push({ nested: args.map((w) => w.text).join(' ') }); return true;
    case 'sed': if (has(/^(-[a-zA-Z]*i|--in-place)/)) put(has(/^(-e|-f|--expression|--file)/) ? pos : pos.slice(1)); return true;
    case 'perl': case 'ruby': if (has(/^-[a-z]*i/)) { const code = after('-e') || after('-pe') || after('-ne'); put(pos.filter((w) => w !== code && !/^s\W/.test(w.text))); } return true;
    case 'dd': { const of = args.find((w) => /^of=/.test(w.text)); if (of) put([{ ...of, text: of.text.slice(3) }]); return true; }
    case 'tar': case 'bsdtar': { const create = has(/^-?[a-zA-Z]*c[a-zA-Z]*$|^--create$/); const list = has(/^-?[a-zA-Z]*t[a-zA-Z]*$|^--list$/); if (!list && !create) { const to = after('-C'); if (to) put([to]); else out.push({ cwd: true }); } return true; }
    case 'unzip': { if (has(/^-[a-z]*[lptZ]/)) return true; const to = after('-d'); if (to) put([to]); else out.push({ cwd: true }); return true; }
    case 'rsync': case 'ditto': case 'install': case 'scp': { const to = pos[pos.length - 1]; if (pos.length > 1 && !/^[^/]*:/.test(to.text)) put([to]); return true; }
    case 'sort': put([after('-o')]); return true;
    case 'patch': if (pos[0]) put([pos[0]]); else out.push({ cwd: true }); return true;
    case 'find': {
      const run = after('-exec') || after('-execdir') || after('-ok');
      if (has(/^-delete$/) || (run && (WRITERS[commandName(run).name] || /^(sed|perl)$/.test(run.text)))) {
        const until = args.findIndex((w) => /^[-!]/.test(w.text));
        const from = args.slice(0, until < 0 ? args.length : until);
        if (from.length) put(from); else out.push({ cwd: true });
      }
      return true;
    }
    case 'defaults': if (/^(write|delete|rename|import)$/.test(verb)) out.push({ outside: 'it changes the settings of your Mac (defaults ' + verb + ')' }); return true;
    case 'crontab': if (!has(/^-l$/)) out.push({ outside: 'it changes your scheduled tasks (crontab)' }); return true;
    case 'launchctl': if (/^(load|unload|bootstrap|bootout|enable|disable|remove|submit)$/.test(verb)) out.push({ outside: 'it changes what runs in the background (launchctl ' + verb + ')' }); return true;
    case 'systemctl': if (/^(enable|disable|mask|unmask|link|edit|set-default)$/.test(verb)) out.push({ outside: 'it changes the services of this computer (systemctl ' + verb + ')' }); return true;
    default: return false;
  }
}

/**
 * The places one statement writes to: [{ word | path | cwd: true | outside: reason }].
 * `ctx` is { cwd, win } and may be changed by cd.
 */
function targetsOf(words, ctx, r) {
  const out = [];
  for (const w of words) if (w.redirect) out.push({ word: w.redirect });
  let plain = words.filter((w) => !w.redirect);
  // Skip the call operator and dot-sourcing.
  while (plain.length && !plain[0].quoted && /^[&.]$/.test(plain[0].text)) plain.shift();
  if (!plain.length) return out;
  if (!ctx.win) {
    // X=/etc, export X=/etc: for the steps that follow.
    const given = /^(export|declare|local|readonly)$/.test(plain[0].text) ? plain.slice(1) : plain;
    if (given.length && given.every((w) => ASSIGN.test(w.text))) {
      for (const w of given) {
        const [, name, rhs] = ASSIGN.exec(w.text);
        const value = r.expand({ ...w, text: rhs }, ctx.cwd);
        if (value && !/\$/.test(value)) r.vars.set(name.toLowerCase(), value); else r.vars.delete(name.toLowerCase());
      }
      return out;
    }
    plain = unprefix(plain, { sudo: true });
  }

  // $name = value
  const first = plain[0];
  const assign = !first.quoted && /^\$([A-Za-z_]\w*)(=(.*))?$/.exec(first.text);
  if (assign && (assign[2] || (plain[1] && /^=/.test(plain[1].text)))) {
    const name = assign[1].toLowerCase();
    let rhs = assign[2] ? (assign[3] ? [{ text: assign[3], literal: first.literal, quoted: first.quoted }] : plain.slice(1))
      : (plain[1].text.length > 1 ? [{ text: plain[1].text.slice(1), literal: plain[1].literal, quoted: plain[1].quoted }].concat(plain.slice(2)) : plain.slice(2));
    let value = null;
    if (rhs.length && /^(get-location|gl|pwd)$/i.test(rhs[0].text)) value = ctx.cwd;
    else if (rhs.length === 1) value = r.expand(rhs[0], ctx.cwd);
    else if (rhs.length && /^join-path$/i.test(rhs[0].text)) {
      const a = parseArgs(rhs.slice(1), ctx.win);
      const base = a.named.path || a.positional[0];
      const child = a.named.childpath || a.positional[1];
      const b = base && r.expand(base, ctx.cwd);
      const c = child && r.expand(child, ctx.cwd);
      if (b && c) value = r.P.join(b, c);
    }
    if (value && !/\$/.test(value)) r.vars.set(name, value); else r.vars.delete(name);
    return out;
  }

  const cmd = commandName(first);
  const args = plain.slice(1);
  const name = cmd.name;

  // Nested shells: check what they run.
  if (/^(cmd)$/.test(name)) {
    const idx = args.findIndex((a) => /^\/[ck]$/i.test(a.text));
    if (idx >= 0) out.push({ nested: args.slice(idx + 1).map((a) => (a.quoted && /\s/.test(a.text) ? a.text : a.text)).join(' ') });
    return out;
  }
  if (/^(powershell|pwsh)$/.test(name)) {
    const idx = args.findIndex((a) => /^-(c|command)$/i.test(a.text));
    if (idx >= 0) out.push({ nested: args.slice(idx + 1).map((a) => a.text).join(' ') });
    return out;
  }
  if (/^(bash|sh|zsh)$/.test(name)) {
    const idx = args.findIndex((a) => /^-[a-z]*c$/.test(a.text)); // also bash -lc
    if (idx >= 0 && args[idx + 1]) out.push({ nested: args[idx + 1].text });
    return out;
  }

  // cd and friends move the starting folder for the next statements.
  if (/^(cd|chdir|set-location|sl|push-location|pushd)$/.test(name)) {
    const a = parseArgs(args, ctx.win);
    const target = a.named.path || a.named.literalpath || a.positional[0];
    if (/^(push-location|pushd)$/.test(name)) ctx.stack.push(ctx.cwd);
    if (!target) { ctx.cwd = r.home; return out; }
    const res = r.resolve(target, ctx.cwd);
    ctx.cwd = res && res.path ? res.path : null;
    return out;
  }
  if (/^(pop-location|popd)$/.test(name)) { ctx.cwd = ctx.stack.length ? ctx.stack.pop() : null; return out; }

  const a = parseArgs(args, ctx.win);
  const pos = a.positional;
  const sub = pos[0] ? String(pos[0].text).toLowerCase() : '';
  // -WhatIf only says what would happen.
  if (a.flags.includes('-whatif')) return out;
  if (!ctx.win && posixTargets(name, args, a, ctx, out)) return out;

  // Installers that write to the computer, not to a folder.
  if (MODULE_INSTALLERS.test(name)) { out.push({ outside: 'it installs or registers ' + name.replace(/^(\w)/, (m) => m.toUpperCase()) + ' for the whole computer' }); return out; }
  if (name === 'setx') { out.push({ outside: 'it changes your environment variables (setx)' }); return out; }
  if (name === 'schtasks' && a.flags.some((f) => /^\/(create|delete|change)$/.test(f))) { out.push({ outside: 'it changes scheduled tasks (schtasks)' }); return out; }
  if (GLOBAL_INSTALLERS[name] && GLOBAL_INSTALLERS[name].test(sub || (a.flags[0] || ''))) {
    if (name === 'go' || name === 'cargo' || name === 'dotnet') {
      if (name === 'dotnet' && !/^(install|uninstall|update)$/i.test(pos[1] ? pos[1].text : '')) return out;
      if (name === 'dotnet' && !a.flags.some((f) => f === '-g' || f === '--global')) return out;
    }
    out.push({ outside: 'it installs programs for the whole computer (' + name + ' ' + (sub || a.flags[0] || '') + ')' });
    return out;
  }

  if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
    const global = a.flags.some((f) => f === '-g' || f === '--global') || (a.named.location && /global/i.test(a.named.location.text)) || sub === 'global';
    if (global) { out.push({ outside: 'it installs packages globally (' + name + ' -g), outside this folder' }); return out; }
    if (/^(install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|init|create|link|ln|dedupe|prune|rebuild|audit|pack)$/.test(sub)) {
      const prefix = a.named.prefix || a.named.cwd || a.named.dir;
      out.push(prefix ? { word: prefix } : { cwd: true });
    }
    return out;
  }
  if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
    if (pos[0] && /^(create-|degit|@[\w-]+\/create-)/i.test(pos[0].text)) out.push({ cwd: true });
    return out;
  }

  if (/^(pip|pip3|python|python3|py|uv)$/.test(name)) {
    let rest = pos;
    let isPip = /^pip3?$/.test(name);
    if (!isPip && name !== 'uv' && a.flags.includes('-m') && pos[0] && /^pip3?$/i.test(pos[0].text)) { isPip = true; rest = pos.slice(1); }
    if (name === 'uv' && sub === 'pip') { isPip = true; rest = pos.slice(1); }
    if (!isPip && name !== 'uv' && a.flags.includes('-m') && pos[0] && /^venv$/i.test(pos[0].text) && pos[1]) { out.push({ word: pos[1] }); return out; }
    if (name === 'uv' && /^(tool)$/.test(sub)) { out.push({ outside: 'it installs a tool for the whole computer (uv tool)' }); return out; }
    if (name === 'uv' && /^(init|add|remove|sync|lock|venv)$/.test(sub)) { out.push({ cwd: true }); return out; }
    if (!isPip) return out;
    const action = rest[0] ? String(rest[0].text).toLowerCase() : '';
    if (!/^(install|uninstall|download|wheel)$/.test(action)) return out;
    const di = args.findIndex((w) => !w.quoted && /^(--target|-t|--prefix|--root|-d|--dest)$/i.test(w.text));
    const dest = (di >= 0 && args[di + 1]) || a.named.target || a.named.prefix || a.named.dest || a.named.root;
    if (dest) { out.push({ word: dest }); return out; }
    if (action === 'download' || action === 'wheel') { out.push({ cwd: true }); return out; }
    // A pip from a virtual environment installs into that environment.
    if (cmd.hasDir) { out.push({ word: first, pip: true }); return out; }
    if (a.flags.includes('--user')) { out.push({ outside: 'it installs Python packages for your user (pip --user), outside this folder' }); return out; }
    out.push({ outside: 'it installs Python packages for the whole computer (pip install). Make a virtual environment in this folder and use its pip' });
    return out;
  }

  if (name === 'git') {
    const other = args.findIndex((w) => !w.quoted && w.text === '-C');
    if (other >= 0 && args[other + 1]) {
      // As if it stood in that folder.
      const at = r.resolve(args[other + 1], ctx.cwd);
      return targetsOf([first, ...args.slice(0, other), ...args.slice(other + 2)], { ...ctx, cwd: at && at.path }, r).concat(out).map((t) => (t.cwd ? { word: args[other + 1] } : t));
    }
    const where = a.named.c ? { word: a.named.c } : null;
    if (sub === 'config') {
      if (a.flags.some((f) => f === '--global' || f === '--system')) out.push({ outside: 'it changes your git settings for every project (git config --global)' });
      return out;
    }
    if (sub === 'clone') {
      if (pos[2]) out.push({ word: pos[2] }); else out.push({ cwd: true });
      return out;
    }
    if (sub === 'init') { out.push(pos[1] ? { word: pos[1] } : where || { cwd: true }); return out; }
    if (/^(add|commit|checkout|switch|reset|restore|merge|rebase|pull|fetch|stash|rm|mv|apply|am|cherry-pick|revert|tag|branch|clean|worktree|submodule|lfs)$/.test(sub)) {
      out.push(where || { cwd: true });
    }
    return out;
  }

  if (name === 'curl') {
    const idx = args.findIndex((w) => !w.quoted && /^(-o|--output)$/.test(w.text));
    if (idx >= 0 && args[idx + 1]) out.push({ word: args[idx + 1] });
    else if (a.named.output) out.push({ word: a.named.output });
    else if (a.named.outfile) out.push({ word: a.named.outfile });
    else if (args.some((w) => !w.quoted && /^-[a-zA-Z]*O[a-zA-Z]*$|^--remote-name/.test(w.text))) out.push({ cwd: true });
    return out;
  }
  if (name === 'wget') {
    const o = args.findIndex((w) => !w.quoted && /^(-O|--output-document)$/.test(w.text));
    const p = args.findIndex((w) => !w.quoted && /^(-P|--directory-prefix)$/.test(w.text));
    if (o >= 0 && args[o + 1]) out.push({ word: args[o + 1] });
    else if (p >= 0 && args[p + 1]) out.push({ word: args[p + 1] });
    else if (a.named.outfile) out.push({ word: a.named.outfile });
    else out.push({ cwd: true });
    return out;
  }
  if (/^(cargo|dotnet|go)$/.test(name)) {
    if (name === 'cargo' && /^(new|init|build|run|test|add|remove|update)$/.test(sub)) out.push(sub === 'new' && pos[1] ? { word: pos[1] } : { cwd: true });
    if (name === 'dotnet' && /^(new|build|run|restore|publish|add)$/.test(sub)) out.push(a.named.o || a.named.output ? { word: a.named.o || a.named.output } : { cwd: true });
    if (name === 'go' && sub === 'mod') out.push({ cwd: true });
    return out;
  }

  // [IO.File]::WriteAllText('path', ...) style calls.
  if (/^\[(system\.)?io\.(file|directory)\]::/i.test(first.text)) return out; // handled by the text scan

  const spec = WRITERS[name];
  if (!spec) return out;

  const del = Boolean(spec.del);
  for (const key of spec.named || []) if (a.named[key]) out.push({ word: a.named[key], del: del });
  if (spec.newItem && a.named.name) {
    const base = a.named.path || a.named.literalpath || pos[0];
    const b = base ? r.expand(base, ctx.cwd) : '.';
    const n = r.expand(a.named.name, ctx.cwd);
    if (b !== null && n !== null) out.push({ word: { text: r.P.join(b, n), literal: true, quoted: true } });
  }
  const named = (spec.named || []).some((k) => a.named[k]);
  if (spec.pos === 'all') for (const w of pos) out.push({ word: w, del: del });
  else if (spec.pos === 'rest') for (const w of pos.slice(1)) out.push({ word: w });
  else if (spec.pos === 'last') {
    if (!a.named.destination && pos.length >= 2) out.push({ word: pos[pos.length - 1] });
    else if (!a.named.destination && pos.length === 1 && name !== 'xcopy' && name !== 'robocopy') out.push({ cwd: true });
  } else if (Array.isArray(spec.pos)) {
    for (const i of spec.pos) {
      // A named path takes the first positional slot.
      const at = named && i === 0 ? -1 : named ? i - 1 : i;
      if (at >= 0 && pos[at]) out.push({ word: pos[at] });
    }
  }
  if (spec.defaultCwd && !a.named.destinationpath && !pos[1]) out.push({ cwd: true });
  return out;
}

// Static .NET calls that write a file.
const DOTNET_WRITE = /\[(?:system\.)?io\.(file|directory)\]::(write\w*|append\w*|create\w*|delete|move|copy|replace|open(?:write)?|setattributes|setlast\w*)\s*\(\s*(['"])(.*?)\3(?:\s*,\s*(['"])(.*?)\5)?/gi;
const ENV_WRITE = /\[(?:system\.)?environment\]::setenvironmentvariable\s*\([^)]*['"](user|machine)['"]\s*\)/i;

// A statement as a person would read it, for messages.
function lineOf(words) {
  return words.map((w) => {
    if (w.redirect) return '> ' + w.redirect.text;
    return w.quoted && /\s/.test(w.text) ? '"' + w.text + '"' : w.text;
  }).join(' ').slice(0, 160);
}

/**
 * Every place a command writes to, read from its text:
 *   { kind: 'path', path, del, line }       a file or folder it creates, changes or deletes
 *   { kind: 'registry', text, del, line }   a registry key it changes
 *   { kind: 'cwd', path, line }             the folder it starts in (npm install, git commit...)
 *   { kind: 'pip', path, line }             a pip from this path installs into its environment
 *   { kind: 'outside', reason, line }       a change for the whole computer or account
 * `del` is true when the command deletes it.
 */
function writes(command, opts = {}) {
  const text = String(command || '');
  const out = [];
  if (!text.trim()) return out;
  const r = makeResolver(opts);
  const envWrite = ENV_WRITE.exec(text);
  if (envWrite) out.push({ kind: 'outside', reason: 'it changes your environment variables for the whole account', line: envWrite[0] });

  function scan(body, cwd, depth) {
    const ctx = { cwd: cwd, stack: [], win: r.win };
    // .NET file calls, read before the statement split cuts them apart.
    const re = new RegExp(DOTNET_WRITE.source, 'gi');
    let m;
    while ((m = re.exec(body))) {
      const verb = m[2].toLowerCase();
      const lit = m[3] === "'";
      const two = (verb === 'copy' || verb === 'move' || verb === 'replace') && m[6] !== undefined;
      const target = two ? { text: m[6], literal: m[5] === "'", quoted: true } : { text: m[4], literal: lit, quoted: true };
      const res = r.resolve(target, cwd);
      if (res && res.path) out.push({ kind: 'path', path: res.path, del: verb === 'delete', line: m[0] });
      if (verb === 'move' && m[6] !== undefined) {
        const src = r.resolve({ text: m[4], literal: lit, quoted: true }, cwd);
        if (src && src.path) out.push({ kind: 'path', path: src.path, del: true, line: m[0] });
      }
    }

    for (const words of statements(dropHereDocs(body), !r.win)) {
      const before = ctx.cwd;
      const line = lineOf(words);
      for (const t of targetsOf(words, ctx, r)) {
        if (t.outside) { out.push({ kind: 'outside', reason: t.outside, line }); continue; }
        if (t.nested !== undefined) {
          if (depth < 3) scan(t.nested, before, depth + 1);
          continue;
        }
        if (t.cwd) { out.push({ kind: 'cwd', path: before, line }); continue; }
        const res = r.resolve(t.word, before);
        if (!res) continue;
        if (res.registry) { out.push({ kind: 'registry', text: res.text, del: Boolean(t.del), line }); continue; }
        out.push({ kind: t.pip ? 'pip' : 'path', path: res.path, del: Boolean(t.del), line });
      }
    }
  }

  scan(text, opts.cwd || null, 0);
  return out;
}

function check(command, opts = {}) {
  const root = opts.root;
  if (!root || !String(command || '').trim()) return null;
  const r = makeResolver(opts);
  const temps = tempFolders(r, opts);
  const allowed = (p) => r.inside(p, root) || temps.some((t) => r.inside(p, t));
  const blocked = (target, why) => ({
    target,
    reason: why || ('it writes to ' + target + ', which is outside this chat\'s folder (' + root + ')')
  });

  const reach = sandboxReach.find(command, opts, { statements, unprefix, makeResolver, dropHereDocs });
  if (reach) return blocked(null, 'it ' + reach);

  for (const w of writes(command, opts)) {
    if (w.kind === 'outside') return blocked(null, w.reason);
    if (w.kind === 'cwd') {
      if (w.path && !allowed(w.path)) return blocked(w.path, 'it writes into ' + w.path + ', which is outside this chat\'s folder (' + root + ')');
      continue;
    }
    if (w.kind === 'registry') return blocked(w.text, 'it changes the Windows registry (' + w.text + ')');
    if (w.kind === 'pip') {
      if (!allowed(w.path)) return blocked(null, 'it installs Python packages with a pip outside this folder (' + w.path + ')');
      continue;
    }
    if (!allowed(w.path)) return blocked(w.path);
  }
  return null;
}

module.exports = { check, writes, statements, unprefix, makeResolver, _dropHereDocs: dropHereDocs };
