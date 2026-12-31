'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The bridge as a program of the app's own: finds it a port, starts it, and
 * stops it again. Electron's own binary runs it as plain Node, so Node does
 * not need to be on PATH. The app (main.js) and the terminal without the app
 * (cli/engine.js) use it.
 */

const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { trim } = require('../cli/log');

// Port 8765 can be taken by another program (AnkiConnect uses it) or reserved
// by Windows (Hyper-V, WSL and Docker reserve port ranges), so the bridge
// takes the first free port of these. The extension tries the same list.
const BRIDGE_PORTS = [8765, 8766, 8767, 8768, 8769, 18765, 28765];
const SCRIPT = path.join(__dirname, '..', 'bridge', 'server.js');

function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}
async function freeBridgePort() {
  for (const port of BRIDGE_PORTS) if (await portFree(port)) return port;
  return null;
}
// Why a bridge stopped, from the end of its log.
function bridgeFailure(logFile) {
  try {
    const text = fs.readFileSync(logFile, 'utf8').slice(-4000);
    const failed = text.match(/Bridge failed to start: ([^\r\n]+)/g);
    if (failed) return failed[failed.length - 1].replace('Bridge failed to start: ', '').trim();
    const error = text.match(/^\w*Error[^\r\n]*$/gm);
    return error ? error[error.length - 1].trim() : '';
  } catch (_) {
    return '';
  }
}
// Ask the bridge to shut down: it stops the apps the AI started, then exits.
// Killing it outright on Windows skips that and leaves them running.
function endBridge(child) {
  try {
    if (child.connected) { child.send({ type: 'shutdown' }); return; }
  } catch (_) {}
  try { child.kill(); } catch (_) {}
}

/**
 * @param {object} options
 * @param {string} options.dir  where its log and its port are kept
 * @param {() => object|null} options.getClient  the BridgeClient that connects to it
 * @param {(state: object) => void} [options.onExit]
 */
function createBridgeHost({ dir, getClient, onExit = () => {} }) {
  const portFile = path.join(dir, 'bridge-port');
  const logFile = path.join(dir, 'bridge.log');
  let child = null; // a bridge this app started; stopped when the app quits
  let starting = false;

  async function start(agentic, restarting, tries = 0) {
    if (child || starting) return { ok: false, message: 'The bridge is already starting.' };
    const client = getClient();
    if (!restarting && client && client.status.state === 'online') return { ok: false, message: 'The bridge is already running.' };
    starting = true;
    try {
      const port = await freeBridgePort();
      if (!port) return { ok: false, message: 'No free port for the bridge: ports ' + BRIDGE_PORTS.join(', ') + ' are all in use' + (process.platform === 'win32' ? ' or reserved by Windows.' : '.') };
      let log;
      try {
        fs.mkdirSync(dir, { recursive: true });
        trim(logFile);
        log = fs.openSync(logFile, 'a', 0o600);
      } catch (error) {
        return { ok: false, message: 'Could not open ' + logFile + ': ' + error.message };
      }
      const mine = cp.spawn(process.execPath, [SCRIPT].concat(agentic === true ? ['--agentic'] : []), {
        cwd: dir, // not the program's own folder: Windows could not replace that in an update
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AWT_PORT: String(port) },
        // The channel lets the bridge shut down cleanly (stopping the apps the
        // AI started), and tells it when the app is gone.
        stdio: ['ignore', log, log, 'ipc'],
        windowsHide: true
      });
      child = mine;
      mine.on('error', (error) => { if (child === mine) child = null; onExit({ running: false, code: 1, log: logFile, reason: error.message, stopped: false }); });
      mine.on('exit', (code, signal) => {
        if (child === mine) child = null;
        try { fs.closeSync(log); } catch (_) {}
        const reason = signal && !mine.stoppedByApp ? 'it was ended by ' + signal : code ? bridgeFailure(logFile) : '';
        // Another program took the port just before it did.
        if (/EADDRINUSE/.test(reason) && !mine.stoppedByApp && tries < 3) { start(agentic, true, tries + 1); return; }
        onExit({ running: false, code, log: logFile, reason, stopped: mine.stoppedByApp === true });
      });
      // The app's own client connects to that port from now on.
      try { fs.writeFileSync(portFile, String(port)); } catch (_) {}
      if (client) { client.attempt = 0; client.retry(400); }
      return { ok: true, log: logFile, port };
    } finally {
      starting = false;
    }
  }
  // Turns off a bridge this app started. One started elsewhere is left alone.
  async function stop() {
    const mine = child;
    mine.stoppedByApp = true;
    await new Promise((resolve) => {
      mine.once('exit', resolve);
      endBridge(mine);
      setTimeout(() => { try { mine.kill(); } catch (_) {} resolve(); }, 3000);
    });
  }
  // Starts one this app started again, for example to allow Agentic mode.
  async function restart(agentic) {
    if (!child) return { ok: false, message: 'This app did not start the bridge, so it cannot restart it.' };
    await stop();
    // Give the port a moment to close before the new bridge binds it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return start(agentic === true, true);
  }

  return {
    start,
    stop,
    restart,
    owned: () => Boolean(child),
    end: () => { if (child) { child.stoppedByApp = true; endBridge(child); } },
    // The port the app's bridge last took, then the default.
    urls: () => {
      let saved = 0;
      try { saved = parseInt(fs.readFileSync(portFile, 'utf8'), 10) || 0; } catch (_) {}
      const fallback = parseInt(process.env.AWT_PORT, 10) || 8765;
      return [...new Set([saved, fallback].filter(Boolean))].map((port) => 'ws://127.0.0.1:' + port);
    }
  };
}

module.exports = { createBridgeHost, BRIDGE_PORTS };
