import test from 'node:test';
import assert from 'node:assert/strict';

import { ProcessTableReader, ProcessTableWriter, PROCESS_TABLE_CAPACITY } from '../runtime/src/runtime/process-table.ts';
import { ProcFilesystem } from '../runtime/src/runtime/procfs.ts';

const decoder = new TextDecoder();

function text(node) {
  return decoder.decode(node.data);
}

test('shares process table snapshots between processes and tracks removals', () => {
  const buffer = new SharedArrayBuffer(PROCESS_TABLE_CAPACITY);
  const bootTime = Date.now() - 5000;
  const writer = new ProcessTableWriter(buffer, bootTime);
  writer.upsert({
    pid: 1, ppid: 0, pgid: 1, argv: ['/bin/sh', '-i'], imageId: '/bin/busybox',
  });
  writer.upsert({
    pid: 2, ppid: 1, pgid: 2, comm: 'ps', argv: ['ps'], imageId: '/bin/busybox',
  });

  const reader = new ProcessTableReader(buffer);
  let snapshot = reader.snapshot();
  assert.equal(snapshot.bootTime, bootTime);
  assert.deepEqual(snapshot.processes.map((process) => process.pid), [1, 2]);
  assert.equal(snapshot.processes[0].comm, 'sh');
  assert.equal(snapshot.processes[1].comm, 'ps');
  assert.equal(snapshot.processes[0].startTime >= 0, true);
  assert.equal(snapshot.processes[0].vsize > 0, true);
  assert.equal(snapshot.processes[0].rss > 0, true);

  writer.update(2, { pgid: 1, cwd: '/proc' });
  snapshot = reader.snapshot();
  assert.equal(snapshot.processes[1].pgid, 1);
  assert.equal(snapshot.processes[1].cwd, '/proc');

  writer.remove(2);
  snapshot = reader.snapshot();
  assert.deepEqual(snapshot.processes.map((process) => process.pid), [1]);
});

test('renders proc process directories, stat, cmdline, and top source files', () => {
  const buffer = new SharedArrayBuffer(PROCESS_TABLE_CAPACITY);
  const writer = new ProcessTableWriter(buffer, Date.now() - 2500);
  writer.upsert({
    pid: 1, ppid: 0, pgid: 1, argv: ['/bin/sh', '-i'], imageId: '/bin/busybox',
  });
  writer.upsert({
    pid: 4, ppid: 1, pgid: 4, comm: 'top', argv: ['top', '-b', '-n1'],
    imageId: '/bin/busybox', cwd: '/proc',
  });
  const reader = new ProcessTableReader(buffer);
  const proc = new ProcFilesystem(() => reader.snapshot(), () => 4);

  const rootChildren = proc.children('/proc').map((entry) => entry.name);
  assert.ok(rootChildren.includes('1'));
  assert.ok(rootChildren.includes('4'));
  assert.ok(rootChildren.includes('self'));
  assert.ok(rootChildren.includes('stat'));
  assert.ok(rootChildren.includes('meminfo'));
  assert.ok(rootChildren.includes('loadavg'));

  const selfStat = proc.resolve('/proc/self/stat');
  assert.equal(selfStat.path, '/proc/4/stat');
  const fields = text(selfStat.node).trim().split(' ');
  assert.equal(fields.length, 52);
  assert.equal(fields[0], '4');
  assert.equal(fields[1], '(top)');
  assert.equal(fields[2], 'R');
  assert.equal(fields[3], '1');
  assert.equal(fields[4], '4');
  assert.equal(fields[21], String(reader.snapshot().processes[1].startTime));
  assert.equal(fields[22], String(4 * 1024 * 1024));
  assert.equal(fields[23], '1024');

  const shStat = text(proc.resolve('/proc/1/stat').node).trim().split(' ');
  assert.equal(shStat[2], 'S');

  assert.equal(text(proc.resolve('/proc/1/cmdline').node), '/bin/sh\0-i\0');
  assert.equal(text(proc.resolve('/proc/4/cmdline').node), 'top\0-b\0-n1\0');
  assert.equal(text(proc.resolve('/proc/4/comm').node), 'top\n');
  assert.match(text(proc.resolve('/proc/4/status').node), /^Name:\ttop/m);
  assert.match(text(proc.resolve('/proc/4/status').node), /^Pid:\t4/m);
  assert.equal(proc.resolve('/proc/4/cwd').node.type, 'symlink');
  assert.equal(proc.resolve('/proc/4/cwd').node.target, '/proc');
  assert.equal(proc.resolve('/proc/999/stat'), null);

  const cpuStat = text(proc.resolve('/proc/stat').node);
  assert.match(cpuStat, /^cpu\s+\d+ \d+ \d+ \d+ \d+ \d+ \d+ \d+/m);
  assert.match(cpuStat, /^procs_running [01]$/m);
  const meminfo = text(proc.resolve('/proc/meminfo').node);
  assert.match(meminfo, /^MemTotal:\s+\d+ kB$/m);
  assert.match(meminfo, /^MemFree:\s+\d+ kB$/m);
  assert.match(meminfo, /^Cached:\s+\d+ kB$/m);
  assert.match(text(proc.resolve('/proc/loadavg').node), /^0\.00 0\.00 0\.00 2\/2 4\n$/);
  assert.match(text(proc.resolve('/proc/uptime').node), /^\d+\.\d\d \d+\.\d\d\n$/);
});
