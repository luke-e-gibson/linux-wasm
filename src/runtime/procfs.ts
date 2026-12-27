/**
 * Dynamic procfs backed by the runner's shared process table.
 *
 * The guest's VirtualFilesystem remains the persistent root filesystem; paths
 * below /proc are resolved and rendered through this overlay so every worker
 * sees all live processes.
 */
import { normalizePath, type FilesystemNode } from './filesystem.ts';
import type { ProcessRecord, ProcessSnapshot } from './process-table.ts';

export const SYSTEM_MEMORY_TOTAL_BYTES = 512 << 20;
export const SYSTEM_MEMORY_FREE_BYTES = 256 << 20;
export const SYSTEM_MEMORY_BUFFER_BYTES = 8 << 20;

const HZ = 100;
const PAGE_SIZE = 4096;
const encoder = new TextEncoder();

export function isProcPath(path: string): boolean {
  return path === '/proc' || path.startsWith('/proc/');
}

function timestamps() {
  const milliseconds = Date.now();
  const seconds = Math.floor(milliseconds / 1000);
  const nanoseconds = (milliseconds - seconds * 1000) * 1000000;
  return {
    atimeSec: seconds, atimeNsec: nanoseconds,
    mtimeSec: seconds, mtimeNsec: nanoseconds,
    ctimeSec: seconds, ctimeNsec: nanoseconds,
  };
}

/** Stable synthetic inode for a proc path. */
function procInode(path: string): number {
  let hash = 2166136261;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 0x40000000 + ((hash >>> 0) & 0x0fffffff);
}

function directoryNode(path: string): FilesystemNode {
  return {
    ino: procInode(path), type: 'directory', mode: 0o40555,
    data: null, ...timestamps(),
  };
}

function fileNode(path: string, content: string | Uint8Array,
  mode = 0o100444): FilesystemNode {
  const data = typeof content === 'string' ? encoder.encode(content) : content;
  return {
    ino: procInode(path), type: 'file', mode, data,
    lazyURL: null, disk: null, size: data.length, loaded: true,
    readonly: true, ...timestamps(),
  };
}

function symlinkNode(path: string, target: string): FilesystemNode {
  return {
    ino: procInode(path), type: 'symlink', mode: 0o120777,
    target, data: encoder.encode(target), ...timestamps(),
  };
}

function procPathFor(pid: number, tail: string[]): string {
  return tail.length ? `/proc/${pid}/${tail.join('/')}` : `/proc/${pid}`;
}

const ROOT_FILES = [
  'cmdline', 'cpuinfo', 'devices', 'diskstats', 'filesystems', 'interrupts',
  'loadavg', 'meminfo', 'mounts', 'partitions', 'stat', 'swaps', 'uptime',
  'version',
];

const PROCESS_FILES = [
  'cmdline', 'comm', 'environ', 'exe', 'limits', 'maps', 'smaps', 'stat',
  'statm', 'status', 'cwd', 'root',
];

const PROCESS_DIRECTORIES = ['fd', 'fdinfo', 'task'];

function cmdlineBytes(process: ProcessRecord): Uint8Array {
  const argv = process.argv.length ? process.argv : [process.comm];
  const encoded = argv.map((arg) => encoder.encode(arg));
  let length = 0;
  for (const part of encoded) length += part.length + 1;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of encoded) {
    result.set(part, offset);
    offset += part.length;
    result[offset++] = 0;
  }
  return result;
}

function processState(process: ProcessRecord, selfPid: number): string {
  return process.pid === selfPid ? 'R' : 'S';
}

function processStat(process: ProcessRecord, selfPid: number): string {
  const fields = new Array(52).fill('0');
  fields[0] = String(process.pid);
  fields[1] = `(${process.comm})`;
  fields[2] = processState(process, selfPid);
  fields[3] = String(process.ppid);
  fields[4] = String(process.pgid);
  fields[5] = String(process.sid);
  fields[6] = String(process.tty);
  fields[7] = String(process.tpgid);
  fields[8] = '4194304';
  fields[13] = String(process.utime);
  fields[14] = String(process.stime);
  fields[17] = '20';
  fields[18] = String(process.nice);
  fields[19] = String(process.numThreads);
  fields[21] = String(process.startTime);
  fields[22] = String(process.vsize);
  fields[23] = String(process.rss);
  fields[24] = '18446744073709551615';
  fields[37] = '17';
  fields[51] = String(process.exitCode);
  return `${fields.join(' ')}\n`;
}

