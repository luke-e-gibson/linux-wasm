import { LinuxWasmError, posixError } from "./errors.ts";
import type { SharedFilesystemStore } from "./filesystem-store.ts";
import { normalizePath, VirtualFilesystem } from "./runtime/filesystem.ts";
import type { FsEventName } from "./runtime/fs-events.ts";

const encoder = new TextEncoder();

export type MemoryFileStat = {
  type: "file" | "directory";
  size: number;
  mode: number;
  mtimeMs: number;
};

export type MemoryMountEvent = {
  event: FsEventName;
  localPath: string;
};

export type MemoryMountBinding = {
  store: SharedFilesystemStore;
  mountPoint: string;
  emit: (events: MemoryMountEvent[]) => void;
};

function normalizeLocalPath(path: string): string {
  if (typeof path !== "string" || !path || path.includes("\0") || !path.startsWith("/")) {
    throw posixError(22, `invalid path: ${String(path)}`);
  }
  return normalizePath(path);
}

function joinGuestPath(prefix: string, localPath: string): string {
  if (localPath === "/") return prefix || "/";
  return prefix ? `${prefix}${localPath}` : localPath;
}

function splitGuestPath(prefix: string, guestPath: string): string {
  if (!prefix) return guestPath;
  if (guestPath === prefix) return "/";
  return guestPath.slice(prefix.length);
}

function parentLocalPath(path: string): string | null {
  if (path === "/") return null;
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function touch(node: any) {
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  const nanoseconds = (now - seconds * 1000) * 1_000_000;
  node.atimeSec = seconds;
  node.atimeNsec = nanoseconds;
  node.mtimeSec = seconds;
  node.mtimeNsec = nanoseconds;
  node.ctimeSec = seconds;
  node.ctimeNsec = nanoseconds;
}

function toBytes(contents: string | Uint8Array): Uint8Array {
  if (typeof contents === "string") return encoder.encode(contents);
  const value: any = contents;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value).slice();
  throw new TypeError("contents must be a string or Uint8Array");
}

/**
 * Standalone in-memory filesystem. While unmounted, paths are local to the
 * filesystem with `/` as its root. Once mounted on a Runtime, mutations are
 * routed through the runtime's shared filesystem snapshot and emit events at
 * the corresponding guest-absolute paths.
 */
export class MemoryFileSystem {
  readonly name: string;
  private local = new VirtualFilesystem(null, { empty: true });
  private binding: MemoryMountBinding | null = null;

  constructor(options?: { name?: string }) {
    this.name = typeof options?.name === "string" && options.name
      ? options.name : "memory";
  }

  /** @internal */
  _isMounted(): boolean {
    return this.binding !== null;
  }

  /** @internal */
  _attach(binding: MemoryMountBinding) {
    if (this.binding) {
      throw new LinuxWasmError(
        "ERR_FILESYSTEM_IN_USE",
        "this MemoryFileSystem is already mounted",
      );
    }
    this.binding = binding;
  }

  /** @internal */
  _detach() {
    this.binding = null;
  }

  /** @internal */
  _localFilesystem(): VirtualFilesystem {
    return this.local;
  }

  /** @internal */
  _replaceLocalFilesystem(filesystem: VirtualFilesystem) {
    this.local = filesystem;
  }

  private async operation<T>(
    write: boolean,
    callback: (
      vfs: VirtualFilesystem,
      prefix: string,
      record: (event: FsEventName, localPath: string) => void,
    ) => T,
  ): Promise<T> {
    const binding = this.binding;
    if (!binding) {
      return callback(this.local, "", () => {});
    }
    const events: MemoryMountEvent[] = [];
    const record = (event: FsEventName, localPath: string) => {
      events.push({ event, localPath });
    };
    const result = write
      ? binding.store.transact((vfs) => callback(vfs, binding.mountPoint, record))
      : binding.store.view((vfs) => callback(vfs, binding.mountPoint, record));
    if (events.length > 0) binding.emit(events);
    return result;
  }

  async readFile(path: string): Promise<Uint8Array> {
    const localPath = normalizeLocalPath(path);
    return this.operation(false, (vfs, prefix) => {
      const node = vfs.nodes.get(joinGuestPath(prefix, localPath));
      if (!node) throw posixError(2, `no such file or directory: ${path}`);
      if (node.type === "directory") throw posixError(21, `is a directory: ${path}`);
      if (node.type !== "file") throw posixError(1, `not a regular file: ${path}`);
      return node.data ? node.data.slice() : new Uint8Array();
    });
  }

