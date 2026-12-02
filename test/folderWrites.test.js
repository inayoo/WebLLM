const fs = require('fs/promises');
const { existsSync } = require('fs');
const os = require('os');
const path = require('path');
const FolderWrites = require('../src/bridge/folderWrites');

const supported = ['darwin', 'linux'].includes(process.platform) && existsSync('/usr/bin/python3');

describe.skipIf(!supported)('folder-scoped writes', () => {
  let parent, root, outside, writer, scope;

  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(os.tmpdir(), 'llm2shell-folder-'));
    root = path.join(parent, 'selected');
    outside = path.join(parent, 'outside');
    await fs.mkdir(path.join(root, 'nested'), { recursive: true });
    await fs.mkdir(outside);
    writer = new FolderWrites();
    ({ scope } = await writer.configure(root));
  });

  afterEach(async () => {
    await writer?.configure('');
    if (parent) await fs.rm(parent, { recursive: true, force: true });
  });

  function write(file, content, replace) {
    return writer.write(scope, { action: 'write_file', path: file, content, replace });
  }

  it('creates a nested UTF-8 file and replaces it only when requested', async () => {
    const file = path.join(root, 'nested', 'new.txt');
    expect(await write('nested/new.txt', 'first\n')).toEqual({ ok: true });
    expect(await write('nested/new.txt', 'would overwrite')).toMatchObject({ ok: false });
    expect(await fs.readFile(file, 'utf8')).toBe('first\n');
    expect(await write('nested/new.txt', 'updated ✨\n', true)).toEqual({ ok: true });
    expect(await fs.readFile(file, 'utf8')).toBe('updated ✨\n');
  });

  it('refuses absolute paths, traversal, hidden paths and symlinks', async () => {
    const sentinel = path.join(outside, 'sentinel.txt');
    await fs.writeFile(sentinel, 'outside');
    await fs.symlink(outside, path.join(root, 'linked-dir'));
    await fs.symlink(sentinel, path.join(root, 'linked.txt'));
    for (const target of [sentinel, '../outside/sentinel.txt', '.hidden', 'linked-dir/sentinel.txt', 'linked.txt']) {
      expect(await write(target, 'changed', true)).toMatchObject({ ok: false });
    }
    expect(await fs.readFile(sentinel, 'utf8')).toBe('outside');
  });

  it('keeps the selected directory identity and rejects a revoked scope', async () => {
    const original = path.join(parent, 'original');
    await fs.rename(root, original);
    await fs.symlink(outside, root);
    expect(await write('pinned.txt', 'original')).toEqual({ ok: true });
    expect(await fs.readFile(path.join(original, 'pinned.txt'), 'utf8')).toBe('original');
    expect(await fs.readdir(outside)).toEqual([]);
    await writer.configure('');
    expect(await write('revoked.txt', 'changed')).toMatchObject({ ok: false, stale: true });
  });
});
