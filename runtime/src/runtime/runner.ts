import { lift } from '../compiler/remill.ts';
import { compile } from '../compiler/compile.ts';
import { loadElf, planLoad } from './linux.ts';
import { MAX_LAZY_FILE_SIZE } from './filesystem.ts';
import { PROCESS_TABLE_CAPACITY, ProcessTableWriter, processComm } from './process-table.ts';
import { diskEntryPath, resolveDiskPath, readDiskFile, type DiskIndex } from './disk.ts';
import { binaryFingerprint, functionCacheKey, openFunctionCache } from '../cache/function-cache.ts';
import { loadPrecompiledBundle, precompiledFunction, rebasePrecompiledModule } from '../cache/precompiled-cache.ts';
import { TranspileStatus } from './status.ts';
import type { FsMutation } from './fs-events.ts';

const PRECOMPILED_BASES_CAPACITY = 4 << 20;

export async function liftFunction(code, pc, ranges) {
  // Lift from a window around pc. Calls that leave it become imports.
  const at = Number(pc - code.addr);
  if (at < 0 || at >= code.bytes.length) throw new Error(`0x${pc.toString(16)} is not code`);
  let start = Math.max(0, at - 4096);
  let end = Math.min(code.bytes.length, at + 16384);
  const range = functionRange(ranges, pc);
  if (range) {
    start = Math.max(start, Number(range.start - code.addr));
    end = Math.min(end, Number(range.end - code.addr));
  }
  const bytes = code.bytes.subarray(start, end);
  const hex = Array.from(bytes, (b: number) => b.toString(16).padStart(2, '0')).join('');
  return lift(hex, Number(code.addr) + start, Number(pc));
}

export async function translate(code, pc, base, ranges, selfImport = null) {
  const ir = await liftFunction(code, pc, ranges);
  const name = `sub_${pc.toString(16)}`;
  const define = new RegExp(`define ptr @${name}\\(`);
  if (!define.test(ir)) return compile(ir, name, base);
  // Keep guest calls (including self-recursion) behind dispatch. A direct
  // wasm call would return to the caller when the callee takes an indirect
  // jump, leaving the guest stack frame and call continuation out of sync.
  const body = `__lifted_body_${pc.toString(16)}`;
  const importName = selfImport ?? name;
  let rewritten = ir.replace(define, `define ptr @${body}(`);
  if (importName !== name) {
    const references = new RegExp(`@${name}(?![0-9a-fA-F])`, 'g');
    rewritten = rewritten.replace(references, `@${importName}`);
  }
  rewritten += `\ndeclare ptr @${importName}(ptr noalias, i64, ptr noalias)\n`;
  return compile(rewritten, body, base);
}

function functionRange(ranges, pc) {
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].start <= pc) low = middle + 1;
    else high = middle;
  }
  for (let i = low - 1; i >= 0; i--)
    if (pc < ranges[i].end) return ranges[i];
  return null;
}

/** Function names and address ranges from the ELF symbol table. */
export function symbols(v) {
  const names = new Map();
  const sources = new Map();
  const ranges = [];
  const u64 = (o) => Number(v.getBigUint64(o, true));
  const section = (i) => u64(40) + i * v.getUint16(58, true);
  for (let i = 0; i < v.getUint16(60, true); i++) {
    const s = section(i);
    const sectionType = v.getUint32(s + 4, true);
    if (sectionType !== 2 && sectionType !== 11) continue; // SHT_SYMTAB, SHT_DYNSYM
    const strings = u64(section(v.getUint32(s + 40, true)) + 24);
    let currentFile = '';
    for (let p = u64(s + 24); p < u64(s + 24) + u64(s + 32); p += 24) {
      const info = v.getUint8(p + 4);
      const type = info & 15;
      if (type !== 2 && type !== 4) continue; // STT_FUNC, STT_FILE
      let name = '';
      for (let o = strings + v.getUint32(p, true); v.getUint8(o); o++)
        name += String.fromCharCode(v.getUint8(o));
      if (type === 4) {
        currentFile = name;
        continue;
      }
      const start = v.getBigUint64(p + 8, true);
      const size = v.getBigUint64(p + 16, true);
      names.set(start, name);
      const source = (info >> 4) === 0 && currentFile ? currentFile : '';
      if (source) sources.set(start, source);
      if (size > 0n && !ranges.some((range) => range.start === start && range.end === start + size)) {
        ranges.push({ start, end: start + size, name, source });
      }
    }
  }
  ranges.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return { names, sources, ranges };
}

