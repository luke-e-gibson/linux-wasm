#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function usage() {
  console.error('Usage: node scripts/precompile.mjs <binary> [-o <dir>]');
  process.exit(2);
}

function parseArgs(args) {
  let binary;
  let outputDir = join(root, 'public');
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '-o') {
      if (!args[index + 1]) usage();
      outputDir = resolve(args[++index]);
    } else if (args[index].startsWith('-')) {
      usage();
    } else if (binary) {
      usage();
    } else {
      binary = resolve(args[index]);
    }
  }
  if (!binary) usage();
  return { binary, outputDir };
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

async function main() {
  const { binary, outputDir } = parseArgs(process.argv.slice(2));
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
  const { compiled, failures } = await compileFunctions(image, functions, ranges, translate,
    (index, count, name) => console.log(`Compiling ${index}/${count}: ${name}`),
    (message) => console.error(message));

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

main().catch((error) => {
  console.error(`Precompilation failed: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
