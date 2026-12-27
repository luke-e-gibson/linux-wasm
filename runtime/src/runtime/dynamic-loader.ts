// Small host-side ELF dynamic loader for musl Alpine binaries.
//
// It handles the relocation subset used by the Linux x86-64 musl binaries in
// this project (RELR, RELATIVE, 64, GLOB_DAT, JUMP_SLOT and COPY), maps their
// dependencies, and initializes a minimal musl thread pointer (TCB).

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const PT_TLS = 7;

const PF_X = 1;

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_PLTRELSZ = 2;
const DT_HASH = 4;
const DT_STRTAB = 5;
const DT_SYMTAB = 6;
const DT_RELA = 7;
const DT_RELASZ = 8;
const DT_RELAENT = 9;
const DT_JMPREL = 23;
const DT_PLTREL = 20;
const DT_INIT_ARRAY = 25;
const DT_INIT_ARRAYSZ = 27;
const DT_RELRSZ = 35;
const DT_RELR = 36;
const DT_GNU_HASH = 0x6ffffef5;
const DT_SONAME = 14;

const R_X86_64_NONE = 0;
const R_X86_64_64 = 1;
const R_X86_64_PC32 = 2;
const R_X86_64_COPY = 5;
const R_X86_64_GLOB_DAT = 6;
const R_X86_64_JUMP_SLOT = 7;
const R_X86_64_RELATIVE = 8;
const R_X86_64_DTPMOD64 = 16;
const R_X86_64_DTPOFF64 = 17;
const R_X86_64_TPOFF64 = 18;

const STB_LOCAL = 0;
const STB_GLOBAL = 1;
const STB_WEAK = 2;
const STB_GNU_UNIQUE = 10;
const STT_GNU_IFUNC = 10;

const SHN_UNDEF = 0;
const SHN_ABS = 0xfff1;
const SHN_COMMON = 0xfff2;

const PAGE = 0x1000n;
const PAGE_SIZE = 4096;
const MASK64 = (1n << 64n) - 1n;
const DYNAMIC_BASE = 0x05000000n;

export type DynamicMemory = {
  readBytes(address: bigint, length: number): Uint8Array;
  writeBytes(address: bigint, bytes: Uint8Array, length?: number, sourceOffset?: number): void;
  zeroBytes(address: bigint, length: number): void;
  readU64(address: bigint): bigint;
  writeU64(address: bigint, value: bigint): void;
  writeU32(address: bigint, value: number): void;
};

export type DynamicLibrary = { path: string; bytes: Uint8Array };

export type DynamicLoadOptions = {
  mainPath: string;
  mainBytes: Uint8Array;
  memory: DynamicMemory;
  loadLibrary(name: string): DynamicLibrary | null;
  onMapped(path: string, base: bigint, fileSize: number): void;
  allocate(size: bigint): bigint;
  setThreadPointer(address: bigint): void;
  pid?: number;
};

export type DynamicLoadResult = {
  entry: bigint;
  libraries: string[];
};

type Phdr = {
  type: number;
  flags: number;
  offset: number;
  vaddr: bigint;
  filesz: number;
  memsz: number;
  align: bigint;
};

type Elf = {
  type: number;
  entry: bigint;
  phdrs: Phdr[];
  loads: Phdr[];
  dynamic: Phdr | null;
  tls: Phdr | null;
  interp: string | null;
};

type Symbol = {
  name: string;
  info: number;
  shndx: number;
  value: bigint;
  size: bigint;
};

type Relocation = {
  offset: bigint;
  type: number;
  symbol: number;
  addend: bigint;
};

type Dso = {
  path: string;
  bytes: Uint8Array;
  elf: Elf;
  base: bigint;
  needed: string[];
  soname: string;
  symbols: Symbol[];
  definitions: Map<string, Symbol>;
  relocations: Relocation[];
  relrOffset: number;
  relrCount: number;
  initArray: bigint | null;
  initArraySize: bigint;
  tlsOffset: number;
  tlsFileSize: number;
  tlsMemSize: number;
  tlsAlign: number;
  tlsId: number;
  deps: Dso[];
  isMain: boolean;
};

