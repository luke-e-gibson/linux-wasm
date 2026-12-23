const DIRECTORIES = [
  '/bin', '/dev', '/etc', '/home', '/mnt', '/opt', '/proc', '/proc/self',
  '/root', '/run', '/sbin', '/sys', '/tmp', '/usr', '/usr/bin', '/usr/local',
  '/usr/local/bin', '/usr/local/sbin', '/usr/sbin', '/var', '/var/log',
  '/var/run', '/var/tmp',
];
export const MAX_LAZY_FILE_SIZE = 64 << 20;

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

export function normalizePath(path, cwd = '/') {
  const parts = path.startsWith('/') ? [] : cwd.split('/').filter(Boolean);
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export class VirtualFilesystem {
  constructor(applets = [], diskManifest = null) {
    this.nodes = new Map();
    this.nextInode = 1;
    this.addDirectory('/');
    for (const path of DIRECTORIES) this.addDirectory(path);
    this.addFile('/bin/busybox', new Uint8Array(), 0o755);
    this.addSymlink('/usr/bin/busybox', '/bin/busybox');
    for (const applet of applets) {
      if (!applet || applet.includes('/') || applet === '.' || applet === '..' || applet === 'busybox') continue;
      this.addSymlink(`/bin/${applet}`, '/bin/busybox');
      this.addSymlink(`/usr/bin/${applet}`, '/bin/busybox');
    }
    this.addFile('/etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n');
    this.addFile('/etc/group', 'root:x:0:\n');
    this.addFile('/etc/hostname', 'linux-wasm\n');
    this.addDevice('/dev/null', 'null');
    this.addDevice('/dev/zero', 'zero');
    this.addSymlink('/proc/self/exe', '/bin/busybox');
    this.addManifestFiles(diskManifest);
  }

  addManifestFiles(manifest) {
    if (manifest === null || manifest === undefined) return;
    if (manifest.type !== 'overlay' || !manifest.files ||
        typeof manifest.files !== 'object' || Array.isArray(manifest.files))
      throw new Error('disk manifest must be an overlay with a files object');
    for (const [relativePath, entry] of Object.entries(manifest.files)) {
      const parts = relativePath.split('/');
      if (!relativePath || relativePath.startsWith('/') ||
          relativePath.includes('\0') ||
          parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')))
        throw new Error(`invalid disk manifest path: ${relativePath}`);
      if (!entry || entry.type !== 'file' || !Number.isInteger(entry.mode) ||
          entry.mode < 0 || entry.mode > 0o7777 ||
          entry.contents?.type !== 'fetch' || typeof entry.contents.url !== 'string' ||
          !entry.contents.url.startsWith('/') || entry.contents.url.startsWith('//') ||
          entry.contents.url.includes('\\') || entry.contents.url.includes('\0'))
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

  snapshot() {
    return { nextInode: this.nextInode, nodes: new Map(this.nodes) };
  }

  restore(snapshot) {
    this.nextInode = snapshot.nextInode;
    this.nodes = new Map(snapshot.nodes);
  }

  addDirectory(path, mode = 0o755) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'directory',
      mode: 0o40000 | mode,
      data: null,
      ...currentTimestamps(),
    });
  }

  addFile(path, contents, mode = 0o644) {
    const normalized = normalizePath(path);
    const data = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'file',
      mode: 0o100000 | mode,
      data: data.slice(),
      lazyURL: null,
      loaded: true,
      ...currentTimestamps(),
    });
  }

  addLazyFile(path, url, mode = 0o644) {
    const normalized = normalizePath(path);
    this.nodes.set(normalized, {
      ino: this.nextInode++,
      type: 'file',
      mode: 0o100000 | mode,
      data: null,
      lazyURL: url,
      loaded: false,
      ...currentTimestamps(),
    });
  }

  addDevice(path, device) {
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

  addSymlink(path, target) {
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
