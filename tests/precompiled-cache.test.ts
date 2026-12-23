import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  loadPrecompiledBundle,
  precompiledFunction,
  verifyPrecompiledBundle,
} from '../src/remill/precompiled-cache.ts';
import { TOOLCHAIN_VERSION } from '../src/remill/function-cache.ts';

const wasm = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]);
const binaryHash = 'a'.repeat(64);
const encoder = new TextEncoder();

function makeBundle(overrides = {}) {
  const module = overrides.module ?? wasm;
  const fn = {
    guestAddress: '0x1000',
    name: 'entry',
    offset: 0,
    length: module.length,
    memoryBase: 65536,
  };
  const manifest = {
    format: 1,
    binaryHash: overrides.binaryHash ?? binaryHash,
    toolchainVersion: overrides.toolchainVersion ?? TOOLCHAIN_VERSION,
    functions: [fn],
  };
  let manifestBytes;
  while (true) {
    manifestBytes = encoder.encode(JSON.stringify(manifest));
    const offset = 12 + manifestBytes.length;
    if (fn.offset === offset) break;
    fn.offset = offset;
  }
  manifestBytes = encoder.encode(JSON.stringify(manifest));
  const bytes = new Uint8Array(12 + manifestBytes.length + module.length);
  bytes.set([76, 87, 80, 67, 65, 67, 72, 69]);
  new DataView(bytes.buffer).setUint32(8, manifestBytes.length, true);
  bytes.set(manifestBytes, 12);
  bytes.set(module, fn.offset);
  return bytes;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function memoryStorage() {
  const records = new Map();
  return {
    records,
    async get(url) { return records.get(url); },
    async put(record) { records.set(record.url, record); },
    async delete(url) { records.delete(url); },
    close() {},
  };
}

function response(bytes) {
  return {
    ok: true,
    headers: { get: () => String(bytes.length) },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

test('no precached metadata leaves the function on-demand', async () => {
  let fetchCount = 0;
  assert.equal(await loadPrecompiledBundle(null, binaryHash, () => {}, () => {}, {
    fetcher: async () => { fetchCount++; },
  }), null);
  assert.equal(fetchCount, 0);
});

test('failed bundle download warns and falls back on demand', async () => {
  const warnings = [];
  const loaded = await loadPrecompiledBundle(
    { url: '/missing.precache', hash: 'b'.repeat(64) }, binaryHash, () => {},
    (warning) => warnings.push(warning), {
      storage: memoryStorage(),
      fetcher: async () => { throw new Error('offline'); },
    });
  assert.equal(loaded, null);
  assert.match(warnings.join('\n'), /offline/);
});

test('bundle hash mismatch rejects a corrupt download', async () => {
  const bytes = makeBundle();
  const warnings = [];
  const loaded = await loadPrecompiledBundle(
    { url: '/bundle.precache', hash: 'b'.repeat(64) }, binaryHash, () => {},
    (warning) => warnings.push(warning), {
      storage: memoryStorage(),
      fetcher: async () => response(bytes),
    });
  assert.equal(loaded, null);
  assert.match(warnings.join('\n'), /hash mismatch/);
});

test('binary hash and toolchain mismatches reject otherwise valid bundles', async () => {
  const wrongBinary = makeBundle({ binaryHash: 'c'.repeat(64) });
  await assert.rejects(
    verifyPrecompiledBundle(wrongBinary, sha256(wrongBinary), binaryHash),
    /binary hash mismatch/,
  );
  const wrongToolchain = makeBundle({ toolchainVersion: 'older-toolchain' });
  await assert.rejects(
    verifyPrecompiledBundle(wrongToolchain, sha256(wrongToolchain), binaryHash),
    /toolchain version mismatch/,
  );
});

test('binary and toolchain mismatches warn and fall back to on-demand compilation', async () => {
  for (const options of [
    { binaryHash: 'c'.repeat(64) },
    { toolchainVersion: 'older-toolchain' },
  ]) {
    const bytes = makeBundle(options);
    const warnings = [];
    const loaded = await loadPrecompiledBundle(
      { url: '/mismatched.precache', hash: sha256(bytes) }, binaryHash, () => {},
      (warning) => warnings.push(warning), {
        storage: memoryStorage(),
        fetcher: async () => response(bytes),
      });
    assert.equal(loaded, null);
    assert.match(warnings.join('\n'), /mismatch/);
  }
});

test('invalid WebAssembly modules warn and fall back to on-demand compilation', async () => {
  const bytes = makeBundle({ module: Uint8Array.from([1, 2, 3]) });
  const warnings = [];
  const loaded = await loadPrecompiledBundle(
    { url: '/invalid-module.precache', hash: sha256(bytes) }, binaryHash, () => {},
    (warning) => warnings.push(warning), {
      storage: memoryStorage(),
      fetcher: async () => response(bytes),
    });
  assert.equal(loaded, null);
  assert.match(warnings.join('\n'), /invalid WebAssembly module/);
});

test('stale IndexedDB records are replaced, then reused without a second download', async () => {
  const storage = memoryStorage();
  const bytes = makeBundle();
  const spec = { url: '/bundle.precache', hash: sha256(bytes) };
  storage.records.set(spec.url, {
    url: spec.url,
    hash: spec.hash,
    binaryHash: 'd'.repeat(64),
    toolchainVersion: TOOLCHAIN_VERSION,
    bytes,
  });
  let fetchCount = 0;
  const services = {
    storage,
    fetcher: async () => {
      fetchCount++;
      return response(bytes);
    },
  };
  const first = await loadPrecompiledBundle(spec, binaryHash, () => {}, () => {}, services);
  const second = await loadPrecompiledBundle(spec, binaryHash, () => {}, () => {}, services);
  assert.equal(fetchCount, 1);
  assert.ok(precompiledFunction(first, 0x1000n));
  assert.ok(precompiledFunction(second, 0x1000n));
  assert.equal(precompiledFunction(second, 0x2000n), null);
});

test('IndexedDB failures still allow verified in-memory precompiled execution', async () => {
  const bytes = makeBundle();
  const warnings = [];
  const loaded = await loadPrecompiledBundle(
    { url: '/bundle.precache', hash: sha256(bytes) }, binaryHash, () => {},
    (warning) => warnings.push(warning), {
      storage: {
        async get() { throw new Error('storage unavailable'); },
        async put() {},
        async delete() {},
        close() {},
      },
      fetcher: async () => response(bytes),
    });
  assert.ok(precompiledFunction(loaded, 0x1000n));
  assert.match(warnings.join('\n'), /storage unavailable/);
});