function processStatm(process: ProcessRecord): string {
  const pages = Math.max(1, Math.ceil(process.vsize / PAGE_SIZE));
  return `${pages} ${process.rss} 0 0 0 0 0\n`;
}

function processStatus(process: ProcessRecord, selfPid: number): string {
  const state = processState(process, selfPid);
  const stateText = state === 'R' ? 'running' : 'sleeping';
  const vmSizeKb = Math.round(process.vsize / 1024);
  const vmRssKb = Math.trunc(process.rss * PAGE_SIZE / 1024);
  return [
    `Name:\t${process.comm}`,
    `Umask:\t0022`,
    `State:\t${state} (${stateText})`,
    `Tgid:\t${process.pid}`,
    `Ngid:\t0`,
    `Pid:\t${process.pid}`,
    `PPid:\t${process.ppid}`,
    `TracerPid:\t0`,
    `Uid:\t${process.uid}\t${process.uid}\t${process.uid}\t${process.uid}`,
    `Gid:\t${process.gid}\t${process.gid}\t${process.gid}\t${process.gid}`,
    `FDSize:\t64`,
    `Groups:\t0`,
    `VmSize:\t${vmSizeKb} kB`,
    `VmRSS:\t${vmRssKb} kB`,
    `Threads:\t${process.numThreads}`,
    '',
  ].join('\n');
}

function meminfo(): string {
  const kb = (bytes: number) => Math.round(bytes / 1024);
  const lines: Array<[string, number]> = [
    ['MemTotal', kb(SYSTEM_MEMORY_TOTAL_BYTES)],
    ['MemFree', kb(SYSTEM_MEMORY_FREE_BYTES)],
    ['MemAvailable', kb(SYSTEM_MEMORY_FREE_BYTES + (128 << 20))],
    ['Buffers', kb(SYSTEM_MEMORY_BUFFER_BYTES)],
    ['Cached', 32768],
    ['SwapCached', 0],
    ['Active', 131072],
    ['Inactive', 65536],
    ['SwapTotal', 0],
    ['SwapFree', 0],
    ['Dirty', 0],
    ['Writeback', 0],
    ['AnonPages', 196608],
    ['Mapped', 32768],
    ['Shmem', 0],
    ['MemShared', 0],
    ['Slab', 16384],
    ['SReclaimable', 16384],
    ['SUnreclaim', 0],
  ];
  return lines.map(([name, value]) => `${name}: ${String(value).padStart(8)} kB\n`).join('');
}

function uptimeSeconds(snapshot: ProcessSnapshot): number {
  return Math.max(0, (Date.now() - snapshot.bootTime) / 1000);
}

function statFile(snapshot: ProcessSnapshot): string {
  const elapsed = uptimeSeconds(snapshot);
  const total = Math.max(1, Math.floor(elapsed * HZ));
  const user = Math.floor(total * 0.01);
  const nice = 0;
  const system = Math.floor(total * 0.02);
  const idle = Math.max(0, total - user - nice - system);
  const cpu = `cpu  ${user} ${nice} ${system} ${idle} 0 0 0 0 0 0`;
  const cpu0 = `cpu0 ${user} ${nice} ${system} ${idle} 0 0 0 0 0 0`;
  const bootSeconds = Math.floor(snapshot.bootTime / 1000);
  const processes = snapshot.processes.length;
  const running = processes ? 1 : 0;
  return [
    cpu,
    cpu0,
    'intr 0',
    'ctxt 0',
    `btime ${bootSeconds}`,
    `processes ${processes}`,
    `procs_running ${running}`,
    'procs_blocked 0',
    'softirq 0 0 0 0 0 0 0 0 0 0 0',
    '',
  ].join('\n');
}

function loadavg(snapshot: ProcessSnapshot): string {
  const processes = snapshot.processes.length;
  const lastPid = snapshot.processes.reduce((max, process) => Math.max(max, process.pid), 0);
  return `0.00 0.00 0.00 ${processes}/${processes} ${lastPid}\n`;
}

