import createIrc from './irc.js';

const asset = async (name) => {
  const res = await fetch(`${import.meta.env.BASE_URL}remill/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

/** Compile lifted IR to a module whose data and stack start at `base`. */
export async function compile(ir, entry, base) {
  const log = [];
  const mod = await createIrc({ print: (s) => log.push(s), printErr: (s) => log.push(s) });
  mod.FS.writeFile('in.ll', ir);
  mod.FS.writeFile('builtins.a', await asset('builtins.a'));
  const code = mod.callMain(['in.ll', entry, 'builtins.a', 'out.wasm', String(base)]);
  if (code !== 0) throw new Error(log.join('\n'));
  return mod.FS.readFile('out.wasm');
}
