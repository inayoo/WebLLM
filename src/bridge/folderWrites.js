'use strict';

const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { constants, promises: fs } = require('fs');
const path = require('path');

const interpreter = '/usr/bin/python3';
const helper = path.join(__dirname, 'folder_write.py');
const maxBytes = 256 * 1024;

class FolderWrites {
  constructor() {
    this.selection = null;
    this.pending = Promise.resolve();
  }

  runInOrder(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  status(details) {
    return this.runInOrder(() => ({
      scope: this.selection?.id || null,
      ...(details && { path: this.selection?.path || '' })
    }));
  }

  configure(directory) {
    return this.runInOrder(async () => {
      if (directory === '') {
        await this.selection?.handle.close();
        this.selection = null;
        return { scope: null, path: '' };
      }
      if (!['darwin', 'linux'].includes(process.platform) ||
          typeof constants.O_DIRECTORY !== 'number' || typeof constants.O_NOFOLLOW !== 'number' ||
          !(await fs.access(interpreter, constants.X_OK).then(() => true, () => false))) {
        throw new Error('Folder writes requires macOS or Linux and /usr/bin/python3.');
      }
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
        throw new Error('Enter the full path of an existing folder.');
      }
      let canonical;
      let handle;
      try {
        canonical = await fs.realpath(directory);
        if (canonical === path.parse(canonical).root) throw new Error();
        handle = await fs.open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch {
        throw new Error('Select an existing directory below the filesystem root.');
      }
      const previous = this.selection;
      this.selection = { id: randomUUID(), path: canonical, handle };
      await previous?.handle.close();
      return { scope: this.selection.id, path: canonical };
    });
  }

  write(scope, request) {
    return this.runInOrder(() => {
      if (!this.selection || this.selection.id !== scope) {
        return { ok: false, stale: true, message: 'The selected folder changed. Enable Folder writes again.' };
      }
      if (request?.action !== 'write_file' || typeof request.path !== 'string' ||
          request.path.length > 1024 || typeof request.content !== 'string' ||
          request.content.includes('\0') || Buffer.byteLength(request.content, 'utf8') > maxBytes ||
          (request.replace !== undefined && typeof request.replace !== 'boolean')) {
        return { ok: false, message: 'Expected a relative path and up to 256 KiB of UTF-8 text.' };
      }
      return writeUsingDirectory(
        this.selection.handle.fd,
        { path: request.path, content: request.content, replace: request.replace === true }
      );
    });
  }
}

function writeUsingDirectory(fd, request) {
  return new Promise((resolve) => {
    // Descriptor 3 names the actual directory selected by the user. The helper
    // opens descendants relative to directory descriptors and never runs a shell.
    const child = spawn(interpreter, ['-I', helper], { stdio: ['pipe', 'pipe', 'ignore', fd] });
    const failed = { ok: false, message: 'The local file writer could not complete the request.' };
    let output = '';
    const timer = setTimeout(() => child.kill(), 5000);
    child.stdout.setEncoding('utf8').on('data', (data) => { output += data; });
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); resolve(failed); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(failed);
      try { resolve(JSON.parse(output)); } catch { resolve(failed); }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

module.exports = FolderWrites;
