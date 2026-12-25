import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { nodeKind, nodeState } from '../groups.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { makeServer } from '../server.mjs';
import { overlayView } from '../step-sync.mjs';

const op = (entity, id, data, expectedVersion = 0) => ({ entity, id, data, expectedVersion });
const card = (id, type, parentId = null, data = {}) =>
  op('nodes', id, { id, title: id, summary: `Summary of ${id}`, type, parentId, ...data });
const session = (id, nodeId, source, state, data = {}) => op('sessions', id, { nodeId, source, state, ...data });
const edge = (id, from, to, type) => op('edges', id, { from, to, type });
const storeFor = t => { const store = new Store(':memory:'); t.after(() => store.close()); return store; };

test('overlay includes real creation time and keeps unknown creation times unknown', t => {
  const store = storeFor(t);
  store.apply([
    card('created', 'Task', null, { source: { createdAt: 1700000000000 } }),
    session('linked', 'created', 'web', 'done'),
    op('meta', 'reply:linked', { value: { conversationId: 'linked', section: 'attention', status: 'web_reply' } }),
    op('meta', 'reply:missing', { value: { conversationId: 'missing', section: 'attention', status: 'web_reply' } }),
  ]);
  const rows = overlayView(store).pending;
  assert.equal(rows.find(row => row.conversationId === 'linked').createdAt, 1700000000000);
  assert.equal(rows.find(row => row.conversationId === 'missing').createdAt, null);
});

