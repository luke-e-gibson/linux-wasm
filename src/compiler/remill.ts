// Browser wrapper for the web build of remill-lift.
import createRemill from '../wasm/remill-lift-22.js';
import { createWasmInstantiator, loadAsset, loadWasmModule } from './wasm.ts';

// Must match the path compiled into the binary.
const DIR = '/opt/remill/share/remill/22/semantics';
let semantics;

function loadSemantics() {
  return loadAsset('amd64.bc').then((bytes) => {
    if (bytes[0] !== 0x42 || bytes[1] !== 0x43) throw new Error('amd64.bc is not LLVM bitcode');
    return bytes;
  });
}

/** Lift amd64 machine code (hex string) to LLVM IR text. */
export async function lift(hex, address = 0x1000, entry = address) {
  const [bc, wasmModule] = await Promise.all([
    semantics ??= loadSemantics(),
    loadWasmModule('remill-lift-22.wasm', new URL('../remill/remill-lift-22.wasm', import.meta.url)),
  ]);
  const log = [];
  // A fresh instance per call, because main() is not written to run twice.
  const mod = await createRemill({
    print: (s) => log.push(s),
    printErr: (s) => log.push(s),
    instantiateWasm: createWasmInstantiator(wasmModule),
  });
  mod.FS.mkdirTree(DIR);
  mod.FS.writeFile(`${DIR}/amd64.bc`, bc);
  const code = mod.callMain([
    '--arch', 'amd64', '--address', String(address),
    '--entry_address', String(entry), '--bytes', hex, '--ir_out', '/tmp/out.ll',
  ]);
  if (code !== 0) throw new Error(log.join('\n'));
  return mod.FS.readFile('/tmp/out.ll', { encoding: 'utf8' });
}
