'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Apps the AI starts with `llm2shell start <command>`: servers, games, GUI
 * apps, watch tasks — anything that keeps running. Each runs in its own
 * hidden shell with no time limit. The AI gets "started" at once, and the
 * app's output and exit code when it stops: when it exits on its own or the
 * user stops it in the desktop app's Environment panel.
 */

const cp = require('child_process');

const KEEP_STDOUT = 10000;
const KEEP_STDERR = 4000;

function tail(text, max) {
  return text.length > max ? text.slice(text.length - max) : text;
}

class BackgroundApps {
  /**
   * @param {object} options
   * @param {{run: Function}} options.executor a CommandExecutor
   * @param {() => void} [options.onChange] the list changed
   * @param {(app: object, result: object) => void} [options.onDone] an app stopped
   */
  constructor({ executor, onChange, onDone }) {
    this.executor = executor;
    this.onChange = onChange || (() => {});
    this.onDone = onDone || (() => {});
    this.apps = new Map();
    this.seq = 0;
  }

  start({ command, cwd, key = null, tabId = null, clientId = null, box = null }) {
    const id = ++this.seq;
    const app = { id, command, cwd, key, tabId, clientId, startedAt: Date.now(), pid: null, child: null, stdout: '', stderr: '', stoppedByUser: false };
    this.apps.set(id, app);
    this.executor.run({
      command,
      cwd,
      box,
      timeout: 0,
      onSpawn: (child) => { app.child = child; app.pid = child.pid; this.onChange(); },
      onData: (data, stream) => {
        if (stream === 'stderr') app.stderr = tail(app.stderr + data, KEEP_STDERR * 4);
        else app.stdout = tail(app.stdout + data, KEEP_STDOUT * 4);
      }
    }).then((res) => {
      this.apps.delete(id);
      this.onChange();
      this.onDone(app, {
        exitCode: res.exitCode,
        stdout: tail(app.stdout || res.stdout || '', KEEP_STDOUT),
        stderr: tail(app.stderr || res.stderr || '', KEEP_STDERR),
        stoppedByUser: app.stoppedByUser,
        seconds: Math.round((Date.now() - app.startedAt) / 1000)
      });
    });
    this.onChange();
    return app;
  }

  // Stops an app and everything it started (a dev server's children too).
  stop(id) {
    const app = this.apps.get(Number(id));
    if (!app) return false;
    this.kill(app);
    return true;
  }

  // Resolves once the stop has been carried out.
  kill(app) {
    app.stoppedByUser = true;
    const pid = app.child && app.child.pid;
    if (!pid) return Promise.resolve();
    if (process.platform === 'win32') {
      return new Promise((resolve) => {
        cp.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      });
    }
    try { process.kill(-pid, 'SIGTERM'); } catch (_) { try { app.child.kill('SIGTERM'); } catch (_) {} }
    return Promise.resolve();
  }

  // Every app, for when the bridge shuts down; resolves when they are stopped.
  stopAll() {
    return Promise.all([...this.apps.values()].map((app) => this.kill(app)));
  }

  list() {
    return [...this.apps.values()].map((a) => ({ id: a.id, command: a.command, cwd: a.cwd, key: a.key, startedAt: a.startedAt, pid: a.pid }));
  }
}

module.exports = { BackgroundApps };
