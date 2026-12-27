import type { DiskImage } from "./disk-image.ts";
import { LinuxWasmError } from "./errors.ts";
import { FilesystemManager, type FsEventName } from "./filesystem-manager.ts";
import { MemoryFileSystem } from "./memory-filesystem.ts";
import {
  INPUT_CAPACITY,
  STDIN_HEADER_SIZE,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
} from "./runtime/guest.ts";
import { normalizePath } from "./runtime/filesystem.ts";
import { isDiskIndex } from "./runtime/disk.ts";
import {
  ProcessLoadError,
  RuntimeEngine,
  type InitialProcessSpec,
} from "./runtime/runner.ts";
import { PROCESS_TABLE_CAPACITY } from "./runtime/process-table.ts";
import {
  TranspileStatus,
  type TranspileSnapshot,
  type TranspileStats,
} from "./runtime/status.ts";
import type { FsMutation } from "./runtime/fs-events.ts";

export type { FsEventName } from "./filesystem-manager.ts";
export type { TranspileSnapshot, TranspileStats } from "./runtime/status.ts";

export type RuntimeState =
  | "created"
  | "initializing"
  | "ready"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

export type RuntimeOptions = {
  precompile?: boolean;
  cache?: boolean;
  maxProcesses?: number;
  env?: Record<string, string>;
  cwd?: string;
  onStatus?: (snapshot: TranspileSnapshot) => void;
};

export type RunOptions = {
  cwd?: string;
  env?: Record<string, string>;
  argv0?: string;
};

export type TerminalLike = {
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onResize(
    listener: (size: { cols: number; rows: number }) => void,
  ): { dispose(): void };
};

export type ProcessHandle = {
  readonly pid: number;
  readonly exited: Promise<number>;
  onExit(listener: (code: number) => void): () => void;
  kill(): void;
};

export type TerminalSession = {
  run(
    executable: string,
    args?: readonly string[],
    options?: RunOptions,
  ): ProcessHandle;
  write(text: string): void;
  dispose(): void;
  readonly disposed: boolean;
};

const DEFAULT_ENV: Record<string, string> = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root",
  TERM: "xterm-256color",
};

function clampDim(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(65535, Math.floor(value)));
}

function normalizeEnv(env: Record<string, string> | undefined, label: string): Record<string, string> {
  if (env === undefined) return {};
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw new TypeError(`${label} must be an object`);
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key || key.includes("=") || key.includes("\0")) {
      throw new TypeError(`invalid environment variable name: ${String(key)}`);
    }
    result[key] = String(value);
  }
  return result;
}

function normalizeAbsolutePath(path: string, label: string): string {
  if (
    typeof path !== "string" ||
    !path ||
    !path.startsWith("/") ||
    path.includes("\0")
  ) {
    throw new LinuxWasmError("ERR_INVALID_PATH", `invalid ${label}: ${String(path)}`);
  }
  return normalizePath(path);
}

function stateError(state: RuntimeState, action: string): LinuxWasmError {
  if (state === "created" || state === "initializing") {
    return new LinuxWasmError(
      "ERR_RUNTIME_NOT_INITIALIZED",
      `runtime must be initialized before ${action}`,
    );
  }
  if (state === "failed") {
    return new LinuxWasmError("ERR_RUNTIME_FAILED", `runtime has failed; cannot ${action}`);
  }
  return new LinuxWasmError("ERR_RUNTIME_STOPPED", `runtime has stopped; cannot ${action}`);
}

function assertEnvironment() {
  const missing: string[] = [];
  if ((globalThis as any).crossOriginIsolated !== true) {
    missing.push("crossOriginIsolated (serve COOP/COEP headers)");
  }
  if (typeof SharedArrayBuffer === "undefined") missing.push("SharedArrayBuffer");
  if (typeof WebAssembly === "undefined") missing.push("WebAssembly");
  if (typeof Worker === "undefined") missing.push("Worker");
  if (missing.length > 0) {
    throw new LinuxWasmError(
      "ERR_ENVIRONMENT_UNSUPPORTED",
      `unsupported environment: missing ${missing.join(", ")}`,
    );
  }
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: boolean;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const result: Deferred<T> = {
    promise,
    settled: false,
    resolve(value) {
      if (result.settled) return;
      result.settled = true;
      resolve(value);
    },
    reject(error) {
      if (result.settled) return;
      result.settled = true;
      reject(error);
    },
  };
  return result;
}

