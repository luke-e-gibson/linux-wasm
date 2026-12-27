# linux-wasm Runtime API Specification

**Status:** Implemented v1 (`runtime/` package)  
**Package:** `linux-wasm`  
**Scope:** Browser runtime API for loading a `.disk` image, configuring a virtual
filesystem, linking terminals, and running guest processes.

---

## 1. Overview

The public API centers on a `Runtime` instance that owns one Linux process
namespace backed by a `.disk` image.

The primary usage is:

```ts
import { Runtime, loadDiskImage } from "linux-wasm";
import { Terminal } from "@xterm/xterm";

const term = new Terminal({
  cols: 80,
  rows: 24,
  cursorBlink: true,
});

const disk = await loadDiskImage("public/alpine.disk");
const runtime = new Runtime(disk, { precompile: true });
await runtime.initialize();

runtime.fs.mount("/tmp", new runtime.fs.MemoryFileSystem());
runtime.fs.mount("/work", new runtime.fs.MemoryFileSystem());
runtime.fs.on("/work", "file-added", (path) => {
  console.log(`File added to /work: ${path}`);
});

const termInstance = runtime.linkTerminal(term);
const shPid = termInstance.run("/bin/sh", []);
shPid.onExit((code) => {
  termInstance.write(`\r\nShell exited with code ${code}\r\n`);
  console.log(`Shell exited with code ${code}`);
});

await runtime.start();
```

The API is intentionally small and browser-native:

- **Disk loading is lazy and streaming.** `loadDiskImage()` reads only the disk
  header and index. File bodies and executable chunks are range-fetched later
  when opened or executed.
- **Runtime lifetime is explicit.** `initialize()` prepares the runtime;
  `start()` boots the queued process tree and resolves when the init process
  exits; `stop()` tears everything down.
- **Processes are Unix-like.** Each `Runtime` has its own PID namespace
  beginning at PID 1. The first process scheduled before `start()` becomes the
  init process.
- **Terminals are decoupled from xterm.** Any object matching `TerminalLike`
  can be linked. The runtime has no dependency on `@xterm/xterm`.
- **The filesystem is shared across processes.** Host code and guest processes
  observe one coherent filesystem namespace containing the disk root, mounted
  filesystems, and the dynamic `/proc` overlay.

---

## 2. Environment and hosting requirements

The API is browser-only in v1.

Required browser capabilities:

- `crossOriginIsolated === true`
- `SharedArrayBuffer`
- WebAssembly
- Module Web Workers
- `fetch` with streaming/range responses (`Range` header; servers may either
  return `206 Partial Content` or fall back to `200` with the full response)
- Optional: IndexedDB for persistent compiled-function caching

The host page must send these response headers:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The bundler must emit module workers and serve the runtime's `.wasm` and JS
assets from a COEP-compatible origin. Cross-origin disk URLs must allow CORS
requests with the `Range` header (or be same-origin).

When a requirement is missing, `runtime.initialize()` rejects with a
`LinuxWasmError` whose code is `ERR_ENVIRONMENT_UNSUPPORTED`.

---

## 3. Package exports

```ts
export {
  Runtime,
  loadDiskImage,
  MemoryFileSystem,
} from "linux-wasm";

export type {
  DiskImage,
  DiskEntry,
  LoadDiskImageOptions,
  RuntimeOptions,
  RuntimeState,
  TranspileSnapshot,
  TranspileStats,
  FilesystemManager,
  FsEventName,
  MemoryFileStat,
  TerminalLike,
  TerminalSession,
  ProcessHandle,
  RunOptions,
  LinuxWasmErrorCode,
} from "linux-wasm";
```

`MemoryFileSystem` is exported both as a named export and as
`runtime.fs.MemoryFileSystem`, so both of these are valid:

```ts
import { MemoryFileSystem } from "linux-wasm";
const fs1 = new MemoryFileSystem();
const fs2 = new runtime.fs.MemoryFileSystem();
```

`runtime.fs.MemoryFileSystem` is the same class constructor.

---

## 4. Loading disks

### 4.1 `loadDiskImage`

```ts
function loadDiskImage(
  source: string | URL,
  options?: LoadDiskImageOptions,
): Promise<DiskImage>;
```

Loads a `.disk` image index.

- Relative `source` values resolve against `document.baseURI` (or
  `location.href` if `document` is unavailable).
- Only the file header and JSON index are fetched at load time.
- `DiskImage.readFile()` and runtime execution fetch byte ranges on demand.
- The returned disk handle is immutable.

```ts
type LoadDiskImageOptions = {
  /** Custom fetch implementation (for authentication, mocks, or proxies). */
  fetch?: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<Response>;
  /** Extra headers sent with index and range requests. */
  headers?: Record<string, string>;
  /** Aborts in-flight index requests. */
  signal?: AbortSignal;
};
```

### 4.2 `DiskImage`

```ts
type DiskImage = {
  /** Absolute URL of the .disk file. */
  readonly source: string;
  /** Disk format version; currently 1. */
  readonly format: 1;
  readonly chunkSize: number;
  /** Read-only view of the disk index keyed by image-relative path. */
  readonly entries: Readonly<Record<string, Readonly<DiskEntry>>>;

  /**
   * Read an entire file from the image, resolving symlinks and verifying
   * any recorded SHA-256 digests. Paths may be absolute or image-relative.
   */
  readFile(path: string): Promise<Uint8Array>;

  /**
   * Resolve a path through the image's symlinks to the canonical file entry.
   * Throws ERR_DISK_PATH_NOT_FOUND / ERR_DISK_NOT_A_FILE as appropriate.
   */
  resolve(path: string): { path: string; entry: DiskEntry };
};
```

`DiskEntry` is the existing index entry union:

```ts
type DiskChunk = { offset: number; length: number; sha256?: string };
type DiskPrecache = { offset: number; length: number; hash: string };

type DiskEntry =
  | {
      type: "file";
      mode: number;
      size: number;
      mtime?: number;
      sha256?: string;
      chunks: DiskChunk[];
      precached?: DiskPrecache;
    }
  | { type: "directory"; mode: number; mtime?: number }
  | { type: "symlink"; mode?: number; target: string };
```

Failure behavior:

| Condition | Result |
| --- | --- |
| Network/non-2xx response | Reject `ERR_DISK_FETCH_FAILED` |
| Bad magic / unsupported version / invalid index | Reject `ERR_DISK_FORMAT_INVALID` |
| Aborted request | Reject with the abort reason (`AbortError`) |
| Missing path / path not a file | `readFile()` rejects `ERR_DISK_PATH_NOT_FOUND` / `ERR_DISK_NOT_A_FILE` |
| Checksum mismatch | Reject `ERR_DISK_CHECKSUM_MISMATCH` |

All range requests made by `readFile()` and later by the runtime include
`Range: bytes=<offset>-<offset+length-1>`. If the server responds `200`, the
client slices the requested range out of the full body.

---

## 5. Runtime lifecycle

### 5.1 Construction

```ts
class Runtime {
  constructor(disk: DiskImage, options?: RuntimeOptions);

  readonly disk: DiskImage;
  readonly fs: FilesystemManager;
  readonly state: RuntimeState;
  readonly status: TranspileSnapshot;

  initialize(): Promise<void>;
  start(): Promise<number>;
  stop(): Promise<void>;

  linkTerminal(terminal: TerminalLike): TerminalSession;
  onStatus(listener: (snapshot: TranspileSnapshot) => void): () => void;
}
```

`new Runtime()` performs no async work and does not start workers.

### 5.2 `RuntimeOptions`

```ts
type RuntimeOptions = {
  /**
   * Use precompiled function bundles embedded in the .disk image when present.
   * When false, guest functions are lifted/compiled on demand from ELF bytes.
   * Default: true.
   */
  precompile?: boolean;

  /**
   * Read/write compiled functions and precompiled bundles in origin-local
   * IndexedDB caches. Default: true.
   */
  cache?: boolean;

  /** Maximum concurrent guest processes, including PID 1. Default: 16. */
  maxProcesses?: number;

  /** Base environment for guest processes. Defaults are listed below. */
  env?: Record<string, string>;

  /** Initial working directory for guest processes. Default: "/". */
  cwd?: string;

  /** Called whenever `runtime.status` changes. */
  onStatus?: (snapshot: TranspileSnapshot) => void;
};
```

Default environment (overridden by `options.env`, then by `RunOptions.env`):

```ts
{
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root",
  TERM: "xterm-256color",
}
```

`precompile` and `cache` are independent:

| `precompile` | `cache` | Behavior |
| --- | --- | --- |
| `true` | `true` | Use baked precompiled bundles when available, then persistent function cache, then lift/compile on demand |
| `true` | `false` | Use baked precompiled bundles; compile uncached functions on demand |
| `false` | `true` | Ignore baked precompiled bundles; use persistent function cache, then compile on demand |
| `false` | `false` | Always lift/compile on demand |

Precompiled bundles must still be checked against the executable's fingerprint,
as the existing loader does.

### 5.3 Lifecycle states

```ts
type RuntimeState =
  | "created"
  | "initializing"
  | "ready"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";
```

State transitions:

```text
created ──initialize()──▶ initializing ──▶ ready
                                              │
                                          start() [requires ≥1 queued process]
                                              ▼
                                          starting ──▶ running
                                                           │
                       init exits / stop() / fatal error ──┴──▶ stopping ──▶ stopped
                                                                           │
                                                fatal boot/runtime error ──▶ failed
```

### 5.4 `initialize()`

- Valid from `created`; also returns the same promise when called again from
  `initializing` or `ready`.
- Validates the browser environment, prepares runtime assets and optional
  caches, and makes the runtime configurable.
- After it resolves, `state` is `ready`.
- Must complete before calling `fs.mount()`, `linkTerminal()`, or
  `terminalSession.run()`. Calling those earlier throws
  `ERR_RUNTIME_NOT_INITIALIZED`.
- Calling `initialize()` after the runtime has stopped rejects
  `ERR_RUNTIME_STOPPED`.
- On failure, `state` becomes `failed` and the rejection is sticky.

### 5.5 `start()`

- If the runtime is still `created`, `start()` first awaits `initialize()`.
- Valid only from `ready` (or `created`). If called while `starting` or
  `running`, it rejects `ERR_RUNTIME_ALREADY_STARTED`. If called in `stopping`,
  `stopped`, or `failed`, it rejects `ERR_RUNTIME_STOPPED`.
- Requires at least one process scheduled via `TerminalSession.run()` before
  `start()`. If none is queued, it rejects `ERR_NO_INIT_PROCESS` and leaves the
  runtime in `ready`.
- The first scheduled process becomes PID 1 (the init process). Additional
  processes queued before `start()` are launched as top-level processes with
  `ppid = 1` after PID 1 begins.
- `state` becomes `starting`, then `running` once workers are launched.
- Returns `Promise<number>` that resolves with the init process's exit status
  when the runtime terminates normally, and rejects on a fatal runtime error.

When init exits:

- All remaining guest processes are terminated.
- Terminal sessions are disposed (terminal listeners detached; the user's
  xterm is not disposed).
- Runtime state becomes `stopped`.
- `start()` resolves with init's exit code.

When `stop()` is called while init is running:

- Init and all other processes are terminated immediately (hard kill).
- `start()` resolves with `143` (128 + SIGTERM) unless init had already exited.
- `stop()` resolves once all workers are terminated and caches are closed.

