import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';

const minute = 60_000;

test('sessions bound outside the queue are merged where they are already read, one task per tick', async () => {
  let now = new Date(2026, 11, 4, 12, 0).getTime();
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-loose-test-'));
  const store = new Store(join(dir, 'graph.sqlite3'), { clock: () => now });
  let serial = 0;
  const command = (type, payload) => applyInteraction(store, { id: `loose-${++serial}`, type, payload });
  const quiet = [];
  const jobs = makeAIJobs({ store, now: () => now, queue: async () => ({ mainId: 'main' }),
    onEvent: data => { if (data.reason === 'quiet-session') quiet.push(data); },
    provider: { model: purpose => 'test-' + purpose, async run() { return { ops: [], priority: { orderedTaskIds: ['main'] } }; } } });
  const bind = (id, nodeId, extra = {}) => {
    const s = store.row('sessions', id);
    store.apply([{ entity: 'sessions', id, expectedVersion: s.version, data: { ...s.data, nodeId, inbox: false, ...extra } }]);
  };
  const a = { source: 'web', conversationId: 'TEST-ONLY-loose-a' }, b = { source: 'web', conversationId: 'TEST-ONLY-loose-b' };
  try {
    command('SG_CREATE_NODE', { id: 'main', title: 'Main' });
    command('SG_CREATE_NODE', { id: 'thesis', title: 'Thesis' });
    command('SG_CREATE_NODE', { id: 'child', title: 'Child', parentId: 'thesis' });
    command('SG_CREATE_NODE', { id: 'side', title: 'Side' });
    command('presence', { ...a, state: 'open' });
    command('capture', { ...a, messages: [{ id: 'a1', role: 'assistant', text: 'TEST ONLY' }] });
    bind(a.conversationId, 'thesis');
    await jobs.ensureFresh('thesis', 'focus');
    assert.ok(store.row('meta', 'merged:thesis').data.through[a.conversationId]);
    // The session later moves to a child card and gets a new reply; b has never been merged anywhere.
    command('capture', { ...a, messages: [{ id: 'a2', role: 'assistant', text: 'TEST ONLY 2' }] });
    bind(a.conversationId, 'child', { latestReplyAt: now + 1 });
    command('presence', { ...b, state: 'open' });
    command('capture', { ...b, messages: [{ id: 'b1', role: 'assistant', text: 'TEST ONLY B' }] });
    bind(b.conversationId, 'side', { latestReplyAt: now + 2 });
    now += 11 * minute; await jobs.tick({ wait: true });
    assert.deepEqual(quiet.map(q => q.taskId), ['side']);
    now += minute; await jobs.tick({ wait: true });
    assert.deepEqual(quiet.map(q => q.taskId), ['side', 'thesis']);
    assert.equal(store.row('meta', 'merged:child') ?? null, null);
    assert.ok(quiet.every(q => q.batches === 1));
    // Nothing new: no further merges.
    now += minute; await jobs.tick({ wait: true });
    now += minute; await jobs.tick({ wait: true });
    assert.equal(quiet.length, 2);
  } finally { await jobs.close(); store.close(); rmSync(dir, { recursive: true }); }
});