function alignUp(value: bigint, alignment: bigint): bigint {
  return (value + alignment - 1n) & ~(alignment - 1n);
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readCString(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset >= bytes.length) throw new Error('ELF string offset out of bounds');
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  let result = '';
  for (let i = offset; i < end; i++) result += String.fromCharCode(bytes[i]);
  return result;
}

function parseElf(bytes: Uint8Array): Elf {
  if (bytes.length < 64 || bytes[0] !== 0x7f || bytes[1] !== 0x45 ||
      bytes[2] !== 0x4c || bytes[3] !== 0x46 || bytes[4] !== 2 || bytes[5] !== 1) {
    throw new Error('not a little-endian ELF64 file');
  }
  const v = viewOf(bytes);
  if (v.getUint16(18, true) !== 62) throw new Error('not an x86-64 ELF');
  const type = v.getUint16(16, true);
  const entry = v.getBigUint64(24, true);
  const phoff = Number(v.getBigUint64(32, true));
  const phentsize = v.getUint16(54, true);
  const phnum = v.getUint16(56, true);
  if (!Number.isSafeInteger(phoff) || phoff < 0 || phentsize < 56 ||
      phoff + phentsize * phnum > bytes.length) {
    throw new Error('invalid ELF program headers');
  }
  const phdrs: Phdr[] = [];
  const loads: Phdr[] = [];
  let dynamic: Phdr | null = null;
  let tls: Phdr | null = null;
  let interp: string | null = null;
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    const phdr: Phdr = {
      type: v.getUint32(p, true),
      flags: v.getUint32(p + 4, true),
      offset: Number(v.getBigUint64(p + 8, true)),
      vaddr: v.getBigUint64(p + 16, true),
      filesz: Number(v.getBigUint64(p + 32, true)),
      memsz: Number(v.getBigUint64(p + 40, true)),
      align: v.getBigUint64(p + 48, true),
    };
    if (phdr.filesz < 0 || phdr.memsz < 0 || phdr.offset < 0 ||
        phdr.offset + phdr.filesz > bytes.length) {
      throw new Error('ELF segment extends outside the file');
    }
    phdrs.push(phdr);
    if (phdr.type === PT_LOAD) loads.push(phdr);
    else if (phdr.type === PT_DYNAMIC) dynamic = phdr;
    else if (phdr.type === PT_TLS) tls = phdr;
    else if (phdr.type === PT_INTERP) {
      let end = phdr.offset;
      while (end < phdr.offset + phdr.filesz && bytes[end] !== 0) end++;
      let text = '';
      for (let j = phdr.offset; j < end; j++) text += String.fromCharCode(bytes[j]);
      interp = text;
    }
  }
  if (!loads.length) throw new Error('ELF has no loadable segments');
  return { type, entry, phdrs, loads, dynamic, tls, interp };
}

function vaddrToOffset(elf: Elf, vaddr: bigint): number {
  for (const segment of elf.loads) {
    if (vaddr < segment.vaddr) continue;
    const delta = vaddr - segment.vaddr;
    if (delta < BigInt(segment.filesz)) return segment.offset + Number(delta);
  }
  throw new Error(`ELF virtual address 0x${vaddr.toString(16)} is not file-backed`);
}

function readDynamicRecord(elf: Elf, bytes: Uint8Array) {
  if (!elf.dynamic) return new Map<number, bigint>();
  const v = viewOf(bytes);
  const tags = new Map<number, bigint>();
  for (let off = elf.dynamic.offset;
       off + 16 <= elf.dynamic.offset + elf.dynamic.filesz; off += 16) {
    const tag = v.getBigInt64(off, true);
    const value = v.getBigUint64(off + 8, true);
    if (tag === BigInt(DT_NULL)) break;
    if (tag >= 0n) tags.set(Number(tag), value);
  }
  return tags;
}

