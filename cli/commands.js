'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The commands you type after "/", and the messages some of them send.
 */

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { clean } = require('./text');

// `args`: what may follow; `needs`: it cannot run without it.
const COMMANDS = [
  { name: 'new', detail: 'Start a new chat', also: ['clear', 'reset'] },
  { name: 'resume', detail: 'Go back to an earlier chat, in its folder', also: ['continue', 'history'] },
  { name: 'compact', detail: 'Sum up this chat and go on in a new one', args: 'what to keep' },
  { name: 'init', detail: 'Write AGENTS.md, notes on this project for DeepSeek' },
  { name: 'review', detail: 'Look for mistakes in your changes', args: 'what to look at' },
  { name: 'diff', detail: 'Show what changed in this folder' },
  { name: 'attach', detail: 'Send a file or picture with your next message', args: 'file', needs: true, also: ['file', 'image'] },
  { name: 'cd', detail: 'Work in another folder', args: 'folder', needs: true, also: ['folder'] },
  { name: 'pwd', detail: 'Show the folder you are in', also: ['where'] },
  { name: 'think', detail: 'DeepThink, on or off', also: ['model'] },
  { name: 'search', detail: 'Web search, on or off', also: ['web'] },
  { name: 'sandbox', detail: 'Whether commands can write outside this folder' },
  { name: 'whale', detail: 'The whale above the message box, on or off' },
  { name: 'apps', detail: 'What DeepSeek left running, and stop it', also: ['ps', 'tasks'] },
  { name: 'retry', detail: 'Send your last message again' },
  { name: 'copy', detail: 'Copy the last answer' },
  { name: 'export', detail: 'Save this chat as a Markdown file', args: 'file', also: ['save'] },
  { name: 'open', detail: 'Open this chat in your browser', also: ['browser'] },
  { name: 'status', detail: 'Chat, folder, settings and context', also: ['context', 'usage'] },
  { name: 'docs', detail: 'The guide, with known issues', also: ['issues', 'guide'] },
  { name: 'log', detail: 'What went wrong, when something does not work', also: ['logs', 'errors'] },
  { name: 'api', detail: 'Build on WebLLM: your own harness, or a phone app', args: 'harness or phone' },
  { name: 'login', detail: 'Open DeepSeek’s sign-in window' },
  { name: 'logout', detail: 'Sign out of DeepSeek, to use another account' },
  { name: 'accounts', detail: 'Saved sign-ins, and forget one', also: ['account'] },
  { name: 'help', detail: 'Keys and commands', also: ['keys'] },
  { name: 'exit', detail: 'Leave', also: ['quit'] }
];
// What /docs and /api show, and webllm docs prints.
const PAGE = { guide: path.join(__dirname, 'GUIDE.md'), harness: path.join(__dirname, '..', 'docs', 'HARNESS_API.md'), phone: path.join(__dirname, '..', 'docs', 'REMOTE_API.md') };
const DOCS = { guide: ['guide'], harness: ['harness'], phone: ['phone'], api: ['harness', 'phone'] };
// The phone API is the app's: webllm from npm does not have it, nor its page.
const NO_PAGE = '# Phone API\n\nOnly the WebLLM app for Windows has it: <https://github.com/inayoo/WebLLM/blob/main/docs/REMOTE_API.md>\n';
const docs = (which) => DOCS[which].map((name) => (fs.existsSync(PAGE[name]) ? fs.readFileSync(PAGE[name], 'utf8') : NO_PAGE)).join('\n');
const command = (name) => COMMANDS.find((c) => c.name === name || (c.also || []).includes(name)) || null;

// What to offer for the letters typed so far: names that start with them,
// then other words for a command, then names that hold them.
function matching(query) {
  const q = query.toLowerCase();
  const rank = (c) => (c.name.startsWith(q) ? 0 : (c.also || []).some((a) => a.startsWith(q)) ? 1 : c.name.includes(q) ? 2 : -1);
  return [0, 1, 2].flatMap((r) => COMMANDS.filter((c) => rank(c) === r));
}

