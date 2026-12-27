// The runtime: guest memory, Remill intrinsics, syscalls and the dispatcher.
import { VirtualFilesystem, isLazyFile, normalizePath, type FilesystemNode } from './filesystem.ts';
import { decodeFilesystemSnapshot, encodeFilesystemSnapshot } from '../filesystem-snapshot.ts';
import {
  diffFilesystemSummaries, summarizeFilesystem, type FsMutation,
} from './fs-events.ts';
import { loadElf, planLoad, DYNAMIC_BASE, type LoadPlan } from './linux.ts';
import { loadDynamicProgram } from './dynamic-loader.ts';
import {
  ProcessTableReader, processComm, type ProcessRecord, type ProcessSnapshot,
} from './process-table.ts';
import {
  ProcFilesystem, isProcPath, SYSTEM_MEMORY_FREE_BYTES, SYSTEM_MEMORY_TOTAL_BYTES,
  SYSTEM_MEMORY_BUFFER_BYTES,
} from './procfs.ts';

const GUEST_LIMIT = 0x28000000; // 640 MiB direct guest address window
const GUEST_LIMIT_BIG = BigInt(GUEST_LIMIT);
const STATE = GUEST_LIMIT; // where remill's State struct lives in wasm memory
const SLOT = 65536; // memory given to each translated module
const STATE_SIZE = 4096;
const MEMORY_PAGE_SIZE = 65536;
const MODULE_BASE = STATE + MEMORY_PAGE_SIZE;
const INITIAL_MEMORY_PAGES = MODULE_BASE / MEMORY_PAGE_SIZE;
const BRK_START = 0x00800000n; // 8 MiB
const MMAP_START = 0x02000000n; // 32 MiB: dynamic loader shared libraries
const DYNAMIC_BASE_LIMIT = 0x05000000n; // 80 MiB: dynamic PIE main / interpreter
// The stack lives near the top of the window. Dynamic PIE images (including
// Go binaries) are loaded at DYNAMIC_BASE and can be much larger than the old
// 128 MiB layout allowed, so keep the stack far away from them.
const STACK_TOP = 0x27f00000n; // 639 MiB
// Virtual memory layout:
//   0 .. 257 MiB       images, brk, dynamic libraries, sparse metadata shadows
//   257 .. 624 MiB     general mmap allocations (heap arenas, stacks, data)
//   624 .. 640 MiB     reserved for the initial stack
const VM_META_START = 0x10000000; // 256 MiB, shadow area for sparse Go reservations
const VM_SHADOW_SLOT_SIZE = 0x10000;
const VM_SHADOW_SLOTS = 16;
const VM_META_END = VM_META_START + VM_SHADOW_SLOTS * VM_SHADOW_SLOT_SIZE;
const VM_FREE_START = VM_META_END; // 257 MiB
const VM_STACK_RESERVED_START = 0x27000000; // 624 MiB
const VM_FREE_END = VM_STACK_RESERVED_START;
const VM_BRK_LIMIT = 0x10000000n; // 256 MiB
type VmInterval = { start: number; end: number };
type VmMap = { start: number; end: number; prot: number };
type VmSparse = {
  base: bigint;
  size: bigint;
  slot: number;
  shadowStart: number;
  shadowEnd: number;
};
type VmState = {
  free: VmInterval[];
  maps: VmMap[];
  sparse: VmSparse[];
  nextShadowSlot: number;
  nextThreadId: number;
};
export const INPUT_CAPACITY = 1 << 20;
export const STDIN_HEADER_SIZE = 16;
export const STDIN_COLS_INDEX = 2;
export const STDIN_ROWS_INDEX = 3;
export const DEFAULT_TERMINAL_COLS = 80;
export const DEFAULT_TERMINAL_ROWS = 24;
export const FILESYSTEM_BUFFER_CAPACITY = 16 << 20;
const PIPE_CAPACITY = 1 << 16;
const PIPE_HEADER_SIZE = 64;
const PIPE_HEAD = 0;
const PIPE_TAIL = 1;
const PIPE_READERS = 2;
const PIPE_WRITERS = 3;
const PIPE_LOCK = 4;
const PIPE_EVENTS = 5;
const PIPE_INO = 6;
const O_NONBLOCK = 0x800;
const O_CLOEXEC = 0x80000;
const FILESYSTEM_SYSCALLS = new Set([2n, 4n, 5n, 6n, 8n, 21n, 40n, 59n, 74n, 75n, 76n, 77n,
  80n, 81n, 82n, 83n, 84n, 87n, 89n, 90n, 91n, 137n, 217n, 235n, 257n, 258n, 261n, 262n,
  263n, 264n, 267n, 268n, 269n, 280n, 316n, 332n]);
const R = { rax: 2216, rbx: 2232, rcx: 2248, rdx: 2264, rsi: 2280, rdi: 2296,
  rsp: 2312, rip: 2472, r10: 2376, r8: 2344, r9: 2360, fs: 2168, gs: 2152 };
// State offsets of the general purpose registers in x86 encoding order.
const X86_GPR_OFFSETS = [
  2216, 2248, 2264, 2232, 2312, 2328, 2280, 2296,
  2344, 2360, 2376, 2392, 2408, 2424, 2440, 2456,
];
const STATE_XMM = 16;
const STATE_X87_STACK = 2480;
const STATE_FPU = 2768;
const U64_MAX = 0xffffffffffffffffn;

type PrecompiledBase = [string, number];
type ProgramHeaderInfo = { addr?: bigint; count?: bigint; base?: bigint; entry?: bigint };
type NodeDescriptor = {
  kind: 'node';
  node: FilesystemNode;
  path: string;
  flags: number;
  offset: number;
  dirIndex: number;
};
type StdioDescriptor = { kind: 'stdin' | 'stdout' | 'stderr'; offset: number };
type PipeDescriptor = {
  kind: 'pipe-read' | 'pipe-write';
  buffer: SharedArrayBuffer;
  nonblock: boolean;
};
type SocketDescriptor = {
  kind: 'socket';
  domain: number;
  type: number; // SOCK_STREAM, SOCK_DGRAM, ... without SOCK_NONBLOCK/SOCK_CLOEXEC
  protocol: number;
  nonblock: boolean;
  ino: number;
};
type EventFdDescriptor = {
  kind: 'eventfd';
  counter: number;
  flags: number;
  semaphore: boolean;
};
type EpollDescriptor = {
  kind: 'epoll';
  watches: Map<number, { events: number; data: bigint }>;
};
type FileDescriptor = NodeDescriptor | StdioDescriptor | PipeDescriptor |
  SocketDescriptor | EventFdDescriptor | EpollDescriptor;
type Termios = {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  cc: number[];
};
type TtyState = {
  termios: Termios;
  line: number[];
  pending: number[];
  emptyRead: boolean;
  quoteNext: boolean;
};
const TTY_IFLAG_IGNCR = 0x80;
const TTY_IFLAG_ICRNL = 0x100;
const TTY_IFLAG_INLCR = 0x40;
const TTY_LFLAG_ISIG = 0x1;
const TTY_LFLAG_ICANON = 0x2;
const TTY_LFLAG_ECHO = 0x8;
const TTY_LFLAG_ECHOE = 0x10;
const TTY_LFLAG_ECHOK = 0x20;
const TTY_LFLAG_ECHOCTL = 0x200;
const TTY_LFLAG_ECHOKE = 0x800;
const TTY_LFLAG_IEXTEN = 0x8000;
const TTY_CC_VINTR = 0;
const TTY_CC_VQUIT = 1;
const TTY_CC_VERASE = 2;
const TTY_CC_VKILL = 3;
const TTY_CC_VEOF = 4;
const TTY_CC_VSUSP = 10;
const TTY_CC_VEOL = 11;
const TTY_CC_VREPRINT = 12;
const TTY_CC_VWERASE = 14;
const TTY_CC_VLNEXT = 15;
const defaultTermios = (): Termios => ({
  iflag: 0x500, // ICRNL | IXON
  oflag: 0x5, // OPOST | ONLCR
  cflag: 0xbf, // B38400 | CS8 | CREAD
  lflag: TTY_LFLAG_ISIG | TTY_LFLAG_ICANON | TTY_LFLAG_ECHO |
    TTY_LFLAG_ECHOE | TTY_LFLAG_ECHOK | TTY_LFLAG_ECHOCTL |
    TTY_LFLAG_ECHOKE | TTY_LFLAG_IEXTEN,
  cc: [3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0, 0, 0],
});
type Process = {
  pid: number;
  parentPid: number;
  processGroup: number;
  imageId: string;
  pages: Map<bigint, Uint8Array>;
  precompiledBases: PrecompiledBase[];
  brk: bigint;
  mapped: bigint;
  signalMask: bigint;
  signalActions: Map<bigint, bigint[]>;
  robustList?: bigint;
  rseq?: bigint;
  rlimits?: Record<number, [bigint, bigint]>;
  cwd: string;
  fds: Map<number, FileDescriptor>;
  cloexec: Set<number>;
  children: Map<number, SharedArrayBuffer>;
  childSignal: SharedArrayBuffer;
  exited: boolean;
  exitStatus: number;
  umask: number;
  argv?: string[];
  env?: Record<string, string>;
  tty: TtyState;
  brkStart?: bigint;
  brkLimit?: bigint;
  vm?: VmState;
};
type LoadFileResult = {
  bytes?: Uint8Array;
  precompiledBases?: PrecompiledBase[];
  error?: number;
};
type ProcessHookInfo = {
  pid: number;
  ppid: number;
  pgid: number;
  argv: string[];
  imageId: string;
  comm: string;
  cwd: string;
};
type ProcessHooks = {
  precompiledBases?: PrecompiledBase[];
  // Absolute path of the image the guest was started from (e.g. /bin/busybox
  // when runImage was given "bin/sh"); execve of it reuses the initial image.
  initialImageId?: string;
  diskManifest?: unknown;
  filesystemBuffer?: SharedArrayBuffer | ArrayBuffer | null;
  processTableBuffer?: SharedArrayBuffer | ArrayBuffer | null;
  loadFile?: (path: string, url: string, executable: boolean) => LoadFileResult;
  onMapFile?: (path: string, addr: bigint, offset: bigint, length: bigint, prot: number) => void;
  fork?: (snapshot: any, childStatus: SharedArrayBuffer,
    notifyParent: SharedArrayBuffer, vforkSignal?: SharedArrayBuffer | null) => number;
  // Set on a vfork child: signalled when it execs (or exits), unblocking the parent.
  vforkSignal?: SharedArrayBuffer | null;
  onExec?: (application: string, info?: ProcessHookInfo) => void;
  onProcessChange?: (info: ProcessHookInfo) => void;
  onFilesystemEvents?: (events: FsMutation[]) => void;
};

function applicationName(imageId: string, argv?: string[]) {
  const fromArgv = argv?.[0]?.split('/').filter(Boolean).pop();
  const fromImage = imageId.split('/').filter(Boolean).pop();
  return fromArgv || fromImage || imageId || 'program';
}

export class Exit {
  status: number;
  constructor(status: number) { this.status = status; }
}
class ExecRequest {
  argv: string[];
  env: Record<string, string>;
  imageId: string;
  bytes: Uint8Array | null;
  precompiledBases: PrecompiledBase[] | null;
  load: LoadPlan | null;
  constructor(argv: string[], env: Record<string, string>, imageId: string,
    bytes: Uint8Array | null = null, precompiledBases: PrecompiledBase[] | null = null,
    load: LoadPlan | null = null) {
    this.argv = argv;
    this.env = env;
    this.imageId = imageId;
    this.bytes = bytes;
    this.precompiledBases = precompiledBases;
    this.load = load;
  }
}

