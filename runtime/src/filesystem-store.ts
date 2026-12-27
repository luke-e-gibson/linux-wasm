import { LinuxWasmError, posixError } from "./errors.ts";
import { decodeFilesystemSnapshot, encodeFilesystemSnapshot } from "./filesystem-snapshot.ts";
import { VirtualFilesystem } from "./runtime/filesystem.ts";

export const SHARED_FILESYSTEM_CAPACITY = 16 << 20;

/**
 * Page-side view of the SharedArrayBuffer filesystem snapshot shared with
 * guest workers. The layout matches `withSharedFilesystem` in guest.ts:
 * Int32[0] is the lock, Int32[1] is the snapshot byte length, and the encoded
 * JSON snapshot starts at byte offset 8.
 */
export class SharedFilesystemStore {
  readonly buffer: SharedArrayBuffer;
  private readonly control: Int32Array;
  private readonly bytes: Uint8Array;

  constructor(buffer?: SharedArrayBuffer, capacity = SHARED_FILESYSTEM_CAPACITY) {
    this.buffer = buffer ?? new SharedArrayBuffer(8 + capacity);
    this.control = new Int32Array(this.buffer, 0, 2);
    this.bytes = new Uint8Array(this.buffer, 8);
  }

  initialize(filesystem: VirtualFilesystem) {
    this.lock();
    try {
      this.writeSnapshot(filesystem);
    } finally {
      this.unlock();
    }
  }

  /** Read-only transaction. The callback must not mutate the filesystem. */
  view<T>(operation: (filesystem: VirtualFilesystem) => T): T {
    this.lock();
    try {
      return operation(this.readFilesystem());
    } finally {
      this.unlock();
    }
  }

  /**
   * Mutating transaction. The snapshot is committed only if the callback
   * returns normally.
   */
  transact<T>(operation: (filesystem: VirtualFilesystem) => T): T {
    this.lock();
    try {
      const filesystem = this.readFilesystem();
      const result = operation(filesystem);
      this.writeSnapshot(filesystem);
      return result;
    } finally {
      this.unlock();
    }
  }

  private lock() {
    const started = Date.now();
    while (Atomics.compareExchange(this.control, 0, 0, 1) !== 0) {
      if (Date.now() - started > 10_000) {
        throw posixError(16, "filesystem is busy");
      }
    }
  }

  private unlock() {
    Atomics.store(this.control, 0, 0);
    Atomics.notify(this.control, 0);
  }

  private readFilesystem(): VirtualFilesystem {
    const length = Atomics.load(this.control, 1);
    const filesystem = new VirtualFilesystem(null, { empty: true });
    if (length > 0 && length <= this.bytes.length) {
      filesystem.restore(decodeFilesystemSnapshot(this.bytes.subarray(0, length)));
    }
    return filesystem;
  }

  private writeSnapshot(filesystem: VirtualFilesystem) {
    const encoded = encodeFilesystemSnapshot(filesystem.snapshot());
    if (encoded.length > this.bytes.length) {
      throw posixError(28, "filesystem snapshot exceeds shared capacity");
    }
    this.bytes.set(encoded);
    Atomics.store(this.control, 1, encoded.length);
  }
}

export { LinuxWasmError };