Fatal runtime errors (for example, an init worker error or unrecoverable
compile failure) reject `start()`, transition to `failed`, and terminate all
workers.

### 5.6 `stop()`

```ts
stop(): Promise<void>;
```

- Idempotent. Calling while already stopping returns the same promise.
- From `created` or `ready`: releases resources and transitions to `stopped`.
- From `starting` or `running`: transitions to `stopping`, terminates all
  workers, detaches all terminal bindings, closes caches, and resolves in
  `stopped`. A pending `start()` resolves with `143` unless init had already
  exited.
- From `stopped`: resolves immediately.
- From `failed`: resolves after cleanup, leaving state `failed` (or `stopped`;
  implementations must be consistent; this spec treats `failed` as terminal).
- After `stop()`, all configuration and process methods reject with
  `ERR_RUNTIME_STOPPED` (except `stop()` itself and read-only accessors).

### 5.7 Status snapshots

`runtime.status` and `onStatus` reuse the existing transpiler status model:

```ts
type TranspilePhase = "loading" | "active" | "executing" | "idle";

type TranspileStats = {
  precompiledAvailable: number;
  precompiledHits: number;
  cacheHits: number;
  onDemandCompiled: number;
  compileMs: number;
  translations: number;
  processes: number;
};

type TranspileSnapshot = {
  phase: TranspilePhase;
  message: string;
  stats: TranspileStats;
};
```

`onStatus` listeners are invoked on changes only; read `runtime.status` for the
current value. Each listener receives a fresh snapshot object. Listener
exceptions are isolated and reported to `console.error`; they must not disrupt
the runtime. `onStatus` returns an unsubscribe function. The constructor option
and method form are equivalent; both may be used.

---

## 6. Filesystem API

### 6.1 `FilesystemManager`

```ts
type FilesystemManager = {
  readonly MemoryFileSystem: typeof MemoryFileSystem;

  /** Mount an in-memory filesystem at an absolute guest path. */
  mount(path: string, fileSystem: MemoryFileSystem): void;

  /** Remove a mount, restoring the underlying namespace. */
  unmount(path: string): void;

  /**
   * Subscribe to filesystem mutations at or below `path`.
   * Returns an unsubscribe function.
   */
  on(
    path: string,
    event: FsEventName,
    listener: (path: string) => void,
  ): () => void;
};
```

#### Path rules

- All `FilesystemManager` paths are absolute guest paths beginning with `/`.
- Paths are normalized with POSIX rules (`.` and `..` resolved, duplicate and
  trailing slashes removed). `/` stays `/`.
- Relative paths, empty paths, or paths containing NUL throw
  `ERR_INVALID_PATH`.

#### `mount()`

- Valid only in `ready` (after `initialize()`, before `start()`). Calling in
  `running` or later throws `ERR_RUNTIME_STARTED` / `ERR_RUNTIME_STOPPED`.
- The mount point is created as a `0755` directory in the underlying namespace
  if it does not already exist. If it exists as a non-directory, throw
  `ERR_NOT_DIRECTORY`.
- Mounting at `/` or inside the reserved `/proc` tree throws
  `ERR_INVALID_MOUNT`.
- Mounting over an already-mounted path or mounting inside an existing memory
  mount throws `ERR_INVALID_MOUNT` (nested mounts are not supported in v1).
- A `MemoryFileSystem` instance may be mounted only once at a time; mounting
  it again throws `ERR_FILESYSTEM_IN_USE`.
- Mounted files shadow the disk/base namespace at that path. The mounted
  filesystem's `/` is exposed as the mount point.
- Renaming a file or directory across mount boundaries fails in the guest with
  `EXDEV` (`-18`); no events are emitted for the failed operation.
- Absolute symlink targets are resolved in the global guest namespace; relative
  symlink targets resolve relative to the symlink's directory. Path resolution
  never escapes from a mount by `..` normalization (normalization happens
  before mount lookup).

#### `unmount()`

- Valid only in `ready`; rejects with the same state rules as `mount()`.
- Throws `ERR_NOT_MOUNTED` if nothing is mounted at `path`.
- Restores the pre-mount namespace exactly; a mount-point directory created by
  `mount()` is removed, and an underlying directory/file becomes visible again.
- The unmounted `MemoryFileSystem` instance becomes mountable again and retains
  its contents.

#### Conditional future extension

A custom provider interface is out of scope for v1. `mount()` is typed to
accept `MemoryFileSystem`; future versions may widen it to a `FileSystem`
provider interface without changing call sites.

### 6.2 `MemoryFileSystem`

`MemoryFileSystem` is a standalone in-memory filesystem with a local namespace.
Its own `/` is the root of that filesystem, regardless of where it is mounted.

```ts
class MemoryFileSystem {
  constructor(options?: { name?: string });

  readFile(path: string): Promise<Uint8Array>;
  writeFile(
    path: string,
    contents: string | Uint8Array,
    options?: { mode?: number },
  ): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<MemoryFileStat>;
  exists(path: string): Promise<boolean>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

type MemoryFileStat = {
  type: "file" | "directory";
  size: number;
  /** Permission bits, e.g. 0o644 or 0o755. */
  mode: number;
  /** Last modification time in milliseconds since the Unix epoch. */
  mtimeMs: number;
};
```

Host method semantics:

- Paths are local to this filesystem, absolute, and normalized (`/` is root).
- `writeFile` creates a new `0644` file (or `options.mode`) if missing, and
  overwrites existing file contents while preserving the existing mode.
  Parent directories must already exist; otherwise reject with `ENOENT`.
- `readFile` returns a copy of the bytes; mutating the returned array must not
  mutate filesystem contents.
