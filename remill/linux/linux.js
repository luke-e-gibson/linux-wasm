/** Load a static, non-PIE x86-64 ELF into a guest memory map. */
export function loadElf(buf) {
  const v = new DataView(buf);
  if (v.getUint32(0) !== 0x7f454c46 || v.getUint8(4) !== 2 || v.getUint16(18, true) !== 62)
    throw new Error('not an x86-64 ELF');
  if (v.getUint16(16, true) !== 2) throw new Error('need a static non-PIE executable');
  const entry = v.getBigUint64(24, true);
  const phoff = Number(v.getBigUint64(32, true));
  const memory = new Map();
  let code;
  for (let i = 0; i < v.getUint16(56, true); i++) {
    const p = phoff + i * v.getUint16(54, true);
    if (v.getUint32(p, true) !== 1) continue; // PT_LOAD only
    const offset = Number(v.getBigUint64(p + 8, true));
    const addr = v.getBigUint64(p + 16, true);
    const bytes = new Uint8Array(buf, offset, Number(v.getBigUint64(p + 32, true)));
    bytes.forEach((b, j) => memory.set(addr + BigInt(j), b)); // bss reads as 0
    if (v.getUint32(p + 4, true) & 1) code = { addr, bytes }; // executable
  }
  return { entry, memory, code };
}
