import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadElf } from '../src/runtime/linux.ts';

test('loads executable segments and program-header metadata from static ELF files', () => {
  const bytes = readFileSync(new URL('../public/hello.elf', import.meta.url));
  const image = loadElf(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const executable = image.segments.find(({ addr, bytes: segment }) =>
    image.entry >= addr && image.entry < addr + BigInt(segment.length));

  assert.ok(executable);
  assert.equal(image.code, executable);
  assert.ok(image.phdr.addr > 0n);
  assert.ok(image.phdr.count > 0n);
});
