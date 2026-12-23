// Usage (from the Vite project root):
//   node scripts/build.js              build everything and copy it into the app
//   node scripts/build.js --copy-only  just copy the existing outputs
// REMILL_DIR overrides where the Docker build files are. JOBS sets parallelism.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (msg) => { console.error(`\nerror: ${msg}`); process.exit(1); };
const firstWith = (dirs, file) => dirs.find((d) => d && existsSync(join(d, file)));

const remill = firstWith(
  [process.env.REMILL_DIR && resolve(process.env.REMILL_DIR),
    join(root, 'native', 'remill')],
  'build-wasm.sh') ?? fail('cannot find build-wasm.sh under native/remill; set REMILL_DIR');
const irc = firstWith([join(remill, 'irc')], 'irc.cpp')
  ?? fail('cannot find the irc folder (irc.tar.gz)');
const linux = firstWith([join(remill, 'linux')], 'hello.c')
  ?? fail('cannot find the linux folder containing hello.c');
const native = join(root, 'native');

const docker = (...args) => {
  console.log(`\n> docker ${args.join(' ')}`);
  try {
    execFileSync('docker', args, { stdio: 'inherit' });
  } catch {
    fail('docker command failed (see output above)');
  }
};
const inContainer = (image, ...cmd) =>
  docker('run', '--rm', '-v', `${linux}:/w`, '-w', '/w', image, ...cmd);

if (!process.argv.includes('--copy-only')) {
  const jobs = ['--build-arg', `JOBS=${process.env.JOBS ?? 4}`];
  // Keep earlier output out of the irc build context, or it recompiles every time.
  const ignore = join(irc, '.dockerignore');
  if (!existsSync(ignore)) writeFileSync(ignore, 'dist-irc\n.dockerignore\n');

  docker('build', ...jobs, '--target', 'artifacts', '--output', join(remill, 'dist'), remill);
  docker('build', ...jobs, '--target', 'wasm', '-t', 'remill-wasm-build', remill);
  docker('build', ...jobs, '--output', join(irc, 'dist-irc'), irc);
  docker('build', '--output', join(native, 'lua', 'out'), join(native, 'lua'));
  for (const name of ['hello', 'ptr'])
    inContainer('gcc:14', 'gcc', '-static', '-nostdlib', '-ffreestanding', '-fno-pie',
      '-no-pie', '-O1', '-fno-stack-protector', '-mgeneral-regs-only', `${name}.c`, '-o', name);
}

const web = join(remill, 'dist', 'web');
const out = join(irc, 'dist-irc');
const files = {
  'src/wasm': [
    join(web, 'remill-lift-22.js'), join(web, 'remill-lift-22.wasm'),
    join(out, 'irc.js'), join(out, 'irc.wasm'),
  ],
  'public/remill': [
    join(remill, 'dist', 'share', 'remill', '22', 'semantics', 'amd64.bc'),
    join(out, 'builtins.a'),
  ],
  public: [join(linux, 'hello'), join(linux, 'ptr'), join(native, 'lua', 'out', 'lua')],
};

const missing = Object.values(files).flat().filter((f) => !existsSync(f));
if (missing.length) fail(`missing build outputs:\n  ${missing.join('\n  ')}`);

console.log();
for (const [dir, sources] of Object.entries(files)) {
  mkdirSync(join(root, dir), { recursive: true });
  for (const src of sources) {
    const baseName = src.split(/[\\/]/).pop();
    const name = dir === 'public' ? `${baseName}.elf` : baseName;
    copyFileSync(src, join(root, dir, name));
    console.log(`${dir}/${name}`);
  }
}
