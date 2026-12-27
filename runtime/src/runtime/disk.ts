// Streaming `.disk` reader.
//
// A .disk file starts with a small header followed by a JSON index of
// everything the disk contains (paths, types, modes, symlink targets, and
// for files the byte ranges of their chunks, plus any precached bundle).
// File/preache bytes follow the index. The runtime fetches only the index
// up front, then selectively range-requests the chunks of files it actually
// opens or executes -- it never downloads the whole .disk.

export const DISK_MAGIC = 'LWDSK001';
export const DISK_HEADER_SIZE = 16; // magic(8) + version u32 + manifest length u32

export type DiskChunk = { offset: number; length: number; sha256?: string };
export type DiskPrecache = { offset: number; length: number; hash: string };
export type DiskFileEntry = {
  type: 'file';
  mode: number;
  size: number;
  mtime?: number;
  sha256?: string;
  chunks: DiskChunk[];
  precached?: DiskPrecache;
};
export type DiskEntry =
  | DiskFileEntry
  | { type: 'directory'; mode: number; mtime?: number }
  | { type: 'symlink'; mode?: number; target: string };

export type DiskIndex = {
  type: 'disk';
  format: 1;
  source: string;
  chunkSize: number;
  entries: Record<string, DiskEntry>;
};

type Fetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<any>;

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isDiskIndex(value: unknown): value is DiskIndex {
  return isRecord(value) && value.type === 'disk' && isRecord(value.entries);
}

function isSafeRange(value: any): boolean {
  return Number.isSafeInteger(value?.offset) && value.offset >= 0 &&
    Number.isSafeInteger(value?.length) && value.length >= 0;
}

