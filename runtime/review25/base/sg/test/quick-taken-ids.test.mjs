import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';

const minute = 60_000;
const put = (store, entity, id, data) => ({ entity, id, data, expectedVersion: store.row(entity, id)?.version ?? 0 });
const card = (id, parentId, talk, extra = {}) => ({ id, type: 'NextAction', title: id, status: 'unfinished', visible: true, parentId,
  user: {}, auto: { title: id, parentId, messageRefs: talk ? [{ conversationId: talk, messageId: 'm' }] : [] }, ...extra });
function fixture(t, run) {
  const clock = { at: new Date(2026, 11, 23, 12, 0).getTime() };
  const dir = mkdtempSync(join(tmpdir(), 'sg-taken-ids-')), events = [];
  const store = new Store(join(dir, 'store.sqlite3'), { clock: () => clock.at });
  const provider = { model: () => 'test-only', run, mergeTaskPriority: before => ({ ...before, items: { ...before?.items,
    root: { importanceTier: 'medium', reason: 'test', source: 'quick' } } }) };
  const jobs = makeAIJobs({ store, now: () => clock.at, queue: async () => ({}), provider, onEvent: event => events.push(event) });
  t.after(async () => { await jobs.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.apply([
    put(store, 'nodes', 'root', { id: 'root', type: 'Task', title: 'root', status: 'unfinished', user: {}, auto: { title: 'root' } }),
    put(store, 'nodes', 'other', { id: 'other', type: 'Task', title: 'other', status: 'unfinished', user: {}, auto: { title: 'other' } }),
    put(store, 'sessions', 's', { source: 'herdr', state: 'idle', nodeId: 'root', inbox: false, latestReplyAt: clock.at }),
    put(store, 'messages', 'm0', { sourceId: 's', originalId: 'm0', position: 0, role: 'user', capturedAt: clock.at, text: 'TEST' }),
  ]);
  return { store, jobs, events, clock };
}

test('a card id already used elsewhere no longer throws the whole merge away', async t => {
  const f = fixture(t, async () => ({ projected: true, taskPriority: {}, ops: [
    { entity: 'nodes', id: 'same-talk', data: card('same-talk', 'root', 's') },
    { entity: 'nodes', id: 'under-same', data: card('under-same', 'same-talk', 's') },
    { entity: 'nodes', id: 'by-chance', data: card('by-chance', 'root', 's') },
    { entity: 'nodes', id: 'under-chance', data: card('under-chance', 'by-chance', 's') },
    { entity: 'nodes', id: 'removed', data: card('removed', 'root', 's') },
    { entity: 'nodes', id: 'fresh', data: card('fresh', 'root', 's') },
    { entity: 'edges', id: 'e1', data: { id: 'e1', type: 'prerequisite', from: 'by-chance', to: 'fresh' } },
    { entity: 'edges', id: 'e2', data: { id: 'e2', type: 'prerequisite', from: 'same-talk', to: 'fresh' } },
  ] }));
  const { store, jobs, events } = f;
  store.apply([put(store, 'nodes', 'same-talk', card('same-talk', 'other', 's')),
    put(store, 'nodes', 'by-chance', card('by-chance', 'other', 'another-talk')),
    put(store, 'nodes', 'removed', card('removed', 'root', 's'))]);
  store.apply([put(store, 'nodes', 'removed', null)]);
  const result = await jobs.ensureFresh('root', 'focus');
  assert.equal(result.batches, 1);
  assert.ok(!events.some(event => event.commitConflict));
  assert.equal(store.row('nodes', 'same-talk').data.parentId, 'other');
  assert.equal(store.row('nodes', 'by-chance').data.parentId, 'other');
  assert.equal(store.row('nodes', 'removed')?.data ?? null, null);
  assert.equal(store.row('nodes', 'fresh').data.parentId, 'root');
  assert.equal(store.row('nodes', 'under-same').data.parentId, 'root');
  const renamed = store.row('nodes', 'under-chance').data.parentId;
  assert.match(renamed, /^by-chance_[0-9a-f]{8}$/);
  assert.equal(store.row('nodes', renamed).data.parentId, 'root');
  assert.equal(store.row('edges', 'e1').data.from, renamed);
  assert.equal(store.row('edges', 'e2')?.data ?? null, null);
});

test('text recovered with old times is merged; a failing merge waits longer each time', async t => {
  let calls = 0, fail = false;
  const { store, jobs, clock } = fixture(t, async purpose => { if (purpose !== 'quick') return {}; calls++; if (fail) throw new Error('TEST'); return { projected: true, ops: [], taskPriority: {} }; });
  await jobs.ensureFresh('root', 'focus');
  assert.equal(calls, 1);
  const early = clock.at + 1000;
  // Another conversation keeps the sweep awake; s itself has no reply newer than the merge.
  clock.at += 30 * minute;
  store.apply([put(store, 'meta', 'merged:root', { ...store.row('meta', 'merged:root').data, at: clock.at }),
    put(store, 'nodes', 'side', { id: 'side', type: 'Task', title: 'side', status: 'unfinished', user: {}, auto: { title: 'side' } }),
    put(store, 'sessions', 'awake', { source: 'herdr', state: 'idle', nodeId: 'side', inbox: false, latestReplyAt: clock.at - 20 * minute })]);
  const idle = calls;
  await jobs.tick({ wait: true }); await jobs.tick({ wait: true });
  store.apply([put(store, 'messages', 'm1', { sourceId: 's', originalId: 'm1', position: 1, role: 'user', capturedAt: early, text: 'LATE' })]);
  await jobs.tick({ wait: true });
  assert.equal(store.row('meta', 'merged:root').data.through.s.captured[1], 1);
  assert.equal(calls, idle + 1);
  fail = true;
  store.apply([put(store, 'messages', 'm2', { sourceId: 's', originalId: 'm2', position: 2, role: 'user', capturedAt: early + 1, text: 'LATE 2' })]);
  const before = calls;
  for (let i = 0; i < 10; i++) { clock.at += minute; await jobs.tick({ wait: true }); }
  const quick = calls - before;
  assert.ok(quick >= 1 && quick <= 6, `${quick} calls in ten minutes`);
});
