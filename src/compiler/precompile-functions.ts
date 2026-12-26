const SLOT = 65536;
const MAX_WASM32_BYTES = 0x100000000;

export function inExecutableSegment(
  image: { code: { addr: bigint; bytes: { length: number } } },
  address: bigint) {
  return address >= image.code.addr &&
    address < image.code.addr + BigInt(image.code.bytes.length);
}

function decodeEhPointer(view: DataView, offset: number, encoding: number,
  base: bigint): { value: bigint; next: number } | null {
  const format = encoding & 0x0f;
  const relative = encoding & 0x70;
  if (format === 0xff) return null;
  if (encoding & 0x80) return null; // Indirect pointers are not used for code starts.
  const start = offset;
  let raw;
  switch (format) {
    case 0x00: raw = view.getBigUint64(offset, true); offset += 8; break; // absptr
    case 0x01: { // uleb128
      raw = 0n;
      let shift = 0n;
      while (true) {
        const byte = view.getUint8(offset++);
        raw |= BigInt(byte & 0x7f) << shift;
        if (!(byte & 0x80)) break;
        shift += 7n;
      }
      break;
    }
    case 0x02: raw = BigInt(view.getInt16(offset, true)); offset += 2; break;
    case 0x03: raw = BigInt(view.getInt32(offset, true)); offset += 4; break;
    case 0x04: raw = view.getBigInt64(offset, true); offset += 8; break;
    case 0x09: { // sleb128
      raw = 0n;
      let shift = 0n;
      let byte;
      do {
        byte = view.getUint8(offset++);
        raw |= BigInt(byte & 0x7f) << shift;
        shift += 7n;
      } while (byte & 0x80);
      if (byte & 0x40) raw |= -(1n << shift);
      break;
    }
    case 0x0a: raw = BigInt(view.getInt16(offset, true)); offset += 2; break;
    case 0x0b: raw = BigInt(view.getInt32(offset, true)); offset += 4; break;
    case 0x0c: raw = view.getBigInt64(offset, true); offset += 8; break;
    default: return null;
  }
  if (relative === 0x10) raw += base + BigInt(start); // pcrel
  else if (relative === 0x30) raw += base; // datarel
  else if (relative !== 0) return null;
  return { value: raw, next: offset };
}

/**
 * Function entry points listed by a `.eh_frame_hdr` binary search table.
 * These are present in stripped production binaries where `.symtab` is gone.
 */
export function ehFrameFunctionStarts(view: DataView): bigint[] {
  const result = [];
  try {
    const u64 = (offset: number) => Number(view.getBigUint64(offset, true));
    const shoff = u64(40);
    const shentsize = view.getUint16(58, true);
    const shnum = view.getUint16(60, true);
    const shstrndx = view.getUint16(62, true);
    if (!shoff || !shentsize || !shnum || shstrndx >= shnum) return result;
    const section = (index: number) => shoff + index * shentsize;
    const stringOffset = u64(section(shstrndx) + 24);
    let headerOffset = -1;
    let headerAddress = 0n;
    let headerSize = 0;
    for (let index = 0; index < shnum; index++) {
      const s = section(index);
      const nameOffset = view.getUint32(s, true);
      let name = '';
      for (let o = stringOffset + nameOffset; view.getUint8(o); o++)
        name += String.fromCharCode(view.getUint8(o));
      if (name !== '.eh_frame_hdr') continue;
      headerOffset = u64(s + 24);
      headerAddress = view.getBigUint64(s + 16, true);
      headerSize = u64(s + 32);
      break;
    }
    if (headerOffset < 0 || headerSize < 4) return result;
    const end = headerOffset + headerSize;
    if (view.getUint8(headerOffset) !== 1) return result;
    const pointerEncoding = view.getUint8(headerOffset + 1);
    const countEncoding = view.getUint8(headerOffset + 2);
    const tableEncoding = view.getUint8(headerOffset + 3);
    let cursor = headerOffset + 4;
    const pointer = decodeEhPointer(view, cursor, pointerEncoding, headerAddress);
    if (pointer) cursor = pointer.next;
    const countEntry = decodeEhPointer(view, cursor, countEncoding, headerAddress);
    if (!countEntry) return result;
    cursor = countEntry.next;
    const count = Number(countEntry.value);
    if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return result;
    for (let index = 0; index < count && cursor < end; index++) {
      const initial = decodeEhPointer(view, cursor, tableEncoding, headerAddress);
      if (!initial) break;
      result.push(initial.value);
      const fde = decodeEhPointer(view, initial.next, tableEncoding, headerAddress);
      if (!fde) break;
      cursor = fde.next;
      if (cursor <= initial.next) break;
    }
  } catch {
    return result;
  }
  return result;
}

