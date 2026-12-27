import { TOOLCHAIN_VERSION } from './function-cache.ts';

const DATABASE = 'linux-wasm-precache';
const STORE = 'bundles';
const VERSION = 1;
const MAGIC = new Uint8Array([76, 87, 80, 67, 65, 67, 72, 69]);
const HEADER_SIZE = 12;
const MEMORY_PAGE_SIZE = 65536;

function openDatabase(): Promise<IDBDatabase> {
  if (!globalThis.indexedDB) throw new Error('IndexedDB is unavailable');
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE))
        request.result.createObjectStore(STORE, { keyPath: 'url' });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open precache'));
  });
}

function transact(database: IDBDatabase, mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest): Promise<any> {
  return new Promise<any>((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = operation(transaction.objectStore(STORE));
    let result;
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => reject(request.error ?? new Error('Precache request failed'));
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error ?? new Error('Precache transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Precache transaction aborted'));
  });
}

async function sha256(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error('SHA-256 is unavailable');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readU32(bytes, start) {
  let value = 0;
  let shift = 0;
  let offset = start;
  while (true) {
    if (offset >= bytes.length || shift > 35) throw new Error('invalid WebAssembly leb128');
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value >>> 0, offset];
    shift += 7;
  }
}

function encodeU32(out, value) {
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining) byte |= 0x80;
    out.push(byte);
  } while (remaining);
}

function readS32(bytes, start) {
  let value = 0;
  let shift = 0;
  let offset = start;
  let byte;
  do {
    if (offset >= bytes.length || shift > 35) throw new Error('invalid WebAssembly leb128');
    byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);
  if (shift < 32 && (byte & 0x40)) value |= (~0 << shift);
  return [value | 0, offset];
}

function encodeS32(out, value) {
  let remaining = value | 0;
  while (true) {
    let byte = remaining & 0x7f;
    remaining >>= 7;
    const done = (remaining === 0 && (byte & 0x40) === 0) ||
      (remaining === -1 && (byte & 0x40) !== 0);
    if (!done) byte |= 0x80;
    out.push(byte);
    if (done) break;
  }
}

function appendBytes(out, bytes) {
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

function rewriteImportMemoryMin(payload, minPages) {
  const out = [];
  let [count, pos] = readU32(payload, 0);
  encodeU32(out, count);
  let changed = false;
  for (let index = 0; index < count; index++) {
    for (let part = 0; part < 2; part++) {
      const start = pos;
      const [length, next] = readU32(payload, pos);
      pos = next + length;
      if (pos > payload.length) throw new Error('truncated WebAssembly import');
      appendBytes(out, payload.subarray(start, pos));
    }
    if (pos >= payload.length) throw new Error('truncated WebAssembly import');
    const kind = payload[pos];
    if (kind === 2) {
      out.push(kind);
      pos++;
      let [flags, next] = readU32(payload, pos);
      pos = next;
      encodeU32(out, flags);
      const [oldMin, afterMin] = readU32(payload, pos);
      pos = afterMin;
      changed ||= oldMin !== minPages;
      encodeU32(out, minPages);
      if (flags & 1) {
        const [max, afterMax] = readU32(payload, pos);
        pos = afterMax;
        encodeU32(out, max);
      }
      continue;
    }
    const kindStart = pos;
    pos++;
    if (kind === 0) {
      [, pos] = readU32(payload, pos);
    } else if (kind === 1) {
      pos++; // element type
      let flags;
      [flags, pos] = readU32(payload, pos);
      [, pos] = readU32(payload, pos);
      if (flags & 1) [, pos] = readU32(payload, pos);
    } else if (kind === 3) {
      pos += 2; // value type + mutability
    } else if (kind === 4) {
      pos++; // attribute
      [, pos] = readU32(payload, pos);
    } else {
      throw new Error(`unsupported WebAssembly import kind ${kind}`);
    }
    appendBytes(out, payload.subarray(kindStart, pos));
  }
  if (pos !== payload.length) throw new Error('trailing bytes in WebAssembly import section');
  return changed ? Uint8Array.from(out) : null;
}

function rewriteStackGlobals(payload, oldBase, delta) {
  const out = [];
  let [count, pos] = readU32(payload, 0);
  encodeU32(out, count);
  let changed = false;
  const upper = oldBase + 0x10000;
  for (let index = 0; index < count; index++) {
    const start = pos;
    if (pos + 2 >= payload.length) throw new Error('truncated WebAssembly global');
    const valueType = payload[pos++];
    const mutability = payload[pos++];
    const opcode = payload[pos++];
    if (opcode !== 0x41) throw new Error('unsupported WebAssembly global initializer');
    const [value, afterValue] = readS32(payload, pos);
    if (payload[afterValue] !== 0x0b) throw new Error('invalid WebAssembly global initializer');
    pos = afterValue + 1;
    const unsigned = value >>> 0;
    if (valueType === 0x7f && unsigned >= oldBase && unsigned < upper) {
      out.push(valueType, mutability, 0x41);
      encodeS32(out, (unsigned + delta) | 0);
      out.push(0x0b);
      changed = true;
    } else {
      appendBytes(out, payload.subarray(start, pos));
    }
  }
  if (pos !== payload.length) throw new Error('trailing bytes in WebAssembly global section');
  return changed ? Uint8Array.from(out) : null;
}

/**
 * Repoint a precompiled module's stack pointer and imported-memory minimum at
 * a different 64 KiB runtime memory slot. Precompiled bundles are built with
 * their own slot starting at 64 KiB; when several binaries are loaded in one
 * process their slots must not collide, so each is rebased on first use.
 */
export function rebasePrecompiledModule(input, oldBase, newBase) {
  if (!Number.isSafeInteger(oldBase) || !Number.isSafeInteger(newBase) ||
      oldBase < MEMORY_PAGE_SIZE || newBase < MEMORY_PAGE_SIZE ||
      oldBase % MEMORY_PAGE_SIZE !== 0 || newBase % MEMORY_PAGE_SIZE !== 0 ||
      oldBase + MEMORY_PAGE_SIZE > 0x100000000 ||
      newBase + MEMORY_PAGE_SIZE > 0x100000000) {
    throw new Error('invalid precompiled module memory base');
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (oldBase === newBase) return bytes;
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 97 || bytes[2] !== 115 ||
      bytes[3] !== 109) {
    throw new Error('invalid WebAssembly module');
  }
  const sections = [];
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset++];
    const [size, payloadStart] = readU32(bytes, offset);
    const end = payloadStart + size;
    if (end > bytes.length) throw new Error('truncated WebAssembly module');
    sections.push({ id, payload: bytes.subarray(payloadStart, end) });
    offset = end;
  }
  const delta = newBase - oldBase;
  let changed = false;
  for (const section of sections) {
    let replacement = null;
    if (section.id === 2) replacement = rewriteImportMemoryMin(section.payload, 1);
    else if (section.id === 6) replacement = rewriteStackGlobals(section.payload, oldBase, delta);
    if (replacement) {
      section.payload = replacement;
      changed = true;
    }
  }
  if (!changed) return bytes;
  const out = [];
  appendBytes(out, bytes.subarray(0, 8));
  for (const section of sections) {
    out.push(section.id);
    encodeU32(out, section.payload.length);
    appendBytes(out, section.payload);
  }
  return Uint8Array.from(out);
}

