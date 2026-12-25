import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { minimalistSync } from '../minimalist-sync.mjs';
import { graphUi } from '../ui-reads.mjs';

const endpoint = `http://127.0.0.1:${process.argv[2]}`;
const token = 't'.repeat(48); // Fixed by the isolated cloud test fixture.
const store = new Store(':memory:');
const sync = minimalistSync(store, { endpoint, token }, { onError(error) { throw error; } });
const request = async (path, data) => {
  const res = await fetch(endpoint + path, { headers: { Authorization: 'Bearer ' + token,
    ...(data && { 'Content-Type': 'application/json' }) },
  ...(data && { method: 'POST', body: JSON.stringify(data) }) });
  assert.equal(res.status, 200);
  return res.json();
};
const snapshot = finish => request('/api/v1/minimalist/import', { listKey: 'TEST-FU4',
  html: `<html><body><div class="content-item${finish ? ' finished' : ''}"><div class="content-text">TEST ONLY FU4</div></div></body></html>` });
const node = (id, type, parentId, extra = {}) => ({ entity: 'nodes', id, expectedVersion: 0,
  data: { id, type, parentId, visible: true, status: 'unfinished', ...extra } });
try {
  assert.equal((await snapshot(false)).added, 1);
  await sync.tick(1);
  const [item] = graphUi(store).inbox.items;
  assert.ok(item && !item.completion);
  store.apply([node('task', 'Task', null, { source: { inboxId: item.id } }), node('step', 'NextAction', 'task'),
    node('mixed', 'Question', null, { source: { inboxId: item.id },
      user: { messageRefs: [{ conversationId: 'web-fixture', messageId: 'fixture' }] } })]);
  assert.equal((await snapshot(true)).completed, 1);
  await sync.tick(300_002);
  const view = graphUi(store);
  assert.deepEqual(Object.keys(view.graph.nodes), ['mixed']);
  assert.equal(view.inbox.items[0].completion.source, 'minimalist_snapshot');
  assert.equal((await request('/api/v1/sync/pull')).commands.length, 0);
  console.log(JSON.stringify({ phoneImport: 200, completionCommitted: true, cascade: true, mixedPreserved: true, queueAcked: true }));
} finally {
  await sync.close();
  store.close();
}