- `mkdir` defaults to non-recursive (`recursive: false`), mode `0755`. Missing
  parent without `recursive` rejects `ENOENT`; existing entry rejects `EEXIST`
  unless `recursive: true` and the existing entry is a directory.
- `readdir` returns immediate child names sorted lexicographically. Missing or
  non-directory paths reject `ENOENT` / `ENOTDIR`.
- `stat` returns a snapshot; `exists` resolves `false` only for `ENOENT`.
- `remove` defaults to non-recursive. Removing a non-empty directory without
  `recursive: true` rejects `ENOTEMPTY`; removing a file with a trailing slash
  rejects `ENOTDIR`. `recursive: true` removes files and directory trees.
- `rename` overwrites an existing destination file (and empty destination
  directory) atomically with standard POSIX rules; renaming a directory into
  its own subtree rejects `EINVAL`. Parent of destination must exist. Rename
  never crosses out of this filesystem.
- Text input to `writeFile` is encoded as UTF-8.
- Host errors are `LinuxWasmError` instances carrying the POSIX errno name as
  `code` (for example `ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR`, `ENOTEMPTY`,
  `EINVAL`).

#### Visibility and concurrency

When a `MemoryFileSystem` is mounted on a running runtime:

- Host mutations become visible to guest syscalls in linearizable order with
  guest syscalls. Once the host method's promise resolves, every subsequent
  guest filesystem operation observes the mutation.
- Guest mutations are visible to subsequent host reads immediately after the
  guest syscall commits.
- If a mutation cannot be applied (for example, capacity exceeded), the host
  promise rejects or the guest syscall returns the corresponding errno
  (`ENOSPC` / `-28`), and no partial state is exposed.
- An unmounted `MemoryFileSystem` is just a host-side data structure; its
  operations never emit runtime filesystem events.

### 6.3 Filesystem events

```ts
type FsEventName =
  | "file-added"
  | "file-changed"
  | "file-removed"
  | "directory-added"
  | "directory-removed";
```

`runtime.fs.on(watchPath, event, listener)`:

- `watchPath` is an absolute, normalized guest path. It may refer to a path that
  does not currently exist; events for future entries under it are still
  delivered.
- A watch matches the exact path and descendants by path-segment prefix:
  `/work` matches `/work/a` and `/work/a/b`, but not `/workshop`.
- Allowed in `ready`, `starting`, and `running`. Registering after starting is
  allowed. Subscribing in `stopped` or `failed` throws `ERR_RUNTIME_STOPPED`
  (or `ERR_RUNTIME_FAILED` when the runtime failed).
- Multiple listeners for the same path/event are allowed and invoked in
  registration order.
- The returned unsubscribe function is idempotent.
- Listener callbacks receive the **normalized absolute guest path** of the
  affected node, e.g. `/work/hello.txt`. The first argument is always that
  path.
- Listeners are invoked asynchronously, never synchronously inside the syscall
  or host mutation that caused them. Events are delivered in mutation order.
- Listener exceptions are caught and reported to `console.error`; they never
  propagate into the guest or into the host mutation promise.
- No events are replayed for pre-existing state: initial disk contents, files
  present when a watch is registered, mount/unmount operations themselves, and
  mutations that happened before registration produce no events.

Event mapping for successful mutations:

| Mutation | Event(s) |
| --- | --- |
| New regular file created (`open`/`openat` with `O_CREAT` on a missing path, host `writeFile` on a new path, rename into a watched subtree) | `file-added` at new path |
| Existing file contents/size/metadata changed by a guest syscall or host `writeFile`/rename replacement | `file-changed` at path (one event per mutating operation, not per chunk) |
| Regular file removed (`unlink`/`unlinkat`, host `remove`, rename out of subtree) | `file-removed` at path |
| Directory created (`mkdir`/`mkdirat`, host `mkdir`) | `directory-added` at path |
| Directory removed (`rmdir`, host `remove`) | `directory-removed` at path |
| Rename/move within the same filesystem | `file-removed` or `directory-removed` at old path, followed by `file-added` or `directory-added` at new path; descendants of a renamed directory move implicitly and do not emit individual events |
| Recursive host `remove(dir, { recursive: true })` | Removed descendants emit events deepest-first, followed by the directory's `directory-removed` |
| Failed syscall/host operation | No events |
| Cross-mount rename attempt | No events; guest receives `EXDEV` |

Watches observe host mutations too while the filesystem is mounted: writing a
file into a mounted `MemoryFileSystem` from host code emits `file-added` /
`file-changed` at the corresponding guest-absolute path. There is no origin
field in v1; consumers that need to distinguish host from guest writes can
track their own host calls.

Events are best-effort notifications about committed state. They must never
block or alter filesystem operations. Delivery of an event happens after the
mutation has been committed and is visible to both sides.

---

## 7. Terminals and processes

### 7.1 `TerminalLike`

```ts
interface TerminalLike {
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onResize(
    listener: (size: { cols: number; rows: number }) => void,
  ): { dispose(): void };
}
```

An `@xterm/xterm` `Terminal` satisfies this structurally. The runtime must not
call `open()`, `dispose()`, `clear()`, or any other xterm-specific method, and
must not require importing xterm.

### 7.2 `linkTerminal()`

```ts
linkTerminal(terminal: TerminalLike): TerminalSession;
```

- Valid only in `ready`, `starting`, or `running`. Calling in other states
  throws `ERR_RUNTIME_NOT_INITIALIZED`, `ERR_RUNTIME_STOPPED`, or
  `ERR_RUNTIME_FAILED` as appropriate.
- Reads `terminal.cols` and `terminal.rows` at link time, clamping to integer
  `1..65535`; invalid values fall back to `80 x 24`.
