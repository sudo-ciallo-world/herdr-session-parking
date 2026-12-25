import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../server.mjs';
import { Store } from '../store.mjs';
import { graphUi } from '../ui-reads.mjs';
import { coreClient, coreOutbox, OUTBOX_PREFIX } from '../extension-next/core-client.js';
import { applyInteraction, selectSourceSteps } from '../interaction.mjs';

function storage() {
  const entries = new Map();
  return { entries, getKeys: async () => [...entries.keys()],
    get: async key => entries.has(key) ? { [key]: entries.get(key) } : {},
    set: async values => { for (const [key, value] of Object.entries(values)) entries.set(key, structuredClone(value)); },
    remove: async key => { entries.delete(key); } };
}

test('disconnected operations occupy separate bounded keys and replay in order', async () => {
  const local = storage(), delivered = [];
  let online = false, seq = 0;
  const queue = coreOutbox({ storage: local, now: () => 1000, uuid: () => `test-${++seq}`, limit: 3,
    async send(item) {
      if (!online) throw new TypeError('test disconnected');
      delivered.push(item.payload);
      return { ok: true };
    } });
  assert.deepEqual(await queue.push('SG_PATCH_NODE', 1), { ok: true, queued: true, pending: 1 });
  assert.deepEqual(await queue.push('SG_PATCH_NODE', 2), { ok: true, queued: true, pending: 2 });
  assert.deepEqual(await queue.push('SG_PATCH_NODE', 3), { ok: true, queued: true, pending: 3 });
  assert.equal([...local.entries.keys()].filter(key => key.startsWith(OUTBOX_PREFIX)).length, 3);
  await assert.rejects(queue.push('SG_PATCH_NODE', 4), { status: 507 });
  online = true;
  assert.deepEqual(await queue.retry(), { offline: false });
  assert.deepEqual(delivered, [1, 2, 3]);
  assert.equal(await queue.count(), 0);
});

