import assert from 'node:assert/strict';
import test from 'node:test';
import { MovementState } from './movement-state.mjs';

test('a drag during async preflight is not consumed with an older snapshot', () => {
  const state = new MovementState();
  const below = new Map([['omp', { above: false }]]);
  const above = new Map([['omp', { above: true }]]);
  state.settle(below);
  const batch = state.take();
  state.record({ event: 'tab_moved', data: { tab_id: 'omp' } });
  state.settle(above);
  assert.equal(batch.length, 0);
  assert.equal(state.positions, below);
  assert.equal(state.take().length, 1);
  assert.equal(state.positions.get('omp').above, false);
  state.settle(above);
  assert.equal(state.positions.get('omp').above, true);
});

test('layout snapshots can commit once all queued movements were reconciled', () => {
  const state = new MovementState();
  const snapshot = new Map([['claude', { above: true }]]);
  state.record({ event: 'tab_moved' });
  state.take();
  state.settle(snapshot);
  assert.equal(state.positions, snapshot);
  assert.deepEqual(state.take(), []);
});