- Subscribes to `terminal.onData` and `terminal.onResize` for the lifetime of
  the session.
- Input arriving on `onData` is encoded as UTF-8 and forwarded verbatim to the
  foreground guest process's terminal input queue. Line discipline (echo,
  canonical editing, CR/NL handling, control characters) is implemented by the
  guest TTY layer, not by the JavaScript API.
- Resize events update the terminal size used by `TIOCGWINSZ` in the guest
  (and per-terminal state shared with workers). Delivery of `SIGWINCH` is
  best-effort/not required in v1 because guest signal delivery is incomplete.
- Each linked terminal is an independent TTY: its own input queue, its own
  size, its own output sink, and its own foreground process.
- Multiple terminals may be linked to one `Runtime` simultaneously.
- Linking the same terminal object twice is allowed; each link creates an
  independent session.
- If the input queue (1 MiB per terminal) is full, excess input is dropped and
  a visible notice (`stdin input buffer is full\n`) is written to that
  terminal's output. Input events never throw from the terminal callback.

### 7.3 `TerminalSession`

```ts
type TerminalSession = {
  /**
   * Schedule/launch an executable attached to this terminal.
   * Valid in ready (queued until start()) and running (launched immediately).
   */
  run(
    executable: string,
    args?: readonly string[],
    options?: RunOptions,
  ): ProcessHandle;

  /** Write host-generated text directly to the terminal output. */
  write(text: string): void;

  /** Detach from the terminal and stop routing output/input. Idempotent. */
  dispose(): void;

  readonly disposed: boolean;
};
```

`write(text)` passes the string unchanged to `terminal.write(text)`. The host
is responsible for CRLF conventions (for example,
`termInstance.write("\r\nShell exited...\r\n")`). `write()` on a disposed
session is a no-op. It never sends input to a guest process.

`dispose()`:

- Unsubscribes from `onData` and `onResize`.
- Stops routing input and process output to the terminal.
- Does not kill the running process and does not dispose the user's terminal.
- Subsequent `run()` calls throw `ERR_TERMINAL_DISPOSED`.
- Runtime shutdown automatically disposes all sessions.

### 7.4 `RunOptions`

```ts
type RunOptions = {
  /** Working directory for the new process. Defaults to runtime cwd. */
  cwd?: string;
  /** Merged over the runtime environment. */
  env?: Record<string, string>;
  /** argv[0]. Defaults to the basename of the resolved executable path. */
  argv0?: string;
};
```

`run(executable, args = [], options = {})`:

- `executable` is resolved in the guest namespace relative to the effective
  `cwd` and must be an absolute path after normalization or a path resolvable
  against `cwd`. Symlinks in the guest filesystem are followed, including
  through the disk image and mounted filesystems.
- Guest `argv` is `[options.argv0 ?? basename(resolvedPath), ...args]`.
- Guest environment is the runtime defaults, overlaid with `RuntimeOptions.env`,
  then `RunOptions.env`.
- `args` entries are converted to strings; non-string entries throw
  `TypeError`.
- A session supports **one active host-launched process at a time**. Calling
  `run()` while a previous host-launched process on that session has not yet
  exited throws `ERR_TERMINAL_BUSY`. After that process exits, the session can
  run another process. Processes forked/exec'd by the guest inherit the
  terminal's stdio and do not create host-side handles.
- Valid in `ready`, `starting`, and `running`. In `ready` or before boot
  completes in `starting`, the process is queued and does not execute until
  `start()` launches workers. In `running`, it launches immediately.
- `run()` returns synchronously with a `ProcessHandle`. PIDs are allocated at
  `run()` time in call order, starting from 1; queued processes reserve their
  PID before `start()`.
- Invalid state throws synchronously:
  - before `initialize()`: `ERR_RUNTIME_NOT_INITIALIZED`
  - `stopping`/`stopped`/`failed`: `ERR_RUNTIME_STOPPED` (or
    `ERR_RUNTIME_FAILED` when the runtime failed)
  - disposed session: `ERR_TERMINAL_DISPOSED`
  - session busy: `ERR_TERMINAL_BUSY`
  - invalid `cwd` path: `ERR_INVALID_PATH`
- Executable lookup/load errors are asynchronous process failures, not
  synchronous throws: the handle exits with code `127` if the executable does
  not exist (`ENOENT`) and `126` if it exists but cannot be executed (not an
  ELF, unsupported ELF, missing interpreter, or permission denied).

Input/output routing for a session:

- The active process's guest fd 0 reads from the session's input queue; fd 1
  and fd 2 write to the session's terminal output.
- Guest output is decoded from UTF-8 using a streaming decoder, so multi-byte
  characters split across writes are rendered correctly; decoded text is
  passed to `terminal.write` in order.
- Guest forked children inherit the active terminal binding. If a child process
  is forked by the foreground process, its fd 0/1/2 remain connected to the
  same session.
- `TerminalSession.run()` from host is the only way to create top-level
  processes in v1; there is no headless/pipe stdio API yet.

### 7.5 `ProcessHandle`

```ts
type ProcessHandle = {
  /** PID reserved for this process (1 for the init process). */
  readonly pid: number;
  /** Resolves with the process exit status. */
  readonly exited: Promise<number>;

  /**
   * Register an exit listener. Returns an unsubscribe function.
   * If the process has already exited, the listener is invoked asynchronously
   * exactly once.
   */
  onExit(listener: (code: number) => void): () => void;

  /**
   * Hard-terminate this process and its descendants (SIGKILL semantics).
   * Idempotent; no guest exit handlers or signal handlers run.
   * Exit status becomes 137 when termination completes.
   */
  kill(): void;
};
```

Exit status conventions:

