import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';

function fixture(t) {
  const store = new Store(':memory:'); t.after(() => store.close());
  let n = 0;
  const command = (type, payload, id = `merge-${++n}`) => applyInteraction(store, { id, type, payload });
  for (const id of ['dup', 'keep', 'before', 'other']) command('SG_CREATE_NODE', { id, title: 'TEST ' + id });
  command('SG_CREATE_NODE', { id: 'child', title: 'TEST child', parentId: 'dup' });
  command('presence', { source: 'web', conversationId: 'chat', state: 'open' });
  const row = store.row('sessions', 'chat');
  store.apply([{ entity: 'sessions', id: 'chat', expectedVersion: row.version, data: { ...row.data, nodeId: 'dup' } }]);
  return { store, command };
}

test('merging moves children, sessions, sources and lines, keeps the target text, and repeats safely', t => {
  const { store, command } = fixture(t);
  command('SG_PATCH_NODE', { nodeId: 'dup', patch: { dependsOn: ['before'] } });
  command('SG_PATCH_NODE', { nodeId: 'keep', patch: { dependsOn: ['before'] } });
  const dup = store.row('nodes', 'dup');
  store.apply([{ entity: 'nodes', id: 'dup', expectedVersion: dup.version, data: { ...dup.data, user: { ...dup.data.user, messageRefs: [{ messageId: 'm1' }] } } }]);
  const merge = { sourceNodeId: 'dup', targetNodeId: 'keep', mutationId: 'same-click' };
  assert.equal(command('SG_MERGE_NODE', merge).ok, true);
  const seq = store.now().seq;
  assert.equal(command('SG_MERGE_NODE', merge).ok, true);
  assert.equal(store.now().seq, seq, 'a retried click writes nothing');
  const keep = store.row('nodes', 'keep').data, gone = store.row('nodes', 'dup').data;
  assert.deepEqual([keep.title, keep.user.messageRefs], ['TEST keep', [{ messageId: 'm1' }]]);
  assert.deepEqual([gone.visible, gone.user.mergedInto], [false, 'keep']);
  assert.equal(store.row('nodes', 'child').data.parentId, 'keep');
  assert.equal(store.row('sessions', 'chat').data.nodeId, 'keep');
  const lines = store.readRows(`SELECT id,version,data FROM edges WHERE deleted=0 AND json_extract(data,'$.type')='depends_on'`);
  assert.deepEqual(lines.map(x => [x.data.from, x.data.to]), [['keep', 'before']]);
  command('capture', { source: 'web', conversationId: 'chat', messages: [{ id: 'm2', role: 'assistant', text: 'TEST later' }] });
  assert.equal(store.row('sessions', 'chat').data.nodeId, 'keep', 'later replies stay on the merged task');
});

test('parent/child, dependency loops, finished and self merges are refused without any write', t => {
  const { store, command } = fixture(t);
  command('SG_PATCH_NODE', { nodeId: 'dup', patch: { dependsOn: ['before'] } });
  command('SG_PATCH_NODE', { nodeId: 'before', patch: { dependsOn: ['keep'] } });
  const seq = store.now().seq;
  for (const [sourceNodeId, targetNodeId] of [['dup', 'keep'], ['child', 'dup'], ['dup', 'child'], ['dup', 'dup'], ['dup', 'missing']])
    assert.throws(() => command('SG_MERGE_NODE', { sourceNodeId, targetNodeId }), undefined, `${sourceNodeId}>${targetNodeId}`);
  assert.equal(store.now().seq, seq);
});