function dynamicString(elf: Elf, bytes: Uint8Array, tags: Map<number, bigint>,
                       stringOffset: bigint): string {
  const strtab = tags.get(DT_STRTAB);
  if (strtab === undefined) throw new Error('ELF has no dynamic string table');
  return readCString(bytes, vaddrToOffset(elf, strtab + stringOffset));
}

function dynsymCount(elf: Elf, bytes: Uint8Array, tags: Map<number, bigint>): number {
  const v = viewOf(bytes);
  const gnuHash = tags.get(DT_GNU_HASH);
  if (gnuHash !== undefined) {
    const off = vaddrToOffset(elf, gnuHash);
    const nbuckets = v.getUint32(off, true);
    const symoffset = v.getUint32(off + 4, true);
    const bloomSize = v.getUint32(off + 8, true);
    const buckets = off + 16 + bloomSize * 8;
    if (buckets + nbuckets * 4 > bytes.length)
      throw new Error('truncated GNU hash table');
    let maxBucket = 0;
    for (let i = 0; i < nbuckets; i++) {
      const value = v.getUint32(buckets + i * 4, true);
      if (value > maxBucket) maxBucket = value;
    }
    if (maxBucket < symoffset) return symoffset;
    let index = maxBucket;
    const chains = buckets + nbuckets * 4;
    while (true) {
      const chainOff = chains + (index - symoffset) * 4;
      if (chainOff + 4 > bytes.length) throw new Error('truncated GNU hash chains');
      if (v.getUint32(chainOff, true) & 1) break;
      index++;
    }
    return index + 1;
  }
  const sysvHash = tags.get(DT_HASH);
  if (sysvHash !== undefined) {
    const off = vaddrToOffset(elf, sysvHash);
    return v.getUint32(off + 4, true);
  }
  throw new Error('ELF has neither DT_GNU_HASH nor DT_HASH');
}

function parseSymbols(elf: Elf, bytes: Uint8Array, tags: Map<number, bigint>): Symbol[] {
  const v = viewOf(bytes);
  const symtab = tags.get(DT_SYMTAB);
  const strtab = tags.get(DT_STRTAB);
  if (symtab === undefined || strtab === undefined)
    throw new Error('ELF has no dynamic symbol table');
  const symbols = [];
  const count = dynsymCount(elf, bytes, tags);
  const symtabOff = vaddrToOffset(elf, symtab);
  const strtabOff = vaddrToOffset(elf, strtab);
  if (symtabOff + count * 24 > bytes.length) throw new Error('truncated dynamic symbol table');
  for (let i = 0; i < count; i++) {
    const p = symtabOff + i * 24;
    const nameOffset = v.getUint32(p, true);
    const info = bytes[p + 4];
    const shndx = v.getUint16(p + 6, true);
    const value = v.getBigUint64(p + 8, true);
    const size = v.getBigUint64(p + 16, true);
    symbols.push({
      name: nameOffset ? readCString(bytes, strtabOff + nameOffset) : '',
      info, shndx, value, size,
    });
  }
  return symbols;
}

function relocationTypeAllowed(type: number): boolean {
  return type === R_X86_64_NONE || type === R_X86_64_64 ||
    type === R_X86_64_PC32 || type === R_X86_64_COPY ||
    type === R_X86_64_GLOB_DAT || type === R_X86_64_JUMP_SLOT ||
    type === R_X86_64_RELATIVE || type === R_X86_64_DTPMOD64 ||
    type === R_X86_64_DTPOFF64 || type === R_X86_64_TPOFF64;
}

