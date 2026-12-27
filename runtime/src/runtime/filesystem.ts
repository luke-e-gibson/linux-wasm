import { isDiskIndex, type DiskFileEntry as DiskImageFileEntry, type DiskIndex } from './disk.ts';

const DIRECTORIES = [
  '/bin', '/dev', '/etc', '/home', '/mnt', '/opt', '/proc', '/proc/self',
  '/root', '/run', '/sbin', '/sys', '/tmp', '/usr', '/usr/bin', '/usr/local',
  '/usr/local/bin', '/usr/local/sbin', '/usr/sbin', '/var', '/var/log',
  '/var/run', '/var/tmp',
];
export const MAX_LAZY_FILE_SIZE = 160 << 20;

type Timestamps = {
  atimeSec: number;
  atimeNsec: number;
  mtimeSec: number;
  mtimeNsec: number;
  ctimeSec: number;
  ctimeNsec: number;
};

type DirectoryNode = Timestamps & {
  ino: number;
  type: 'directory';
  mode: number;
  data: null;
  readonly?: boolean;
};

type FileNode = Timestamps & {
  ino: number;
  type: 'file';
  mode: number;
  data: Uint8Array | null;
  lazyURL: string | null;
  // Bytes live in a .disk file: fetched chunk-by-chunk only on first use.
  disk?: {
    source: string;
    chunks: Array<{ offset: number; length: number; sha256?: string }>;
    precached?: { offset: number; length: number; hash: string };
  } | null;
  size?: number;
  loaded: boolean;
  readonly?: boolean;
  precompiledBases?: Array<[string, number]>;
};

export function isLazyFile(node: FileNode): boolean {
  return Boolean(node.lazyURL || node.disk);
}

type DeviceNode = Timestamps & {
  ino: number;
  type: 'device';
  device: 'null' | 'zero';
  mode: number;
  data: null;
  readonly?: boolean;
};

type SymlinkNode = Timestamps & {
  ino: number;
  type: 'symlink';
  target: string;
  mode: number;
  data: Uint8Array;
  readonly?: boolean;
};

export type FilesystemNode = DirectoryNode | FileNode | DeviceNode | SymlinkNode;
export type FilesystemSnapshot = {
  nextInode: number;
  nodes: Map<string, FilesystemNode>;
  mountPoints?: Set<string>;
};

type DiskFileEntry = {
  type: 'file';
  mode: number;
  contents: { type: 'fetch'; url: string };
};

