import { lift } from '../compiler/remill.ts';
import { compile } from '../compiler/compile.ts';
import { loadElf } from './linux.ts';
import { FILESYSTEM_BUFFER_CAPACITY, INPUT_CAPACITY } from './guest.ts';
import { MAX_LAZY_FILE_SIZE } from './filesystem.ts';
import { binaryFingerprint, functionCacheKey, openFunctionCache } from '../cache/function-cache.ts';
import { loadPrecompiledBundle, precompiledFunction } from '../cache/precompiled-cache.ts';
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

export async function translate(code, pc, base, ranges) {
  const ir = await liftFunction(code, pc, ranges);
  const name = `sub_${pc.toString(16)}`;
  const define = new RegExp(`define ptr @${name}\\(`);
  if (!define.test(ir)) return compile(ir, name, base);
  // Keep guest calls (including self-recursion) behind dispatch. A direct
  // wasm call would return to the caller when the callee takes an indirect
  // jump, leaving the guest stack frame and call continuation out of sync.
  const body = `__lifted_body_${pc.toString(16)}`;
  const rewritten = ir.replace(define, `define ptr @${body}(`) +
    `\ndeclare ptr @${name}(ptr noalias, i64, ptr noalias)\n`;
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
    if (v.getUint32(s + 4, true) !== 2) continue; // SHT_SYMTAB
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
      if (size > 0n) {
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

type DiskEntry = {
  contents?: { url?: string };
  precached?: any;
};

function precacheEntry(disk: { files?: Record<string, DiskEntry> } | null, url: string) {
  return Object.values(disk?.files ?? {}).find((entry) => entry?.contents?.url === url);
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

/** Run an ELF with precached modules and lazy on-demand translation. */
export async function runElf(buf, out = console.log, argv = ['program'], attachInput = null,
  env = {}, applets = [], disk: { files?: Record<string, DiskEntry> } | null = null,
  onStatus: (snapshot: TranspileSnapshot) => void = () => {}) {
  if (!crossOriginIsolated) throw new Error('set the COOP and COEP headers in vite.config');
  const status = new TranspileStatus(onStatus);
  status.setLoading();
  const image = loadElf(buf);
  const { entry, code, segments, phdr } = image;
  const v = new DataView(buf);
  const initialSymbols = symbols(v);
  const initialFingerprint = binaryFingerprint(buf);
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
  const initialPrecached = await loadPrecached(
    precacheEntry(disk, '/busybox.elf')?.precached, initialFingerprint);
  if (status.snapshot().phase === 'loading') status.setIdle('Ready');
  const images = new Map([['/busybox', {
    code,
    fingerprint: initialFingerprint,
    symbols: initialSymbols,
    precached: initialPrecached,
  }]]);
  const lazyFiles = new Map();
  for (const [path, file] of Object.entries(disk?.files ?? {})) {
    if (typeof file?.contents?.url === 'string') lazyFiles.set(`/${path}`, file.contents.url);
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
  const loadedFiles = new Map();
  const fileHeaderSize = 16;
  const stdinBuffer = attachInput ? new SharedArrayBuffer(8 + INPUT_CAPACITY) : null;
  const filesystemBuffer = new SharedArrayBuffer(8 + FILESYSTEM_BUFFER_CAPACITY);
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
      if (workers.delete(context.worker)) updateStats();
      status.stopExecuting(context);
      context.worker.terminate();
      cleanupWhenIdle();
    };
    const startWorker = ({ pid, snapshot = null, processControl = null, parentSignal = null }) => {
      const ctrl = new Int32Array(new SharedArrayBuffer(8));
      const shared = new Uint8Array(new SharedArrayBuffer(16 << 20));
      const worker = new Worker(new URL('./guest-worker.ts', import.meta.url), { type: 'module' });
      const context = { worker, pid, ctrl, shared, processControl, parentSignal };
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
        if (data.type === 'executing') {
          status.setExecuting(context, data.application);
          return;
        }
        if (data.type === 'out') {
          out(data.text);
          return;
        }
        if (data.type === 'load-file') {
          const responseControl = new Int32Array(data.response, 0, 4);
          const activity = status.begin(`Loading ${data.path}...`);
          let errno = 5;
          let precompiledBases = [];
          try {
            const allowedURL = lazyFiles.get(data.path);
            if (!allowedURL || allowedURL !== data.url) {
              errno = 2;
              throw new Error(`unlisted disk file: ${data.path}`);
            }
            let bytes = loadedFiles.get(data.url);
            if (!bytes) {
              status.update(activity, `Downloading ${data.path}...`);
              const response = await fetch(data.url);
              if (!response.ok) {
                errno = response.status === 404 ? 2 : 5;
                throw new Error(`${data.url}: HTTP ${response.status}`);
              }
              bytes = new Uint8Array(await response.arrayBuffer());
              status.update(activity, `Loading ${data.path}...`);
            }
            if (bytes.length > MAX_LAZY_FILE_SIZE) {
              errno = 27;
              throw new Error(`${data.path} exceeds the ${MAX_LAZY_FILE_SIZE}-byte lazy-file limit`);
            }
            loadedFiles.set(data.url, bytes);
            if (data.executable) {
              try {
                const executableBuffer = bytes.buffer.slice(
                  bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                const executable = loadElf(executableBuffer);
                const fingerprint = binaryFingerprint(executableBuffer);
                const precached = await loadPrecached(
                  precacheEntry(disk, data.url)?.precached, fingerprint, data.path);
                precompiledBases = precached
                  ? [...precached.functions].map(([address, fn]) => [address.toString(), fn.memoryBase])
                  : [];
                images.set(data.path, {
                  code: executable.code,
                  fingerprint,
                  symbols: symbols(new DataView(executableBuffer)),
                  precached,
                });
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
              images.get(data.path).precached = null;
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
          const targetImage = images.get(data.imageId);
          if (!targetImage) throw new Error(`no loaded executable image ${data.imageId}`);
          const label = describeFunction(targetImage, data.imageId, data.pc);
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
            const precached = precompiledFunction(targetImage.precached, data.pc);
            if (precached) {
              if (data.base !== precached.memoryBase)
                throw new Error(`precompiled memory base mismatch at 0x${data.pc.toString(16)}`);
              wasm = precached.bytes;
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
        segments, entry, phdr, argv, env, applets, ctrl, code: shared, stdinBuffer,
        filesystemBuffer, snapshot, processControl, parentSignal, disk,
        precompiledBases: snapshot?.process?.precompiledBases ??
          (initialPrecached
            ? [...initialPrecached.functions].map(([address, fn]) => [address.toString(), fn.memoryBase])
            : []),
      });
      return worker;
    };
    window.addEventListener('function-cache-cleared', disableCache);
    if (stdinBuffer) {
      const index = new Int32Array(stdinBuffer, 0, 2);
      const bytes = new Uint8Array(stdinBuffer, 8);
      const encoder = new TextEncoder();
      const writeInput = (text) => {
        const input = encoder.encode(text.replace(/\r/g, '\n'));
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
      inputSubscription = attachInput(writeInput);
    }
    startWorker({ pid: 1 });
  });
}
