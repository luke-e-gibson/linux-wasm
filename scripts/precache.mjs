#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { loadElf } from '../src/runtime/linux.ts';
import { symbols, translate } from '../src/runtime/runner.ts';
import { setAssetLoader } from '../src/compiler/wasm.ts';
import { TOOLCHAIN_VERSION } from '../src/cache/function-cache.ts';
import {
  compileFunctions,
  inExecutableSegment,
} from '../src/compiler/precompile-functions.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAGIC = new Uint8Array([76, 87, 80, 67, 65, 67, 72, 69]);
const encoder = new TextEncoder();
const SLOT = 65536;
const MAX_WASM32_BYTES = 0x100000000;

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error('Usage: node scripts/precache.mjs <binary> [-o <dir>] [-j <threads>]');
  process.exit(2);
}

function parseJobs(value) {
  if (!/^\d+$/.test(String(value))) usage(`invalid thread count: ${value}`);
  const jobs = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(jobs) || jobs < 1) usage(`invalid thread count: ${value}`);
  return jobs;
}

function defaultJobs() {
  const configured = process.env.PRECACHE_JOBS ?? process.env.JOBS;
  if (configured !== undefined && configured !== '') return parseJobs(configured);
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 1;
  return Math.max(1, Math.min(cpus, 8));
}

function parseArgs(args) {
  let binary;
  let outputDir = join(root, 'public');
  let jobs;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-o') {
      if (!args[index + 1]) usage();
      outputDir = resolve(args[++index]);
    } else if (arg === '-j' || arg === '--jobs') {
      if (!args[index + 1]) usage();
      jobs = parseJobs(args[++index]);
    } else if (arg.startsWith('--jobs=')) {
      jobs = parseJobs(arg.slice('--jobs='.length));
    } else if (arg.startsWith('-')) {
      usage();
    } else if (binary) {
      usage();
    } else {
      binary = resolve(arg);
    }
  }
  if (!binary) usage();
  return { binary, outputDir, jobs: jobs ?? defaultJobs() };
}

function makeBundle(binaryHash, compiled) {
  const functions = compiled.map(({ address, name, memoryBase, bytes }) => ({
    guestAddress: `0x${address.toString(16)}`,
    name,
    offset: 0,
    length: bytes.length,
    memoryBase,
  }));
  const manifest = { format: 1, binaryHash, toolchainVersion: TOOLCHAIN_VERSION, functions };
  let manifestBytes;
  while (true) {
    manifestBytes = encoder.encode(JSON.stringify(manifest));
    let offset = 12 + manifestBytes.length;
    let changed = false;
    for (let index = 0; index < compiled.length; index++) {
      if (functions[index].offset !== offset) changed = true;
      functions[index].offset = offset;
      offset += compiled[index].bytes.length;
    }
    if (!changed) break;
  }
  manifestBytes = encoder.encode(JSON.stringify(manifest));
  const size = 12 + manifestBytes.length +
    compiled.reduce((total, fn) => total + fn.bytes.length, 0);
  const bundle = new Uint8Array(size);
  bundle.set(MAGIC);
  new DataView(bundle.buffer).setUint32(8, manifestBytes.length, true);
  bundle.set(manifestBytes, 12);
  for (let index = 0; index < compiled.length; index++)
    bundle.set(compiled[index].bytes, functions[index].offset);
  return bundle;
}

