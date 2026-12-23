// Browser wrapper for the web build of remill-lift.
import createRemill from './remill-lift-22.js';

// Must match the path compiled into the binary.
const DIR = '/opt/remill/share/remill/22/semantics';
let semantics;

async function loadSemantics() {
  const res = await fetch(`${import.meta.env.BASE_URL}remill/amd64.bc`);
  if (!res.ok) throw new Error(`amd64.bc: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] !== 0x42 || bytes[1] !== 0x43) throw new Error('amd64.bc is not LLVM bitcode');
  return bytes;
}

/** Lift amd64 machine code (hex string) to LLVM IR text. */
export async function lift(hex, address = 0x1000, entry = address) {
  const bc = await (semantics ??= loadSemantics());
  const log = [];
  // A fresh instance per call, because main() is not written to run twice.
  const mod = await createRemill({
    print: (s) => log.push(s),
    printErr: (s) => log.push(s),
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
