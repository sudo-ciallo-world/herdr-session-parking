import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';
import { makeMobileServer } from '../mobile.mjs';
import { applyInteraction, consoleReply } from '../interaction.mjs';
import { installWebBroker } from '../.candidate-extension/core-web-broker.js';
import { localActions } from '../.candidate-extension/core-local-actions.js';
import { consoleTasks, waitingReplies } from '../console-tasks.mjs';
import { consoleSnapshot } from '../.candidate-extension/task-console-core.js';

function reviewFixture(t, source = 'web') {
  const dir = mkdtempSync(join(tmpdir(), 'sg-review-'));
  let now = 1_800_000_000_000;
  const store = new Store(join(dir, 'sg.sqlite'), { clock: () => ++now });
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const conversationId = `TEST-ONLY-${source}`;
  const command = (type, payload, id = `test-${++now}`) => applyInteraction(store, { type, id, payload });
  command('presence', { source, conversationId, state: source === 'web' ? 'open' : 'done' });
  const nodeId = store.row('sessions', conversationId).data.nodeId;
  const capture = (id, text = id) => command('capture', { source, conversationId, messages: [{ id, role: 'assistant', text }] });
  const pending = () => store.row('meta', `reply:${conversationId}`)?.data?.value;
  const accept = row => command('SG_ACK_REPLY', { conversationId, messageId: row.messageId, completedAt: row.completedAt });
  capture('test-first-reply');
  return { store, command, conversationId, nodeId, capture, accept, pending };
}

test('overlay acceptance completes the whole card and leaves web and agent sessions open', t => {
  for (const [source, state] of [['web', 'open'], ['herdr', 'done']]) {
    const f = reviewFixture(t, source), sourceBefore = f.store.row('sessions', f.conversationId);
    assert.ok(f.accept(f.pending()).ok);
    assert.equal(f.store.row('nodes', f.nodeId).data.status, 'completed');
    assert.equal(f.store.row('sessions', f.conversationId).data.state, state);
    assert.deepEqual(f.store.row('sessions', f.conversationId), sourceBefore);
    assert.equal(f.pending(), undefined);
  }
});

test('new and regenerated replies reappear while the accepted card stays complete', t => {
  const f = reviewFixture(t), first = f.pending();
  f.accept(first);
  f.capture(first.messageId);
  assert.equal(f.pending(), undefined);
  f.capture(first.messageId, 'test regenerated reply');
  assert.notEqual(f.pending().completedAt, first.completedAt);
  f.capture('test-second-reply');
  assert.equal(f.pending().messageId, 'test-second-reply');
  assert.equal(f.store.row('nodes', f.nodeId).data.status, 'completed');
});

test('updating the body of an already viewed web reply does not alert again', t => {
  const f = reviewFixture(t), first = f.pending();
  f.command('SG_MARK_REPLY_SEEN', { conversationId: first.conversationId, messageId: first.messageId });
  assert.equal(f.pending(), undefined);
  f.capture(first.messageId, 'full text of the viewed reply');
  assert.equal(f.pending(), undefined);
  f.capture('new-reply');
  assert.equal(f.pending().messageId, 'new-reply');
});

test('accepting a second reply or a reopened card cannot increment its reward', t => {
  const f = reviewFixture(t);
  f.accept(f.pending());
  const award = f.store.row('rewards', `award:task-complete:${f.nodeId}`);
  assert.equal(award.data.entry.units, 1);
  f.capture('test-second-reply');
  f.accept(f.pending());
  f.command('presence', { conversationId: f.conversationId, source: 'web', state: 'closed' });
  f.command('presence', { conversationId: f.conversationId, source: 'web', state: 'open' });
  f.capture('test-third-reply');
  f.accept(f.pending());
  assert.deepEqual(f.store.row('rewards', `award:task-complete:${f.nodeId}`), award);
});

test('console review records the legacy reply revision and rejects stale requests', async t => {
  const f = reviewFixture(t);
  const row = f.pending();
  const revision = JSON.stringify([row.conversationId, row.messageId, row.completedAt]);
  const input = { id: `reply:${row.conversationId}`, revision };
  assert.throws(() => f.command('SG_CONSOLE_REVIEW', { ...input, revision: 'stale' }), { status: 409 });
  assert.ok(f.command('SG_CONSOLE_REVIEW', input).ok);
  const receipt = f.store.row('meta', `reviewed-reply:${row.conversationId}`).data;
  assert.equal(receipt.revision, revision);
  assert.ok(f.command('SG_CONSOLE_REVIEW', input).duplicate);
  assert.equal(f.store.row('nodes', f.nodeId).data.status, 'completed');
  assert.equal(f.store.row('sessions', f.conversationId).data.state, 'open');
});

