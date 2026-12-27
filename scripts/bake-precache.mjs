#!/usr/bin/env node
// Bake precompiled WebAssembly bundles for every ELF binary in a rootfs.
//
// The bundles are written into a cache directory next to the rootfs together
// with a precache.json manifest. scripts/build-disk.mjs reads that manifest
// and embeds each bundle into the streaming .disk index, so the browser can
// range-fetch precompiled functions directly from the .disk file.
//
// Compilation is spread over a single worker-thread pool shared by every
// binary. By default it uses every logical CPU core reported by the OS.
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { loadElf } from '../runtime/src/runtime/linux.ts';
import { symbols, translate } from '../runtime/src/runtime/runner.ts';
import { setAssetLoader } from '../runtime/src/compiler/wasm.ts';
import { TOOLCHAIN_VERSION } from '../runtime/src/cache/function-cache.ts';
import {
  discoverFunctions,
  inExecutableSegment,
} from '../runtime/src/compiler/precompile-functions.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAGIC = new Uint8Array([76, 87, 80, 67, 65, 67, 72, 69]);
const encoder = new TextEncoder();
const SLOT = 65536;
const MAX_WASM32_BYTES = 0x100000000;

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error(
    'Usage: node scripts/bake-precache.mjs [rootfs-dir] [-o <dir>] [-j <threads>] [--dry-run] [--strict]');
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
  return Math.max(1, cpus);
}

function parseArgs(args) {
  let rootfs;
  let outputDir;
  let jobs;
  let dryRun = false;
  let strict = false;
  let only = null;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-o' || arg === '--output') {
      if (!args[index + 1]) usage();
      outputDir = resolve(args[++index]);
    } else if (arg.startsWith('--output=')) {
      outputDir = resolve(arg.slice('--output='.length));
    } else if (arg === '-j' || arg === '--jobs') {
      if (!args[index + 1]) usage();
      jobs = parseJobs(args[++index]);
    } else if (arg.startsWith('--jobs=')) {
      jobs = parseJobs(arg.slice('--jobs='.length));
    } else if (arg === '-n' || arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--only') {
      if (!args[index + 1]) usage();
      only = args[++index];
    } else if (arg.startsWith('--only=')) {
      only = arg.slice('--only='.length);
    } else if (arg === '-h' || arg === '--help') {
      usage();
    } else if (arg.startsWith('-')) {
      usage(`unknown option: ${arg}`);
    } else if (rootfs) {
      usage(`unexpected argument: ${arg}`);
    } else {
      rootfs = resolve(arg);
    }
  }
  rootfs ??= join(root, 'docker-disk', 'out', 'debian', 'image');
  outputDir ??= join(dirname(rootfs), 'precache');
  return { rootfs, outputDir, jobs: jobs ?? defaultJobs(), dryRun, strict, only };
}