  async writeFile(
    path: string,
    contents: string | Uint8Array,
    options?: { mode?: number },
  ): Promise<void> {
    const localPath = normalizeLocalPath(path);
    const bytes = toBytes(contents);
    await this.operation(true, (vfs, prefix, record) => {
      if (localPath === "/") throw posixError(21, "is a directory: /");
      const parentLocal = parentLocalPath(localPath);
      if (parentLocal === null) throw posixError(22, "invalid path");
      const parent = vfs.nodes.get(joinGuestPath(prefix, parentLocal));
      if (!parent) throw posixError(2, `no such file or directory: ${path}`);
      if (parent.type !== "directory") throw posixError(20, `not a directory: ${path}`);
      const guestPath = joinGuestPath(prefix, localPath);
      const existing = vfs.nodes.get(guestPath);
      if (existing) {
        if (existing.type === "directory") throw posixError(21, `is a directory: ${path}`);
        if (existing.type !== "file") throw posixError(1, `not a regular file: ${path}`);
        existing.data = bytes.slice();
        existing.size = bytes.length;
        existing.loaded = true;
        existing.lazyURL = null;
        existing.disk = null;
        existing.precompiledBases = [];
        touch(existing);
        record("file-changed", localPath);
        return;
      }
      const mode = (options?.mode ?? 0o644) & 0o7777;
      vfs.addFile(guestPath, bytes, mode);
      record("file-added", localPath);
    });
  }

  async mkdir(
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ): Promise<void> {
    const localPath = normalizeLocalPath(path);
    const recursive = Boolean(options?.recursive);
    const mode = (options?.mode ?? 0o755) & 0o7777;
    await this.operation(true, (vfs, prefix, record) => {
      if (localPath === "/") throw posixError(17, "file exists: /");
      const parentLocal = parentLocalPath(localPath)!;
      if (!recursive) {
        const parent = vfs.nodes.get(joinGuestPath(prefix, parentLocal));
        if (!parent) throw posixError(2, `no such file or directory: ${path}`);
        if (parent.type !== "directory") throw posixError(20, `not a directory: ${path}`);
        const guestPath = joinGuestPath(prefix, localPath);
        if (vfs.nodes.has(guestPath)) throw posixError(17, `file exists: ${path}`);
        vfs.addDirectory(guestPath, mode);
        record("directory-added", localPath);
        return;
      }
      let current = "";
      for (const segment of localPath.split("/").filter(Boolean)) {
        const parent = current || "/";
        current = `${current}/${segment}`;
        const guestPath = joinGuestPath(prefix, current);
        const existing = vfs.nodes.get(guestPath);
        if (existing) {
          if (existing.type !== "directory") {
            if (current === localPath) throw posixError(17, `file exists: ${path}`);
            throw posixError(20, `not a directory: ${current}`);
          }
          continue;
        }
        const parentNode = vfs.nodes.get(joinGuestPath(prefix, parent));
        if (!parentNode) throw posixError(2, `no such file or directory: ${path}`);
        if (parentNode.type !== "directory") {
          throw posixError(20, `not a directory: ${parent}`);
        }
        vfs.addDirectory(guestPath, current === localPath ? mode : 0o755);
        record("directory-added", current);
      }
    });
  }

  async readdir(path: string): Promise<string[]> {
    const localPath = normalizeLocalPath(path);
    return this.operation(false, (vfs, prefix) => {
      const guestPath = joinGuestPath(prefix, localPath);
      const node = vfs.nodes.get(guestPath);
      if (!node) throw posixError(2, `no such file or directory: ${path}`);
      if (node.type !== "directory") throw posixError(20, `not a directory: ${path}`);
      return vfs.children(guestPath).map((entry) => entry.name);
    });
  }

  async stat(path: string): Promise<MemoryFileStat> {
    const localPath = normalizeLocalPath(path);
    return this.operation(false, (vfs, prefix) => {
      const node: any = vfs.nodes.get(joinGuestPath(prefix, localPath));
      if (!node) throw posixError(2, `no such file or directory: ${path}`);
      if (node.type !== "file" && node.type !== "directory") {
        throw posixError(1, `not a regular file or directory: ${path}`);
      }
      return {
        type: node.type,
        size: node.type === "file" ? (node.data?.length ?? node.size ?? 0) : 0,
        mode: node.mode & 0o7777,
        mtimeMs: (node.mtimeSec ?? 0) * 1000 + Math.floor((node.mtimeNsec ?? 0) / 1_000_000),
      };
    });
  }

