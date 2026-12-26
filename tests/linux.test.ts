import test from 'node:test';
import assert from 'node:assert/strict';

import { DYNAMIC_BASE, loadElf, planLoad } from '../src/runtime/linux.ts';

const PAGE = 0x1000n;

/** Minimal x86-64 ELF with one executable PT_LOAD and optional PT_INTERP. */
function makeElf({ type = 2, interp = null, entry = 0x1000n, size = 0x400 } = {}) {
  const interpBytes = interp ? new TextEncoder().encode(`${interp}\0`) : null;
  const phnum = interp ? 2 : 1;
  const headerSize = 64;
  const phentsize = 56;
  const interpOffset = 0x200;
  const loadOffset = 0x300;
  const total = loadOffset + size;
  const bytes = new Uint8Array(total);
  const v = new DataView(bytes.buffer);

  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  v.setUint16(16, type, true); // e_type: ET_EXEC / ET_DYN
  v.setUint16(18, 62, true); // EM_X86_64
  v.setUint32(20, 1, true);
  v.setBigUint64(24, entry, true);
  v.setBigUint64(32, BigInt(headerSize), true);
  v.setUint16(52, headerSize, true);
  v.setUint16(54, phentsize, true);
  v.setUint16(56, phnum, true);

  let ph = headerSize;
  if (interpBytes) {
    bytes.set(interpBytes, interpOffset);
    v.setUint32(ph, 3, true); // PT_INTERP
    v.setBigUint64(ph + 8, BigInt(interpOffset), true);
    v.setBigUint64(ph + 32, BigInt(interpBytes.length), true);
    ph += phentsize;
  }
  v.setUint32(ph, 1, true); // PT_LOAD
  v.setUint32(ph + 4, 5, true); // PF_R | PF_X
  v.setBigUint64(ph + 8, BigInt(loadOffset), true);
  v.setBigUint64(ph + 16, 0x1000n, true); // p_vaddr
  v.setBigUint64(ph + 32, BigInt(size), true);
  v.setBigUint64(ph + 40, BigInt(size), true);
  v.setBigUint64(ph + 48, PAGE, true);
  return bytes.buffer;
}

test('loads executable segments and program-header metadata from a static ELF', () => {
  const image = loadElf(makeElf());
  const executable = image.segments.find(({ addr, bytes: segment }) =>
    image.entry >= addr && image.entry < addr + BigInt(segment.length));

  assert.ok(executable);
  assert.equal(image.elfType, 2);
  assert.equal(image.code, executable);
  assert.equal(image.interp, null);
  assert.ok(image.phdr.addr > 0n);
  assert.ok(image.phdr.count > 0n);
});

test('parses PT_INTERP and plans a biased dynamic load with the interpreter', () => {
  const main = loadElf(makeElf({ type: 3, interp: '/lib/ld-musl-x86_64.so.1', entry: 0x100n }));
  assert.equal(main.elfType, 3);
  assert.equal(main.interp, '/lib/ld-musl-x86_64.so.1');

  const interp = loadElf(makeElf({ type: 3, entry: 0x80n, size: 0x200 }));
  const plan = planLoad(main, interp);
  assert.equal(plan.mainBias, DYNAMIC_BASE);
  assert.equal(plan.interpBias, DYNAMIC_BASE + 2n * PAGE);
  assert.equal(plan.entry, plan.interpBias + interp.entry);
  assert.equal(plan.phdr.addr, DYNAMIC_BASE + main.phdr.addr);
  assert.equal(plan.phdr.base, plan.interpBias);
  assert.equal(plan.phdr.entry, DYNAMIC_BASE + main.entry);
  assert.deepEqual(plan.segments.map((segment) => segment.addr),
    [DYNAMIC_BASE + 0x1000n, plan.interpBias + 0x1000n]);
});

test('rejects non-x86-64 and unsupported ELF images', () => {
  assert.throws(() => loadElf(new ArrayBuffer(64)), /not an x86-64 ELF/);
  const relocatable = makeElf({ type: 1 });
  assert.throws(() => loadElf(relocatable), /unsupported ELF type 1/);
});