/** Human-readable name and location for a guest address in an image. */
function describeFunction(image, imageId, pc) {
  const exact = image.symbols.names.get(pc);
  const range = exact ? null : functionRange(image.symbols.ranges, pc);
  const name = exact || range?.name;
  const offset = !exact && range ? pc - range.start : 0n;
  const location = name
    ? `${name}${offset > 0n ? `+0x${offset.toString(16)}` : ''}`
    : `sub_${pc.toString(16)}`;
  const source = image.symbols.sources?.get(pc) || range?.source;
  const details = [`0x${pc.toString(16)}`, source, imageId].filter(Boolean).join(', ');
  return `${location} (${details})`;
}

/** Precache spec for a .disk entry: a hashed byte range in the .disk file. */
function diskPrecacheSpec(disk: DiskIndex, absolutePath: string) {
  let path = absolutePath;
  try {
    path = resolveDiskPath(disk, absolutePath).path;
  } catch {
    return null;
  }
  const precached = diskEntryPath(disk, path)?.precached;
  return precached
    ? { url: disk.source, hash: precached.hash, offset: precached.offset, length: precached.length }
    : null;
}

function formatBytes(bytes: number) {
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  if (bytes >= 1 << 10) return `${(bytes / (1 << 10)).toFixed(1)} KB`;
  return `${bytes} B`;
}

function preloadProgress(loaded: number, total: number | null) {
  if (total) {
    const percent = Math.min(100, Math.floor(loaded * 100 / total));
    return `Downloading precompiled functions: ${percent}% (${formatBytes(loaded)} / ${formatBytes(total)})`;
  }
  return `Downloading precompiled functions: ${formatBytes(loaded)}`;
}

export class ProcessLoadError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 126) {
    super(message);
    this.name = 'ProcessLoadError';
    this.exitCode = exitCode;
  }
}

export type InitialProcessSpec = {
  pid: number;
  executable: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdinBuffer: SharedArrayBuffer | null;
};

export type RuntimeEngineHooks = {
  onProcessExit(pid: number, code: number): void;
  onProcessForked?(childPid: number, parentPid: number): void;
  onOutput(pid: number, text: string): void;
  onFilesystemEvents?(events: FsMutation[]): void;
  onFatal?(error: Error): void;
};

export type RuntimeEngineOptions = {
  disk: DiskIndex;
  precompile: boolean;
  cache: boolean;
  maxProcesses: number;
  filesystemBuffer: SharedArrayBuffer;
  processTableBuffer: SharedArrayBuffer;
  status: TranspileStatus;
  hooks: RuntimeEngineHooks;
  allocatePid(): number;
};

type LaunchData = {
  segments: any[];
  entry: bigint;
  phdr: any;
  imageId: string;
};

type ImageRegistry = { images: Map<string, any>; ranges: any[] };

type WorkerContext = {
  pid: number;
  worker: Worker;
  ctrl: Int32Array;
  shared: Uint8Array;
  processControl: SharedArrayBuffer | null;
  parentSignal: SharedArrayBuffer | null;
  vforkSignal: SharedArrayBuffer | null;
  registry: ImageRegistry;
  launch: LaunchData;
  stdinBuffer: SharedArrayBuffer | null;
  parentPid: number;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  exited: boolean;
};

type PreparedExecutable = {
  initialImageId: string;
  launch: LaunchData;
  entry: bigint;
  segments: any[];
  phdr: any;
  registry: ImageRegistry;
  image: any;
};

type DiskFileRecord = {
  canonical: string;
  bytes: Promise<Uint8Array>;
  buffer: Promise<ArrayBuffer>;
  elf: Promise<{ image: any | null; symbols: any | null; fingerprint: Promise<string> }> | null;
  precached: Promise<any> | null;
};

/**
 * Browser worker/compiler engine behind the public Runtime class. It owns the
 * PID-keyed workers, lazily fetched disk files, function/precompiled caches,
 * and the status reporter.
 */
