/** Read the loadable segments and executable section of a static x86-64 ELF. */
export function loadElf(buf) {
  const v = new DataView(buf);
  if (v.getUint32(0) !== 0x7f454c46 || v.getUint8(4) !== 2 || v.getUint16(18, true) !== 62)
    throw new Error('not an x86-64 ELF');
  if (v.getUint16(16, true) !== 2) throw new Error('need a static non-PIE executable');
  const entry = v.getBigUint64(24, true);
  const phoff = Number(v.getBigUint64(32, true));
  const programHeaderSize = v.getUint16(54, true);
  const programHeaderCount = v.getUint16(56, true);
  const segments = [];
  let code;
  let phdr = {};
  for (let i = 0; i < programHeaderCount; i++) {
    const p = phoff + i * programHeaderSize;
    if (v.getUint32(p, true) !== 1) continue; // PT_LOAD only
    const offset = Number(v.getBigUint64(p + 8, true));
    const addr = v.getBigUint64(p + 16, true);
    const bytes = new Uint8Array(buf, offset, Number(v.getBigUint64(p + 32, true)));
    const segment = { addr, bytes };
    segments.push(segment);
    if (offset === 0)
      phdr = { addr: addr + BigInt(phoff), count: BigInt(programHeaderCount) };
    if (v.getUint32(p + 4, true) & 1) code = segment;
  }
  if (!code) throw new Error('ELF has no executable segment');
  return { entry, segments, phdr, code };
}
