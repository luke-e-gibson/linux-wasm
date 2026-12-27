const assets = new Map();
const modules = new Map();
let assetLoader = null;

/** Override asset reads for the Node precompiler; browser callers use fetch. */
export function setAssetLoader(loader) {
  if (typeof loader !== 'function') throw new TypeError('asset loader must be a function');
  assetLoader = loader;
  assets.clear();
  modules.clear();
}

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
    if (assetLoader) return new Uint8Array(await assetLoader(name));
    const res = await fetch(`${import.meta.env.BASE_URL}remill/${name}`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });
}

export function loadWasmModule(name, url) {
  return cached(modules, name, async () => {
    if (assetLoader)
      return WebAssembly.compile(await assetLoader(name, url));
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
