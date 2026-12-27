# linux-wasm


linux-wasm is a browser-based Linux environment. It runs static ELF executables
through the Remill WebAssembly lifter and supports BusyBox, Lua, and the
included test executables.

A precompiled demo is available here: [Demo](https://wlinux.lukegibson.dev), this does not seem to work on firefox at the moment please we a chromium based web browser

## Syscalls

The runtime implements **73 x86-64 Linux syscall numbers** in
`runtime/src/runtime/guest.ts` (some are minimal stubs or only support the flags
needed by BusyBox). Implemented calls:

- **Process, identity, and memory:** `mmap(9)`, `mprotect(10)`, `munmap(11)`,
  `brk(12)`, `getpid(39)`, `clone(56, limited flags)`, `fork(57)`,
  `execve(59)`, `exit(60)`, `wait4(61)`, `getcwd(79)`, `chdir(80)`,
  `fchdir(81)`, `getuid(102)`, `getgid(104)`, `setuid(105)`,
  `setgid(106)`, `geteuid(107)`, `getegid(108)`, `setpgid(109)`,
  `getppid(110)`, `getpgrp(111)`, `getpgid(121)`, `arch_prctl(158)`,
  `prctl(157)`, `gettid(186)`, `tkill(200)`, `set_tid_address(218)`,
  `exit_group(231)`.
- **Files, pipes, and descriptors:** `read(0)`, `write(1)`, `open(2)`,
  `close(3)`, `stat(4)`, `fstat(5)`, `lstat(6)`, `poll(7)`, `lseek(8)`,
  `readv(19)`, `writev(20)`, `access(21)`, `pipe(22)`, `dup(32)`, `dup2(33)`,
  `sendfile(40)`, `socket(41)`, `fcntl(72)`, `rename(82)`, `mkdir(83)`, `rmdir(84)`,
  `unlink(87)`, `readlink(89)`, `getdents64(217)`, `utimes(235)`, `openat(257)`,
  `mkdirat(258)`, `futimesat(261)`, `newfstatat(262)`, `unlinkat(263)`,
  `readlinkat(267)`, `faccessat(269)`, `utimensat(280)`, `dup3(292)`,
  `pipe2(293)`.
- **Signals, time, and system information:** `rt_sigaction(13)`,
  `rt_sigprocmask(14)`, `ioctl(16)`, `nanosleep(35)`, `uname(63)`,
  `gettimeofday(96)`, `sysinfo(99)`, `rt_sigsuspend(130)`, `clock_gettime(228)`.

Current limitations include anonymous-only `mmap`, no-op `mprotect`/`munmap`,
no real signal handler delivery, single-thread `clone`, and a fixed subset of
`ioctl` and `fcntl` operations.

### What is still needed for most Linux programs

The remaining work is grouped below roughly by how much it blocks running
common Linux binaries:

| Area | Missing syscalls | What they provide / why they are needed |
| --- | --- | --- |
| Threads and userspace locking | `futex(202)`, `set_robust_list(273)`, `get_robust_list(274)`, `clone3(435)`, full `clone` flags, `rseq(334)` | Mutexes, condition variables, `pthread_create`, C++/Rust runtimes, thread-local storage, and safe thread cleanup. |
| Dynamic executables | File-backed `mmap(9)`, `mremap(25)`, `madvise(28)`, `msync(26)`, ELF `PT_INTERP`/shared-library loading | Running normally linked ELF files that depend on `ld-linux`/`ld-musl` and shared libraries instead of requiring fully static executables. |
| Randomness | `getrandom(318)`, plus `/dev/urandom` | Startup canaries, hash seeds, temporary names, cryptography, and libraries that assume the kernel CSPRNG. |
| Signals | `kill(62)`, `tgkill(234)`, `rt_sigreturn(15)`, `sigaltstack(131)`, `pause(34)`, `rt_sigpending(127)`, `rt_sigtimedwait(128)` | Real signal delivery and handler return, process-to-process signalling, shell job control, timeouts, debuggers, and crash handling. Signal handlers are currently recorded but not invoked. |
| File metadata and mutation | `truncate(76)`, `ftruncate(77)`, `chmod(90)`, `fchmod(91)`, `fchmodat(268)`, `chown(92)`, `fchown(93)`, `lchown(94)`, `fchownat(260)`, `umask(95)`, `statx(332)`, `statfs(137)`, `fstatfs(138)` | Editors, build tools, package managers, shells (`umask`), and programs that truncate, chmod, or inspect filesystems. |
| Links and path operations | `symlink(88)`, `symlinkat(266)`, `link(86)`, `linkat(265)`, `renameat(264)`, `renameat2(316)`, `mknod(133)`, `mknodat(259)` | `ln`, package installation, atomic file replacement, and programs that create symlinks or hard links. |
| Durability and locking | `fsync(74)`, `fdatasync(75)`, `sync(162)`, `syncfs(306)`, `flock(73)`, `fcntl` byte-range locks, `fallocate(285)` | Databases, SQLite, package managers, editors, and any tool that expects durable or locked files. |
| Time and scheduling | `time(201)`, `clock_getres(229)`, `clock_nanosleep(230)`, `getitimer(36)`, `setitimer(38)`, `alarm(37)`, `sched_yield(24)`, `sched_getaffinity(204)`, `sched_setaffinity(203)`, `getrusage(98)`, `times(100)` | Timeouts, CPU counts (`nproc`), cooperative scheduling, resource usage reporting, and libc/runtime timing. |
| Limits and resource queries | `getrlimit(97)`, `setrlimit(160)`, `prlimit64(302)` | Allocators, runtimes, and utilities that probe stack size, file-descriptor limits, and memory limits. |
| Event loops and async I/O | `select(23)`, `pselect6(270)`, `ppoll(271)`, `epoll_create1(291)`, `epoll_ctl(233)`, `epoll_wait(232)`, `eventfd2(290)`, `timerfd_create(283)`, `timerfd_settime(286)`, `signalfd4(289)` | Event-driven programs, servers, shells, and runtimes that wait on multiple descriptors, timers, or signals. |
| Sockets and IPC | `socketpair(53)`, `bind(49)`, `listen(50)`, `accept(43)`, `accept4(288)`, `connect(42)`, `sendto(44)`, `recvfrom(45)`, `sendmsg(46)`, `recvmsg(47)`, `shutdown(48)`, `setsockopt(54)`, `getsockopt(55)` | Local IPC (`AF_UNIX`/`socketpair`) and networking. `socket(41)` only allocates an unconnected descriptor (AF_UNIX/AF_INET/AF_INET6); the browser runtime would need a backend for TCP/UDP, for example over WebSockets or a proxy. |
| Process creation details | `vfork(58)`, `waitid(247)`, `close_range(436)`, `execveat(322)`, `pidfd_open(434)`, `pidfd_send_signal(424)` | Modern libc `posix_spawn`/`system`, status APIs, and descriptor cleanup during spawn. |
| Identity and capabilities | `getgroups(115)`, `setgroups(116)`, `getresuid(118)`, `getresgid(120)`, `setresuid(117)`, `setresgid(119)`, `capget(125)`, `capset(126)` | Programs that inspect or drop supplementary groups and capabilities. |
| Special filesystems and devices | Dynamic `/proc` (maps, status, cpuinfo, meminfo), `/dev/urandom`, `memfd_create(319)` | `ps`, `top`, `free`, runtimes that inspect `/proc/self`, and programs that need anonymous in-memory files. |

The largest steps toward running ordinary Linux binaries are therefore: real
threads (`futex` + full `clone`/`clone3`), `getrandom`, real signal delivery,
file-backed `mmap` plus a dynamic linker, and the common file-metadata/time
syscalls above.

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

The browser runtime is an independent package in `runtime/` (`linux-wasm`),
built through the repository's `build-native.mjs` package automation (see
`runtime/build.json`; `pnpm build:runtime`). The demo app in `src/` imports it
through the pnpm workspace link.

