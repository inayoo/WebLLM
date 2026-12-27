'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Windows looks for a program in the current folder before the PATH. The
 * bridge works in folders of projects, and a git.exe or powershell.exe that
 * lies in one must not run in place of the real one. This turns that off for
 * the programs the bridge starts itself; the commands you or the AI run keep
 * the usual behaviour.
 */

const NAME = 'NoDefaultCurrentDirectoryInExePath';
const before = process.env[NAME];
process.env[NAME] = '1';

// The environment for a command: as it was.
function commandEnv() {
  const env = { ...process.env };
  if (before === undefined) delete env[NAME]; else env[NAME] = before;
  return env;
}

module.exports = { commandEnv };
