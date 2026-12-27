// Usage (from the Vite project root):
//   node scripts/build.js              build native assets and copy them into the app
//   node scripts/build.js --copy-only  just copy the existing outputs
// The native packages are built through scripts/build-native.mjs from their
// build.json files. JOBS sets compiler parallelism for Docker builds.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (msg) => { console.error(`\nerror: ${msg}`); process.exit(1); };
const nativeRoot = join(root, 'native');
const lifter = join(nativeRoot, 'lifter');
const irc = join(nativeRoot, 'irc');
const runtime = join(nativeRoot, 'runtime');

if (!process.argv.includes('--copy-only')) {
  console.log('\n> node scripts/build-native.mjs remill irc runtime');
  try {
    execFileSync(
      process.execPath,
      [join(root, 'scripts', 'build-native.mjs'), 'remill', 'irc', 'runtime'],
      { cwd: root, stdio: 'inherit' },
    );
  } catch {
    fail('native asset build failed (see output above)');
  }
}

const files = {
  'runtime/src/wasm': [
    join(lifter, 'dist', 'web', 'remill-lift-22.js'),
    join(lifter, 'dist', 'web', 'remill-lift-22.wasm'),
    join(irc, 'out', 'irc.js'),
    join(irc, 'out', 'irc.wasm'),
  ],
  'public/remill': [
    join(lifter, 'dist', 'share', 'remill', '22', 'semantics', 'amd64.bc'),
    join(irc, 'out', 'builtins.a'),
    join(runtime, 'out', 'runtime.o'),
  ],
};

const missing = Object.values(files).flat().filter((f) => !existsSync(f));
if (missing.length) fail(`missing build outputs:\n  ${missing.join('\n  ')}`);

console.log();
for (const [dir, sources] of Object.entries(files)) {
  mkdirSync(join(root, dir), { recursive: true });
  for (const src of sources) {
    const name = src.split(/[\\/]/).pop();
    copyFileSync(src, join(root, dir, name));
    console.log(`${dir}/${name}`);
  }
}