export function parsePrecompiledBundle(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < HEADER_SIZE || !MAGIC.every((byte, index) => bytes[index] === byte))
    throw new Error('invalid precompiled bundle header');
  const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(8, true);
  const dataStart = HEADER_SIZE + manifestLength;
  if (dataStart > bytes.length) throw new Error('truncated precompiled manifest');

  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_SIZE, dataStart)));
  } catch (error) {
    throw new Error(`invalid precompiled manifest: ${error.message}`);
  }
  if (manifest.format !== 1 || !/^[0-9a-f]{64}$/.test(manifest.binaryHash) ||
      typeof manifest.toolchainVersion !== 'string' || !Array.isArray(manifest.functions))
    throw new Error('unsupported precompiled manifest');

  const functions = new Map();
  const bases = new Set();
  const ranges = [];
  for (const fn of manifest.functions) {
    if (!fn || typeof fn.guestAddress !== 'string' ||
        !/^0x[0-9a-f]+$/i.test(fn.guestAddress) ||
        !Number.isSafeInteger(fn.offset) || fn.offset < dataStart ||
        !Number.isSafeInteger(fn.length) || fn.length <= 0 ||
        !Number.isSafeInteger(fn.memoryBase) || fn.memoryBase < MEMORY_PAGE_SIZE ||
        fn.memoryBase % MEMORY_PAGE_SIZE !== 0 ||
        fn.memoryBase + MEMORY_PAGE_SIZE > 0x100000000 ||
        fn.offset + fn.length > bytes.length)
      throw new Error('invalid precompiled function entry');
    const address = BigInt(fn.guestAddress);
    if (functions.has(address) || bases.has(fn.memoryBase))
      throw new Error('duplicate precompiled address or memory base');
    const end = fn.offset + fn.length;
    ranges.push([fn.offset, end]);
    const wasm = bytes.subarray(fn.offset, end);
    if (!WebAssembly.validate(wasm))
      throw new Error(`invalid WebAssembly module at ${fn.guestAddress}`);
  functions.set(address, {
    bytes: wasm, memoryBase: fn.memoryBase, name: fn.name ?? '', linkAddress: address,
  });
    bases.add(fn.memoryBase);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let index = 1; index < ranges.length; index++)
    if (ranges[index][0] < ranges[index - 1][1])
      throw new Error('overlapping precompiled modules');
  return { manifest, functions };
}