test('thin client capture creates pending delta only after streaming stops; sleep, waiting close and reopen differ',
  { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-'));
  const token = 'test-only-token-not-a-credential';
  const sql = new Store(join(dir, 'store.sqlite3'));
  const server = makeServer({ store: sql, token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const local = storage();
  await local.set({ 'ctg:taskquay:v1': { token } });
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = coreClient({ storage: local, url });
  const id = 'TEST-ONLY-c1';
  const abort = new AbortController();
  let reader;
  let request = 0;
  const send = (type, extra) => {
    const closed = type === 'presence' && extra?.state === 'closed', checkedAt = sql.clock();
    return api.request('/interaction', { method: 'POST', data: {
      id: closed ? 'web-close:00000000-0000-4000-8000-' + String(++request).padStart(12, '0') : `test-${++request}`,
      type, payload: { source: 'web', conversationId: id, ...extra, ...(closed && { webCloseEvidence: {
        version: 1, kind: 'tab-removed', closedAt: checkedAt - 300_000, checkedAt,
      } }) },
    } });
  };
  try {
    const opened = await send('presence', { state: 'open', title: 'Test session' });
    assert.equal(opened.ok, true);
    const nodeId = sql.row('sessions', id).data.nodeId;
    const ticket = await api.request('/stream-ticket', { method: 'POST' });
    const events = await fetch(`${url}/changes?since=${opened.seq}&ticket=${ticket.ticket}&view=sidebar`, { signal: abort.signal });
    reader = events.body.getReader();
    assert.equal((await send('capture', { messages: [{ id: 'answer', role: 'assistant', streaming: true }] })).ok, true);
    assert.equal(sql.sidebar().pending.length, 0);
    const started = performance.now();
    await send('capture', { messages: [{ id: 'blank', role: 'assistant', text: ' \n ' }] });
    assert.equal(sql.sidebar().pending.length, 0);
    await send('capture', { messages: [{ id: 'answer', role: 'assistant', text: 'Final answer', streaming: false }] });
    let contain = '';
    while (!contain.includes(`reply:${id}`)) {
      contain += Buffer.from((await reader.read()).value).toString();
    }
    assert.match(contain, /"section":"attention"/);
    assert.match(contain, /"messageId":"answer"/);
    assert.equal(sql.sidebar().pending.length, 1);
    assert.equal(sql.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
    assert.equal((await api.request(`/source-location?id=${id}&message=answer`)).kind, 'web');
    await assert.rejects(api.request(`/source-location?id=${id}&message=unknown`), { status: 404 });
    assert.ok(performance.now() - started < 1000, 'reply should arrive on the local sidebar stream within 1 second');
    await send('presence', { state: 'dormant' });
    assert.equal(sql.row('nodes', nodeId).data.status, 'unfinished');
    await send('SG_WAIT_CURRENT');
    await send('presence', { state: 'closed' });
    assert.equal(sql.row('nodes', nodeId).data.status, 'waiting');
    await send('SG_PATCH_NODE', { nodeId, patch: { waiting: false } });
    await send('presence', { state: 'open' });
    await send('presence', { state: 'closed' });
    assert.equal(sql.row('nodes', nodeId).data.status, 'unfinished');
    const automatic = id + '-automatic';
    await send('presence', { conversationId: automatic, state: 'open' });
    const automaticNode = sql.row('sessions', automatic).data.nodeId;
    await send('presence', { conversationId: automatic, state: 'closed' });
    assert.equal(sql.row('nodes', automaticNode).data.status, 'completed');
    await send('presence', { conversationId: automatic, state: 'open' });
    assert.equal(sql.row('nodes', automaticNode).data.status, 'unfinished');
  } finally {
    if (reader) await reader.cancel();
    abort.abort(); server.close(); server.closeAllConnections();
    await once(server, 'close'); sql.close(); rmSync(dir, { recursive: true });
  }
});

test('manual sibling and parent moves lock user fields and reject a cycle', () => import('../interaction.mjs').then(({ applyInteraction }) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'test.sqlite3'));
  let seq = 0;
  const run = (type, payload) => applyInteraction(store, { type, id: `test-${++seq}`, payload });
  try {
    for (const id of ['parent','older','newer']) run('SG_CREATE_NODE', { id, title: id, parentId: id === 'parent' ? null : 'parent' });
    run('SG_REPARENT_NODE', { nodeId: 'newer', position: 'before', targetId: 'older' });
    const newer = store.row('nodes', 'newer').data, older = store.row('nodes', 'older').data;
    assert.ok(newer.displayOrder < older.displayOrder);
    assert.equal(newer.user.parentId, 'parent');
    assert.equal(newer.user.lockedFields.parentId, true);
    assert.equal(newer.user.lockedFields.order, true);
    assert.throws(() => run('SG_REPARENT_NODE', { nodeId: 'parent', position: 'inside', targetId: 'newer' }), /invalid_parent/);
    run('SG_MOVE_NODE', { nodeId: 'newer', direction: 'down' });
    assert.ok(store.row('nodes', 'older').data.displayOrder < store.row('nodes', 'newer').data.displayOrder);
    assert.equal(store.subtree('parent').nodes.length, 3);
  } finally { store.close(); rmSync(dir, { recursive: true }); }
}));

test('old Inbox items are edited in place and removals remain hidden', () => import('../interaction.mjs').then(({ applyInteraction }) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'test.sqlite3'));
  let seq = 0;
  const run = (type, payload) => applyInteraction(store, { type, id: `test-${++seq}`, payload });
  try {
    store.apply([{ entity: 'meta', id: 'ctg:inbox:v1', expectedVersion: 0,
      data: { value: { items: [{ id: 'old', text: 'Test older capture', capturedAt: 123, priority: 'high' }] } } }]);
    const { item } = run('SG_ADD_INBOX', { id: 'old', text: 'Test updated capture' });
    assert.equal(item.priority, 'high');
    assert.equal(item.capturedAt, 123);
    run('SG_SET_INBOX_PRIORITY', { id: 'old', priority: 'medium' });
    assert.deepEqual(graphUi(store).inbox.items.map(row => [row.id, row.text, row.priority]),
      [['old', 'Test updated capture', 'medium']]);
    run('SG_DELETE_INBOX', { id: 'old' });
    assert.deepEqual(graphUi(store).inbox.items, []);
    assert.equal(store.row('meta', 'ctg:inbox:v1').data.value.items[0].text, 'Test older capture');
  } finally { store.close(); rmSync(dir, { recursive: true }); }
}));

