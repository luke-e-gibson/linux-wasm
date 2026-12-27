import test from 'node:test';
import assert from 'node:assert/strict';

import { functionCacheKey } from '../runtime/src/cache/function-cache.ts';

test('function cache keys distinguish binary, guest address, and module base', () => {
  const first = functionCacheKey('binary-a', 0x401000n, 65536);
  assert.equal(first, functionCacheKey('binary-a', 0x401000n, 65536));
  assert.notEqual(first, functionCacheKey('binary-b', 0x401000n, 65536));
  assert.notEqual(first, functionCacheKey('binary-a', 0x401001n, 65536));
  assert.notEqual(first, functionCacheKey('binary-a', 0x401000n, 131072));
  assert.notEqual(first, 'wasm-v1:binary-a:401000:10000');
});