function parseRela(elf: Elf, bytes: Uint8Array, vaddr: bigint, size: bigint,
                   entrySize: number, out: Relocation[]) {
  if (size === 0n) return;
  if (entrySize < 24) throw new Error('unsupported RELA entry size');
  const off = vaddrToOffset(elf, vaddr);
  const count = Number(size / BigInt(entrySize));
  if (count * entrySize > bytes.length - off) throw new Error('truncated RELA table');
  const v = viewOf(bytes);
  for (let i = 0; i < count; i++) {
    const p = off + i * entrySize;
    const offset = v.getBigUint64(p, true);
    const info = v.getBigUint64(p + 8, true);
    const addend = BigInt.asIntN(64, v.getBigUint64(p + 16, true));
    const type = Number(info & 0xffffffffn);
    if (!relocationTypeAllowed(type))
      throw new Error(`unsupported relocation type ${type}`);
    out.push({
      offset,
      type,
      symbol: Number(info >> 32n),
      addend,
    });
  }
}

function parseDso(path: string, bytes: Uint8Array, isMain: boolean): Dso {
  const elf = parseElf(bytes);
  if (!elf.dynamic) throw new Error('ELF has no PT_DYNAMIC');
  const tags = readDynamicRecord(elf, bytes);
  const needed: string[] = [];
  const v = viewOf(bytes);
  for (let off = elf.dynamic.offset;
       off + 16 <= elf.dynamic.offset + elf.dynamic.filesz; off += 16) {
    const tag = v.getBigInt64(off, true);
    const value = v.getBigUint64(off + 8, true);
    if (tag === BigInt(DT_NULL)) break;
    if (tag === BigInt(DT_NEEDED))
      needed.push(dynamicString(elf, bytes, tags, value));
  }
  const sonameValue = tags.get(DT_SONAME);
  const soname = sonameValue === undefined ? ''
    : dynamicString(elf, bytes, tags, sonameValue);
  const symbols = parseSymbols(elf, bytes, tags);
  const definitions = new Map<string, Symbol>();
  for (const symbol of symbols) {
    if (!symbol.name || symbol.shndx === SHN_UNDEF) continue;
    const binding = symbol.info >> 4;
    if (binding !== STB_GLOBAL && binding !== STB_WEAK && binding !== STB_GNU_UNIQUE)
      continue;
    const type = symbol.info & 0xf;
    if (type === STT_GNU_IFUNC)
      throw new Error(`IFUNC symbol ${symbol.name} is not supported`);
    if (type > 6 && type !== 10) continue;
    if (!definitions.has(symbol.name)) definitions.set(symbol.name, symbol);
  }
  const relocations: Relocation[] = [];
  const rela = tags.get(DT_RELA);
  const relasz = tags.get(DT_RELASZ) ?? 0n;
  if (rela !== undefined && relasz > 0n)
    parseRela(elf, bytes, rela, relasz, Number(tags.get(DT_RELAENT) ?? 24n), relocations);
  const jmprel = tags.get(DT_JMPREL);
  const pltrelsz = tags.get(DT_PLTRELSZ) ?? 0n;
  if (jmprel !== undefined && pltrelsz > 0n) {
    const pltrel = Number(tags.get(DT_PLTREL) ?? BigInt(DT_RELA));
    if (pltrel !== DT_RELA) throw new Error('only RELA PLT relocations are supported');
    parseRela(elf, bytes, jmprel, pltrelsz, 24, relocations);
  }
  const relr = tags.get(DT_RELR);
  const relrsz = tags.get(DT_RELRSZ) ?? 0n;
  let relrOffset = 0;
  let relrCount = 0;
  if (relr !== undefined && relrsz > 0n) {
    if (relrsz % 8n !== 0n) throw new Error('invalid RELR size');
    relrOffset = vaddrToOffset(elf, relr);
    relrCount = Number(relrsz / 8n);
    if (relrOffset + relrCount * 8 > bytes.length) throw new Error('truncated RELR table');
  }
  const initArrayValue = tags.get(DT_INIT_ARRAY);
  const initArraySize = tags.get(DT_INIT_ARRAYSZ) ?? 0n;
  const tls = elf.tls && elf.tls.memsz > 0 ? elf.tls : null;
  return {
    path, bytes, elf, base: 0n, needed, soname,
    symbols, definitions, relocations, relrOffset, relrCount,
    initArray: initArrayValue ?? null, initArraySize,
    tlsOffset: tls ? tls.offset : 0,
    tlsFileSize: tls ? tls.filesz : 0,
    tlsMemSize: tls ? tls.memsz : 0,
    tlsAlign: tls ? Math.max(1, Number(tls.align || 1n)) : 1,
    tlsId: 0,
    deps: [], isMain,
  };
}