Generate the browser runtime assets with Docker before the first development
build. The generated JavaScript and WebAssembly bundles are copied into
`runtime/src/wasm/` and are not committed:

```powershell
pnpm build:assets
pnpm dev
```

Open the URL printed by Vite. Run a production build with:

```powershell
pnpm build
pnpm preview
```

`pnpm dev` and `pnpm build` build the `linux-wasm` runtime package first. The
build type-checks TypeScript before writing the production output to `dist/`.

## Rebuild native and WebAssembly assets

The native packages live under `native/`: `lifter/` (package `remill`)
compiles Remill to WebAssembly, `irc/` (package `irc`, depending on `remill`)
builds the LLVM IR to wasm compiler, and `runtime/` (package `runtime`) compiles
the guest runtime object. Each folder has its own `build.json`; the generated
JavaScript/WebAssembly bundles are copied into `runtime/src/wasm/` and
`public/remill/`. The runtime package (folder `runtime/`, package name
`linux-wasm`) is organized under `runtime/src/compiler/` (lifting and
compilation), `runtime/src/runtime/` (guest runtime, filesystem, ELF loader,
and worker runner), and `runtime/src/cache/` (IndexedDB caches). Its public API
is in `runtime/src/index.ts` and documented in `docs/runtime-api.md`. This is a
long, network-dependent build:

```powershell
$env:JOBS = "8"
pnpm build:assets
```

Set `JOBS` lower if Docker or LLVM is killed for lack of memory.

To rebuild the Remill lifter separately (the `irc` package automatically builds
it first when needed because it depends on the `remill` Docker image):

```powershell
pnpm build-remill
```

Build the individual packages through the native build system, for example:

```powershell
pnpm build:native remill irc runtime
```

After rebuilding assets, copy existing outputs into the app without rebuilding:

```powershell
pnpm build:assets-copy
```

## Native package build automation

Packages described by a `build.json` anywhere in the project (for example
`runtime/build.json`, `native/irc/build.json`, or `docker-disk/build.json`)
can be built with the interactive CLI, which recursively scans the project root for
packages. It shows a progress bar with the package and step currently running
and writes a `build.lock` file next to each package's `build.json` after each
successful build.

