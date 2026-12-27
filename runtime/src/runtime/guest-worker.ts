import { createGuest } from './guest.ts';
import { MAX_LAZY_FILE_SIZE } from './filesystem.ts';

const PRECOMPILED_BASES_CAPACITY = 4 << 20;

self.onmessage = ({ data }) => {
  const { segments, entry, phdr, argv, env, imageId, ctrl, code, stdinBuffer,
    snapshot, filesystemBuffer, processTableBuffer, disk } = data;
  const fileHeaderSize = 16;
  let fileResponse;
  // Ask the page to lift and compile, and sleep until it has.
  const translate = (pc, base, imageId) => {
    Atomics.store(ctrl, 0, 0);
    self.postMessage({ type: 'translate', pc, base, imageId });
    Atomics.wait(ctrl, 0, 0);
    if (ctrl[0] !== 1) throw new Error(`translation failed at 0x${pc.toString(16)}`);
    const bytes = code.slice(0, ctrl[1]);
    if (ctrl[4] === 1) {
      const low = BigInt(ctrl[2] >>> 0);
      const high = BigInt(ctrl[3] >>> 0);
      return { bytes, linkAddress: (high << 32n) | low };
    }
    return bytes;
  };
  const out = (text) => self.postMessage({ type: 'out', text });
  const loadFile = (path, url, executable) => {
    if (!fileResponse)
      fileResponse = new SharedArrayBuffer(
        fileHeaderSize + MAX_LAZY_FILE_SIZE + PRECOMPILED_BASES_CAPACITY);
    const response = fileResponse;
    const responseControl = new Int32Array(response, 0, 4);
    Atomics.store(responseControl, 0, 0);
    self.postMessage({ type: 'load-file', path, url, executable, response });
    Atomics.wait(responseControl, 0, 0);
    if (Atomics.load(responseControl, 0) !== 1) {
      fileResponse = null;
      return { error: Atomics.load(responseControl, 2) || 5 };
    }
    const length = Atomics.load(responseControl, 1);
    const metadataLength = Atomics.load(responseControl, 3);
    const bytes = new Uint8Array(response, fileHeaderSize, length).slice();
    const metadataBytes = new Uint8Array(
      response, fileHeaderSize + length, metadataLength);
    const precompiledBases = metadataLength
      ? JSON.parse(new TextDecoder().decode(metadataBytes.slice())) : [];
    fileResponse = null;
    return { bytes, precompiledBases };
  };
  // Tell the page a file was mmap'ed so it can register ELF code ranges.
  const onMapFile = (path, addr, offset, length, prot) => {
    const response = new SharedArrayBuffer(16);
    const responseControl = new Int32Array(response, 0, 4);
    Atomics.store(responseControl, 0, 0);
    self.postMessage({
      type: 'map-file', path, addr: addr.toString(), offset: offset.toString(),
      length: length.toString(), prot, response,
    });
    Atomics.wait(responseControl, 0, 0);
  };
  const fork = (childSnapshot, childStatus, notifyParent, vforkSignal = null) => {
    const reply = new SharedArrayBuffer(8);
    const response = new Int32Array(reply);
    self.postMessage({ type: 'fork', snapshot: childSnapshot, childStatus,
      notifyParent, vforkSignal, reply });
    Atomics.wait(response, 0, 0);
    return Atomics.load(response, 1);
  };
  try {
    const status = createGuest(segments, translate, out, phdr, argv, stdinBuffer, env, {
          fork, filesystemBuffer, processTableBuffer, loadFile, onMapFile,
          diskManifest: disk, initialImageId: imageId,
          vforkSignal: data.vforkSignal ?? null,
          precompiledBases: data.precompiledBases,
          onExec: (application, info) =>
            self.postMessage({ type: 'executing', application, info }),
          onProcessChange: (info) =>
            self.postMessage({ type: 'process-info', info }),
          onFilesystemEvents: (events) =>
            self.postMessage({ type: 'fs-events', events }),
        }).run(entry, snapshot);
    self.postMessage({ type: 'exit', status });
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e.stack ?? e.message ?? e) });
  }
};