function looksLikeElf(hostPath) {
  let fd;
  try {
    fd = openSync(hostPath, 'r');
    const header = Buffer.alloc(6);
    if (readSync(fd, header, 0, 6, 0) < 4) return false;
    return header[0] === 0x7f && header[1] === 0x45 &&
      header[2] === 0x4c && header[3] === 0x46 &&
      header[4] === 2 && header[5] === 1;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function collectElfFiles(rootDir, only) {
  const files = [];
  const walk = (relDir) => {
    const hostDir = relDir ? join(rootDir, ...relDir.split('/')) : rootDir;
    const entries = readdirSync(hostDir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const hostPath = join(rootDir, ...rel.split('/'));
      let stat;
      try {
        stat = lstatSync(hostPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(rel);
      } else if (stat.isFile() && stat.size > 0 &&
          (!only || rel.includes(only)) && looksLikeElf(hostPath)) {
        files.push({ rel, hostPath, size: stat.size });
      }
    }
  };
  walk('');
  return files;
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

function discoverBinary(hostPath, relativePath) {
  const bytes = readFileSync(hostPath);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const view = new DataView(buffer);
  const image = loadElf(buffer);
  let names = new Map();
  try {
    ({ names } = symbols(view));
  } catch {
    // Unwind tables and the entry point can still describe the binary.
  }
  const maxFunctions = Math.floor(MAX_WASM32_BYTES / SLOT) - 1;
  const discovered = discoverFunctions(image, view, names);
  let functions = discovered;
  let dropped = 0;
  if (discovered.size > maxFunctions) {
    const kept = [...discovered].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0).slice(0, maxFunctions);
    const capped = new Map(kept);
    if (image.entry !== 0n && discovered.has(image.entry) && !capped.has(image.entry)) {
      const last = [...capped.keys()].pop();
      if (last !== undefined) capped.delete(last);
      capped.set(image.entry, discovered.get(image.entry));
    }
    dropped = discovered.size - capped.size;
    functions = capped;
  }
  const binaryHash = createHash('sha256').update(bytes).digest('hex');
  return {
    path: hostPath,
    relativePath,
    relativePaths: [relativePath],
    binaryHash,
    image: {
      entry: image.entry,
      code: { addr: image.code.addr, bytes: { length: image.code.bytes.length } },
    },
    functions,
    compiled: [],
    failures: [],
    done: 0,
    printed: false,
    dropped,
  };
}

function discoverFromModule(plan, bytes, state, enqueue) {
  const module = new WebAssembly.Module(bytes);
  for (const { name: imported } of WebAssembly.Module.imports(module)) {
    const match = imported.match(/^sub_([0-9a-f]+)$/);
    if (!match) continue;
    const target = BigInt(`0x${match[1]}`);
    if (!inExecutableSegment(plan.image, target) || plan.functions.has(target)) continue;
    if ((plan.functions.size + 1) * SLOT > MAX_WASM32_BYTES)
      throw new Error('function bases exceed the wasm32 runtime memory limit');
    const targetName = plan.functions.get(target) || `sub_${match[1]}`;
    plan.functions.set(target, targetName);
    enqueue(state, {
      planIndex: state.planIndex,
      binary: plan.path,
      address: target,
      name: targetName,
      memoryBase: plan.functions.size * SLOT,
    });
  }
}

function compileAll(plans, jobs) {
  const states = plans.map((plan, planIndex) => ({
    plan,
    planIndex,
    pending: [],
  }));
  let totalTasks = 0;
  for (let planIndex = 0; planIndex < plans.length; planIndex++) {
    const plan = plans[planIndex];
    const state = states[planIndex];
    const ordered = [...plan.functions].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0);
    if (!ordered.length) continue;
    if ((ordered.length + 1) * SLOT > MAX_WASM32_BYTES)
      throw new Error(`${plan.relativePath}: too many functions for wasm32 memory`);
    for (let index = 0; index < ordered.length; index++) {
      const [address, name] = ordered[index];
      state.pending.push({
        planIndex,
        binary: plan.path,
        address,
        name,
        memoryBase: (index + 1) * SLOT,
      });
    }
    totalTasks += ordered.length;
  }
  if (!totalTasks) return Promise.resolve();

  const workerCount = Math.min(jobs, totalTasks);
  const workStates = states.filter((state) => state.pending.length > 0);
  return new Promise((resolvePromise, rejectPromise) => {
    const workers = [];
    const idle = [];
    const busy = new Map();
    const primary = new Map();
    const unclaimed = [...workStates];
    let completed = 0;
    let active = 0;
    let settled = false;
    let shuttingDown = false;
    let lastOutput = 0;

    const cleanupWorkers = async () => {
      shuttingDown = true;
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (lastOutput) process.stdout.write('\n');
      cleanupWorkers().then(() => resolvePromise());
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanupWorkers().then(() => rejectPromise(error));
    };
    const enqueue = (state, task) => {
      state.pending.push(task);
      totalTasks++;
    };
    const planComplete = (state) =>
      state.plan.done >= state.plan.functions.size;
    // Each application gets one dedicated worker first. Once every application
    // has a worker, remaining workers are helpers for the largest pending queue.
    const primaryFor = (worker) => {
      let state = primary.get(worker);
      if (state && planComplete(state)) {
        state = null;
        primary.set(worker, null);
      }
      if (!state && unclaimed.length > 0) {
        state = unclaimed.shift();
        primary.set(worker, state);
      } else if (state === undefined) {
        primary.set(worker, null);
      }
      return state;
    };
    const pickTask = (worker) => {
      const primaryState = primaryFor(worker);
      if (primaryState && primaryState.pending.length > 0) {
        return { state: primaryState, task: primaryState.pending.shift() };
      }
      let best = null;
      for (const state of workStates) {
        if (state.pending.length === 0) continue;
        if (!best || state.pending.length > best.pending.length) best = state;
      }
      if (!best) return null;
      return { state: best, task: best.pending.shift() };
    };
    const report = (plan, force) => {
      const total = plan.functions.size;
      if (!total) return;
      const now = Date.now();
      const done = plan.done;
      if (!force && done !== total && now - lastOutput < 100) return;
      lastOutput = now;
      const name = plan.relativePath;
      const percent = Math.floor(done * 100 / total);
      const line = `  ${completed}/${totalTasks}(${Math.floor(completed * 100 / totalTasks)}%) ${name} ${done}/${total} (${percent}%)`;
      if (done >= total) {
        process.stdout.write(`\r\x1b[2K${line}\n`);
        plan.printed = true;
      } else {
        process.stdout.write(`\r\x1b[2K${line}`);
      }
    };
    const pump = () => {
      if (settled) return;
      while (idle.length > 0) {
        const worker = idle[idle.length - 1];
        const choice = pickTask(worker);
        if (!choice) break;
        idle.pop();
        busy.set(worker, choice);
        active++;
        try {
          worker.postMessage(choice.task);
        } catch (error) {
          busy.delete(worker);
          active--;
          fail(error);
          return;
        }
      }
      if (!settled && active === 0 &&
          workStates.every((state) => state.pending.length === 0)) {
        finish();
      }
    };
    const handleMessage = (worker, message) => {
      if (settled) return;
      const assignment = busy.get(worker);
      if (!assignment) return;
      const { task, state } = assignment;
      busy.delete(worker);
      active--;
      const plan = state.plan;
      try {
        if (!message.ok) {
          plan.failures.push({
            address: task.address, name: task.name, message: message.error,
          });
        } else {
          const bytes = message.bytes instanceof Uint8Array
            ? message.bytes
            : new Uint8Array(message.bytes);
          try {
            discoverFromModule(plan, bytes, state, enqueue);
          } catch (error) {
            plan.failures.push({
              address: task.address, name: task.name,
              message: error instanceof Error ? error.message : String(error),
            });
          }
          plan.compiled.push({
            address: task.address,
            name: task.name,
            memoryBase: task.memoryBase,
            bytes,
          });
        }
      } catch (error) {
        plan.failures.push({
          address: task.address, name: task.name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      completed++;
      plan.done++;
      report(plan, plan.done >= plan.functions.size);
      idle.push(worker);
      pump();
    };

    try {
      for (let index = 0; index < workerCount; index++) {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { root },
          execArgv: process.execArgv,
          name: `bake-precache-${index + 1}`,
        });
        worker.on('message', (message) => handleMessage(worker, message));
        worker.on('error', (error) => {
          if (!shuttingDown) fail(new Error(`precache worker failed: ${error.message}`));
        });
        worker.on('exit', (code) => {
          if (shuttingDown) return;
          if (code !== 0) fail(new Error(`precache worker exited with code ${code}`));
          else if (busy.has(worker)) fail(new Error('precache worker exited unexpectedly'));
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
  let loadedPath = null;
  let image;
  let ranges;
  setAssetLoader(async (name, url) => {
    const path = url instanceof URL
      ? fileURLToPath(url)
      : join(workerData.root, 'public', 'remill', name);
    return readFileSync(path);
  });
  parentPort.on('message', async (task) => {
    try {
      if (loadedPath !== task.binary) {
        const binaryBytes = readFileSync(task.binary);
        const buffer = binaryBytes.buffer.slice(
          binaryBytes.byteOffset, binaryBytes.byteOffset + binaryBytes.byteLength);
        image = loadElf(buffer);
        ({ ranges } = symbols(new DataView(buffer)));
        loadedPath = task.binary;
      }
      const bytes = await translate(image.code, task.address, task.memoryBase, ranges,
        '__lifted_self');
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
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.rootfs)) {
    throw new Error(`rootfs folder does not exist: ${opts.rootfs}`);
  }
  const stats = statSync(opts.rootfs);
  if (!stats.isDirectory()) throw new Error(`rootfs is not a directory: ${opts.rootfs}`);
  if (opts.outputDir === opts.rootfs || opts.outputDir.startsWith(`${opts.rootfs}${sep}`)) {
    throw new Error(`output ${opts.outputDir} is inside the rootfs ${opts.rootfs}`);
  }

  const startedAt = Date.now();
  const elfFiles = collectElfFiles(opts.rootfs, opts.only);
  console.log(`Rootfs: ${opts.rootfs}`);
  console.log(`Found ${elfFiles.length} ELF file(s).`);
  const plans = [];
  const byHash = new Map();
  const skipped = [];
  for (const file of elfFiles) {
    let plan;
    try {
      plan = discoverBinary(file.hostPath, file.rel);
    } catch (error) {
      skipped.push(`${file.rel} (${error instanceof Error ? error.message : error})`);
      continue;
    }
    if (plan.functions.size === 0) {
      skipped.push(`${file.rel} (no executable functions)`);
      continue;
    }
    if (plan.dropped) {
      console.warn(
        `Warning: ${file.rel} has more functions than fit in wasm32 memory; ` +
        `keeping ${plan.functions.size} and omitting ${plan.dropped}.`);
    }
    const existing = byHash.get(plan.binaryHash);
    if (existing) {
      existing.relativePaths.push(file.rel);
      continue;
    }
    byHash.set(plan.binaryHash, plan);
    plans.push(plan);
  }

  const binaryFunctions = plans.reduce((total, plan) => total + plan.functions.size, 0);
  const queuedWorkers = Math.min(opts.jobs, Math.max(1, binaryFunctions));
  console.log(
    `Binaries: ${plans.length} unique, ${binaryFunctions} function(s) queued across ` +
    `${queuedWorkers} worker thread(s) (${availableParallelism()} logical CPUs).`);
  if (skipped.length) {
    console.log(`Skipped ${skipped.length} ELF file(s): ${skipped.slice(0, 3).join(', ')}` +
      `${skipped.length > 3 ? ', ...' : ''}`);
  }
  if (!plans.length) throw new Error('no executable ELF functions found to precache');
  if (opts.dryRun) {
    for (const plan of plans) {
      console.log(`  ${plan.relativePath}: ${plan.functions.size} function(s)`);
    }
    console.log(`Dry run: would write bundles for ${plans.length} binary(ies) to ${opts.outputDir}`);
    return;
  }

  console.log(`Compiling with ${queuedWorkers} worker threads...`);
  await compileAll(plans, opts.jobs);

  mkdirSync(opts.outputDir, { recursive: true });
  const manifest = {
    format: 1,
    toolchainVersion: TOOLCHAIN_VERSION,
    rootfs: opts.rootfs,
    bundles: {},
  };
  let totalCompiled = 0;
  let totalFailed = 0;
  let totalBytes = 0;
  for (const plan of plans) {
    if (!plan.compiled.length) {
      totalFailed += plan.failures.length;
      continue;
    }
    plan.compiled.sort((left, right) => left.memoryBase - right.memoryBase);
    const bundle = makeBundle(plan.binaryHash, plan.compiled);
    const bundleRel = `${plan.relativePath}.precache`;
    const bundlePath = join(opts.outputDir, ...bundleRel.split('/'));
    mkdirSync(dirname(bundlePath), { recursive: true });
    writeFileSync(bundlePath, bundle);
    const hash = createHash('sha256').update(bundle).digest('hex');
    totalCompiled += plan.compiled.length;
    totalFailed += plan.failures.length;
    totalBytes += bundle.length;
    for (const relativePath of plan.relativePaths) {
      manifest.bundles[relativePath] = {
        file: bundleRel,
        hash,
        binaryHash: plan.binaryHash,
        functions: plan.compiled.length,
        failures: plan.failures.length,
      };
    }
  }
  const manifestPath = join(opts.outputDir, 'precache.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Wrote ${totalCompiled} precompiled function(s) in ${plans.length} bundle(s) ` +
    `(${totalBytes} bytes) to ${opts.outputDir} in ${elapsed}s.`);
  if (totalFailed) {
    const sample = plans.flatMap((plan) => plan.failures.map((failure) => ({
      binary: plan.relativePath, ...failure,
    }))).slice(0, 5);
    console.warn(`${totalFailed} function(s) could not be precompiled and will fall back on demand.`);
    for (const failure of sample) {
      console.warn(`  ${failure.binary}: ${failure.name} at ` +
        `0x${failure.address.toString(16)}: ${String(failure.message).split('\n')[0]}`);
    }
    if (opts.strict) process.exitCode = 1;
  }
  console.log(`Manifest: ${join(opts.outputDir, 'precache.json')}`);
}

if (isMainThread) {
  main().catch((error) => {
    console.error(`Precache bake failed: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  });
} else {
  workerMain();
}
