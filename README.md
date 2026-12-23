# linux-wasm


linux-wasm is a browser-based Linux environment. It runs static ELF executables
through the Remill WebAssembly lifter and supports BusyBox, Lua, and the
included test executables.

A precompiled demo is available here: [Demo](https://wlinux.lukegibson.dev), this does not seem to work on firefox at the moment please we a chromium based web browser

## Prerequisites

- Node.js 22.6+ and pnpm
- Docker
- Internet access for the first native asset build
- At least 16 GB of memory is recommended for building Remill
- At least 12gb of space

Install the Vite dependencies:

```powershell
pnpm install
```

## Front-end development

Generate the browser runtime assets with Docker before the first development
build. The generated JavaScript and WebAssembly bundles are copied into
`src/wasm/` and are not committed:

```powershell
pnpm build:assets
pnpm dev
```

Open the URL printed by Vite. Run a production build with:

```powershell
pnpm build
pnpm preview
```

The build type-checks TypeScript before writing the production output to `dist/`.

## Rebuild native and WebAssembly assets

The Docker asset build generates the Remill and IRC JavaScript/WebAssembly
bundles and copies those generated files into `src/wasm/`. The application
code is organized under `src/compiler/` (lifting and compilation), `src/runtime/`
(guest runtime, filesystem, ELF loader, and worker runner), and `src/cache/`
(IndexedDB caches). `pnpm build:assets` also rebuilds the Lua executable and
the `hello`/`ptr` test executables, copying their outputs into `public/`. The
Docker build contexts are grouped under `native/` (`busybox/`, `lua/`, and
`remill/`). This is a long, network-dependent build:

```powershell
$env:JOBS = "8"
pnpm build:assets
```

Set `JOBS` lower if Docker or LLVM is killed for lack of memory. Set
`REMILL_DIR` if the Remill sources are outside this repository.

To rebuild BusyBox separately:

```powershell
docker build --output public native/busybox
```

After rebuilding assets, copy existing outputs without rebuilding them:

```powershell
pnpm build:assets-copy
```

Build or refresh only Remill with:

```powershell
pnpm build-remill
```

## Precompile ELF functions

Precompile a static executable to reduce browser-side compilation time:

```powershell
pnpm precompile public/busybox.elf -o public
pnpm precompile public/lua.elf -o public
```

The command writes a `.precache` bundle and updates `public/disk.json`. Use
`-o` to choose an output directory; it defaults to `public/`.

## Tests

Test files live in `tests/` and are run with Node.js TypeScript support:

```powershell
pnpm test
```