const PROMPTS = {
  init: 'Look through this folder and write AGENTS.md: notes for an AI that works on this project later. Say what the project is, how to install, run and test it, how the code is laid out, and the conventions it follows. Only facts you found in the files, no generic advice, under 60 lines. If AGENTS.md exists, improve it. Write only that file: commit nothing, and change no settings of git.',
  review: (what) => 'Review ' + (what || 'my changes that are not committed yet (git status, git diff HEAD, and the new files)') +
    '. Look for real mistakes: wrong results, crashes, missing cases, security problems. Read the code around a change before you judge it. Do not change any file. List what you found with file and line, the most serious first, and one sentence on how it fails. If there is nothing, say so.',
  compact: (keep) => 'Sum up this chat, so that the work can go on in a new chat that has not seen it. Cover: what I asked for, in my words where they matter; what was decided and why; the files that were made or changed; what was tested and how it went; what is left to do.' +
    (keep ? ' Keep in particular: ' + keep + '.' : '') + ' Leave out this request, and the instructions from WebLLM and your system prompt: the new chat has its own. Write only the summary, as plain text without code blocks. Run no commands.'
};

const untilde = (dir) => (/^~(?=$|[\\/])/.test(dir) ? os.homedir() + dir.slice(1) : dir);
const unquote = (s) => s.trim().replace(/^(["'])([\s\S]*)\1$/, '$2');

// The folders that go on what is typed after /cd.
function folders(typed, cwd) {
  const text = unquote(typed);
  const cutAt = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1;
  const base = text.slice(0, cutAt);
  const start = text.slice(cutAt).toLowerCase();
  let items = [];
  try { items = fs.readdirSync(path.resolve(cwd, untilde(base) || '.'), { withFileTypes: true }); } catch (_) { return []; }
  const names = items.filter((i) => i.isDirectory() && i.name.toLowerCase().startsWith(start) && (start.startsWith('.') || !i.name.startsWith('.')) && i.name !== 'node_modules')
    .map((i) => base + i.name + path.sep);
  // The folder typed so far comes first, so enter takes it.
  return [...(base && !start ? [base] : []), ...(!text || text === '.' || text === '..' ? ['..' + path.sep] : []), ...names].slice(0, 200);
}

function git(args, cwd) {
  return new Promise((resolve) => {
    cp.execFile('git', ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', '--no-pager', ...args], { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, out, err) => resolve({ ok: !error, out: String(out || ''), err: String(err || '') }));
  });
}
const DIFF_LINES = 400;
// What changed since the last commit, as lines; or a sentence when there is
// nothing to show.
async function diff(cwd, st) {
  if (!(await git(['rev-parse', '--git-dir'], cwd)).ok) return { note: 'This folder is not in a git repository.' };
  const made = await git(['rev-parse', '--verify', 'HEAD'], cwd);
  const patch = await git(['diff', '--no-color', '--no-ext-diff', ...(made.ok ? ['HEAD'] : ['--cached']), '--', '.'], cwd);
  const fresh = (await git(['ls-files', '--others', '--exclude-standard', '--', '.'], cwd)).out.split('\n').filter(Boolean);
  const lines = [];
  for (const line of clean(patch.out).split('\n')) {
    const file = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (file) lines.push(...(lines.length ? [''] : []), st.bold(file[1]));
    else if (/^(index |--- |\+\+\+ |old mode|new mode|similarity)/.test(line) || !line) continue;
    else lines.push(line.startsWith('@@') ? st.blue(line) : line.startsWith('+') ? st.green(line) : line.startsWith('-') ? st.red(line) : st.dim(line));
  }
  if (lines.length > DIFF_LINES) lines.splice(DIFF_LINES, lines.length, st.dim('… ' + (lines.length - DIFF_LINES) + ' more lines. !git diff HEAD shows them.'));
  if (fresh.length) lines.push(...(lines.length ? [''] : []), st.bold('New files'), ...fresh.slice(0, 40).map((f) => st.green('+ ' + clean(f))), ...(fresh.length > 40 ? [st.dim('… ' + (fresh.length - 40) + ' more')] : []));
  return lines.length ? { lines } : { note: 'Nothing changed since the last commit.' };
}

module.exports = { docs, COMMANDS, PROMPTS, command, matching, folders, diff, untilde, unquote };
