/**
 * Read the loadable segments of an x86-64 ELF executable.
 *
 * Both static (ET_EXEC) and dynamic (ET_DYN: PIE executables and shared
 * libraries, with or without a PT_INTERP interpreter) images are accepted.
 * `entry`, segment addresses and `phdr.addr` are the raw link-time values;
 * use planLoad() to bias them for a kernel-style load.
 */
export type ElfSegment = {
  addr: bigint;
  offset: number;
  flags: number;
  bytes: Uint8Array;
  memsz: number;
};

export type ElfImage = {
  elfType: number; // 2 = ET_EXEC, 3 = ET_DYN
  entry: bigint;
  segments: ElfSegment[];
  code: ElfSegment;
  phdr: { addr: bigint; count: bigint };
  interp: string | null;
};

export type LoadPlan = {
  // Segments to map into the guest, already biased.
  segments: Array<{ addr: bigint; bytes: Uint8Array }>;
  // First instruction to execute.
  entry: bigint;
  // Main program headers as the guest should see them (aux vector).
  phdr: { addr: bigint; count: bigint; base: bigint; entry: bigint };
  mainBias: bigint;
  interpBias: bigint;
};

export const DYNAMIC_BASE = 0x100000000n;
const PAGE = 0x1000n;

function alignUp(value: bigint, alignment: bigint): bigint {
  return (value + alignment - 1n) & ~(alignment - 1n);
}

export function loadElf(buf): ElfImage {
  const v = new DataView(buf);
  if (v.getUint32(0) !== 0x7f454c46 || v.getUint8(4) !== 2 || v.getUint16(18, true) !== 62)
    throw new Error('not an x86-64 ELF');
  const elfType = v.getUint16(16, true);
  if (elfType !== 2 && elfType !== 3)
    throw new Error(`unsupported ELF type ${elfType} (need ET_EXEC or ET_DYN)`);
  const entry = v.getBigUint64(24, true);
  const phoff = Number(v.getBigUint64(32, true));
  const programHeaderSize = v.getUint16(54, true);
  const programHeaderCount = v.getUint16(56, true);
  const segments: ElfSegment[] = [];
  let code: ElfSegment | undefined;
  let phdr = { addr: 0n, count: BigInt(programHeaderCount) };
  let interp: string | null = null;
  for (let i = 0; i < programHeaderCount; i++) {
    const p = phoff + i * programHeaderSize;
    const type = v.getUint32(p, true);
    if (type === 3) { // PT_INTERP
      const offset = Number(v.getBigUint64(p + 8, true));
      const size = Number(v.getBigUint64(p + 32, true));
      interp = new TextDecoder().decode(new Uint8Array(buf, offset, size)).replace(/\0.*$/s, '');
      continue;
    }
    if (type !== 1) continue; // PT_LOAD only
    const offset = Number(v.getBigUint64(p + 8, true));
    const addr = v.getBigUint64(p + 16, true);
    const fileSize = Number(v.getBigUint64(p + 32, true));
    const memSize = Number(v.getBigUint64(p + 40, true));
    if (offset + fileSize > buf.byteLength)
      throw new Error(`ELF segment ${i} extends past the end of the file`);
    const segment = {
      addr, offset, flags: v.getUint32(p + 4, true),
      bytes: new Uint8Array(buf, offset, fileSize), memsz: memSize,
    };
    segments.push(segment);
    if (offset === 0)
      phdr = { addr: addr + BigInt(phoff), count: BigInt(programHeaderCount) };
    if (segment.flags & 1) code = segment;
  }
  if (!code) throw new Error('ELF has no executable segment');
  return { elfType, entry, segments, code, phdr, interp };
}

function biasSegments(image: ElfImage, bias: bigint) {
  return image.segments.map((s) => ({ addr: s.addr + bias, bytes: s.bytes }));
}

function loadSpan(image: ElfImage): bigint {
  let end = 0n;
  for (const s of image.segments)
    if (s.addr + BigInt(s.memsz) > end) end = s.addr + BigInt(s.memsz);
  return alignUp(end, PAGE);
}

/**
 * Plan a kernel-style load of `image` (plus its interpreter `interpImage`,
 * already parsed by the caller, when the image has a PT_INTERP).
 *
 * Static executables load at their link addresses and start at their entry.
 * Dynamic ones are relocated to a deterministic bias; when an interpreter
 * is present execution starts at the interpreter's entry (it is the dynamic
 * linker: it maps/loads libraries, applies relocations including IFUNC
 * resolvers, then jumps to the main entry). The plan's phdr carries what
 * the aux vector needs: main phdr address, interpreter bias (AT_BASE) and
 * main entry (AT_ENTRY).
 */
export function planLoad(image: ElfImage, interpImage: ElfImage | null = null): LoadPlan {
  if (image.elfType === 2) {
    return {
      segments: biasSegments(image, 0n),
      entry: image.entry,
      phdr: { addr: image.phdr.addr, count: image.phdr.count, base: 0n, entry: image.entry },
      mainBias: 0n, interpBias: 0n,
    };
  }
  const mainBias = DYNAMIC_BASE;
  const segments = biasSegments(image, mainBias);
  let entry = mainBias + image.entry;
  let interpBias = 0n;
  if (interpImage) {
    interpBias = mainBias + loadSpan(image);
    segments.push(...biasSegments(interpImage, interpBias));
    entry = interpBias + interpImage.entry;
  }
  return {
    segments, entry,
    phdr: {
      addr: mainBias + image.phdr.addr, count: image.phdr.count,
      base: interpBias, entry: mainBias + image.entry,
    },
    mainBias, interpBias,
  };
}
