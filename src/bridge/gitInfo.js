'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Git facts for the desktop app's Environment panel: the repository a chat's
 * folder is in, its remote, the current branch and the branches it can switch
 * to, and switching. Only `git` itself is run, with fixed arguments.
 */

const cp = require('child_process');
require('./ownPrograms'); // git itself, not one that lies in the folder

function git(args, cwd) {
  return new Promise((resolve) => {
    // A project can name a program for this one, which `git status` would run.
    cp.execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: String(stdout || '').trim(), err: String(stderr || (error && error.message) || '').trim() });
    });
  });
}

// "https://github.com/inayoo/WebLLM.git", or the SSH form "<user> at github.com:inayoo/WebLLM.git" -> "inayoo/WebLLM".
function repoName(url) {
  const m = String(url || '').replace(/\.git$/, '').match(/[:/]([^/:]+\/[^/:]+)$/);
  return m ? m[1] : '';
}

async function info(cwd) {
  if (!cwd) return null;
  const top = await git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) return null;
  const remotes = await git(['remote'], cwd);
  const remote = remotes.ok ? (remotes.out.split(/\r?\n/).filter(Boolean).includes('origin') ? 'origin' : remotes.out.split(/\r?\n/)[0] || '') : '';
  const url = remote ? (await git(['remote', 'get-url', remote], cwd)).out : '';
  let branch = (await git(['branch', '--show-current'], cwd)).out;
  const detached = !branch;
  if (detached) branch = (await git(['rev-parse', '--short', 'HEAD'], cwd)).out;
  const local = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd)).out.split(/\r?\n/).filter(Boolean);
  // Branches only on the remote can be switched to as well; git makes a
  // local branch that tracks them.
  const prefix = remote ? remote + '/' : '';
  const remoteOnly = remote
    ? (await git(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/' + remote], cwd)).out.split(/\r?\n/)
      .filter((b) => b && b !== remote && b !== prefix + 'HEAD' && b.startsWith(prefix)).map((b) => b.slice(prefix.length))
      .filter((b) => !local.includes(b))
    : [];
  const status = await git(['status', '--porcelain'], cwd);
  return {
    root: top.out,
    remote,
    url,
    repo: repoName(url) || top.out.split(/[\\/]/).pop(),
    branch,
    detached,
    branches: local.concat(remoteOnly),
    changes: status.ok ? status.out.split(/\r?\n/).filter(Boolean).length : 0
  };
}

async function switchBranch(cwd, branch) {
  if (!/^[\w./-]+$/.test(String(branch || '')) || /^-/.test(branch)) return { ok: false, message: 'That is not a branch name.' };
  const res = await git(['switch', branch], cwd);
  if (!res.ok) return { ok: false, message: res.err.split(/\r?\n/).filter(Boolean).slice(0, 4).join(' ') || 'git could not switch branches.' };
  return { ok: true, info: await info(cwd) };
}

module.exports = { info, switchBranch, repoName };