function rootFileContent(snapshot: ProcessSnapshot, name: string): string | null {
  switch (name) {
    case 'cmdline':
      return 'BOOT_IMAGE=/boot/vmlinuz root=/dev/ram0\n';
    case 'cpuinfo':
      return [
        'processor\t: 0',
        'vendor_id\t: GenuineIntel',
        'cpu family\t: 6',
        'model\t\t: 63',
        'model name\t: linux-wasm virtual CPU',
        'stepping\t: 0',
        'cpu MHz\t\t: 1000.000',
        'cache size\t: 512 KB',
        'physical id\t: 0',
        'siblings\t: 1',
        'core id\t\t: 0',
        'cpu cores\t: 1',
        'flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 syscall nx lm constant_tsc',
        '',
      ].join('\n');
    case 'devices':
      return 'Character devices:\n  1 mem\n  1, 3 null\n  1, 5 zero\n  5, 0 tty\n  5, 1 console\n';
    case 'diskstats':
      return '';
    case 'filesystems':
      return '\tnodev rootfs\n\text2\n\text3\n\text4\n\tfat\n\tvfat\n\tmsdos\n\tproc\n\tsysfs\n\ttmpfs\n\tdevtmpfs\n\tdevpts\n\tramfs\n';
    case 'interrupts':
      return '           CPU0       \n          0:          0   IO-APIC   2-edge      timer\n';
    case 'loadavg':
      return loadavg(snapshot);
    case 'meminfo':
      return meminfo();
    case 'mounts':
      return [
        'rootfs / rootfs rw 0 0',
        'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0',
        'sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0',
        'devpts /dev/pts devpts rw,nosuid,noexec,relatime 0 0',
        'tmpfs /tmp tmpfs rw,nosuid,nodev,relatime 0 0',
        '',
      ].join('\n');
    case 'partitions':
      return '';
    case 'stat':
      return statFile(snapshot);
    case 'swaps':
      return 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n';
    case 'uptime': {
      const elapsed = uptimeSeconds(snapshot);
      return `${elapsed.toFixed(2)} ${elapsed.toFixed(2)}\n`;
    }
    case 'version':
      return 'Linux version 6.1.0 (linux-wasm) #1 SMP x86_64\n';
    default:
      return null;
  }
}

export class ProcFilesystem {
  private readonly snapshot: () => ProcessSnapshot;
  private readonly selfPid: () => number;

  constructor(snapshot: () => ProcessSnapshot, selfPid: () => number) {
    this.snapshot = snapshot;
    this.selfPid = selfPid;
  }

  resolve(inputPath: string, followFinal = true): { path: string; node: FilesystemNode } | null {
    let path = normalizePath(inputPath);
    if (!isProcPath(path)) return null;
    if (path === '/proc') {
      return { path, node: directoryNode(path) };
    }
    const selfPid = this.selfPid();
    let parts = path.split('/').filter(Boolean);
    if (!followFinal && parts.length === 2 &&
        (parts[1] === 'self' || parts[1] === 'thread-self')) {
      const target = parts[1] === 'self' ? String(selfPid) : `task/${selfPid}`;
      return { path, node: symlinkNode(path, target) };
    }
    if (parts[1] === 'self') {
      parts = ['proc', String(selfPid), ...parts.slice(2)];
    } else if (parts[1] === 'thread-self') {
      parts = ['proc', String(selfPid), 'task', String(selfPid), ...parts.slice(2)];
    }
    path = `/${parts.join('/')}`;
    const snapshot = this.snapshot();
    if (parts.length === 1) {
      return { path: '/proc', node: directoryNode('/proc') };
    }
    if (!/^\d+$/.test(parts[1])) {
      if (parts.length !== 2) return null;
      const content = rootFileContent(snapshot, parts[1]);
      if (content === null) return null;
      return { path, node: fileNode(path, content) };
    }
    const pid = Number(parts[1]);
    const process = snapshot.processes.find((candidate) => candidate.pid === pid);
    if (!process) return null;
    if (parts.length === 2) {
      return { path, node: directoryNode(path) };
    }
    let tail = parts.slice(2);
    if (tail[0] === 'task') {
      if (tail.length === 1) return { path, node: directoryNode(path) };
      if (tail[1] !== String(pid)) return null;
      if (tail.length === 2) return { path, node: directoryNode(path) };
      tail = tail.slice(3);
      if (tail.length === 0) return { path, node: directoryNode(path) };
    }
    const name = tail[0];
    if (tail.length !== 1) {
      if (PROCESS_DIRECTORIES.includes(name) && tail.length === 2) {
        if (name === 'task') {
          if (tail[1] !== String(pid)) return null;
          return { path, node: directoryNode(path) };
        }
        if (name === 'fd') {
          const fd = Number(tail[1]);
          if (!Number.isInteger(fd) || fd < 0) return null;
          const target = fd === 0 ? '/dev/null' : fd === 1 || fd === 2 ? '/dev/null' : null;
          if (!target) return null;
          return { path, node: symlinkNode(path, target) };
        }
        return { path, node: directoryNode(path) };
      }
      if (name === 'task' && tail.length === 3 && tail[1] === String(pid)) {
        return this.resolveProcessFile(process, pid, tail[2], path, selfPid);
      }
      return null;
    }
    if (PROCESS_DIRECTORIES.includes(name)) {
      return { path, node: directoryNode(path) };
    }
    return this.resolveProcessFile(process, pid, name, path, selfPid);
  }

