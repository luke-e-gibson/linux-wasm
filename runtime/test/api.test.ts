import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  MemoryFileSystem,
  LinuxWasmError,
  Runtime,
  loadDiskImage,
  type DiskImage,
  type TerminalLike,
  type TranspileSnapshot,
} from "../src/index.ts";
import { SharedFilesystemStore } from "../src/filesystem-store.ts";
import { VirtualFilesystem } from "../src/runtime/filesystem.ts";
import {
  diffFilesystemSummaries,
  summarizeFilesystem,
} from "../src/runtime/fs-events.ts";
import { isDiskIndex } from "../src/runtime/disk.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeDiskBytes(options: {
  files?: Record<string, { bytes: Uint8Array; mode?: number; sha256?: string; mtime?: number }>;
  symlinks?: Record<string, string>;
  directories?: string[];
  chunkSize?: number;
} = {}) {
  const encoder = new TextEncoder();
  const files = options.files ?? {
    "bin/busybox": { bytes: encoder.encode("hello from disk"), mode: 0o755 },
  };
  const entries: Record<string, any> = {};
  for (const directory of options.directories ?? ["bin"]) {
    entries[directory] = { type: "directory", mode: 0o755 };
  }
  for (const [path, target] of Object.entries(options.symlinks ?? {})) {
    entries[path] = { type: "symlink", target, mode: 0o777 };
  }
  // Place file data after the manifest; compute offsets in two passes.
  const manifestFor = (dataStart: number) => {
    const result: Record<string, any> = { ...entries };
    let offset = dataStart;
    for (const [path, file] of Object.entries(files)) {
      result[path] = {
        type: "file",
        mode: file.mode ?? 0o644,
        size: file.bytes.length,
        mtime: file.mtime,
        sha256: file.sha256,
        chunks: [{ offset, length: file.bytes.length }],
      };
      offset += file.bytes.length;
    }
    return JSON.stringify({
      format: 1,
      chunkSize: options.chunkSize ?? 262144,
      entries: result,
    });
  };
  let manifestBytes = encoder.encode(manifestFor(16));
  let dataStart = 16 + manifestBytes.length;
  manifestBytes = encoder.encode(manifestFor(dataStart));
  dataStart = 16 + manifestBytes.length;
  // Re-encode once more if the digit length of the offset changed.
  const finalManifest = encoder.encode(manifestFor(dataStart));
  manifestBytes = finalManifest;
  dataStart = 16 + manifestBytes.length;
  const totalData = Object.values(files).reduce((sum, file) => sum + file.bytes.length, 0);
  const bytes = new Uint8Array(dataStart + totalData);
  bytes.set(new TextEncoder().encode("LWDSK001"), 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 1, true);
  view.setUint32(12, manifestBytes.length, true);
  bytes.set(manifestBytes, 16);
  let offset = dataStart;
  for (const file of Object.values(files)) {
    bytes.set(file.bytes, offset);
    offset += file.bytes.length;
  }
  return { bytes, dataStart };
}