export class RuntimeEngine {
  private readonly disk: DiskIndex;
  private readonly options: RuntimeEngineOptions;
  private readonly hooks: RuntimeEngineHooks;
  private readonly status: TranspileStatus;
  private readonly processTable: ProcessTableWriter;
  private readonly fileCache = new Map<string, DiskFileRecord>();
  private readonly workers = new Map<Worker, WorkerContext>();
  private readonly processes = new Map<number, WorkerContext>();
  private precompiledAvailable = 0;
  private compiledCount = 0;
  private cachedCount = 0;
  private precompiledCount = 0;
  private totalCompileMs = 0;
  private cacheReady: Promise<any> | null = null;
  private functionCache: any = null;
  private cacheDisabled: boolean;
  private closed = false;

  constructor(options: RuntimeEngineOptions) {
    this.options = options;
    // DiskImage loaded by loadDiskImage() has methods (readFile/resolve) and
    // cannot be structured-cloned into a Worker. Workers only need the plain
    // index data, so keep an index-only copy.
    this.disk = {
      type: "disk",
      format: 1,
      source: options.disk.source,
      chunkSize: options.disk.chunkSize,
      entries: options.disk.entries,
    };
    this.hooks = options.hooks;
    this.status = options.status;
    this.processTable = new ProcessTableWriter(options.processTableBuffer);
    this.cacheDisabled = !options.cache;
  }

