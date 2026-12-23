const assets = new Map();
const modules = new Map();

function cached(cache, name, load) {
  let promise = cache.get(name);
  if (!promise) {
    promise = load().catch((error) => {
      if (cache.get(name) === promise) cache.delete(name);
      throw error;
    });
    cache.set(name, promise);
  }
  return promise;
}

export function loadAsset(name) {
  return cached(assets, name, async () => {
    const res = await fetch(`${import.meta.env.BASE_URL}remill/${name}`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });
}

export function loadWasmModule(name, url) {
  return cached(modules, name, async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return WebAssembly.compile(await res.arrayBuffer());
  });
}

export function createWasmInstantiator(module) {
  return (imports, receiveInstance) => {
    WebAssembly.instantiate(module, imports).then((instance) => {
      receiveInstance(instance, module);
    });
  };
}