function mapDso(dso: Dso, base: bigint, options: DynamicLoadOptions) {
  dso.base = base;
  for (const segment of dso.elf.loads) {
    const dest = base + segment.vaddr;
    if (segment.memsz > 0) options.memory.zeroBytes(dest, segment.memsz);
    if (segment.filesz > 0)
      options.memory.writeBytes(dest, dso.bytes, segment.filesz, segment.offset);
  }
}

function findDefinition(objects: Dso[], name: string, exclude: Dso | null = null) {
  for (const object of objects) {
    if (object === exclude) continue;
    const symbol = object.definitions.get(name);
    if (symbol) return { object, symbol };
  }
  return null;
}

function applyRelr(dso: Dso, memory: DynamicMemory) {
  if (!dso.relrCount) return;
  const v = viewOf(dso.bytes);
  const relative = (address: bigint) => {
    memory.writeU64(address, (memory.readU64(address) + dso.base) & MASK64);
  };
  let where = 0n;
  for (let i = 0; i < dso.relrCount; i++) {
    const word = v.getBigUint64(dso.relrOffset + i * 8, true);
    if ((word & 1n) === 0n) {
      where = word;
      relative(dso.base + where);
      where += 8n;
    } else {
      let bitmap = word >> 1n;
      let bit = 0;
      while (bitmap !== 0n) {
        if (bitmap & 1n) relative(dso.base + where + BigInt(bit) * 8n);
        bitmap >>= 1n;
        bit++;
      }
      where += 63n * 8n;
    }
  }
}

function resolveSymbol(dso: Dso, rel: Relocation, objects: Dso[]) {
  if (rel.symbol === 0) return null;
  const symbol = dso.symbols[rel.symbol];
  if (!symbol) throw new Error(`invalid symbol index ${rel.symbol} in ${dso.path}`);
  const binding = symbol.info >> 4;
  let object = dso;
  let resolved = symbol;
  if (binding !== STB_LOCAL) {
    const definition = findDefinition(objects, symbol.name);
    if (definition) {
      object = definition.object;
      resolved = definition.symbol;
    } else if (binding === STB_WEAK) {
      return { object: dso, symbol, address: 0n };
    } else {
      throw new Error(`symbol not found: ${symbol.name} (in ${dso.path})`);
    }
  }
  if ((resolved.info & 0xf) === STT_GNU_IFUNC)
    throw new Error(`IFUNC symbol ${resolved.name} is not supported`);
  const address = resolved.shndx === SHN_ABS ? resolved.value
    : resolved.shndx === SHN_COMMON ? object.base + resolved.value
      : object.base + resolved.value;
  return { object, symbol: resolved, address };
}

