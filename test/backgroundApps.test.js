import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { BackgroundApps } = require('../src/bridge/backgroundApps.js');
const { repoName } = require('../src/bridge/gitInfo.js');

// A stand-in executor: each run waits until the test ends it.
function fakeExecutor() {
  const runs = [];
  return {
    runs,
    run(opts) {
      return new Promise((resolve) => {
        const child = { pid: 4000 + runs.length, kill() {} };
        runs.push({ opts, child, finish: (res) => resolve(res) });
        opts.onSpawn(child);
      });
    }
  };
}

describe('background apps', () => {
  it('starts an app with no time limit, lists it, and reports its output when it stops', async () => {
    const executor = fakeExecutor();
    let changes = 0;
    const done = [];
    const apps = new BackgroundApps({ executor, onChange: () => changes++, onDone: (app, res) => done.push({ app, res }) });
    const app = apps.start({ command: 'npm run dev', cwd: 'C:\\code\\shop', key: '1:10', tabId: 10, clientId: 1 });
    expect(executor.runs[0].opts).toMatchObject({ command: 'npm run dev', cwd: 'C:\\code\\shop', timeout: 0 });
    expect(apps.list()).toEqual([{ id: app.id, command: 'npm run dev', cwd: 'C:\\code\\shop', key: '1:10', startedAt: app.startedAt, pid: 4000 }]);
    executor.runs[0].opts.onData('listening on 5173\n', 'stdout');
    executor.runs[0].finish({ exitCode: 0, stdout: '', stderr: '' });
    await new Promise((r) => setTimeout(r, 0));
    expect(apps.list()).toEqual([]);
    expect(done[0].res).toMatchObject({ exitCode: 0, stdout: 'listening on 5173\n', stoppedByUser: false });
    expect(done[0].app).toMatchObject({ tabId: 10, clientId: 1 });
    expect(changes).toBeGreaterThanOrEqual(2);
  });

  it('marks an app the user stopped, and refuses an unknown one', () => {
    const executor = fakeExecutor();
    const apps = new BackgroundApps({ executor });
    const app = apps.start({ command: 'python game.py', cwd: '.' });
    // No process number, so nothing real is stopped by this test.
    apps.apps.get(app.id).child = { kill() {} };
    expect(apps.stop(999)).toBe(false);
    expect(apps.stop(app.id)).toBe(true);
    expect(apps.apps.get(app.id).stoppedByUser).toBe(true);
  });

  it('stops every app when the bridge shuts down, and says when that is done', async () => {
    const executor = fakeExecutor();
    const apps = new BackgroundApps({ executor });
    const a = apps.start({ command: 'npm run dev', cwd: '.' });
    const b = apps.start({ command: 'node server.js', cwd: '.' });
    for (const app of [a, b]) apps.apps.get(app.id).child = { kill() {} };
    await apps.stopAll();
    expect([a, b].map((app) => apps.apps.get(app.id).stoppedByUser)).toEqual([true, true]);
  });
});

describe('git info', () => {
  it('names the repository from its remote address', () => {
    expect(repoName('https://github.com/inayoo/WebLLM.git')).toBe('inayoo/WebLLM');
    // The SSH form, built here so it does not read as an email address.
    expect(repoName(['git', 'github.com:inayoo/WebLLM.git'].join('@'))).toBe('inayoo/WebLLM');
    expect(repoName('')).toBe('');
  });
});
