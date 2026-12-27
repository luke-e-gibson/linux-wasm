#!/usr/bin/env node
// Build the standalone linux-wasm runtime package:
//   runtime/src/**/*.ts + runtime/src/wasm -> runtime/dist/**/*.js|d.ts|assets
// TypeScript rewrites relative .ts import specifiers to .js; the worker URL
// string and wasm asset directory are patched/copied here.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(pkg, '..');
const dist = join(pkg, 'dist');
const src = join(pkg, 'src');

function fail(message) {
  console.error(`build-runtime: ${message}`);
  process.exit(1);
}

// Prefer the package's own TypeScript dependency, falling back to a workspace
// hoisted install when running from the repository checkout.
const tscCandidates = [
  join(pkg, 'node_modules', 'typescript', 'bin', 'tsc'),
  join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
];
const tsc = tscCandidates.find((candidate) => existsSync(candidate));
if (!tsc) fail(`TypeScript compiler not found (looked in ${tscCandidates.join(', ')})`);

rmSync(dist, { recursive: true, force: true });

const result = spawnSync(
  process.execPath,
  [tsc, '-p', join(pkg, 'tsconfig.build.json')],
  { cwd: pkg, stdio: 'inherit' },
);
if (result.error) fail(result.error.message);
if (result.status !== 0) process.exit(result.status ?? 1);

if (!existsSync(join(dist, 'index.js')) || !existsSync(join(dist, 'index.d.ts'))) {
  fail('expected dist/index.js and dist/index.d.ts after compilation');
}

// The emitted worker URL is still a source .ts specifier; point it at the
// compiled guest-worker.js next to runner.js.
const runnerFile = join(dist, 'runtime', 'runner.js');
if (!existsSync(runnerFile)) fail('missing dist/runtime/runner.js');
const runnerSource = readFileSync(runnerFile, 'utf8');
const patched = runnerSource.replaceAll('./guest-worker.ts', './guest-worker.js');
if (patched !== runnerSource) writeFileSync(runnerFile, patched);

// Copy generated WASM/JS runtime assets into the package output.
const wasmDir = join(src, 'wasm');
if (existsSync(wasmDir)) {
  const outWasm = join(dist, 'wasm');
  mkdirSync(outWasm, { recursive: true });
  for (const entry of readdirSync(wasmDir)) {
    const from = join(wasmDir, entry);
    if (!statSync(from).isFile()) continue;
    cpSync(from, join(outWasm, entry), { force: true });
  }
}

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    count += entry.isDirectory() ? countFiles(join(dir, entry.name)) : 1;
  }
  return count;
}

console.log(
  `Built linux-wasm package: ${relative(root, dist).replaceAll('\\', '/')} (${countFiles(dist)} files)`,
);
