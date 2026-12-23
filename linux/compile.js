import createIrc from './irc.js';

const asset = async (name) => {
  const res = await fetch(`${import.meta.env.BASE_URL}remill/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

/** Compile lifted LLVM IR to a wasm module. `entry` is e.g. 'sub_1000'. */
export async function compile(ir, entry) {
  const log = [];
  const mod = await createIrc({ print: (s) => log.push(s), printErr: (s) => log.push(s) });
  mod.FS.writeFile('in.ll', ir);
  mod.FS.writeFile('runtime.o', await asset('runtime.o'));
  mod.FS.writeFile('builtins.a', await asset('builtins.a'));
  const code = mod.callMain(['in.ll', entry, 'runtime.o', 'builtins.a', 'out.wasm']);
  if (code !== 0) throw new Error(log.join('\n'));
  return mod.FS.readFile('out.wasm');
}

// Byte offsets of the amd64 registers in remill's State struct.
const names = ['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rsp', 'rbp',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'rip'];
const OFFSET = Object.fromEntries(names.map((n, i) => [n, 2216 + 16 * i]));

/** Run a compiled module once. Register values and addresses are BigInts;
 *  `memory` is a Map from guest address to byte and is updated in place. */
export async function run(wasm, regs = {}, memory = new Map(), pc = 0x1000n, imports = {}) {
  const env = {
    syscall: () => { throw new Error('no syscall handler'); },
    ...imports,
    read: (addr, size) => {
      let v = 0n;
      for (let i = size - 1; i >= 0; i--)
        v = (v << 8n) | BigInt(memory.get(BigInt.asUintN(64, addr + BigInt(i))) ?? 0);
      return v;
    },
    write: (addr, size, value) => {
      for (let i = 0; i < size; i++)
        memory.set(BigInt.asUintN(64, addr + BigInt(i)),
          Number(BigInt.asUintN(8, value >> BigInt(8 * i))));
    },
  };
  const { instance } = await WebAssembly.instantiate(wasm, { env });
  const x = instance.exports;
  const state = x.rt_state();
  let view = new DataView(x.memory.buffer);
  for (const [name, value] of Object.entries(regs))
    view.setBigUint64(state + OFFSET[name], BigInt.asUintN(64, value), true);
  x.rt_run(pc);
  view = new DataView(x.memory.buffer);
  return {
    regs: Object.fromEntries(names.map((n) => [n, view.getBigUint64(state + OFFSET[n], true)])),
    exit: x.rt_exit_kind(), // 1 = return, see runtime.c
    nextPc: BigInt.asUintN(64, x.rt_exit_pc()),
    memory,
  };
}