type InternalProcess = {
  pid: number;
  executable: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdinBuffer: SharedArrayBuffer | null;
  session: TerminalSessionImpl | null;
  exited: boolean;
  code: number | null;
  started: boolean;
  listeners: Set<(code: number) => void>;
  exitedPromise: Promise<number>;
  resolveExited(code: number): void;
  handle: ProcessHandle;
};

class TerminalSessionImpl implements TerminalSession {
  readonly stdinBuffer: SharedArrayBuffer;
  readonly control: Int32Array;
  readonly inputBytes: Uint8Array;
  private readonly encoder = new TextEncoder();
  private readonly dataSubscription: { dispose(): void } | null;
  private readonly resizeSubscription: { dispose(): void } | null;
  private _disposed = false;
  activeProcess: InternalProcess | null = null;
  private readonly runtime: Runtime;
  private readonly terminal: TerminalLike;

  constructor(runtime: Runtime, terminal: TerminalLike) {
    this.runtime = runtime;
    this.terminal = terminal;
    this.stdinBuffer = new SharedArrayBuffer(STDIN_HEADER_SIZE + INPUT_CAPACITY);
    this.control = new Int32Array(this.stdinBuffer, 0, 4);
    this.inputBytes = new Uint8Array(this.stdinBuffer, STDIN_HEADER_SIZE);
    this.setSize(terminal.cols, terminal.rows, true);
    this.dataSubscription = terminal.onData((data) => {
      if (this._disposed) return;
      this.writeInput(data);
    });
    this.resizeSubscription = terminal.onResize(({ cols, rows }) => {
      if (this._disposed) return;
      this.setSize(cols, rows);
    });
  }

  get disposed(): boolean {
    return this._disposed;
  }

  setSize(cols: unknown, rows: unknown, allowFallback = false) {
    const fallbackCols = allowFallback ? DEFAULT_TERMINAL_COLS : Atomics.load(this.control, 2) || DEFAULT_TERMINAL_COLS;
    const fallbackRows = allowFallback ? DEFAULT_TERMINAL_ROWS : Atomics.load(this.control, 3) || DEFAULT_TERMINAL_ROWS;
    const nextCols = clampDim(cols, fallbackCols);
    const nextRows = clampDim(rows, fallbackRows);
    Atomics.store(this.control, 2, nextCols);
    Atomics.store(this.control, 3, nextRows);
  }

  private writeInput(text: string) {
    if (typeof text !== "string" || text.length === 0) return;
    const input = this.encoder.encode(text.replace(/\r\n/g, "\n"));
    const head = Atomics.load(this.control, 0) >>> 0;
    const tail = Atomics.load(this.control, 1) >>> 0;
    const used = (tail - head) >>> 0;
    if (input.length > INPUT_CAPACITY - used) {
      this._deliverOutput("stdin input buffer is full\n");
      return;
    }
    for (let i = 0; i < input.length; i++) {
      this.inputBytes[(tail + i) % INPUT_CAPACITY] = input[i];
    }
    Atomics.store(this.control, 1, (tail + input.length) | 0);
    Atomics.notify(this.control, 1);
  }

  _deliverOutput(text: string) {
    if (this._disposed || !text) return;
    try {
      this.terminal.write(text);
    } catch (error) {
      console.error("terminal write failed", error);
    }
  }

  write(text: string): void {
    if (this._disposed) return;
    this._deliverOutput(String(text));
  }

