const SLOT = 65536;
const MAX_WASM32_BYTES = 0x100000000;

export function inExecutableSegment(
  image: { code: { addr: bigint; bytes: { length: number } } },
  address: bigint) {
  return address >= image.code.addr &&
    address < image.code.addr + BigInt(image.code.bytes.length);
}

export async function compileFunctions(
  image: { code: { addr: bigint; bytes: { length: number } } },
  initialFunctions: Map<bigint, string>,
  ranges: any,
  translate: (code: any, address: bigint, memoryBase: number,
    ranges: any) => Promise<Uint8Array> | Uint8Array,
  onProgress: (...args: any[]) => void = console.log,
  onFailure: (message: string) => void = console.error) {
  const functions = new Map(initialFunctions);
  const ordered = [...functions].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
  if (!ordered.length) throw new Error('no executable functions found');
  if (ordered.length * SLOT + SLOT > MAX_WASM32_BYTES)
    throw new Error('function bases exceed the wasm32 runtime memory limit');

  const compiled = [];
  const failures = [];
  for (let index = 0; index < ordered.length; index++) {
    const [address, name] = ordered[index];
    const memoryBase = (index + 1) * SLOT;
    onProgress(index + 1, ordered.length, name);
    try {
      const bytes = await translate(image.code, address, memoryBase, ranges);
      compiled.push({ address, name, memoryBase, bytes });
      const module = new WebAssembly.Module(bytes);
      for (const { name: imported } of WebAssembly.Module.imports(module)) {
        const match = imported.match(/^sub_([0-9a-f]+)$/);
        if (!match) continue;
        const target = BigInt(`0x${match[1]}`);
        if (inExecutableSegment(image, target) && !functions.has(target)) {
          if ((ordered.length + 2) * SLOT > MAX_WASM32_BYTES)
            throw new Error('function bases exceed the wasm32 runtime memory limit');
          const targetName = functions.get(target) || `sub_${match[1]}`;
          functions.set(target, targetName);
          ordered.push([target, targetName]);
        }
      }
    } catch (error) {
      failures.push({ address, name, message: error.message });
      onFailure(`Failed ${name} at 0x${address.toString(16)}: ${error.message}`);
    }
  }
  return { compiled, failures, functions };
}