test('manual priority moves pin only reviewed tasks and preserve other slots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'test.sqlite3'));
  let seq = 0;
  const run = (type, payload) => applyInteraction(store, { type, id: `rank-${++seq}`, payload });
  try {
    for (const id of ['a', 'b', 'c', 'd']) run('SG_CREATE_NODE', { id, title: id });
    store.apply([{ entity: 'meta', id: 'graph:priority', expectedVersion: 0, data: { value: {
      orderedTaskIds: ['a', 'b', 'c'], items: { a: { userRank: null }, b: {}, c: {} },
    } } }]);
    const result = run('SG_SET_PRIORITY_ORDER', { orderedTaskIds: ['c', 'a', 'd'],
      structureDrop: { nodeId: 'c', targetId: 'a', position: 'before' } });
    assert.deepEqual(result.orderedTaskIds, ['c', 'b', 'a']);
    assert.equal(result.structureSynced, true);
    assert.equal(result.nodeUsers.c.priorityRank, 0);
    assert.equal(result.nodeUsers.c.lockedFields.order, true);
    assert.equal(store.row('nodes', 'd').data.user.priorityRank, undefined);
    const release = run('SG_SET_PRIORITY_ORDER', { orderedTaskIds: ['a', 'c'], releaseNodeIds: ['c'] });
    assert.equal(release.nodeUsers.c.priorityRank, null);
  } finally { store.close(); rmSync(dir, { recursive: true }); }
});

test('source step commit rejects a changed reply and only adds each accepted item once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'test.sqlite3'));
  const extract = text => text.split('\n').map(line => ({ title: line, text: line }));
  let seq = 0;
  const run = (type, payload) => applyInteraction(store, { type, id: `step-${++seq}`, payload }, { extractSourceSteps: extract });
  try {
    run('SG_CREATE_NODE', { id: 'parent', title: 'Test source' });
    const ref = { conversationId: 'test-source', messageId: 'answer' };
    const id = JSON.stringify([ref.conversationId, ref.messageId]);
    const data = { role: 'assistant', text: 'first\nsecond', position: 0, sourceId: ref.conversationId };
    store.apply([{ entity: 'messages', id, expectedVersion: 0, data },
      { entity: 'meta', id: 'refs:parent', expectedVersion: 0, data: { refs: [ref] } }]);
    const old = selectSourceSteps(store, 'parent', extract);
    store.apply([{ entity: 'messages', id, expectedVersion: 1, data: { ...data, text: 'first\nupdated second' } }]);
    assert.throws(() => run('SG_ADD_SOURCE_STEPS', { ...old, nodeId: 'parent', indexes: [1] }), { status: 409 });
    const preview = selectSourceSteps(store, 'parent', extract), payload = { ...preview, nodeId: 'parent', indexes: [1, 1] };
    assert.equal(run('SG_ADD_SOURCE_STEPS', payload).count, 1);
    assert.equal(run('SG_ADD_SOURCE_STEPS', payload).count, 0);
    const child = store.subtree('parent').nodes.find(row => row.id !== 'parent').data;
    assert.equal(child.title, 'updated second');
    assert.deepEqual(child.user.messageRefs, [ref]);
  } finally { store.close(); rmSync(dir, { recursive: true }); }
});