  private resolveProcessFile(process: ProcessRecord, pid: number, name: string,
    path: string, selfPid: number): { path: string; node: FilesystemNode } | null {
    switch (name) {
      case 'cmdline':
        return { path, node: fileNode(path, cmdlineBytes(process)) };
      case 'comm':
        return { path, node: fileNode(path, `${process.comm}\n`) };
      case 'environ':
        return { path, node: fileNode(path, new Uint8Array()) };
      case 'exe':
        return { path, node: symlinkNode(path, process.imageId || '/') };
      case 'cwd':
        return { path, node: symlinkNode(path, process.cwd || '/') };
      case 'root':
        return { path, node: symlinkNode(path, '/') };
      case 'limits':
        return { path, node: fileNode(path, 'Limit                     Soft Limit           Hard Limit           Units\n') };
      case 'maps':
      case 'smaps':
      case 'io':
        return { path, node: fileNode(path, '') };
      case 'stat':
        return { path, node: fileNode(path, processStat(process, selfPid)) };
      case 'statm':
        return { path, node: fileNode(path, processStatm(process)) };
      case 'status':
        return { path, node: fileNode(path, processStatus(process, selfPid)) };
      default:
        return null;
    }
  }

  children(inputPath: string): Array<{ name: string; node: FilesystemNode }> {
    const path = normalizePath(inputPath);
    if (!isProcPath(path)) return [];
    const snapshot = this.snapshot();
    const selfPid = this.selfPid();
    if (path === '/proc') {
      const entries: Array<{ name: string; node: FilesystemNode }> = [];
      const processes = [...snapshot.processes].sort((a, b) => a.pid - b.pid);
      for (const process of processes) {
        const childPath = `/proc/${process.pid}`;
        entries.push({ name: String(process.pid), node: directoryNode(childPath) });
      }
      for (const name of ROOT_FILES) {
        const childPath = `/proc/${name}`;
        const resolved = this.resolve(childPath);
        if (resolved) entries.push({ name, node: resolved.node });
      }
      entries.push({ name: 'self', node: symlinkNode('/proc/self', String(selfPid)) });
      entries.push({
        name: 'thread-self',
        node: symlinkNode('/proc/thread-self', `task/${selfPid}`),
      });
      return entries;
    }
    let parts = path.split('/').filter(Boolean);
    if (parts[1] === 'self') {
      parts = ['proc', String(selfPid), ...parts.slice(2)];
    } else if (parts[1] === 'thread-self') {
      parts = ['proc', String(selfPid), 'task', String(selfPid), ...parts.slice(2)];
    }
    if (!/^\d+$/.test(parts[1] ?? '')) return [];
    const pid = Number(parts[1]);
    const process = snapshot.processes.find((candidate) => candidate.pid === pid);
    if (!process) return [];
    if (parts.length === 2) {
      const entries: Array<{ name: string; node: FilesystemNode }> = [];
      for (const name of PROCESS_FILES) {
        const childPath = `/proc/${pid}/${name}`;
        const resolved = this.resolveProcessFile(process, pid, name, childPath, selfPid);
        if (resolved) entries.push({ name, node: resolved.node });
      }
      for (const name of PROCESS_DIRECTORIES) {
        const childPath = `/proc/${pid}/${name}`;
        entries.push({ name, node: directoryNode(childPath) });
      }
      return entries;
    }
    const base = `/proc/${pid}/${parts.slice(2).join('/')}`;
    if (parts.length === 4 && parts[2] === 'task' && parts[3] === String(pid)) {
      return this.children(`/proc/${pid}`);
    }
    if (parts.length === 3 && parts[2] === 'fd') {
      return [{
        name: '0',
        node: symlinkNode(`${base}/0`, '/dev/null'),
      }];
    }
    if (parts.length === 3 && parts[2] === 'fdinfo') return [];
    if (parts.length === 3 && parts[2] === 'task') {
      return [{ name: String(pid), node: directoryNode(`${base}/${pid}`) }];
    }
    return [];
  }
}

export function procPathNode(pid: number, tail: string[] = []): string {
  return procPathFor(pid, tail);
}
