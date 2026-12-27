import { lift } from '../compiler/remill.ts';
import { compile } from '../compiler/compile.ts';
import { loadElf, planLoad } from './linux.ts';
import {
  DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS, FILESYSTEM_BUFFER_CAPACITY,
  INPUT_CAPACITY, STDIN_COLS_INDEX, STDIN_HEADER_SIZE, STDIN_ROWS_INDEX,
} from './guest.ts';
import { MAX_LAZY_FILE_SIZE } from './filesystem.ts';
import { PROCESS_TABLE_CAPACITY, ProcessTableWriter, processComm } from './process-table.ts';
import { diskEntryPath, isDiskIndex, readDiskFile, resolveDiskPath, type DiskIndex } from './disk.ts';
import { binaryFingerprint, functionCacheKey, openFunctionCache } from '../cache/function-cache.ts';
import { loadPrecompiledBundle, precompiledFunction, rebasePrecompiledModule } from '../cache/precompiled-cache.ts';
import { TranspileStatus, type TranspileSnapshot } from './status.ts';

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
  ranges.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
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

/**
 * Run an executable linked into a .disk image: `runImage(alpine, "bin/sh")`.
 * The executable named by `exePath` (symlinks inside the disk are followed)
 * becomes the process's initial image; every other file, and this one's
 * precached bundle, is range-fetched from the disk on demand.
 */