test('overlay reply stream includes creation time and card priority', async t => {
  const store = storeFor(t);
  store.apply([card('task', 'Task', null, { source: { createdAt: 1700000000000 }, user: { priority: 'high' } })]);
  const token = 'test-only-overlay-stream-not-credential';
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/changes?view=overlay&since=${store.now().seq}`,
    { headers: { 'X-Session-Graph-Token': token }, signal: AbortSignal.timeout(4000) });
  store.apply([op('meta', 'reply:stream-test', { value: { conversationId: 'stream-test',
    nodeId: 'task', section: 'attention', status: 'desktop_task', title: 'TEST' } })]);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('event: row') || !text.includes('\n\n')) text += (await reader.read()).value;
  const row = JSON.parse(text.split('event: row\ndata: ')[1].split('\n\n')[0]);
  assert.equal(row.data.value.createdAt, 1700000000000);
  assert.equal(row.data.value.card.priority, 'high');
  await reader.cancel();
});

test('maps every legacy node type and status and respects manual freeze', () => {
  for (const [kind, types] of [['question', ['Question', 'Hypothesis']], ['conclusion', ['Conclusion', 'Decision']],
    ['next', ['NextAction']], [null, ['Task', 'Project', 'Goal', 'Branch']]]) {
    for (const type of types) assert.equal(nodeKind({ type }), kind);
  }
  for (const [expected, statuses] of [['completed', ['resolved']], ['frozen', ['parked']],
    ['unfinished', ['active', 'normal', 'merged', 'waiting', undefined]]]) {
    for (const nodeStatus of statuses) assert.equal(nodeState({ nodeStatus }), expected);
  }
  assert.equal(nodeState({ nodeStatus: 'resolved', user: { frozen: true } }), 'frozen');
});

test('groups by parent and semantic links, splits follow-up questions, and keeps unfinished steps on resolved questions', t => {
  const store = storeFor(t);
  store.apply([card('task', 'Task'), card('branch', 'Branch', 'task'),
    card('question', 'Question', 'branch', { nodeStatus: 'resolved' }),
    card('decision', 'Decision', 'branch'),
    card('step', 'NextAction', 'decision', { source: { createdBy: 'desktop' } }),
    card('child-question', 'Hypothesis', 'step', { nodeStatus: 'resolved', auto: { category: 'Side goal', optional: true } }),
    card('other', 'NextAction', 'task'),
    card('done-step', 'NextAction', 'question', { nodeStatus: 'resolved', status: 'completed', visible: false }),
    card('frozen-question', 'Question', 'task', { nodeStatus: 'parked' }),
    card('frozen-step', 'NextAction', 'frozen-question', { user: { frozen: true } }),
    edge('decision-link', 'decision', 'question', 'resolves')]);
  const value = store.groups('task');
  assert.deepEqual(value.active.map(g => [g.id, g.category, g.status]), [
    ['question', 'branch', 'unfinished'], [null, 'task', 'unfinished'],
  ]);
  assert.deepEqual(value.active[0].conclusions.map(c => c.id), ['decision']);
  assert.deepEqual(value.active[0].next.map(c => [c.id, c.status, c.version]), [
    ['done-step', 'completed', 1], ['step', 'unfinished', 1],
  ]);
  assert.equal(value.active[0].next[1].sourceLabel, 'FocusFlow');
  assert.equal(value.active[1].title, '其他下一步');
  assert.deepEqual(value.completed, [{ id: 'child-question', title: 'child-question', category: 'Side goal',
    optional: true, status: 'completed', counts: { conclusions: 0, next: 0, completedNext: 0 } }]);
  assert.equal(value.frozen[0].id, 'frozen-question');
  const clipped = store.groups('task', true);
  assert.deepEqual(clipped.active[0].question, { id: 'question', title: 'question' });
  assert.deepEqual(clipped.active[0].conclusions, [{ id: 'decision', title: 'decision' }]);
  assert.deepEqual(clipped.active[0].next.map(n => n.id), ['step']);
  assert.equal(clipped.active[0].counts.completedNext, 1);
  assert.deepEqual(clipped.frozen[0].next, []);
  assert.equal(store.row('nodes', 'question').data.nodeStatus, 'resolved');
});

test('move invalidates both affected tasks, preserves unrelated cache, and resumes SSE with IDs only', async t => {
  const store = storeFor(t);
  store.apply([card('source', 'Task'), card('target', 'Task'), card('unrelated', 'Task'), card('q', 'Question', 'source')]);
  const before = store.now().seq, one = store.groups('source'), two = store.groups('target'), three = store.groups('unrelated');
  const old = store.row('nodes', 'q');
  store.apply([op('nodes', 'q', { ...old.data, parentId: 'target' }, old.version)]);
  assert.notEqual(store.groups('source'), one);
  assert.notEqual(store.groups('target'), two);
  assert.equal(store.groups('unrelated'), three);
  const { base, headers } = await http(t, store);
  const controller = new AbortController();
  try {
    const response = await fetch(`${base}/changes?view=groups&since=${before}`, { headers, signal: controller.signal });
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let body = '';
    while (!body.includes('event: cursor\ndata: {}\n\n')) body += decoder.decode((await reader.read()).value);
    assert.equal(body, `event: groups\ndata: {"taskId":"source"}\n\nevent: groups\ndata: {"taskId":"target"}\n\n` +
      `id: ${before + 1}\nevent: cursor\ndata: {}\n\n`);
  } finally { controller.abort(); }
});

test('group reads reflect committed moves, visibility and semantic links without retaining a rolled-back edit', t => {
  const store = storeFor(t);
  store.apply([card('task', 'Task'), card('a', 'Question', 'task', { nodeStatus: 'resolved' }),
    card('b', 'Question', 'task', { nodeStatus: 'resolved' }), card('step', 'NextAction', 'a'),
    card('decision', 'Decision', 'task'), edge('link', 'a', 'decision', 'supports'),
    card('hidden', 'Branch', 'task', { visible: false }), card('hidden-question', 'Question', 'hidden')]);
  const rounds = () => {
    const { active, completed } = store.groups('task');
    return [...active, ...completed].map(({ id, status, counts }) =>
      [id, status, counts.conclusions, counts.next]);
  };
  assert.deepEqual(rounds(), [['a', 'unfinished', 1, 1], ['b', 'completed', 0, 0]]);
  assert.equal(store.groups('hidden').active[0].id, 'hidden-question');

  const step = store.row('nodes', 'step').data;
  const move = op('nodes', 'step', { ...step, parentId: 'b' }, 1);
  const detach = op('edges', 'link', null, 1);
  const before = store.groups('task');
  assert.throws(() => store.apply([move, detach], { beforeCommit() { throw new Error('abort'); } }), /abort/);
  assert.equal(store.groups('task'), before);
  store.apply([move, detach, { ...edge('link', 'b', 'decision', 'supports'), expectedVersion: 2 }]);
  assert.deepEqual(rounds(), [['b', 'unfinished', 1, 1], ['a', 'completed', 0, 0]]);
  assert.equal(store.groups('task', true).active[0].next[0].version, 2);

  store.apply([op('nodes', 'step', { ...move.data, visible: false }, 2)]);
  assert.deepEqual(rounds(), [['a', 'completed', 0, 0], ['b', 'completed', 1, 0]]);
  store.apply([op('nodes', 'step', move.data, 3)]);
  assert.deepEqual(rounds(), [['b', 'unfinished', 1, 1], ['a', 'completed', 0, 0]]);
  assert.equal(store.groups('task', true).active[0].next[0].version, 4);
});

test('sidebar info keeps idle agents and seen replies only; excludes running, frozen, closed, unseen and accepted', t => {
  const store = storeFor(t);
  store.apply([card('busy', 'Task'), card('idle', 'Task'), card('seen', 'Task'), card('frozen', 'Task', null, { user: { frozen: true } }),
    card('child', 'Branch', 'seen'),
    session('b', 'busy', 'herdr', 'working'), session('i', 'idle', 'herdr', 'idle'),
    session('s', 'child', 'web', 'open'), session('closed', 'seen', 'web', 'closed'), session('accepted', 'seen', 'web', 'open'),
    ...['s', 'closed', 'accepted'].map(id => op('meta', 'reviewed-reply:' + id, { accepted: id === 'accepted', value: { nodeId: 'seen' } })),
    op('meta', 'reply:pending', { value: { conversationId: 'pending', section: 'attention' } }),
    op('meta', 'graph:priority', { value: { items: { busy: { importanceTier: 'medium', urgencyTier: 'high' } } } })]);
  const { info, pending } = store.sidebar();
  assert.deepEqual(info.map(row => [row.category, row.sourceKind, row.nodeId]), [
    ['idle', 'agent', 'idle'], ['seen', 'web', 'child'],
  ]);
  assert.equal(pending[0].conversationId, 'pending');
  assert.deepEqual(store.conversationTask('s'), { nodeId: 'seen', title: 'seen' });
  const busy = store.taskList().tasks.find(row => row.id === 'busy');
  assert.deepEqual([busy.priority, busy.urgent], ['medium', true]);
});

test('panel sidebar tints pending and waiting cards with their task priority and source', t => {
  const store = storeFor(t);
  store.apply([card('task', 'Task'), card('step', 'Branch', 'task'),
    card('wait', 'Task', null, { status: 'waiting', source: { createdBy: 'inbox' } }),
    card('waitweb', 'Task', null, { status: 'waiting' }), session('w', 'waitweb', 'web', 'open'),
    op('meta', 'reply:r', { value: { conversationId: 'r', nodeId: 'step', sourceKind: 'web', section: 'attention' } }),
    op('meta', 'graph:priority', { value: { items: { task: { importanceTier: 'high', urgencyTier: 'high' },
      wait: { importanceTier: 'low', urgencyTier: 'low' } } } })]);
  const { pending, waiting } = store.panelSidebar();
  assert.deepEqual([pending[0].priority, pending[0].urgent], ['high', true]);
  const byId = Object.fromEntries(waiting.map(row => [row.id, row]));
  assert.deepEqual([byId.wait.priority, byId.wait.urgent, byId.wait.sourceKind], ['low', false, 'inbox']);
  assert.deepEqual([byId.waitweb.priority, byId.waitweb.sourceKind], [null, 'web']);
});

async function http(t, store, jobs) {
  const token = 'test-only-phase2-credential';
  const server = makeServer({ store, token, jobs });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, headers: { 'X-Session-Graph-Token': token } };
}

test('prioritize deduplicates by bound task even across two conversation IDs and existing ensureFresh work', async t => {
  const store = storeFor(t);
  store.apply([card('root', 'Task'), session('one', 'root', 'web', 'open'), session('two', 'root', 'web', 'open')]);
  let release, calls = 0;
  const block = new Promise(resolve => { release = resolve; });
  const jobs = makeAIJobs({ store, quickBaseline: async () => { calls++; await block; return new Map(); } });
  const { base, headers } = await http(t, store, jobs);
  const prioritize = async conversationId => {
    const response = await fetch(base + '/prioritize', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId }) });
    return [response.status, await response.json()];
  };
  try {
    assert.deepEqual(await prioritize('one'), [202, { taskId: 'root', enqueued: true }]);
    assert.deepEqual(await prioritize('two'), [200, { taskId: 'root', enqueued: false }]);
    const same = jobs.ensureFresh('root', 'focus');
    assert.equal(calls, 1);
    release();
    await same;
    const lookup = await fetch(base + '/conversation-task?conversationId=one', { headers });
    assert.deepEqual(await lookup.json(), { nodeId: 'root', title: 'root' });
  } finally { release(); }
});

test('sidebar: 待处理 keeps own tasks like the overlay, drops seen agents, names rows by their session and carries a Herdr target', async () => {
  const { Store } = await import('../store.mjs');
  const { applyInteraction } = await import('../interaction.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'sg-v4-'));
  let now = 1_800_000_000_000;
  const store = new Store(join(dir, 'sg.sqlite'), { clock: () => ++now });
  try {
    const command = (type, payload) => applyInteraction(store, { type, id: `test-${++now}`, payload });
    const web = 'TEST-ONLY-web', agent = 'herdr:codex:TEST-ONLY';
    command('presence', { source: 'web', conversationId: web, state: 'open', title: '💤 TEST 网页标题', url: 'https://chatgpt.com/c/x' });
    command('capture', { source: 'web', conversationId: web, messages: [{ id: 'a', role: 'assistant', text: 'test' }] });
    command('presence', { source: 'herdr', conversationId: agent, state: 'done', title: 'codex', agent: 'codex', focusTarget: { paneId: 'w1:pTEST', terminalId: 'term_TEST' } });
    command('capture', { source: 'herdr', conversationId: agent, messages: [{ id: 'b', role: 'assistant', text: 'test' }] });
    store.apply([{ entity: 'meta', id: 'reply:desktop:TEST', expectedVersion: 0,
      data: { value: { conversationId: 'desktop:TEST', section: 'attention', status: 'desktop_task', sourceKind: 'desktop', title: 'TEST' } } }]);
    const rows = store.panelSidebar().pending;
    assert.deepEqual(rows.map(row => row.conversationId).sort(), [agent, 'desktop:TEST', web].sort());
    assert.equal(rows.find(row => row.conversationId === 'desktop:TEST').linkKind, null, 'an unlinked own task has no jump source');
    assert.equal(rows.find(row => row.conversationId === 'desktop:TEST').origin, 'desktop', 'an own task names where it was made');
    const webRow = rows.find(row => row.conversationId === web), agentRow = rows.find(row => row.conversationId === agent);
    assert.equal(webRow.site, 'gpt');
    assert.equal(agentRow.agent, 'codex');
    assert.deepEqual(agentRow.focus, { target: { paneId: 'w1:pTEST', terminalId: 'term_TEST' } });
    assert.equal(store.sidebar(false).pending.length, 3, 'the overlay still sees its desktop rows');
    const overlay = overlayView(store).pending;
    assert.deepEqual(overlay.find(row => row.conversationId === 'desktop:TEST').card, { title: 'TEST', agent: null, site: null, priority: null, urgent: false, origin: 'desktop', linkKind: null }, 'the overlay card names its origin like the sidebar');
    assert.equal(overlay.find(row => row.conversationId === web).card.site, 'gpt');
    assert.equal(overlay.find(row => row.conversationId === agent).card.agent, 'codex');
    assert.equal(overlay.find(row => row.conversationId === web).status, webRow.status, 'overlay row fields are unchanged');
    command('presence', { source: 'herdr', conversationId: agent, state: 'working' });
    assert.deepEqual(store.panelSidebar().pending.map(row => row.conversationId).sort(), ['desktop:TEST', web].sort());
  } finally { store.close(); rmSync(dir, { recursive: true }); }
});