function applyRelocations(dso: Dso, objects: Dso[], memory: DynamicMemory,
                         copies: Array<{ dso: Dso; rel: Relocation }>) {
  for (const rel of dso.relocations) {
    if (rel.type === R_X86_64_NONE) continue;
    if (rel.type === R_X86_64_COPY) {
      copies.push({ dso, rel });
      continue;
    }
    const target = dso.base + rel.offset;
    if (rel.type === R_X86_64_RELATIVE) {
      memory.writeU64(target, (dso.base + rel.addend) & MASK64);
      continue;
    }
    if (rel.type === R_X86_64_DTPMOD64) {
      const definition = resolveSymbol(dso, rel, objects);
      const module = definition ? definition.object : dso;
      memory.writeU64(target, BigInt(module.tlsId));
      continue;
    }
    const resolved = resolveSymbol(dso, rel, objects);
    if (rel.type === R_X86_64_DTPOFF64) {
      const tlsValue = resolved ? resolved.symbol.value : 0n;
      memory.writeU64(target, (tlsValue + rel.addend) & MASK64);
      continue;
    }
    if (rel.type === R_X86_64_TPOFF64) {
      const tlsValue = resolved ? resolved.symbol.value - BigInt(resolved.object.tlsOffset) : 0n;
      memory.writeU64(target, (tlsValue + rel.addend) & MASK64);
      continue;
    }
    const S = resolved ? resolved.address : 0n;
    const value = (S + rel.addend) & MASK64;
    if (rel.type === R_X86_64_64 || rel.type === R_X86_64_GLOB_DAT ||
        rel.type === R_X86_64_JUMP_SLOT) {
      memory.writeU64(target, value);
    } else if (rel.type === R_X86_64_PC32) {
      memory.writeU32(target, Number((value - target) & 0xffffffffn));
    } else {
      throw new Error(`unsupported relocation type ${rel.type}`);
    }
  }
}

function applyCopies(objects: Dso[], copies: Array<{ dso: Dso; rel: Relocation }>,
                     memory: DynamicMemory) {
  for (const { dso, rel } of copies) {
    const symbol = dso.symbols[rel.symbol];
    if (!symbol) throw new Error('invalid COPY symbol index');
    const definition = findDefinition(objects, symbol.name, dso);
    if (!definition) throw new Error(`COPY symbol not found: ${symbol.name}`);
    const resolved = definition.symbol;
    const source = resolved.shndx === SHN_ABS ? resolved.value
      : definition.object.base + resolved.value;
    const data = memory.readBytes(source, Number(symbol.size));
    memory.writeBytes(dso.base + rel.offset, data);
  }
}

function setupThreadPointer(options: DynamicLoadOptions, objects: Dso[]) {
  let tlsCount = 0;
  let tlsTotal = 0;
  for (const object of objects) {
    if (!object.tlsMemSize) continue;
    tlsCount++;
    object.tlsId = tlsCount;
    tlsTotal += Math.ceil(object.tlsMemSize / object.tlsAlign) * object.tlsAlign;
  }
  const address = options.allocate(PAGE);
  options.memory.zeroBytes(address, PAGE_SIZE);
  const dtv = address + 0x100n;
  // struct pthread on x86-64 musl, fields used before __init_libc:
  // self(+0), dtv(+8), prev/next(+16/+24), sysinfo(+32), canary(+40),
  // tid(+48), errno(+52), detach_state(+56), robust_list.head(+136).
  options.memory.writeU64(address + 0x00n, address);
  options.memory.writeU64(address + 0x08n, dtv);
  options.memory.writeU64(address + 0x10n, address);
  options.memory.writeU64(address + 0x18n, address);
  options.memory.writeU64(address + 0x20n, 0n);
  options.memory.writeU64(address + 0x28n, 0n);
  options.memory.writeU32(address + 0x30n, options.pid ?? 1);
  options.memory.writeU32(address + 0x34n, 0);
  options.memory.writeU32(address + 0x38n, 2); // DT_JOINABLE
  options.memory.writeU64(address + 0x88n, address + 0x88n);
  options.memory.writeU64(dtv, BigInt(tlsCount));
  if (tlsCount) {
    const blocks = options.allocate(BigInt(tlsTotal + 64));
    let cursor = blocks;
    for (const object of objects) {
      if (!object.tlsMemSize) continue;
      const aligned = alignUp(cursor, BigInt(object.tlsAlign));
      object.tlsOffset = Number(aligned - address);
      options.memory.writeU64(dtv + BigInt(object.tlsId) * 8n, aligned);
      if (object.tlsFileSize > 0) {
        const image = new Uint8Array(object.tlsFileSize);
        const start = object.elf.tls!.offset;
        image.set(object.bytes.subarray(start, start + object.tlsFileSize));
        options.memory.writeBytes(aligned, image);
      }
      cursor = aligned + BigInt(object.tlsMemSize);
    }
  }
  options.setThreadPointer(address);
}

