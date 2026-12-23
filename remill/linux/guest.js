// The runtime: guest memory, Remill intrinsics, syscalls and the dispatcher.
const STATE = 1024; // where remill's State struct lives in wasm memory
const SLOT = 65536; // memory given to each translated module
const R = { rax: 2216, rdx: 2264, rsi: 2280, rdi: 2296, rsp: 2312, rip: 2472,
  r10: 2376, r8: 2344, r9: 2360, fs: 2168, gs: 2152 };

export class Exit { constructor(status) { this.status = status; } }

/** `translate(pc, base)` must synchronously return wasm bytes. */
export function createGuest(segments, translate, out, phdr = {}, argv = ['program']) {
  const memory = new WebAssembly.Memory({ initial: 1024 });
  const pages = new Map();
  const funcs = new Map(); // guest address -> compiled function
  let slot = 1;
  // Guest heap. Pages are created zeroed on first touch.
  let brk = 0x10000000n, mapped = 0x20000000n;

  const page = (a) => {
    const key = a >> 12n;
    let p = pages.get(key);
    if (!p) pages.set(key, (p = new Uint8Array(4096)));
    return p;
  };
  const byte = (a) => page(a)[Number(a & 4095n)];
  const poke = (a, v) => { page(a)[Number(a & 4095n)] = v; };
  for (const { addr, bytes } of segments)
    bytes.forEach((b, i) => poke(addr + BigInt(i), b));

  const scratch = new DataView(new ArrayBuffer(8));
  const load = (a, n) => {
    for (let i = 0; i < 8; i++)
      scratch.setUint8(i, i < n ? byte(BigInt.asUintN(64, a + BigInt(i))) : 0);
    return scratch.getBigUint64(0, true);
  };
  const store = (a, n, v) => {
    scratch.setBigUint64(0, BigInt.asUintN(64, v), true);
    for (let i = 0; i < n; i++) poke(BigInt.asUintN(64, a + BigInt(i)), scratch.getUint8(i));
  };

  const state = () => new DataView(memory.buffer, STATE);
  const get = (r) => state().getBigUint64(R[r], true);
  const set = (r, v) => state().setBigUint64(R[r], BigInt.asUintN(64, v), true);

  function syscall() {
    const nr = get('rax'), a = get('rdi'), b = get('rsi'), c = get('rdx');
    if (nr === 1n && (a === 1n || a === 2n)) { // write
      const bytes = Uint8Array.from({ length: Number(c) }, (_, i) => byte(b + BigInt(i)));
      out(new TextDecoder().decode(bytes));
      return c;
    }
    if (nr === 20n && (a === 1n || a === 2n)) { // writev
      const parts = [];
      for (let i = 0n; i < c; i++) {
        const addr = load(b + 16n * i, 8), len = load(b + 16n * i + 8n, 8);
        for (let j = 0n; j < len; j++) parts.push(byte(addr + j));
      }
      out(new TextDecoder().decode(new Uint8Array(parts)));
      return BigInt(parts.length);
    }
    if (nr === 60n || nr === 231n) throw new Exit(Number(a & 255n));
    if (nr === 12n) return (brk = a > 0x10000000n ? a : brk); // brk
    if (nr === 9n) { // mmap: anonymous memory only, never reused
      if (!(get('r10') & 0x20n) || get('r10') & 0x10n) return -38n;
      const addr = mapped;
      mapped += (b + 4095n) & ~4095n;
      return addr;
    }
    if (nr === 10n || nr === 11n) return 0n; // mprotect, munmap
    if (nr === 158n) { // arch_prctl: thread-local storage base
      if (a === 0x1002n) set('fs', b);
      else if (a === 0x1001n) set('gs', b);
      else return -22n; // -EINVAL
      return 0n;
    }
    if (nr === 218n) return 1n; // set_tid_address: our only thread id
    if (nr === 16n) return -25n; // ioctl: -ENOTTY, stdout isn't a terminal
    
    //TEMP
    if (nr === 63n) return 0n; // uname: pretend to be Linux
    if (nr === 99n) return 0n; // getpid: pretend to be pid 0
    if (nr === 33n) return 0n; // access: pretend everything is accessible
    
    out(`unimplemented syscall ${nr}\n`);
    return -38n; // -ENOSYS
  }

  function dispatch(pc) {
    pc = BigInt.asUintN(64, pc);
    let f = funcs.get(pc);
    if (!f) {
      if ((slot + 1) * SLOT > memory.buffer.byteLength) throw new Error('out of module slots');
      const module = new WebAssembly.Module(translate(pc, slot++ * SLOT));
      const env = { memory };
      for (const imp of WebAssembly.Module.imports(module))
        if (imp.kind === 'function') env[imp.name] = resolve(imp.name);
      f = new WebAssembly.Instance(module, { env }).exports.__lifted_entry;
      funcs.set(pc, f);
    }
    f(STATE, pc, 0);
  }

  function resolve(name) {
    let m;
    if ((m = name.match(/^sub_([0-9a-f]+)$/))) {
      const target = BigInt(`0x${m[1]}`);
      return () => (dispatch(target), 0);
    }
    if ((m = name.match(/^__remill_read_memory_(f?)(\d+)$/))) {
      const [, float, bits] = m;
      return (_, a) => {
        const v = load(a, bits / 8);
        if (float) {
          scratch.setBigUint64(0, v, true);
          return bits === '32' ? scratch.getFloat32(0, true) : scratch.getFloat64(0, true);
        }
        return bits === '64' ? v : Number(v);
      };
    }
    if ((m = name.match(/^__remill_write_memory_(f?)(\d+)$/))) {
      const [, float, bits] = m;
      return (mem, a, v) => {
        if (float) {
          scratch[bits === '32' ? 'setFloat32' : 'setFloat64'](0, v, true);
          v = scratch.getBigUint64(0, true);
        }
        store(a, bits / 8, BigInt(v));
        return mem;
      };
    }
    if (name === '__remill_function_call' || name === '__remill_jump' ||
        name === '__remill_missing_block')
      return (_, pc, mem) => (dispatch(pc), mem);
    if (name === '__remill_function_return') return (_, pc, mem) => mem;
    if ((m = name.match(/^__remill_compare_exchange_memory_(8|16|32|64)$/))) {
      const bytes = Number(m[1]) / 8;
      // `ptr` points at the expected value, in wasm memory.
      return (mem, a, ptr, desired) => {
        const view = new Uint8Array(memory.buffer, ptr, bytes);
        const old = load(a, bytes);
        let expected = 0n;
        for (let i = bytes - 1; i >= 0; i--) expected = (expected << 8n) | BigInt(view[i]);
        if (old === expected) store(a, bytes, BigInt(desired));
        else for (let i = 0; i < bytes; i++) view[i] = Number((old >> BigInt(8 * i)) & 255n);
        return mem;
      };
    }
    if (name === '__remill_sync_hyper_call') return (_, mem) => mem;
    if (name === '__remill_async_hyper_call')
      return (_, pc, mem) => {
        set('rax', syscall());
        set('rip', pc + 2n); // resume after `syscall`
        return mem;
      };
    if (/^__remill_(flag_computation|compare)_/.test(name)) return (v) => v;
    if (name === '__remill_undefined_64') return () => 0n;
    if (/^__remill_undefined_/.test(name)) return () => 0;
    if (/^__remill_(barrier|atomic)_/.test(name)) return (mem) => mem;
    return (s, pc) => { throw new Error(`unsupported: ${name} (${pc?.toString(16)})`); };
  }

  return {
    run(entry) {
      // Initial Linux stack: argc, argv, envp, then the auxiliary vector.
      const sp = 0x7ffff000n, random = sp + 0x200n;
      let next = sp + 0x400n; // argument strings
      const args = argv.map((arg) => {
        const at = next;
        for (const ch of new TextEncoder().encode(`${arg}\0`)) poke(next++, ch);
        return at;
      });
      const words = [BigInt(args.length), ...args, 0n, 0n,
        3n, phdr.addr ?? 0n, 4n, 56n, 5n, phdr.count ?? 0n, // AT_PHDR, PHENT, PHNUM
        6n, 4096n, 25n, random, 0n, 0n]; // AT_PAGESZ, AT_RANDOM, AT_NULL
      words.forEach((w, i) => store(sp + 8n * BigInt(i), 8, w));
      set('rsp', sp);
      try {
        dispatch(entry);
      } catch (e) {
        if (e instanceof Exit) return e.status;
        throw e;
      }
      throw new Error('program returned without calling exit');
    },
  };
}
