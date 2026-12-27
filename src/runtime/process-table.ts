/**
 * Shared process table for the guest's dynamic /proc filesystem.
 *
 * The runner is the only writer: it publishes one JSON snapshot into a
 * SharedArrayBuffer using a seqlock. Every guest worker reads the most recent
 * snapshot, so `ps`, `top`, and `/proc` see processes living in other workers.
 */

export const PROCESS_TABLE_CAPACITY = 1 << 20;
const PROCESS_TABLE_HEADER_SIZE = 16;
const MAX_ARGV_BYTES = 4096;
const MAX_COMM_LENGTH = 15;
const DEFAULT_VSIZE = 4 * 1024 * 1024;
const DEFAULT_RSS_PAGES = 1024;

export type ProcessRecord = {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
  tty: number;
  tpgid: number;
  comm: string;
  argv: string[];
  imageId: string;
  cwd: string;
  uid: number;
  gid: number;
  nice: number;
  startTime: number; // clock ticks (100 Hz) since boot
  utime: number;
  stime: number;
  vsize: number; // bytes
  rss: number; // resident pages
  numThreads: number;
  exitCode: number;
};

export type ProcessSnapshot = {
  bootTime: number; // epoch milliseconds
  processes: ProcessRecord[];
};

export type ProcessRecordInput = Partial<ProcessRecord> & { pid: number };

export function processComm(imageId: string, argv?: string[]): string {
  const fromArgv = argv?.[0]?.split('/').filter(Boolean).pop();
  const fromImage = imageId?.split('/').filter(Boolean).pop();
  const name = fromArgv || fromImage || 'program';
  return name.slice(0, MAX_COMM_LENGTH);
}

function normalizeArgv(argv: string[] | undefined): string[] {
  if (!Array.isArray(argv)) return [];
  const result: string[] = [];
  let remaining = MAX_ARGV_BYTES;
  for (const raw of argv) {
    if (remaining <= 0) break;
    const value = String(raw ?? '');
    if (value.length > remaining) {
      result.push(value.slice(0, remaining));
      break;
    }
    result.push(value);
    remaining -= value.length + 1;
  }
  return result;
}

export class ProcessTableWriter {
  readonly bootTime: number;
  private readonly control: Int32Array;
  private readonly payload: Uint8Array;
  private readonly encoder = new TextEncoder();
  private readonly processes = new Map<number, ProcessRecord>();

  constructor(buffer: SharedArrayBuffer, bootTime = Date.now()) {
    this.bootTime = bootTime;
    this.control = new Int32Array(buffer, 0, 4);
    this.payload = new Uint8Array(buffer, PROCESS_TABLE_HEADER_SIZE);
  }

  upsert(input: ProcessRecordInput) {
    const pid = Number(input.pid);
    if (!Number.isInteger(pid) || pid <= 0) return;
    const existing = this.processes.get(pid);
    const argv = input.argv !== undefined
      ? normalizeArgv(input.argv)
      : existing?.argv ?? [];
    const imageId = input.imageId !== undefined
      ? String(input.imageId)
      : existing?.imageId ?? '';
    const comm = input.comm !== undefined
      ? String(input.comm).slice(0, MAX_COMM_LENGTH)
      : existing?.comm ?? processComm(imageId, argv);
    const nowTicks = Math.max(0, Math.floor((Date.now() - this.bootTime) / 10));
    const pgid = input.pgid ?? existing?.pgid ?? pid;
    const record: ProcessRecord = {
      pid,
      ppid: input.ppid ?? existing?.ppid ?? 0,
      pgid,
      sid: input.sid ?? existing?.sid ?? pgid,
      tty: input.tty ?? existing?.tty ?? 0,
      tpgid: input.tpgid ?? existing?.tpgid ?? -1,
      comm,
      argv,
      imageId,
      cwd: input.cwd ?? existing?.cwd ?? '/',
      uid: input.uid ?? existing?.uid ?? 0,
      gid: input.gid ?? existing?.gid ?? 0,
      nice: input.nice ?? existing?.nice ?? 0,
      startTime: input.startTime ?? existing?.startTime ?? nowTicks,
      utime: input.utime ?? existing?.utime ?? 0,
      stime: input.stime ?? existing?.stime ?? 0,
      vsize: input.vsize ?? existing?.vsize ?? DEFAULT_VSIZE,
      rss: input.rss ?? existing?.rss ?? DEFAULT_RSS_PAGES,
      numThreads: input.numThreads ?? existing?.numThreads ?? 1,
      exitCode: input.exitCode ?? existing?.exitCode ?? 0,
    };
    this.processes.set(pid, record);
    this.publish();
  }

  update(pid: number, patch: Partial<ProcessRecord>) {
    if (!this.processes.has(pid)) return;
    this.upsert({ ...patch, pid });
  }

  remove(pid: number) {
    if (!this.processes.delete(pid)) return;
    this.publish();
  }

  private publish() {
    const processes = [...this.processes.values()]
      .sort((a, b) => a.pid - b.pid);
    const encoded = this.encoder.encode(JSON.stringify({
      bootTime: this.bootTime,
      processes,
    }));
    if (encoded.length > this.payload.length)
      throw new Error('process table snapshot exceeds shared capacity');
    const seq = Atomics.load(this.control, 0);
    Atomics.store(this.control, 0, seq + 1); // odd: writer active
    this.payload.set(encoded, 0);
    Atomics.store(this.control, 1, encoded.length);
    Atomics.store(this.control, 0, seq + 2); // even: snapshot complete
  }
}

export class ProcessTableReader {
  private readonly control: Int32Array;
  private readonly payload: Uint8Array;
  private readonly decoder = new TextDecoder();
  private cachedSeq = -1;
  private cached: ProcessSnapshot | null = null;

  constructor(buffer: SharedArrayBuffer) {
    this.control = new Int32Array(buffer, 0, 4);
    this.payload = new Uint8Array(buffer, PROCESS_TABLE_HEADER_SIZE);
  }

  snapshot(): ProcessSnapshot {
    let copy: Uint8Array;
    let seq: number;
    for (;;) {
      const before = Atomics.load(this.control, 0);
      if (before & 1) continue;
      const length = Atomics.load(this.control, 1);
      if (length < 0 || length > this.payload.length) continue;
      copy = this.payload.slice(0, length);
      const after = Atomics.load(this.control, 0);
      if (before === after) {
        seq = after;
        break;
      }
    }
    if (seq === this.cachedSeq && this.cached) return this.cached;
    let decoded: ProcessSnapshot;
    if (copy.length === 0) {
      decoded = { bootTime: Date.now(), processes: [] };
    } else {
      decoded = JSON.parse(this.decoder.decode(copy));
    }
    this.cachedSeq = seq;
    this.cached = decoded;
    return decoded;
  }
}