test('console wait and resume keep the old row revision and apply each request once', t => {
  const f = reviewFixture(t);
  f.command('SG_MARK_REPLY_SEEN', f.pending());
  const id = `task:${f.nodeId}`, read = () => consoleTasks(f.store, id)[0];
  const enabled = read();
  assert.equal(enabled.state, 'active');
  const oldGraph = { nodes: { [f.nodeId]: { ...f.store.row('nodes', f.nodeId).data, auto: { title: 'TEST' } } },
    tabToConversation: { 1: f.conversationId }, bindings: { [f.conversationId]: { taskId: f.nodeId } } };
  assert.equal(enabled.revision, consoleSnapshot(oldGraph).rows[0].revision);
  const action = (name, revision, requestId) => f.command('SG_CONSOLE_REVIEW', { id, revision, action: name }, requestId);
  assert.throws(() => action('wait', 'stale', 'stale-wait'), { status: 409 });
  assert.ok(action('wait', enabled.revision, 'wait-id').ok);
  const waiting = f.store.row('nodes', f.nodeId);
  assert.equal(waiting.data.status, 'waiting');
  assert.equal(waiting.data.user.manualWaiting, true);
  assert.ok(waiting.data.user.waitingAt > 0);
  assert.ok(action('wait', enabled.revision, 'wait-id').ok);
  assert.deepEqual(f.store.row('nodes', f.nodeId), waiting);
  assert.throws(() => action('resume', enabled.revision, 'stale-resume'), { status: 409 });
  const waitingRevision = read().revision;
  assert.ok(action('resume', waitingRevision, 'resume-id').ok);
  const resumed = f.store.row('nodes', f.nodeId);
  assert.equal(resumed.data.status, 'unfinished');
  assert.equal(resumed.data.user.manualWaiting, false);
  assert.equal(resumed.data.user.waitingAt, undefined);
  assert.equal(f.store.row('meta', 'ui:focus').data.nodeId, f.nodeId);
  assert.ok(action('resume', waitingRevision, 'resume-id').ok);
  assert.deepEqual(f.store.row('nodes', f.nodeId), resumed);
});

