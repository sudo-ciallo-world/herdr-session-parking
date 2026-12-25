import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { applyInteraction, applySource } from '../interaction.mjs';
import { herdrReader } from '../herdr-feed.mjs';
import { requestRejections } from '../request-rejections.mjs';
import { captureHealth, WEB_CAPTURE_KEY } from '../web-capture-health.mjs';
import { overlayView } from '../step-sync.mjs';
import { sidebarInfo } from '../sidebar-info.mjs';
import { makeServer } from '../server.mjs';
import { once } from 'node:events';

test('unknown harness falls back once per turn, keeps the jump target, and survives a restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sg-harness-'));
  const dbPath = join(root, 'test.sqlite');
  let now = Date.now();
  let store = new Store(dbPath, { clock: () => now });
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const row = { id: 'test-unknown', agent: 'zzz-test', title: 'TEST ONLY', paneId: 'pane', sessionId: 'native', terminalId: 'term' };
  let attempts = 0;
  const makeFeed = () => herdrReader({ store, request: async () => { attempts++; throw new Error('TEST ONLY offline'); } });
  let feed = makeFeed();
  const push = (state, extra) => feed.inventory({ complete: true, observedAt: now, sessions: [{ ...row, ...extra, state }] });

  await push('working');
  now += 2 * 3600e3;
  await push('idle');
  await push('idle');
  const first = store.panelSidebar().pending[0];
  assert.match(first.preview, /未读到回复原文/);
  assert.equal(first.focus.target.paneId, 'pane');
  assert.equal(attempts, 1);
  await feed.close();
  store.close();
  store = new Store(dbPath, { clock: () => now });
  feed = makeFeed();
  await push('idle');
  assert.equal(store.panelSidebar().pending[0].messageId, first.messageId);
  // One catch-up read per start (2026-12-23); it must not create a second notice.
  assert.equal(attempts, 2);
  await push('working');
  assert.equal(store.panelSidebar().pending.length, 0);
  await push('done');
  assert.notEqual(store.panelSidebar().pending[0].messageId, first.messageId);
  await push('done', { dormant: true });
  await push('done', { dormant: true });
  assert.equal(store.row('rewards', 'award:session:test-unknown').data.entry.tier, 'medium');
  assert.equal(store.row('rewards', 'award:session:test-unknown').version, 1);
  await feed.close();
});

test('a reply is pending while background work runs, clears once seen, and stays out of 仅供了解', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const row = { id: 'test-background', agent: 'agy', title: 'TEST ONLY', paneId: 'pane', sessionId: 'native', terminalId: 'term' };
  const feed = herdrReader({ store, request: async () => { throw new Error('TEST ONLY offline'); } });
  t.after(() => feed.close());
  const push = (state, background = false) => feed.inventory({ complete: true, observedAt: store.clock(), sessions: [{ ...row, state, background }] });
  const saved = () => store.row('sessions', row.id).data;
  await push('working');
  await push('done', true);
  assert.equal(store.panelSidebar().pending.length, 1);
  assert.equal(saved().background, true);
  await push('idle', true);
  assert.equal(store.panelSidebar().pending.length, 0);
  assert.equal(sidebarInfo(store).length, 0, 'still running, so not an idle agent');
  await push('idle');
  assert.equal('background' in saved(), false);
  assert.equal(store.panelSidebar().pending.length, 0, 'the command ending is not a new reply');
  assert.equal(sidebarInfo(store).length, 1);
  await push('working', true);
  assert.equal('background' in saved(), false);
});

test('session awards use distinct identities and task completion suppresses later closure', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let ix = 0;
  const op = (type, payload) => applyInteraction(store, { id: `harness-fixture-${++ix}`, type, payload });
  op('SG_CREATE_NODE', { id: 'task', title: 'TEST ONLY', type: 'Task', priority: 'high' });
  const update = (conversationId, state, agent = 'zzz-test') =>
    applySource(store, { type: 'presence', payload: { conversationId, state, source: 'herdr', agent, title: 'TEST ONLY' } });
  store.apply([{ entity: 'meta', id: 'graph:bindings', expectedVersion: 0,
    data: { value: { a: { taskId: 'task' }, b: { taskId: 'task' } } } }]);
  update('a', 'working'); update('b', 'working'); update('a', 'closed');
  assert.equal(store.row('rewards', 'award:session-close:a').data.entry.taskId, 'task');
  op('SG_COMPLETE_MANUALLY', { nodeId: 'task' });
  op('SG_COMPLETE_MANUALLY', { nodeId: 'task' });
  update('b', 'closed');
  assert.equal(store.row('rewards', 'award:session-close:b'), null);
  assert.equal(store.row('rewards', 'award:task-complete:task').version, 1);
  op('SG_SET_ACCEPTANCE', { nodeIds: ['task'], accepted: false });
  assert.equal(store.row('rewards', 'award:task-complete:task').data.entry.revoked, true);
  assert.equal(store.row('rewards', 'award:session-close:a').version, 1);
  update('never-ran', 'idle', 'agy'); update('never-ran', 'closed', 'agy');
  assert.equal(store.row('rewards', 'award:session:never-ran'), null);
});

