import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { graphUi } from '../ui-reads.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { minimalistSync } from '../minimalist-sync.mjs';
import { planBackfill, inventory } from '../tools/fu4-backfill.mjs';

const fixture = t => { const s = new Store(':memory:'); t.after(() => s.close()); return s; };
const op = (entity, id, data, expectedVersion = 0) => ({ entity, id, data, expectedVersion });
const node = (id, type, parentId = null, extra = {}) => op('nodes', id,
  { id, type, parentId, status: 'unfinished', visible: true, ...extra });
const meta = (id, data) => op('meta', id, data);
const ref = (messageId, conversationId = 'ctg-inbox') => ({ conversationId, messageId });
const check = (s, id) => s.row('nodes', id).data;
const accept = (s, id, changes) => applyInteraction(s, { id, type: 'SG_SET_ACCEPTANCE', payload: { changes } });
const set = (nodeId, accepted = true) => ({ nodeId, accepted });

test('acceptance and undo follow the branch, lifting new questions and preserving prior independent completions', t => {
  const s = fixture(t);
  s.apply([node('t', 'Task'), node('q', 'Question', 't'), node('c', 'Decision', 'q'),
    node('n', 'NextAction', 'c', { nodeStatus: 'blocked' }),
    node('new', 'Question', 'n'), node('own', 'Conclusion', 'new'),
    node('prior', 'NextAction', 'c', { user: { accepted: true }, status: 'completed', visible: false })]);
  assert.equal(accept(s, 'close-conclusion', [set('c')]).ok, true);
  assert.equal(check(s, 'n').status, 'completed');
  assert.equal(check(s, 'new').parentId, 'q');
  assert.equal(check(s, 'own').status, 'unfinished');
  assert.equal(accept(s, 'reopen-conclusion', [set('c', false)]).ok, true);
  assert.equal(check(s, 'n').status, 'unfinished');
  assert.equal(check(s, 'n').nodeStatus, 'blocked');
  assert.equal(check(s, 'new').parentId, 'n');
  assert.equal(check(s, 'prior').status, 'completed');
  assert.equal(accept(s, 'close-task', [set('t')]).ok, true);
  assert.equal(check(s, 'own').status, 'completed');
  assert.equal(accept(s, 'reopen-task', [set('t', false)]).ok, true);
  assert.equal(check(s, 'own').status, 'unfinished');
  assert.equal(check(s, 'prior').status, 'completed');
});

test('explicit child list and retry are idempotent, including migrated rewards', t => {
  const s = fixture(t);
  s.apply([node('task', 'Task'), node('child', 'Question', 'task'), op('rewards', 'ctg:saved-rewards:v1',
    { value: [{ nodeId: 'task' }] })]);
  const changes = [set('child'), set('child'), set('task')];
  const first = accept(s, 'front', changes);
  assert.deepEqual(accept(s, 'front', changes), first);
  assert.equal(s.now().seq, first.seq);
  assert.equal(s.row('rewards', 'award:task-complete:task'), null);
  assert.equal(s.row('rewards', 'award:task-complete:child').version, 1);
  accept(s, 'restore', [set('task', false), set('child', false)]);
  accept(s, 'again', changes);
  const award = s.row('rewards', 'award:task-complete:child');
  assert.equal(award.version, 2);
  assert.equal(award.data.entry.revoked, true);
});

test('close and reopen of a bound web session use the same cascade', t => {
  const s = fixture(t);
  const presence = (id, state) => applyInteraction(s, { id, type: 'presence',
    payload: { source: 'web', conversationId: 'web-test', state } });
  presence('open', 'open');
  s.apply([node('child', 'Question', 'session:web-test')]);
  presence('close', 'closed');
  assert.equal(check(s, 'child').status, 'completed');
  presence('open-again', 'open');
  assert.equal(check(s, 'child').status, 'unfinished');
});

test('phone completion applies only after all inbox sources complete and never closes mixed provenance', async t => {
  const s = fixture(t);
  const item = id => ({ id, source: 'minimalist', text: id, listKey: 'fixture' });
  s.apply([node('direct', 'Task', null, { source: { inboxId: 'one' } }), node('desc', 'NextAction', 'direct'),
    node('multi', 'Question'), meta('refs:multi', { refs: [ref('one'), ref('two')] }),
    node('mixed', 'Task', null, { source: { inboxId: 'one' }, user: { messageRefs: [ref('x', 'web')] } }),
    node('bound', 'Task', null, { source: { inboxId: 'one' } }),
    op('sessions', 'herdr:test', { nodeId: 'bound', source: 'herdr' }),
    meta('inbox:one', item('one')), meta('inbox:two', item('two'))]);
  const event = id => ({ id: `event-${id}`, type: 'complete_inbox', payload: {
    ...item(id), snapshotRevision: 1, completedAt: Date.now(),
  } });
  let queue = [event('one'), { id: 'unrelated', type: 'complete_task' }];
  const acks = [];
  const sync = minimalistSync(s, { endpoint: 'http://127.0.0.1:1', token: 'test' },
    { request: async (url, input) => {
      if (url.endsWith('/pull')) return Response.json({ commands: queue });
      acks.push(JSON.parse(input.body).ids);
      return Response.json({ ok: true });
    } });
  t.after(() => sync.close());
  await sync.tick(1);
  assert.equal(check(s, 'desc').status, 'completed');
  assert.equal(check(s, 'multi').status, 'unfinished');
  assert.equal(check(s, 'mixed').status, 'unfinished');
  assert.equal(check(s, 'bound').status, 'unfinished');
  queue = [queue[0], event('two')];
  await sync.tick(300_002);
  assert.equal(check(s, 'multi').status, 'completed');
  assert.deepEqual(acks, [['event-one'], ['event-one', 'event-two']]);
});