  async exists(path: string): Promise<boolean> {
    const localPath = normalizeLocalPath(path);
    return this.operation(false, (vfs, prefix) => {
      return vfs.nodes.has(joinGuestPath(prefix, localPath));
    });
  }

  async remove(path: string, options?: { recursive?: boolean }): Promise<void> {
    const localPath = normalizeLocalPath(path);
    const recursive = Boolean(options?.recursive);
    await this.operation(true, (vfs, prefix, record) => {
      if (localPath === "/") throw posixError(22, "cannot remove root");
      const guestPath = joinGuestPath(prefix, localPath);
      const node = vfs.nodes.get(guestPath);
      if (!node) throw posixError(2, `no such file or directory: ${path}`);
      if (node.type !== "directory") {
        vfs.nodes.delete(guestPath);
        record("file-removed", localPath);
        return;
      }
      const childPrefix = `${guestPath}/`;
      const descendants = [...vfs.nodes.keys()].filter((key) => key.startsWith(childPrefix));
      if (descendants.length > 0 && !recursive) {
        throw posixError(39, `directory not empty: ${path}`);
      }
      if (recursive && descendants.length > 0) {
        descendants.sort((a, b) => {
          const depth = b.split("/").length - a.split("/").length;
          return depth !== 0 ? depth : b.length - a.length;
        });
        for (const childPath of descendants) {
          const child = vfs.nodes.get(childPath);
          if (!child) continue;
          vfs.nodes.delete(childPath);
          record(
            child.type === "directory" ? "directory-removed" : "file-removed",
            splitGuestPath(prefix, childPath),
          );
        }
      }
      vfs.nodes.delete(guestPath);
      record("directory-removed", localPath);
    });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const oldLocal = normalizeLocalPath(oldPath);
    const newLocal = normalizeLocalPath(newPath);
    await this.operation(true, (vfs, prefix, record) => {
      if (oldLocal === "/" || newLocal === "/") {
        throw posixError(22, "cannot rename root");
      }
      const oldGuest = joinGuestPath(prefix, oldLocal);
      const newGuest = joinGuestPath(prefix, newLocal);
      const source = vfs.nodes.get(oldGuest);
      if (!source) throw posixError(2, `no such file or directory: ${oldPath}`);
      if (oldLocal === newLocal) return;
      if (newLocal.startsWith(`${oldLocal}/`)) {
        throw posixError(22, "cannot move a directory into its own subtree");
      }
      const parentLocal = parentLocalPath(newLocal)!;
      const parent = vfs.nodes.get(joinGuestPath(prefix, parentLocal));
      if (!parent) throw posixError(2, `no such file or directory: ${newPath}`);
      if (parent.type !== "directory") throw posixError(20, `not a directory: ${newPath}`);
      const destination = vfs.nodes.get(newGuest);
      if (destination) {
        if (source.type === "directory") {
          if (destination.type !== "directory") throw posixError(20);
          const hasChildren = [...vfs.nodes.keys()].some((key) => key.startsWith(`${newGuest}/`));
          if (hasChildren) throw posixError(39, `directory not empty: ${newPath}`);
        } else if (destination.type === "directory") {
          throw posixError(21, `is a directory: ${newPath}`);
        }
        vfs.nodes.delete(newGuest);
      }
      const descendants = source.type === "directory"
        ? [...vfs.nodes.entries()].filter(([key]) => key.startsWith(`${oldGuest}/`))
        : [];
      vfs.nodes.delete(oldGuest);
      for (const [key] of descendants) vfs.nodes.delete(key);
      vfs.nodes.set(newGuest, source);
      for (const [key, node] of descendants) {
        vfs.nodes.set(`${newGuest}${key.slice(oldGuest.length)}`, node);
      }
      record(
        source.type === "directory" ? "directory-removed" : "file-removed",
        oldLocal,
      );
      record(
        source.type === "directory" ? "directory-added" : "file-added",
        newLocal,
      );
    });
  }
}