function updateDiskManifest(binary, bundlePath, bundleHash) {
  const diskPath = join(root, 'public', 'disk.json');
  const disk = JSON.parse(readFileSync(diskPath, 'utf8'));
  const route = `/${basename(binary)}`;
  let entry = Object.values(disk.files ?? {})
    .find((file) => file?.contents?.url === route);
  if (!entry) {
    const path = `usr/bin/${basename(binary)}`;
    if (disk.files?.[path])
      throw new Error(`disk.json entry ${path} does not fetch ${route}`);
    disk.files ??= {};
    entry = {
      type: 'file',
      mode: 493,
      contents: { type: 'fetch', url: route },
    };
    disk.files[path] = entry;
  }
  const publicDir = join(root, 'public');
  const relativeBundle = relative(publicDir, bundlePath);
  const url = relativeBundle.startsWith(`..${sep}`) || relativeBundle === '..'
    ? `/${basename(bundlePath)}`
    : `/${relativeBundle.split(sep).join('/')}`;
  entry.precached = { url, hash: bundleHash };
  const formatted = JSON.stringify(disk, null, 4)
    .replace(/"contents": \{\n\s+"type": "fetch",\n\s+"url": ("[^"]+")\n\s+\}/g,
      '"contents": { "type": "fetch", "url": $1 }');
  writeFileSync(diskPath, `${formatted}\n`);
}

async function compileFunctionsParallel(
  image,
  initialFunctions,
  rootDir,
  binary,
  jobs,
  onProgress,
  onFailure,
) {
  const functions = new Map(initialFunctions);
  const ordered = [...functions].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
  if (!ordered.length) throw new Error('no executable functions found');
  if (ordered.length * SLOT + SLOT > MAX_WASM32_BYTES)
    throw new Error('function bases exceed the wasm32 runtime memory limit');

  const tasks = ordered.map(([address, name], index) => ({
    address,
    name,
    memoryBase: (index + 1) * SLOT,
  }));
  const compiled = [];
  const failures = [];
  let nextTask = 0;
  let completed = 0;
  let active = 0;
  let settled = false;
  let shuttingDown = false;
  const workers = [];
  const idle = [];
  const busy = new Map();

  return new Promise((resolvePromise, rejectPromise) => {
    const cleanupWorkers = async () => {
      shuttingDown = true;
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      compiled.sort((left, right) => left.memoryBase - right.memoryBase);
      cleanupWorkers().then(() => resolvePromise({ compiled, failures, functions }));
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanupWorkers().then(() => rejectPromise(error));
    };
    const recordFailure = (task, message) => {
      failures.push({ address: task.address, name: task.name, message });
      onFailure(`Failed ${task.name} at 0x${task.address.toString(16)}: ${message}`);
    };
    const discover = (task, bytes) => {
      const module = new WebAssembly.Module(bytes);
      for (const { name: imported } of WebAssembly.Module.imports(module)) {
        const match = imported.match(/^sub_([0-9a-f]+)$/);
        if (!match) continue;
        const target = BigInt(`0x${match[1]}`);
        if (inExecutableSegment(image, target) && !functions.has(target)) {
          if ((tasks.length + 2) * SLOT > MAX_WASM32_BYTES)
            throw new Error('function bases exceed the wasm32 runtime memory limit');
          const targetName = functions.get(target) || `sub_${match[1]}`;
          functions.set(target, targetName);
          tasks.push({
            address: target,
            name: targetName,
            memoryBase: (tasks.length + 1) * SLOT,
          });
        }
      }
      compiled.push({
        address: task.address,
        name: task.name,
        memoryBase: task.memoryBase,
        bytes,
      });
    };
    const pump = () => {
      while (idle.length > 0 && nextTask < tasks.length) {
        const worker = idle.pop();
        const task = tasks[nextTask++];
        busy.set(worker, task);
        active++;
        try {
          worker.postMessage({ address: task.address, memoryBase: task.memoryBase });
        } catch (error) {
          busy.delete(worker);
          active--;
          fail(error);
          return;
        }
      }
      if (!settled && nextTask >= tasks.length && active === 0) finish();
    };
    const handleMessage = (worker, message) => {
      if (settled) return;
      const task = busy.get(worker);
      if (!task) return;
      busy.delete(worker);
      active--;
      try {
        if (!message.ok) {
          recordFailure(task, message.error);
        } else {
          const bytes = message.bytes instanceof Uint8Array
            ? message.bytes
            : new Uint8Array(message.bytes);
          discover(task, bytes);
        }
      } catch (error) {
        recordFailure(task, error instanceof Error ? error.message : String(error));
      }
      completed++;
      onProgress(completed, tasks.length, task.name);
      idle.push(worker);
      pump();
    };

    try {
      for (let index = 0; index < jobs; index++) {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { root: rootDir, binary },
          execArgv: process.execArgv,
          name: `precache-${index + 1}`,
        });
        worker.on('message', (message) => handleMessage(worker, message));
        worker.on('error', (error) => {
          if (!shuttingDown) fail(new Error(`precache worker failed: ${error.message}`));
        });
        worker.on('exit', (code) => {
          if (shuttingDown) return;
          if (code !== 0) {
            fail(new Error(`precache worker exited with code ${code}`));
          } else if (busy.has(worker)) {
            fail(new Error('precache worker exited unexpectedly'));
          }
        });
        workers.push(worker);
        idle.push(worker);
      }
    } catch (error) {
      fail(error);
      return;
    }
    pump();
  });
}