  get processCount(): number {
    return this.workers.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private createRegistry(): ImageRegistry {
    return { images: new Map(), ranges: [] };
  }

  private cloneRegistry(registry: ImageRegistry): ImageRegistry {
    return { images: new Map(registry.images), ranges: [...registry.ranges] };
  }

  private async binaryHashOf(record: DiskFileRecord): Promise<string> {
    const info = await this.getElfInfo(record);
    return info.fingerprint;
  }

  private getDiskFile(path: string): DiskFileRecord {
    const { path: canonical } = resolveDiskPath(this.disk, path);
    let record = this.fileCache.get(canonical);
    if (!record) {
      const bytes = readDiskFile(this.disk, canonical).catch((error) => {
        this.fileCache.delete(canonical);
        throw error;
      });
      const buffer = bytes.then((value) =>
        value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
          ? (value.buffer as ArrayBuffer)
          : (value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer));
      record = { canonical, bytes, buffer, elf: null, precached: null };
      this.fileCache.set(canonical, record);
    }
    return record;
  }

  private getElfInfo(record: DiskFileRecord) {
    if (!record.elf) {
      record.elf = (async () => {
        const buffer = await record.buffer;
        let image = null;
        let elfSymbols = null;
        try {
          image = loadElf(buffer);
          elfSymbols = symbols(new DataView(buffer));
        } catch { /* not an ELF file */ }
        return {
          image,
          symbols: elfSymbols,
          fingerprint: image ? binaryFingerprint(buffer) : Promise.resolve(''),
        };
      })();
    }
    return record.elf;
  }

  private getPrecached(record: DiskFileRecord, subject = '') {
    if (!this.options.precompile) return Promise.resolve(null);
    if (!record.precached) {
      const spec = diskPrecacheSpec(this.disk, record.canonical);
      if (!spec) {
        record.precached = Promise.resolve(null);
      } else {
        record.precached = (async () => {
          try {
            const binaryHash = await this.binaryHashOf(record);
            return await this.loadPrecached(spec, binaryHash, subject);
          } catch (error) {
            console.warn(`Precompiled functions warning: ${(error as Error).message}`);
            return null;
          }
        })();
      }
    }
    return record.precached;
  }

  private async loadPrecached(spec: any, binaryHash: string, subject = '') {
    if (spec === null || spec === undefined) return null;
    const activity = this.status.begin('Downloading precompiled functions...');
    let lastLogged = '';
    let bundle;
    try {
      bundle = await loadPrecompiledBundle(
        spec,
        await binaryHash,
        (loaded, totalBytes) => {
          const message = preloadProgress(loaded, totalBytes);
          this.status.update(activity, message);
          if (message !== lastLogged) {
            lastLogged = message;
            console.info(message);
          }
        },
        (warning) => console.warn(`Precompiled functions warning: ${warning}`),
        { cache: this.options.cache },
      );
    } catch (error) {
      this.status.end(activity, 'Precompiled functions unavailable');
      throw error;
    }
    if (bundle) {
      this.precompiledAvailable += bundle.functions.size;
      const message = `Loaded ${bundle.functions.size} precompiled functions${subject ? ` for ${subject}` : ''}`;
      console.info(`${message}.`);
      this.updateStats({ precompiledAvailable: this.precompiledAvailable });
      this.status.end(activity, message);
    } else {
      this.status.end(activity, 'Precompiled functions unavailable');
    }
    return bundle;
  }

  private async prepareExecutable(executable: string): Promise<PreparedExecutable> {
    let resolved;
    try {
      resolved = resolveDiskPath(this.disk, executable);
    } catch (error) {
      throw new ProcessLoadError(
        error instanceof Error ? error.message : String(error), 127);
    }
    const initialImageId = `/${resolved.path}`;
    const initialRecord = this.getDiskFile(initialImageId);
    const initialInfo = await this.getElfInfo(initialRecord);
    const image = initialInfo.image;
    if (!image) throw new ProcessLoadError(`${initialImageId}: not an ELF file`, 126);
    let interpImage = null;
    let interpRecord: DiskFileRecord | null = null;
    let interpInfo: Awaited<ReturnType<RuntimeEngine['getElfInfo']>> | null = null;
    if (image.interp) {
      interpRecord = this.getDiskFile(image.interp);
      interpInfo = await this.getElfInfo(interpRecord);
      if (!interpInfo.image) {
        throw new ProcessLoadError(`${image.interp}: not an ELF file`, 126);
      }
      interpImage = interpInfo.image;
    }
    const plan = planLoad(image, interpImage);
    const initialPrecached = await this.getPrecached(initialRecord);
    let interpPrecached = null;
    if (interpRecord) {
      interpPrecached = await this.getPrecached(interpRecord, image.interp);
    }
    const registry = this.createRegistry();
    registry.images.set(initialImageId, {
      code: { addr: plan.mainBias + image.code.addr, bytes: image.code.bytes },
      bias: plan.mainBias,
      fingerprint: initialInfo.fingerprint,
      symbols: initialInfo.symbols,
      precached: initialPrecached,
    });
    this.registerElfRanges(registry, initialImageId, image, plan.mainBias,
      initialPrecached, initialInfo);
    if (interpImage && interpInfo) {
      registry.images.set(image.interp, {
        code: { addr: plan.interpBias + interpImage.code.addr, bytes: interpImage.code.bytes },
        bias: plan.interpBias,
        fingerprint: interpInfo.fingerprint,
        symbols: interpInfo.symbols,
        precached: interpPrecached,
      });
      this.registerElfRanges(registry, image.interp, interpImage, plan.interpBias,
        interpPrecached, interpInfo);
    }
    return {
      initialImageId,
      launch: {
        segments: plan.segments,
        entry: plan.entry,
        phdr: plan.phdr,
        imageId: initialImageId,
      },
      entry: plan.entry,
      segments: plan.segments,
      phdr: plan.phdr,
      registry,
      image,
    };
  }

  private registerElfRanges(
    registry: ImageRegistry,
    imageId: string,
    elf: any,
    bias: bigint,
    precached: any,
    info: { symbols: any | null; fingerprint: Promise<string> },
  ) {
    const elfSymbols = info.symbols;
    const fingerprint = info.fingerprint;
    for (const segment of elf.segments) {
      if (!(segment.flags & 1) || !segment.bytes.length) continue;
      const start = bias + segment.addr;
      const end = start + BigInt(segment.bytes.length);
      if (registry.ranges.some((range) => range.start === start && range.end === end)) continue;
      registry.ranges.push({
        imageId,
        start,
        end,
        bias,
        code: { addr: start, bytes: segment.bytes },
        fingerprint,
        symbols: elfSymbols,
        precached,
      });
    }
  }

  private updateStats(extra?: Record<string, number>) {
    this.status.setStats({
      precompiledAvailable: this.precompiledAvailable,
      precompiledHits: this.precompiledCount,
      cacheHits: this.cachedCount,
      onDemandCompiled: this.compiledCount,
      compileMs: this.totalCompileMs,
      translations: this.compiledCount + this.cachedCount + this.precompiledCount,
      processes: this.workers.size,
      ...(extra ?? {}),
    });
  }

  private getCacheReady() {
    if (!this.options.cache || this.cacheDisabled) return Promise.resolve(null);
    if (!this.cacheReady) {
      this.cacheReady = openFunctionCache()
        .catch((error) => {
          console.warn(`Function cache unavailable: ${error.message}\n`);
          this.cacheDisabled = true;
          return null;
        });
    }
    return this.cacheReady;
  }

  private startWorker(params: {
    pid: number;
    snapshot?: any;
    processControl?: SharedArrayBuffer | null;
    parentSignal?: SharedArrayBuffer | null;
    vforkSignal?: SharedArrayBuffer | null;
    registry: ImageRegistry;
    launch: LaunchData;
    stdinBuffer: SharedArrayBuffer | null;
    parentPid: number;
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    processControlExtra?: any;
  }) {
    const ctrl = new Int32Array(new SharedArrayBuffer(24));
    const shared = new Uint8Array(new SharedArrayBuffer(16 << 20));
    const worker = new Worker(new URL('./guest-worker.ts', import.meta.url), { type: 'module' });
    const context: WorkerContext = {
      pid: params.pid,
      worker,
      ctrl,
      shared,
      processControl: params.processControl ?? null,
      parentSignal: params.parentSignal ?? null,
      vforkSignal: params.vforkSignal ?? null,
      registry: params.registry,
      launch: params.launch,
      stdinBuffer: params.stdinBuffer,
      parentPid: params.parentPid,
      argv: params.argv,
      env: params.env,
      cwd: params.cwd,
      exited: false,
    };
    if (params.snapshot) {
      const process = params.snapshot.process;
      this.processTable.upsert({
        pid: params.pid,
        ppid: process.parentPid ?? 0,
        pgid: process.processGroup ?? params.pid,
        sid: process.processGroup ?? params.pid,
        argv: process.argv ?? [],
        imageId: process.imageId ?? '',
        comm: processComm(process.imageId ?? '', process.argv ?? []),
        cwd: process.cwd ?? '/',
      });
    } else {
      this.processTable.upsert({
        pid: params.pid,
        ppid: params.parentPid,
        pgid: params.pid,
        sid: params.pid,
        argv: params.argv,
        imageId: params.launch.imageId,
        comm: processComm(params.launch.imageId, params.argv),
        cwd: params.cwd,
      });
    }
    this.workers.set(worker, context);
    this.processes.set(params.pid, context);
    this.updateStats();

    worker.onerror = (event) => {
      const message = event.message || 'worker error';
      console.error(`Process ${params.pid} worker error: ${message}\n`);
      if (params.pid === 1) {
        this.hooks.onFatal?.(new Error(message));
      }
      this.finishWorker(context, 127);
    };

    worker.onmessage = async ({ data }) => {
      const updateProcess = (info) => {
        if (!info) return;
        this.processTable.update(params.pid, {
          ppid: info.ppid,
          pgid: info.pgid,
          argv: info.argv,
          imageId: info.imageId,
          comm: info.comm,
          cwd: info.cwd,
        });
      };
      if (data.type === 'executing') {
        updateProcess(data.info);
        this.status.setExecuting(context, data.application);
        return;
      }
      if (data.type === 'process-info') {
        updateProcess(data.info);
        return;
      }
      if (data.type === 'out') {
        this.hooks.onOutput(params.pid, data.text);
        return;
      }
      if (data.type === 'fs-events') {
        this.hooks.onFilesystemEvents?.(data.events ?? []);
        return;
      }
      if (data.type === 'map-file') {
        const responseControl = new Int32Array(data.response, 0, 4);
        try {
          const record = this.getDiskFile(data.path);
          const info = await this.getElfInfo(record);
          const elf = info.image;
          if (elf) {
            const addr = BigInt(data.addr), offset = BigInt(data.offset), length = BigInt(data.length);
            let overlaps = false;
            for (const segment of elf.segments) {
              if (!(segment.flags & 1)) continue;
              const segStart = BigInt(segment.offset);
              const segEnd = segStart + BigInt(segment.bytes.length);
              if (segEnd <= offset || segStart >= offset + length) continue;
              overlaps = true;
              break;
            }
            if (overlaps) {
              const precached = await this.getPrecached(record, data.path);
              this.registerElfRanges(context.registry, data.path, elf,
                addr - offset, precached, info);
            }
          }
        } catch (error) {
          console.warn(`map-file ${data.path} failed: ${(error as Error).message}\n`);
        }
        Atomics.store(responseControl, 0, 1);
        Atomics.notify(responseControl, 0);
        return;
      }
      if (data.type === 'load-file') {
        const responseControl = new Int32Array(data.response, 0, 4);
        const activity = this.status.begin(`Loading ${data.path}...`);
        let errno = 5;
        let precompiledBases = [];
        try {
          if (data.url !== this.disk.source) {
            errno = 2;
            throw new Error(`unlisted disk file: ${data.path}`);
          }
          let record: DiskFileRecord;
          try {
            record = this.getDiskFile(data.path);
          } catch {
            errno = 2;
            throw new Error(`unlisted disk file: ${data.path}`);
          }
          this.status.update(activity, `Loading ${data.path}...`);
          const bytes = await record.bytes;
          if (bytes.length > MAX_LAZY_FILE_SIZE) {
            errno = 27;
            throw new Error(`${data.path} exceeds the ${MAX_LAZY_FILE_SIZE}-byte lazy-file limit`);
          }
          if (data.executable) {
            try {
              const info = await this.getElfInfo(record);
              const executable = info.image;
              if (!executable) throw new Error('not an ELF file');
              const fingerprint = info.fingerprint;
              const precached = await this.getPrecached(record, data.path);
              let execInterp: any = null;
              let execInterpInfo: any = null;
              let execInterpRecord: DiskFileRecord | null = null;
              if (executable.interp) {
                execInterpRecord = this.getDiskFile(executable.interp);
                execInterpInfo = await this.getElfInfo(execInterpRecord);
                if (!execInterpInfo.image) throw new Error(`${executable.interp}: not an ELF file`);
                execInterp = execInterpInfo.image;
              }
              const execPlan = planLoad(executable, execInterp);
              precompiledBases = [];
              const registry = this.createRegistry();
              context.registry = registry;
              registry.images.set(data.path, {
                code: { addr: execPlan.mainBias + executable.code.addr, bytes: executable.code.bytes },
                bias: execPlan.mainBias,
                fingerprint,
                symbols: info.symbols,
                precached,
              });
              this.registerElfRanges(registry, data.path, executable, execPlan.mainBias,
                precached, info);
              if (execInterp && execInterpInfo && execInterpRecord) {
                const interpPrecached = await this.getPrecached(execInterpRecord, executable.interp);
                registry.images.set(executable.interp, {
                  code: { addr: execPlan.interpBias + execInterp.code.addr, bytes: execInterp.code.bytes },
                  bias: execPlan.interpBias,
                  fingerprint: execInterpInfo.fingerprint,
                  symbols: execInterpInfo.symbols,
                  precached: interpPrecached,
                });
                this.registerElfRanges(registry, executable.interp, execInterp,
                  execPlan.interpBias, interpPrecached, execInterpInfo);
              }
              context.launch = {
                segments: execPlan.segments,
                entry: execPlan.entry,
                phdr: execPlan.phdr,
                imageId: data.path,
              };
            } catch (error) {
              errno = 8;
              throw new Error(`${data.path} cannot be executed: ${(error as Error).message}`);
            }
          }
          new Uint8Array(data.response, 16).set(bytes);
          Atomics.store(responseControl, 1, bytes.length);
          Atomics.store(responseControl, 2, 0);
          let metadata = new TextEncoder().encode(JSON.stringify(precompiledBases));
          if (metadata.length > PRECOMPILED_BASES_CAPACITY) {
            console.warn(`Warning: too many precompiled functions for ${data.path}; using on-demand compilation.\n`);
            precompiledBases = [];
            metadata = new TextEncoder().encode('[]');
            const loadedImage = context.registry.images.get(data.path);
            if (loadedImage) loadedImage.precached = null;
          }
          new Uint8Array(data.response, 16 + bytes.length, metadata.length).set(metadata);
          Atomics.store(responseControl, 3, metadata.length);
          Atomics.store(responseControl, 0, 1);
          this.status.end(activity, `Loaded ${data.path}`);
        } catch (error) {
          console.error(`Unable to load ${data.path}: ${(error as Error).message}\n`);
          Atomics.store(responseControl, 1, 0);
          Atomics.store(responseControl, 2, errno);
          Atomics.store(responseControl, 0, 2);
          this.status.end(activity, `Failed to load ${data.path}`);
        }
        Atomics.notify(responseControl, 0);
        return;
      }
      if (data.type === 'fork') {
        const reply = new Int32Array(data.reply);
        if (this.workers.size >= this.options.maxProcesses) {
          Atomics.store(reply, 1, -11);
        } else {
          try {
            const childPid = this.options.allocatePid();
            data.snapshot.process.pid = childPid;
            this.startWorker({
              pid: childPid,
              snapshot: data.snapshot,
              processControl: data.childStatus,
              parentSignal: data.notifyParent,
              vforkSignal: data.vforkSignal ?? null,
              registry: this.cloneRegistry(context.registry),
              launch: context.launch,
              stdinBuffer: context.stdinBuffer,
              parentPid: params.pid,
              argv: data.snapshot.process.argv ?? [],
              env: data.snapshot.process.env ?? context.env,
              cwd: data.snapshot.process.cwd ?? '/',
            });
            this.hooks.onProcessForked?.(childPid, params.pid);
            Atomics.store(reply, 1, childPid);
          } catch (error) {
            console.error(`Could not start child process: ${(error as Error).message}\n`);
            Atomics.store(reply, 1, -11);
          }
        }
        Atomics.store(reply, 0, 1);
        Atomics.notify(reply, 0);
        return;
      }
      if (data.type === 'exit') {
        this.finishWorker(context, data.status);
        return;
      }
      if (data.type === 'error') {
        if (params.pid === 1) {
          this.hooks.onFatal?.(new Error(data.message));
        } else {
          console.error(`Child process ${params.pid} failed: ${data.message}\n`);
        }
        this.finishWorker(context, 127);
        return;
      }
      try {
        const range = [...context.registry.ranges].reverse()
          .find((entry) => data.pc >= entry.start && data.pc < entry.end);
        const targetImage = range ?? context.registry.images.get(data.imageId);
        if (!targetImage) throw new Error(`no loaded executable image ${data.imageId}`);
        const label = describeFunction(targetImage, range?.imageId ?? data.imageId, data.pc);
        const activity = this.status.begin(`Translating ${label}...`);
        let outcome = `Translated ${label}`;
        try {
          const imageFingerprint = await targetImage.fingerprint;
          if (!this.functionCache && !this.cacheDisabled && !this.closed) {
            const ready = await this.getCacheReady();
            if (ready) this.functionCache = ready;
            else this.cacheDisabled = true;
          }
          const key = functionCacheKey(imageFingerprint, data.pc, data.base);
          let wasm = null;
          const targetBias = targetImage.bias ?? 0n;
          const precached = precompiledFunction(targetImage.precached, data.pc - targetBias);
          if (precached) {
            wasm = rebasePrecompiledModule(
              precached.bytes, precached.memoryBase, Number(data.base));
            this.precompiledCount++;
            outcome = `Precompiled: ${label}`;
          }
          if (this.functionCache && !this.cacheDisabled) {
            if (!wasm) {
              this.status.update(activity, `Reading cached ${label}...`);
              try {
                wasm = await this.functionCache.get(key);
              } catch (error) {
                this.cacheDisabled = true;
                console.error(`Function cache read failed: ${(error as Error).message}\n`);
              }
            }
          }
          if (wasm && !precached) {
            this.cachedCount++;
            outcome = `Cached: ${label}`;
          } else if (!wasm) {
            this.status.update(activity, `Compiling ${label}...`);
            const started = performance.now();
            wasm = await translate(targetImage.code, data.pc, data.base, targetImage.symbols.ranges);
            this.totalCompileMs += performance.now() - started;
            this.compiledCount++;
            outcome = `Compiled ${this.compiledCount} on demand: ${label}`;
            console.log(outcome);
            this.updateStats();
            if (this.functionCache && !this.cacheDisabled) {
              try {
                await this.functionCache.put(key, wasm);
              } catch (error) {
                this.cacheDisabled = true;
                console.error(`Function cache write failed: ${(error as Error).message}\n`);
              }
            }
          }
          this.updateStats();
          context.shared.set(wasm);
          context.ctrl[1] = wasm.length;
          if (precached) {
            const linkAddress = precached.linkAddress ?? 0n;
            context.ctrl[2] = Number(linkAddress & 0xffffffffn) | 0;
            context.ctrl[3] = Number((linkAddress >> 32n) & 0xffffffffn) | 0;
            context.ctrl[4] = 1;
          } else {
            context.ctrl[2] = 0;
            context.ctrl[3] = 0;
            context.ctrl[4] = 0;
          }
          Atomics.store(context.ctrl, 0, 1);
        } catch (error) {
          outcome = `Failed to translate ${label}`;
          throw error;
        } finally {
          this.status.end(activity, outcome);
        }
      } catch (error) {
        console.error(error);
        Atomics.store(context.ctrl, 0, 2);
      }
      Atomics.notify(context.ctrl, 0);
    };

    worker.postMessage({
      segments: params.launch.segments,
      entry: params.launch.entry,
      phdr: params.launch.phdr,
      argv: params.argv,
      env: params.env,
      imageId: params.launch.imageId,
      ctrl,
      code: shared,
      stdinBuffer: params.stdinBuffer,
      filesystemBuffer: this.options.filesystemBuffer,
      processTableBuffer: this.options.processTableBuffer,
      snapshot: params.snapshot ?? null,
      processControl: params.processControl ?? null,
      parentSignal: params.parentSignal ?? null,
      vforkSignal: params.vforkSignal ?? null,
      disk: this.disk,
      precompiledBases: params.snapshot?.process?.precompiledBases ?? [],
    });
    return context;
  }

  private finishWorker(context: WorkerContext, status: number) {
    if (context.exited) return;
    context.exited = true;
    if (context.processControl) {
      const control = new Int32Array(context.processControl);
      Atomics.store(control, 1, status);
      Atomics.store(control, 0, 1);
      Atomics.notify(control, 0);
    }
    if (context.parentSignal) {
      const signal = new Int32Array(context.parentSignal);
      Atomics.add(signal, 0, 1);
      Atomics.notify(signal, 0);
    }
    if (context.vforkSignal) {
      const vfork = new Int32Array(context.vforkSignal);
      Atomics.store(vfork, 0, 1);
      Atomics.notify(vfork, 0);
    }
    this.processTable.remove(context.pid);
    this.workers.delete(context.worker);
    this.processes.delete(context.pid);
    this.updateStats();
    this.status.stopExecuting(context);
    try {
      context.worker.terminate();
    } catch {
      // Worker may already have terminated.
    }
    this.hooks.onProcessExit(context.pid, status);
  }

  async spawnTopLevel(spec: InitialProcessSpec, parentPid = 0): Promise<void> {
    if (this.closed) throw new ProcessLoadError('runtime is stopping', 143);
    const prepared = await this.prepareExecutable(spec.executable);
    if (this.closed) throw new ProcessLoadError('runtime is stopping', 143);
    this.startWorker({
      pid: spec.pid,
      registry: prepared.registry,
      launch: prepared.launch,
      stdinBuffer: spec.stdinBuffer,
      parentPid,
      argv: spec.argv,
      env: spec.env,
      cwd: spec.cwd,
    });
  }

  stopAll(code = 143) {
    for (const context of [...this.workers.values()]) {
      this.finishWorker(context, code);
    }
  }

  killProcess(pid: number, code = 137) {
    const root = this.processes.get(pid);
    if (!root || root.exited) return;
    const children = new Map<number, WorkerContext[]>();
    for (const context of this.workers.values()) {
      const list = children.get(context.parentPid) ?? [];
      list.push(context);
      children.set(context.parentPid, list);
    }
    const targets: WorkerContext[] = [];
    const visit = (context: WorkerContext) => {
      for (const child of children.get(context.pid) ?? []) visit(child);
      targets.push(context);
    };
    visit(root);
    for (const target of targets) this.finishWorker(target, code);
  }

  async close() {
    this.closed = true;
    for (const context of [...this.workers.values()]) {
      try {
        context.worker.terminate();
      } catch {
        // Ignore termination errors during teardown.
      }
      this.workers.delete(context.worker);
      this.processes.delete(context.pid);
      this.processTable.remove(context.pid);
      this.status.stopExecuting(context);
    }
    this.updateStats();
    if (this.functionCache) {
      try {
        this.functionCache.close();
      } catch {
        // Ignore cache close errors.
      }
      this.functionCache = null;
    }
  }
}