  run(
    executable: string,
    args: readonly string[] = [],
    options: RunOptions = {},
  ): ProcessHandle {
    const state = this.runtime.state;
    if (state !== "ready" && state !== "starting" && state !== "running") {
      throw stateError(state, "run a process");
    }
    if (this._disposed) {
      throw new LinuxWasmError("ERR_TERMINAL_DISPOSED", "terminal session is disposed");
    }
    if (this.activeProcess && !this.activeProcess.exited) {
      throw new LinuxWasmError("ERR_TERMINAL_BUSY", "terminal already has a running process");
    }
    if (typeof executable !== "string" || !executable || executable.includes("\0")) {
      throw new LinuxWasmError("ERR_INVALID_PATH", `invalid executable path: ${String(executable)}`);
    }
    if (!Array.isArray(args) && !(typeof args === "object" && args !== null && Symbol.iterator in args)) {
      throw new TypeError("args must be an array of strings");
    }
    const argList: string[] = [];
    for (const arg of Array.from(args as readonly unknown[])) {
      if (typeof arg !== "string") throw new TypeError("arguments must be strings");
      argList.push(arg);
    }
    if (!options || typeof options !== "object") throw new TypeError("options must be an object");
    const cwd = options.cwd === undefined
      ? this.runtime.defaultCwd
      : normalizeAbsolutePath(options.cwd, "cwd");
    const env = {
      ...this.runtime.baseEnv,
      ...normalizeEnv(options.env, "env"),
    };
    const resolvedExecutable = executable.startsWith("/")
      ? normalizePath(executable)
      : normalizePath(executable, cwd);
    if (resolvedExecutable === "/") {
      throw new LinuxWasmError("ERR_INVALID_PATH", "executable path cannot be /");
    }
    const defaultArgv0 = resolvedExecutable.split("/").filter(Boolean).pop() ?? resolvedExecutable;
    const argv0 = options.argv0 === undefined ? defaultArgv0 : String(options.argv0);
    const argv = [argv0, ...argList];
    const pid = this.runtime.allocatePid();
    const proc = this.runtime.createProcess({
      pid,
      executable: resolvedExecutable,
      argv,
      env,
      cwd,
      stdinBuffer: this.stdinBuffer,
      session: this,
    });
    this.activeProcess = proc;
    this.runtime.scheduleProcess(proc);
    return proc.handle;
  }

  _processExited(proc: InternalProcess) {
    if (this.activeProcess === proc) this.activeProcess = null;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    try {
      this.dataSubscription?.dispose();
    } catch {
      // Ignore terminal disposal errors.
    }
    try {
      this.resizeSubscription?.dispose();
    } catch {
      // Ignore terminal disposal errors.
    }
    this.runtime.sessions.delete(this);
  }
}

export class Runtime {
  readonly disk: DiskImage;
  readonly fs: FilesystemManager;
  readonly baseEnv: Record<string, string>;
  readonly defaultCwd: string;
  readonly sessions = new Set<TerminalSessionImpl>();

  private _state: RuntimeState = "created";
  private readonly options: {
    precompile: boolean;
    cache: boolean;
    maxProcesses: number;
  };
  private readonly statusController: TranspileStatus;
  private readonly statusListeners = new Set<(snapshot: TranspileSnapshot) => void>();
  private initPromise: Promise<void> | null = null;
  private pendingStart: Deferred<number> | null = null;
  private engine: RuntimeEngine | null = null;
  private readonly processes = new Map<number, InternalProcess>();
  private readonly pidSessions = new Map<number, TerminalSessionImpl>();
  private queued: InternalProcess[] = [];
  private nextPid = 1;
  private initHandled = false;
  private shutdownPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(disk: DiskImage, options: RuntimeOptions = {}) {
    if (!isDiskIndex(disk)) {
      throw new LinuxWasmError(
        "ERR_DISK_FORMAT_INVALID",
        "Runtime requires a DiskImage loaded with loadDiskImage()",
      );
    }
    if (!options || typeof options !== "object") {
      throw new TypeError("options must be an object");
    }
    if (options.onStatus !== undefined && typeof options.onStatus !== "function") {
      throw new TypeError("options.onStatus must be a function");
    }
    const maxProcesses = options.maxProcesses ?? 16;
    if (!Number.isInteger(maxProcesses) || maxProcesses < 1) {
      throw new RangeError("options.maxProcesses must be a positive integer");
    }
    const defaultCwd = options.cwd === undefined
      ? "/"
      : normalizeAbsolutePath(options.cwd, "cwd");
    this.disk = disk;
    this.defaultCwd = defaultCwd;
    this.baseEnv = {
      ...DEFAULT_ENV,
      ...normalizeEnv(options.env, "env"),
    };
    this.options = {
      precompile: options.precompile ?? true,
      cache: options.cache ?? true,
      maxProcesses,
    };
    this.statusController = new TranspileStatus((snapshot) => {
      for (const listener of [...this.statusListeners]) {
        try {
          listener(snapshot);
        } catch (error) {
          console.error("status listener failed", error);
        }
      }
    });
    if (options.onStatus) this.statusListeners.add(options.onStatus);
    this.fs = new FilesystemManager(() => this._state);
  }