A package can declare `"dependsOn": ["other-package"]`. Dependencies are built
first in topological order, are included automatically when a dependent package
is selected, and changing a dependency's inputs also rebuilds its dependents.
For example, `irc` depends on `remill` because its Dockerfile starts from the
`remill-wasm-build` image produced by the `remill` package.

A build step can also be a `"type": "sub-build"` group with a `"sub-package"`
name and its own nested `"build"` array (and optional `"artifacts"` and
`"condition"`). Nested steps run in order with `PACKAGE` set to the sub-package
name, and `${SUB_PACKAGE}`, `${PARENT_PACKAGE}`, and `${PACKAGE}` are available
for interpolation. The Docker image package uses sub-builds to build the Alpine
and BusyBox disk images, each step declaring the artifact it produces.

Every step (a `cmd`, `copy`, `Dockerfile`, or `sub-build` group) can declare
`"artifacts"`. The build tool records a separate input hash for each step in
`build.lock` and hashes only the files that step references (for example its
Dockerfile, the scripts in its command, or its copy source). A step runs only
when one of its artifacts is missing, its own inputs or definition changed, or
an earlier step in the same sub-build needs to run. Sibling sub-builds are
independent, so editing the BusyBox Dockerfile does not rebuild the Alpine disk.
Package-level `"artifacts"` are still supported and require every step to run
when one is missing.

```powershell
pnpm build:native lua
pnpm build:native lua --precache
pnpm build:native --list
pnpm build:native all --force
```

The lock is updated after each successful step, so progress from completed steps
is kept even if a later step fails.

Remove artifacts and `build.lock` files with the clean command:

```powershell
pnpm clean:native lua
pnpm clean:native
pnpm clean:native --dry-run
```

Apart from the progress bar and current step, interactive terminals show a
dimmed ghost console below the bar containing the latest output from the running
Docker build or command.

`--force` rebuilds even when artifacts and the lock are current, `--dry-run`
prints the plan, and `--define key=value` sets variables for step conditions.
`--verbose` streams Docker and command output. The tool also supports
`--root <dir>` to build a different checkout.

## Precompile ELF functions

Precompile a static executable to reduce browser-side compilation time:

```powershell
pnpm precompile public/busybox.elf -o public
pnpm precompile public/lua.elf -o public
```

The command writes a `.precache` bundle and updates `public/disk.json`. Use
`-o` to choose an output directory; it defaults to `public/`.

Precompilation runs in parallel using worker threads. It defaults to the
number of logical CPU cores reported by the OS; override with `-j <threads>`
or the `PRECACHE_JOBS` / `JOBS` environment variable:

```powershell
pnpm precompile public/busybox.elf -o public -j 16
```

## Upload disks to UploadThing

Upload every `.disk` image in `public/` to UploadThing and record the remote
URLs in `public/disks.json`:

```powershell
pnpm upload:disks
# or a custom glob / directory
node scripts/upload-disks.mjs "public/*.disk"
node scripts/upload-disks.mjs "public/**/*.disk" --dry-run
```

The script reads `UPLOADTHING_TOKEN` from the environment or `.env`. Each
uploaded file updates its matching `disks.json` entry with a `global` URL while
keeping `local` (entries using the legacy `url` field are migrated), and new
`.disk` files are added automatically. The app serves `local` on localhost and
`global` in deployed builds. The upload step also runs automatically at the end
of the `docker-image` package build (`docker-disk/build.json`).

## Precache a .disk image

Bake precompiled bundles for every ELF binary in the unpacked image rootfs
(all functions found in symbols, unwind tables, and entry points) and embed
them in the streaming `.disk` index:

```powershell
pnpm precache:disk
pnpm build:disk
```

`precache:disk` defaults to `docker-disk/out/debian/image`, writes bundles and
`precache.json` to `docker-disk/out/debian/precache`, and uses all logical CPU cores
with one shared worker pool. Use `-j <threads>`, `-o <dir>`, `--only <path>`,
or `--dry-run` to control it. `build-disk` automatically picks up a sibling
`precache/precache.json` (or pass `--precache-dir <dir>`); use
`--no-precache` to ignore baked bundles. Both steps also run automatically as
part of `pnpm build:native docker-image` with the interactive build tool's
progress bar and ghost console.

A native C++ implementation of the precache baker lives in `native/precache/`.
It links the native Remill lifter and LLVM WebAssembly backend and runs one
worker process per compilation thread. Build and run it with Docker (on
Windows, mount the repository at `/work`):

```powershell
docker build -t precache-bake native/precache
docker run --rm -v "${PWD}:/work" -w /work precache-bake docker-disk/out/debian/image
# or, through the package build tool:
pnpm build:native precache
docker run --rm -v "${PWD}:/work" -w /work precache-bake docker-disk/out/debian/image --only usr/bin
```

It accepts the same options (`-o`, `-j`, `--only`, `--dry-run`, `--strict`)
and additionally `--assets <dir>` (default `/opt/precache-assets` in the
image). The image bakes in `amd64.bc` and `builtins.a`.

## Tests

Test files live in `tests/` and are run with Node.js TypeScript support:

```powershell
pnpm test
```
