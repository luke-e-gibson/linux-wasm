# linux-wasm

Browser runtime package for Linux Wasm: streaming `.disk` images, virtual
filesystems, terminal sessions, process handles, and the x86-64 Remill/LLVM
execution pipeline.

The public API is specified in [`docs/runtime-api.md`](../docs/runtime-api.md).

## Usage

```ts
import { Runtime, loadDiskImage } from "linux-wasm";
import { Terminal } from "@xterm/xterm";

const term = new Terminal({ cols: 80, rows: 24, cursorBlink: true });
term.open(document.getElementById("terminal")!);

const disk = await loadDiskImage("public/alpine.disk");
const runtime = new Runtime(disk, { precompile: true });
await runtime.initialize();

runtime.fs.mount("/tmp", new runtime.fs.MemoryFileSystem());
runtime.fs.mount("/work", new runtime.fs.MemoryFileSystem());
runtime.fs.on("/work", "file-added", (path) => {
  console.log(`File added to /work: ${path}`);
});

const session = runtime.linkTerminal(term);
const shell = session.run("/bin/sh", []);
shell.onExit((code) => {
  session.write(`\r\nShell exited with code ${code}\r\n`);
});

await runtime.start(); // resolves with the init process exit code
```

The page must be cross-origin isolated (serve `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`).

## Package layout

- `src/index.ts` — public package exports.
- `src/runtime-api.ts` — `Runtime`, `TerminalSession`, `ProcessHandle`, and
  lifecycle management.
- `src/disk-image.ts` — streaming `loadDiskImage()` wrapper.
- `src/memory-filesystem.ts`, `src/filesystem-manager.ts`,
  `src/filesystem-store.ts` — host/memory filesystem, mounts, shared snapshot,
  and mutation events.
- `src/runtime/` — guest syscall runtime, worker entry, ELF loader, process
  table, procfs, and the worker/compiler engine.
- `src/compiler/`, `src/cache/` — lifting/compilation and IndexedDB caches.
- `src/wasm/` — generated WebAssembly/JS assets copied by `pnpm build:assets`.

## Building and testing

The package is a pnpm workspace member and has its own `build.json`, so the
repository build automation manages it:

```sh
pnpm build:runtime        # node scripts/build-native.mjs linux-wasm
pnpm --filter linux-wasm build
pnpm --filter linux-wasm test
```

The package build script lives at `runtime/scripts/build.mjs`, compiles `src/`
to `dist/` (JavaScript and declarations), and copies the generated `src/wasm/`
assets alongside the build output. `runtime/build.json` registers the package
with the repository build tool, so `scripts/build-native.mjs` plans, skips,
cleans, and rebuilds it like the other packages. The package declares its own
`typescript` dev dependency and an optional `@xterm/xterm` peer dependency for
the terminal example; it has no required runtime dependencies.