  get state(): RuntimeState {
    return this._state;
  }

  get status(): TranspileSnapshot {
    return this.statusController.snapshot();
  }

  onStatus(listener: (snapshot: TranspileSnapshot) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  initialize(): Promise<void> {
    if (this._state === "ready") return Promise.resolve();
    if (this._state === "initializing" && this.initPromise) return this.initPromise;
    if (this._state === "stopped" || this._state === "failed" ||
        this._state === "stopping") {
      return Promise.reject(new LinuxWasmError("ERR_RUNTIME_STOPPED", "cannot initialize a stopped runtime"));
    }
    this._state = "initializing";
    const promise = (async () => {
      try {
        assertEnvironment();
        this.fs._initialize(this.disk);
        if (this._state === "stopping" || this._state === "stopped") {
          throw new LinuxWasmError("ERR_RUNTIME_STOPPED", "runtime was stopped during initialization");
        }
        this.statusController.setIdle("Ready");
        this._state = "ready";
      } catch (error) {
        if (this._state !== "stopped" && this._state !== "stopping") {
          this._state = "failed";
        }
        throw error;
      }
    })();
    this.initPromise = promise;
    return promise;
  }

  start(): Promise<number> {
    if (this._state === "created") {
      return this.initialize().then(() => this.start());
    }
    if (this._state === "initializing") {
      return (this.initPromise ?? this.initialize()).then(() => this.start());
    }
    if (this._state === "ready") {
      const hasInit = this.queued.some((proc) => proc.pid === 1 && !proc.exited);
      if (!hasInit) {
        return Promise.reject(new LinuxWasmError(
          "ERR_NO_INIT_PROCESS",
          "schedule at least one process with terminal.run() before start()",
        ));
      }
      return this.startInternal();
    }
    if (this._state === "starting" || this._state === "running") {
      return Promise.reject(new LinuxWasmError(
        "ERR_RUNTIME_ALREADY_STARTED",
        "runtime has already been started",
      ));
    }
    return Promise.reject(new LinuxWasmError("ERR_RUNTIME_STOPPED", "runtime has stopped"));
  }

  private startInternal(): Promise<number> {
    this._state = "starting";
    this.initHandled = false;
    this.pendingStart = deferred<number>();
    this.statusController.setLoading("Starting...");
    try {
      const store = this.fs._store;
      if (!store) throw new LinuxWasmError("ERR_RUNTIME_NOT_INITIALIZED", "filesystem store is unavailable");
      const engine = new RuntimeEngine({
        disk: this.disk,
        precompile: this.options.precompile,
        cache: this.options.cache,
        maxProcesses: this.options.maxProcesses,
        filesystemBuffer: store.buffer,
        processTableBuffer: new SharedArrayBuffer(PROCESS_TABLE_CAPACITY),
        status: this.statusController,
        allocatePid: () => this.allocatePid(),
        hooks: {
          onProcessExit: (pid, code) => this.handleEngineExit(pid, code),
          onProcessForked: (childPid, parentPid) => {
            const session = this.pidSessions.get(parentPid);
            if (session) this.pidSessions.set(childPid, session);
          },
          onOutput: (pid, text) => {
            this.pidSessions.get(pid)?._deliverOutput(text);
          },
          onFilesystemEvents: (events: FsMutation[]) => {
            this.fs._emitGuestEvents(events);
          },
          onFatal: (error) => {
            void this.shutdown("fatal", { error });
          },
        },
      });
      this.engine = engine;
      const init = this.queued.find((proc) => proc.pid === 1 && !proc.exited);
      if (!init) {
        throw new LinuxWasmError("ERR_NO_INIT_PROCESS", "no live init process is queued");
      }
      this.queued = this.queued.filter((proc) => proc !== init);
      void this.boot(engine, init).catch((error) => {
        void this.shutdown("fatal", { error: error instanceof Error ? error : new Error(String(error)) });
      });
    } catch (error) {
      void this.shutdown("fatal", { error: error instanceof Error ? error : new Error(String(error)) });
    }
    return this.pendingStart.promise;
  }

  private async boot(engine: RuntimeEngine, init: InternalProcess) {
    if (this._state !== "starting") return;
    try {
      await engine.spawnTopLevel(this.specFor(init), 0);
      init.started = true;
      if (init.exited) engine.killProcess(init.pid, init.code ?? 137);
    } catch (error) {
      if (init.exited) return;
      if (!(error instanceof ProcessLoadError)) {
        console.error("Failed to start init process", error);
      }
      const code = error instanceof ProcessLoadError ? error.exitCode : 126;
      this.completeProcessExit(init, code);
      return;
    }
    if (this._state !== "starting") return;
    this._state = "running";
    this.statusController.setIdle("Ready");
    while (this._state === "running") {
      const next = this.queued.shift();
      if (!next) break;
      if (next.exited) continue;
      await this.launchTopLevel(engine, next, 1);
    }
  }

  private async launchTopLevel(engine: RuntimeEngine, proc: InternalProcess, parentPid: number) {
    if (proc.exited) return;
    try {
      await engine.spawnTopLevel(this.specFor(proc), parentPid);
      proc.started = true;
      if (proc.exited) engine.killProcess(proc.pid, proc.code ?? 137);
    } catch (error) {
      if (proc.exited) return;
      if (!(error instanceof ProcessLoadError)) {
        console.error("Failed to start process", error);
      }
      const code = error instanceof ProcessLoadError ? error.exitCode : 126;
      this.completeProcessExit(proc, code);
    }
  }

  private specFor(proc: InternalProcess): InitialProcessSpec {
    return {
      pid: proc.pid,
      executable: proc.executable,
      argv: proc.argv,
      env: proc.env,
      cwd: proc.cwd,
      stdinBuffer: proc.stdinBuffer,
    };
  }

  allocatePid(): number {
    return this.nextPid++;
  }

  createProcess(input: {
    pid: number;
    executable: string;
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    stdinBuffer: SharedArrayBuffer | null;
    session: TerminalSessionImpl | null;
  }): InternalProcess {
    let resolveExited!: (code: number) => void;
    const exitedPromise = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    const proc: InternalProcess = {
      pid: input.pid,
      executable: input.executable,
      argv: input.argv,
      env: input.env,
      cwd: input.cwd,
      stdinBuffer: input.stdinBuffer,
      session: input.session,
      exited: false,
      code: null,
      started: false,
      listeners: new Set(),
      exitedPromise,
      resolveExited,
      handle: null as unknown as ProcessHandle,
    };
    const handle: ProcessHandle = {
      pid: proc.pid,
      exited: exitedPromise,
      onExit: (listener) => {
        if (typeof listener !== "function") throw new TypeError("onExit listener must be a function");
        if (proc.exited) {
          const code = proc.code ?? 0;
          let active = true;
          queueMicrotask(() => {
            if (!active) return;
            try {
              listener(code);
            } catch (error) {
              console.error("process exit listener failed", error);
            }
          });
          return () => {
            active = false;
          };
        }
        proc.listeners.add(listener);
        return () => {
          proc.listeners.delete(listener);
        };
      },
      kill: () => {
        this.killProcess(proc);
      },
    };
    proc.handle = handle;
    this.processes.set(proc.pid, proc);
    if (proc.session) this.pidSessions.set(proc.pid, proc.session);
    return proc;
  }

  scheduleProcess(proc: InternalProcess) {
    if (this._state === "ready" || this._state === "starting") {
      this.queued.push(proc);
      return;
    }
    if (this._state === "running" && this.engine) {
      void this.launchTopLevel(this.engine, proc, 1);
      return;
    }
    this.completeProcessExit(proc, 143);
  }

  private killProcess(proc: InternalProcess) {
    if (proc.exited) return;
    if (!proc.started) {
      this.queued = this.queued.filter((queued) => queued !== proc);
      this.completeProcessExit(proc, 137);
      return;
    }
    if (this.engine) {
      this.engine.killProcess(proc.pid, 137);
    } else {
      this.completeProcessExit(proc, 137);
    }
  }

  private handleEngineExit(pid: number, code: number) {
    const proc = this.processes.get(pid);
    if (proc) {
      this.completeProcessExit(proc, code);
    } else {
      this.pidSessions.delete(pid);
    }
  }

  private completeProcessExit(proc: InternalProcess, code: number, force = false) {
    if (proc.exited) return;
    proc.exited = true;
    proc.code = code;
    this.processes.delete(proc.pid);
    if (this.pidSessions.get(proc.pid) === proc.session) {
      this.pidSessions.delete(proc.pid);
    }
    proc.session?._processExited(proc);
    proc.resolveExited(code);
    const listeners = [...proc.listeners];
    proc.listeners.clear();
    for (const listener of listeners) {
      queueMicrotask(() => {
        try {
          listener(code);
        } catch (error) {
          console.error("process exit listener failed", error);
        }
      });
    }
    if (proc.pid === 1 && !this.initHandled && !force) {
      if (this._state === "starting" || this._state === "running" ||
          this._state === "stopping") {
        this.initHandled = true;
        void this.shutdown("init-exit", { code });
      }
    }
  }

  private disposeSessions() {
    for (const session of [...this.sessions]) {
      session.dispose();
    }
  }

  private settleStart(result: { code: number } | { error: Error }) {
    const pending = this.pendingStart;
    if (!pending || pending.settled) return;
    if ("error" in result) pending.reject(result.error);
    else pending.resolve(result.code);
  }

  private shutdown(
    kind: "init-exit" | "stop" | "fatal",
    data: { code?: number; error?: Error } | null,
  ): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.initHandled = true;
    this.queued.length = 0;
    if (kind === "stop") {
      if (this._state !== "failed") this._state = "stopping";
    } else if (kind === "fatal") {
      this._state = "failed";
    } else if (this._state !== "failed") {
      this._state = "stopping";
    }
    const promise = (async () => {
      const engine = this.engine;
      if (engine) {
        if (!engine.isClosed) engine.stopAll(143);
        try {
          await engine.close();
        } catch {
          // Ignore teardown errors.
        }
      }
      for (const proc of [...this.processes.values()]) {
        this.completeProcessExit(proc, 143, true);
      }
      this.disposeSessions();
      this.fs._shutdown();
      this.engine = null;
      if (kind === "fatal") {
        this._state = "failed";
        this.statusController.finish("Guest error");
        this.settleStart({ error: data?.error ?? new Error("runtime failed") });
      } else if (kind === "stop") {
        if (this._state !== "failed") this._state = "stopped";
        this.statusController.finish("Stopped");
        this.settleStart({ code: 143 });
      } else {
        if (this._state !== "failed") this._state = "stopped";
        this.statusController.finish(`Exited with status ${data?.code ?? 0}`);
        this.settleStart({ code: data?.code ?? 0 });
      }
    })();
    this.shutdownPromise = promise;
    return promise;
  }

  stop(): Promise<void> {
    if (this.shutdownPromise) {
      if (!this.stopPromise) this.stopPromise = this.shutdownPromise.then(() => {});
      return this.stopPromise;
    }
    if (this._state === "stopped") return Promise.resolve();
    const promise = this.shutdown("stop", null);
    this.stopPromise = promise;
    return promise;
  }

  linkTerminal(terminal: TerminalLike): TerminalSession {
    const state = this._state;
    if (state === "created" || state === "initializing") {
      throw stateError(state, "link a terminal");
    }
    if (state === "stopping" || state === "stopped" || state === "failed") {
      throw stateError(state, "link a terminal");
    }
    if (
      !terminal ||
      typeof terminal !== "object" ||
      typeof terminal.write !== "function" ||
      typeof terminal.onData !== "function" ||
      typeof terminal.onResize !== "function"
    ) {
      throw new TypeError("terminal must implement write(), onData(), and onResize()");
    }
    const session = new TerminalSessionImpl(this, terminal);
    this.sessions.add(session);
    return session;
  }
}

export { MemoryFileSystem };
