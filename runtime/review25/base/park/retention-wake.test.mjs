import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RetentionWaker } from './retention-wake.mjs';
import { positionMap } from './retention-layout.mjs';

function fixture(t, agent = 'omp') {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-wake-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const pane = { pane_id: 'p', terminal_id: 'terminal', tab_id: 'p', workspace_id: 'w',
    agent: `parked-${agent}`, tokens: { parked_session_id: 'session' } };
  const marker = { pane_id: 'm', terminal_id: 'marker', tab_id: 'm', workspace_id: 'w',
    tokens: { sidebar_separator: 'workspace-retention' } };
  const snapshot = { panes: [marker, pane], tabs: ['m', 'p'].map(tab_id => ({ tab_id, workspace_id: 'w' })) };
  const record = { status: 'parked', pane, waiter: { pid: 123 }, parked_at: 'first' };
  fs.mkdirSync(path.join(runtime, 'parked'));
  const save = () => fs.writeFileSync(path.join(runtime, 'parked', 'session.json'), JSON.stringify(record));
  save();
  const calls = [];
  const context = { runtime, separator: 'marker', screen: '> ', snapshot, record, save, calls };
  context.pipe = { call: async method => method === 'session.snapshot'
    ? { snapshot: context.snapshot } : { read: { text: context.screen } } };
  context.send = async (...args) => calls.push(args);
  context.waker = () => new RetentionWaker(context);
  return context;
}

for (const agent of ['codex', 'claude', 'omp']) {
  test(`${agent}: below wakes once across repeated events and listener restart`, async t => {
    const f = fixture(t, agent);
    const w = f.waker();
    await w.reconcile(f.snapshot);
    await w.reconcile(f.snapshot);
    await f.waker().reconcile(f.snapshot);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][3], `parked-${agent}`);
    f.record.parked_at = 'second'; f.save();
    await w.reconcile(f.snapshot);
    assert.equal(f.calls.length, 2);
  });
}

test('above, missing separator, active and changed journal never receive Enter', async t => {
  const f = fixture(t);
  f.snapshot.tabs.reverse();
  await f.waker().reconcile(f.snapshot);
  f.snapshot.tabs.reverse();
  f.snapshot.panes[0].tokens = {};
  assert.equal(positionMap(f.snapshot).get('terminal').below, false);
  await new RetentionWaker({ ...f, separator: 'absent' }).reconcile(f.snapshot);
  f.record.status = 'awake'; f.save();
  await f.waker().reconcile(f.snapshot);
  f.record.status = 'parked'; f.save();
  f.snapshot.panes[1].agent = 'omp';
  await f.waker().reconcile(f.snapshot);
  assert.equal(f.calls.length, 0);
});

test('moving back above during reconciliation cancels wake', async t => {
  const f = fixture(t);
  f.pipe.call = async () => {
    const copy = structuredClone(f.snapshot); copy.tabs.reverse();
    return { snapshot: copy };
  };
  await f.waker().reconcile(f.snapshot);
  assert.equal(f.calls.length, 0);
});

test('parked input is never submitted and a failed send is not replayed', async t => {
  const f = fixture(t);
  f.screen = '> unsent draft';
  await f.waker().reconcile(f.snapshot);
  assert.equal(f.calls.length, 0);
  f.screen = '> ';
  f.send = async () => { f.calls.push('attempt'); throw new Error('test failure'); };
  await assert.rejects(f.waker().reconcile(f.snapshot), /test failure/);
  await f.waker().reconcile(f.snapshot);
  assert.equal(f.calls.length, 1);
});

test('a parked spawned child below the line is not woken by its position', async t => {
  const f = fixture(t, 'codex');
  const parent = { pane_id: 'q', terminal_id: 'parent', tab_id: 'q', workspace_id: 'w',
    agent: 'claude', agent_status: 'working', agent_session: { value: 'parent-session' } };
  f.snapshot.panes.push(parent);
  f.snapshot.tabs.push({ tab_id: 'q', workspace_id: 'w' });
  f.snapshot.panes[1].tokens.spawned_by = 'parent-session';
  await f.waker().reconcile(f.snapshot);
  assert.equal(f.calls.length, 0);
});