test('editor replay is idempotent across outbox IDs and preserves competing field edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'test.sqlite3'));
  let seq = 0;
  const run = (type, payload) => applyInteraction(store, { type, id: `edit-fixture-${++seq}`, payload });
  try {
    run('SG_CREATE_NODE', { id: 'a', title: 'First title' });
    run('SG_CREATE_NODE', { id: 'b', title: 'Other task' });
    const one = { nodeId: 'a', mutationId: 'TEST-1', patch: { title: 'New title', dependsOn: ['b'] },
      expectedFields: { title: 'First title', dependsOn: [] } };
    const first = run('SG_PATCH_NODE', one);
    assert.equal(first.committed, true);
    assert.equal(run('SG_PATCH_NODE', one).seq, first.seq);
    assert.throws(() => run('SG_PATCH_NODE', { ...one, mutationId: 'TEST-2' }), { status: 409 });
    assert.throws(() => run('SG_PATCH_NODE', { nodeId: 'b', patch: { dependsOn: ['a'] } }), { status: 422 });
    assert.equal(store.row('nodes', 'a').data.title, 'New title');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM edges WHERE deleted=0').get().n, 1);
  } finally { store.close(); rmSync(dir, { recursive: true }); }
});

test('Herdr acceptance requires a current review and a confirmed close; reopen does not award twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-')), store = new Store(join(dir, 'store.sqlite3'));
  const token = 'test-only-token-not-a-credential';
  const calls = [];
  let closed = false, serial = 0;
  const server = makeServer({ store, token, closeHerdr: async data => {
    calls.push(data); return { closed };
  } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const req = (path, body) => fetch(url + path, { method: body ? 'POST' : 'GET',
    headers: { 'X-Session-Graph-Token': token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  const id = 'herdr:test-acceptance', nodeId = 'session:' + id;
  const presence = state => req('/interaction', { id: `test-${++serial}`, type: 'presence', payload: {
    conversationId: id, source: 'herdr', state,
    focusTarget: { paneId: 'pane-test', terminalId: 'term-test', sessionId: 'session-test' },
  } });
  try {
    await presence('idle');
    const original = store.row('sessions', id);
    store.apply([{ entity: 'sessions', id, expectedVersion: original.version, data: { ...original.data, inbox: false } }]);
    await req('/interaction', { id: `test-${++serial}`, type: 'capture', payload: { conversationId: id, source: 'herdr',
      messages: [{ id: 'test-answer', role: 'assistant', text: 'TEST ONLY' }] } });
    const review = async () => (await (await req(`/agent-ui?id=${encodeURIComponent(id)}`)).json()).nativeAcceptance;
    const acceptance = await review();
    const accept = revision => req('/herdr/accept', { conversationId: id, nodeId, revision });
    assert.equal(acceptance.reviewable, true);
    await req('/interaction', { id: `test-${++serial}`, type: 'SG_PATCH_NODE', payload: {
      nodeId, patch: { title: 'TEST ONLY edited' } } });
    const changed = await (await req(`/agent-review?id=${encodeURIComponent(id)}`)).json();
    assert.equal(changed.task.title, 'TEST ONLY edited');
    assert.equal(changed.nativeAcceptance.reviewable, true);
    assert.notEqual(changed.nativeAcceptance.revision, acceptance.revision);
    assert.equal((await accept(acceptance.revision)).status, 409);
    assert.equal((await accept('stale revision')).status, 409);
    assert.equal(calls.length, 0);
    assert.equal((await accept(changed.nativeAcceptance.revision)).status, 409);
    assert.equal(store.row('nodes', nodeId).data.status, 'unfinished');
    assert.equal(store.row('rewards', 'award:' + nodeId), null);
    closed = true;
    assert.equal((await accept(changed.nativeAcceptance.revision)).status, 200);
    assert.equal(store.row('nodes', nodeId).data.status, 'completed');
    const reward = store.row('rewards', 'award:task-complete:' + nodeId);
    await presence('idle');
    assert.equal(store.row('nodes', nodeId).data.status, 'unfinished');
    assert.equal((await accept((await review()).revision)).status, 200);
    assert.deepEqual(store.row('rewards', 'award:task-complete:' + nodeId), reward);
  } finally {
    server.close(); server.closeAllConnections(); await once(server, 'close');
    store.close(); rmSync(dir, { recursive: true });
  }
});
