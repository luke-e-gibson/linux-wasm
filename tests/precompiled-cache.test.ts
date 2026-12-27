import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  loadPrecompiledBundle,
  precompiledFunction,
  rebasePrecompiledModule,
  verifyPrecompiledBundle,
} from '../runtime/src/cache/precompiled-cache.ts';
import { TOOLCHAIN_VERSION } from '../runtime/src/cache/function-cache.ts';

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

test('precompiled modules rebase their stack pointer and imported memory minimum', () => {
  const u32 = (value) => {
    const out = [];
    do {
      let byte = value & 0x7f;
      value >>>= 7;
      if (value) byte |= 0x80;
      out.push(byte);
    } while (value);
    return out;
  };
  const s32 = (value) => {
    const out = [];
    while (true) {
      let byte = value & 0x7f;
      value >>= 7;
      const done = (value === 0 && (byte & 0x40) === 0) ||
        (value === -1 && (byte & 0x40) !== 0);
      if (!done) byte |= 0x80;
      out.push(byte);
      if (done) return out;
    }
  };
  const section = (id, payload) => [id, ...u32(payload.length), ...payload];
  const importPayload = [
    1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121,
    2, 0, 3,
  ];
  const globalPayload = [1, 0x7f, 1, 0x41, ...s32(0x14000), 0x0b];
  const exportPayload = [1, 2, 115, 112, 3, 0];
  const moduleBytes = Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(2, importPayload),
    ...section(6, globalPayload),
    ...section(7, exportPayload),
  ]);
  assert.equal(WebAssembly.validate(moduleBytes), true);
  const rebased = rebasePrecompiledModule(moduleBytes, 0x10000, 0x20000);
  assert.equal(WebAssembly.validate(rebased), true);
  const memory = new WebAssembly.Memory({ initial: 2 });
  const instance = new WebAssembly.Instance(new WebAssembly.Module(rebased), {
    env: { memory },
  });
  assert.equal(instance.exports.sp.value, 0x24000);
  assert.equal(rebasePrecompiledModule(moduleBytes, 0x10000, 0x10000), moduleBytes);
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
