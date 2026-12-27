import { LinuxWasmError, posixError } from "./errors.ts";
import { SharedFilesystemStore } from "./filesystem-store.ts";
import {
  MemoryFileSystem,
  type MemoryMountEvent,
} from "./memory-filesystem.ts";
import {
  normalizePath,
  VirtualFilesystem,
  type FilesystemNode,
  type FilesystemSnapshot,
} from "./runtime/filesystem.ts";
import type { FsEventName, FsMutation } from "./runtime/fs-events.ts";

export type { FsEventName } from "./runtime/fs-events.ts";

const FS_EVENT_NAMES: ReadonlySet<string> = new Set<FsEventName>([
  "file-added",
  "file-changed",
  "file-removed",
  "directory-added",
  "directory-removed",
]);

type RuntimeStateView =
  | "created"
  | "initializing"
  | "ready"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

type MountRecord = {
  fileSystem: MemoryFileSystem;
  backup: Map<string, FilesystemNode>;
  createdParents: string[];
};

type Watcher = {
  path: string;
  event: FsEventName;
  listener: (path: string) => void;
  active: boolean;
};

function normalizeGuestPath(path: string): string {
  if (
    typeof path !== "string" ||
    !path ||
    !path.startsWith("/") ||
    path.includes("\0")
  ) {
    throw new LinuxWasmError("ERR_INVALID_PATH", `invalid path: ${String(path)}`);
  }
  return normalizePath(path);
}

