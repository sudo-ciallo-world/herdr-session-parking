import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { graphUi } from '../ui-reads.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { planBackfill } from '../tools/fu4-backfill.mjs';

function fixture(t) {
  const s = new Store(':memory:');
  t.after(() => s.close());
  return s;
}
const node = (id, type, parentId = null, extra = {}) => ({ entity: 'nodes', id, expectedVersion: 0,
  data: { id, type, parentId, title: id, status: 'unfinished', visible: true, ...extra } });
const read = (s, id) => s.row('nodes', id).data;
const set = (s, id, changes) => applyInteraction(s, { id, type: 'SG_SET_ACCEPTANCE',
  payload: { changes: Object.entries(changes).map(([nodeId, accepted]) => ({ nodeId, accepted })) } });

test('branch acceptance preserves both forms of waiting and manually controlled tasks, and reopen regroups them', t => {
  const s = fixture(t);
  s.apply([node('project', 'Project'), node('normal', 'Task', 'project'),
    node('wait', 'Task', 'normal', { status: 'waiting' }), node('detail', 'Question', 'wait'),
    node('legacy-wait', 'Question', 'project', { user: { waiting: true } }),
    node('edited', 'Task', 'project', { user: { accepted: false } }),
    node('direct', 'Task', 'project', { status: 'waiting', user: { waiting: true } }),
    node('direct-child', 'NextAction', 'direct')]);
  applyInteraction(s, { id: 'create', type: 'SG_CREATE_NODE',
    payload: { id: 'custom-id', parentId: 'project', title: 'Manual task' } });
  set(s, 'close', { project: true, direct: true });
  for (const id of ['wait', 'detail', 'legacy-wait', 'edited', 'custom-id'])
    assert.ok(graphUi(s).graph.nodes[id], id);
  assert.equal(read(s, 'wait').parentId, null);
  assert.equal(read(s, 'wait').status, 'waiting');
  assert.equal(read(s, 'detail').parentId, 'wait');
  assert.equal(read(s, 'normal').status, 'completed');
  assert.equal(read(s, 'direct').status, 'completed');
  assert.equal(read(s, 'direct-child').status, 'completed');
  set(s, 'reopen', { project: false });
  assert.equal(read(s, 'wait').parentId, 'normal');
  assert.equal(read(s, 'custom-id').parentId, 'project');
  assert.equal(read(s, 'direct').status, 'completed');
  set(s, 'reopen-direct', { direct: false });
  assert.equal(read(s, 'direct').status, 'waiting');
  assert.equal(read(s, 'direct-child').status, 'unfinished');
  assert.equal(Object.hasOwn(read(s, 'normal').user, 'accepted'), false);
  set(s, 'close-again', { project: true });
  assert.equal(read(s, 'normal').status, 'completed');
  assert.equal(read(s, 'wait').status, 'waiting');
});

test('orphan backfill and phone completion skip manual status, explicit false, and waiting flags', t => {
  const s = fixture(t);
  s.apply([node('closed', 'Project', null, { status: 'completed', visible: false }),
    node('normal', 'Task', 'closed'), node('status', 'Task', 'closed', { user: { status: 'normal' } }),
    node('manual', 'Task', 'closed', { source: { createdBy: 'user' } }),
    node('false', 'Task', 'closed', { user: { waiting: false } }),
    node('waiting', 'Project', 'closed', { status: 'waiting' }),
    node('flag', 'Question', 'closed', { user: { waiting: true } }),
    node('phone', 'Task', null, { source: { inboxId: 'item' }, user: { accepted: false } }),
    { entity: 'meta', id: 'inbox:item', expectedVersion: 0, data: { id: 'item', completion: { at: 1 } } }],
  { deriveAcceptance: false });
  const plan = planBackfill(s.db);
  assert.deepEqual(plan.ops.map(op => op.id), ['normal']);
  s.apply(plan.ops, { seededInbox: plan.completedInboxIds });
  assert.equal(read(s, 'normal').status, 'completed');
  for (const id of ['status', 'manual', 'false', 'waiting', 'flag', 'phone']) {
    assert.equal(s.row('nodes', id).version, 1);
    assert.equal(read(s, id).visible, true);
  }
});

test('whole-graph projected writes cannot merge a protected task away', async t => {
  const s = fixture(t);
  const { data: card } = node('wait', 'Task', null, { status: 'waiting' });
  s.apply([node('wait', 'Task', null, { status: 'waiting' }),
    { entity: 'meta', id: 'merged:wait', expectedVersion: 0, data: { at: Date.now() - 1000 } }]);
  const jobs = makeAIJobs({ store: s, provider: { model: () => 'test', async run() {
    return { projected: true, ops: [{ entity: 'nodes', id: card.id, data: {
      ...card, visible: false, auto: { mergedInto: 'other' },
    } }] };
  } } });
  t.after(() => jobs.close());
  const result = await jobs.reorganize();
  assert.equal(result.conflicts, 1);
  assert.deepEqual(read(s, 'wait'), card);
});