test('a late native binding offsets an earlier detached session award', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const update = state => applySource(store, { type: 'presence', payload: {
    conversationId: 'herdr-local', state, source: 'herdr', agent: 'agy', focusTarget: { sessionId: 'native-id' }, title: 'TEST ONLY',
  } });
  update('working');
  update('closed');
  const prior = store.row('rewards', 'award:session:herdr-local');
  assert.equal(prior.data.entry.source, 'session-close');
  applyInteraction(store, { id: 'create-task', type: 'SG_CREATE_NODE', payload: { id: 'task', title: 'TEST ONLY', type: 'Task' } });
  store.apply([{ entity: 'meta', id: 'graph:bindings', expectedVersion: 0,
    data: { value: { 'agent:session:agy:native-id': { taskId: 'task' } } } }]);
  applyInteraction(store, { id: 'complete-task', type: 'SG_COMPLETE_MANUALLY', payload: { nodeId: 'task' } });
  assert.deepEqual(store.row('rewards', 'award:task-complete:task').data.entry.legacyIds, ['session:herdr-local']);
  update('working');
  update('closed');
  assert.equal(store.row('rewards', 'award:session-close:herdr-local'), null);
  assert.equal(store.row('rewards', 'award:session:herdr-local').version, prior.version);
});

test('late delegation revokes only the child closure award and hides only its own automatic completion', t => {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => ++now });
  t.after(() => store.close());
  const update = (conversationId, state, parentSessionId) => applySource(store, { type: 'presence', payload: {
    conversationId, state, parentSessionId, source: 'herdr', title: 'TEST ONLY',
  } });
  const op = (type, payload) => applyInteraction(store, { id: `delegation-${++now}`, type, payload });
  op('SG_CREATE_NODE', { id: 'task', title: 'TEST ONLY task', type: 'Task' });
  store.apply([{ entity: 'meta', id: 'graph:bindings', expectedVersion: 0,
    data: { value: { bound: { taskId: 'task' } } } }]);
  for (const id of ['detached', 'bound', 'parent', 'manual', 'shared']) {
    update(id, 'working');
    update(id, 'closed');
    assert.equal(store.row('nodes', `session:${id}`).data.status, 'completed');
  }
  op('SG_SET_ACCEPTANCE', { nodeIds: ['session:manual'], accepted: true });
  store.apply([{ entity: 'sessions', id: 'shared-owner', expectedVersion: 0,
    data: { source: 'herdr', state: 'working', nodeId: 'session:shared' } }]);
  for (const [id, key] of [['detached', 'award:session:detached'], ['bound', 'award:session-close:bound'],
    ['manual', 'award:session:manual'], ['shared', 'award:session:shared']]) {
    assert.equal(store.row('rewards', key).data.entry.revoked, undefined);
    update(id, 'closed', 'parent');
    update(id, 'closed', 'parent');
    assert.equal(store.row('sessions', id).data.state, 'delegated');
    assert.equal(store.row('rewards', key).data.entry.revoked, true);
    assert.equal(store.row('rewards', key).version, 2);
  }
  for (const id of ['detached', 'bound']) {
    const card = store.row('nodes', `session:${id}`).data;
    assert.equal(card.status, 'unfinished');
    assert.equal(card.visible, false);
    assert.equal(card.user.deleted, true);
  }
  for (const id of ['manual', 'shared', 'parent'])
    assert.equal(store.row('nodes', `session:${id}`).data.status, 'completed');
  assert.equal(store.row('rewards', 'award:task-complete:session:manual').data.entry.revoked, undefined);
  assert.equal(store.row('rewards', 'award:session:parent').data.entry.revoked, undefined);
});

test('reject log compacts a burst and capture warning clears on recovery', t => {
  let now = Date.now();
  const logs = [], logger = requestRejections({ now: () => now, write: row => logs.push(row) });
  for (let i = 0; i < 64; i++) logger.record({ status: 401, method: 'GET', path: '/import-status', client: 'sg-extension' });
  assert.deepEqual(logs.map(row => row.count), [1]);
  logger.close();
  assert.deepEqual(logs.map(row => row.count), [1, 63]);
  const store = new Store(':memory:');
  t.after(() => store.close());
  captureHealth(store, { missing: ['claude.ai'] });
  assert.match(overlayView(store).webCaptureWarning, /网页抓取已停：claude\.ai/);
  captureHealth(store, { missing: ['claude.ai'] });
  assert.equal(store.row('meta', WEB_CAPTURE_KEY).version, 1);
  captureHealth(store, {});
  assert.equal(overlayView(store).webCaptureWarning, '');
});

test('an older reward consumer cannot see awards requiring the new ledger', async t => {
  const store = new Store(':memory:');
  const token = 'TEST-ONLY-reward-consumer-token';
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const request = path => fetch(`http://127.0.0.1:${server.address().port}${path}`,
    { headers: { 'X-Session-Graph-Token': token }, signal: AbortSignal.timeout(3000) });
  const reward = (id, source) => ({ entity: 'rewards', id, expectedVersion: 0,
    data: { coreIssued: true, issuedAt: 1, entry: { source, nodeId: id } } });
  store.apply([reward('award:legacy'), reward('award:task-complete:new', 'task-complete')]);
  for (const version of ['', '&rewardSchema=2']) {
    const { awards } = await (await request('/overlay/recovery?fixture=1' + version)).json();
    assert.deepEqual(awards.map(x => x.id), version ? ['award:legacy', 'award:task-complete:new'] : ['award:legacy']);
    const reader = (await request('/changes?view=overlay&since=0' + version)).body.getReader();
    let text = '';
    try {
      while (!text.includes('id: 2')) {
        const next = await reader.read();
        assert.equal(next.done, false);
        text += Buffer.from(next.value).toString();
      }
      assert.ok(text.includes('award:legacy'));
      assert.equal(text.includes('award:task-complete:new'), Boolean(version));
    } finally { await reader.cancel(); }
  }
});
