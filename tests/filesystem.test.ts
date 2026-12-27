import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizePath, VirtualFilesystem } from '../runtime/src/runtime/filesystem.ts';
import { resolveDiskPath, type DiskIndex } from '../runtime/src/runtime/disk.ts';

test('normalizes relative paths against the working directory', () => {
  assert.equal(normalizePath('../bin/./ls', '/usr/local'), '/usr/bin/ls');
  assert.equal(normalizePath('/../../tmp'), '/tmp');
});

test('resolves symlinks carried by a disk and enumerates directories', () => {
  const fs = new VirtualFilesystem({
    type: 'disk', format: 1, source: '/disk.disk', chunkSize: 262144,
    entries: {
      'bin/busybox': { type: 'file', mode: 0o755, size: 3, chunks: [{ offset: 0, length: 3 }] },
      'bin/echo': { type: 'symlink', target: 'busybox' },
      'bin/sh': { type: 'symlink', target: '/bin/busybox' },
    },
  });
  assert.equal(fs.getPath('/bin/echo'), '/bin/busybox');
  assert.equal(fs.get('/bin/echo').type, 'file');
  assert.equal(fs.get('/bin/echo').loaded, false);
  assert.equal(fs.get('/bin/echo').size, 3);
  assert.deepEqual(fs.children('/bin').map((entry) => entry.name), ['busybox', 'echo', 'sh']);
  assert.equal(fs.get('/bin/help'), null);
});

test('resolves disk paths through intermediate symlinks', () => {
  const index: DiskIndex = {
    type: 'disk', format: 1, source: '/debian.disk', chunkSize: 262144,
    entries: {
      'lib64': { type: 'symlink', target: 'usr/lib64' },
      'usr': { type: 'directory', mode: 0o755 },
      'usr/lib': { type: 'directory', mode: 0o755 },
      'usr/lib64': { type: 'directory', mode: 0o755 },
      'usr/lib/x86_64-linux-gnu': { type: 'directory', mode: 0o755 },
      'usr/lib64/ld-linux-x86-64.so.2': {
        type: 'symlink', target: '../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
      },
      'usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2': {
        type: 'file', mode: 0o755, size: 1, chunks: [{ offset: 0, length: 1 }],
      },
    },
  };
  assert.equal(
    resolveDiskPath(index, '/lib64/ld-linux-x86-64.so.2').path,
    'usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
  );
});

test('supports basic directory and rename operations with errno results', () => {
  const fs = new VirtualFilesystem();
  assert.equal(fs.makeDirectory('/tmp/new'), 0);
  assert.equal(fs.makeDirectory('/tmp/new'), -17);
  assert.equal(fs.rename('/etc/hostname', '/tmp/hostname'), 0);
  assert.equal(fs.get('/tmp/hostname').type, 'file');
  assert.equal(fs.remove('/tmp/hostname'), 0);
  assert.equal(fs.get('/tmp/hostname'), null);
});

test('restores a filesystem snapshot with node data and inode allocation intact', () => {
  const original = new VirtualFilesystem();
  original.addFile('/tmp/data', 'before');
  const snapshot = original.snapshot();
  const restored = new VirtualFilesystem();
  restored.restore(snapshot);

  assert.equal(restored.get('/tmp/data').type, 'file');
  assert.equal(new TextDecoder().decode(restored.get('/tmp/data').data), 'before');
  restored.addFile('/tmp/next', 'after');
  assert.notEqual(restored.get('/tmp/next').ino, original.get('/tmp/data').ino);
});

test('adds manifest files lazily without fetching their contents', () => {
  const fs = new VirtualFilesystem({
    type: 'overlay',
    files: {
      'bin/hello': {
        type: 'file',
        mode: 0o755,
        contents: { type: 'fetch', url: '/hello.elf' },
        precached: { url: '/hello.elf.precache', hash: 'a'.repeat(64) },
      },
    },
  });
  const node = fs.get('/bin/hello');
  assert.equal(node.loaded, false);
  assert.equal(node.data, null);
  assert.equal(node.lazyURL, '/hello.elf');
  assert.equal(node.mode & 0o777, 0o755);
});

test('rejects manifest paths that escape the virtual root', () => {
  assert.throws(() => new VirtualFilesystem({
    type: 'overlay',
    files: {
      '../outside': {
        type: 'file',
        mode: 0o755,
        contents: { type: 'fetch', url: '/outside' },
      },
    },
  }), /invalid disk manifest path/);
});