function isAtOrBelow(path: string, prefix: string): boolean {
  if (prefix === "/") return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function cloneNode(node: FilesystemNode, ino: number): FilesystemNode {
  const copy: any = { ...node, ino };
  if (copy.data instanceof Uint8Array) copy.data = copy.data.slice();
  if (copy.type === "file" && copy.data === undefined) copy.data = null;
  return copy;
}

function cloneSnapshot(snapshot: FilesystemSnapshot): FilesystemSnapshot {
  const nodes = new Map<string, FilesystemNode>();
  for (const [path, node] of snapshot.nodes) {
    nodes.set(path, cloneNode(node, node.ino));
  }
  return {
    nextInode: snapshot.nextInode,
    nodes,
    mountPoints: new Set(snapshot.mountPoints ?? []),
  };
}

function subtreeOf(
  filesystem: VirtualFilesystem,
  prefix: string,
): Map<string, FilesystemNode> {
  const nodes = new Map<string, FilesystemNode>();
  for (const [path, node] of filesystem.nodes) {
    if (isAtOrBelow(path, prefix)) nodes.set(path, node);
  }
  return nodes;
}

function captureMountedFilesystem(
  filesystem: VirtualFilesystem,
  mountPoint: string,
): VirtualFilesystem {
  const local = new VirtualFilesystem(null, { empty: true });
  local.nodes.clear();
  let maxInode = 0;
  for (const [guestPath, node] of filesystem.nodes) {
    if (!isAtOrBelow(guestPath, mountPoint)) continue;
    const localPath = guestPath === mountPoint
      ? "/"
      : guestPath.slice(mountPoint.length);
    const copied = cloneNode(node, 0);
    local.nodes.set(localPath, copied);
    maxInode = Math.max(maxInode, node.ino);
  }
  // Reassign local inodes so the detached filesystem has a clean namespace.
  let nextInode = 1;
  for (const [path, node] of [...local.nodes.entries()]) {
    const updated: any = { ...node, ino: nextInode++ };
    if (path === "/" && updated.type !== "directory") {
      // A MemoryFileSystem root is always a directory; keep the invariant.
      local.nodes.set("/", {
        ino: nextInode++,
        type: "directory",
        mode: 0o40755,
        data: null,
        atimeSec: updated.atimeSec ?? 0,
        atimeNsec: updated.atimeNsec ?? 0,
        mtimeSec: updated.mtimeSec ?? 0,
        mtimeNsec: updated.mtimeNsec ?? 0,
        ctimeSec: updated.ctimeSec ?? 0,
        ctimeNsec: updated.ctimeNsec ?? 0,
      } as FilesystemNode);
    } else {
      local.nodes.set(path, updated);
    }
  }
  if (!local.nodes.has("/")) {
    local.addDirectory("/");
  }
  local.nextInode = Math.max(nextInode, maxInode + 1);
  return local;
}

export class FilesystemManager {
  readonly MemoryFileSystem = MemoryFileSystem;

  private store: SharedFilesystemStore | null = null;
  private readonly mounts = new Map<string, MountRecord>();
  private readonly watchers: Watcher[] = [];
  private queue: FsMutation[] = [];
  private scheduled = false;
  private disposed = false;
  private readonly getRuntimeState: () => RuntimeStateView;

  constructor(getRuntimeState: () => RuntimeStateView) {
    this.getRuntimeState = getRuntimeState;
  }

  /** @internal */
  _initialize(disk: unknown) {
    if (!this.store) {
      const store = new SharedFilesystemStore();
      const filesystem = new VirtualFilesystem(disk);
      store.initialize(filesystem);
      this.store = store;
      this.disposed = false;
    }
    return this.store;
  }

  /** @internal */
  get _store(): SharedFilesystemStore | null {
    return this.store;
  }

  mount(path: string, fileSystem: MemoryFileSystem): void {
    this.requireReadyForMount();
    const mountPoint = normalizeGuestPath(path);
    if (!(fileSystem instanceof MemoryFileSystem)) {
      throw new LinuxWasmError(
        "ERR_INVALID_MOUNT",
        "only MemoryFileSystem instances can be mounted",
      );
    }
    if (mountPoint === "/" || isAtOrBelow(mountPoint, "/proc")) {
      throw new LinuxWasmError("ERR_INVALID_MOUNT", `cannot mount at ${mountPoint}`);
    }
    if (fileSystem._isMounted()) {
      throw new LinuxWasmError(
        "ERR_FILESYSTEM_IN_USE",
        "this MemoryFileSystem is already mounted",
      );
    }
    for (const existing of this.mounts.keys()) {
      if (isAtOrBelow(mountPoint, existing) || isAtOrBelow(existing, mountPoint)) {
        throw new LinuxWasmError(
          "ERR_INVALID_MOUNT",
          `nested or duplicate mount at ${mountPoint}`,
        );
      }
    }
    const store = this.store;
    if (!store) {
      throw new LinuxWasmError(
        "ERR_RUNTIME_NOT_INITIALIZED",
        "runtime is not initialized",
      );
    }

    const localSnapshot = cloneSnapshot(fileSystem._localFilesystem().snapshot());
    let backup!: Map<string, FilesystemNode>;
    const createdParents: string[] = [];
    store.transact((filesystem) => {
      const existing = filesystem.nodes.get(mountPoint);
      if (existing && existing.type !== "directory") {
        throw new LinuxWasmError(
          "ERR_NOT_DIRECTORY",
          `mount point is not a directory: ${mountPoint}`,
        );
      }
      if (filesystem.mountPoints.has(mountPoint)) {
        throw new LinuxWasmError(
          "ERR_INVALID_MOUNT",
          `already mounted at ${mountPoint}`,
        );
      }
      // Capture the exact pre-mount subtree, including the mount point node if
      // it already existed.
      backup = new Map<string, FilesystemNode>();
      for (const [nodePath, node] of filesystem.nodes) {
        if (isAtOrBelow(nodePath, mountPoint)) {
          backup.set(nodePath, cloneNode(node, node.ino));
        }
      }
      // Ensure parent directories exist, remembering ones we created so
      // unmount can restore the namespace exactly.
      const segments = mountPoint.split("/").filter(Boolean);
      let current = "";
      for (let index = 0; index < segments.length - 1; index++) {
        current = `${current}/${segments[index]}`;
        const node = filesystem.nodes.get(current);
        if (node && node.type !== "directory") {
          throw new LinuxWasmError(
            "ERR_NOT_DIRECTORY",
            `not a directory: ${current}`,
          );
        }
        if (!node) {
          filesystem.addDirectory(current, 0o755);
          createdParents.push(current);
        }
      }
      // Remove the shadowed subtree.
      for (const nodePath of [...filesystem.nodes.keys()]) {
        if (isAtOrBelow(nodePath, mountPoint)) filesystem.nodes.delete(nodePath);
      }
      // Import the mounted filesystem's nodes under the mount point.
      for (const [localPath, localNode] of localSnapshot.nodes) {
        const guestPath = localPath === "/" ? mountPoint : `${mountPoint}${localPath}`;
        const node = cloneNode(localNode, filesystem.nextInode++);
        if (localPath === "/") {
          // Keep the exposed mount root a directory even if the local root
          // metadata came from an empty tree.
          (node as any).type = "directory";
          (node as any).data = null;
          (node as any).mode = 0o40755;
        }
        filesystem.nodes.set(guestPath, node);
      }
      filesystem.mountPoints.add(mountPoint);
    });

    try {
      fileSystem._attach({
        store,
        mountPoint,
        emit: (events: MemoryMountEvent[]) => this.emitLocal(mountPoint, events),
      });
    } catch (error) {
      // Restore the filesystem if attaching somehow fails after committing.
      store.transact((filesystem) => {
        for (const nodePath of [...filesystem.nodes.keys()]) {
          if (isAtOrBelow(nodePath, mountPoint)) filesystem.nodes.delete(nodePath);
        }
        for (const [nodePath, node] of backup) {
          filesystem.nodes.set(nodePath, cloneNode(node, node.ino));
        }
        filesystem.mountPoints.delete(mountPoint);
        for (const parent of [...createdParents].reverse()) {
          const prefix = `${parent}/`;
          if (![...filesystem.nodes.keys()].some((key) => key.startsWith(prefix))) {
            filesystem.nodes.delete(parent);
          }
        }
      });
      throw error;
    }
    this.mounts.set(mountPoint, { fileSystem, backup, createdParents });
  }

  unmount(path: string): void {
    this.requireReadyForMount();
    const mountPoint = normalizeGuestPath(path);
    const record = this.mounts.get(mountPoint);
    if (!record) {
      throw new LinuxWasmError("ERR_NOT_MOUNTED", `nothing mounted at ${mountPoint}`);
    }
    const store = this.store;
    if (!store) {
      throw new LinuxWasmError(
        "ERR_RUNTIME_NOT_INITIALIZED",
        "runtime is not initialized",
      );
    }
    let localFilesystem!: VirtualFilesystem;
    store.transact((filesystem) => {
      localFilesystem = captureMountedFilesystem(filesystem, mountPoint);
      for (const nodePath of [...filesystem.nodes.keys()]) {
        if (isAtOrBelow(nodePath, mountPoint)) filesystem.nodes.delete(nodePath);
      }
      for (const [nodePath, node] of record.backup) {
        filesystem.nodes.set(nodePath, cloneNode(node, node.ino));
        filesystem.nextInode = Math.max(filesystem.nextInode, node.ino + 1);
      }
      for (const parent of [...record.createdParents].reverse()) {
        const hasChildren = [...filesystem.nodes.keys()].some(
          (key) => key.startsWith(`${parent}/`),
        );
        if (!hasChildren) filesystem.nodes.delete(parent);
      }
      filesystem.mountPoints.delete(mountPoint);
    });
    record.fileSystem._replaceLocalFilesystem(localFilesystem);
    record.fileSystem._detach();
    this.mounts.delete(mountPoint);
  }

  on(
    path: string,
    event: FsEventName,
    listener: (path: string) => void,
  ): () => void {
    const state = this.getRuntimeState();
    if (state === "created" || state === "initializing") {
      throw new LinuxWasmError(
        "ERR_RUNTIME_NOT_INITIALIZED",
        "runtime is not initialized",
      );
    }
    if (state === "stopping" || state === "stopped") {
      throw new LinuxWasmError("ERR_RUNTIME_STOPPED", "runtime has stopped");
    }
    if (state === "failed") {
      throw new LinuxWasmError("ERR_RUNTIME_FAILED", "runtime has failed");
    }
    if (typeof event !== "string" || !FS_EVENT_NAMES.has(event)) {
      throw new TypeError(`unknown filesystem event: ${String(event)}`);
    }
    if (typeof listener !== "function") {
      throw new TypeError("filesystem event listener must be a function");
    }
    const watchPath = normalizeGuestPath(path);
    const watcher: Watcher = { path: watchPath, event, listener, active: true };
    this.watchers.push(watcher);
    return () => {
      if (!watcher.active) return;
      watcher.active = false;
      const index = this.watchers.indexOf(watcher);
      if (index >= 0) this.watchers.splice(index, 1);
    };
  }

  /** @internal */
  _emitGuestEvents(events: FsMutation[]) {
    if (this.disposed) return;
    for (const mutation of events) {
      if (
        mutation &&
        typeof mutation.event === "string" &&
        FS_EVENT_NAMES.has(mutation.event) &&
        typeof mutation.path === "string" &&
        mutation.path.startsWith("/")
      ) {
        this.enqueue({ event: mutation.event, path: normalizePath(mutation.path) });
      }
    }
  }

  /** @internal */
  _shutdown() {
    this.disposed = true;
    this.watchers.length = 0;
    this.queue.length = 0;
    const store = this.store;
    if (store) {
      for (const [mountPoint, record] of this.mounts) {
        if (record.fileSystem._isMounted()) {
          try {
            const localFilesystem = store.view((filesystem) =>
              captureMountedFilesystem(filesystem, mountPoint),
            );
            record.fileSystem._replaceLocalFilesystem(localFilesystem);
          } catch {
            // The runtime is shutting down; preserving the live mount is
            // best-effort if the shared snapshot is no longer readable.
          }
          record.fileSystem._detach();
        }
      }
    }
    this.mounts.clear();
  }

  private requireReadyForMount() {
    const state = this.getRuntimeState();
    if (state === "created" || state === "initializing") {
      throw new LinuxWasmError(
        "ERR_RUNTIME_NOT_INITIALIZED",
        "runtime is not initialized",
      );
    }
    if (state === "ready") return;
    if (state === "failed") {
      throw new LinuxWasmError("ERR_RUNTIME_FAILED", "runtime has failed");
    }
    if (state === "stopped" || state === "stopping") {
      throw new LinuxWasmError("ERR_RUNTIME_STOPPED", "runtime has stopped");
    }
    throw new LinuxWasmError(
      "ERR_RUNTIME_ALREADY_STARTED",
      "filesystems must be mounted before runtime.start()",
    );
  }

  private emitLocal(mountPoint: string, events: MemoryMountEvent[]) {
    for (const { event, localPath } of events) {
      const guestPath = localPath === "/" ? mountPoint : `${mountPoint}${localPath}`;
      this.enqueue({ event, path: normalizePath(guestPath) });
    }
  }

  private enqueue(mutation: FsMutation) {
    if (this.disposed) return;
    this.queue.push(mutation);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  private flush() {
    this.scheduled = false;
    while (this.queue.length > 0 && !this.disposed) {
      const mutation = this.queue.shift()!;
      for (const watcher of [...this.watchers]) {
        if (!watcher.active || watcher.event !== mutation.event) continue;
        if (watcher.path !== "/" &&
            mutation.path !== watcher.path &&
            !mutation.path.startsWith(`${watcher.path}/`)) continue;
        try {
          watcher.listener(mutation.path);
        } catch (error) {
          console.error("filesystem event listener failed", error);
        }
      }
    }
  }
}

export { posixError };