function workerMain() {
  let loaded = false;
  let image;
  let ranges;
  const prepare = () => {
    if (loaded) return;
    const binaryBytes = readFileSync(workerData.binary);
    const buffer = binaryBytes.buffer.slice(
      binaryBytes.byteOffset, binaryBytes.byteOffset + binaryBytes.byteLength);
    image = loadElf(buffer);
    ({ ranges } = symbols(new DataView(buffer)));
    setAssetLoader(async (name, url) => {
      const path = url instanceof URL
        ? fileURLToPath(url)
        : join(workerData.root, 'public', 'remill', name);
      return readFileSync(path);
    });
    loaded = true;
  };

  parentPort.on('message', async (task) => {
    try {
      prepare();
      const bytes = await translate(image.code, task.address, task.memoryBase, ranges);
      parentPort.postMessage({ ok: true, bytes });
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

async function main() {
  const { binary, outputDir, jobs } = parseArgs(process.argv.slice(2));
  const binaryBytes = readFileSync(binary);
  const buffer = binaryBytes.buffer.slice(
    binaryBytes.byteOffset, binaryBytes.byteOffset + binaryBytes.byteLength);
  const image = loadElf(buffer);
  const { names, ranges } = symbols(new DataView(buffer));
  const functions = new Map();
  if (names.size === 0) {
    console.log('Binary is stripped; following direct calls from the entry point.');
    functions.set(image.entry, 'entry');
  } else {
    for (const [address, name] of names)
      if (inExecutableSegment(image, address))
        functions.set(address, name || `sub_${address.toString(16)}`);
    if (!functions.has(image.entry)) functions.set(image.entry, 'entry');
  }
  setAssetLoader(async (name, url) => {
    const path = url instanceof URL
      ? fileURLToPath(url)
      : join(root, 'public', 'remill', name);
    return readFileSync(path);
  });

  const binaryHash = createHash('sha256').update(binaryBytes).digest('hex');
  const onProgress = (index, count, name) =>
    console.log(`Compiling ${index}/${count}: ${name}`);
  const onFailure = (message) => console.error(message);
  let result;
  if (jobs <= 1) {
    result = await compileFunctions(image, functions, ranges, translate,
      onProgress, onFailure);
  } else {
    console.log(`Precompiling with ${jobs} worker threads.`);
    result = await compileFunctionsParallel(image, functions, root, binary,
      jobs, onProgress, onFailure);
  }
  const { compiled, failures } = result;

  const bundle = makeBundle(binaryHash, compiled);
  mkdirSync(outputDir, { recursive: true });
  const bundlePath = join(outputDir, `${basename(binary)}.precache`);
  writeFileSync(bundlePath, bundle);
  const bundleHash = createHash('sha256').update(bundle).digest('hex');
  updateDiskManifest(binary, bundlePath, bundleHash);
  console.log(`Wrote ${compiled.length} precompiled functions to ${bundlePath}`);
  console.log(`Binary SHA-256: ${binaryHash}`);
  console.log(`Bundle SHA-256: ${bundleHash}`);
  if (failures.length) {
    console.error(`\n${failures.length} function(s) failed to compile:`);
    for (const failure of failures)
      console.error(`  ${failure.name} (0x${failure.address.toString(16)}): ${failure.message}`);
    process.exitCode = 1;
  } else {
    console.log('All functions compiled successfully.');
  }
}

if (isMainThread) {
  main().catch((error) => {
    console.error(`Precompilation failed: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  });
} else {
  workerMain();
}