function fakeFetchForDisk(
  diskBytes: Uint8Array,
  options: { ignoreRange?: boolean; fail?: boolean; calls?: any[] } = {},
) {
  const calls = options.calls ?? [];
  const fetcher = async (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
    calls.push({ url, init });
    if (options.fail) throw new TypeError("Failed to fetch");
    const range = init?.headers?.Range;
    if (!range) return new Response(diskBytes, { status: 200 });
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `unexpected range: ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (options.ignoreRange) return new Response(diskBytes, { status: 200 });
    return new Response(diskBytes.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Length": String(end - start + 1) },
    });
  };
  return { fetcher, calls };
}

async function loadTestDisk(options: Parameters<typeof makeDiskBytes>[0] = {}) {
  const disk = makeDiskBytes(options);
  const { fetcher, calls } = fakeFetchForDisk(disk.bytes);
  return { disk, image: await loadDiskImage("test.disk", { fetch: fetcher as any }), calls };
}

class FakeTerminal implements TerminalLike {
  cols = 80;
  rows = 24;
  output = "";
  private dataListeners: Array<(data: string) => void> = [];
  private resizeListeners: Array<(size: { cols: number; rows: number }) => void> = [];

  write(data: string) {
    this.output += data;
  }

  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener);
    return {
      dispose: () => {
        this.dataListeners = this.dataListeners.filter((item) => item !== listener);
      },
    };
  }

  onResize(listener: (size: { cols: number; rows: number }) => void) {
    this.resizeListeners.push(listener);
    return {
      dispose: () => {
        this.resizeListeners = this.resizeListeners.filter((item) => item !== listener);
      },
    };
  }

  emitData(data: string) {
    for (const listener of [...this.dataListeners]) listener(data);
  }

  emitResize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    for (const listener of [...this.resizeListeners]) listener({ cols, rows });
  }

  listenerCount() {
    return this.dataListeners.length + this.resizeListeners.length;
  }
}

async function withBrowserEnvironment<T>(callback: () => Promise<T> | T): Promise<T> {
  const previousIsolated = Object.getOwnPropertyDescriptor(globalThis, "crossOriginIsolated");
  const previousWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "crossOriginIsolated", {
    value: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Worker", {
    value: class FakeWorker {},
    configurable: true,
    writable: true,
  });
  try {
    return await callback();
  } finally {
    if (previousIsolated) Object.defineProperty(globalThis, "crossOriginIsolated", previousIsolated);
    else delete (globalThis as any).crossOriginIsolated;
    if (previousWorker) Object.defineProperty(globalThis, "Worker", previousWorker);
    else delete (globalThis as any).Worker;
  }
}

test("loadDiskImage fetches the index only, resolves symlinks and lazily range-fetches files", async () => {
  const payload = new TextEncoder().encode("hello from disk");
  const created = makeDiskBytes({
    files: { "bin/busybox": { bytes: payload, mode: 0o755 } },
    symlinks: { "bin/sh": "busybox" },
  });
  const { fetcher, calls } = fakeFetchForDisk(created.bytes);
  const image = await loadDiskImage("test.disk", { fetch: fetcher as any });
  assert.equal(calls.length, 2); // header + manifest
  assert.equal(image.source, "test.disk");
  assert.equal(image.format, 1);
  assert.equal(isDiskIndex(image), true);
  assert.equal(image.resolve("/bin/sh").path, "bin/busybox");

  const rangeCallsBeforeRead = calls.length;
  const bytes = await image.readFile("/bin/sh");
  assert.deepEqual(bytes, payload);
  assert.equal(calls.length, rangeCallsBeforeRead + 1);
});

test("DiskImage can be reduced to a structured-cloneable index for workers", async () => {
  const { image } = await loadTestDisk();
  assert.equal(typeof (image as any).readFile, "function");
  const plain = {
    type: "disk",
    format: 1,
    source: image.source,
    chunkSize: image.chunkSize,
    entries: image.entries,
  };
  assert.doesNotThrow(() => structuredClone(plain));
});

test("loadDiskImage supports servers that ignore Range and reports typed failures", async () => {
  const created = makeDiskBytes();
  const { fetcher } = fakeFetchForDisk(created.bytes, { ignoreRange: true });
  const image = await loadDiskImage("test.disk", { fetch: fetcher as any });
  const bytes = await image.readFile("/bin/busybox");
  assert.equal(new TextDecoder().decode(bytes), "hello from disk");

  const badMagic = new Uint8Array(64);
  const bad = fakeFetchForDisk(badMagic);
  await assert.rejects(
    () => loadDiskImage("bad.disk", { fetch: bad.fetcher as any }),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_DISK_FORMAT_INVALID",
  );

  const offline = fakeFetchForDisk(created.bytes, { fail: true });
  await assert.rejects(
    () => loadDiskImage("offline.disk", { fetch: offline.fetcher as any }),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_DISK_FETCH_FAILED",
  );

  const controller = new AbortController();
  controller.abort();
  const aborted = fakeFetchForDisk(created.bytes);
  await assert.rejects(
    () => loadDiskImage("aborted.disk", { fetch: aborted.fetcher as any, signal: controller.signal }),
    (error: any) => error?.name === "AbortError" || /abort/i.test(String(error?.message)),
  );
});

test("loadDiskImage maps missing paths, directories and checksum mismatches", async () => {
  const payload = new TextEncoder().encode("checksum me");
  const created = makeDiskBytes({
    files: {
      "good.txt": { bytes: payload, sha256: sha256(payload) },
      "bad.txt": { bytes: payload, sha256: "0".repeat(64) },
    },
    directories: ["dir"],
  });
  const { fetcher } = fakeFetchForDisk(created.bytes);
  const image = await loadDiskImage("test.disk", { fetch: fetcher as any });
  assert.deepEqual(await image.readFile("/good.txt"), payload);
  await assert.rejects(
    () => image.readFile("/bad.txt"),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_DISK_CHECKSUM_MISMATCH",
  );
  await assert.rejects(
    () => image.readFile("/missing.txt"),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_DISK_PATH_NOT_FOUND",
  );
  await assert.rejects(
    () => image.readFile("/dir"),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_DISK_NOT_A_FILE",
  );
});

test("MemoryFileSystem supports host file operations with POSIX errors", async () => {
  const fs = new MemoryFileSystem({ name: "work" });
  await fs.mkdir("/dir");
  await assert.rejects(() => fs.mkdir("/dir"), (error: any) => error.code === "EEXIST");
  await fs.mkdir("/nested/deep", { recursive: true });
  const stat = await fs.stat("/nested/deep");
  assert.equal(stat.type, "directory");
  assert.equal(stat.mode, 0o755);

  await fs.writeFile("/dir/hello.txt", "hello world");
  assert.equal(new TextDecoder().decode(await fs.readFile("/dir/hello.txt")), "hello world");
  assert.deepEqual(await fs.readdir("/dir"), ["hello.txt"]);
  assert.equal(await fs.exists("/dir/hello.txt"), true);
  assert.equal(await fs.exists("/missing"), false);
  await assert.rejects(() => fs.readFile("/dir"), (error: any) => error.code === "EISDIR");
  await assert.rejects(
    () => fs.writeFile("/missing/file", "x"),
    (error: any) => error.code === "ENOENT",
  );
  await assert.rejects(
    () => fs.remove("/dir"),
    (error: any) => error.code === "ENOTEMPTY",
  );
  await fs.rename("/dir/hello.txt", "/dir/renamed.txt");
  assert.deepEqual(await fs.readdir("/dir"), ["renamed.txt"]);
  await fs.remove("/dir", { recursive: true });
  assert.equal(await fs.exists("/dir"), false);
  await assert.rejects(
    () => fs.remove("/dir"),
    (error: any) => error.code === "ENOENT",
  );
  await assert.rejects(() => fs.readFile("relative"), (error: any) => error.code === "EINVAL");
});

test("guest filesystem diffing produces mutation events with rename and lazy-load rules", () => {
  const fs = new VirtualFilesystem(null, { empty: true });
  fs.addDirectory("/work");
  const beforeEmpty = summarizeFilesystem(fs);
  fs.addFile("/work/a.txt", "one");
  const added = diffFilesystemSummaries(beforeEmpty, summarizeFilesystem(fs));
  assert.deepEqual(added, [{ event: "file-added", path: "/work/a.txt" }]);

  const beforeWrite = summarizeFilesystem(fs);
  fs.nodes.get("/work/a.txt")!.data = new TextEncoder().encode("two");
  fs.nodes.get("/work/a.txt")!.size = 3;
  const changed = diffFilesystemSummaries(beforeWrite, summarizeFilesystem(fs));
  assert.deepEqual(changed, [{ event: "file-changed", path: "/work/a.txt" }]);

  const beforeRename = summarizeFilesystem(fs);
  fs.rename("/work/a.txt", "/work/b.txt", "/");
  const renamed = diffFilesystemSummaries(beforeRename, summarizeFilesystem(fs));
  assert.deepEqual(renamed, [
    { event: "file-removed", path: "/work/a.txt" },
    { event: "file-added", path: "/work/b.txt" },
  ]);

  // A lazy disk file being materialized by a read is not a mutation.
  fs.addLazyFile("/work/disk.bin", "/disk.bin", 0o644);
  const lazyNode: any = fs.nodes.get("/work/disk.bin");
  lazyNode.size = 4;
  const beforeLoad = summarizeFilesystem(fs);
  lazyNode.data = new Uint8Array([1, 2, 3, 4]);
  lazyNode.loaded = true;
  const loaded = diffFilesystemSummaries(beforeLoad, summarizeFilesystem(fs));
  assert.deepEqual(loaded, []);

  // Renaming a directory reports only the top-level move, not descendants.
  fs.addDirectory("/work/sub");
  fs.addFile("/work/sub/child.txt", "x");
  const beforeDirRename = summarizeFilesystem(fs);
  fs.rename("/work/sub", "/work/sub2", "/");
  const dirRename = diffFilesystemSummaries(beforeDirRename, summarizeFilesystem(fs));
  assert.deepEqual(dirRename, [
    { event: "directory-removed", path: "/work/sub" },
    { event: "directory-added", path: "/work/sub2" },
  ]);
  assert.equal(fs.mountOf("/work/sub2/child.txt"), null);
});

test("Runtime enforces the environment requirement before becoming ready", async () => {
  const { image } = await loadTestDisk();
  const runtime = new Runtime(image);
  assert.equal(runtime.state, "created");
  await assert.rejects(
    () => runtime.initialize(),
    (error: any) => error instanceof LinuxWasmError && error.code === "ERR_ENVIRONMENT_UNSUPPORTED",
  );
  assert.equal(runtime.state, "failed");
});

test("Runtime filesystem mounts, events, unmount restoration and host visibility", async () => {
  await withBrowserEnvironment(async () => {
    const { image } = await loadTestDisk({
      files: { "bin/busybox": { bytes: new TextEncoder().encode("x"), mode: 0o755 } },
      directories: ["bin", "etc"],
    });
    const runtime = new Runtime(image);
    await runtime.initialize();
    assert.equal(runtime.state, "ready");

    const store = runtime.fs._store!;
    const originalPasswd = store.view((vfs) => {
      const node: any = vfs.get("/etc/passwd");
      return new TextDecoder().decode(node.data);
    });
    const memory = new runtime.fs.MemoryFileSystem();
    runtime.fs.mount("/etc", memory);
    const baseEvents: string[] = [];
    const unsubscribe = runtime.fs.on("/etc", "file-added", (path) => baseEvents.push(path));
    assert.equal(store.view((vfs) => vfs.get("/etc/passwd")), null);

    const writePromise = memory.writeFile("/passwd", "guest:x:0:0::/root:/bin/sh\n");
    assert.deepEqual(baseEvents, []); // listeners are always asynchronous
    await writePromise;
    assert.deepEqual(baseEvents, ["/etc/passwd"]);
    assert.equal(
      store.view((vfs) => new TextDecoder().decode((vfs.get("/etc/passwd") as any).data)),
      "guest:x:0:0::/root:/bin/sh\n",
    );
    unsubscribe();
    await memory.writeFile("/passwd", "changed");
    await Promise.resolve();
    assert.deepEqual(baseEvents, ["/etc/passwd"]);

    runtime.fs.unmount("/etc");
    assert.equal(
      store.view((vfs) => new TextDecoder().decode((vfs.get("/etc/passwd") as any).data)),
      originalPasswd,
    );
    // Contents survive unmount/remount.
    assert.equal(new TextDecoder().decode(await memory.readFile("/passwd")), "changed");
    runtime.fs.mount("/etc", memory);
    assert.equal(new TextDecoder().decode(await memory.readFile("/passwd")), "changed");
    runtime.fs.unmount("/etc");

    // Shadowing a directory restores files that existed underneath it.
    const etcDirOnly = new MemoryFileSystem();
    runtime.fs.mount("/etc", etcDirOnly);
    runtime.fs.unmount("/etc");
    assert.equal(
      store.view((vfs) => (vfs.get("/etc/passwd") ? "present" : "missing")),
      "present",
    );

    assert.throws(() => runtime.fs.mount("/", new MemoryFileSystem()), (error: any) =>
      error instanceof LinuxWasmError && error.code === "ERR_INVALID_MOUNT");
    assert.throws(() => runtime.fs.mount("/proc/x", new MemoryFileSystem()), (error: any) =>
      error instanceof LinuxWasmError && error.code === "ERR_INVALID_MOUNT");
    const outer = new MemoryFileSystem();
    runtime.fs.mount("/work", outer);
    assert.throws(() => runtime.fs.mount("/work/nested", new MemoryFileSystem()), (error: any) =>
      error instanceof LinuxWasmError && error.code === "ERR_INVALID_MOUNT");
    assert.throws(() => runtime.fs.mount("/work", new MemoryFileSystem()), (error: any) =>
      error instanceof LinuxWasmError && error.code === "ERR_INVALID_MOUNT");
    runtime.fs.unmount("/work");
    assert.throws(() => runtime.fs.unmount("/work"), (error: any) =>
      error instanceof LinuxWasmError && error.code === "ERR_NOT_MOUNTED");

    // Writes to mounted memory files are visible through another view of the
    // same shared snapshot (the representation guest workers use).
    const fs = new runtime.fs.MemoryFileSystem();
    runtime.fs.mount("/tmp", fs);
    const shared = new SharedFilesystemStore(store.buffer);
    await fs.writeFile("/hello.txt", "shared");
    assert.equal(
      shared.view((vfs) => new TextDecoder().decode((vfs.get("/tmp/hello.txt") as any).data)),
      "shared",
    );

    await runtime.stop();
    assert.equal(runtime.state, "stopped");
    assert.equal((await fs.readFile("/hello.txt")).length, 6);
  });
});

test("Runtime start resolves with 127 for a missing executable and shuts down cleanly", async () => {
  await withBrowserEnvironment(async () => {
    const { image } = await loadTestDisk();
    const runtime = new Runtime(image);
    await runtime.initialize();
    const terminal = new FakeTerminal();
    const session = runtime.linkTerminal(terminal);
    const handle = session.run("/does/not/exist");
    const exitCodes: number[] = [];
    handle.onExit((code) => exitCodes.push(code));
    const startPromise = runtime.start();
    assert.equal(runtime.state, "starting");
    assert.equal(await startPromise, 127);
    assert.equal(runtime.state, "stopped");
    assert.equal(await handle.exited, 127);
    await Promise.resolve();
    assert.deepEqual(exitCodes, [127]);
    assert.equal(session.disposed, true);
    assert.equal(terminal.listenerCount(), 0);
  });
});

test("Runtime lifecycle, queued processes, terminals and exit handles", async () => {
  await withBrowserEnvironment(async () => {
    const { image } = await loadTestDisk();
    const statuses: TranspileSnapshot[] = [];
    const runtime = new Runtime(image, { onStatus: (snapshot) => statuses.push(snapshot) });
    assert.throws(
      () => runtime.linkTerminal(new FakeTerminal()),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_RUNTIME_NOT_INITIALIZED",
    );
    assert.throws(
      () => runtime.fs.mount("/tmp", new runtime.fs.MemoryFileSystem()),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_RUNTIME_NOT_INITIALIZED",
    );
    await runtime.initialize();
    assert.equal(runtime.state, "ready");
    assert.ok(statuses.length > 0);

    await assert.rejects(
      () => runtime.start(),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_NO_INIT_PROCESS",
    );
    assert.equal(runtime.state, "ready");

    const terminal = new FakeTerminal();
    const session = runtime.linkTerminal(terminal);
    assert.equal(terminal.listenerCount(), 2);
    const handle = session.run("/bin/sh", ["-c", "true"]);
    assert.equal(handle.pid, 1);
    assert.equal(session.disposed, false);
    assert.throws(
      () => session.run("/bin/sh"),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_TERMINAL_BUSY",
    );

    const exitCodes: number[] = [];
    const unsubscribe = handle.onExit((code) => exitCodes.push(code));
    assert.equal(exitCodes.length, 0);
    handle.kill();
    assert.equal(await handle.exited, 137);
    await Promise.resolve();
    assert.deepEqual(exitCodes, [137]);
    unsubscribe();
    await assert.rejects(
      () => runtime.start(),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_NO_INIT_PROCESS",
    );

    const lateCodes: number[] = [];
    handle.onExit((code) => lateCodes.push(code));
    await Promise.resolve();
    assert.deepEqual(lateCodes, [137]);

    const second = session.run("/bin/sh");
    assert.equal(second.pid, 2);
    session.write("host message");
    assert.match(terminal.output, /host message/);
    session.dispose();
    assert.equal(session.disposed, true);
    assert.equal(terminal.listenerCount(), 0);
    assert.throws(
      () => session.run("/bin/sh"),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_TERMINAL_DISPOSED",
    );
    // Disposing the session does not kill its process.
    assert.equal(second.exited instanceof Promise, true);

    const stop = runtime.stop();
    await stop;
    assert.equal(runtime.state, "stopped");
    await runtime.stop();
    assert.equal(await second.exited, 143);
    await assert.rejects(
      () => runtime.initialize(),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_RUNTIME_STOPPED",
    );
    await assert.rejects(
      () => runtime.start(),
      (error: any) => error instanceof LinuxWasmError && error.code === "ERR_RUNTIME_STOPPED",
    );
  });
});
