import { lift } from './remill.js';
import { compile } from './compile.js';
import { loadElf } from './linux.js';

async function translate(code, pc, base) {
  // Lift from a window around pc. Calls that leave it become imports.
  const at = Number(pc - code.addr);
  if (at < 0 || at >= code.bytes.length) throw new Error(`0x${pc.toString(16)} is not code`);
  const start = Math.max(0, at - 4096);
  const bytes = code.bytes.subarray(start, at + 16384);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const ir = await lift(hex, Number(code.addr) + start, Number(pc));
  return compile(ir, `sub_${pc.toString(16)}`, base);
}

/** Function names from the symbol table, for the log (empty if stripped). */
function symbols(v) {
  const names = new Map();
  const u64 = (o) => Number(v.getBigUint64(o, true));
  const section = (i) => u64(40) + i * v.getUint16(58, true);
  for (let i = 0; i < v.getUint16(60, true); i++) {
    const s = section(i);
    if (v.getUint32(s + 4, true) !== 2) continue; // SHT_SYMTAB
    const strings = u64(section(v.getUint32(s + 40, true)) + 24);
    for (let p = u64(s + 24); p < u64(s + 24) + u64(s + 32); p += 24) {
      if ((v.getUint8(p + 4) & 15) !== 2) continue; // STT_FUNC
      let name = '';
      for (let o = strings + v.getUint32(p, true); v.getUint8(o); o++)
        name += String.fromCharCode(v.getUint8(o));
      names.set(v.getBigUint64(p + 8, true), name);
    }
  }
  return names;
}

/** Run an ELF, translating each function the first time it is called. */
export function runElf(buf, out = console.log, argv = ['program']) {
  if (!crossOriginIsolated) throw new Error('set the COOP and COEP headers in vite.config');
  const { entry, code } = loadElf(buf);
  const v = new DataView(buf);
  const segments = [];
  const names = symbols(v);
  const phoff = v.getBigUint64(32, true);
  let phdr = {}, count = 0, total = 0;
  for (let i = 0; i < v.getUint16(56, true); i++) {
    const p = Number(v.getBigUint64(32, true)) + i * v.getUint16(54, true);
    if (v.getUint32(p, true) !== 1) continue;
    // The program headers are mapped by the segment that starts at file offset 0.
    if (v.getBigUint64(p + 8, true) === 0n)
      phdr = { addr: v.getBigUint64(p + 16, true) + phoff, count: BigInt(v.getUint16(56, true)) };
    segments.push({
      addr: v.getBigUint64(p + 16, true),
      bytes: new Uint8Array(buf, Number(v.getBigUint64(p + 8, true)),
        Number(v.getBigUint64(p + 32, true))),
    });
  }
  const ctrl = new Int32Array(new SharedArrayBuffer(8));
  const shared = new Uint8Array(new SharedArrayBuffer(16 << 20));
  const worker = new Worker(new URL('./guest-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const done = (fn, value) => { worker.terminate(); fn(value); };
    worker.onerror = (e) => done(reject, new Error(e.message));
    worker.onmessage = async ({ data }) => {
      if (data.type === 'out') out(data.text);
      else if (data.type === 'exit') {
        out(`Compiled ${count} functions in ${(total / 1000).toFixed(1)}s`);
        done(resolve, data.status);
      }
      else if (data.type === 'error') done(reject, new Error(data.message));
      else {
        try {
          // The total isn't known up front: functions are found as they're called.
          const label = `${names.get(data.pc) ?? 'function'} (0x${data.pc.toString(16)})`;
          out(`Compiling #${++count}: ${label}`);
          const started = performance.now();
          const wasm = await translate(code, data.pc, data.base);
          const ms = performance.now() - started;
          total += ms;
          out(`Compiled #${count}: ${label} in ${ms.toFixed(0)}ms`);
          shared.set(wasm);
          ctrl[1] = wasm.length;
          Atomics.store(ctrl, 0, 1);
        } catch (e) {
          console.error(e);
          Atomics.store(ctrl, 0, 2);
        }
        Atomics.notify(ctrl, 0);
      }
    };
    worker.postMessage({ segments, entry, phdr, argv, ctrl, code: shared });
  });
}
