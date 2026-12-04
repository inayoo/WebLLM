// @vitest-environment jsdom
// The window the installed app shows at launch while it looks for an update.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'renderer', 'startup.html'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');

describe('startup update window', () => {
  it('shows checking, then download progress, then installing', () => {
    const dom = new JSDOM(html, { runScripts: 'dangerously' });
    const { document } = dom.window;
    expect(document.getElementById('title').textContent).toBe('Checking for updates');
    expect(document.getElementById('track').classList.contains('busy')).toBe(true);
    dom.window.show({ title: 'Updating WebLLM', detail: 'Downloading version 9.9.9.', percent: 40, right: '40%' });
    expect(document.getElementById('title').textContent).toBe('Updating WebLLM');
    expect(document.getElementById('track').classList.contains('busy')).toBe(false);
    expect(document.getElementById('fill').style.width).toBe('40%');
    expect(document.getElementById('right').textContent).toBe('40%');
    dom.window.show({ title: 'Installing the update', percent: null });
    expect(document.getElementById('track').classList.contains('busy')).toBe(true);
  });

  it('allows no network or outside content', () => {
    expect(html).toMatch(/Content-Security-Policy" content="default-src 'none'/);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it('checks before the app opens, and opens it when there is no update', () => {
    const ready = main.slice(main.indexOf('app.whenReady()'));
    expect(ready).toMatch(/startupUpdate\(\)\.then\(launch/);
    expect(ready.indexOf('startupUpdate()')).toBeLessThan(ready.indexOf('createWindow') === -1 ? Infinity : ready.indexOf('createWindow'));
    // Gives up waiting and opens the app; installs and restarts when a new version is downloaded.
    expect(main).toMatch(/STARTUP_CHECK_MS = 10000/);
    expect(main).toMatch(/'update-not-available'\] = \(\) => finish/);
    expect(main).toMatch(/quitAndInstall\(true, true\)/);
  });
});