/** All executable function entries discoverable from symbols and unwind tables. */
export function discoverFunctions(
  image: { entry: bigint; code: { addr: bigint; bytes: { length: number } } },
  view: DataView,
  names: Map<bigint, string> = new Map()) {
  const functions = new Map();
  for (const [address, name] of names) {
    if (!inExecutableSegment(image, address)) continue;
    functions.set(address, name || `sub_${address.toString(16)}`);
  }
  const unwindStarts = ehFrameFunctionStarts(view);
  for (const address of unwindStarts) {
    if (!inExecutableSegment(image, address) || functions.has(address)) continue;
    functions.set(address, `sub_${address.toString(16)}`);
  }
  // Stripped binaries without unwind tables still contain direct call
  // instructions; use their targets as additional function entries.
  if (unwindStarts.length < 16 && image.code.bytes && image.code.bytes.length >= 5) {
    const bytes = image.code.bytes as Uint8Array;
    const codeView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 0; offset + 5 <= bytes.length; offset++) {
      if (bytes[offset] !== 0xe8) continue;
      const target = image.code.addr + BigInt(offset) + 5n +
        BigInt(codeView.getInt32(offset + 1, true));
      if (!inExecutableSegment(image, target) || functions.has(target)) continue;
      functions.set(target, `sub_${target.toString(16)}`);
    }
  }
  if (image.entry !== 0n && inExecutableSegment(image, image.entry) &&
      !functions.has(image.entry)) {
    functions.set(image.entry, 'entry');
  }
  return functions;
}

export async function compileFunctions(
  image: { code: { addr: bigint; bytes: { length: number } } },
  initialFunctions: Map<bigint, string>,
  ranges: any,
  translate: (code: any, address: bigint, memoryBase: number,
    ranges: any) => Promise<Uint8Array> | Uint8Array,
  onProgress: (...args: any[]) => void = console.log,
  onFailure: (message: string) => void = console.error) {
  const functions = new Map(initialFunctions);
  const ordered = [...functions].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
  if (!ordered.length) throw new Error('no executable functions found');
  if (ordered.length * SLOT + SLOT > MAX_WASM32_BYTES)
    throw new Error('function bases exceed the wasm32 runtime memory limit');

  const compiled = [];
  const failures = [];
  for (let index = 0; index < ordered.length; index++) {
    const [address, name] = ordered[index];
    const memoryBase = (index + 1) * SLOT;
    onProgress(index + 1, ordered.length, name);
    try {
      const bytes = await translate(image.code, address, memoryBase, ranges);
      compiled.push({ address, name, memoryBase, bytes });
      const module = new WebAssembly.Module(bytes);
      for (const { name: imported } of WebAssembly.Module.imports(module)) {
        const match = imported.match(/^sub_([0-9a-f]+)$/);
        if (!match) continue;
        const target = BigInt(`0x${match[1]}`);
        if (inExecutableSegment(image, target) && !functions.has(target)) {
          if ((ordered.length + 2) * SLOT > MAX_WASM32_BYTES)
            throw new Error('function bases exceed the wasm32 runtime memory limit');
          const targetName = functions.get(target) || `sub_${match[1]}`;
          functions.set(target, targetName);
          ordered.push([target, targetName]);
        }
      }
    } catch (error) {
      failures.push({ address, name, message: error.message });
      onFailure(`Failed ${name} at 0x${address.toString(16)}: ${error.message}`);
    }
  }
  return { compiled, failures, functions };
}
