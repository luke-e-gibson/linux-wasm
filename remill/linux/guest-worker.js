import { createGuest } from './guest.js';

self.onmessage = ({ data: { segments, entry, phdr, argv, ctrl, code } }) => {
  // Ask the page to lift and compile, and sleep until it has.
  const translate = (pc, base) => {
    Atomics.store(ctrl, 0, 0);
    self.postMessage({ type: 'translate', pc, base });
    Atomics.wait(ctrl, 0, 0);
    if (ctrl[0] !== 1) throw new Error(`translation failed at 0x${pc.toString(16)}`);
    return code.slice(0, ctrl[1]);
  };
  const out = (text) => self.postMessage({ type: 'out', text });
  try {
    const status = createGuest(segments, translate, out, phdr, argv).run(entry);
    self.postMessage({ type: 'exit', status });
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e.message ?? e) });
  }
};