export async function runImage(disk: DiskIndex, exePath: string, out = console.log,
  argv: string[] | null = null, attachInput = null, env = {},
  onStatus: (snapshot: TranspileSnapshot) => void = () => {}) {
  if (!crossOriginIsolated) throw new Error('set the COOP and COEP headers in vite.config');
  if (!isDiskIndex(disk)) throw new Error('runImage requires a .disk index (see fetchDiskIndex)');
  argv ??= [exePath.split('/').filter(Boolean).pop() ?? exePath];
  const status = new TranspileStatus(onStatus);
  status.setLoading();
  const resolved = resolveDiskPath(disk, exePath);
  const initialImageId = `/${resolved.path}`;
  let precompiledAvailable = 0;
  const loadPrecached = async (spec: any, binaryHash: string | Promise<string>,
    subject = '') => {
    if (spec === null || spec === undefined) return null;
    const activity = status.begin('Downloading precompiled functions...');
    let lastLogged = '';
    let bundle;
    try {
      bundle = await loadPrecompiledBundle(
        spec, await binaryHash,
        (loaded, totalBytes) => {
          const message = preloadProgress(loaded, totalBytes);
          status.update(activity, message);
          if (message !== lastLogged) {
            lastLogged = message;
            console.info(message);
          }
        },
        (warning) => console.warn(`Precompiled functions warning: ${warning}`));
    } catch (error) {
      status.end(activity, 'Precompiled functions unavailable');
      throw error;
    }
    if (bundle) {
      precompiledAvailable += bundle.functions.size;
      const message = `Loaded ${bundle.functions.size} precompiled functions${subject ? ` for ${subject}` : ''}`;
      console.info(`${message}.`);
      status.setStats({ precompiledAvailable });
      status.end(activity, message);
    } else {
      status.end(activity, 'Precompiled functions unavailable');
    }
    return bundle;
  };
  type DiskFileRecord = {
    canonical: string;
    bytes: Promise<Uint8Array>;
    buffer: Promise<ArrayBuffer>;
    elf: Promise<{ image: any | null; symbols: any | null; fingerprint: Promise<string> }> | null;
    precached: Promise<any> | null;
  };
  const fileCache = new Map<string, DiskFileRecord>();
  const getDiskFile = (path: string): DiskFileRecord => {
    const { path: canonical } = resolveDiskPath(disk, path);
    let record = fileCache.get(canonical);
    if (!record) {
      const bytes = readDiskFile(disk, canonical).catch((error) => {
        fileCache.delete(canonical);
        throw error;
      });
      const buffer = bytes.then((value) =>
        value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
          ? value.buffer as ArrayBuffer
          : value.buffer.slice(
            value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer);
      record = { canonical, bytes, buffer, elf: null, precached: null };
      fileCache.set(canonical, record);
    }
    return record;
  };
  const getElfInfo = (record: DiskFileRecord) => {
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
  };
  const getPrecached = (record: DiskFileRecord, subject = '') => {
    if (!record.precached) {
      const spec = diskPrecacheSpec(disk, record.canonical);
      if (!spec) {
        record.precached = Promise.resolve(null);
      } else {
        record.precached = (async () => {
          const info = await getElfInfo(record);
          return loadPrecached(spec, info.fingerprint, subject);
        })();
      }
    }
    return record.precached;
  };
  // Kernel-style load: static images at their link addresses, dynamic ones
  // biased with their interpreter mapped alongside (execution then starts
  // in the interpreter, which is the dynamic linker).
  const initialRecord = getDiskFile(initialImageId);
  const initialInfo = await getElfInfo(initialRecord);
  const image = initialInfo.image;
  if (!image) throw new Error(`${initialImageId}: not an ELF file`);
  let interpImage = null;
  let interpRecord: DiskFileRecord | null = null;
  let interpInfo: Awaited<ReturnType<typeof getElfInfo>> | null = null;
  if (image.interp) {
    interpRecord = getDiskFile(image.interp);
    interpInfo = await getElfInfo(interpRecord);
    if (!interpInfo.image) throw new Error(`${image.interp}: not an ELF file`);
    interpImage = interpInfo.image;
  }
  const plan = planLoad(image, interpImage);
  const { entry, segments, phdr } = plan;
  const initialSymbols = initialInfo.symbols;
  const initialFingerprint = initialInfo.fingerprint;
  // Translated modules are placed above the direct guest-memory window by
  // the guest runtime; precompiled bundles are rebased onto those slots when
  // first used instead of reserving their build-time slots up front.
  const precompiledBasesOf = (_bundle, _bias: bigint) => [];
  const initialPrecached = await getPrecached(initialRecord);
  const interpPrecached = interpRecord
    ? await getPrecached(interpRecord, image.interp) : null;
  if (status.snapshot().phase === 'loading') status.setIdle('Ready');
  // Each process has its own loaded image set: every executable segment in
  // its address space (kernel-loaded main + interpreter, plus anything its
  // dynamic linker mmap'ed), so translation can find the image owning a pc.
  // Separate processes may map *different* images at the same bias (all
  // dynamic images start at DYNAMIC_BASE), so this must stay per process.
  type ImageRegistry = { images: Map<string, any>; ranges: any[] };
  const createRegistry = (): ImageRegistry => ({ images: new Map(), ranges: [] });
  const cloneRegistry = (registry: ImageRegistry): ImageRegistry =>
    ({ images: new Map(registry.images), ranges: [...registry.ranges] });
  const registerElfRanges = (registry: ImageRegistry, imageId: string, elf: any,
    bias: bigint, precached: any,
    info: { symbols: any | null; fingerprint: Promise<string> }) => {
    const elfSymbols = info.symbols;
    const fingerprint = info.fingerprint;
    for (const segment of elf.segments) {
      if (!(segment.flags & 1) || !segment.bytes.length) continue;
      const start = bias + segment.addr;
      const end = start + BigInt(segment.bytes.length);
      if (registry.ranges.some((r) => r.start === start && r.end === end)) continue;
      registry.ranges.push({
        imageId, start, end, bias,
        code: { addr: start, bytes: segment.bytes },
        fingerprint, symbols: elfSymbols, precached,
      });
    }
  };
  const rootRegistry = createRegistry();
  rootRegistry.images.set(initialImageId, {
    code: { addr: plan.mainBias + image.code.addr, bytes: image.code.bytes },
    bias: plan.mainBias,
    fingerprint: initialFingerprint,
    symbols: initialSymbols,
    precached: initialPrecached,
  });
  registerElfRanges(rootRegistry, initialImageId, image, plan.mainBias, initialPrecached, initialInfo);
  if (interpImage && interpInfo) {
    rootRegistry.images.set(image.interp, {
      code: { addr: plan.interpBias + interpImage.code.addr, bytes: interpImage.code.bytes },
      bias: plan.interpBias,
      fingerprint: interpInfo.fingerprint,
      symbols: interpInfo.symbols,
      precached: interpPrecached,
    });
    registerElfRanges(rootRegistry, image.interp, interpImage, plan.interpBias,
      interpPrecached, interpInfo);
  }
  let cacheReady;
  const getCacheReady = () => {
    if (!cacheReady) {
      cacheReady = openFunctionCache()
        .catch((error) => {
          console.warn(`Function cache unavailable: ${error.message}\n`);
          return null;
        });
    }
    return cacheReady;
  };
  let compiledCount = 0, cachedCount = 0, precompiledCount = 0, total = 0;
  const fileHeaderSize = 16;
  const stdinBuffer = attachInput ? new SharedArrayBuffer(STDIN_HEADER_SIZE + INPUT_CAPACITY) : null;
  const filesystemBuffer = new SharedArrayBuffer(8 + FILESYSTEM_BUFFER_CAPACITY);
  const processTableBuffer = new SharedArrayBuffer(PROCESS_TABLE_CAPACITY);
  const processTable = new ProcessTableWriter(processTableBuffer);
  return new Promise((resolve, reject) => {
    const workers = new Map();
    const updateStats = () => status.setStats({
      precompiledAvailable,
      precompiledHits: precompiledCount,
      cacheHits: cachedCount,
      onDemandCompiled: compiledCount,
      compileMs: total,
      translations: compiledCount + cachedCount + precompiledCount,
      processes: workers.size,
    });
    const maxProcesses = 16;
    let nextPid = 2;
    let rootWorker;
    let functionCache;
    let cacheDisabled = false;
    const disableCache = () => { cacheDisabled = true; };
    let inputSubscription;
    let rootSettled = false;
    const cleanupWhenIdle = () => {
      if (rootSettled && workers.size === 0) {
        functionCache?.close();
        window.removeEventListener('function-cache-cleared', disableCache);
      }
    };
    const finishRoot = (fn, value) => {
      if (rootSettled) return;
      rootSettled = true;
      inputSubscription?.dispose();
      fn(value);
      cleanupWhenIdle();
    };
    const markProcessExited = (context, exitStatus) => {
      if (context.processControl) {
        const control = new Int32Array(context.processControl);
        Atomics.store(control, 1, exitStatus);
        Atomics.store(control, 0, 1);
        Atomics.notify(control, 0);
        if (context.parentSignal) {
          const signal = new Int32Array(context.parentSignal);
          Atomics.add(signal, 0, 1);
          Atomics.notify(signal, 0);
        }
      }
      if (context.vforkSignal) {
        // The child ended before (or without) signalling its vfork parent.
        const vfork = new Int32Array(context.vforkSignal);
        Atomics.store(vfork, 0, 1);
        Atomics.notify(vfork, 0);
      }
      processTable.remove(context.pid);
      if (workers.delete(context.worker)) updateStats();
      status.stopExecuting(context);
      context.worker.terminate();
      cleanupWhenIdle();
    };
    const startWorker = ({ pid, snapshot = null, processControl = null, parentSignal = null,
      vforkSignal = null, registry = null }) => {
      const ctrl = new Int32Array(new SharedArrayBuffer(24));
      const shared = new Uint8Array(new SharedArrayBuffer(16 << 20));
      const worker = new Worker(new URL('./guest-worker.ts', import.meta.url), { type: 'module' });
      const context = {
        worker, pid, ctrl, shared, processControl, parentSignal, vforkSignal,
        registry: registry ?? createRegistry(),
      };
      if (snapshot) {
        const process = snapshot.process;
        processTable.upsert({
          pid,
          ppid: process.parentPid ?? 0,
          pgid: process.processGroup ?? pid,
          sid: process.processGroup ?? pid,
          argv: process.argv ?? [],
          imageId: process.imageId ?? '',
          comm: processComm(process.imageId ?? '', process.argv ?? []),
          cwd: process.cwd ?? '/',
        });
      } else {
        processTable.upsert({
          pid, ppid: 0, pgid: pid, sid: pid,
          argv, imageId: initialImageId,
          comm: processComm(initialImageId, argv), cwd: '/',
        });
      }
      workers.set(worker, context);
      updateStats();
      if (pid === 1) rootWorker = worker;
      worker.onerror = (event) => {
        console.error(`Process ${pid} worker error: ${event.message}\n`);
        markProcessExited(context, 127);
        if (worker === rootWorker) {
          status.finish(`Worker error: ${event.message}`);
          finishRoot(reject, new Error(event.message));
        }
      };
      worker.onmessage = async ({ data }) => {
        const updateProcess = (info) => {
          if (!info) return;
          processTable.update(pid, {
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
          status.setExecuting(context, data.application);
          return;
        }
        if (data.type === 'process-info') {
          updateProcess(data.info);
          return;
        }
        if (data.type === 'out') {
          out(data.text);
          return;
        }
        if (data.type === 'map-file') {
          // The guest's dynamic linker just mmap'ed part of a file: if it
          // is an ELF, register its executable segments at this bias so
          // translation can find code living outside the main image.
          const responseControl = new Int32Array(data.response, 0, 4);
          try {
            const record = getDiskFile(data.path);
            const info = await getElfInfo(record);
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
                // File offset `offset` landed at `addr`, so every segment
                // of this file is biased by (addr - offset).
                const precached = await getPrecached(record, data.path);
                registerElfRanges(context.registry, data.path, elf,
                  addr - offset, precached, info);
              }
            }
          } catch (error) {
            console.warn(`map-file ${data.path} failed: ${error.message}\n`);
          }
          Atomics.store(responseControl, 0, 1);
          Atomics.notify(responseControl, 0);
          return;
        }
        if (data.type === 'load-file') {
          const responseControl = new Int32Array(data.response, 0, 4);
          const activity = status.begin(`Loading ${data.path}...`);
          let errno = 5;
          let precompiledBases = [];
          try {
            if (data.url !== disk.source) {
              errno = 2;
              throw new Error(`unlisted disk file: ${data.path}`);
            }
            let record: DiskFileRecord;
            try {
              record = getDiskFile(data.path);
            } catch {
              errno = 2;
              throw new Error(`unlisted disk file: ${data.path}`);
            }
            status.update(activity, `Loading ${data.path}...`);
            const bytes = await record.bytes;
            if (bytes.length > MAX_LAZY_FILE_SIZE) {
              errno = 27;
              throw new Error(`${data.path} exceeds the ${MAX_LAZY_FILE_SIZE}-byte lazy-file limit`);
            }
            if (data.executable) {
              try {
                const info = await getElfInfo(record);
                const executable = info.image;
                if (!executable) throw new Error('not an ELF file');
                const fingerprint = info.fingerprint;
                const precached = await getPrecached(record, data.path);
                // Same deterministic kernel plan the guest computes for
                // itself (see planLoad), so translation ranges line up.
                let execInterp = null;
                let execInterpInfo = null;
                let execInterpRecord = null;
                if (executable.interp) {
                  execInterpRecord = getDiskFile(executable.interp);
                  execInterpInfo = await getElfInfo(execInterpRecord);
                  if (!execInterpInfo.image) throw new Error(`${executable.interp}: not an ELF file`);
                  execInterp = execInterpInfo.image;
                }
                const execPlan = planLoad(executable, execInterp);
                precompiledBases = precompiledBasesOf(precached, execPlan.mainBias);
                // execve replaces the process's address space: start a fresh
                // image set for this worker.
                const registry: ImageRegistry = createRegistry();
                context.registry = registry;
                registry.images.set(data.path, {
                  code: { addr: execPlan.mainBias + executable.code.addr, bytes: executable.code.bytes },
                  bias: execPlan.mainBias,
                  fingerprint,
                  symbols: info.symbols,
                  precached,
                });
                registerElfRanges(registry, data.path, executable, execPlan.mainBias,
                  precached, info);
                if (execInterp && execInterpInfo && execInterpRecord) {
                  const interpPrecached = await getPrecached(execInterpRecord, executable.interp);
                  registry.images.set(executable.interp, {
                    code: { addr: execPlan.interpBias + execInterp.code.addr, bytes: execInterp.code.bytes },
                    bias: execPlan.interpBias,
                    fingerprint: execInterpInfo.fingerprint,
                    symbols: execInterpInfo.symbols,
                    precached: interpPrecached,
                  });
                  registerElfRanges(registry, executable.interp, execInterp,
                    execPlan.interpBias, interpPrecached, execInterpInfo);
                }
              } catch (error) {
                errno = 8;
                throw new Error(`${data.path} cannot be executed: ${error.message}`);
              }
            }
            new Uint8Array(data.response, fileHeaderSize).set(bytes);
            Atomics.store(responseControl, 1, bytes.length);
            Atomics.store(responseControl, 2, 0);
            let metadata = new TextEncoder().encode(JSON.stringify(precompiledBases));
            if (metadata.length > PRECOMPILED_BASES_CAPACITY) {
              console.warn(`Warning: too many precompiled functions for ${data.path}; using on-demand compilation.\n`);
              precompiledBases = [];
              metadata = new TextEncoder().encode('[]');
              context.registry.images.get(data.path).precached = null;
            }
            new Uint8Array(data.response, fileHeaderSize + bytes.length, metadata.length)
              .set(metadata);
            Atomics.store(responseControl, 3, metadata.length);
            Atomics.store(responseControl, 0, 1);
            status.end(activity, `Loaded ${data.path}`);
          } catch (error) {
            console.error(`Unable to load ${data.path}: ${error.message}\n`);
            Atomics.store(responseControl, 1, 0);
            Atomics.store(responseControl, 2, errno);
            Atomics.store(responseControl, 0, 2);
            status.end(activity, `Failed to load ${data.path}`);
          }
          Atomics.notify(responseControl, 0);
          return;
        }
        if (data.type === 'fork') {
          const reply = new Int32Array(data.reply);
          if (workers.size >= maxProcesses) {
            Atomics.store(reply, 1, -11);
          } else {
            try {
              const childPid = nextPid++;
              data.snapshot.process.pid = childPid;
              startWorker({
                pid: childPid,
                snapshot: data.snapshot,
                processControl: data.childStatus,
                parentSignal: data.notifyParent,
                vforkSignal: data.vforkSignal ?? null,
                // fork copies the parent's address space, including its images.
                registry: cloneRegistry(context.registry),
              });
              Atomics.store(reply, 1, childPid);
            } catch (error) {
              console.error(`Could not start child process: ${error.message}\n`);
              Atomics.store(reply, 1, -11);
            }
          }
          Atomics.store(reply, 0, 1);
          Atomics.notify(reply, 0);
          return;
        }
        if (data.type === 'exit') {
          markProcessExited(context, data.status);
          if (worker === rootWorker) {
            console.log(`Compiled ${compiledCount} functions, reused ${cachedCount} cached and ${precompiledCount} precompiled functions in ${(total / 1000).toFixed(1)}s`);
            status.finish(`Exited with status ${data.status}`);
            finishRoot(resolve, data.status);
          }
          return;
        }
        if (data.type === 'error') {
          markProcessExited(context, 127);
          if (worker === rootWorker) {
            status.finish('Guest error');
            finishRoot(reject, new Error(data.message));
          } else console.error(`Child process ${pid} failed: ${data.message}\n`);
          return;
        }
        try {
          // The total isn't known up front: functions are found as they're called.
          // The owning image is whichever mapped segment contains this pc
          // (the dynamic linker maps libraries outside the main image).
          const range = [...context.registry.ranges].reverse()
            .find((r) => data.pc >= r.start && data.pc < r.end);
          const targetImage = range ?? context.registry.images.get(data.imageId);
          if (!targetImage) throw new Error(`no loaded executable image ${data.imageId}`);
          const label = describeFunction(targetImage, range?.imageId ?? data.imageId, data.pc);
          const activity = status.begin(`Translating ${label}...`);
          let outcome = `Translated ${label}`;
          try {
            const imageFingerprint = await targetImage.fingerprint;
            if (!functionCache && !cacheDisabled) {
              const ready = await getCacheReady();
              if (ready) functionCache = ready;
              else cacheDisabled = true;
            }
            const key = functionCacheKey(imageFingerprint, data.pc, data.base);
            let wasm = null;
            const targetBias = targetImage.bias ?? 0n;
            const precached = precompiledFunction(targetImage.precached, data.pc - targetBias);
            if (precached) {
              wasm = rebasePrecompiledModule(
                precached.bytes, precached.memoryBase, Number(data.base));
              precompiledCount++;
              outcome = `Precompiled: ${label}`;
            }
            if (functionCache && !cacheDisabled) {
              if (!wasm) {
                status.update(activity, `Reading cached ${label}...`);
                try {
                  wasm = await functionCache.get(key);
                } catch (error) {
                  cacheDisabled = true;
                  console.error(`Function cache read failed: ${error.message}\n`);
                }
              }
            }
            if (wasm && !precached) {
              cachedCount++;
              outcome = `Cached: ${label}`;
            } else if (!wasm) {
              status.update(activity, `Compiling ${label}...`);
              const started = performance.now();
              wasm = await translate(targetImage.code, data.pc, data.base, targetImage.symbols.ranges);
              total += performance.now() - started;
              compiledCount++;
              outcome = `Compiled ${compiledCount} on demand: ${label}`;
              console.log(outcome);
              updateStats();
              if (functionCache && !cacheDisabled) {
                try {
                  await functionCache.put(key, wasm);
                } catch (error) {
                  cacheDisabled = true;
                  console.error(`Function cache write failed: ${error.message}\n`);
                }
              }
            }
            updateStats();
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
            status.end(activity, outcome);
          }
        } catch (e) {
          console.error(e);
          Atomics.store(context.ctrl, 0, 2);
        }
        Atomics.notify(context.ctrl, 0);
      }
      worker.postMessage({
        segments, entry, phdr, argv, env, imageId: initialImageId, ctrl, code: shared, stdinBuffer,
        filesystemBuffer, processTableBuffer, snapshot, processControl, parentSignal, vforkSignal, disk,
        precompiledBases: snapshot?.process?.precompiledBases ??
          precompiledBasesOf(initialPrecached, plan.mainBias),
      });
      return worker;
    };
    window.addEventListener('function-cache-cleared', disableCache);
    if (stdinBuffer) {
      const index = new Int32Array(stdinBuffer, 0, 4);
      const bytes = new Uint8Array(stdinBuffer, STDIN_HEADER_SIZE);
      const encoder = new TextEncoder();
      Atomics.store(index, STDIN_COLS_INDEX, DEFAULT_TERMINAL_COLS);
      Atomics.store(index, STDIN_ROWS_INDEX, DEFAULT_TERMINAL_ROWS);
      const setTerminalSize = (cols, rows) => {
        if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
        Atomics.store(index, STDIN_COLS_INDEX,
          Math.max(1, Math.min(65535, Math.floor(cols))));
        Atomics.store(index, STDIN_ROWS_INDEX,
          Math.max(1, Math.min(65535, Math.floor(rows))));
      };
      const writeInput = (text) => {
        const input = encoder.encode(text.replace(/\r\n/g, '\n'));
        const head = Atomics.load(index, 0) >>> 0;
        const tail = Atomics.load(index, 1) >>> 0;
        const used = (tail - head) >>> 0;
        if (input.length > INPUT_CAPACITY - used) {
          out('stdin input buffer is full\n');
          return;
        }
        for (let i = 0; i < input.length; i++)
          bytes[(tail + i) % INPUT_CAPACITY] = input[i];
        Atomics.store(index, 1, (tail + input.length) | 0);
        Atomics.notify(index, 1);
      };
      inputSubscription = attachInput(writeInput, setTerminalSize);
    }
    startWorker({ pid: 1, registry: rootRegistry });
  });
}
