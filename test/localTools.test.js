const fs = require('fs');
const os = require('os');
const path = require('path');
const LocalTools = require('../src/bridge/tools');
const { Screenshots, rankWindows } = require('../src/bridge/tools/screenshot');
const { McpHub, quoteWindowsArg } = require('../src/bridge/tools/mcp');

const { splitArgs, mimeFor } = LocalTools;
const FAKE_SERVER = path.join(__dirname, 'fixtures', 'fakeMcpServer.js');
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000300000002', 'hex');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'llm2shell-tools-'));
}

function fakeScreens(windows = []) {
  const calls = [];
  const runner = async (mode, target, out) => {
    calls.push({ mode, target });
    if (mode === 'list') return { ok: true, windows };
    if (target === 'missing') return { ok: false, error: `No open window matches '${target}'.`, windows: ['code: main.js'] };
    fs.writeFileSync(out, PNG);
    return target
      ? { ok: true, scope: 'window', method: 'window', process: 'Code', pid: 42, title: 'main.js - VS Code', restored: target === 'mini' }
      : { ok: true, scope: 'screen' };
  };
  return { screenshots: new Screenshots({ runner }), calls };
}

describe('LocalTools', () => {
  it('recognises only commands whose first word is llm2shell', () => {
    expect(LocalTools.isToolCommand('llm2shell screenshot')).toBe(true);
    expect(LocalTools.isToolCommand('  LLM2Shell help')).toBe(true);
    expect(LocalTools.isToolCommand('llm2shell')).toBe(true);
    expect(LocalTools.isToolCommand('llm2shellx')).toBe(false);
    expect(LocalTools.isToolCommand('echo llm2shell')).toBe(false);
  });

  it('splits arguments with quotes and keeps backslashes', () => {
    expect(splitArgs('a "b c" \'d e\' C:\\Users\\me')).toEqual(['a', 'b c', 'd e', 'C:\\Users\\me']);
    expect(splitArgs('""')).toEqual(['']);
    expect(() => splitArgs('"open')).toThrow('unclosed');
  });

  it('maps file types the chat uploader understands', () => {
    expect(mimeFor('shot.PNG')).toBe('image/png');
    expect(mimeFor('report.pdf')).toBe('application/pdf');
    expect(mimeFor('main.py')).toBe('text/plain');
    expect(mimeFor('data.bin')).toBe('application/octet-stream');
  });

  it('prints help and rejects unknown tools', async () => {
    const tools = new LocalTools({ mcpConfigPath: 'none.json' });
    const help = await tools.run('llm2shell');
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('llm2shell screenshot <app or title>');
    const unknown = await tools.run('llm2shell fly');
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain('Unknown LLM2Shell tool "fly"');
  });

  describe('attach', () => {
    it('attaches files relative to the working directory, with ~ expansion', async () => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, 'a b.txt'), 'hello');
      fs.writeFileSync(path.join(dir, 'pic.png'), PNG);
      const tools = new LocalTools({ mcpConfigPath: 'none.json' });
      const chunks = [];
      const res = await tools.run('llm2shell attach "a b.txt" pic.png', { cwd: dir, onData: (d) => chunks.push(d) });
      expect(res.exitCode).toBe(0);
      expect(res.attachments.map((a) => [a.name, a.type, a.size])).toEqual([
        ['a b.txt', 'text/plain', 5],
        ['pic.png', 'image/png', PNG.length]
      ]);
      expect(Buffer.from(res.attachments[0].data, 'base64').toString()).toBe('hello');
      expect(chunks.join('')).toContain('[attachment] pic.png');

      const home = await tools.run('llm2shell attach ~/definitely-missing-file.txt', { cwd: dir });
      expect(home.stderr).toContain(path.join(os.homedir(), 'definitely-missing-file.txt'));
    });

    it('refuses folders, missing files, empty requests, and oversized files', async () => {
      const dir = tempDir();
      const tools = new LocalTools({ mcpConfigPath: 'none.json' });
      expect((await tools.run('llm2shell attach', { cwd: dir })).exitCode).toBe(2);
      expect((await tools.run('llm2shell attach .', { cwd: dir })).stderr).toContain('Not a file');
      expect((await tools.run('llm2shell attach nope.txt', { cwd: dir })).stderr).toContain('File not found');
      const big = path.join(dir, 'big.bin');
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 21 * 1024 * 1024);
      const res = await tools.run('llm2shell attach big.bin', { cwd: dir });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('the limit is 20.0 MB per file');
      expect(res.attachments).toBeUndefined();
    });
  });

  describe('screenshots', () => {
    it('captures a window or the screen as a PNG attachment', async () => {
      const { screenshots, calls } = fakeScreens();
      const tools = new LocalTools({ mcpConfigPath: 'none.json', screenshots });
      const win = await tools.run('llm2shell screenshot "VS Code"');
      expect(calls.at(-1)).toEqual({ mode: 'capture', target: 'VS Code' });
      expect(win.stdout).toContain('Captured the window "main.js - VS Code" (Code, pid 42) at 3x2 as screenshot-code-1.png.');
      expect(win.attachments).toEqual([{ name: 'screenshot-code-1.png', type: 'image/png', size: PNG.length, data: PNG.toString('base64') }]);

      const mini = await tools.run('llm2shell screenshot mini');
      expect(mini.stdout).toContain('It was minimized');

      const screen = await tools.run('llm2shell screenshot');
      expect(calls.at(-1)).toEqual({ mode: 'capture', target: '' });
      expect(screen.stdout).toContain('Captured the whole screen at 3x2 as screenshot-screen-3.png.');
    });

    it('lists the open windows when nothing matches', async () => {
      const { screenshots } = fakeScreens();
      const tools = new LocalTools({ mcpConfigPath: 'none.json', screenshots });
      const res = await tools.run('llm2shell screenshot missing');
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("No open window matches 'missing'.");
      expect(res.stderr).toContain('- code: main.js');
    });

    it('lists windows', async () => {
      const { screenshots } = fakeScreens([
        { process: 'notepad', pid: 7, title: 'notes.txt - Notepad', width: 800, height: 600 },
        { process: 'opera', pid: 9, title: 'Gemini', minimized: true }
      ]);
      const tools = new LocalTools({ mcpConfigPath: 'none.json', screenshots });
      const res = await tools.run('llm2shell windows');
      expect(res.stdout).toContain('- notepad (pid 7): notes.txt - Notepad [800x600]');
      expect(res.stdout).toContain('- opera (pid 9): Gemini [minimized]');
    });

    it('matches windows by process name first, then title', () => {
      const windows = [
        { process: 'chrome', pid: 1, title: 'notepad tips - Chrome' },
        { process: 'notepad', pid: 2, title: 'todo.txt - Notepad' }
      ];
      expect(rankWindows(windows, 'notepad.exe').pid).toBe(2);
      expect(rankWindows(windows, 'TIPS').pid).toBe(1);
      expect(rankWindows(windows, '2').pid).toBe(2);
      expect(rankWindows(windows, 'zzz')).toBeNull();
    });
  });

  describe('MCP', () => {
    let dir;
    let configPath;
    let tools;

    function writeConfig(servers, bom = false) {
      fs.writeFileSync(configPath, (bom ? '\uFEFF' : '') + JSON.stringify({ mcpServers: servers }));
    }

    beforeEach(() => {
      dir = tempDir();
      configPath = path.join(dir, 'mcp.json');
      tools = new LocalTools({ mcpConfigPath: configPath });
    });

    afterEach(() => tools.close());

    it('explains how to configure servers when there are none', async () => {
      const res = await tools.run('llm2shell mcp');
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('No MCP servers are configured');
      expect(res.stdout).toContain(configPath);
    });

    it('lists tools, shows schemas, and calls tools on a stdio server', async () => {
      writeConfig({
        fake: { command: process.execPath, args: [FAKE_SERVER] },
        off: { command: 'never-started', disabled: true }
      }, true);

      const list = await tools.run('llm2shell mcp');
      expect(list.exitCode).toBe(0);
      expect(list.stdout).toContain('## fake (stdio, 3 tools)');
      expect(list.stdout).toContain('- echo(text: string, times?: number) — Echo the text back.');
      expect(list.stdout).not.toContain('## off');

      const detail = await tools.run('llm2shell mcp fake');
      expect(detail.stdout).toContain('Echo the text back. Second sentence.');
      expect(detail.stdout).toContain('"required": [');

      const echo = await tools.run('llm2shell mcp fake echo {"text": "hi ", "times": 2}');
      expect(echo).toMatchObject({ exitCode: 0, stdout: 'hi hi \n' });

      const quoted = await tools.run(`llm2shell mcp fake echo '{"text":"q"}'`);
      expect(quoted.stdout).toBe('q\n');

      const pixel = await tools.run('llm2shell mcp fake pixel');
      expect(pixel.stdout).toContain('one pixel');
      expect(pixel.attachments).toHaveLength(1);
      expect(pixel.attachments[0]).toMatchObject({ name: 'mcp-fake-image-1.png', type: 'image/png' });

      const failed = await tools.run('llm2shell mcp fake fail');
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain('it broke');

      const unknownTool = await tools.run('llm2shell mcp fake nosuch {}');
      expect(unknownTool.stderr).toContain('Unknown tool: nosuch');

      const badJson = await tools.run('llm2shell mcp fake echo {text}');
      expect(badJson.exitCode).toBe(2);
      expect(badJson.stderr).toContain('not valid JSON');

      const unknownServer = await tools.run('llm2shell mcp nobody echo {}');
      expect(unknownServer.stderr).toContain('No MCP server named "nobody". Configured: fake.');
    }, 30000);

    it('reports a server that cannot start without failing the others', async () => {
      writeConfig({
        fake: { command: process.execPath, args: [FAKE_SERVER] },
        broken: { command: process.execPath, args: ['-e', 'process.exit(3)'] }
      });
      const list = await tools.run('llm2shell mcp');
      expect(list.stdout).toContain('## fake (stdio, 3 tools)');
      expect(list.stdout).toMatch(/## broken\nUnavailable: The server exited with code 3/);
    }, 30000);

    it('restarts a server when its configuration changes', async () => {
      writeConfig({ fake: { command: process.execPath, args: [FAKE_SERVER] } });
      const hub = tools.mcp;
      const first = hub.get('fake');
      expect(hub.get('fake')).toBe(first);
      writeConfig({ fake: { command: process.execPath, args: [FAKE_SERVER, '--changed'] } });
      expect(hub.get('fake')).not.toBe(first);
    });
  });

  it('quotes Windows arguments for cmd.exe', () => {
    expect(quoteWindowsArg('plain')).toBe('plain');
    expect(quoteWindowsArg('C:\\Program Files\\x')).toBe('"C:\\Program Files\\x"');
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArg('')).toBe('""');
  });

  it('exposes the hub class for the bridge', () => {
    expect(new McpHub({ configPath: 'x.json' }).configPath).toBe('x.json');
  });
});
