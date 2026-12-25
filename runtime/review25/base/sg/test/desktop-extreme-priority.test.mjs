import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';
import { taskPriority } from '../sidebar-info.mjs';
import { effectiveUserPriority, normalizeUserPriority } from '../.candidate-extension/graph-core.js';

async function setup(t) {
  const store = new Store(':memory:');
  const normal = 'extension-test-credential-only';
  const desktop = 'native-overlay-test-credential';
  const server = makeServer({ store, token: normal, verifyPair: v => v === desktop });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const post = async (path, body, client = normal) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { 'X-Session-Graph-Token': client, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  const act = (type, id, payload, client) => post('/interaction', { type, id, payload }, client);
  return { store, post, act, desktop, node: id => store.row('nodes', id)?.data,
    award: id => store.row('rewards', 'award:task-complete:' + id) };
}

test('extreme is gated by native pairing and manual creation, survives sync and earns once', async t => {
  const { store, post, act, desktop, node, award } = await setup(t);
  const id = 'desktop:extreme-id';
  const record = { id: 'local1', node_id: id, title: '隔离验收', desktop_created: true, user_priority: 'extreme' };
  const send = (task, client) => post('/desktop-tasks', { tasks: [task] }, client);
  assert.equal((await send(record, desktop)).status, 422);
  record.priority_origin = 'overlay-create';
  assert.equal((await send(record)).status, 422);
  assert.equal(node(id), undefined);
  assert.equal((await send(record, desktop)).status, 200);
  assert.equal(effectiveUserPriority(node(id)), 'extreme');
  assert.equal(normalizeUserPriority('extreme'), '');
  assert.equal(store.taskList().tasks.find(row => row.id === id).priority, 'extreme');
  assert.equal(taskPriority(store, id).priority, 'extreme');
  assert.equal(store.panelSidebar().pending.find(row => row.nodeId === id).priority, 'extreme');
  const lowered = { ...node(id), user: { ...node(id).user, priority: 'high' } };
  assert.equal((await post('/operation', { id: 'raw-edit', ops: [{ entity: 'nodes', id, expectedVersion: 1, data: lowered }] })).status, 422);
  assert.equal((await send({ ...record, user_priority: 'high' }, desktop)).status, 200);
  assert.equal((await act('SG_PATCH_NODE', 'p1', { nodeId: id, patch: { priority: 'high' } })).status, 422);
  assert.equal((await act('SG_PATCH_NODE', 'p2', { nodeId: id, patch: { title: '修改标题', priority: 'extreme' } })).status, 200);
  assert.equal(node(id).user.priority, 'extreme');
  assert.equal(award(id)?.data, undefined);
  for (const op of ['accept', 'accept', 'again']) {
    assert.equal((await act('SG_COMPLETE_MANUALLY', op, { nodeId: id })).status, 200);
    assert.equal(award(id).version, 1);
    assert.equal(award(id).data.entry.rewardMinutes, 60);
    assert.equal(award(id).data.entry.tier, 'extreme');
    assert.equal(node(id).ratingAcceptance.source, 'sg');
  }
  assert.equal((await act('SG_SET_ACCEPTANCE', 'reopen', { nodeIds: [id], accepted: false })).status, 200);
  assert.equal(award(id).data.entry.revoked, true);
});

test('completed and waiting creates require paired desktop; waiting has no early award', async t => {
  const { act, desktop, node, award } = await setup(t);
  for (const mode of ['waiting', 'completed']) {
    const id = 'desktop:' + mode;
    const item = { id, title: '隔离' + mode, priority: 'extreme', priorityOrigin: 'overlay-create' };
    const cmd = mode === 'waiting' ? 'SG_CREATE_WAITING_TASKS' : 'SG_CREATE_DESKTOP_COMPLETED';
    const payload = mode === 'waiting' ? { items: [item] } : { ...item, nodeId: id, ratingIntent: 'manual-task' };
    assert.equal((await act(cmd, mode, payload)).status, 422);
    assert.equal((await act(cmd, mode, payload, desktop)).status, 200);
    assert.equal(node(id).user.priority, 'extreme');
    if (mode === 'waiting') {
      assert.equal(award(id)?.data, undefined);
      assert.equal((await act('SG_COMPLETE_MANUALLY', 'focusflow-waiting-accept:1',
        { nodeId: id, ratingIntent: 'manual-task' }, desktop)).status, 200);
    }
    assert.equal(award(id).data.entry.tier, 'extreme');
    assert.equal(award(id).data.entry.rewardMinutes, 60);
    assert.equal(node(id).ratingAcceptance.source, 'focusflow');
  }
});

test('SG generic create, patch, raw import and AI do not gain a new grant', async t => {
  const { store, post, act, desktop, node, award } = await setup(t);
  const id = 'desktop:ordinary';
  assert.equal((await act('SG_CREATE_NODE', 'forged', { title: '无权', priority: 'extreme' }, desktop)).status, 422);
  assert.equal((await act('SG_CREATE_NODE', 'ordinary', { id, title: '普通' })).status, 200);
  assert.equal((await act('SG_PATCH_NODE', 'raise', { nodeId: id, patch: { priority: 'extreme' } })).status, 422);
  const forged = { ...node(id), user: { priority: 'extreme' }, source: { createdBy: 'desktop' } };
  assert.equal((await post('/operation', { id: 'raw', ops: [{ entity: 'nodes', id, expectedVersion: 1, data: forged }] })).status, 422);
  assert.equal((await post('/operation', { id: 'raw-award', ops: [{ entity: 'rewards', id: 'award:raw', expectedVersion: 0,
    data: { entry: { tier: 'extreme' } } }] })).status, 422);
  store.apply([{ entity: 'meta', id: 'graph:priority', expectedVersion: 0, data: {
    value: { items: { [id]: { importanceTier: 'extreme', aiImportanceTier: 'extreme' } } }
  } }]);
  assert.equal(taskPriority(store, id).priority, null);
  assert.equal((await act('SG_COMPLETE_MANUALLY', 'done', { nodeId: id })).status, 200);
  assert.equal(award(id).data.entry.tier, 'low');
  assert.equal(award(id).data.entry.rewardMinutes, undefined);
});

test('paired overlay manual edit can raise any task to extreme and lower it back', async t => {
  const { act, desktop, node, award } = await setup(t);
  const id = 'desktop:editable-1';
  assert.equal((await act('SG_CREATE_NODE', 'create-ed', { id, title: '普通任务' })).status, 200);
  assert.equal((await act('SG_PATCH_NODE', 'forged-origin', { nodeId: id, priorityOrigin: 'overlay-edit', patch: { priority: 'extreme' } })).status, 422);
  assert.equal((await act('SG_PATCH_NODE', 'no-origin', { nodeId: id, patch: { priority: 'extreme' } }, desktop)).status, 422);
  assert.equal((await act('SG_PATCH_NODE', 'raise-ok', { nodeId: id, priorityOrigin: 'overlay-edit', patch: { priority: 'extreme' } }, desktop)).status, 200);
  assert.equal(node(id).user.priority, 'extreme');
  assert.equal(node(id).user.priorityOrigin, 'overlay-edit');
  assert.equal((await act('SG_PATCH_NODE', 'lower-forged', { nodeId: id, patch: { priority: 'high' } }, desktop)).status, 422);
  assert.equal((await act('SG_PATCH_NODE', 'lower-ok', { nodeId: id, priorityOrigin: 'overlay-edit', patch: { priority: 'high' } }, desktop)).status, 200);
  assert.equal(node(id).user.priority, 'high');
  assert.equal(node(id).user.priorityOrigin, undefined);
  assert.equal((await act('SG_PATCH_NODE', 'raise-again', { nodeId: id, priorityOrigin: 'overlay-edit', patch: { priority: 'extreme' } }, desktop)).status, 200);
  assert.equal((await act('SG_COMPLETE_MANUALLY', 'complete-ed', { nodeId: id }, desktop)).status, 200);
  assert.equal(award(id).data.entry.tier, 'extreme');
  assert.equal(award(id).data.entry.rewardMinutes, 60);
});