/** Fetch one byte range, tolerating servers that ignore Range (200). */
export async function fetchDiskRange(source: string, offset: number, length: number,
  fetcher: Fetcher = globalThis.fetch.bind(globalThis)): Promise<Uint8Array> {
  const response = await fetcher(source, length
    ? { headers: { Range: `bytes=${offset}-${offset + length - 1}` } }
    : undefined);
  if (!response || (response.status !== 200 && response.status !== 206)) {
    throw new Error(`${source}: HTTP ${response?.status ?? 'no response'}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  if (response.status === 206) {
    if (body.length !== length) {
      throw new Error(`${source}: range ${offset}+${length} returned ${body.length} byte(s)`);
    }
    return body;
  }
  // Server ignored the Range header and sent the whole file: slice it out.
  if (body.length < offset + length) {
    throw new Error(`${source}: range ${offset}+${length} beyond ${body.length}-byte response`);
  }
  return body.subarray(offset, offset + length);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function validateEntry(path: string, entry: any): DiskEntry {
  if (!isRecord(entry)) throw new Error(`disk entry ${path}: not an object`);
  if (entry.type === 'directory') {
    return { type: 'directory', mode: entry.mode ?? 0o755, mtime: entry.mtime };
  }
  if (entry.type === 'symlink') {
    if (typeof entry.target !== 'string' || !entry.target) {
      throw new Error(`disk entry ${path}: symlink without a target`);
    }
    return { type: 'symlink', mode: entry.mode ?? 0o777, target: entry.target };
  }
  if (entry.type === 'file') {
    if (!Array.isArray(entry.chunks) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`disk entry ${path}: file without chunks/size`);
    }
    let total = 0;
    for (const chunk of entry.chunks) {
      if (!isSafeRange(chunk)) throw new Error(`disk entry ${path}: invalid chunk range`);
      total += chunk.length;
    }
    if (total !== entry.size) {
      throw new Error(`disk entry ${path}: chunks add up to ${total}, expected ${entry.size}`);
    }
    const result: DiskFileEntry = {
      type: 'file', mode: entry.mode ?? 0o644, size: entry.size,
      mtime: entry.mtime, sha256: entry.sha256, chunks: entry.chunks,
    };
    if (entry.precached !== undefined) {
      if (!isSafeRange(entry.precached) || !/^[0-9a-f]{64}$/.test(entry.precached.hash ?? '')) {
        throw new Error(`disk entry ${path}: invalid precached bundle range`);
      }
      result.precached = {
        offset: entry.precached.offset, length: entry.precached.length, hash: entry.precached.hash,
      };
    }
    return result;
  }
  throw new Error(`disk entry ${path}: unsupported type ${JSON.stringify(entry.type)}`);
}

/**
 * Fetch only the header + index at the front of a .disk file.
 * `source` is recorded on the returned index so later chunk fetches and
 * filesystem nodes know where their bytes live.
 */
export async function fetchDiskIndex(source: string,
  fetcher: Fetcher = globalThis.fetch.bind(globalThis)): Promise<DiskIndex> {
  const header = await fetchDiskRange(source, 0, DISK_HEADER_SIZE, fetcher);
  const magic = new TextDecoder().decode(header.subarray(0, 8));
  if (magic !== DISK_MAGIC) throw new Error(`${source}: not a .disk file (bad magic)`);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const version = view.getUint32(8, true);
  if (version !== 1) throw new Error(`${source}: unsupported .disk format version ${version}`);
  const manifestLength = view.getUint32(12, true);
  if (!manifestLength) throw new Error(`${source}: .disk index is empty`);

  const manifestBytes = await fetchDiskRange(source, DISK_HEADER_SIZE, manifestLength, fetcher);
  let manifest: any;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch (error) {
    throw new Error(`${source}: invalid .disk index: ${(error as Error).message}`);
  }
  if (!isRecord(manifest) || manifest.format !== 1 || !isRecord(manifest.entries) ||
      !Number.isSafeInteger(manifest.chunkSize) || manifest.chunkSize < 1) {
    throw new Error(`${source}: unsupported .disk index`);
  }
  const entries: Record<string, DiskEntry> = {};
  for (const [path, entry] of Object.entries(manifest.entries)) {
    entries[path] = validateEntry(path, entry);
  }
  return {
    type: 'disk', format: 1, source, chunkSize: manifest.chunkSize, entries,
  };
}

export function diskEntryPath(index: DiskIndex, absolutePath: string): DiskFileEntry | null {
  const entry = index.entries[absolutePath.replace(/^\/+/, '')];
  return entry?.type === 'file' ? entry : null;
}

function normalizeDiskPath(path: string): string[] {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts;
}

/**
 * Resolve a path inside the disk (e.g. "bin/sh") through any symlinks to
 * the file entry it ultimately names (e.g. "bin/busybox").
 */
export function resolveDiskPath(index: DiskIndex, path: string): { path: string; entry: DiskFileEntry } {
  const resolve = (parts: string[], depth: number): { path: string; entry: DiskFileEntry } => {
    if (depth > 40) throw new Error(`${path}: too many symlink levels in ${index.source}`);
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1);
      const rel = prefix.join('/');
      const entry = index.entries[rel];
      if (!entry) throw new Error(`${path}: not found in ${index.source}`);
      if (entry.type === 'symlink') {
        const parent = prefix.slice(0, -1);
        const target = entry.target.startsWith('/')
          ? normalizeDiskPath(entry.target)
          : normalizeDiskPath([...parent, ...entry.target.split('/')].join('/'));
        return resolve([...target, ...parts.slice(i + 1)], depth + 1);
      }
      if (i < parts.length - 1) {
        if (entry.type !== 'directory')
          throw new Error(`${path}: not found in ${index.source}`);
        continue;
      }
      if (entry.type === 'directory') throw new Error(`${path}: is a directory in ${index.source}`);
      return { path: rel, entry };
    }
    throw new Error(`${path}: not found in ${index.source}`);
  };
  return resolve(normalizeDiskPath(path), 0);
}

/** Assemble a file from its chunks, fetching each chunk range in order. */
export async function readDiskFile(index: DiskIndex, absolutePath: string,
  fetcher: Fetcher = globalThis.fetch.bind(globalThis)): Promise<Uint8Array> {
  const { entry } = resolveDiskPath(index, absolutePath);
  const bytes = new Uint8Array(entry.size);
  let offset = 0;
  for (const chunk of entry.chunks) {
    const data = await fetchDiskRange(index.source, chunk.offset, chunk.length, fetcher);
    if (chunk.sha256 && await sha256Hex(data) !== chunk.sha256) {
      throw new Error(`${absolutePath}: chunk at ${chunk.offset} failed its SHA-256 check`);
    }
    bytes.set(data, offset);
    offset += data.length;
  }
  if (entry.sha256 && await sha256Hex(bytes) !== entry.sha256) {
    throw new Error(`${absolutePath}: SHA-256 check failed`);
  }
  return bytes;
}

