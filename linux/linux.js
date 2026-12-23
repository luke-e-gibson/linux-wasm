import { lift } from './remill.js';
import { compile, run } from './compile.js';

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

class Exit { constructor(status) { this.status = status; } }

/** Run an ELF; calls `out` with anything written to stdout or stderr. */
export async function runElf(buf, out = console.log) {
  const { entry, memory, code } = loadElf(buf);
  const hex = Array.from(code.bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const ir = await lift(hex, Number(code.addr), Number(entry));
  const wasm = await compile(ir, `sub_${entry.toString(16)}`);
  const syscall = (nr, a, b, c) => {
    if (nr === 1n && (a === 1n || a === 2n)) { // write
      const bytes = new Uint8Array(Number(c));
      bytes.forEach((_, i) => (bytes[i] = memory.get(b + BigInt(i)) ?? 0));
      out(new TextDecoder().decode(bytes));
      return c;
    }
    if (nr === 60n || nr === 231n) throw new Exit(Number(a & 255n)); // exit
    out(`unimplemented syscall ${nr}\n`);
    return -38n; // -ENOSYS
  };
  try {
    const r = await run(wasm, { rsp: 0x7ffff000n }, memory, entry, { syscall });
    throw new Error(`stopped: exit kind ${r.exit} at 0x${r.nextPc.toString(16)}`);
  } catch (e) {
    if (e instanceof Exit) return e.status;
    throw e;
  }
}