type DiskManifest = {
  type: 'overlay';
  files: Record<string, DiskFileEntry>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDiskManifest(value: unknown): value is DiskManifest {
  return isRecord(value) && value.type === 'overlay' && isRecord(value.files);
}

function isDiskFileEntry(value: unknown): value is DiskFileEntry {
  if (!isRecord(value) || value.type !== 'file' ||
      !Number.isInteger(value.mode) || (value.mode as number) < 0 ||
      (value.mode as number) > 0o7777 || !isRecord(value.contents) ||
      value.contents.type !== 'fetch' || typeof value.contents.url !== 'string')
    return false;
  const url = value.contents.url;
  return url.startsWith('/') && !url.startsWith('//') &&
    !url.includes('\\') && !url.includes('\0');
}

function currentTimestamps() {
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  const nanoseconds = (now - seconds * 1000) * 1000000;
  return {
    atimeSec: seconds, atimeNsec: nanoseconds,
    mtimeSec: seconds, mtimeNsec: nanoseconds,
    ctimeSec: seconds, ctimeNsec: nanoseconds,
  };
}

export function normalizePath(path: string, cwd = '/') {
  const parts = path.startsWith('/') ? [] : cwd.split('/').filter(Boolean);
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export class VirtualFilesystem {
  nodes = new Map<string, FilesystemNode>();
  nextInode = 1;
  mountPoints = new Set<string>();

  constructor(diskManifest: unknown = null, options: { empty?: boolean } = {}) {
    if (options.empty) {
      this.addDirectory('/');
      return;
    }
    this.addDirectory('/');
    for (const path of DIRECTORIES) this.addDirectory(path);
    this.addFile('/etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n');
    this.addFile('/etc/group', 'root:x:0:\n');
    this.addFile('/etc/hostname', 'linux-wasm\n');
    this.addDevice('/dev/null', 'null');
    this.addDevice('/dev/zero', 'zero');
    if (isDiskIndex(diskManifest)) this.addDiskFiles(diskManifest);
    else this.addManifestFiles(diskManifest);
  }

  addManifestFiles(manifest: unknown) {
    if (manifest === null || manifest === undefined) return;
    if (!isDiskManifest(manifest))
      throw new Error('disk manifest must be an overlay with a files object');
    for (const [relativePath, entry] of Object.entries(manifest.files)) {
      const parts = relativePath.split('/');
      if (!relativePath || relativePath.startsWith('/') ||
          relativePath.includes('\0') ||
          parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')))
        throw new Error(`invalid disk manifest path: ${relativePath}`);
      if (!isDiskFileEntry(entry))
        throw new Error(`invalid disk manifest file: ${relativePath}`);
      const path = `/${relativePath}`;
      if (this.nodes.get(path)?.type === 'directory')
        throw new Error(`disk manifest file conflicts with a directory: ${path}`);
      const directories = parts.slice(0, -1);
      let directory = '';
      for (const part of directories) {
        directory += `/${part}`;
        const existing = this.nodes.get(directory);
        if (existing && existing.type !== 'directory')
          throw new Error(`disk manifest parent is not a directory: ${directory}`);
        if (!existing) this.addDirectory(directory);
      }
      this.addLazyFile(path, entry.contents.url, entry.mode);
    }
  }

  ensureParentDirectories(parts: string[]) {
    let directory = '';
    for (const part of parts.slice(0, -1)) {
      directory += `/${part}`;
      const existing = this.nodes.get(directory);
      if (existing && existing.type !== 'directory') {
        throw new Error(`disk entry parent is not a directory: ${directory}`);
      }
      if (!existing) this.addDirectory(directory);
    }
  }

  /** Add every entry of a parsed .disk index; file bytes stay on the server. */
  addDiskFiles(index: DiskIndex) {
    if (typeof index.source !== 'string' || !index.source) {
      throw new Error('disk index has no source to fetch chunks from');
    }
    const applyMtime = (path: string, mtime?: number) => {
      if (!mtime) return;
      const node = this.nodes.get(path);
      if (node) node.mtimeSec = mtime;
    };
    for (const relativePath of Object.keys(index.entries).sort()) {
      const entry = index.entries[relativePath];
      const parts = relativePath.split('/');
      if (!relativePath || relativePath.startsWith('/') || relativePath.includes('\0') ||
          parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) {
        throw new Error(`invalid disk path: ${relativePath}`);
      }
      const path = `/${relativePath}`;
      this.ensureParentDirectories(parts);
      if (entry.type === 'directory') {
        const existing = this.nodes.get(path);
        if (existing && existing.type !== 'directory') {
          throw new Error(`disk directory conflicts with a file: ${path}`);
        }
        this.addDirectory(path, entry.mode & 0o7777);
        applyMtime(path, entry.mtime);
      } else if (entry.type === 'symlink') {
        const existing = this.nodes.get(path);
        if (existing?.type === 'directory' &&
            [...this.nodes.keys()].some((key) => key.startsWith(`${path}/`))) {
          throw new Error(`disk symlink conflicts with a directory: ${path}`);
        }
        this.addSymlink(path, entry.target);
      } else {
        if (this.nodes.get(path)?.type === 'directory') {
          throw new Error(`disk file conflicts with a directory: ${path}`);
        }
        this.addDiskFile(path, index.source, entry);
        applyMtime(path, entry.mtime);
      }
    }
  }

  snapshot(): FilesystemSnapshot {
    return {
      nextInode: this.nextInode,
      nodes: new Map(this.nodes),
      mountPoints: new Set(this.mountPoints),
    };
  }

  restore(snapshot: FilesystemSnapshot) {
    this.nextInode = snapshot.nextInode;
    this.nodes = new Map(snapshot.nodes);
    this.mountPoints = new Set(snapshot.mountPoints ?? []);
  }

  /** Return the deepest mount point containing `path`, if any. */
  mountOf(path: string): string | null {
    const normalized = normalizePath(path);
    let found: string | null = null;
    for (const mountPoint of this.mountPoints) {
      if (normalized === mountPoint ||
          (mountPoint !== "/" && normalized.startsWith(`${mountPoint}/`))) {
        if (!found || mountPoint.length > found.length) found = mountPoint;
      }
    }
    return found;
  }

  addDirectory(path: string, mode = 0o755) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'directory',
      mode: 0o40000 | mode,
      data: null,
      ...currentTimestamps(),
    });
  }

  addFile(path: string, contents: string | Uint8Array, mode = 0o644) {
    const normalized = normalizePath(path);
    const data = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'file',
      mode: 0o100000 | mode,
      data: data.slice(),
      lazyURL: null,
      disk: null,
      size: data.length,
      loaded: true,
      ...currentTimestamps(),
    });
  }

  addLazyFile(path: string, url: string, mode = 0o644) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'file',
      mode: 0o100000 | mode,
      data: null,
      lazyURL: url,
      disk: null,
      loaded: false,
      ...currentTimestamps(),
    });
  }

  addDiskFile(path: string, source: string, entry: DiskImageFileEntry) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'file',
      mode: 0o100000 | (entry.mode & 0o7777),
      data: null,
      lazyURL: null,
      disk: { source, chunks: entry.chunks, precached: entry.precached },
      size: entry.size,
      loaded: false,
      ...currentTimestamps(),
    });
  }

  addDevice(path: string, device: 'null' | 'zero') {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'device',
      device,
      mode: 0o20666,
      data: null,
      ...currentTimestamps(),
    });
  }

  addSymlink(path: string, target: string) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'symlink',
      target,
      mode: 0o120777,
      data: new TextEncoder().encode(target),
      ...currentTimestamps(),
    });
  }

  resolve(path, cwd = '/', dirfdPath = null, followFinal = true, depth = 0) {
    if (depth > 40) return null;
    const base = path.startsWith('/') ? '/' : (dirfdPath ?? cwd);
    const normalized = normalizePath(path, base);
    const parts = normalized.split('/').filter(Boolean);
    let current = '/';
    for (let i = 0; i < parts.length; i++) {
      current = current === '/' ? `/${parts[i]}` : `${current}/${parts[i]}`;
      const node = this.nodes.get(current);
      if (!node) return null;
      if (node.type === 'symlink' && (followFinal || i < parts.length - 1)) {
        const parent = current.slice(0, current.lastIndexOf('/')) || '/';
        const target = node.target.startsWith('/')
          ? node.target : normalizePath(node.target, parent);
        const suffix = parts.slice(i + 1).join('/');
        return this.resolve(suffix ? `${target}/${suffix}` : target, '/', null, followFinal, depth + 1);
      }
    }
    return current;
  }

  get(path, cwd = '/', dirfdPath = null, followFinal = true) {
    const resolved = this.resolve(path, cwd, dirfdPath, followFinal);
    return resolved === null ? null : this.nodes.get(resolved);
  }

  getPath(path, cwd = '/', dirfdPath = null, followFinal = true) {
    return this.resolve(path, cwd, dirfdPath, followFinal);
  }

  children(path) {
    const parent = normalizePath(path);
    const prefix = parent === '/' ? '/' : `${parent}/`;
    const result = [];
    for (const [name, node] of this.nodes) {
      if (!name.startsWith(prefix)) continue;
      const child = name.slice(prefix.length);
      if (child && !child.includes('/')) result.push({ name: child, node });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  remove(path, cwd = '/', dirfdPath = null) {
    const resolved = this.resolve(path, cwd, dirfdPath, false);
    if (resolved === null) return -2;
    const node = this.nodes.get(resolved);
    if (node.type === 'directory') return -21;
    this.nodes.delete(resolved);
    return 0;
  }

  makeDirectory(path, cwd = '/', mode = 0o755) {
    const normalized = normalizePath(path, cwd);
    if (this.nodes.has(normalized)) return -17;
    const parent = normalized.slice(0, normalized.lastIndexOf('/')) || '/';
    const parentNode = this.nodes.get(parent);
    if (!parentNode) return -2;
    if (parentNode.type !== 'directory') return -20;
    this.addDirectory(normalized, mode);
    return 0;
  }

  rename(oldPath, newPath, cwd = '/') {
    const source = this.resolve(oldPath, cwd, null, false);
    const destination = normalizePath(newPath, cwd);
    if (source === null) return -2;
    if (this.mountOf(source) !== this.mountOf(destination)) return -18; // -EXDEV
    const parent = destination.slice(0, destination.lastIndexOf('/')) || '/';
    const parentNode = this.nodes.get(parent);
    if (!parentNode) return -2;
    if (parentNode.type !== 'directory') return -20;
    if (this.nodes.has(destination)) this.nodes.delete(destination);
    const node = this.nodes.get(source);
    this.nodes.delete(source);
    this.nodes.set(destination, node);
    if (node.type === 'directory') {
      const prefix = `${source}/`;
      for (const [name, child] of [...this.nodes]) {
        if (name.startsWith(prefix)) {
          this.nodes.delete(name);
          this.nodes.set(`${destination}${name.slice(source.length)}`, child);
        }
      }
    }
    return 0;
  }
}