/** `translate(pc, base)` must synchronously return wasm bytes (or {bytes, linkAddress}). */
export function createGuest(segments, translate, out, phdr: ProgramHeaderInfo = {},
  argv: string[] = ['program'], stdinBuffer = null, env: Record<string, string> = {},
  processHooks: ProcessHooks = {}) {
  const initialImageId = processHooks.initialImageId ?? '';
  let memory = new WebAssembly.Memory({ initial: INITIAL_MEMORY_PAGES });
  let memoryBytes = new Uint8Array(memory.buffer);
  let memoryView = new DataView(memory.buffer);
  const refreshMemoryViews = () => {
    memoryBytes = new Uint8Array(memory.buffer);
    memoryView = new DataView(memory.buffer);
  };
  const resetGuestMemory = () => {
    memory = new WebAssembly.Memory({ initial: INITIAL_MEMORY_PAGES });
    refreshMemoryViews();
  };
  const precompiledBases = new Map();
  const reservedBases = new Set();
  const ensureMemory = (end) => {
    if (!Number.isSafeInteger(end) || end < 0)
      throw new Error(`invalid translated module memory range: ${end}`);
    const requiredPages = Math.ceil(end / MEMORY_PAGE_SIZE);
    if (requiredPages > 65536) throw new Error('translated modules exceed wasm32 memory');
    const currentPages = memory.buffer.byteLength / MEMORY_PAGE_SIZE;
    if (requiredPages > currentPages) {
      memory.grow(requiredPages - currentPages);
      refreshMemoryViews();
    }
  };
  const setPrecompiledBases = (entries) => {
    precompiledBases.clear();
    reservedBases.clear();
    let requiredEnd = 0;
    for (const [address, rawBase] of entries ?? []) {
      const base = Number(rawBase);
      if (!Number.isSafeInteger(base) || base < MODULE_BASE || base % SLOT !== 0 ||
          reservedBases.has(base) || precompiledBases.has(BigInt(address)))
        throw new Error(`invalid or duplicate precompiled memory base: ${base}`);
      precompiledBases.set(BigInt(address), base);
      reservedBases.add(base);
      requiredEnd = Math.max(requiredEnd, base + SLOT);
    }
    if (requiredEnd) ensureMemory(requiredEnd);
  };
  setPrecompiledBases(processHooks.precompiledBases);
  // Release a vforking parent once the child execs (or exits). Idempotent.
  const signalVforkDone = () => {
    const buffer = processHooks.vforkSignal;
    if (!buffer) return;
    const view = new Int32Array(buffer);
    if (Atomics.load(view, 0) === 0) {
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
    }
  };

  let slot = 0;
  const allocateBase = () => {
    while (true) {
      const base = MODULE_BASE + slot * SLOT;
      slot++;
      if (reservedBases.has(base)) continue;
      if (base + SLOT > 0x100000000)
        throw new Error('translated modules exceed wasm32 memory');
      ensureMemory(base + SLOT);
      return base;
    }
  };
  const filesystem = new VirtualFilesystem(processHooks.diskManifest);
  const filesystemBuffer = processHooks.filesystemBuffer;
  const filesystemControl = filesystemBuffer ? new Int32Array(filesystemBuffer, 0, 2) : null;
  const filesystemBytes = filesystemBuffer
    ? new Uint8Array(filesystemBuffer, 8) : null;
  const lazyFileData = new Map();
  const funcs = new Map(); // guest address -> compiled function
  const stdinIndex = stdinBuffer ? new Int32Array(stdinBuffer, 0, 4) : null;
  const stdinBytes = stdinBuffer ? new Uint8Array(stdinBuffer, STDIN_HEADER_SIZE) : null;
  let initialImageEntry = 0n;
  let imageEntry = 0n;
  let imageSegments = segments;
  let imagePhdr = phdr;
  const makeProcess = (pid: number, parentPid: number): Process => ({
    pid, parentPid, processGroup: pid, imageId: initialImageId, pages: new Map(),
    precompiledBases: processHooks.precompiledBases ?? [],
    brk: BRK_START, mapped: MMAP_START,
    signalMask: 0n, signalActions: new Map(), cwd: '/',
    fds: new Map<number, FileDescriptor>([
      [0, { kind: 'stdin', offset: 0 }],
      [1, { kind: 'stdout', offset: 0 }],
      [2, { kind: 'stderr', offset: 0 }],
    ]),
    cloexec: new Set(),
    children: new Map(), childSignal: new SharedArrayBuffer(4),
    exited: false, exitStatus: 0, umask: 0o022,
    tty: {
      termios: defaultTermios(), line: [], pending: [],
      emptyRead: false, quoteNext: false,
    },
  });
  let nextPipeIno = 1;
  let nextSocketIno = 1;
  let current = makeProcess(1, 0);

  const processTableReader = processHooks.processTableBuffer
    ? new ProcessTableReader(processHooks.processTableBuffer as SharedArrayBuffer) : null;
  const localBootTime = Date.now();
  const currentProcessRecord = (): ProcessRecord => {
    const currentArgv = current.argv ?? argv;
    const imageId = current.imageId || initialImageId;
    return {
      pid: current.pid, ppid: current.parentPid, pgid: current.processGroup,
      sid: current.processGroup, tty: 0, tpgid: -1,
      comm: processComm(imageId, currentArgv), argv: [...currentArgv],
      imageId, cwd: current.cwd, uid: 0, gid: 0, nice: 0,
      startTime: 0, utime: 0, stime: 0,
      vsize: 4 * 1024 * 1024, rss: 1024, numThreads: 1, exitCode: current.exitStatus,
    };
  };
  const procSnapshot = (): ProcessSnapshot => {
    const snapshot = processTableReader?.snapshot();
    if (snapshot && snapshot.processes.length) {
      if (snapshot.processes.some((process) => process.pid === current.pid))
        return snapshot;
      return {
        bootTime: snapshot.bootTime,
        processes: [...snapshot.processes, currentProcessRecord()],
      };
    }
    return { bootTime: localBootTime, processes: [currentProcessRecord()] };
  };
  const proc = new ProcFilesystem(procSnapshot, () => current.pid);
  const processInfo = (): ProcessHookInfo => {
    const currentArgv = current.argv ?? argv;
    return {
      pid: current.pid, ppid: current.parentPid, pgid: current.processGroup,
      argv: [...currentArgv], imageId: current.imageId,
      comm: processComm(current.imageId, currentArgv), cwd: current.cwd,
    };
  };
  const notifyProcessChange = () => {
    processHooks.onProcessChange?.(processInfo());
  };

  const guestByte = (a) => {
    const address = BigInt.asUintN(64, a);
    if (address >= GUEST_LIMIT_BIG) return 0;
    return memoryBytes[Number(address)];
  };
  const writeBytes = (address, bytes, length = bytes.length, sourceOffset = 0) => {
    const a = BigInt.asUintN(64, address);
    if (a >= GUEST_LIMIT_BIG) return;
    const offset = Number(a);
    const count = Math.min(length, GUEST_LIMIT - offset);
    if (count <= 0) return;
    if (bytes instanceof Uint8Array) {
      memoryBytes.set(bytes.subarray(sourceOffset, sourceOffset + count), offset);
    } else {
      for (let i = 0; i < count; i++) memoryBytes[offset + i] = bytes[sourceOffset + i] ?? 0;
    }
  };
  const zeroBytes = (address, length) => {
    const a = BigInt.asUintN(64, address);
    if (a >= GUEST_LIMIT_BIG) return;
    const offset = Number(a);
    const count = Math.min(length, GUEST_LIMIT - offset);
    if (count > 0) memoryBytes.fill(0, offset, offset + count);
  };
  const readBytes = (address, length) => {
    const out = new Uint8Array(length);
    const a = BigInt.asUintN(64, address);
    if (a >= GUEST_LIMIT_BIG) return out;
    const offset = Number(a);
    const count = Math.min(length, GUEST_LIMIT - offset);
    if (count > 0) out.set(memoryBytes.subarray(offset, offset + count));
    return out;
  };
  const captureGuestPages = () => {
    const pages = new Map<bigint, Uint8Array>();
    const words = new Uint32Array(memory.buffer, 0, GUEST_LIMIT / 4);
    const wordsPerPage = 4096 / 4;
    const ranges: VmInterval[] = [];
    const addRange = (start: number, end: number) => {
      const clampedStart = Math.max(0, Math.floor(start));
      const clampedEnd = Math.min(GUEST_LIMIT, Math.ceil(end));
      if (clampedStart < clampedEnd) ranges.push({ start: clampedStart, end: clampedEnd });
    };
    for (const segment of imageSegments as any[]) {
      const start = Number(segment.addr);
      addRange(start, start + Number(segment.memsz ?? segment.bytes.length));
    }
    if (current.mapped > MMAP_START) {
      addRange(Number(MMAP_START), Number(current.mapped));
    }
    const brkStart = Number(current.brkStart ?? BRK_START);
    addRange(brkStart, Number(current.brk));
    addRange(VM_STACK_RESERVED_START, GUEST_LIMIT);
    for (const map of current.vm?.maps ?? []) {
      addRange(map.start, map.end);
    }
    const merged: VmInterval[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        merged.push({ ...range });
      }
    }
    for (const range of merged) {
      const firstPage = Math.floor(range.start / 4096);
      const lastPage = Math.ceil(range.end / 4096);
      for (let page = firstPage; page < lastPage; page++) {
        let nonZero = false;
        const base = page * wordsPerPage;
        for (let i = 0; i < wordsPerPage; i++) {
          if (words[base + i] !== 0) {
            nonZero = true;
            break;
          }
        }
        if (nonZero) {
          const start = page * 4096;
          pages.set(BigInt(page), memoryBytes.slice(start, start + 4096));
        }
      }
    }
    return pages;
  };
  const restoreGuestPages = (pages) => {
    if (!pages) return;
    for (const [page, bytes] of pages) {
      const offset = Number(page) * 4096;
      if (offset < 0 || offset >= GUEST_LIMIT) continue;
      const count = Math.min(bytes.length, GUEST_LIMIT - offset);
      memoryBytes.set(bytes.subarray(0, count), offset);
    }
  };
  for (const { addr, bytes } of segments) writeBytes(addr, bytes);

  const load = (a, n) => {
    const address = BigInt.asUintN(64, a);
    if (address >= GUEST_LIMIT_BIG) return 0n;
    const offset = Number(address);
    if (offset + n <= GUEST_LIMIT) {
      switch (n) {
        case 1: return BigInt(memoryView.getUint8(offset));
        case 2: return BigInt(memoryView.getUint16(offset, true));
        case 4: return BigInt(memoryView.getUint32(offset, true));
        case 8: return memoryView.getBigUint64(offset, true);
      }
    }
    let value = 0n;
    for (let i = 0; i < n && offset + i < GUEST_LIMIT; i++)
      value |= BigInt(memoryBytes[offset + i]) << BigInt(i * 8);
    return value;
  };
  const store = (a, n, v) => {
    const address = BigInt.asUintN(64, a);
    if (address >= GUEST_LIMIT_BIG) return;
    const offset = Number(address);
    if (offset + n <= GUEST_LIMIT) {
      switch (n) {
        case 1: memoryView.setUint8(offset, Number(BigInt.asUintN(8, v))); return;
        case 2: memoryView.setUint16(offset, Number(BigInt.asUintN(16, v)), true); return;
        case 4: memoryView.setUint32(offset, Number(BigInt.asUintN(32, v)), true); return;
        case 8: memoryView.setBigUint64(offset, BigInt.asUintN(64, v), true); return;
      }
    }
    const value = BigInt.asUintN(64, v);
    for (let i = 0; i < n && offset + i < GUEST_LIMIT; i++)
      memoryBytes[offset + i] = Number((value >> BigInt(i * 8)) & 0xffn);
  };
  const ldexp = (value, exponent) => {
    while (exponent > 1023) { value *= 2 ** 1023; exponent -= 1023; }
    while (exponent < -1022) { value *= 2 ** -1022; exponent += 1022; }
    return value * 2 ** exponent;
  };

  function newVmState(): VmState {
    return {
      free: [{ start: VM_FREE_START, end: VM_FREE_END }],
      maps: [],
      sparse: [],
      nextShadowSlot: 1,
      nextThreadId: 1,
    };
  }

  const vmState = (): VmState => (current.vm ??= newVmState());
  const alignUpNumber = (value: number, alignment: number) =>
    Math.ceil(value / alignment) * alignment;

  function vmAddFreeInterval(state: VmState, start: number, end: number) {
    if (start >= end) return;
    const intervals = [...state.free, { start, end }]
      .sort((left, right) => left.start - right.start);
    const merged: VmInterval[] = [];
    for (const interval of intervals) {
      const previous = merged[merged.length - 1];
      if (previous && interval.start <= previous.end) {
        previous.end = Math.max(previous.end, interval.end);
      } else {
        merged.push({ start: interval.start, end: interval.end });
      }
    }
    state.free = merged;
  }

  function vmRemoveFreeRange(state: VmState, start: number, end: number) {
    const remaining: VmInterval[] = [];
    for (const interval of state.free) {
      if (interval.end <= start || interval.start >= end) {
        remaining.push(interval);
        continue;
      }
      if (interval.start < start) remaining.push({ start: interval.start, end: start });
      if (interval.end > end) remaining.push({ start: end, end: interval.end });
    }
    state.free = remaining;
  }

  function vmFreeIntervalContaining(state: VmState, start: number, end: number) {
    return state.free.find((interval) => interval.start <= start && interval.end >= end);
  }

  function vmAllocateRange(state: VmState, size: number, alignment: number, prot: number) {
    for (const interval of state.free) {
      const start = alignUpNumber(interval.start, alignment);
      const end = start + size;
      if (end > interval.end) continue;
      vmRemoveFreeRange(state, start, end);
      state.maps.push({ start, end, prot });
      return start;
    }
    return null;
  }

  function vmAllocateAt(state: VmState, start: number, size: number, prot: number) {
    if (start < VM_FREE_START || start + size > VM_FREE_END) return null;
    if (!vmFreeIntervalContaining(state, start, start + size)) return null;
    vmRemoveFreeRange(state, start, start + size);
    state.maps.push({ start, end: start + size, prot });
    return start;
  }

  function vmMapFixed(state: VmState, start: number, end: number, prot: number) {
    vmRemoveFreeRange(state, start, end);
    const remaining: VmMap[] = [];
    for (const map of state.maps) {
      if (map.end <= start || map.start >= end) {
        remaining.push(map);
        continue;
      }
      if (map.start < start) remaining.push({ ...map, end: start });
      if (map.end > end) remaining.push({ ...map, start: end });
    }
    remaining.push({ start, end, prot });
    state.maps = remaining;
  }

  function vmUnmapRange(state: VmState, start: number, end: number) {
    if (start >= end) return;
    const remaining: VmMap[] = [];
    for (const map of state.maps) {
      if (map.end <= start || map.start >= end) {
        remaining.push(map);
        continue;
      }
      if (map.start < start) remaining.push({ ...map, end: start });
      if (map.end > end) remaining.push({ ...map, start: end });
      const freedStart = Math.max(map.start, start);
      const freedEnd = Math.min(map.end, end);
      const freeStart = Math.max(freedStart, VM_FREE_START);
      const freeEnd = Math.min(freedEnd, VM_FREE_END);
      if (freeStart < freeEnd) vmAddFreeInterval(state, freeStart, freeEnd);
    }
    state.maps = remaining;
  }

  function vmAllocateSparse(length: number): bigint | null {
    const state = vmState();
    const slot = state.nextShadowSlot++;
    if (slot >= VM_SHADOW_SLOTS) return null;
    const shadowStart = VM_META_START + slot * VM_SHADOW_SLOT_SIZE;
    const shadowEnd = shadowStart + VM_SHADOW_SLOT_SIZE;
    // Go's page allocator and scavenger index large power-of-two metadata
    // arrays by heap address. For low guest addresses the accessed entry is
    // halfway through the reservation; position that midpoint (and a slot for
    // address deltas) inside the real guest shadow window.
    const base = BigInt.asUintN(64, BigInt(shadowStart) - BigInt(length) / 2n);
    state.sparse.push({
      base, size: BigInt(length), slot, shadowStart, shadowEnd,
    });
    state.maps.push({ start: shadowStart, end: shadowEnd, prot: 0 });
    return base;
  }

  const ttyDecoder = new TextDecoder();
  const stdoutDecoder = new TextDecoder();
  const writeStdout = (bytes: Uint8Array) => {
    const text = stdoutDecoder.decode(bytes, { stream: true });
    if (text) out(text);
  };
  const ttyEcho = (text: string) => {
    if (text) out(text);
  };
  const writeTermios = (address: bigint, termios: Termios) => {
    // Kernel struct termios: four tcflag_t fields, c_line, and c_cc[19].
    for (let offset = 0; offset < 36; offset += 4) {
      store(address + BigInt(offset), 4, 0n);
    }
    store(address, 4, BigInt(termios.iflag >>> 0));
    store(address + 4n, 4, BigInt(termios.oflag >>> 0));
    store(address + 8n, 4, BigInt(termios.cflag >>> 0));
    store(address + 12n, 4, BigInt(termios.lflag >>> 0));
    termios.cc.forEach((value, index) =>
      store(address + 17n + BigInt(index), 1, BigInt(value & 0xff)));
  };
  const readTermios = (address: bigint, termios: Termios) => {
    termios.iflag = Number(load(address, 4)) >>> 0;
    termios.oflag = Number(load(address + 4n, 4)) >>> 0;
    termios.cflag = Number(load(address + 8n, 4)) >>> 0;
    termios.lflag = Number(load(address + 12n, 4)) >>> 0;
    termios.cc = Array.from({ length: 19 }, (_, index) =>
      Number(load(address + 17n + BigInt(index), 1)) & 0xff);
  };
  const rawInputAvailable = () => stdinIndex
    ? (Atomics.load(stdinIndex, 1) - Atomics.load(stdinIndex, 0)) >>> 0 : 0;
  const terminalSize = () => {
    if (stdinIndex) {
      const cols = Atomics.load(stdinIndex, STDIN_COLS_INDEX);
      const rows = Atomics.load(stdinIndex, STDIN_ROWS_INDEX);
      if (cols > 0 && rows > 0) return { cols, rows };
    }
    return { cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS };
  };
  const setTerminalSize = (cols: number, rows: number) => {
    if (!stdinIndex) return;
    const nextCols = Math.max(1, Math.min(65535, Math.floor(cols)));
    const nextRows = Math.max(1, Math.min(65535, Math.floor(rows)));
    Atomics.store(stdinIndex, STDIN_COLS_INDEX, nextCols);
    Atomics.store(stdinIndex, STDIN_ROWS_INDEX, nextRows);
  };
  const ttyInputAvailable = () => {
    const termios = current.tty.termios;
    if (!(termios.lflag & TTY_LFLAG_ICANON)) return rawInputAvailable();
    return current.tty.pending.length + (current.tty.emptyRead ? 1 : 0);
  };
  const readRawByte = (block: boolean): number | null => {
    if (!stdinIndex || !stdinBytes) return null;
    let head = Atomics.load(stdinIndex, 0) >>> 0;
    let tail = Atomics.load(stdinIndex, 1) >>> 0;
    if (head === tail) {
      if (!block) return null;
      while (head === tail) {
        Atomics.wait(stdinIndex, 1, tail | 0);
        head = Atomics.load(stdinIndex, 0) >>> 0;
        tail = Atomics.load(stdinIndex, 1) >>> 0;
      }
    }
    const value = stdinBytes[head % INPUT_CAPACITY];
    Atomics.store(stdinIndex, 0, ((head + 1) >>> 0) | 0);
    Atomics.notify(stdinIndex, 0);
    return value;
  };
  const ttyEchoByte = (termios: Termios, value: number) => {
    if (!(termios.lflag & TTY_LFLAG_ECHO)) return;
    if (value === 10 || value === 13) {
      ttyEcho('\r\n');
      return;
    }
    if (value < 32) {
      if (termios.lflag & TTY_LFLAG_ECHOCTL)
        ttyEcho(`^${String.fromCharCode(value ^ 0x40)}`);
      else ttyEcho(String.fromCharCode(value));
      return;
    }
    if (value === 127) {
      if (termios.lflag & TTY_LFLAG_ECHOCTL) ttyEcho('^?');
      else ttyEcho(String.fromCharCode(value));
      return;
    }
    if (value < 128) {
      ttyEcho(String.fromCharCode(value));
      return;
    }
    const decoded = ttyDecoder.decode(Uint8Array.of(value), { stream: true });
    if (decoded) ttyEcho(decoded);
  };
  const ttyEchoErase = (termios: Termios, values: number[]) => {
    if (!(termios.lflag & TTY_LFLAG_ECHO) || values.length === 0) return;
    if (termios.lflag & TTY_LFLAG_ECHOE) {
      let count = 0;
      for (const value of values) if ((value & 0xc0) !== 0x80) count++;
      if (count === 0) count = values.length;
      ttyEcho('\b \b'.repeat(count));
    } else {
      for (const value of values) ttyEchoByte(termios, value);
    }
  };
  const ttyCommit = (tty: TtyState) => {
    tty.pending.push(...tty.line);
    tty.line = [];
  };
  const ttyProcessCanonicalByte = (tty: TtyState, raw: number) => {
    const termios = tty.termios;
    let value = raw;
    if ((termios.iflag & TTY_IFLAG_IGNCR) && value === 13) return;
    if ((termios.iflag & TTY_IFLAG_ICRNL) && value === 13) value = 10;
    else if ((termios.iflag & TTY_IFLAG_INLCR) && value === 10) value = 13;
    if (tty.quoteNext) {
      tty.quoteNext = false;
      tty.line.push(value);
      ttyEchoByte(termios, value);
      return;
    }
    const lflag = termios.lflag;
    const cc = termios.cc;
    const matchesControl = (index: number) => {
      const control = cc[index];
      return control !== 0 && value === control;
    };
    if ((lflag & TTY_LFLAG_IEXTEN) && matchesControl(TTY_CC_VLNEXT)) {
      tty.quoteNext = true;
      if (lflag & TTY_LFLAG_ECHO) ttyEcho('^\\');
      return;
    }
    if (value === 10 || matchesControl(TTY_CC_VEOL)) {
      tty.line.push(value);
      ttyEchoByte(termios, value);
      ttyCommit(tty);
      return;
    }
    if (matchesControl(TTY_CC_VEOF)) {
      if (tty.line.length === 0) tty.emptyRead = true;
      else ttyCommit(tty);
      return;
    }
    if (matchesControl(TTY_CC_VERASE) || value === 8) {
      if (tty.line.length > 0) {
        let start = tty.line.length - 1;
        while (start > 0 && (tty.line[start] & 0xc0) === 0x80) start--;
        const removed = tty.line.splice(start);
        ttyEchoErase(termios, removed);
      }
      return;
    }
    if (matchesControl(TTY_CC_VKILL)) {
      const removed = tty.line.splice(0);
      ttyEchoErase(termios, removed);
      return;
    }
    if (matchesControl(TTY_CC_VWERASE)) {
      let start = tty.line.length;
      while (start > 0 && tty.line[start - 1] === 32) start--;
      while (start > 0 && tty.line[start - 1] !== 32 && tty.line[start - 1] !== 9) start--;
      const removed = tty.line.splice(start);
      ttyEchoErase(termios, removed);
      return;
    }
    if ((lflag & TTY_LFLAG_ISIG) && matchesControl(TTY_CC_VINTR)) {
      tty.line = [];
      if (lflag & TTY_LFLAG_ECHO)
        ttyEcho((lflag & TTY_LFLAG_ECHOCTL) ? '^C\r\n' : '\x03');
      return;
    }
    if ((lflag & TTY_LFLAG_ISIG) &&
        (matchesControl(TTY_CC_VQUIT) || matchesControl(TTY_CC_VSUSP))) {
      tty.line = [];
      if (lflag & TTY_LFLAG_ECHO) {
        if (lflag & TTY_LFLAG_ECHOCTL)
          ttyEcho(`^${String.fromCharCode(value ^ 0x40)}\r\n`);
        else ttyEcho(String.fromCharCode(value));
      }
      return;
    }
    if ((lflag & TTY_LFLAG_IEXTEN) && matchesControl(TTY_CC_VREPRINT)) {
      if (lflag & TTY_LFLAG_ECHO) {
        ttyEcho('\r\n');
        for (const item of tty.line) ttyEchoByte(termios, item);
      }
      return;
    }
    tty.line.push(value);
    ttyEchoByte(termios, value);
  };
  const readTty = (length: number): number[] => {
    if (!stdinIndex || !stdinBytes) return [];
    const tty = current.tty;
    if (!(tty.termios.lflag & TTY_LFLAG_ICANON)) {
      const first = readRawByte(true);
      if (first === null) return [];
      const values = [first];
      if (tty.termios.lflag & TTY_LFLAG_ECHO) ttyEchoByte(tty.termios, first);
      while (values.length < length) {
        const next = readRawByte(false);
        if (next === null) break;
        values.push(next);
        if (tty.termios.lflag & TTY_LFLAG_ECHO) ttyEchoByte(tty.termios, next);
      }
      return values;
    }
    while (tty.pending.length === 0) {
      if (tty.emptyRead) {
        tty.emptyRead = false;
        return [];
      }
      const value = readRawByte(true);
      if (value === null) return [];
      ttyProcessCanonicalByte(tty, value);
    }
    return tty.pending.splice(0, Math.min(length, tty.pending.length));
  };

  const get = (r) => memoryView.getBigUint64(STATE + R[r], true);
  const set = (r, v) => memoryView.setBigUint64(STATE + R[r], BigInt.asUintN(64, v), true);
  const signed32 = (v) => Number(BigInt.asIntN(32, v));
  const readCString = (address, max = 4096) => {
    const start = BigInt.asUintN(64, address);
    if (start >= GUEST_LIMIT_BIG) return '';
    const offset = Number(start);
    const limit = Math.min(GUEST_LIMIT, offset + max);
    const zero = memoryBytes.indexOf(0, offset);
    if (zero >= 0 && zero < limit)
      return new TextDecoder().decode(memoryBytes.subarray(offset, zero));
    if (limit === offset + max) return null;
    return new TextDecoder().decode(memoryBytes.subarray(offset, limit));
  };
  const readStringVector = (address, maxItems = 4096) => {
    const strings = [];
    for (let i = 0; i < maxItems; i++) {
      const pointer = load(address + BigInt(i * 8), 8);
      if (pointer === 0n) return strings;
      const string = readCString(pointer);
      if (string === null) return null;
      strings.push(string);
    }
    return null;
  };
  const pathBase = (path, dirfd = -100) => {
    if (path.startsWith('/') || dirfd === -100) return current.cwd;
    const descriptor = current.fds.get(dirfd);
    if (!descriptor || descriptor.kind !== 'node' || descriptor.node.type !== 'directory')
      return null;
    return descriptor.path;
  };
  const pathAt = (path, dirfd = -100, followFinal = true) => {
    const base = pathBase(path, dirfd);
    if (base === null) return { error: -9 };
    const candidate = normalizePath(path, base);
    if (isProcPath(candidate)) {
      const resolved = proc.resolve(candidate, followFinal);
      return resolved
        ? { path: resolved.path, node: resolved.node, proc: true }
        : { error: -2, proc: true };
    }
    const resolved = filesystem.getPath(path, current.cwd, base, followFinal);
    if (resolved === null) return { error: -2 };
    if (isProcPath(resolved)) {
      const procResolved = proc.resolve(resolved, followFinal);
      return procResolved
        ? { path: procResolved.path, node: procResolved.node, proc: true }
        : { error: -2, proc: true };
    }
    return { path: resolved, node: filesystem.nodes.get(resolved) };
  };
  const isProcRequest = (path, dirfd = -100) => {
    const base = pathBase(path, dirfd);
    return base !== null && isProcPath(normalizePath(path, base));
  };
  const lookupAbsoluteNode = (path, followFinal = true) => {
    const normalized = normalizePath(path);
    if (isProcPath(normalized)) {
      const resolved = proc.resolve(normalized, followFinal);
      return resolved ? { path: resolved.path, node: resolved.node } : null;
    }
    const node = filesystem.nodes.get(normalized);
    return node ? { path: normalized, node } : null;
  };
  const childrenOf = (path) => isProcPath(path)
    ? proc.children(path) : filesystem.children(path);
  const statBuffer = (address, node) => {
    for (let offset = 0; offset < 144; offset += 8) store(address + BigInt(offset), 8, 0n);
    store(address, 8, 1n);
    store(address + 8n, 8, BigInt(node.ino));
    store(address + 16n, 8, node.type === 'directory' ? 2n : 1n);
    store(address + 24n, 4, BigInt(node.mode));
    store(address + 28n, 4, 0n);
    store(address + 32n, 4, 0n);
    const size = node.type === 'directory' ? 4096n
      : BigInt(node.data?.length ?? (node.type === 'file' ? node.size ?? 0 : 0));
    store(address + 48n, 8, size);
    store(address + 56n, 8, 4096n);
    store(address + 64n, 8, (size + 511n) / 512n);
    for (const [offset, seconds, nanoseconds] of [
      [72n, node.atimeSec, node.atimeNsec],
      [88n, node.mtimeSec, node.mtimeNsec],
      [104n, node.ctimeSec, node.ctimeNsec],
    ]) {
      store(address + offset, 8, BigInt(Math.trunc(seconds ?? 0)));
      store(address + offset + 8n, 8, BigInt(Math.trunc(nanoseconds ?? 0)));
    }
  };
  const writeStatfs = (address) => {
    const blockSize = 4096n;
    const totalBlocks = BigInt(Math.max(1, Math.floor(SYSTEM_MEMORY_TOTAL_BYTES / 4096)));
    const freeBlocks = BigInt(Math.max(0, Math.floor(SYSTEM_MEMORY_FREE_BYTES / 4096)));
    const usedNodes = BigInt(filesystem.nodes.size);
    const totalNodes = totalBlocks > usedNodes ? totalBlocks : usedNodes;
    for (let offset = 0; offset < 120; offset += 8) store(address + BigInt(offset), 8, 0n);
    store(address, 8, 0x01021994n); // TMPFS_MAGIC
    store(address + 8n, 8, blockSize);
    store(address + 16n, 8, totalBlocks);
    store(address + 24n, 8, freeBlocks);
    store(address + 32n, 8, freeBlocks);
    store(address + 40n, 8, totalNodes);
    store(address + 48n, 8, totalNodes - usedNodes);
    store(address + 64n, 8, 255n); // f_namelen
    store(address + 72n, 8, blockSize); // f_frsize
  };
  const writeStatx = (address, node) => {
    const size = node.type === 'directory' ? 4096n
      : BigInt(node.data?.length ?? (node.type === 'file' ? node.size ?? 0 : 0));
    zeroBytes(address, 256);
    store(address, 4, 0x7ffn); // STATX_BASIC_STATS
    store(address + 4n, 4, 4096n); // stx_blksize
    store(address + 16n, 4, 1n); // stx_nlink
    store(address + 20n, 4, 0n); // stx_uid
    store(address + 24n, 4, 0n); // stx_gid
    store(address + 28n, 2, BigInt(node.mode & 0xffff));
    store(address + 32n, 8, BigInt(node.ino));
    store(address + 40n, 8, size);
    store(address + 48n, 8, (size + 511n) / 512n);
    const timestamp = (offset: bigint, seconds, nanoseconds) => {
      store(address + offset, 8, BigInt(Math.trunc(seconds ?? 0)));
      store(address + offset + 8n, 4, BigInt(Math.trunc(nanoseconds ?? 0)));
    };
    timestamp(64n, node.atimeSec, node.atimeNsec);
    timestamp(96n, node.ctimeSec, node.ctimeNsec);
    timestamp(112n, node.mtimeSec, node.mtimeNsec);
  };
  const timestampNow = () => {
    const milliseconds = Date.now();
    const seconds = Math.floor(milliseconds / 1000);
    return { seconds, nanoseconds: (milliseconds - seconds * 1000) * 1000000 };
  };
  const setNodeTimes = (node, atime, mtime) => {
    if (atime) {
      node.atimeSec = atime.seconds;
      node.atimeNsec = atime.nanoseconds;
    }
    if (mtime) {
      node.mtimeSec = mtime.seconds;
      node.mtimeNsec = mtime.nanoseconds;
    }
    const changed = timestampNow();
    node.ctimeSec = changed.seconds;
    node.ctimeNsec = changed.nanoseconds;
  };
  const updateNodeTimes = (node, pointer, format) => {
    const now = timestampNow();
    if (pointer === 0n) {
      setNodeTimes(node, now, now);
      return 0;
    }
    const values = [];
    for (let index = 0; index < 2; index++) {
      const offset = pointer + 16n * BigInt(index);
      const seconds = BigInt.asIntN(64, load(offset, 8));
      const fraction = BigInt.asIntN(64, load(offset + 8n, 8));
      if (format === 'timespec' && fraction === 1073741822n) {
        values.push(null);
        continue;
      }
      if (format === 'timespec' && fraction === 1073741823n) {
        values.push(now);
        continue;
      }
      const limit = format === 'timespec' ? 1000000000n : 1000000n;
      if (fraction < 0n || fraction >= limit) return -22;
      const numericSeconds = Number(seconds);
      if (!Number.isSafeInteger(numericSeconds)) return -22;
      values.push({
        seconds: numericSeconds,
        nanoseconds: format === 'timespec' ? Number(fraction) : Number(fraction) * 1000,
      });
    }
    if (values[0] || values[1]) setNodeTimes(node, values[0], values[1]);
    return 0;
  };
  const allocateFd = () => {
    let fd = 3;
    while (current.fds.has(fd)) fd++;
    return fd;
  };
  const isPipeDescriptor = (description: FileDescriptor): description is PipeDescriptor =>
    description.kind === 'pipe-read' || description.kind === 'pipe-write';
  const pipeControl = (description: PipeDescriptor) =>
    new Int32Array(description.buffer, 0, 8);
  const pipeData = (description: PipeDescriptor) =>
    new Uint8Array(description.buffer, PIPE_HEADER_SIZE, PIPE_CAPACITY);
  const lockPipe = (control: Int32Array) => {
    while (Atomics.compareExchange(control, PIPE_LOCK, 0, 1) !== 0)
      Atomics.wait(control, PIPE_LOCK, 1);
  };
  const unlockPipe = (control: Int32Array) => {
    Atomics.store(control, PIPE_LOCK, 0);
    Atomics.notify(control, PIPE_LOCK, 1);
  };
  const wakePipe = (control: Int32Array) => {
    Atomics.add(control, PIPE_EVENTS, 1);
    Atomics.notify(control, PIPE_EVENTS);
  };
  const retainPipe = (description: PipeDescriptor) => {
    const control = pipeControl(description);
    Atomics.add(control, description.kind === 'pipe-read' ? PIPE_READERS : PIPE_WRITERS, 1);
  };
  const releasePipe = (description: PipeDescriptor) => {
    const control = pipeControl(description);
    Atomics.sub(control, description.kind === 'pipe-read' ? PIPE_READERS : PIPE_WRITERS, 1);
    wakePipe(control);
  };
  const closeFd = (fd: number) => {
    const description = current.fds.get(fd);
    if (!description) return false;
    if (isPipeDescriptor(description)) releasePipe(description);
    current.fds.delete(fd);
    current.cloexec.delete(fd);
    return true;
  };
  const setFd = (fd: number, description: FileDescriptor) => {
    const existing = current.fds.get(fd);
    if (existing === description) {
      current.cloexec.delete(fd);
      return;
    }
    if (isPipeDescriptor(description)) retainPipe(description);
    if (existing && isPipeDescriptor(existing)) releasePipe(existing);
    current.fds.set(fd, description);
    current.cloexec.delete(fd);
  };
  const closeProcessPipes = () => {
    for (const description of current.fds.values())
      if (isPipeDescriptor(description)) releasePipe(description);
  };
  const readPipe = (description: PipeDescriptor, address: bigint,
    length: number): { length?: number; error?: number } => {
    const control = pipeControl(description);
    if (length <= 0) return { length: 0 };
    while (true) {
      const observed = Atomics.load(control, PIPE_EVENTS);
      lockPipe(control);
      const head = Atomics.load(control, PIPE_HEAD) >>> 0;
      const tail = Atomics.load(control, PIPE_TAIL) >>> 0;
      const available = (tail - head) >>> 0;
      if (available > 0) {
        const count = Math.min(available, length);
        const data = pipeData(description);
        const start = head & (PIPE_CAPACITY - 1);
        const first = Math.min(count, PIPE_CAPACITY - start);
        writeBytes(address, data, first, start);
        if (count > first)
          writeBytes(BigInt.asUintN(64, address + BigInt(first)), data, count - first, 0);
        Atomics.store(control, PIPE_HEAD, (head + count) | 0);
        Atomics.add(control, PIPE_EVENTS, 1);
        unlockPipe(control);
        Atomics.notify(control, PIPE_EVENTS);
        return { length: count };
      }
      const writers = Atomics.load(control, PIPE_WRITERS);
      unlockPipe(control);
      if (writers <= 0) return { length: 0 };
      if (description.nonblock) return { error: -11 }; // -EAGAIN
      Atomics.wait(control, PIPE_EVENTS, observed);
    }
  };
  const signalBrokenPipe = () => {
    const signal = 13;
    if (current.signalMask & (1n << BigInt(signal - 1))) return;
    const action = current.signalActions.get(BigInt(signal));
    const handler = action ? action[0] : 0n;
    if (handler === 0n) throw new Exit(128 + signal);
  };
  const writePipe = (description: PipeDescriptor,
    bytes: Uint8Array): { length?: number; error?: number } => {
    if (bytes.length === 0) return { length: 0 };
    const control = pipeControl(description);
    const data = pipeData(description);
    let written = 0;
    while (written < bytes.length) {
      const observed = Atomics.load(control, PIPE_EVENTS);
      lockPipe(control);
      if (Atomics.load(control, PIPE_READERS) <= 0) {
        unlockPipe(control);
        if (written > 0) return { length: written };
        signalBrokenPipe();
        return { error: -32 }; // -EPIPE
      }
      const head = Atomics.load(control, PIPE_HEAD) >>> 0;
      const tail = Atomics.load(control, PIPE_TAIL) >>> 0;
      const space = PIPE_CAPACITY - ((tail - head) >>> 0);
      if (space > 0) {
        const count = Math.min(space, bytes.length - written);
        const start = tail & (PIPE_CAPACITY - 1);
        const first = Math.min(count, PIPE_CAPACITY - start);
        data.set(bytes.subarray(written, written + first), start);
        if (count > first)
          data.set(bytes.subarray(written + first, written + count), 0);
        Atomics.store(control, PIPE_TAIL, (tail + count) | 0);
        Atomics.add(control, PIPE_EVENTS, 1);
        unlockPipe(control);
        Atomics.notify(control, PIPE_EVENTS);
        written += count;
        continue;
      }
      unlockPipe(control);
      if (description.nonblock)
        return written > 0 ? { length: written } : { error: -11 };
      Atomics.wait(control, PIPE_EVENTS, observed);
    }
    return { length: written };
  };
  const openPipe = (flags: number) => {
    const buffer = new SharedArrayBuffer(PIPE_HEADER_SIZE + PIPE_CAPACITY);
    const control = new Int32Array(buffer, 0, 8);
    Atomics.store(control, PIPE_READERS, 1);
    Atomics.store(control, PIPE_WRITERS, 1);
    Atomics.store(control, PIPE_INO, nextPipeIno++);
    const nonblock = (flags & O_NONBLOCK) !== 0;
    const cloexec = (flags & O_CLOEXEC) !== 0;
    const readFd = allocateFd();
    current.fds.set(readFd, {
      kind: 'pipe-read', buffer, nonblock,
    });
    const writeFd = allocateFd();
    current.fds.set(writeFd, {
      kind: 'pipe-write', buffer, nonblock,
    });
    if (cloexec) {
      current.cloexec.add(readFd);
      current.cloexec.add(writeFd);
    }
    return [readFd, writeFd];
  };
  const readFileDescription = (description, length) => {
    if (description.node.type === 'directory') return { error: -21 };
    if (description.node.type === 'device') {
      if (description.node.device === 'null') return { bytes: new Uint8Array() };
      return { bytes: new Uint8Array(length) };
    }
    const end = Math.min(description.node.data.length, description.offset + length);
    const bytes = description.node.data.slice(description.offset, end);
    description.offset = end;
    const accessed = timestampNow();
    description.node.atimeSec = accessed.seconds;
    description.node.atimeNsec = accessed.nanoseconds;
    return { bytes };
  };
  const readToBuffer = (description, address,
    length): { length?: number; error?: number } => {
    if (description.kind === 'stdin') {
      if (!stdinIndex) return { length: 0 };
      const values = readTty(length);
      writeBytes(address, values);
      return { length: values.length };
    }
    if (description.kind === 'pipe-read')
      return readPipe(description, address, length);
    if (description.kind === 'socket') return { error: -107 }; // -ENOTCONN
    if (description.kind === 'eventfd') {
      if (length < 8) return { error: -22 };
      if (description.counter === 0) return { error: -11 }; // -EAGAIN
      const value = description.semaphore ? 1 : description.counter;
      if (!description.semaphore) description.counter = 0;
      else description.counter -= 1;
      const buffer = new Uint8Array(8);
      new DataView(buffer.buffer).setBigUint64(0, BigInt(value), true);
      writeBytes(address, buffer);
      return { length: 8 };
    }
    if (description.kind === 'epoll') return { error: -22 };
    if (description.kind !== 'node') return { error: -9 };
    if (description.node.type === 'file' && !description.node.loaded) {
      const loaded = loadLazyFile(description.path, description.node);
      if (loaded.error !== undefined) return { error: loaded.error };
    }
    const result = readFileDescription(description, length);
    if (result.error !== undefined) return { error: result.error };
    writeBytes(address, result.bytes);
    return { length: result.bytes.length };
  };
  const descriptorPollEvents = (description: FileDescriptor, requested: number) => {
    let revents = 0;
    if (description.kind === 'stdin') {
      if ((requested & 1) && ttyInputAvailable()) revents |= 1;
    } else if (description.kind === 'stdout' || description.kind === 'stderr') {
      if (requested & 4) revents |= 4;
    } else if (description.kind === 'pipe-read') {
      const control = pipeControl(description);
      lockPipe(control);
      const head = Atomics.load(control, PIPE_HEAD) >>> 0;
      const tail = Atomics.load(control, PIPE_TAIL) >>> 0;
      const hasData = tail !== head;
      const writers = Atomics.load(control, PIPE_WRITERS);
      unlockPipe(control);
      if ((requested & 1) && (hasData || writers <= 0)) revents |= 1;
      if (writers <= 0) revents |= 0x10; // POLLHUP
    } else if (description.kind === 'pipe-write') {
      const control = pipeControl(description);
      lockPipe(control);
      const head = Atomics.load(control, PIPE_HEAD) >>> 0;
      const tail = Atomics.load(control, PIPE_TAIL) >>> 0;
      const space = PIPE_CAPACITY - ((tail - head) >>> 0);
      const readers = Atomics.load(control, PIPE_READERS);
      unlockPipe(control);
      if (readers <= 0) revents |= 0x8; // POLLERR
      else if ((requested & 4) && space > 0) revents |= 4;
    } else if (description.kind === 'node') {
      if ((requested & 1) && (description.node.type !== 'file' || !description.node.loaded ||
          description.offset < (description.node.data?.length ?? 0)))
        revents |= 1;
      if ((requested & 4) && description.node.type === 'file' &&
          (description.flags & 3) !== 0)
        revents |= 4;
    } else if (description.kind === 'socket') {
      if (requested & 4) revents |= 4;
    } else if (description.kind === 'eventfd') {
      if ((requested & 1) && description.counter > 0) revents |= 1;
      if (requested & 4) revents |= 4;
    } else if (description.kind === 'epoll') {
      if (requested & 1) revents |= 1;
      if (requested & 4) revents |= 4;
    }
    return revents;
  };

  const writeEventFd = (description: EventFdDescriptor, bytes: Uint8Array,
    length: number): { length?: number; error?: number } => {
    if (length !== 8) return { error: -22 };
    const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
    const value = view.getBigUint64(0, true);
    if (value === 0n || value === U64_MAX) return { error: -22 };
    const added = Number(value);
    if (!Number.isSafeInteger(added) || description.counter + added > Number.MAX_SAFE_INTEGER) {
      return { error: -11 };
    }
    description.counter += added;
    return { length: 8 };
  };

  const writeFileDescription = (description, bytes) => {
    const node = description.node;
    if (node.readonly) return { error: -13 };
    if (node.type === 'device') return { length: bytes.length };
    if (node.type !== 'file') return { error: -21 };
    if (!node.loaded) {
      const loaded = loadLazyFile(description.path, node);
      if (loaded.error !== undefined) return { error: loaded.error };
    }
    const existing = node.data ?? new Uint8Array();
    const offset = (description.flags & 0x400) ? existing.length : description.offset;
    const end = offset + bytes.length;
    const data = new Uint8Array(Math.max(existing.length, end));
    data.set(existing);
    data.set(bytes, offset);
    node.data = data;
    node.loaded = true;
    node.lazyURL = null;
    node.disk = null;
    node.size = data.length;
    node.precompiledBases = [];
    description.offset = end;
    setNodeTimes(node, null, timestampNow());
    return { length: bytes.length };
  };
  const loadLazyFile = (path, node, executable = false) => {
    if (!isLazyFile(node)) return node.loaded
      ? { bytes: node.data, precompiledBases: node.precompiledBases ?? [] }
      : { error: -2 };
    // Legacy fetch files are keyed by URL, .disk files by where their
    // first chunk lives (identical chunk dedications share the cache).
    const cacheKey = node.disk
      ? `${node.disk.source}@${node.disk.chunks[0]?.offset ?? 0}`
      : node.lazyURL;
    const cached = lazyFileData.get(cacheKey);
    if (cached && !node.loaded) {
      node.data = cached;
      node.loaded = true;
    }
    if (node.loaded && !executable)
      return { bytes: node.data, precompiledBases: node.precompiledBases ?? [] };
    if (!processHooks.loadFile) return { error: -38 };
    const result = processHooks.loadFile(path, node.lazyURL ?? node.disk?.source, executable);
    if (result.error !== undefined) return { error: -result.error };
    if (!(result.bytes instanceof Uint8Array)) throw new Error(`invalid file response for ${path}`);
    lazyFileData.set(cacheKey, result.bytes);
    if (!node.loaded) {
      node.data = result.bytes;
      node.loaded = true;
    }
    if (executable) node.precompiledBases = result.precompiledBases ?? [];
    return { bytes: node.data, precompiledBases: node.precompiledBases ?? [] };
  };

  const truncateFile = (node, path, lengthValue) => {
    if (!node) return -9;
    if (node.type === 'directory') return -21;
    if (node.type !== 'file') return -22;
    if (node.readonly) return -13;
    const length = BigInt.asIntN(64, lengthValue);
    if (length < 0n) return -22;
    if (length > 0x40000000n) return -27; // -EFBIG
    const size = Number(length);
    if (!node.loaded && isLazyFile(node)) {
      const loaded = loadLazyFile(path, node);
      if (loaded.error !== undefined) return loaded.error;
    }
    const existing = node.data ?? new Uint8Array();
    if (existing.length !== size || node.disk || node.lazyURL) {
      const data = new Uint8Array(size);
      if (existing.length > 0 && size > 0) {
        data.set(existing.subarray(0, Math.min(existing.length, size)));
      }
      node.data = data;
    }
    node.loaded = true;
    node.lazyURL = null;
    node.disk = null;
    node.size = size;
    node.precompiledBases = [];
    setNodeTimes(node, null, timestampNow());
    return 0;
  };

  function filesystemSnapshotBytes() {
    return encodeFilesystemSnapshot(filesystem.snapshot());
  }

  function restoreFilesystemSnapshot(bytes) {
    const snapshot = decodeFilesystemSnapshot(bytes);
    filesystem.restore(snapshot);
    for (const description of current.fds.values()) {
      if (description.kind === 'node' && filesystem.nodes.has(description.path)) {
        const node = filesystem.nodes.get(description.path);
        if (node) description.node = node;
      }
    }
  }

  function withSharedFilesystem(operation) {
    while (Atomics.compareExchange(filesystemControl, 0, 0, 1) !== 0)
      Atomics.wait(filesystemControl, 0, 1);
    let result;
    let mutations: FsMutation[] | null = null;
    try {
      let length = Atomics.load(filesystemControl, 1);
      if (length) restoreFilesystemSnapshot(filesystemBytes.subarray(0, length));
      else {
        const previous = filesystemSnapshotBytes();
        if (previous.length > filesystemBytes.length) return -28n;
        filesystemBytes.set(previous);
        Atomics.store(filesystemControl, 1, previous.length);
        length = previous.length;
      }
      const before = processHooks.onFilesystemEvents
        ? summarizeFilesystem(filesystem) : null;
      result = operation();
      if (before) {
        const after = summarizeFilesystem(filesystem);
        mutations = diffFilesystemSummaries(before, after);
      }
      const updated = filesystemSnapshotBytes();
      if (updated.length > filesystemBytes.length) {
        restoreFilesystemSnapshot(filesystemBytes.subarray(0, length));
        return -28n;
      }
      filesystemBytes.set(updated);
      Atomics.store(filesystemControl, 1, updated.length);
    } finally {
      Atomics.store(filesystemControl, 0, 0);
      Atomics.notify(filesystemControl, 0);
    }
    if (mutations && mutations.length > 0) {
      processHooks.onFilesystemEvents?.(mutations);
    }
    return result;
  }

  function syscall(instructionPc) {
    const nr = get('rax');
    const descriptor = current.fds.get(signed32(get('rdi')));
    const filesystemAccess = FILESYSTEM_SYSCALLS.has(nr) ||
      ([0n, 1n, 17n, 18n, 19n, 20n].includes(nr) && descriptor?.kind === 'node');
    if (filesystemControl && filesystemAccess)
      return withSharedFilesystem(() => syscallUnlocked(instructionPc));
    return syscallUnlocked(instructionPc);
  }

  function syscallUnlocked(instructionPc) {
    const nr = get('rax'), a = get('rdi'), b = get('rsi'), c = get('rdx');
    if (nr === 56n || nr === 435n || nr === 158n || nr === 218n)
      console.error('SYSCALL', nr.toString(), a.toString(16), b.toString(16), c.toString(16));
    if (nr === 7n || nr === 271n) { // poll, ppoll
      if (b > 1024n) return -22n;
      const count = Number(b);
      let timeout; // milliseconds; < 0 waits forever, 0 does not wait
      if (nr === 7n) {
        timeout = signed32(c);
      } else {
        // ppoll(fds, nfds, timespec *timeout, sigset *mask, sigsetsize)
        if (get('r10') !== 0n && get('r8') !== 8n) return -22n;
        if (c === 0n) timeout = -1;
        else {
          const seconds = BigInt.asIntN(64, load(c, 8));
          const nanoseconds = BigInt.asIntN(64, load(c + 8n, 8));
          if (seconds < 0n || nanoseconds < 0n || nanoseconds >= 1000000000n) return -22n;
          timeout = Number(seconds) * 1000 + Math.ceil(Number(nanoseconds) / 1000000);
          if (timeout > 2147483647) timeout = -1;
        }
      }
      const scan = () => {
        let ready = 0;
        for (let i = 0; i < count; i++) {
          const at = a + 8n * BigInt(i);
          const fd = signed32(load(at, 4));
          const events = Number(load(at + 4n, 2));
          const description = current.fds.get(fd);
          const revents = description
            ? descriptorPollEvents(description, events)
            : 0x20; // POLLNVAL
          store(at + 6n, 2, BigInt(revents));
          if (revents) ready++;
        }
        return ready;
      };
      let ready = scan();
      if (ready === 0 && timeout !== 0 && stdinIndex) {
        const pollsStdin = Array.from({ length: count }, (_, i) =>
          signed32(load(a + 8n * BigInt(i), 4)) === 0 &&
          (Number(load(a + 4n + 8n * BigInt(i), 2)) & 1) !== 0).some(Boolean);
        if (pollsStdin) {
          const tail = Atomics.load(stdinIndex, 1);
          Atomics.wait(stdinIndex, 1, tail, timeout < 0 ? Infinity : timeout);
        } else if (timeout > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
        }
        ready = scan();
      }
      return BigInt(ready);
    }
    if (nr === 22n || nr === 293n) { // pipe, pipe2
      const flags = nr === 293n ? Number(BigInt.asUintN(32, b)) : 0;
      if (flags & ~(O_NONBLOCK | O_CLOEXEC)) return -22n; // -EINVAL
      const [readFd, writeFd] = openPipe(flags);
      store(a, 4, BigInt(readFd));
      store(a + 4n, 4, BigInt(writeFd));
      return 0n;
    }
    if (nr === 290n) { // eventfd2(initval, flags)
      const initval = Number(BigInt.asUintN(32, a));
      const flags = Number(BigInt.asUintN(32, b));
      if (flags & ~(O_NONBLOCK | O_CLOEXEC | 1)) return -22n;
      const fd = allocateFd();
      current.fds.set(fd, {
        kind: 'eventfd',
        counter: initval,
        flags,
        semaphore: (flags & 1) !== 0,
      });
      if (flags & O_CLOEXEC) current.cloexec.add(fd);
      return BigInt(fd);
    }
    if (nr === 291n) { // epoll_create1(flags)
      const flags = Number(BigInt.asUintN(32, a));
      if (flags & ~O_CLOEXEC) return -22n;
      const fd = allocateFd();
      current.fds.set(fd, { kind: 'epoll', watches: new Map() });
      if (flags & O_CLOEXEC) current.cloexec.add(fd);
      return BigInt(fd);
    }
    if (nr === 233n) { // epoll_ctl(epfd, op, fd, event)
      const epfd = signed32(a), op = signed32(b), fd = signed32(c);
      const description = current.fds.get(epfd);
      if (!description || description.kind !== 'epoll') return -9n;
      if (op !== 2 && !current.fds.has(fd)) return -9n; // DEL may race with close
      if (op === 1 || op === 3) { // ADD, MOD
        const eventPointer = get('r10');
        if (!eventPointer) return -14n;
        if (op === 1 && description.watches.has(fd)) return -17n; // EEXIST
        if (op === 3 && !description.watches.has(fd)) return -2n; // ENOENT
        const events = Number(load(eventPointer, 4)) >>> 0;
        const data = load(eventPointer + 4n, 8);
        description.watches.set(fd, { events, data });
        return 0n;
      }
      if (op === 2) { // DEL
        if (!description.watches.has(fd)) return -2n;
        description.watches.delete(fd);
        return 0n;
      }
      return -22n;
    }
    if (nr === 232n || nr === 281n) { // epoll_wait, epoll_pwait
      const description = current.fds.get(signed32(a));
      if (!description || description.kind !== 'epoll') return -9n;
      const maxEvents = Number(c);
      if (maxEvents <= 0 || maxEvents > 65536n) return -22n;
      const timeout = signed32(get('r10'));
      const scanEpoll = () => {
        let count = 0;
        for (const [fd, watch] of description.watches) {
          if (count >= maxEvents) break;
          const target = current.fds.get(fd);
          let revents = 0;
          if (!target) {
            revents = 0x8 | 0x10; // EPOLLERR | EPOLLHUP
          } else {
            revents = descriptorPollEvents(target, watch.events) &
              (watch.events | 0x8 | 0x10 | 0x2000);
          }
          if (!revents) continue;
          const at = b + BigInt(count) * 12n;
          store(at, 4, BigInt(revents >>> 0));
          store(at + 4n, 8, watch.data);
          count++;
        }
        return count;
      };
      let count = scanEpoll();
      if (count === 0 && timeout !== 0) {
        const watchesStdin = [...description.watches.entries()].some(([fd, watch]) => {
          const target = current.fds.get(fd);
          return target?.kind === 'stdin' && (watch.events & 1) !== 0;
        });
        if (watchesStdin && stdinIndex) {
          const tail = Atomics.load(stdinIndex, 1);
          Atomics.wait(stdinIndex, 1, tail, timeout < 0 ? Infinity : timeout);
        } else if (timeout > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
        } else if (timeout < 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        count = scanEpoll();
      }
      return BigInt(count);
    }
    if (nr === 131n) { // sigaltstack
      if (b !== 0n) {
        store(b, 8, 0n); // ss_sp
        store(b + 8n, 4, 2n); // SS_DISABLE
        store(b + 16n, 8, 0n); // ss_size
      }
      return 0n;
    }
    if (nr === 41n) { // socket: allocates an unconnected socket; there is no
      // bind/connect/accept backend yet, so peers cannot be reached.
      const domain = signed32(a);
      const type = signed32(b);
      const protocol = signed32(c);
      // SOCK_NONBLOCK/SOCK_CLOEXEC share the values of O_NONBLOCK/O_CLOEXEC.
      const baseType = type & 0xf; // SOCK_TYPE_MASK
      if (![1, 2, 10].includes(domain)) return -97n; // -EAFNOSUPPORT (AF_UNIX/AF_INET/AF_INET6 only)
      if (type < 0 || (type & ~(0xf | O_NONBLOCK | O_CLOEXEC)) !== 0) return -22n; // -EINVAL
      // SOCK_STREAM/SOCK_DGRAM/SOCK_RAW/SOCK_SEQPACKET (RAW is DGRAM-like for AF_UNIX)
      if (![1, 2, 3, 5].includes(baseType)) return -94n; // -ESOCKTNOSUPPORT
      if (domain === 1) { // AF_UNIX
        if (protocol < 0) return -93n; // -EPROTONOSUPPORT
      } else {
        if (protocol < 0 || (baseType !== 3 && protocol > 262)) return -22n; // -EINVAL
        if (baseType === 3) { // SOCK_RAW requires an IP protocol number
          if (protocol === 0) return -93n; // -EPROTONOSUPPORT
        } else if (protocol !== 0 &&
            protocol !== (baseType === 1 ? 6 : baseType === 2 ? 17 : 0)) // IPPROTO_TCP/UDP
          return -93n; // -EPROTONOSUPPORT
      }
      const fd = allocateFd();
      current.fds.set(fd, {
        kind: 'socket', domain, type: baseType, protocol,
        nonblock: (type & O_NONBLOCK) !== 0, ino: nextSocketIno++,
      });
      if (type & O_CLOEXEC) current.cloexec.add(fd);
      return BigInt(fd);
    }
    if (nr === 2n || nr === 257n) { // open, openat
      const dirfd = nr === 2n ? -100 : signed32(a);
      const pathPointer = nr === 2n ? a : b;
      const flags = Number(BigInt.asUintN(32, nr === 2n ? b : c));
      const mode = Number(BigInt.asUintN(32, nr === 2n ? c : get('r10')));
      const path = readCString(pathPointer);
      if (path === null) return -36n;
      const result = pathAt(path, dirfd, !(flags & 0x20000));
      let node = result.node;
      let resolvedPath = result.path;
      if (!node && flags & 0x40) {
        if (result.proc) return -13n;
        const separator = path.lastIndexOf('/');
        const name = path.slice(separator + 1);
        if (!name || name === '.' || name === '..') return -2n;
        const parentPath = separator < 0 ? '.' : path.slice(0, separator) || '/';
        const parent = pathAt(parentPath, dirfd);
        if (!parent.node) return BigInt(parent.error ?? -2);
        if (parent.node.type !== 'directory') return -20n;
        resolvedPath = parent.path === '/' ? `/${name}` : `${parent.path}/${name}`;
        filesystem.addFile(resolvedPath, new Uint8Array(), mode & ~current.umask);
        node = filesystem.nodes.get(resolvedPath);
      }
      if (!node) return BigInt(result.error ?? -2);
      if (result.proc && node.readonly &&
          ((flags & 3) !== 0 || (flags & 0x200)))
        return -13n;
      if ((flags & 0x10000) && node.type !== 'directory') return -20n;
      if ((flags & 3) !== 0 && node.type === 'directory') return -21n;
      if (flags & 0x200) {
        if (node.type !== 'file') return -21n;
        node.data = new Uint8Array();
        node.loaded = true;
        node.lazyURL = null;
        node.disk = null;
        node.size = 0;
        node.precompiledBases = [];
        setNodeTimes(node, null, timestampNow());
      }
      const fd = allocateFd();
      current.fds.set(fd, {
        kind: 'node', node, path: resolvedPath, flags,
        offset: flags & 0x400 ? node.data?.length ?? 0 : 0,
        dirIndex: 0,
      });
      if (flags & O_CLOEXEC) current.cloexec.add(fd);
      return BigInt(fd);
    }
    if (nr === 3n) { // close
      const fd = signed32(a);
      return closeFd(fd) ? 0n : -9n;
    }
    if (nr === 74n || nr === 75n) { // fsync, fdatasync
      const description = current.fds.get(signed32(a));
      if (!description) return -9n; // -EBADF
      return description.kind === 'node' ? 0n : -22n; // -EINVAL
    }
    if (nr === 76n) { // truncate(path, length)
      const path = readCString(a);
      if (path === null) return -36n;
      if (isProcRequest(path)) return -13n;
      const result = pathAt(path);
      if (!result.node) return BigInt(result.error ?? -2);
      if (result.proc) return -13n;
      return BigInt(truncateFile(result.node, result.path, b));
    }
    if (nr === 77n) { // ftruncate(fd, length)
      const description = current.fds.get(signed32(a));
      if (!description) return -9n;
      if (description.kind !== 'node') return -22n;
      return BigInt(truncateFile(description.node, description.path, b));
    }
    if (nr === 90n || nr === 268n) { // chmod, fchmodat
      const dirfd = nr === 90n ? -100 : signed32(a);
      const path = readCString(nr === 90n ? a : b);
      const mode = Number(BigInt.asUintN(32, nr === 90n ? b : c)) & 0o7777;
      if (path === null) return -36n;
      if (isProcRequest(path, dirfd)) return -13n;
      const result = pathAt(path, dirfd);
      if (!result.node) return BigInt(result.error ?? -2);
      if (result.proc) return -13n;
      if (result.node.readonly) return -13n;
      result.node.mode = (result.node.mode & ~0o7777) | mode;
      setNodeTimes(result.node, null, timestampNow());
      return 0n;
    }
    if (nr === 91n) { // fchmod
      const description = current.fds.get(signed32(a));
      const mode = Number(BigInt.asUintN(32, b)) & 0o7777;
      if (!description) return -9n;
      if (description.kind !== 'node') return -22n;
      if (description.node.readonly) return -13n;
      description.node.mode = (description.node.mode & ~0o7777) | mode;
      setNodeTimes(description.node, null, timestampNow());
      return 0n;
    }
    if (nr === 0n) { // read
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      if (c === 0n) return 0n;
      const length = Number(c > 0x100000n ? 0x100000n : c);
      const result = readToBuffer(description, b, length);
      return BigInt(result.error ?? result.length);
    }
    if (nr === 17n) { // pread64
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      if (description.kind !== 'node') return -29n; // -ESPIPE
      const position = BigInt.asIntN(64, get('r10'));
      if (position < 0n) return -22n;
      if (c === 0n) return 0n;
      const length = Number(c > 0x100000n ? 0x100000n : c);
      const node = description.node;
      if (node.type === 'file' && !node.loaded) {
        const loaded = loadLazyFile(description.path, node);
        if (loaded.error !== undefined) return BigInt(loaded.error);
      }
      if (node.type === 'directory') return -21n;
      if (node.type === 'device') {
        if (node.device === 'null') return 0n;
        writeBytes(b, new Uint8Array(length));
        return BigInt(length);
      }
      const data = node.data ?? new Uint8Array();
      const start = position >= BigInt(data.length) ? data.length : Number(position);
      const bytes = data.slice(start, Math.min(data.length, start + length));
      writeBytes(b, bytes);
      const accessed = timestampNow();
      node.atimeSec = accessed.seconds;
      node.atimeNsec = accessed.nanoseconds;
      return BigInt(bytes.length);
    }
    if (nr === 18n) { // pwrite64
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      if (description.kind !== 'node') return -29n; // -ESPIPE
      const position = BigInt.asIntN(64, get('r10'));
      if (position < 0n) return -22n;
      const length = Number(c > 0x100000n ? 0x100000n : c);
      const bytes = readBytes(b, length);
      const node = description.node;
      if (node.readonly) return -13n;
      if (node.type === 'device') return BigInt(bytes.length);
      if (node.type !== 'file') return -21n;
      if (node.type === 'file' && !node.loaded) {
        const loaded = loadLazyFile(description.path, node);
        if (loaded.error !== undefined) return BigInt(loaded.error);
      }
      if (bytes.length === 0) return 0n;
      const start = Number(position);
      if (!Number.isSafeInteger(start) || start + bytes.length > (1 << 30)) return -27n;
      const data = new Uint8Array(Math.max(node.data.length, start + bytes.length));
      data.set(node.data);
      data.set(bytes, start);
      node.data = data;
      node.loaded = true;
      node.lazyURL = null;
      node.disk = null;
      node.size = data.length;
      setNodeTimes(node, null, timestampNow());
      return BigInt(bytes.length);
    }
    if (nr === 19n) { // readv
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      if (c > 1024n) return -22n;
      let total = 0n;
      for (let i = 0n; i < c; i++) {
        const vector = b + 16n * i;
        const address = load(vector, 8), requested = load(vector + 8n, 8);
        if (requested === 0n) continue;
        const length = Number(requested > 0x100000n ? 0x100000n : requested);
        const result = readToBuffer(description, address, length);
        if (result.error !== undefined) return total || BigInt(result.error);
        total += BigInt(result.length);
        if (result.length < length) break;
      }
      return total;
    }
    if (nr === 1n) { // write
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      const length = Number(c > 0x100000n ? 0x100000n : c);
      const bytes = readBytes(b, length);
      if (description.kind === 'stdout' || description.kind === 'stderr') {
        writeStdout(bytes);
        return BigInt(length);
      }
      if (description.kind === 'pipe-write') {
        const result = writePipe(description, bytes);
        return BigInt(result.error ?? result.length);
      }
      if (description.kind === 'socket') return -107n; // -ENOTCONN
      if (description.kind === 'eventfd') {
        const result = writeEventFd(description, bytes, length);
        return BigInt(result.error ?? result.length);
      }
      if (description.kind !== 'node') return -9n;
      if (description.node.type === 'file' && !description.node.loaded) {
        const loaded = loadLazyFile(description.path, description.node);
        if (loaded.error !== undefined) return BigInt(loaded.error);
      }
      const result = writeFileDescription(description, bytes);
      return BigInt(result.error ?? result.length);
    }
    if (nr === 20n) { // writev
      const fd = signed32(a), description = current.fds.get(fd);
      if (!description) return -9n;
      const parts = [];
      let total = 0;
      for (let i = 0n; i < c; i++) {
        const address = load(b + 16n * i, 8), length = Number(load(b + 16n * i + 8n, 8));
        if (length <= 0) continue;
        const part = readBytes(address, length);
        parts.push(part);
        total += part.length;
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.length;
      }
      if (description.kind === 'stdout' || description.kind === 'stderr') {
        writeStdout(bytes);
        return BigInt(bytes.length);
      }
      if (description.kind === 'pipe-write') {
        const result = writePipe(description, bytes);
        return BigInt(result.error ?? result.length);
      }
      if (description.kind === 'socket') return -107n; // -ENOTCONN
      if (description.kind === 'eventfd') {
        const result = writeEventFd(description, bytes, bytes.length);
        return BigInt(result.error ?? result.length);
      }
      if (description.kind !== 'node') return -9n;
      if (description.node.type === 'file' && !description.node.loaded) {
        const loaded = loadLazyFile(description.path, description.node);
        if (loaded.error !== undefined) return BigInt(loaded.error);
      }
      const result = writeFileDescription(description, bytes);
      return BigInt(result.error ?? result.length);
    }
    if (nr === 40n) { // sendfile
      const outFd = signed32(a), inFd = signed32(b);
      const offsetPointer = c;
      const outDescription = current.fds.get(outFd);
      const inDescription = current.fds.get(inFd);
      if (!outDescription || !inDescription) return -9n; // -EBADF
      if (outDescription.kind === 'stdin' ||
          (outDescription.kind === 'node' && (outDescription.flags & 3) === 0))
        return -9n;
      if ((inDescription.kind !== 'stdin' && inDescription.kind !== 'node') ||
          (inDescription.kind === 'node' && (inDescription.flags & 3) === 1))
        return -9n;

      let sourceOffset = 0n;
      if (offsetPointer !== 0n) {
        sourceOffset = BigInt.asIntN(64, load(offsetPointer, 8));
        if (sourceOffset < 0n) return -22n; // -EINVAL
      } else if (inDescription.kind === 'node') {
        sourceOffset = BigInt(inDescription.offset);
      }
      const count = get('r10');
      const length = Number(count > 0x100000n ? 0x100000n : count);

      let bytes;
      if (inDescription.kind === 'stdin') {
        bytes = Uint8Array.from(stdinIndex ? readTty(length) : []);
      } else if (inDescription.kind === 'node') {
        if (inDescription.node.type === 'file' && !inDescription.node.loaded) {
          const loaded = loadLazyFile(inDescription.path, inDescription.node);
          if (loaded.error !== undefined) return BigInt(loaded.error);
        }
        if (inDescription.node.type === 'directory') return -21n;
        if (inDescription.node.type === 'device') {
          bytes = inDescription.node.device === 'null'
            ? new Uint8Array() : new Uint8Array(length);
        } else {
          const data = inDescription.node.data;
          const offset = sourceOffset >= BigInt(data.length)
            ? data.length : Number(sourceOffset);
          bytes = data.slice(offset, Math.min(data.length, offset + length));
          const accessed = timestampNow();
          inDescription.node.atimeSec = accessed.seconds;
          inDescription.node.atimeNsec = accessed.nanoseconds;
        }
      }

      if (bytes.length === 0) return 0n;

      let result;
      if (outDescription.kind === 'stdout' || outDescription.kind === 'stderr') {
        writeStdout(bytes);
        result = { length: bytes.length };
      } else if (outDescription.kind === 'pipe-write') {
        result = writePipe(outDescription, bytes);
      } else if (outDescription.kind === 'node') {
        if (outDescription.node.type === 'file' && !outDescription.node.loaded) {
          const loaded = loadLazyFile(outDescription.path, outDescription.node);
          if (loaded.error !== undefined) return BigInt(loaded.error);
        }
        result = writeFileDescription(outDescription, bytes);
      }
      if (result.error !== undefined) return BigInt(result.error);
      if (offsetPointer !== 0n) {
        store(offsetPointer, 8,
          BigInt.asUintN(64, sourceOffset + BigInt(result.length)));
      } else if (inDescription.kind === 'node') {
        inDescription.offset = Number(sourceOffset) + result.length;
      }
      return BigInt(result.length);
    }
    if (nr === 217n) { // getdents64
      const description = current.fds.get(signed32(a));
      if (!description || description.kind !== 'node') return -9n;
      if (description.node.type !== 'directory') return -20n;
      const children = childrenOf(description.path);
      const parentPath = description.path.slice(0, description.path.lastIndexOf('/')) || '/';
      const entries = [
        { name: '.', node: description.node },
        { name: '..', node: lookupAbsoluteNode(parentPath)?.node },
        ...children,
      ];
      let written = 0;
      while (description.dirIndex < entries.length) {
        const entry = entries[description.dirIndex];
        const name = new TextEncoder().encode(entry.name);
        const recordLength = (19 + name.length + 1 + 7) & ~7;
        if (written + recordLength > Number(c)) {
          if (written === 0) return -22n;
          break;
        }
        const at = b + BigInt(written);
        store(at, 8, BigInt(entry.node?.ino ?? 1));
        store(at + 8n, 8, BigInt(description.dirIndex + 1));
        store(at + 16n, 2, BigInt(recordLength));
        const type = entry.node?.type === 'directory' ? 4
          : entry.node?.type === 'symlink' ? 10
            : entry.node?.type === 'device' ? 2 : 8;
        store(at + 18n, 1, BigInt(type));
        writeBytes(at + 19n, name);
        store(at + 19n + BigInt(name.length), 1, 0n);
        written += recordLength;
        description.dirIndex++;
      }
      return BigInt(written);
    }
    if (nr === 8n) { // lseek
      const description = current.fds.get(signed32(a));
      if (!description) return -9n;
      if (description.kind !== 'node') return -29n; // -ESPIPE
      const offset = BigInt.asIntN(64, b);
      if (description.node.type === 'directory') {
        if (c === 0n && offset === 0n) description.dirIndex = 0;
        else return -22n;
        return 0n;
      }
      const next = c === 0n ? offset : c === 1n
        ? BigInt(description.offset) + offset : c === 2n
          ? BigInt(description.node.data?.length ?? 0) + offset : -1n;
      if (next < 0n) return -22n;
      description.offset = Number(next);
      return next;
    }
    if (nr === 4n || nr === 6n) { // stat, lstat
      const path = readCString(a);
      if (path === null) return -36n;
      const result = pathAt(path, -100, nr === 4n);
      if (!result.node) return BigInt(result.error ?? -2);
      statBuffer(b, result.node);
      return 0n;
    }
    if (nr === 5n) { // fstat
      const description = current.fds.get(signed32(a));
      if (!description) return -9n;
      const node = description.kind === 'node' ? description.node
        : description.kind === 'socket' ? {
          ino: description.ino,
          type: 'socket',
          mode: 0o140777, // S_IFSOCK | 0777
          data: null,
        } : isPipeDescriptor(description) ? {
          ino: pipeControl(description)[PIPE_INO],
          type: 'fifo',
          mode: 0o10600,
          data: null,
        } : {
          ino: Number(a) + 1,
          type: 'device',
          mode: 0o20666,
          data: null,
        };
      statBuffer(b, node);
      return 0n;
    }
    if (nr === 262n) { // newfstatat
      const dirfd = signed32(a), path = readCString(b);
      if (path === null) return -36n;
      const result = pathAt(path, dirfd, !(get('r10') & 0x100n));
      if (!result.node) return BigInt(result.error ?? -2);
      statBuffer(c, result.node);
      return 0n;
    }
    if (nr === 137n) { // statfs
      const path = readCString(a);
      if (path === null) return -36n;
      const result = pathAt(path);
      if (!result.node) return BigInt(result.error ?? -2);
      writeStatfs(b);
      return 0n;
    }
    if (nr === 332n) { // statx
      const dirfd = signed32(a), path = readCString(b);
      const flags = Number(BigInt.asUintN(32, c));
      const statxbuf = get('r8');
      if (path === null) return -36n;
      if (flags & ~(0x100 | 0x800 | 0x1000 | 0x6000)) return -22n;
      let node;
      if (path === '' && (flags & 0x1000) !== 0) {
        const description = current.fds.get(dirfd);
        if (!description) return -9n;
        if (description.kind === 'node') node = description.node;
        else if (description.kind === 'socket') node = {
          ino: description.ino, type: 'socket', mode: 0o140777, data: null,
        };
        else if (isPipeDescriptor(description)) node = {
          ino: pipeControl(description)[PIPE_INO], type: 'fifo', mode: 0o10600, data: null,
        };
        else node = { ino: dirfd + 1, type: 'device', mode: 0o20666, data: null };
      } else {
        if (path === '') return -2n;
        const result = pathAt(path, dirfd, !(flags & 0x100));
        if (!result.node) return BigInt(result.error ?? -2);
        node = result.node;
      }
      writeStatx(statxbuf, node);
      return 0n;
    }
    if (nr === 21n || nr === 269n) { // access, faccessat
      const dirfd = nr === 21n ? -100 : signed32(a);
      const path = readCString(nr === 21n ? a : b);
      if (path === null) return -36n;
      const result = pathAt(path, dirfd);
      return result.node ? 0n : BigInt(result.error ?? -2);
    }
    if (nr === 89n || nr === 267n) { // readlink, readlinkat
      const dirfd = nr === 89n ? -100 : signed32(a);
      const path = readCString(nr === 89n ? a : b);
      const output = nr === 89n ? b : c;
      const length = nr === 89n ? c : get('r10');
      if (path === null) return -36n;
      const result = pathAt(path, dirfd, false);
      if (!result.node) return BigInt(result.error ?? -2);
      if (result.node.type !== 'symlink') return -22n;
      const target = new TextEncoder().encode(result.node.target);
      const count = Math.min(target.length, Number(length));
      writeBytes(output, target, count);
      return BigInt(count);
    }
    if (nr === 32n || nr === 33n || nr === 292n) { // dup, dup2, dup3
      const oldfd = signed32(a), description = current.fds.get(oldfd);
      if (!description) return -9n;
      if (nr === 32n) {
        const fd = allocateFd();
        setFd(fd, description);
        return BigInt(fd);
      }
      const newfd = signed32(b);
      if (newfd < 0 || (nr === 292n && oldfd === newfd)) return -22n;
      if (nr === 292n && (Number(c) & ~O_CLOEXEC) !== 0) return -22n;
      if (oldfd === newfd) return BigInt(newfd);
      setFd(newfd, description);
      if (nr === 292n && (Number(c) & O_CLOEXEC)) current.cloexec.add(newfd);
      return BigInt(newfd);
    }
    if (nr === 72n) { // fcntl
      const fd = signed32(a), command = signed32(b);
      const description = current.fds.get(fd);
      if (!description) return -9n;
      if (command === 0 || command === 1030) {
        const minimum = Math.max(0, signed32(c));
        let nextfd = minimum;
        while (current.fds.has(nextfd)) nextfd++;
        setFd(nextfd, description);
        if (command === 1030) current.cloexec.add(nextfd);
        return BigInt(nextfd);
      }
      if (command === 1) return current.cloexec.has(fd) ? 1n : 0n;
      if (command === 2) {
        if (Number(c) & 1) current.cloexec.add(fd);
        else current.cloexec.delete(fd);
        return 0n;
      }
      if (command === 3) {
        if (description.kind === 'node') return BigInt(description.flags);
        if (isPipeDescriptor(description)) return BigInt(description.nonblock ? O_NONBLOCK : 0);
        if (description.kind === 'socket')
          return BigInt((description.nonblock ? O_NONBLOCK : 0) | 2); // O_RDWR
        return 0n;
      }
      if (command === 4) {
        if (isPipeDescriptor(description) || description.kind === 'socket')
          description.nonblock = (Number(c) & O_NONBLOCK) !== 0;
        return 0n;
      }
      return -22n;
    }
    if (nr === 83n || nr === 258n) { // mkdir, mkdirat
      const dirfd = nr === 83n ? -100 : signed32(a);
      const path = readCString(nr === 83n ? a : b);
      const mode = Number(BigInt.asUintN(32, nr === 83n ? b : c)) & ~current.umask;
      if (path === null) return -36n;
      if (isProcRequest(path, dirfd)) return -13n;
      let base = current.cwd;
      if (!path.startsWith('/') && dirfd !== -100) {
        const descriptor = current.fds.get(dirfd);
        if (!descriptor || descriptor.kind !== 'node' || descriptor.node.type !== 'directory') return -9n;
        base = descriptor.path;
      }
      return BigInt(filesystem.makeDirectory(path, base, mode));
    }
    if (nr === 87n || nr === 263n || nr === 84n) { // unlink, unlinkat, rmdir
      const dirfd = nr === 87n || nr === 84n ? -100 : signed32(a);
      const path = readCString(nr === 87n || nr === 84n ? a : b);
      if (path === null) return -36n;
      if (isProcRequest(path, dirfd)) return -13n;
      const result = pathAt(path, dirfd, false);
      if (!result.node) return BigInt(result.error ?? -2);
      if (nr === 84n || (nr === 263n && (get('r10') & 0x200n))) {
        if (result.node.type !== 'directory') return -20n;
        if (childrenOf(result.path).length) return -39n;
        filesystem.nodes.delete(result.path);
        return 0n;
      }
      return BigInt(filesystem.remove(path, current.cwd,
        dirfd === -100 ? null : (() => {
          const descriptor = current.fds.get(dirfd);
          return descriptor?.kind === 'node' ? descriptor.path : undefined;
        })()));
    }
    if (nr === 235n || nr === 261n || nr === 280n) { // utimes, futimesat, utimensat
      const dirfd = nr === 235n ? -100 : signed32(a);
      const pathPointer = nr === 235n ? a : b;
      const timesPointer = nr === 235n ? b : c;
      const flags = nr === 280n ? Number(BigInt.asUintN(32, get('r10'))) : 0;
      if (nr === 280n && (flags & ~0x1100)) return -22n;
      if (pathPointer === 0n) return -14n;
      const path = readCString(pathPointer);
      if (path === null) return -36n;
      let node;
      if (nr === 280n && path === '' && (flags & 0x1000)) {
        const descriptor = current.fds.get(dirfd);
        if (!descriptor || descriptor.kind !== 'node') return -9n;
        node = descriptor.node;
      } else {
        if (path === '') return -2n;
        if (isProcRequest(path, dirfd)) return -13n;
        const result = pathAt(path, dirfd, !(flags & 0x100));
        if (!result.node) return BigInt(result.error ?? -2);
        if (result.proc) return -13n;
        node = result.node;
      }
      return BigInt(updateNodeTimes(node, timesPointer,
        nr === 280n ? 'timespec' : 'timeval'));
    }
    if (nr === 82n || nr === 264n || nr === 316n) { // rename, renameat, renameat2
      const olddirfd = nr === 82n ? -100 : signed32(a);
      const oldPointer = nr === 82n ? a : b;
      const newdirfd = nr === 82n ? -100 : signed32(c);
      const newPointer = nr === 82n ? b : get('r10');
      if (nr === 316n && get('r8') !== 0n) return -22n; // flags unsupported
      const oldPath = readCString(oldPointer), newPath = readCString(newPointer);
      if (oldPath === null || newPath === null) return -36n;
      if (isProcRequest(oldPath, olddirfd) || isProcRequest(newPath, newdirfd)) return -13n;
      const oldBase = pathBase(oldPath, olddirfd);
      const newBase = pathBase(newPath, newdirfd);
      if (oldBase === null || newBase === null) return -9n;
      const oldResult = pathAt(oldPath, olddirfd, false);
      if (!oldResult.node) return BigInt(oldResult.error ?? -2);
      const oldAbsolute = normalizePath(oldPath, oldBase);
      const newAbsolute = normalizePath(newPath, newBase);
      const newParent = newAbsolute.slice(0, newAbsolute.lastIndexOf('/')) || '/';
      const parent = filesystem.get(newParent, '/', null, false);
      if (!parent) return -2n;
      if (parent.type !== 'directory') return -20n;
      return BigInt(filesystem.rename(oldAbsolute, newAbsolute, '/'));
    }
    if (nr === 122n || nr === 123n) return 0n; // setfsuid, setfsgid
    if (nr === 80n) { // chdir
      const path = readCString(a);
      if (path === null) return -36n;
      const result = pathAt(path);
      if (!result.node) return BigInt(result.error ?? -2);
      if (result.node.type !== 'directory') return -20n;
      current.cwd = result.path;
      notifyProcessChange();
      return 0n;
    }
    if (nr === 81n) { // fchdir
      const descriptor = current.fds.get(signed32(a));
      if (!descriptor || descriptor.kind !== 'node') return -9n;
      if (descriptor.node.type !== 'directory') return -20n;
      current.cwd = descriptor.path;
      notifyProcessChange();
      return 0n;
    }
    if (nr === 13n) { // rt_sigaction
      const size = get('r10');
      if (a === 0n || a > 64n || a === 9n || a === 19n || size !== 8n)
        return -22n; // -EINVAL

      const oldAction = current.signalActions.get(a) ?? [0n, 0n, 0n, 0n];
      if (c !== 0n) {
        oldAction.forEach((value, i) => store(c + 8n * BigInt(i), 8, value));
      }
      if (b !== 0n) {
        const action = [0n, 8n, 16n, 24n].map((offset) => load(b + offset, 8));
        action[3] &= ~((1n << 8n) | (1n << 18n));
        current.signalActions.set(a, action);
      }
      return 0n;
    }
    if (nr === 14n) { // rt_sigprocmask
      const size = get('r10');
      if (size !== 8n) return -22n; // -EINVAL
      if (c !== 0n) store(c, 8, current.signalMask);
      if (b === 0n) return 0n;

      const mask = load(b, 8);
      const unmaskable = (1n << 8n) | (1n << 18n);
      if (a === 0n) current.signalMask |= mask;
      else if (a === 1n) current.signalMask &= ~mask;
      else if (a === 2n) current.signalMask = mask;
      else return -22n; // -EINVAL
      current.signalMask &= ~unmaskable;
      return 0n;
    }
    if (nr === 60n || nr === 231n) throw new Exit(Number(a & 255n));
    if (nr === 39n) return BigInt(current.pid); // getpid
    if (nr === 111n) return BigInt(current.processGroup); // getpgrp
    if (nr === 121n) { // getpgid
      const pid = signed32(a);
      return pid === 0 || pid === current.pid ? BigInt(current.processGroup) : -3n;
    }
    if (nr === 109n) { // setpgid
      const pid = signed32(a), group = signed32(b);
      if (pid !== 0 && pid !== current.pid) return -3n;
      if (group !== 0 && group !== current.pid && group !== current.processGroup) return -3n;
      current.processGroup = group || current.pid;
      notifyProcessChange();
      return 0n;
    }
    if (nr === 186n) return BigInt(current.pid); // gettid
    if (nr === 204n) { // sched_getaffinity
      const pid = signed32(a);
      if (b < 8n || (b & 7n) !== 0n) return -22n; // -EINVAL
      if (pid !== 0 && pid !== current.pid) return -3n; // -ESRCH
      store(c, 8, 1n); // single CPU: bit 0
      return 8n;
    }
    if (nr === 273n) { // set_robust_list
      if (b !== 24n) return -22n; // -EINVAL
      current.robustList = a;
      return 0n;
    }
    if (nr === 274n) { // get_robust_list
      const pid = signed32(a);
      if (pid !== 0 && pid !== current.pid) return -3n; // -ESRCH
      if (b !== 0n) store(b, 8, current.robustList ?? 0n);
      if (c !== 0n) store(c, 8, 24n);
      return 0n;
    }
    if (nr === 334n) { // rseq
      const length = Number(BigInt.asUintN(32, b));
      const flags = signed32(c);
      const signature = Number(BigInt.asUintN(32, get('r10')));
      if (length !== 32 || flags !== 0 || signature !== 0) return -22n;
      if (a === 0n) return -14n; // -EFAULT
      store(a, 4, 0n); // cpu_id_start
      store(a + 4n, 4, 0n); // cpu_id
      store(a + 20n, 4, 0n); // node_id
      store(a + 24n, 4, 0n); // mm_cid
      current.rseq = a;
      return 0n;
    }
    if (nr === 200n) { // tkill
      const tid = signed32(a), signal = signed32(b);
      if (signal < 0 || signal > 64) return -22n; // -EINVAL
      if (tid !== current.pid) return -3n; // -ESRCH (one thread per process)
      return deliverSignal(signal);
    }
    if (nr === 234n) { // tgkill(tgid, tid, signal)
      const tgid = signed32(a), tid = signed32(b), signal = signed32(c);
      if (signal < 0 || signal > 64) return -22n; // -EINVAL
      if (tgid <= 0 || tid <= 0) return -22n; // -EINVAL
      if (tgid !== current.pid || tid !== current.pid) return -3n; // -ESRCH
      return deliverSignal(signal);
    }
    if (nr === 79n) { // getcwd
      const path = new TextEncoder().encode(`${current.cwd}\0`);
      if (b < BigInt(path.length)) return -34n; // -ERANGE
      writeBytes(a, path);
      return BigInt(path.length);
    }
    if (nr === 102n || nr === 104n || nr === 107n || nr === 108n) return 0n;
    if (nr === 105n || nr === 106n) return a === 0n ? 0n : -1n;
    if (nr === 110n) return BigInt(current.parentPid); // getppid
    if (nr === 12n) { // brk
      if (a === 0n) return current.brk;
      const limit = current.brkLimit ?? VM_BRK_LIMIT;
      if (a >= current.brk && a < limit) {
        const previous = current.brk;
        current.brk = a;
        if (a > previous) zeroBytes(previous, Number(a - previous));
      }
      return current.brk;
    }
    if (nr === 9n) { // mmap(addr, len, prot, flags, fd, offset)
      if (b === 0n) return -22n; // -EINVAL
      const prot = Number(c & 7n);
      const flags = get('r10');
      const alignedLengthBig = (b + 4095n) & ~4095n;
      if (alignedLengthBig > GUEST_LIMIT_BIG) return -12n;
      const alignedLength = Number(alignedLengthBig);
      const anonymous = (flags & 0x20n) !== 0n;
      const fixed = (flags & 0x10n) !== 0n;
      const fixedNoReplace = (flags & 0x100000n) !== 0n;
      const state = vmState();
      // Go's page allocator reserves large (>= 512 MiB) PROT_NONE metadata
      // arrays and only touches the region around the midpoint corresponding
      // to its heap addresses. Keep that midpoint in the guest window while
      // treating the reservation as sparse.
      if (prot === 0 && anonymous && a === 0n && alignedLength >= 0x20000000) {
        const base = vmAllocateSparse(alignedLength);
        if (base === null) return -12n;
        return base;
      }
      let addr: number | null = null;
      if (fixed || fixedNoReplace) {
        if (a < 0x10000n || (a & 4095n) !== 0n) return -22n;
        if (a + alignedLengthBig > GUEST_LIMIT_BIG) return -12n;
        const start = Number(a);
        const end = Number(a + alignedLengthBig);
        if (fixedNoReplace && state.maps.some((map) => map.start < end && map.end > start)) {
          return -17n; // -EEXIST
        }
        vmMapFixed(state, start, end, prot);
        zeroBytes(a, alignedLength);
        addr = start;
      } else {
        if (a !== 0n) {
          // Hints above the 32-bit guest window cannot be honored.
          if (a >= GUEST_LIMIT_BIG) return -12n;
          const hint = Number(a & ~4095n);
          if (hint >= VM_FREE_START && hint < VM_FREE_END) {
            addr = vmAllocateAt(state, hint, alignedLength, prot);
          }
        }
        if (addr === null) {
          addr = vmAllocateRange(state, alignedLength, 4096, prot);
          if (addr === null) return -12n;
        }
        if (!(anonymous && prot === 0)) zeroBytes(BigInt(addr), alignedLength);
      }
      if (anonymous) return BigInt(addr);
      // File-backed: copy the file's bytes in (private semantics; writes
      // land in the copied pages). This is how the dynamic linker maps
      // shared libraries, so tell the runner about executable mappings.
      const description = current.fds.get(signed32(get('r8')));
      if (!description || description.kind !== 'node') return -9n; // -EBADF
      if (description.node.type !== 'file') return -19n; // -ENODEV
      if (!description.node.loaded) {
        const loaded = loadLazyFile(description.path, description.node);
        if (loaded.error !== undefined) return BigInt(loaded.error);
      }
      const data = description.node.data;
      const fileOffset = Number(BigInt.asUintN(64, get('r9')));
      const count = Number(b);
      const available = fileOffset < data.length
        ? Math.min(count, data.length - fileOffset) : 0;
      if (available > 0) writeBytes(BigInt(addr), data, available, fileOffset);
      if (available < alignedLength) {
        zeroBytes(BigInt(addr + available), alignedLength - available);
      }
      if (prot & 1) {
        processHooks.onMapFile?.(description.path, BigInt(addr), get('r9'), b, prot);
      }
      return BigInt(addr);
    }
    if (nr === 11n) { // munmap
      if ((a & 4095n) !== 0n || b === 0n) return -22n;
      if (a >= GUEST_LIMIT_BIG) return 0n;
      const lenBig = (b + 4095n) & ~4095n;
      const state = vmState();
      const base = BigInt.asUintN(64, a);
      if (state.sparse.some((entry) => entry.base === base && entry.size === lenBig)) {
        return 0n;
      }
      const start = Number(a);
      const end = a + lenBig > GUEST_LIMIT_BIG ? GUEST_LIMIT : Number(a + lenBig);
      vmUnmapRange(state, start, end);
      return 0n;
    }
    if (nr === 27n) { // mincore(addr, length, vec)
      if ((a & 4095n) !== 0n || b <= 0n || c === 0n) return -22n;
      if (a >= GUEST_LIMIT_BIG || a + b > GUEST_LIMIT_BIG) return -12n;
      const pages = Number((b + 4095n) / 4096n);
      if (pages > 65536) return -12n;
      for (let index = 0; index < pages; index++) {
        store(c + BigInt(index), 1, 1n); // resident
      }
      return 0n;
    }
    if (nr === 28n) return 0n; // madvise
    if (nr === 24n) return 0n; // sched_yield
    if (nr === 202n) { // futex: single-threaded emulation with spurious wakes
      const op = signed32(b) & ~128; // strip FUTEX_PRIVATE_FLAG
      const timeout = get('r10');
      if (op === 0 || op === 9 || op === 6) { // WAIT / WAIT_BITSET / LOCK_PI
        const uaddr = BigInt.asUintN(64, a);
        const currentValue = load(uaddr, 4);
        const expected = BigInt.asUintN(32, c);
        if (currentValue !== expected && op !== 6) return -11n; // -EAGAIN
        if (timeout !== 0n) {
          const seconds = BigInt.asIntN(64, load(timeout, 8));
          const nanoseconds = BigInt.asIntN(64, load(timeout + 8n, 8));
          if (seconds >= 0n && nanoseconds >= 0n && nanoseconds < 1000000000n) {
            const milliseconds = Number(seconds) * 1000 + Number(nanoseconds) / 1e6;
            if (milliseconds > 0) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0,
                Math.min(milliseconds, 1000));
            }
          }
        }
        return 0n;
      }
      if (op === 1 || op === 10) return 0n; // WAKE / WAKE_BITSET
      return 0n; // unknown futex operation: treat as a spurious wake
    }
    if (nr === 318n) { // getrandom(buf, len, flags)
      const count = Number(b);
      if (count < 0) return -22n;
      const bytes = new Uint8Array(count);
      for (let i = 0; i < count; i += 65536)
        globalThis.crypto.getRandomValues(bytes.subarray(i, Math.min(count, i + 65536)));
      writeBytes(a, bytes);
      return b;
    }
    if (nr === 10n) return 0n; // mprotect
    if (nr === 158n) { // arch_prctl: thread-local storage base
      if (a === 0x1002n) set('fs', b);
      else if (a === 0x1001n) set('gs', b);
      else return -22n; // -EINVAL
      return 0n;
    }
    if (nr === 157n) { // prctl
      if (a === 15n) return 0n; // PR_SET_NAME
      if (a === 16n) { // PR_GET_NAME
        const name = new TextEncoder().encode(current.argv?.[0] ?? argv[0] ?? 'busybox');
        for (let i = 0; i < 16; i++)
          store(b + BigInt(i), 1, BigInt(name[i] ?? 0));
        return 0n;
      }
      return -22n; // -EINVAL for unsupported options
    }
    if (nr === 302n) { // prlimit64(pid, resource, new_limit, old_limit)
      const pid = signed32(a);
      const resource = signed32(b);
      if (pid !== 0 && pid !== current.pid) return -3n; // -ESRCH
      if (resource < 0 || resource > 15) return -22n; // -EINVAL
      const defaults: Record<number, [bigint, bigint]> = {
        0: [U64_MAX, U64_MAX], // RLIMIT_CPU
        1: [U64_MAX, U64_MAX], // RLIMIT_FSIZE
        2: [U64_MAX, U64_MAX], // RLIMIT_DATA
        3: [8n << 20n, U64_MAX], // RLIMIT_STACK
        4: [0n, U64_MAX], // RLIMIT_CORE
        5: [U64_MAX, U64_MAX], // RLIMIT_RSS
        6: [U64_MAX, U64_MAX], // RLIMIT_NPROC
        7: [1024n, 1048576n], // RLIMIT_NOFILE
        8: [8n << 20n, U64_MAX], // RLIMIT_MEMLOCK
        9: [U64_MAX, U64_MAX], // RLIMIT_AS
        10: [U64_MAX, U64_MAX], // RLIMIT_LOCKS
        11: [U64_MAX, U64_MAX], // RLIMIT_SIGPENDING
        12: [U64_MAX, U64_MAX], // RLIMIT_MSGQUEUE
        13: [0n, 0n], // RLIMIT_NICE
        14: [0n, 0n], // RLIMIT_RTPRIO
        15: [U64_MAX, U64_MAX], // RLIMIT_RTTIME
      };
      const limits = current.rlimits ??= {};
      let limit = limits[resource] ?? defaults[resource];
      if (c !== 0n) {
        const nextCur = load(c, 8);
        const nextMax = load(c + 8n, 8);
        if (nextCur > nextMax) return -22n; // -EINVAL
        limit = [nextCur, nextMax];
        limits[resource] = limit;
      }
      const oldLimit = get('r10');
      if (oldLimit !== 0n) {
        store(oldLimit, 8, limit[0]);
        store(oldLimit + 8n, 8, limit[1]);
      }
      return 0n;
    }
    if (nr === 218n) return BigInt(current.pid); // set_tid_address
    if (nr === 16n) { // ioctl: standard streams are backed by the browser terminal
      const fd = signed32(a), request = Number(b);
      const description = current.fds.get(fd);
      if (!description || (description.kind !== 'stdin' &&
          description.kind !== 'stdout' && description.kind !== 'stderr'))
        return -25n; // -ENOTTY
      const tty = current.tty;
      if (request === 0x5401) { // TCGETS
        writeTermios(c, tty.termios);
        return 0n;
      }
      if (request === 0x5402 || request === 0x5403 || request === 0x5404) { // TCSETS, TCSETSW, TCSETSF
        readTermios(c, tty.termios);
        if (request === 0x5404) {
          tty.line = [];
          tty.pending = [];
          tty.emptyRead = false;
          tty.quoteNext = false;
        }
        return 0n;
      }
      if (request === 0x540f) { // TIOCGPGRP
        store(c, 4, BigInt(current.processGroup));
        return 0n;
      }
      if (request === 0x5410) { // TIOCSPGRP
        const group = signed32(load(c, 4));
        if (group <= 0) return -22n;
        current.processGroup = group;
        notifyProcessChange();
        return 0n;
      }
      if (request === 0x5413) { // TIOCGWINSZ
        const { cols, rows } = terminalSize();
        store(c, 2, BigInt(rows));
        store(c + 2n, 2, BigInt(cols));
        store(c + 4n, 2, 0n);
        store(c + 6n, 2, 0n);
        return 0n;
      }
      if (request === 0x5414) { // TIOCSWINSZ
        const rows = Number(load(c, 2));
        const cols = Number(load(c + 2n, 2));
        if (cols > 0 && rows > 0) setTerminalSize(cols, rows);
        return 0n;
      }
      if (request === 0x541b) { // FIONREAD
        store(c, 4, BigInt(ttyInputAvailable()));
        return 0n;
      }
      return -25n; // -ENOTTY
    }
    if (nr === 63n) { // uname
      const fields = ['Linux', 'linux-wasm', '6.1.0', '#1 SMP', 'x86_64', '(none)'];
      fields.forEach((field, index) => {
        const bytes = new TextEncoder().encode(field);
        const address = a + BigInt(index * 65);
        for (let i = 0; i < 65; i++)
          store(address + BigInt(i), 1, BigInt(bytes[i] ?? 0));
      });
      return 0n;
    }
    if (nr === 99n) { // sysinfo
      const snapshot = procSnapshot();
      for (let offset = 0; offset < 112; offset += 8) store(a + BigInt(offset), 8, 0n);
      store(a, 8, BigInt(Math.floor(
        Math.max(0, Date.now() - snapshot.bootTime) / 1000)));
      store(a + 32n, 8, BigInt(SYSTEM_MEMORY_TOTAL_BYTES));
      store(a + 40n, 8, BigInt(SYSTEM_MEMORY_FREE_BYTES));
      store(a + 48n, 8, 0n);
      store(a + 56n, 8, BigInt(SYSTEM_MEMORY_BUFFER_BYTES));
      store(a + 64n, 8, 0n);
      store(a + 72n, 8, 0n);
      store(a + 80n, 2, BigInt(Math.min(65535, snapshot.processes.length)));
      store(a + 104n, 4, 1n);
      return 0n;
    }
    if (nr === 35n) { // nanosleep
      const seconds = BigInt.asIntN(64, load(a, 8));
      const nanoseconds = BigInt.asIntN(64, load(a + 8n, 8));
      if (seconds < 0n || nanoseconds < 0n || nanoseconds >= 1000000000n) return -22n;
      const timeout = Number(seconds) * 1000 + Number(nanoseconds) / 1000000;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
      return 0n;
    }
    if (nr === 230n) { // clock_nanosleep(clockid, flags, request, remain)
      const clockid = signed32(a);
      const flags = signed32(b);
      if (clockid < 0 || clockid > 11) return -22n; // -EINVAL
      if ((flags & ~1) !== 0) return -22n; // only TIMER_ABSTIME is valid
      if (c === 0n) return -14n; // -EFAULT
      const seconds = BigInt.asIntN(64, load(c, 8));
      const nanoseconds = BigInt.asIntN(64, load(c + 8n, 8));
      if (seconds < 0n || nanoseconds < 0n || nanoseconds >= 1000000000n) return -22n;
      const targetMs = Number(seconds) * 1000 + Number(nanoseconds) / 1000000;
      const timeout = flags & 1 ? targetMs - Date.now() : targetMs;
      const remaining = get('r10');
      if (timeout > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
      }
      if (remaining !== 0n) {
        store(remaining, 8, 0n);
        store(remaining + 8n, 8, 0n);
      }
      return 0n;
    }
    if (nr === 130n) { // rt_sigsuspend: child exit is the supported wake signal
      if (b !== 8n) return -22n;
      const hasExitedChild = () => [...current.children.values()]
        .some((control) => Atomics.load(new Int32Array(control), 0) === 1);
      if (hasExitedChild()) return -4n; // -EINTR
      const signal = new Int32Array(current.childSignal);
      const observed = Atomics.load(signal, 0);
      if (!hasExitedChild()) {
        Atomics.wait(signal, 0, observed);
      }
      return -4n;
    }
    if (nr === 56n) {
      const flags = Number(BigInt.asUintN(32, a));
      // Go's runtime creates OS threads with CLONE_THREAD. This runtime is
      // single-threaded, so acknowledge the thread creation (notably sysmon)
      // without spawning a separate worker/address space.
      if ((flags & 0x10000) !== 0) {
        const state = vmState();
        return BigInt(1000 + current.pid * 100 + state.nextThreadId++);
      }
      if ((flags & ~0xff) !== 0 || (flags !== 0 && flags !== 17)) return -38n;
      return fork(instructionPc, b);
    }
    if (nr === 57n) return fork(instructionPc);
    if (nr === 58n) return fork(instructionPc, 0n, true); // vfork

    if (nr === 61n) return wait4(a, b, c);
    if (nr === 59n) { // execve; re-execing the initial image reuses its segments
      const path = readCString(a);
      if (path === null) return -36n;
      const executable = pathAt(path);
      if (!executable.node) return BigInt(executable.error ?? -2);
      if (executable.node.type !== 'file' || !(executable.node.mode & 0o111)) return -13n;
      const nextArgv = readStringVector(b);
      const nextEnvironment = readStringVector(c);
      if (!nextArgv || !nextEnvironment) return -14n;
      const imageId = executable.path;
      let bytes = null;
      let precompiledBases = null;
      let load = null;
      if (imageId !== initialImageId) {
        if (!isLazyFile(executable.node)) return -8n; // -ENOEXEC
        const loaded = loadLazyFile(executable.path, executable.node, true);
        if (loaded.error !== undefined) return BigInt(loaded.error);
        bytes = loaded.bytes.slice();
        precompiledBases = loaded.precompiledBases;
        // Dynamic images need their interpreter mapped too, kernel-style;
        // the runner computes the same deterministic plan independently.
        let image = null;
        try {
          image = loadElf(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        } catch {
          return -8n; // -ENOEXEC
        }
        if (image.elfType === 3) {
          let interpImage = null;
          if (image.interp) {
            const interpPath = pathAt(image.interp);
            if (!interpPath.node || interpPath.node.type !== 'file')
              return BigInt(interpPath.error ?? -2);
            const loadedInterp = loadLazyFile(interpPath.path, interpPath.node);
            if (loadedInterp.error !== undefined) return BigInt(loadedInterp.error);
            const interpBytes = loadedInterp.bytes.slice();
            interpImage = loadElf(interpBytes.buffer);
          }
          load = planLoad(image, interpImage);
        }
      }
      for (const fd of [...current.cloexec]) closeFd(fd);
      throw new ExecRequest(nextArgv.length ? nextArgv : [path],
        Object.fromEntries(nextEnvironment.map((entry) => {
          const separator = entry.indexOf('=');
          return separator < 0 ? [entry, ''] : [entry.slice(0, separator), entry.slice(separator + 1)];
        })), imageId, bytes, precompiledBases, load);
    }
    if (nr === 201n) { // time
      const seconds = BigInt(Math.floor(Date.now() / 1000));
      if (a !== 0n) store(a, 8, seconds);
      return seconds;
    }
    if (nr === 96n) { // gettimeofday
      const now = Date.now();
      store(a, 8, BigInt(Math.floor(now / 1000)));
      store(a + 8n, 8, BigInt((now % 1000) * 1000));
      if (b !== 0n) { store(b, 4, 0n); store(b + 4n, 4, 0n); }
      return 0n;
    }
    if (nr === 228n) { // clock_gettime
      const now = Date.now();
      store(b, 8, BigInt(Math.floor(now / 1000)));
      store(b + 8n, 8, BigInt((now % 1000) * 1000000));
      return 0n;
    }
    out(`unimplemented syscall ${nr}\n`);
    return -38n; // -ENOSYS
  }

  function loadImage() {
    resetGuestMemory();
    current.pages = new Map();
    let imageEnd = BRK_START;
    for (const segment of imageSegments as any[]) {
      writeBytes(segment.addr, segment.bytes);
      const segmentEnd = segment.addr + BigInt(segment.memsz ?? segment.bytes.length);
      if (segmentEnd > imageEnd) imageEnd = segmentEnd;
    }
    const brkStart = (imageEnd + 4095n) & ~4095n;
    current.brk = brkStart > BRK_START ? brkStart : BRK_START;
    current.brkStart = current.brk;
    current.brkLimit = current.brk < VM_BRK_LIMIT ? VM_BRK_LIMIT : GUEST_LIMIT_BIG;
    current.mapped = MMAP_START;
    current.vm = newVmState();
  }

  function hostDynamicLoad(path, providedBytes = null) {
    let bytes = providedBytes;
    if (!bytes) {
      const found = pathAt(path);
      if (!found.node || found.node.type !== 'file')
        return { attempted: false, entry: null };
      const loaded = loadLazyFile(found.path, found.node);
      if (loaded.error !== undefined)
        return { attempted: false, entry: null };
      bytes = loaded.bytes;
    }
    try {
      const result = loadDynamicProgram({
        mainPath: path,
        mainBytes: bytes,
        memory: {
          readBytes,
          writeBytes,
          zeroBytes,
          readU64: (address) => {
            const a = BigInt.asUintN(64, address);
            return a < GUEST_LIMIT_BIG ? memoryView.getBigUint64(Number(a), true) : 0n;
          },
          writeU64: (address, value) => {
            const a = BigInt.asUintN(64, address);
            if (a < GUEST_LIMIT_BIG)
              memoryView.setBigUint64(Number(a), BigInt.asUintN(64, value), true);
          },
          writeU32: (address, value) => {
            const a = BigInt.asUintN(64, address);
            if (a < GUEST_LIMIT_BIG)
              memoryView.setUint32(Number(a), value >>> 0, true);
          },
        },
        loadLibrary: (name) => {
          const candidates = name.includes('/') ? [name]
            : [`/lib/${name}`, `/usr/local/lib/${name}`, `/usr/lib/${name}`];
          for (const candidate of candidates) {
            const found = pathAt(candidate);
            if (!found.node || found.node.type !== 'file') continue;
            const loaded = loadLazyFile(found.path, found.node);
            if (loaded.error !== undefined)
              throw new Error(`cannot load ${candidate}: ${loaded.error}`);
            return { path: found.path, bytes: loaded.bytes };
          }
          return null;
        },
        onMapped: (mappedPath, base, fileSize) => {
          processHooks.onMapFile?.(mappedPath, base, 0n, BigInt(fileSize), 5);
        },
        allocate: (size) => {
          const aligned = (size + 4095n) & ~4095n;
          const address = current.mapped;
          if (address + aligned > DYNAMIC_BASE)
            throw new Error('dynamic libraries exceed the guest mapping window');
          current.mapped += aligned;
          return address;
        },
        setThreadPointer: (address) => set('fs', address),
        pid: current.pid,
      });
      if (!result) return { attempted: false, entry: null };
      return { attempted: true, entry: result.entry };
    } catch (error) {
      console.warn(`Host loader fallback for ${path}: ${error instanceof Error ? error.message : error}\n`);
      return { attempted: true, entry: null };
    }
  }

  function initializeStack(entry, args, environment) {
    current.argv = args;
    current.env = environment;
    const sp = STACK_TOP, random = sp + 0x200n;
    const randomBytes = new Uint8Array(16);
    globalThis.crypto?.getRandomValues(randomBytes);
    writeBytes(random, randomBytes);
    let next = sp + 0x400n;
    const encoder = new TextEncoder();
    const argPointers = args.map((arg) => {
      const at = next;
      const encoded = encoder.encode(`${arg}\0`);
      writeBytes(at, encoded);
      next += BigInt(encoded.length);
      return at;
    });
    const envPointers = Object.entries(environment).map(([name, value]) => {
      const at = next;
      const encoded = encoder.encode(`${name}=${value}\0`);
      writeBytes(at, encoded);
      next += BigInt(encoded.length);
      return at;
    });
    const words = [BigInt(args.length), ...argPointers, 0n, ...envPointers, 0n,
      3n, imagePhdr.addr ?? 0n, 4n, 56n, 5n, imagePhdr.count ?? 0n,
      6n, 4096n, 7n, imagePhdr.base ?? 0n, 8n, 0n, 9n, imagePhdr.entry ?? entry,
      11n, 0n, 12n, 0n, 13n, 0n, 14n, 0n,
      23n, 0n, 25n, random, 31n, argPointers[0] ?? 0n, 0n, 0n];
    words.forEach((word, i) => store(sp + 8n * BigInt(i), 8, word));
    set('rsp', sp);
  }

  function executeProcess(startPc, followReturns = false) {
    let pc = startPc;
    try {
      while (true) {
        try {
          dispatch(pc);
          const returnPc = get('rip');
          if (followReturns && returnPc !== 0n && returnPc !== pc) {
            pc = returnPc;
            continue;
          }
          current.exited = true;
          current.exitStatus = Number(get('rax') & 255n);
          return current.exitStatus;
        } catch (error) {
          if (error instanceof Exit) {
            current.exited = true;
            current.exitStatus = error.status;
            return error.status;
          }
          if (!(error instanceof ExecRequest)) throw error;
          if (error.load) {
            imageSegments = error.load.segments;
            imagePhdr = error.load.phdr;
            imageEntry = error.load.entry;
          } else if (error.bytes) {
            const image = loadElf(error.bytes.buffer);
            imageSegments = image.segments;
            imagePhdr = image.phdr;
            imageEntry = image.entry;
          } else {
            imageSegments = segments;
            imagePhdr = phdr;
            imageEntry = initialImageEntry;
          }
          current.imageId = error.imageId;
          if (error.precompiledBases) {
            setPrecompiledBases(error.precompiledBases);
            current.precompiledBases = error.precompiledBases;
          }
          funcs.clear();
          slot = 0;
          loadImage();
          initializeStack(imageEntry, error.argv, error.env);
          let startPc = imageEntry;
          const hostLoaded = hostDynamicLoad(error.imageId, error.bytes ?? null);
          if (hostLoaded.entry !== null) startPc = hostLoaded.entry;
          else if (hostLoaded.attempted) {
            loadImage();
            initializeStack(imageEntry, error.argv, error.env);
          }
          processHooks.onExec?.(applicationName(error.imageId, error.argv), processInfo());
          // A vfork child has now exec'd: its parent may continue.
          signalVforkDone();
          pc = startPc;
        }
      }
    } finally {
      closeProcessPipes();
      signalVforkDone();
    }
  }

  function fork(instructionPc, childStack = 0n, vfork = false) {
    if (!processHooks.fork) return -38n;
    const vforkSignal = vfork ? new SharedArrayBuffer(4) : null;
    const registers = new Uint8Array(memory.buffer, STATE, STATE_SIZE).slice();
    const registerView = new DataView(registers.buffer);
    registerView.setBigUint64(R.rax, 0n, true);
    registerView.setBigUint64(R.rip, instructionPc + 2n, true);
    if (childStack !== 0n) registerView.setBigUint64(R.rsp, childStack, true);
    // The child inherits every descriptor, so count its pipe references
    // before publishing the snapshot.
    const inherited = new Map(current.fds);
    for (const description of inherited.values())
      if (isPipeDescriptor(description)) retainPipe(description);
    const snapshot = {
      process: {
        ...current,
        pid: 0,
        parentPid: current.pid,
        pages: captureGuestPages(),
        signalActions: new Map(current.signalActions),
        fds: inherited,
        cloexec: new Set(current.cloexec ?? []),
        tty: {
          termios: { ...current.tty.termios, cc: [...current.tty.termios.cc] },
          line: [...current.tty.line],
          pending: [...current.tty.pending],
          emptyRead: current.tty.emptyRead,
          quoteNext: current.tty.quoteNext,
        },
        children: new Map(),
        childSignal: new SharedArrayBuffer(4),
        exited: false,
        exitStatus: 0,
      },
      filesystem: filesystem.snapshot(),
      registers,
      startPc: instructionPc + 2n,
    };
    const childStatus = new SharedArrayBuffer(8);
    let pid;
    try {
      pid = processHooks.fork(snapshot, childStatus, current.childSignal, vforkSignal);
    } catch (error) {
      for (const description of inherited.values())
        if (isPipeDescriptor(description)) releasePipe(description);
      throw error;
    }
    if (pid > 0) {
      current.children.set(pid, childStatus);
      if (vforkSignal) {
        // vfork: the parent stays suspended until the child execs or exits.
        const view = new Int32Array(vforkSignal);
        while (Atomics.load(view, 0) === 0) Atomics.wait(view, 0, 0);
      }
    } else {
      for (const description of inherited.values())
        if (isPipeDescriptor(description)) releasePipe(description);
    }
    return BigInt(pid);
  }

  function wait4(pidValue, statusPointer, options) {
    const wanted = signed32(pidValue);
    const candidates = [...current.children]
      .filter(([pid]) => wanted <= 0 || pid === wanted);
    if (candidates.length === 0) return -10n; // -ECHILD
    let child;
    const childSignal = new Int32Array(current.childSignal);
    while (true) {
      const observed = Atomics.load(childSignal, 0);
      child = candidates.find(([, status]) => Atomics.load(new Int32Array(status), 0) === 1);
      if (child) break;
      if (options & 1n) return 0n;
      Atomics.wait(childSignal, 0, observed);
    }
    const [pid, controlBuffer] = child;
    const childControl = new Int32Array(controlBuffer);
    const exitStatus = Atomics.load(childControl, 1);
    if (statusPointer !== 0n)
      store(statusPointer, 4, BigInt((exitStatus & 255) << 8));
    const usagePointer = get('r10');
    if (usagePointer !== 0n)
      for (let offset = 0; offset < 144; offset += 8)
        store(usagePointer + BigInt(offset), 8, 0n);
    current.children.delete(pid);
    return BigInt(pid);
  }

  function deliverSignal(signal) {
    if (signal === 0) return 0n;
    if (current.signalMask & (1n << BigInt(signal - 1))) return 0n;
    const action = current.signalActions.get(BigInt(signal));
    const handler = action ? action[0] : 0n;
    if (handler === 1n) return 0n; // SIG_IGN
    if (handler === 0n) {
      // Default actions: ignore/continue/stop signals that cannot be
      // represented here; terminate for fatal signals.
      if ([17, 18, 19, 20, 21, 22, 23, 28].includes(signal)) return 0n;
      throw new Exit(128 + signal);
    }
    return 0n; // handlers are recorded but not yet invoked
  }

  function fxSaveInstruction(pc) {
    if (pc < 0n || pc >= BigInt(GUEST_LIMIT - 16)) return null;
    const start = Number(pc);
    let i = start;
    let rex = 0;
    while (i < GUEST_LIMIT) {
      const byte = memoryBytes[i];
      if (byte === 0x66 || byte === 0x67 || byte === 0x26 || byte === 0x2e ||
          byte === 0x36 || byte === 0x3e || byte === 0x64 || byte === 0x65 ||
          byte === 0xf0 || byte === 0xf2 || byte === 0xf3) {
        i++;
        continue;
      }
      if ((byte & 0xf0) === 0x40) {
        rex = byte;
        i++;
        continue;
      }
      break;
    }
    if (memoryBytes[i] !== 0x0f || memoryBytes[i + 1] !== 0xae) return null;
    const modrm = memoryBytes[i + 2];
    const mod = modrm >> 6;
    const op = (modrm >> 3) & 7;
    const rm = modrm & 7;
    if (mod === 3) return { op, address: null };
    let at = i + 3;
    let baseReg = -1;
    let indexReg = -1;
    let scale = 1;
    let ripRelative = false;
    let dispKind = 0;
    const rexB = rex & 1;
    const rexX = (rex >> 1) & 1;
    if (rm === 4) {
      const sib = memoryBytes[at++];
      scale = 1 << (sib >> 6);
      const indexField = (sib >> 3) & 7;
      const baseField = sib & 7;
      if (!(indexField === 4 && rexX === 0)) indexReg = indexField + (rexX ? 8 : 0);
      if (mod === 0 && baseField === 5) {
        dispKind = 4;
      } else {
        baseReg = baseField + (rexB ? 8 : 0);
      }
    } else if (mod === 0 && rm === 5) {
      ripRelative = true;
      dispKind = 4;
    } else {
      baseReg = rm + (rexB ? 8 : 0);
    }
    if (mod === 1) dispKind = 1;
    else if (mod === 2) dispKind = 4;
    let displacement = 0;
    if (dispKind === 1) {
      displacement = memoryView.getInt8(at);
      at += 1;
    } else if (dispKind === 4) {
      displacement = memoryView.getInt32(at, true);
      at += 4;
    }
    const gpr = (index) => memoryView.getBigUint64(
      STATE + X86_GPR_OFFSETS[index], true);
    let address;
    if (ripRelative) {
      address = BigInt.asUintN(64, pc + BigInt(at - start) + BigInt(displacement));
    } else {
      let value = 0n;
      if (baseReg >= 0) value += gpr(baseReg);
      if (indexReg >= 0) value += gpr(indexReg) * BigInt(scale);
      address = BigInt.asUintN(64, value + BigInt(displacement));
    }
    return { op, address };
  }

  function fxSaveToGuest(address) {
    if (address > BigInt(GUEST_LIMIT - 512)) return;
    const buffer = new Uint8Array(512);
    buffer.set(memoryBytes.subarray(STATE_FPU, STATE_FPU + 32), 0);
    for (let i = 0; i < 8; i++) {
      const entry = STATE_X87_STACK + i * 16 + 6;
      buffer.set(memoryBytes.subarray(entry, entry + 10), 32 + i * 16);
    }
    for (let i = 0; i < 16; i++) {
      const entry = STATE_XMM + i * 64;
      buffer.set(memoryBytes.subarray(entry, entry + 16), 160 + i * 16);
    }
    writeBytes(address, buffer);
  }

  function fxRestoreFromGuest(address) {
    if (address > BigInt(GUEST_LIMIT - 512)) return;
    const buffer = readBytes(address, 512);
    memoryBytes.set(buffer.subarray(0, 32), STATE_FPU);
    for (let i = 0; i < 8; i++) {
      const entry = STATE_X87_STACK + i * 16 + 6;
      memoryBytes.set(buffer.subarray(32 + i * 16, 32 + i * 16 + 10), entry);
    }
    for (let i = 0; i < 16; i++) {
      const entry = STATE_XMM + i * 64;
      memoryBytes.set(buffer.subarray(160 + i * 16, 160 + i * 16 + 16), entry);
    }
  }

  let pendingJump = null;
  let suppressRemillError = false;
  let selfTarget = null;

  function dispatch(pc) {
    let target = BigInt.asUintN(64, pc);
    while (true) {
      pendingJump = null;
      let f = funcs.get(target);
      if (!f) {
        const base = precompiledBases.get(target) ?? allocateBase();
        ensureMemory(base + SLOT);
        const translation = translate(target, base, current.imageId);
        const wasmBytes = translation instanceof Uint8Array ? translation : translation.bytes;
        const linkAddress = translation instanceof Uint8Array ? null : translation.linkAddress;
        const module = new WebAssembly.Module(wasmBytes);
        const moduleBias = linkAddress === null ? 0n : target - linkAddress;
        const env = { memory };
        const previousSelfTarget = selfTarget;
        selfTarget = target;
        try {
          for (const imp of WebAssembly.Module.imports(module))
            if (imp.kind === 'function') env[imp.name] = resolve(imp.name, moduleBias);
        } finally {
          selfTarget = previousSelfTarget;
        }
        f = new WebAssembly.Instance(module, { env }).exports.__lifted_entry;
        funcs.set(target, f);
      }
      f(STATE, target, 0);
      if (pendingJump === null) return;
      target = pendingJump;
    }
  }

  function resolve(name, bias = 0n) {
    let m;
    if (name === '__lifted_self') {
      const target = selfTarget;
      return () => (dispatch(target), 0);
    }
    if ((m = name.match(/^sub_([0-9a-f]+)$/))) {
      const target = BigInt(`0x${m[1]}`) + bias;
      return () => (dispatch(target), 0);
    }
    if ((m = name.match(/^__remill_read_memory_(f?)(\d+)$/))) {
      const [, float, bits] = m;
      if (float && bits === '80') {
        return (_, a, result) => {
          new Uint8Array(memory.buffer, Number(result), 10).set(readBytes(a, 10));
        };
      }
      if (float) {
        return (_, a) => {
          if (a < 0n || a >= GUEST_LIMIT_BIG) return 0;
          const offset = Number(a);
          return bits === '32' ? memoryView.getFloat32(offset, true)
            : memoryView.getFloat64(offset, true);
        };
      }
      if (bits === '64') {
        return (_, a) => a >= 0n && a < GUEST_LIMIT_BIG
          ? memoryView.getBigUint64(Number(a), true) : 0n;
      }
      if (bits === '32') {
        return (_, a) => a >= 0n && a < GUEST_LIMIT_BIG
          ? memoryView.getUint32(Number(a), true) : 0;
      }
      if (bits === '16') {
        return (_, a) => a >= 0n && a < GUEST_LIMIT_BIG
          ? memoryView.getUint16(Number(a), true) : 0;
      }
      return (_, a) => a >= 0n && a < GUEST_LIMIT_BIG
        ? memoryView.getUint8(Number(a)) : 0;
    }
    if ((m = name.match(/^__remill_write_memory_(f?)(\d+)$/))) {
      const [, float, bits] = m;
      if (float && bits === '80') {
        return (mem, a, v) => {
          writeBytes(a, new Uint8Array(memory.buffer, Number(v), 10));
          return mem;
        };
      }
      if (float) {
        return (mem, a, v) => {
          if (a < 0n || a >= GUEST_LIMIT_BIG) return mem;
          const offset = Number(a);
          if (bits === '32') memoryView.setFloat32(offset, Number(v), true);
          else memoryView.setFloat64(offset, Number(v), true);
          return mem;
        };
      }
      if (bits === '64') {
        return (mem, a, v) => {
          if (a >= 0n && a < GUEST_LIMIT_BIG)
            memoryView.setBigUint64(Number(a),
              BigInt.asUintN(64, typeof v === 'bigint' ? v : BigInt(v)), true);
          return mem;
        };
      }
      if (bits === '32') {
        return (mem, a, v) => {
          if (a >= 0n && a < GUEST_LIMIT_BIG)
            memoryView.setUint32(Number(a), Number(v) >>> 0, true);
          return mem;
        };
      }
      if (bits === '16') {
        return (mem, a, v) => {
          if (a >= 0n && a < GUEST_LIMIT_BIG)
            memoryView.setUint16(Number(a), Number(v) & 0xffff, true);
          return mem;
        };
      }
      return (mem, a, v) => {
        if (a >= 0n && a < GUEST_LIMIT_BIG)
          memoryView.setUint8(Number(a), Number(v) & 0xff);
        return mem;
      };
    }
    if (name === '__remill_jump' || name === '__remill_missing_block')
      return (_, pc, mem) => {
        pendingJump = BigInt.asUintN(64, pc);
        return mem;
      };
    if (name === '__remill_function_call')
      return (_, pc, mem) => (dispatch(pc), mem);
    if (name === '__remill_function_return') return (_, pc, mem) => mem;
    if ((m = name.match(/^__remill_compare_exchange_memory_(8|16|32|64)$/))) {
      const bytes = Number(m[1]) / 8;
      // `ptr` points at the expected value, in wasm memory.
      return (mem, a, ptr, desired) => {
        const view = new Uint8Array(memory.buffer, ptr, bytes);
        const old = load(a, bytes);
        let expected = 0n;
        for (let i = bytes - 1; i >= 0; i--) expected = (expected << 8n) | BigInt(view[i]);
        if (old === expected) store(a, bytes, BigInt(desired));
        else for (let i = 0; i < bytes; i++) view[i] = Number((old >> BigInt(8 * i)) & 255n);
        return mem;
      };
    }
    if (name === '__remill_sync_hyper_call') return (_, mem, kind) => {
      const call = Number(kind);
      if (call === 0x101) { // FXSAVE / FXRSTOR (emitted before __remill_error)
        const instruction = fxSaveInstruction(get('rip'));
        if (instruction && instruction.address !== null &&
            (instruction.op === 0 || instruction.op === 1)) {
          if (instruction.op === 0) fxSaveToGuest(instruction.address);
          else fxRestoreFromGuest(instruction.address);
          suppressRemillError = true;
        }
        return mem;
      }
      if (call === 0x102) { // CPUID
        const leaf = Number(get('rax') & 0xffffffffn);
        const subleaf = Number(get('rcx') & 0xffffffffn);
        let eax = 0, ebx = 0, ecx = 0, edx = 0;
        if (leaf === 0) {
          eax = 0x0d; // max basic leaf
          ebx = 0x756e6547; // "Genu"
          edx = 0x49656e69; // "ineI"
          ecx = 0x6c65746e; // "ntel"
        } else if (leaf === 1) {
          eax = 0x000906e9;
          ebx = 0x00100800;
          ecx = 0; // no optional SIMD features advertised
          edx = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) |
            (1 << 6) | (1 << 7) | (1 << 8) | (1 << 9) | (1 << 11) |
            (1 << 12) | (1 << 13) | (1 << 14) | (1 << 15) | (1 << 16) |
            (1 << 17) | (1 << 19) | (1 << 23) | (1 << 24) | (1 << 25) |
            (1 << 26) | (1 << 27);
        } else if (leaf === 0x80000000) {
          eax = 0x80000008;
        } else if (leaf === 0x80000001) {
          edx = (1 << 11) | (1 << 20) | (1 << 29); // SYSCALL, NX, LM
        } else if (leaf === 0x80000008) {
          eax = 0x00003030;
        } else if (leaf === 7 && subleaf === 0) {
          // No AVX2/BMI/etc. advertised; baseline SSE2 only.
        }
        set('rax', BigInt(eax));
        set('rbx', BigInt(ebx));
        set('rcx', BigInt(ecx));
        set('rdx', BigInt(edx));
      } else if (call === 0x103 || call === 0x104) { // RDTSC / RDTSCP
        const tsc = BigInt(Date.now()) * 1000000n;
        set('rax', tsc & 0xffffffffn);
        set('rdx', (tsc >> 32n) & 0xffffffffn);
        if (call === 0x104) set('rcx', 0n);
      } else if (call === 0x105) { // XGETBV
        const selector = Number(get('rcx') & 0xffffffffn);
        set('rax', selector === 0 ? 1n : 0n); // x87 state enabled
        set('rdx', 0n);
      }
      return mem;
    };
    if (name === '__remill_async_hyper_call')
      return (_, pc, mem) => {
        set('rax', syscall(pc));
        set('rip', pc + 2n); // resume after `syscall`
        return mem;
      };
    if (name === '__remill_fpu_exception_clear') return () => {};
    if (name === '__remill_fpu_exception_test') return () => 0;
    if (name === '__remill_fpu_get_rounding') return () => 0;
    if (name === '__remill_fpu_set_rounding') return () => {};
    const math = {
      acos: Math.acos, asin: Math.asin, atan: Math.atan, atan2: Math.atan2,
      ceil: Math.ceil, cos: Math.cos, exp: Math.exp, fabs: Math.abs,
      floor: Math.floor, fmod: (x, y) => x % y, ldexp, log: Math.log,
      log10: Math.log10, pow: Math.pow, sin: Math.sin, sqrt: Math.sqrt,
      tan: Math.tan, trunc: Math.trunc,
    };
    if (Object.prototype.hasOwnProperty.call(math, name)) return math[name];
    const mathName = name.endsWith('f') || name.endsWith('l') ? name.slice(0, -1) : name;
    if (Object.prototype.hasOwnProperty.call(math, mathName)) return math[mathName];
    if (/^__remill_(flag_computation|compare)_/.test(name)) return (v) => v;
    if (name === '__remill_undefined_64') return () => 0n;
    if (/^__remill_undefined_/.test(name)) return () => 0;
    if (name === '__remill_error') return (_, pc, mem) => {
      if (suppressRemillError) {
        suppressRemillError = false;
        pendingJump = BigInt.asUintN(64, pc);
        return mem;
      }
      throw new Error(`unsupported: __remill_error (${pc?.toString(16)})`);
    };
    if (/^__remill_(barrier|atomic)_/.test(name)) return (mem) => mem;
    return (s, pc) => { throw new Error(`unsupported: ${name} (${pc?.toString(16)})`); };
  }

  return {
    run(entry, snapshot = null) {
      initialImageEntry = entry;
      imageEntry = entry;
      imageSegments = segments;
      imagePhdr = phdr;
      if (snapshot) {
        restoreGuestPages(snapshot.process.pages);
        current = { ...snapshot.process, pages: new Map() };
        current.cloexec ??= new Set();
        filesystem.restore(snapshot.filesystem);
        new Uint8Array(memory.buffer, STATE, STATE_SIZE).set(snapshot.registers);
        processHooks.onExec?.(applicationName(current.imageId, current.argv), processInfo());
        return executeProcess(snapshot.startPc, true);
      }
      loadImage();
      initializeStack(entry, argv, env);
      let startEntry = entry;
      const hostLoaded = hostDynamicLoad(initialImageId);
      if (hostLoaded.entry !== null) startEntry = hostLoaded.entry;
      else if (hostLoaded.attempted) {
        loadImage();
        initializeStack(entry, argv, env);
      }
      processHooks.onExec?.(applicationName(current.imageId, current.argv), processInfo());
      return executeProcess(startEntry);
    },
  };
}
