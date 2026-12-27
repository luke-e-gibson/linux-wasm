import test from 'node:test';
import assert from 'node:assert/strict';

import { TranspileStatus } from '../runtime/src/runtime/status.ts';

test('reports an executing phase with the active application name', () => {
  const status = new TranspileStatus();
  const shell = {};
  status.setLoading();
  status.setIdle('Ready');
  status.setExecuting(shell, 'sh');
  assert.deepEqual(
    { phase: status.snapshot().phase, message: status.snapshot().message },
    { phase: 'executing', message: 'sh' },
  );
  status.stopExecuting(shell);
  assert.equal(status.snapshot().phase, 'idle');
});

test('keeps translation activity ahead of execution and returns to execution afterward', () => {
  const status = new TranspileStatus();
  const shell = {};
  status.setExecuting(shell, 'sh');
  const activity = status.begin('Translating sub_1000...');
  assert.equal(status.snapshot().phase, 'active');
  assert.equal(status.snapshot().message, 'Translating sub_1000...');
  status.end(activity, 'Translated sub_1000');
  assert.equal(status.snapshot().phase, 'executing');
  assert.equal(status.snapshot().message, 'sh');
});

test('shows the most recently started process and falls back to its parent', () => {
  const status = new TranspileStatus();
  const shell = {};
  const child = {};
  status.setExecuting(shell, 'sh');
  status.setExecuting(child, 'lua');
  assert.equal(status.snapshot().message, 'lua');
  status.stopExecuting(child);
  assert.equal(status.snapshot().phase, 'executing');
  assert.equal(status.snapshot().message, 'sh');
  status.finish('Exited with status 0');
  assert.equal(status.snapshot().phase, 'idle');
});
