import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';

const minute = 60_000;
function fixture(clock) {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-scope-test-'));
  const store = new Store(join(dir, 'graph.sqlite3'), { clock });
  let serial = 0;
  const command = (type, payload) => applyInteraction(store, { id: `scope-${++serial}`, type, payload });
  return { store, command, cleanup: () => { store.close(); rmSync(dir, { recursive: true }); } };
}

test('a quick merge keeps new cards and its session inside the task it merged', async () => {
  const { store, command, cleanup } = fixture(Date.now);
  const source = { source: 'web', conversationId: 'TEST-ONLY-scope' };
  command('presence', { ...source, state: 'open' });
  command('capture', { ...source, messages: [{ id: 'm1', role: 'assistant', text: 'TEST ONLY' }] });
  command('SG_CREATE_NODE', { id: 'outer', title: 'Outer' });
  command('SG_CREATE_NODE', { id: 'radar', title: 'Radar', parentId: 'outer' });
  command('SG_CREATE_NODE', { id: 'elsewhere', title: 'Elsewhere', parentId: 'outer' });
  const own = store.row('sessions', source.conversationId).data.nodeId;
  command('SG_REPARENT_NODE', { nodeId: own, targetId: 'radar', position: 'inside' });
  store.apply([{ entity: 'sessions', id: source.conversationId, expectedVersion: store.row('sessions', source.conversationId).version,
    data: { ...store.row('sessions', source.conversationId).data, nodeId: 'radar', inbox: false } }]);
  let round = 0;
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', async run() {
    round++;
    // Round 1: the model files a new card next to the task and moves the session there.
    // Round 2: it tries to move the session to an existing card outside the task.
    return round === 1 ? { projected: true, ops: [
      { entity: 'nodes', id: 'sibling-new', data: { id: 'sibling-new', title: 'New sibling', parentId: 'outer', type: 'Task' } },
      { entity: 'sessions', id: source.conversationId, nodeId: 'sibling-new' },
    ] } : { projected: true, ops: [{ entity: 'sessions', id: source.conversationId, nodeId: 'elsewhere' }] };
  } } });
  try {
    await jobs.ensureFresh('radar', 'focus');
    assert.equal(store.row('nodes', 'sibling-new').data.parentId, 'radar');
    assert.equal(store.row('sessions', source.conversationId).data.nodeId, 'sibling-new');
    command('capture', { ...source, messages: [{ id: 'm2', role: 'assistant', text: 'TEST ONLY 2' }] });
    await jobs.ensureFresh('radar', 'focus');
    assert.equal(round, 2);
    assert.equal(store.row('sessions', source.conversationId).data.nodeId, 'sibling-new');
  } finally { await jobs.close(); cleanup(); }
});

test('quiet queue follows sessions bound under a queued task and does not repeat an empty merge', async () => {
  let now = new Date(2026, 11, 4, 12, 0).getTime();
  const { store, command, cleanup } = fixture(() => now), quiet = [], calls = [];
  const jobs = makeAIJobs({ store, now: () => now, queue: async () => ({ mainId: 'radar' }),
    onEvent: data => { if (data.reason === 'quiet-queue') quiet.push(data); },
    provider: { model: purpose => 'test-' + purpose, async run(purpose, ctx) {
      calls.push([purpose, ctx.reason ?? ctx.mode]);
      return { ops: [], priority: { orderedTaskIds: ['radar'] } };
    } } });
  const source = { source: 'web', conversationId: 'TEST-ONLY-quiet' };
  try {
    command('SG_CREATE_NODE', { id: 'radar', title: 'Radar' });
    command('SG_CREATE_NODE', { id: 'child', title: 'Child', parentId: 'radar' });
    command('presence', { ...source, state: 'open' });
    command('capture', { ...source, messages: [{ id: 'm1', role: 'assistant', text: 'TEST ONLY' }] });
    const session = store.row('sessions', source.conversationId);
    store.apply([{ entity: 'sessions', id: source.conversationId, expectedVersion: session.version,
      data: { ...session.data, nodeId: 'child', inbox: false } }]);
    now += 11 * minute; await jobs.tick({ wait: true });
    assert.equal(quiet.length, 1);
    assert.equal(quiet[0].taskId, 'radar');
    assert.equal(quiet[0].batches, 1);
    // A newer reply time with no new imported message: one empty check, then quiet.
    const bumped = store.row('sessions', source.conversationId);
    store.apply([{ entity: 'sessions', id: source.conversationId, expectedVersion: bumped.version,
      data: { ...bumped.data, latestReplyAt: now + 1 } }]);
    now += 11 * minute; await jobs.tick({ wait: true });
    now += minute; await jobs.tick({ wait: true });
    now += minute; await jobs.tick({ wait: true });
    assert.equal(quiet.length, 2);
    assert.equal(quiet[1].batches, 0);
  } finally { await jobs.close(); cleanup(); }
});
