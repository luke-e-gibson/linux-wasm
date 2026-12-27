import test from 'node:test';
import assert from 'node:assert/strict';

import { compileFunctions } from '../runtime/src/compiler/precompile-functions.ts';

const emptyModule = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]);
const callModule = Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 4, 1, 96, 0, 0,
  2, 16, 1, 3, 101, 110, 118, 8, 115, 117, 98, 95, 51, 48, 48, 48, 0, 0,
]);

test('continues after a failed function and follows direct calls from the entry', async () => {
  const image = { code: { addr: 0x1000n, bytes: new Uint8Array(0x3001) } };
  const attempts = [];
  const failures = [];
  const { compiled, failures: summary, functions } = await compileFunctions(
    image,
    new Map([[0x1000n, 'entry'], [0x2000n, 'unsupported']]),
    [],
    async (_code, address) => {
      attempts.push(address);
      if (address === 0x1000n) return callModule;
      if (address === 0x2000n) throw new Error('unsupported instruction');
      return emptyModule;
    },
    () => {},
    (message) => failures.push(message),
  );

  assert.deepEqual(attempts, [0x1000n, 0x2000n, 0x3000n]);
  assert.deepEqual(compiled.map((fn) => fn.address), [0x1000n, 0x3000n]);
  assert.equal(summary.length, 1);
  assert.match(failures[0], /unsupported at 0x2000/);
  assert.equal(functions.get(0x3000n), 'sub_3000');
  assert.equal(new Set(compiled.map((fn) => fn.memoryBase)).size, compiled.length);
});
