import createIrc from '../wasm/irc.js';
import { createWasmInstantiator, loadAsset, loadWasmModule } from './wasm.ts';

/** Compile lifted IR to a module whose data and stack start at `base`. */
export async function compile(ir, entry, base) {
  const log = [];
  const [wasmModule, builtins] = await Promise.all([
    loadWasmModule('irc.wasm', new URL('../remill/irc.wasm', import.meta.url)),
    loadAsset('builtins.a'),
  ]);
  const mod = await createIrc({
    print: (s) => log.push(s),
    printErr: (s) => log.push(s),
    instantiateWasm: createWasmInstantiator(wasmModule),
  });
  mod.FS.writeFile('in.ll', ir);
  mod.FS.writeFile('builtins.a', builtins);
  let code;
  try {
    code = mod.callMain(['in.ll', entry, 'builtins.a', 'out.wasm', String(base)]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error([log.join('\n'), message].filter(Boolean).join('\n'));
  }
  if (code !== 0) throw new Error(log.join('\n'));
  return mod.FS.readFile('out.wasm');
}