| Situation | Exit code |
| --- | --- |
| Guest calls `exit`/`exit_group` | Guest status masked to `0..255` |
| Executable not found | `127` |
| Executable exists but cannot be loaded/executed | `126` |
| Process terminated by `handle.kill()` | `137` (128 + 9) |
| Process terminated because init exited or `runtime.stop()` was called | `143` (128 + 15) |
| Non-init worker crash | `127` for that handle (runtime stays alive) |
| Init worker crash or fatal runtime error | Runtime rejects `start()` and enters `failed` |

Additional rules:

- `onExit` listeners are invoked at most once per registration, asynchronously.
- `handle.exited` resolves (never rejects) with the exit code, including for
  spawn/load errors.
- `onExit` callbacks registered after exit still run once asynchronously.
- Init exit triggers runtime shutdown; other processes receive exit code `143`
  (or `137` if separately killed) and runtime `start()` resolves with init's
  own code.
- `runtime.stop()` terminates init with code `143` unless it already exited.
- `kill()` is a hard kill in v1; guest signal delivery (`kill`, `tgkill`,
  `rt_sigreturn`) is not yet implemented, so signal handlers are not invoked.
  Terminal control characters such as Ctrl-C are processed by the guest line
  discipline only to the extent currently supported.
- Process handles remain readable after runtime stop; `run()` and `kill()` on a
  stopped runtime throw/are no-ops as specified below (`kill()` after process
  exit or runtime stop is an idempotent no-op).

---

## 8. Error model

All API-level failures use `LinuxWasmError`:

```ts
class LinuxWasmError extends Error {
  readonly code: LinuxWasmErrorCode;
  readonly cause?: unknown;
}

type LinuxWasmErrorCode =
  | "ERR_ENVIRONMENT_UNSUPPORTED"
  | "ERR_DISK_FETCH_FAILED"
  | "ERR_DISK_FORMAT_INVALID"
  | "ERR_DISK_PATH_NOT_FOUND"
  | "ERR_DISK_NOT_A_FILE"
  | "ERR_DISK_CHECKSUM_MISMATCH"
  | "ERR_RUNTIME_NOT_INITIALIZED"
  | "ERR_RUNTIME_ALREADY_STARTED"
  | "ERR_RUNTIME_STOPPED"
  | "ERR_RUNTIME_FAILED"
  | "ERR_NO_INIT_PROCESS"
  | "ERR_INVALID_PATH"
  | "ERR_INVALID_MOUNT"
  | "ERR_NOT_DIRECTORY"
  | "ERR_NOT_MOUNTED"
  | "ERR_FILESYSTEM_IN_USE"
  | "ERR_TERMINAL_DISPOSED"
  | "ERR_TERMINAL_BUSY"
  | "ERR_NO_SPACE";
```

Host `MemoryFileSystem` methods use POSIX errno names as `code` values on
`LinuxWasmError` (`ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR`, `ENOTEMPTY`,
`EINVAL`, `ENOSPC`). Those are not part of the `LinuxWasmErrorCode` union; the
type is `LinuxWasmErrorCode | PosixErrnoName` for filesystem errors.

Synchronous API misuse (calling methods in the wrong lifecycle state, invalid
paths, busy terminals) throws synchronously. Asynchronous failures (loading,
initialization, startup, host filesystem operations) reject their returned
promise. Guest process failures surface through `ProcessHandle` exit statuses
and never reject `run()`.

Errors originating from guest syscalls retain Linux negative-errno semantics
internally (for example, `-28` for `ENOSPC`); they are never thrown into the
runtime's host event loop.

---

## 9. Guarantees and invariants

1. **One namespace per runtime.** All processes in a `Runtime` share the disk
   root, mounts, process table (`/proc`), and PID allocation.
2. **PID namespace starts at 1.** PIDs are unique for the runtime lifetime and
   are not reused. First `run()` before `start()` is PID 1.
3. **Linearizable shared filesystem.** Guest and host mutations are serialized
   so that after any operation completes, all future observations see it.
   Mount configuration is fixed once `start()` begins.
4. **Lazy disk I/O.** `loadDiskImage()` never fetches file bodies. The runtime
   fetches file chunks only when opened/executed, with optional bounded caching
   per disk file within a runtime.
5. **Evidence of events.** Filesystem events are emitted exactly once per
   successful mutation, never for failed operations, never synchronously, never
   replayed.
6. **Terminal isolation.** Input, output, and window size are independent per
   linked terminal. One terminal's input cannot be read by another terminal's
   process.
7. **Deterministic teardown.** After `stop()` resolves (or after init exit
   triggers automatic shutdown), no guest workers remain, no terminal listeners
   remain attached, no cache handles remain open, and `start()` has settled.
8. **No host dependency on xterm.** Any `TerminalLike` implementation works,
   including in tests.

---

## 10. Implementation mapping and required changes

This section maps the spec onto the current codebase and identifies the work
needed. It is implementation guidance, not additional public API.

### 10.1 Disk loading

- Reuse `runtime/src/runtime/disk.ts`:
  - `fetchDiskIndex` and `fetchDiskRange` implement header/index loading with
    range support and `200` fallback.
  - `DiskImage.readFile` maps to `readDiskFile`.
  - `DiskImage.resolve` maps to `resolveDiskPath`.
  - `DiskEntry`/`DiskIndex` types already exist.
- Extend `fetchDiskRange` (or wrap it) to accept the `headers` and `signal`
  options; `loadDiskImage` resolves relative URLs against `document.baseURI`/
  `location.href`.
- Add `LinuxWasmError` wrappers around existing errors so the public error
  codes are stable.

### 10.2 Runtime architecture

- `runtime/src/runtime/runner.ts` currently exports `runImage(disk, exePath, out, argv,
  attachInput, env, onStatus)` and owns the entire pipeline: ELF loading,
  worker spawning (PID 1), fork/exec handling, lifting/compilation caching,
  status, and completion.