test('graph UI suppresses disconnected branches and logs the count once per connectivity revision', t => {
  const s = fixture(t), events = [];
  s.apply([node('visible', 'Task'), node('hidden', 'Task', null, { visible: false }),
    node('question', 'Question', 'hidden'), node('step', 'NextAction', 'question'),
    op('edges', 'e', { from: 'visible', to: 'question' })]);
  const read = () => graphUi(s, event => events.push(event)).graph;
  assert.deepEqual(Object.keys(read().nodes), ['visible']);
  assert.deepEqual(read().edges, {});
  assert.deepEqual(events, [{ event: 'graph-ui-orphans-suppressed', count: 2 }]);
  s.apply([node('hidden', 'Task', null, { visible: true })].map(row => ({ ...row, expectedVersion: 1 })));
  assert.equal(Object.keys(read().nodes).length, 4);
});

test('backfill fails atomically, is repeatable, and grouped undo restores exact prior state', t => {
  const s = fixture(t);
  s.apply([node('closed', 'Task', null, { status: 'completed', visible: false })], { deriveAcceptance: false });
  s.apply([node('orphan', 'Question', 'closed'), node('child', 'NextAction', 'orphan'),
    node('phone', 'Task', null, { source: { inboxId: 'item' } }),
    meta('ctg:inbox:v1', { value: { items: [{ id: 'item', completion: { at: 1 } }] } })], { deriveAcceptance: false });
  const plan = planBackfill(s.db);
  const options = { groupId: 'fu4:test', atomic: true, seededInbox: plan.completedInboxIds };
  assert.throws(() => s.apply([...plan.ops, node('closed', 'Task')], options), /version_conflict/);
  assert.equal(inventory(s.db).orphans.length, 1);
  assert.throws(() => s.apply(plan.ops, { ...options, beforeCommit() { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(check(s, 'phone').status, 'unfinished');
  s.apply(plan.ops, options);
  assert.equal(inventory(s.db).orphans.length, 0);
  assert.equal(check(s, 'child').status, 'completed');
  const seq = s.now().seq;
  s.apply(planBackfill(s.db).ops, options);
  assert.equal(s.now().seq, seq);
  s.undoGroup('fu4:test');
  assert.equal(inventory(s.db).orphans.length, 1);
  assert.equal(check(s, 'phone').status, 'unfinished');
});

test('an unsuccessful whole graph call retains its changes and a successful retry is not replayed', async t => {
  const s = fixture(t), calls = [];
  s.apply([...['ok', 'scope', 'transient'].map(id => node(id, 'Task', null, { title: id })),
    ...['ok', 'scope', 'transient'].map(id => meta(`merged:${id}`, { at: Date.now() - 1000 }))]);
  const jobs = makeAIJobs({ store: s, provider: { model: () => 'test',
    async run(purpose, context) {
      calls.push(context.changes.map(([card]) => card?.[2]));
      if (calls.length === 1) throw new Error('transient');
      return { ops: [] };
    } } });
  t.after(() => jobs.close());
  await jobs.reorganize();
  assert.deepEqual(calls, [['ok', 'scope', 'transient']]);
  await jobs.reorganize();
  assert.deepEqual(calls, [['ok', 'scope', 'transient'], ['ok', 'scope', 'transient']]);
  await jobs.reorganize();
  assert.equal(calls.length, 2);
  s.apply([node('source-change', 'Question', 'scope', { title: 'source-change' })]);
  await jobs.reorganize();
  assert.deepEqual(calls.at(-1), ['source-change']);
});

test('large acceptance and reopen retain ordered history and one current version per affected node', t => {
  const s = fixture(t);
  const ids = Array.from({ length: 64 }, (_, n) => `step-${n}`);
  s.apply([node('t', 'Task'), ...ids.map(id => node(id, 'NextAction', 't'))]);
  s.tree();
  const start = s.now().seq;
  accept(s, 'many-close', [set('t')]);
  assert.equal(graphUi(s).graph.nodes.t, undefined);
  const changes = s.changes(start).rows;
  for (const id of ids) {
    const item = changes.find(change => change.entity === 'nodes' && change.id === id);
    assert.equal(JSON.parse(item.before_json).data.status, 'unfinished');
    assert.equal(JSON.parse(item.after_json).data.status, 'completed');
    assert.equal(s.row('nodes', id).version, 2);
  }
  assert.ok(changes.every((change, i) => change.seq === start + i + 1 && change.tx === changes[0].tx));
  accept(s, 'many-reopen', [set('t', false)]);
  assert.equal(Object.keys(graphUi(s).graph.nodes).length, 65);
  assert.ok(ids.every(id => s.row('nodes', id).version === 3));
});
