# linux-wasm

linux-wasm is a browser-based Linux environment. It runs static ELF executables
through the Remill WebAssembly lifter and supports BusyBox, Lua, and the
included test executables.

## Prerequisites

- Node.js 22 and pnpm
- Docker Desktop configured for Linux containers
- Internet access for the first native asset build
- At least 16 GB of memory is recommended for building Remill

Install the Vite dependencies:

```powershell
pnpm install
```

## Front-end development

The generated Remill and ELF assets are already checked out in this repository,
so the normal development build does not need Docker:

```powershell
pnpm dev
```

Open the URL printed by Vite. Run a production build with:

```powershell
pnpm build
pnpm preview
```

The production output is written to `dist/`.

## Rebuild native and WebAssembly assets

`pnpm build:assets` rebuilds the Remill WebAssembly lifter, IRC compiler,
Lua executable, and the `hello`/`ptr` test executables, then copies their
outputs into `src/` and `public/`. This is a long, network-dependent build:

```powershell
$env:JOBS = "8"
pnpm build:assets
```

Set `JOBS` lower if Docker or LLVM is killed for lack of memory. Set
`REMILL_DIR` if the Remill sources are outside this repository.

To rebuild BusyBox separately:

```powershell
docker build --output public busybox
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
pnpm precompile public/busybox -o public
pnpm precompile public/lua -o public
```

The command writes a `.precache` bundle and updates `public/disk.json`. Use
`-o` to choose an output directory; it defaults to `public/`.

## Tests

```powershell
pnpm test
```