- `Runtime` should be a class facade over a refactored version of this engine:
  - Preserve `liftFunction`, `translate`, symbol handling, precompiled bundle
    loading/rebasing, IndexedDB function/precompiled caches, and
    `TranspileStatus` (`runtime/src/runtime/status.ts`).
  - Replace the single `out` callback and single `attachInput` with per-process
    stream routing keyed by terminal session/worker.
  - Track workers with their `ProcessHandle`, terminal binding, and child
    relationships.
  - Implement `initialize()` environment checks (`crossOriginIsolated`,
    `SharedArrayBuffer`, `Worker`) and cache preparation.
  - Implement lifecycle state machine, init-process boot from queued `run()`
    calls, startup promise, init-exit shutdown of all workers, and `stop()`
    idempotency.
  - Current `runImage` resolves when PID 1 exits but leaves child workers alive
    until they exit (`cleanupWhenIdle`); the new lifecycle must terminate all
    remaining workers when init exits or `stop()` is called.
  - Gate precompiled bundle use on `precompile` and both persistent caches on
    `cache`. Currently `getPrecached`/`functionCache` are always used.
  - `maxProcesses` currently hardcoded to `16` in `runner.ts`; make it an
    option.
- The public entry point is `runtime/src/index.ts`; `runtime/package.json`
  provides the `linux-wasm` package name, exports, declarations, and its own
  dependencies. `runtime/build.json` integrates the package build
  (`runtime/scripts/build.mjs`) with `scripts/build-native.mjs`.

### 10.3 Filesystem, mounts, and events

- `runtime/src/runtime/filesystem.ts` currently implements a flat `VirtualFilesystem`
  over a single node map with disk entries and a fixed set of base directories.
  - Add a mount table to the namespace resolver: mount points map guest prefix
    to a filesystem provider; path lookup dispatches to the mounted
    `MemoryFileSystem` for paths at/under a mount point, with overlay semantics
    and pre-mount state restored on unmount.
  - Add `MemoryFileSystem` as a standalone provider with the host API and node
    semantics described in §6.2. Mounting exposes its root at the guest mount
    point.
  - Implement `mount`/`unmount` restrictions (`ERR_INVALID_MOUNT`,
    `ERR_FILESYSTEM_IN_USE`, `/proc` reserved, root disallowed, no nested
    mounts).
- **Cross-worker sharing is the largest implementation gap.** Today each guest
  worker constructs its own `VirtualFilesystem(diskManifest)` in
  `runtime/src/runtime/guest.ts` (`createGuest`), and filesystem-mutating syscalls are
  wrapped by `withSharedFilesystem()` around a single `FILESYSTEM_BUFFER_CAPACITY`
  (`16 MiB`) `SharedArrayBuffer`:
  - The first writer serializes the entire VFS to JSON into the buffer; later
    workers restore that snapshot before every filesystem syscall and re-commit
    the whole snapshot afterward, under a spin lock with `Atomics.wait`.
  - To support mounted `MemoryFileSystem`s and host calls, either:
    1. extend the shared representation to carry mount table metadata and
       mounted file data (subject to the fixed buffer limit — note the current
       `ENOSPC`/`-28` path when snapshots exceed capacity), or
    2. make the main thread (or a dedicated filesystem worker) the
       authoritative filesystem service and route mounted-filesystem operations
       from guest workers over a blocking request/response channel. The runner
       already uses `Atomics.wait` request/response messaging for translation,
       file loading, mmap registration, and fork, so this pattern is
       established. Disk files can remain lazily fetched on demand while
       memory mounted files live in the service.
  - Host calls from the page must synchronize with the same canonical state;
    for a running runtime, route them through the same lock/service so a host
    `writeFile()` is linearized with guest syscalls and immediately visible
    afterward.
  - Emit mutation events after committed operations. Guest workers must notify
    the host runtime of committed mutations (for example via a message or
    ordered event queue in shared memory); the host dispatches `fs.on`
    listeners asynchronously in mutation order. Host-originated mutations emit
    from the host side using the same event dispatcher.
  - Current `VirtualFilesystem` has no event hooks; record mutation records
    around syscalls/host calls (create/modify/remove/rename/mkdir) rather than
    diffing snapshots, including the rename/recursive-remove rules in §6.3.
  - `withSharedFilesystem` snapshots `data` arrays as JSON byte arrays; large
    host-written memory files will exceed the fixed 16 MiB buffer quickly.
    Prefer the service design above for `MemoryFileSystem` contents, or at
    minimum document/return the existing `-28` (`ENOSPC`) behavior and avoid
    corrupting state when a commit overflows.
- Dynamic `/proc` (`runtime/src/runtime/procfs.ts`) remains a read-only overlay and must
  stay outside mounts; reject mounts at/under `/proc`.

### 10.4 Terminals and TTY I/O

- Current input plumbing in `runner.ts` creates one `stdinBuffer` shared with
  PID 1's worker, and `guest.ts` reads input and terminal size from that buffer
  (`STDIN_HEADER_SIZE`, `INPUT_CAPACITY = 1 MiB`, `STDIN_COLS_INDEX`,
  `STDIN_ROWS_INDEX`, `readRawByte`, `readTty`, TTY line discipline, and
  `ioctl` `TIOCGWINSZ`/`TIOCSWINSZ`).
