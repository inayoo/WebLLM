'use strict';

const { EventEmitter } = require('events');
const cp = require('child_process');
const { commandEnv } = require('./ownPrograms');
const osSandbox = require('./osSandbox');
const gitGuard = require('./gitGuard');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findUnterminatedQuote, formatQuoteWarning } = require('./quoteGuard');
const getAutoCommand = require('../../browser/content/autoCommands');

/**
 * commandExecutor
 * ----------------
 * Runs a command through a *separate* child process so that stdout and stderr
 * are captured independently and the exit code is exact (F06). This is the
 * "capture layer", deliberately distinct from the interactive PTY terminal
 * stream (constraint #9: do not treat the PTY/tmux screen buffer as the only
 * source of results).
 *
 * Output is also streamed to an optional `onData` callback so the user can
 * watch execution live in the terminal panel.
 */
class CommandExecutor extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.shell] override shell (default: powershell on win32, bash elsewhere)
   */
  constructor(options = {}) {
    super();
    this.shell = options.shell || (process.platform === 'win32' ? 'powershell.exe' : 'bash');
  }

  /**
   * Run a command and resolve with { exitCode, stdout, stderr, timedOut }.
   * @param {object} opts
   * @param {string} opts.command
   * @param {string} [opts.cwd]
   * @param {number} [opts.timeout] ms; 0 disables
   * @param {{root:string, ports?:number[]}} [opts.box] the sandbox: the folder it may write in, and ports of
   *   WebLLM it may not reach. The system sees to it on macOS and Linux; everywhere it runs without your
   *   tokens and saved sign-ins.
   * @param {(data:string, stream:'stdout'|'stderr')=>void} [opts.onData]
   * @returns {Promise<{exitCode:number,stdout:string,stderr:string,timedOut:boolean}>}
   */
  run({ command, cwd, timeout = 60000, onData, onSpawn, automatic = false, box = null } = {}) {
    return new Promise((resolve) => {
      const isWin = process.platform === 'win32';
      const approved = automatic && !isWin && getAutoCommand(command);
      if (automatic && !approved) {
        const msg = 'This command requires Run. Auto-run accepts only approved read-only commands on macOS or Linux.';
        if (onData) onData(msg + '\n', 'stderr');
        resolve({ exitCode: -1, stdout: '', stderr: msg, timedOut: false });
        return;
      }

      // Refuse a command whose quotes never close. This is what a code block
      // looks like when it was captured mid-stream: running it only produces
      // a PowerShell/bash parser dump and a confusing exit code.
      const badQuote = findUnterminatedQuote(command, isWin ? 'powershell' : 'bash');
      if (badQuote) {
        const msg = formatQuoteWarning(badQuote, command);
        if (onData) onData(msg, 'stderr');
        resolve({ exitCode: -1, stdout: '', stderr: msg, timedOut: false, invalid: true });
        return;
      }

      const spawnOpts = {
        cwd: cwd || process.cwd(),
        env: box ? osSandbox.environment(commandEnv()) : commandEnv(),
        windowsHide: true
      };
      const putBack = box ? gitGuard.guard(spawnOpts.cwd) : null;

      let child;
      let tmpFile = null;
      let boxed = null;

      try {
        if (approved) {
          child = cp.spawn(approved[0], approved[1], {
            ...spawnOpts,
            env: { LANG: process.env.LANG || 'C', TZ: process.env.TZ }
          });
        } else if (isWin) {
          // PowerShell: use a temp .ps1 for reliable multi-line execution.
          // The BOM matters: without it PowerShell 5.1 decodes the file with the
          // ANSI code page, so non-ASCII characters (Chinese paths, comments)
          // get mangled and can even corrupt quote parsing.
          tmpFile = path.join(os.tmpdir(), 'awt_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.ps1');
          // PowerShell -File exits 0 even when the last command failed (a
          // native program's error code or a cmdlet error). The line after the
          // command passes that failure on, so a failed step is not reported
          // as a success.
          fs.writeFileSync(tmpFile, '\ufeff' + command + PS_EXIT_TRAILER, 'utf8');
          child = cp.spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFile], spawnOpts);
        } else {
          // A group of its own, so that what it started ends with it.
          boxed = box && osSandbox.wrap({ command, cwd: spawnOpts.cwd, root: box.root, ports: box.ports });
          const { file, args } = boxed || { file: 'bash', args: ['-c', command] };
          child = cp.spawn(file, args, { ...spawnOpts, detached: true });
        }
      } catch (err) {
        if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch (_) {} }
        resolve({ exitCode: -1, stdout: '', stderr: '[spawn error] ' + err.message, timedOut: false });
        return;
      }

      if (onSpawn) { try { onSpawn(child); } catch (_) {} }

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const cleanup = () => {
        if (tmpFile) {
          try { fs.unlinkSync(tmpFile); } catch (_) {}
          tmpFile = null;
        }
      };

      child.stdout.on('data', (d) => {
        const s = d.toString();
        stdout += s;
        if (onData) onData(s, 'stdout');
      });
      child.stderr.on('data', (d) => {
        const s = d.toString();
        stderr += s;
        if (onData) onData(s, 'stderr');
      });
      child.on('error', (err) => {
        stderr += '\n[spawn error] ' + err.message;
        if (onData) onData('[error] ' + err.message);
      });

      const timer = timeout
        ? setTimeout(() => {
            timedOut = true;
            stopGroup(child, 'SIGKILL');
          }, timeout)
        : null;

      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        cleanup();
        // Linux ends what a command left running with it; here it could not be ended later.
        if (boxed && process.platform === 'darwin') { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* nothing left */ } }
        const settings = putBack ? putBack() : [];
        const refused = (box && code !== 0 ? osSandbox.hint(stderr + stdout, box.root) : '') +
          (settings.length ? '\n[WebLLM] The sandbox put .git/config back as it was: ' + settings.join(', ') + ' can make git run a program outside of the sandbox.\n' : '');
        if (refused && onData) onData(refused, 'stderr');
        resolve({
          exitCode: code === null ? (timedOut ? 124 : -1) : code,
          stdout,
          // PowerShell's error records carry lines about our temporary script
          // and its own bookkeeping; the AI gets the message itself.
          stderr: isWin && !approved ? cleanPowerShellErrors(stderr) + refused : stderr + refused,
          timedOut
        });
      });
    });
  }
}

// Ends a command and what it started. On Windows only the command itself.
function stopGroup(child, signal) {
  try {
    if (process.platform === 'win32') child.kill(signal); else process.kill(-child.pid, signal);
  } catch (_) { try { child.kill(signal); } catch (_) { /* gone */ } }
}

const PS_EXIT_TRAILER = '\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }\n';

// Drops what PowerShell adds around an error message: "At ...\awt_*.ps1:1
// char:5", the echoed line and its ~~~ marker, and the CategoryInfo /
// FullyQualifiedErrorId lines (with their wrapped continuations).
function cleanPowerShellErrors(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (/^At .*[\\/]awt_[\w.]+\.ps1:\d+ char:\d+\s*$/.test(line)) { skipping = true; continue; }
    if (skipping && /^\+ /.test(line)) continue;
    if (/^\s+\+ (CategoryInfo|FullyQualifiedErrorId)\s*:/.test(line)) { skipping = true; continue; }
    if (skipping && /^\s{3,}\S/.test(line)) continue;
    skipping = false;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

module.exports = CommandExecutor;
module.exports.cleanPowerShellErrors = cleanPowerShellErrors;