test('closing a web tab consumes its durable wait before deciding acceptance', async t => {
  const f = reviewFixture(t);
  f.command('SG_MARK_REPLY_SEEN', f.pending());
  const id = `task:${f.nodeId}`, row = consoleTasks(f.store, id)[0], receipts = [];
  const wait = { request_id: 'queued-wait', id, revision: row.revision, action: 'wait' };
  const token = 'test-only-core-console-token';
  const server = makeServer({ store: f.store, token, consoleOutbox: {
    waits: async nodeId => {
      assert.equal(nodeId, f.nodeId);
      return { requests: [wait] };
    },
    resolve: async rows => receipts.push(...rows),
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const send = (type, id, payload) => fetch(`http://127.0.0.1:${server.address().port}/interaction`, {
      method: 'POST', headers: { 'X-Session-Graph-Token': token }, body: JSON.stringify({ type, id, payload }),
    }).then(response => response.json());
    const checkedAt = f.store.clock();
    assert.ok((await send('presence', 'web-close:00000000-0000-4000-8000-000000000001', {
      source: 'web', conversationId: f.conversationId, state: 'closed',
      webCloseEvidence: { version: 1, kind: 'tab-removed', closedAt: checkedAt - 300_000, checkedAt },
    })).ok);
    assert.deepEqual(receipts, [{ request_id: 'queued-wait', error: '' }]);
    assert.equal(f.store.row('sessions', f.conversationId).data.state, 'closed');
    const saved = f.store.row('nodes', f.nodeId);
    assert.equal(saved.data.status, 'waiting');
    assert.equal(f.store.row('rewards', `award:${f.nodeId}`), null);
    assert.ok((await send('SG_CONSOLE_REVIEW', wait.request_id, { id, revision: wait.revision, action: 'wait' })).ok);
    assert.deepEqual(f.store.row('nodes', f.nodeId), saved);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('resuming a reply clears its ancestor manual wait and restores focus', t => {
  const f = reviewFixture(t), parent = 'test-console-parent';
  f.command('SG_CREATE_NODE', { id: parent, type: 'Project', title: 'TEST ONLY' });
  f.command('SG_REPARENT_NODE', { nodeId: f.nodeId, targetId: parent, position: 'inside' });
  f.command('SG_ACTIVATE_NODE', { nodeId: parent });
  const active = consoleTasks(f.store, `task:${parent}`)[0];
  assert.ok(f.command('SG_CONSOLE_REVIEW', { id: active.id, revision: active.revision, action: 'wait' }).ok);
  const reply = consoleReply(f.store, f.conversationId);
  assert.equal(reply.resumable, true);
  assert.deepEqual(waitingReplies(f.store), [f.conversationId]);
  assert.ok(f.command('SG_CONSOLE_REVIEW', { id: reply.id, revision: reply.revision, action: 'resume' }).ok);
  assert.equal(f.store.row('nodes', parent).data.status, 'unfinished');
  assert.equal(f.store.row('meta', 'ui:desktop-focus').data.nodeId, f.nodeId);
  assert.equal(consoleReply(f.store, f.conversationId).resumable, false);
  assert.deepEqual(waitingReplies(f.store), []);
});

test('the graph plan panel resolves only the selected task and preserves old action versions', async () => {
  const key = 'ctg:focusflow:v1', sent = [];
  const task = { id: 'TEST-ONLY:task', node_id: 'TEST-ONLY-node', version: 5 };
  let present = false;
  const run = localActions({
    storage: { get: async () => ({ [key]: { token: 'test-only', instanceId: 'test-only' } }) },
    permissions: { contains: async () => true },
    fetcher: async (url, { body }) => {
      const path = new URL(url).pathname.replace('/api/session-graph', '');
      sent.push([path, JSON.parse(body)]);
      if (path === '/core-task') { present = true; return Response.json({ task }); }
      if (path === '/state') return Response.json({ tasks: present ? [task] : [], fingerprint: 'test-only' });
      return Response.json({ task });
    },
  });
  const synced = await run('SG_FF_SYNC', { nodeId: task.node_id });
  assert.deepEqual(synced.state.tasks, [task]);
  await run('SG_FF_PLAN', { nodeId: task.node_id, mode: 'plan' });
  await assert.rejects(run('SG_FF_ACTION', { nodeId: task.node_id, action: 'start', expectedVersion: 4 }), /任务已变化/);
  assert.deepEqual(sent.filter(([path]) => path !== '/state'), [
    ['/core-task', { nodeId: task.node_id }], ['/tasks/TEST-ONLY%3Atask/plan', { mode: 'plan' }],
  ]);
  assert.equal(sent.find(([path, body]) => path === '/state' && body.if_fingerprint)?.[1].if_fingerprint, 'test-only');
});

test('overlay web navigation validates an expiry and returns the original request IDs', async () => {
  const actions = [], receipts = [];
  const target = { conversationId: 'TEST-ONLY-web', url: 'https://chatgpt.com/c/TEST-ONLY-web' };
  const key = 'ctg:focusflow:v1';
  const broker = installWebBroker({
    storage: { get: async () => ({ [key]: { token: 'test-only' } }) }, manifestVersion: 'test',
    tabs: {
      query: async () => [{ id: 11, url: target.url }],
      update: async (id, config) => (actions.push([id, config]), { id, active: true }),
    },
    fetcher: async (url, { body }) => {
      if (url.endsWith('/claim')) return new Response(JSON.stringify({ requests: [
        { requestId: 'stale', target, expiresAt: Date.now() - 1000 },
        { requestId: 'wrong-target', target: { ...target, url: 'https://example.org/c/TEST-ONLY-web' }, expiresAt: Date.now() + 5000 },
        { requestId: 'current', target, expiresAt: Date.now() + 5000 },
      ] }));
      receipts.push(JSON.parse(body));
      return new Response('{}');
    },
  });
  try {
    await broker.refresh();
    assert.deepEqual(actions, [[11, { active: true }]]);
    assert.deepEqual(receipts.map(row => [row.requestId, row.ok]), [
      ['stale', false], ['wrong-target', false], ['current', true],
    ]);
  } finally { broker.stop(); }
});

test('phone gets the shared steps and bounded queue, and commits authenticated commands over loopback', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-stage4-'));
  const store = new Store(join(dir, 'sg.sqlite'));
  const coreToken = 'test-only-core-token-not-a-secret';
  const mobileToken = 'test-only-mobile-token-not-a-secret';
  const origin = 'https://host.tailnet.ts.net';
  const focused = [];
  const local = makeServer({ store, token: coreToken, jobs: { ensureFresh: async id => focused.push(id) } });
  const phone = makeMobileServer(store, { token: mobileToken, publicOrigin: origin });
  for (const server of [local, phone]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const address = server => `http://127.0.0.1:${server.address().port}`;
  const call = (server, path, headers, data) => fetch(address(server) + path, {
    method: data ? 'POST' : 'GET',
    headers: { ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    body: data && JSON.stringify(data),
  });
  const core = (path, body) => call(local, path, { 'X-Session-Graph-Token': coreToken }, body);
  const mobile = (path, body) => call(phone, path, { Origin: origin, 'X-SG-Mobile-Token': mobileToken }, body);
  try {
    assert.equal((await call(phone, '/view', {})).status, 401);
    assert.equal((await call(phone, '/view', { 'X-SG-Mobile-Token': coreToken })).status, 401);
    assert.equal((await call(phone, '/view', { Origin: 'https://evil.example', 'X-SG-Mobile-Token': mobileToken })).status, 403);
    assert.equal((await mobile('/operation')).status, 404);
    assert.match(await (await mobile('/')).text(), /手机配对码/);
    const open = { source: 'web', conversationId: 'TEST-ONLY-mobile', state: 'open', title: 'TEST ONLY phone task' };
    applyInteraction(store, { type: 'presence', id: 'test-open', payload: open });
    applyInteraction(store, { type: 'capture', id: 'test-reply', payload: { ...open, messages: [{ id: 'reply', role: 'assistant', text: 'Final answer' }] } });
    const nodeId = store.row('sessions', open.conversationId).data.nodeId;
    assert.equal((await core('/desktop-focus', { nodeId })).status, 200);
    assert.deepEqual(focused, [nodeId]);
    assert.equal((await core('/steps', { nodeId, sourceVersion: 1, state: 'ready', steps: [{ title: 'old step' }] })).status, 200);
    assert.equal((await core('/steps', { nodeId, sourceVersion: 2, state: 'planning', steps: [] })).status, 200);
    let view = await (await mobile('/view')).json();
    assert.equal(view.focus.planState, 'planning');
    assert.equal(view.focus.steps[0].title, 'old step');
    assert.equal(view.inbox.length, 1);
    assert.ok(!Object.hasOwn(view, 'sessions'));
    const waiting = mobile('/view?since=' + view.seq);
    assert.equal((await core('/steps', { nodeId, sourceVersion: 3, state: 'ready',
      steps: [{ title: 'old step' }, { title: 'appended step' }] })).status, 200);
    view = await (await waiting).json();
    assert.equal(view.focus.planState, 'ready');
    assert.deepEqual(view.focus.steps.map(step => step.title), ['old step', 'appended step']);
    assert.equal((await core('/steps', { nodeId, sourceVersion: 2, state: 'error', steps: [] })).status, 409);
    const { conversationId, messageId, completedAt } = view.pending[0];
    const freeze = frozen => core('/interaction', { id: `test-freeze-${frozen}`, type: 'SG_SET_QUEUE_FROZEN',
      payload: { conversationId, messageId, completedAt, frozen } });
    assert.equal((await freeze(true)).status, 200);
    assert.equal((await (await mobile('/view')).json()).pending[0].frozen, true);
    assert.equal((await freeze(false)).status, 200);
    assert.equal((await (await mobile('/view')).json()).pending[0].frozen, false);
    assert.equal((await mobile('/command', { id: 'test-mobile-stale', action: 'ack',
      conversationId, messageId: 'old', completedAt })).status, 409);
    assert.equal((await mobile('/command', { id: 'test-mobile-review', action: 'ack', conversationId, messageId, completedAt })).status, 200);
    const addInbox = { id: 'test-mobile-capture', action: 'capture', text: 'TEST ONLY new inbox item' };
    assert.equal((await mobile('/command', addInbox)).status, 200);
    assert.equal((await mobile('/command', addInbox)).status, 200);
    view = await (await mobile('/view')).json();
    assert.deepEqual(view.pending, []);
    assert.equal(view.inbox.filter(row => row.title === addInbox.text).length, 1);
  } finally {
    await Promise.all([local, phone].map(server => {
      server.close();
      server.closeAllConnections();
      return once(server, 'close');
    }));
    store.close();
    rmSync(dir, { recursive: true });
  }
});