- Per-terminal sessions require:
  - One input ring buffer and window-size record per `TerminalSession`, and
    one per process that has that terminal as its controlling terminal (guest
    children inherit it).
  - Passing the correct terminal buffer/size to each worker start (`startWorker`
    currently passes one shared `stdinBuffer` from `runImage`).
  - Routing worker `'out'` messages to the terminal bound to the worker/process
    rather than the single `out` callback; guest fd 1/2 writes flow through the
    same `'out'` path today.
  - Decoding output as UTF-8 with a streaming decoder before `terminal.write`
    (current code forwards strings produced in `guest.ts`; verify multi-byte
    boundaries when adding per-terminal routing).
  - `TerminalSession.write` writing directly to `terminal.write`, independent
    of guest output.
  - `linkTerminal` subscription management (store xterm disposables; dispose on
    session dispose/runtime stop).
  - Window-size clamping and resize subscription updating the session's shared
    size record. Note that guest `ioctl` currently operates on fds 0/1/2 as a
    single tty; per-terminal size lookup should follow the process's terminal.
  - Input overflow behavior matching current `runner.ts` (`stdin input buffer is
    full\n`) per terminal.
- Existing `runImage`'s `attachInput` adapter in `src/main.ts` (using
  `term.onData`, `term.onResize`) is the reference for xterm wiring; the new API
  moves that wiring behind `linkTerminal`.

### 10.5 Process model and exit handling

- Current `runner.ts` spawns one module `Worker` per process
  (`runtime/src/runtime/guest-worker.ts`), caps concurrent workers at 16, assigns fork
  child PIDs from `nextPid++`, shares a process table for `/proc`
  (`runtime/src/runtime/process-table.ts`), and marks exits via `markProcessExited`.
- `ProcessHandle` sits on top of this:
  - Reserve PIDs at `run()` time (including queued pre-start processes) so
    `handle.pid` is stable before start. Ensure the first queued process gets
    PID 1 and is the init process.
  - Track exit code/signal-style codes `126`/`127`/`137`/`143` per §7.5.
  - `onExit` / `exited` must fire exactly once, including for load failures
    and kills; late registrations get an async callback.
  - `kill()` terminates the worker and its descendant workers; `runtime.stop()`
    terminates all workers. Since guest signal delivery is not implemented
    (README lists `kill`, `tgkill`, `rt_sigreturn` as missing; current
    `guest.ts` only records `rt_sigaction` and handles TTY control characters
    internally), kill/stop are hard terminations and must not promise guest
    cleanup handlers.
  - When init exits naturally, terminate all other workers and dispose all
    terminal sessions.

### 10.6 Status, environment, and errors

- Reuse `TranspileStatus` to drive `runtime.status` and `onStatus`, including
  existing loading/executing/activity messages and stats.
- `runImage` already checks `crossOriginIsolated`; move that check into
  `Runtime.initialize()` with a typed `ERR_ENVIRONMENT_UNSUPPORTED` error.
- Add `LinuxWasmError` and code mapping; keep internal guest errno conventions
  negative (`-2`, `-17`, `-20`, `-28`, etc.) and only translate at the API
  boundary or host filesystem methods.

---

## 11. Non-goals for v1

- Node.js / non-browser hosts (the runtime depends on Web Workers,
  `SharedArrayBuffer`, and browser fetch semantics).
- Networking/sockets and dynamic `/dev` filesystems.
- Multiple mounts of the same `MemoryFileSystem` instance or nested mounts.
- Custom (non-memory) filesystem providers over a public provider interface.
- Headless process stdio (pipes/streams) or a general `spawn()` API; v1 process
  execution is terminal-bound via `TerminalSession.run()`.
- Real POSIX signal delivery, job control, process groups, and session
  management beyond the existing single-thread/single-tty limitations.
- Persisting mounted memory filesystem contents across runtimes or reloads.
- Snapshot/suspend/resume of a running runtime.
- Terminal emulation: the runtime writes UTF-8 text to the provided
  `TerminalLike`; it does not implement VT parsing or rendering.

## 12. Conformance checklist

An implementation conforms to this spec when:

- [ ] The canonical example in §1 runs in a cross-origin-isolated page with an
      xterm-compatible terminal.
- [ ] `loadDiskImage()` fetches only header + index; `readFile()` range-fetches
      file chunks and verifies hashes when present.
- [ ] `initialize()` rejects with `ERR_ENVIRONMENT_UNSUPPORTED` without
      COOP/COEP, and is idempotent.
- [ ] `new MemoryFileSystem()` and `new runtime.fs.MemoryFileSystem()` produce
      equivalent instances.
- [ ] Mounting `/tmp` and `/work` shadows the disk at those paths; unmounting
      restores the original namespace; invalid mounts throw the specified codes.
- [ ] `runtime.fs.on("/work", "file-added", cb)` fires asynchronously with the
      absolute guest path exactly once for new files created from the guest or
      host under `/work`, and never for `/workshop` or failed creates.
- [ ] Host `MemoryFileSystem` writes are visible to a running guest and host
      reads observe guest writes, with event ordering per §6.3.
- [ ] `termInstance.run("/bin/sh", [])` queues PID 1; `start()` boots it and
      resolves with its exit code; `shPid.onExit` fires once with the same code.
- [ ] Terminal input reaches the guest shell and guest output reaches the
      terminal; resizing the terminal updates guest `TIOCGWINSZ`.
- [ ] Two linked terminals maintain independent input/output/size state.
- [ ] Calling `start()` with no queued process rejects with
      `ERR_NO_INIT_PROCESS` and leaves the runtime `ready`.
- [ ] Init exit terminates children, disposes sessions, and transitions to
      `stopped`; `stop()` is idempotent and resolves after workers/caches are
      closed.
- [ ] Missing executables exit `127`; non-ELF/unexecutable targets exit `126`;
      `kill()` yields `137`; runtime stop while running yields init status `143`.
- [ ] `precompile: false` ignores baked precache bundles; `cache: false` avoids
      persistent IndexedDB cache reads/writes.