export async function verifyPrecompiledBundle(input, expectedHash, binaryHash,
  toolchainVersion = TOOLCHAIN_VERSION) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (await sha256(bytes) !== expectedHash) throw new Error('precompiled bundle hash mismatch');
  const bundle = parsePrecompiledBundle(bytes);
  if (bundle.manifest.binaryHash !== binaryHash)
    throw new Error('precompiled bundle binary hash mismatch');
  if (bundle.manifest.toolchainVersion !== toolchainVersion)
    throw new Error('precompiled bundle toolchain version mismatch');
  return bundle;
}

async function readResponse(response, onProgress) {
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress(bytes.length, Number(response.headers.get('content-length')) || null, true);
    return bytes;
  }
  const total = Number(response.headers.get('content-length')) || null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.length;
    onProgress(length, total);
  }
  onProgress(length, total, true);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function loadPrecompiledBundle(spec: any, binaryHash: string,
  onProgress: (loaded: number, total: number | null, done?: boolean) => void = () => {},
  onWarning: (warning: string) => void = () => {}, services: any = {}) {
  if (spec === null || spec === undefined) return null;
  if (typeof spec.url !== 'string' || !spec.url ||
      typeof spec.hash !== 'string' || !/^[0-9a-f]{64}$/.test(spec.hash)) {
    onWarning('invalid precached URL or hash');
    return null;
  }
  // A precache spec may instead point at a byte range inside a .disk file.
  const ranged = spec.offset !== undefined || spec.length !== undefined;
  if (ranged && (!Number.isSafeInteger(spec.offset) || spec.offset < 0 ||
      !Number.isSafeInteger(spec.length) || spec.length < 0)) {
    onWarning('invalid precached range');
    return null;
  }
  const cacheKey = ranged ? `${spec.url}@${spec.offset}+${spec.length}` : spec.url;

  let storage = services.cache === false ? null : services.storage;
  try {
    if (services.cache !== false && !storage) {
      try {
        const database = await openDatabase();
        storage = {
          get: (url) => transact(database, 'readonly', (store) => store.get(url)),
          put: (record) => transact(database, 'readwrite', (store) => store.put(record)),
          delete: (url) => transact(database, 'readwrite', (store) => store.delete(url)),
          close: () => database.close(),
        };
      } catch (error) {
        onWarning(`precompiled cache storage unavailable: ${error.message}`);
      }
    }
    if (storage) {
      try {
        const cached = await storage.get(cacheKey);
        if (cached) {
          if (cached.hash === spec.hash && cached.binaryHash === binaryHash &&
              cached.toolchainVersion === TOOLCHAIN_VERSION) {
            try {
              return await verifyPrecompiledBundle(cached.bytes, spec.hash, binaryHash);
            } catch {
              await storage.delete(cacheKey);
            }
          } else {
            await storage.delete(cacheKey);
          }
        }
      } catch (error) {
        onWarning(`precompiled cache read failed: ${error.message}`);
        storage.close?.();
        storage = null;
      }
    }

    const fetcher = services.fetcher ?? globalThis.fetch;
    if (typeof fetcher !== 'function') throw new Error('fetch is unavailable');
    const response = ranged
      ? await fetcher(spec.url, { headers: { Range: `bytes=${spec.offset}-${spec.offset + spec.length - 1}` } })
      : await fetcher(spec.url);
    if (!response.ok) throw new Error(`${spec.url}: HTTP ${response.status}`);
    let bytes = await readResponse(response, onProgress);
    if (ranged && response.status === 200) {
      // Server ignored the Range header: slice the bundle out of the body.
      bytes = bytes.subarray(spec.offset, spec.offset + spec.length);
    }
    const bundle = await verifyPrecompiledBundle(bytes, spec.hash, binaryHash);
    if (storage) {
      try {
        await storage.put({
          url: cacheKey,
          hash: spec.hash,
          binaryHash,
          toolchainVersion: TOOLCHAIN_VERSION,
          bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
      } catch (error) {
        onWarning(`precompiled cache write failed: ${error.message}`);
      }
    }
    return bundle;
  } catch (error) {
    onWarning(`precompiled bundle unavailable: ${error.message}`);
    return null;
  } finally {
    storage?.close?.();
  }
}

export function precompiledFunction(bundle, address) {
  return bundle?.functions.get(BigInt(address)) ?? null;
}

export async function clearPrecompiledCache() {
  const database = await openDatabase();
  try {
    await transact(database, 'readwrite', (store) => store.clear());
  } finally {
    database.close();
  }
}
