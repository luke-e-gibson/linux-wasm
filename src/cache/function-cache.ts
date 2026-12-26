const DATABASE = 'linux-wasm';
const STORE = 'compiled-functions';
const VERSION = 1;
export const TOOLCHAIN_VERSION = 'remill-22.1.8-66c488c9911f-irc-v2';
const CACHE_FORMAT = 'wasm-v3';

type CachedFunction = { key: string; bytes: ArrayBuffer; createdAt: number };

function openDatabase(): Promise<IDBDatabase> {
  if (!globalThis.indexedDB) throw new Error('IndexedDB is unavailable');
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE))
        request.result.createObjectStore(STORE, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open function cache'));
  });
}

function transact<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    let result;
    const request = operation(transaction.objectStore(STORE));
    if (request) {
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error ?? new Error('Function cache request failed'));
    }
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error ?? new Error('Function cache transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Function cache transaction aborted'));
  });
}

export async function binaryFingerprint(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function functionCacheKey(fingerprint, pc, base) {
  return `${CACHE_FORMAT}:${TOOLCHAIN_VERSION}:${fingerprint}:${pc.toString(16)}:${base.toString(16)}`;
}

export async function openFunctionCache() {
  const database = await openDatabase();
  return {
    async get(key) {
      const record = await transact<CachedFunction | undefined>(
        database, 'readonly', (store) => store.get(key));
      if (!record) return null;
      const bytes = new Uint8Array(record.bytes);
      if (!WebAssembly.validate(bytes)) {
        await transact<undefined>(database, 'readwrite', (store) => store.delete(key));
        throw new Error(`discarded invalid cached module ${key}`);
      }
      return bytes;
    },
    async put(key, bytes) {
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await transact<IDBValidKey>(database, 'readwrite', (store) =>
        store.put({ key, bytes: data, createdAt: Date.now() }));
    },
    async clear() {
      await transact<undefined>(database, 'readwrite', (store) => store.clear());
    },
    close() {
      database.close();
    },
  };
}

export async function clearFunctionCache() {
  const cache = await openFunctionCache();
  try {
    await cache.clear();
  } finally {
    cache.close();
  }
}