/**
 * Load the dependencies of a dynamically linked musl ELF into guest memory,
 * apply relocations, and return the main program entry address. Returns null
 * when the main file is not a dynamic ELF so callers can fall back to the
 * guest dynamic linker.
 */
export function loadDynamicProgram(options: DynamicLoadOptions): DynamicLoadResult | null {
  const elf = parseElf(options.mainBytes);
  if (elf.type !== 3 || !elf.dynamic || !elf.interp?.includes('ld-musl')) return null;
  const main = parseDso(options.mainPath, options.mainBytes, true);
  const objects: Dso[] = [main];
  const byPath = new Map<string, Dso>([[main.path, main]]);
  const bySoname = new Map<string, Dso>();
  const byRequest = new Map<string, Dso>();
  if (main.soname) bySoname.set(main.soname, main);
  for (let index = 0; index < objects.length; index++) {
    const object = objects[index];
    for (const name of object.needed) {
      let dependency = byRequest.get(name) ?? bySoname.get(name);
      if (!dependency) {
        const loaded = options.loadLibrary(name);
        if (!loaded) throw new Error(`cannot find shared library ${name}`);
        dependency = byPath.get(loaded.path) ?? null;
        if (!dependency) {
          dependency = parseDso(loaded.path, loaded.bytes, false);
          byPath.set(loaded.path, dependency);
          if (dependency.soname) bySoname.set(dependency.soname, dependency);
          objects.push(dependency);
        }
        byRequest.set(name, dependency);
      }
      object.deps.push(dependency);
    }
  }

  // Validate every relocation and symbol reference before modifying memory.
  for (const object of objects) {
    for (const rel of object.relocations) {
      if (rel.type === R_X86_64_RELATIVE || rel.type === R_X86_64_NONE ||
          rel.type === R_X86_64_DTPMOD64) continue;
      if (!object.symbols[rel.symbol])
        throw new Error(`invalid relocation symbol in ${object.path}`);
      if (rel.type === R_X86_64_COPY) {
        const symbol = object.symbols[rel.symbol];
        if (!findDefinition(objects, symbol.name, object))
          throw new Error(`COPY symbol not found: ${symbol.name}`);
        continue;
      }
      const symbol = object.symbols[rel.symbol];
      const binding = symbol.info >> 4;
      if (!findDefinition(objects, symbol.name) &&
          binding !== STB_WEAK && binding !== STB_LOCAL)
        throw new Error(`symbol not found: ${symbol.name} (in ${object.path})`);
    }
  }

  mapDso(main, DYNAMIC_BASE, options);
  for (const object of objects) {
    if (object.isMain) continue;
    const minVaddr = object.elf.loads.reduce((min, p) =>
      p.vaddr < min ? p.vaddr : min, object.elf.loads[0].vaddr);
    const maxEnd = object.elf.loads.reduce((max, p) => {
      const end = p.vaddr + BigInt(p.memsz);
      return end > max ? end : max;
    }, 0n);
    const minAligned = minVaddr & ~(PAGE - 1n);
    const span = alignUp(maxEnd - minAligned, PAGE);
    const mapStart = options.allocate(span);
    const bias = mapStart - minAligned;
    mapDso(object, bias, options);
    options.onMapped(object.path, bias, object.bytes.length);
  }

  for (const object of objects) applyRelr(object, options.memory);
  const copies: Array<{ dso: Dso; rel: Relocation }> = [];
  for (const object of objects) {
    if (object.isMain) continue;
    applyRelocations(object, objects, options.memory, copies);
  }
  applyRelocations(main, objects, options.memory, copies);
  applyCopies(objects, copies, options.memory);
  setupThreadPointer(options, objects);
  return {
    entry: DYNAMIC_BASE + main.elf.entry,
    libraries: objects.slice(1).map((object) => object.path),
  };
}
