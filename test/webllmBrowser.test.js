const fs = require('fs');
const os = require('os');
const path = require('path');
const webllmBrowser = require('../desktop/webllmBrowser');

describe('the WebLLM browser launch', () => {
  it('starts the browser with its own profile, background throttling off, and the marked setup page', () => {
    const args = webllmBrowser.launchArgs({ dataDir: 'C:\\Data\\WebLLM', browserId: 'chrome', port: 8766, mark: 'webllmmark0123456' });
    expect(args[0]).toBe('--user-data-dir=' + path.join('C:\\Data\\WebLLM', 'webllm-browser', 'chrome'));
    expect(args).toEqual(expect.arrayContaining([
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling'
    ]));
    expect(args.at(-1)).toBe('http://127.0.0.1:8766/webllm-browser#webllmmark0123456');
    // Each browser has its own profile folder.
    expect(webllmBrowser.profileDir('D', 'edge')).not.toBe(webllmBrowser.profileDir('D', 'chrome'));
    expect(webllmBrowser.profileDir('D', '../x')).toBe(path.join('D', 'webllm-browser', 'x'));
  });

  it('makes the mark once and keeps it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webllm-mark-'));
    const mark = webllmBrowser.readMark(dir);
    expect(mark).toMatch(/^[a-f0-9]{24}$/);
    expect(webllmBrowser.readMark(dir)).toBe(mark);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('only moves windows by a WebLLM marker', () => {
    expect(webllmBrowser.hideScript('WebLLM-hold-abc123xyz9')).toContain("$Marker = 'WebLLM-hold-abc123xyz9'");
    for (const bad of ['', 'Chrome', "WebLLM-hold-a'; Remove-Item x; '", 'WebLLM-hold-short']) {
      expect(() => webllmBrowser.hideScript(bad)).toThrow('Not a WebLLM window marker.');
    }
    const encoded = webllmBrowser.encodeCommand('x');
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe('x');
  });
});
