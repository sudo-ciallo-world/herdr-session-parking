import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import { applyInteraction, applySource } from '../interaction.mjs';
import { herdrReader } from '../herdr-feed.mjs';
import { makeAIJobs, usageRows } from '../ai-jobs.mjs';
import { focusflowLink } from '../focusflow-link.mjs';
import { overlayView } from '../step-sync.mjs';

function fixture(clock) {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-test-'));
  const store = new Store(join(dir, 'graph.sqlite3'), { clock });
  const cleanup = () => { store.close(); rmSync(dir, { recursive: true }); };
  let serial = 0;
  const command = (type, payload) => applyInteraction(store, { id: `fixture-${++serial}`, type, payload });
  return { store, cleanup, command };
}

test('Herdr ignores children, reads incrementally after working, and only an unseen done reply is pending', async () => {
  const { store, cleanup } = fixture(Date.now), calls = [];
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const feed = herdrReader({ store, request: async (route, input) => {
    calls.push({ route, input });
    return { complete: true, cursor: 4, revision: 'A', messages: [{ id: 'response', role: 'assistant', text: 'test only' }] };
  }, notify: (id, state) => { if (id === 'root' && state === 'done') resolveFirst(); } });
  const update = sessions => feed.inventory({ complete: true, sessions });
  try {
    const child = { id: 'child', state: 'idle', tokens: { spawned_by: 'root' } };
    await update([{ id: 'root', title: 'test', state: 'working' }, child]);
    assert.equal(store.row('sessions', 'root').data.state, 'working');
    assert.equal(store.row('sessions', 'child'), null);
    assert.equal(calls.length, 0);
    await update([{ id: 'root', title: 'test', state: 'done' }, child]);
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0]?.input.cursor, 0);
    assert.equal(store.row('sessions', 'root').data.cursor, 4);
    assert.equal(store.sidebar().pending.length, 1);
    assert.equal(store.panelSidebar().pending[0].agent, 'agent');
    // Looking at the pane in Herdr turns done into idle: the reply is seen and leaves 待处理.
    await update([{ id: 'root', title: 'test', state: 'idle' }, child]);
    assert.equal(store.sidebar().pending.length, 0);
    await update([{ id: 'root', state: 'idle', dormant: true }]);
    assert.equal(calls.length, 1);
    // 2026-11-21 user rule: an agent going to sleep counts as finished (card completed, rewarded once).
    assert.equal(store.row('nodes', 'session:root').data.status, 'completed');
    assert.equal(store.row('rewards', 'award:session:root').data.entry.tier, 'low');
    assert.ok(store.row('sessions', 'root').data.closedAt);
    await update([{ id: 'root', title: 'test', state: 'idle' }]);
    assert.equal(store.row('nodes', 'session:root').data.status, 'unfinished');
    assert.equal(store.row('sessions', 'root').data.closedAt, null);
  } finally { await feed.close(); cleanup(); }
});

test('late delegation removes the existing done row without making it a completion', async () => {
  const { store, cleanup } = fixture(Date.now);
  const feed = herdrReader({ store, request: async () => { throw Error('child transcript read'); } });
  const source = { conversationId: 'test-child', source: 'herdr', title: 'codex' };
  try {
    applySource(store, { type: 'presence', payload: { ...source, state: 'done' } });
    applySource(store, { type: 'capture', payload: { ...source,
      messages: [{ id: 'answer', role: 'assistant', text: 'test only' }] } });
    assert.equal(store.sidebar().pending[0].conversationId, 'test-child');
    await feed.inventory({ complete: true, sessions: [
      { id: 'test-child', state: 'idle', parentSessionId: 'offline-parent' },
    ] });
    applySource(store, { type: 'presence', payload: { ...source, state: 'closed' } });
    await feed.inventory({ complete: true, sessions: [] });
    assert.equal(store.row('sessions', 'test-child').data.state, 'delegated');
    assert.equal(store.sidebar().pending.length, 0);
    assert.equal(overlayView(store).closed.length, 0);
    assert.notEqual(store.row('nodes', 'session:test-child').data.status, 'completed');
    assert.equal(store.row('rewards', 'award:session:test-child'), null);
  } finally { await feed.close(); cleanup(); }
});

test('projected AI results leave an edited card and its proposed links intact, and save an independent card', async () => {
  const { store, cleanup, command } = fixture(Date.now);
  const source = { source: 'web', conversationId: 'TEST-ONLY-projected' };
  command('presence', { ...source, state: 'open' });
  command('capture', { ...source, messages: [{ id: 'new', role: 'assistant', text: 'Test only' }] });
  const root = store.row('sessions', source.conversationId).data.nodeId;
  command('SG_CREATE_NODE', { id: 'independent', title: 'Independent card', parentId: root });
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', async run(_purpose, context) {
    command('SG_PATCH_NODE', { nodeId: root, patch: { summary: 'manual' } });
    return { projected: true, ops: [
      { entity: 'nodes', id: root, data: { ...context.nodes[0].data, summary: 'AI' } },
      { entity: 'nodes', id: 'independent', data: { ...context.nodes.find(row => row.id === 'independent').data, summary: 'independent edit' } },
      { entity: 'edges', id: 'conflicted-edge', data: { id: 'conflicted-edge', from: 'independent', to: root } },
      { entity: 'sessions', id: source.conversationId, nodeId: 'independent' },
    ] };
  } } });
  try {
    const result = await jobs.ensureFresh(root, 'focus');
    assert.equal(result.results[0].reason, 'version_conflict');
    assert.equal(store.row('nodes', root).data.summary, 'manual');
    assert.equal(store.row('nodes', 'independent').data.summary, 'independent edit');
    assert.equal(store.row('edges', 'conflicted-edge'), null);
    assert.equal(store.row('sessions', source.conversationId).data.nodeId, root);
  } finally { await jobs.close(); cleanup(); }
});

test('manual relationship rebuild preserves locked edges and skips endpoints edited while the model runs', async () => {
  const { store, cleanup, command } = fixture(Date.now);
  for (const id of ['a', 'b', 'c']) command('SG_CREATE_NODE', { id, title: id });
  const auto = { id: 'auto', from: 'a', to: 'b', type: 'relates_to' };
  const locked = { ...auto, id: 'locked', user: { locked: true } };
  const conflict = { ...auto, id: 'conflict', to: 'c' };
  store.apply([auto, locked, conflict].map(data => ({ entity: 'edges', id: data.id, expectedVersion: 0, data })));
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', async run(_purpose, context) {
    assert.equal(context.mode, 'rebuild_relations');
    command('SG_PATCH_NODE', { nodeId: 'c', patch: { title: 'user edit' } });
    return { relationIds: ['a', 'b', 'c'], edges: {
      newer: { id: 'newer', from: 'b', to: 'a', type: 'relates_to' },
    } };
  } } });
  try {
    assert.equal((await jobs.rebuildRelations()).ok, true);
    assert.equal(store.row('edges', 'auto').data, null);
    assert.deepEqual(store.row('edges', 'locked').data, locked);
    assert.deepEqual(store.row('edges', 'conflict').data, conflict);
    assert.ok(store.row('edges', 'newer').data);
  } finally { await jobs.close(); cleanup(); }
});

test('reply does not call AI; promoting, focusing and an intervening edit use versions', async () => {
  let now = new Date(2026, 10, 18, 0, 0).getTime();
  const { store, cleanup, command } = fixture(() => now);
  const calls = [], updates = [];
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', async run(purpose, context) {
    calls.push(purpose);
    const root = context.nodes.find(node => node.id === context.root);
    if (calls.length === 2) command('SG_PATCH_NODE', { nodeId: root.id, patch: { summary: 'manual conflict' } });
    return { ops: [{ entity: 'nodes', id: root.id, data: { summary: 'model' } }],
      usage: { input: 100, output: 25 } };
  } }, steps: async id => { updates.push(id); } });
  const conversationId = 'new-fixture';
  try {
    command('presence', { source: 'web', conversationId, state: 'open' });
    command('capture', { source: 'web', conversationId, messages: [{ id: 'answer-1', role: 'assistant' }] });
    assert.deepEqual(calls, []);
    const id = store.row('sessions', conversationId).data.nodeId;
    assert.equal(await jobs.promote(conversationId, 'focus'), true);
    assert.deepEqual(calls, ['quick']);
    assert.equal(store.row('nodes', id).data.summary, 'model');
    assert.equal((await jobs.ensureFresh(id, 'focus')).updated, false);
    now++;
    command('capture', { source: 'web', conversationId, messages: [{ id: 'answer-2', role: 'assistant' }] });
    const outcome = await jobs.ensureFresh(id, 'focus');
    assert.equal(outcome.results[0].reason, 'version_conflict');
    assert.equal(store.row('nodes', id).data.summary, 'manual conflict');
    assert.equal(updates.length, 2);
    assert.equal(usageRows(store)[0].input, 200);
  } finally { await jobs.close(); cleanup(); }
});

test('three failed calls rest a task; a success or new configuration releases it', async () => {
  const now = Date.now(), { store, cleanup, command } = fixture(() => now);
  let calls = 0, fail = true, revision = 'A';
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', revision: () => revision, async run() {
    calls++;
    if (fail) throw Error('injected failure');
    return { ops: [] };
  } } });
  try {
    const add = id => {
      command('capture', { source: 'web', conversationId: id, messages: [{ id: 'm', role: 'assistant' }] });
      return store.row('sessions', id).data.nodeId;
    };
    const a = add('a'), b = add('b'), c = add('c');
    for (let i = 0; i < 3; i++) await jobs.ensureFresh(a, 'focus');
    await jobs.ensureFresh(a, 'focus');
    assert.equal(calls, 3);
    fail = false;
    await jobs.ensureFresh(b, 'focus');
    await jobs.ensureFresh(a, 'focus');
    assert.equal(calls, 5);
    fail = true;
    for (let i = 0; i < 3; i++) await jobs.ensureFresh(c, 'focus');
    revision = 'B';
    fail = false;
    assert.equal((await jobs.ensureFresh(c, 'focus')).updated, true);
    const usage = usageRows(store)[0];
    assert.equal(usage.failure, 6);
    assert.equal(usage.success, 3);
  } finally { await jobs.close(); cleanup(); }
});

test('age, quiet queue, priority limits and daily ordering use the configured clock', async () => {
  const minute = 60_000;
  let now = new Date(2026, 10, 18, 0, 0).getTime();
  const { store, cleanup, command } = fixture(() => now), events = [], refreshed = [];
  const key = suffix => `session:${suffix}`;
  const jobs = makeAIJobs({
    store, now: () => now,
    queue: async () => ({ mainId: key('main'), queued: [key('queued')], ranked: [key('ranked')] }),
    steps: async id => { refreshed.push(id); },
    provider: { model: purpose => 'test-' + purpose, globalOrder: true, async run(purpose, ctx) {
      events.push([purpose, ctx.reason ?? ctx.mode, ctx.changes]);
      return { ops: [], priority: { orderedTaskIds: [key('main')] } };
    } },
  });
  const presence = (id, state) => command('presence', { source: 'web', conversationId: id, state });
  const reply = (id, messageId) => command('capture', { source: 'web', conversationId: id,
    messages: [{ id: messageId, role: 'assistant', text: 'TEST ONLY' }] });
  try {
    for (const id of ['main','queued','ranked','other','closed']) {
      presence(id, 'open'); reply(id, 'first');
    }
    presence('closed', 'closed');
    await jobs.promote('main', 'focus');
    await jobs.promote('queued', 'focus');
    await jobs.promote('ranked', 'drag');
    await jobs.tick({ wait: true });
    assert.equal(events.filter(([purpose]) => purpose === 'priority').length, 1);
    const round = events.filter(([purpose]) => purpose === 'reorganization').map(([, id]) => id);
    assert.deepEqual(round, ['graph_increment']);
    now += 1; reply('queued', 'second');
    now += 9 * minute; await jobs.tick({ wait: true });
    assert.equal(events.filter(([, reason]) => reason === 'quiet-queue').length, 0);
    now += minute; await jobs.tick({ wait: true });
    assert.equal(events.filter(([, reason]) => reason === 'quiet-queue').length, 1);
    assert.ok(refreshed.includes(key('queued')));
    now += 20 * minute; await jobs.tick({ wait: true });
    assert.equal(store.row('sessions', 'other').data.inbox, false);
    assert.equal(store.row('nodes', key('closed')).data.status, 'completed');
    assert.equal(store.row('rewards', 'award:' + key('closed')), null);
    assert.ok(events.filter(([purpose]) => purpose === 'reorganization').length >= 2);
    const priorityCount = events.filter(([purpose]) => purpose === 'priority').length;
    now = new Date(2026, 10, 18, 4, 0).getTime();
    await jobs.tick({ wait: true });
    assert.equal(events.filter(([purpose]) => purpose === 'priority').length, priorityCount);
    assert.equal(events.filter(([, id]) => id === 'graph_full').length, 1);
    now += 30 * minute; await jobs.tick({ wait: true });
    assert.equal(events.filter(([, id]) => id === 'graph_full').length, 1);
  } finally { await jobs.close(); cleanup(); }
});

test('at most one warning in two hours when more than three tasks rest on the same model', async () => {
  const now = Date.now(), { store, cleanup, command } = fixture(() => now), alerts = [];
  const jobs = makeAIJobs({ store, notify: async text => { alerts.push(text); },
    provider: { model: () => 'test-alert-model', async run() { throw Error('test failure'); } } });
  try {
    for (let i = 0; i < 5; i++) {
      const conversationId = `fixture-alert-${i}`;
      command('capture', { source: 'web', conversationId,
        messages: [{ id: 'test-reply', role: 'assistant' }] });
      for (let attempt = 0; attempt < 3; attempt++) await jobs.ensureFresh(`session:${conversationId}`, 'focus');
      assert.equal(alerts.length, i >= 3 ? 1 : 0);
    }
    assert.equal(alerts[0], '检查 test-alert-model 是否可用');
  } finally { await jobs.close(); cleanup(); }
});

test('same-title Herdr promotion rebinds the pending row without invoking quick organization', async () => {
  const now = Date.now(), { store, cleanup, command } = fixture(() => now);
  const jobs = makeAIJobs({ store, provider: { model: () => 'test-model', async run() {
    assert.fail('same-name binding should not invoke an AI call');
  } } });
  try {
    const title = 'TEST ONLY exact title';
    const presence = conversationId => command('presence', { source: 'herdr', conversationId, state: 'done', title });
    presence('original');
    const previous = store.row('sessions', 'original');
    store.apply([{ entity: 'sessions', id: 'original', expectedVersion: previous.version, data: { ...previous.data, inbox: false } }]);
    presence('new');
    command('capture', { source: 'herdr', conversationId: 'new', messages: [{ id: 'test-reply', role: 'assistant', text: 'Final answer' }] });
    assert.ok(await jobs.promote('new', 'focus'));
    assert.equal(store.row('sessions', 'new').data.nodeId, previous.data.nodeId);
    assert.equal(store.sidebar().pending[0].nodeId, previous.data.nodeId);
    assert.equal(store.row('nodes', 'session:new').data.visible, false);
    assert.deepEqual(usageRows(store), []);
  } finally { await jobs.close(); cleanup(); }
});

test('FocusFlow queue requests share a rate-limited read and refresh one task through the paired entry', async () => {
  let time = 0;
  const received = [];
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const link = focusflowLink({ token: 'test-only', origin }, {
    clock: () => time,
    async fetcher(url, options) {
      assert.equal(options.headers.Origin, origin);
      assert.equal(options.redirect, 'error');
      received.push([new URL(url).pathname, JSON.parse(options.body)]);
      return new Response(JSON.stringify({ queued: ['test-task'] }));
    },
  });
  await Promise.all([link.queue(), link.queue()]);
  await link.queue();
  time = 60_001;
  await link.queue();
  await link.steps('test-task');
  await link.notice('检查 test 是否可用', 'model:test');
  assert.deepEqual(received, [
    ['/api/session-graph/core-queue', {}], ['/api/session-graph/core-queue', {}],
    ['/api/session-graph/core-refresh-steps', { nodeId: 'test-task' }],
    ['/api/session-graph/core-notice', { title: '检查 test 是否可用', eventId: 'model:test' }],
  ]);
});

test('2026-11-21: agent cards are tiered by how long they were open; closed sessions become 0/3 receipts', async () => {
  const { overlayView } = await import('../step-sync.mjs');
  let now = Date.UTC(2026, 10, 21, 0, 0, 0);
  const { store, cleanup, command } = fixture(() => now);
  try {
    const open = (id, at) => { now = at; command('presence', { source: 'herdr', conversationId: id, state: 'idle', agent: 'claude' });
      command('capture', { source: 'herdr', conversationId: id, messages: [{ id: 'm-' + id, role: 'assistant', text: 'Test only' }] }); };
    const close = (id, at, state = 'closed') => { now = at; command('presence', { source: 'herdr', conversationId: id, state }); };
    const h = 3600e3, t0 = now;
    open('short', t0); open('mid', t0); open('long', t0);
    close('short', t0 + 1 * h);
    close('mid', t0 + 3 * h, 'dormant');
    close('long', t0 + 25 * h);
    const tier = id => store.row('rewards', `award:session:${id}`)?.data?.entry?.tier;
    assert.deepEqual([tier('short'), tier('mid'), tier('long')], ['low', 'medium', 'high']);
    const ids = overlayView(store).closed.map(row => row.id).sort();
    assert.deepEqual(ids, ['long', 'mid', 'short']);
  } finally { cleanup(); }
});

test('2026-11-21: a Herdr session id with no messages closing (pane id swap) is no finished task', async () => {
  const { overlayView } = await import('../step-sync.mjs');
  let now = Date.UTC(2026, 10, 21, 0, 0, 0);
  const { store, cleanup, command } = fixture(() => now);
  try {
    command('presence', { source: 'herdr', conversationId: 'ghost', state: 'idle', agent: 'claude', title: 'claude' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'ghost', state: 'closed' });
    assert.equal(store.row('rewards', 'award:session:ghost')?.data, undefined);
    assert.equal(store.row('nodes', 'session:ghost')?.data?.user?.deleted, true);
    assert.deepEqual(overlayView(store).closed.map(row => row.id), []);
  } finally { cleanup(); }
});

test('named agy Herdr session without captured messages still awards and emits 0/3 receipt on close, while bare agy stays phantom', async () => {
  const { overlayView } = await import('../step-sync.mjs');
  let now = Date.UTC(2026, 10, 23, 0, 0, 0);
  const { store, cleanup, command } = fixture(() => now);
  try {
    command('presence', { source: 'herdr', conversationId: 'agy-real', state: 'working', agent: 'agy', title: 'LinuxDo 定时打开脚本设置' });
    command('presence', { source: 'herdr', conversationId: 'agy-bare', state: 'idle', agent: 'agy', title: 'agy' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'agy-real', state: 'closed' });
    command('presence', { source: 'herdr', conversationId: 'agy-bare', state: 'closed' });
    assert.equal(store.row('rewards', 'award:session:agy-real')?.data?.entry?.tier, 'low');
    assert.equal(store.row('nodes', 'session:agy-real')?.data?.status, 'completed');
    assert.equal(store.row('rewards', 'award:session:agy-bare')?.data, undefined);
    assert.equal(store.row('nodes', 'session:agy-bare')?.data?.user?.deleted, true);
    assert.deepEqual(overlayView(store).closed.map(row => row.id), ['agy-real']);
  } finally { cleanup(); }
});

test('2026-11-23: promoting a placeholder-titled agy session does not hijack it onto an old agy card', async () => {
  let now = Date.UTC(2026, 10, 23, 0, 0, 0);
  const { store, cleanup, command } = fixture(() => now);
  const jobs = makeAIJobs({ store, now: () => now, provider: { model: () => 'test-model', async run() { return { ops: [] }; } } });
  try {
    // Existing non-inbox agy session whose card is deleted/shared.
    command('presence', { source: 'herdr', conversationId: 'agy-old', state: 'idle', agent: 'agy', title: 'agy' });
    await jobs.promote('agy-old', 'age');
    command('SG_DELETE_NODE', { nodeId: 'session:agy-old' });
    // New agy session opens as 'agy', ages out of inbox before getting renamed, then gets named and closes.
    now += 60_000;
    command('presence', { source: 'herdr', conversationId: 'agy-new', state: 'idle', agent: 'agy', title: 'agy' });
    now += 31 * 60_000;
    await jobs.promote('agy-new', 'age');
    assert.equal(store.row('sessions', 'agy-new').data.nodeId, 'session:agy-new');
    assert.equal(store.row('nodes', 'session:agy-new').data.auto?.mergedInto, undefined);
    now += 3 * 3600_000;
    command('presence', { source: 'herdr', conversationId: 'agy-new', state: 'working', agent: 'agy', title: 'AI 拆解步骤显示优化' });
    command('presence', { source: 'herdr', conversationId: 'agy-new', state: 'done', agent: 'agy', title: 'AI 拆解步骤显示优化' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'agy-new', state: 'closed' });
    const reward = store.row('rewards', 'award:session:agy-new')?.data?.entry;
    assert.equal(reward?.title, 'AI 拆解步骤显示优化');
    assert.equal(reward?.tier, 'low');
    assert.equal(store.row('nodes', 'session:agy-new')?.data?.status, 'completed');
  } finally { await jobs.close(); cleanup(); }
});

test('2026-11-23: idle /new Herdr session counts duration from firstActiveAt, not idle openedAt', async () => {
  let now = Date.UTC(2026, 10, 23, 13, 39, 0);
  const { store, cleanup, command } = fixture(() => now);
  try {
    const h = 3600e3, m = 60e3, t0 = now;
    // agy /new sits idle for 3h14m, then starts working and closes 31m later -> low
    command('presence', { source: 'herdr', conversationId: 'agy-idle-new', state: 'idle', agent: 'agy', title: 'agy' });
    // claude /new sits idle for 3h, then gets first captured message and closes 30m later -> low
    command('presence', { source: 'herdr', conversationId: 'claude-idle-new', state: 'idle', agent: 'claude', title: 'claude' });
    // agy /new sits idle for 3h, then works for 2h30m before closing -> medium
    command('presence', { source: 'herdr', conversationId: 'agy-long-work', state: 'idle', agent: 'agy', title: 'agy' });

    now = t0 + 3 * h + 14 * m;
    command('presence', { source: 'herdr', conversationId: 'agy-idle-new', state: 'working', agent: 'agy', title: 'agy' });
    command('capture', { source: 'herdr', conversationId: 'claude-idle-new', messages: [{ id: 'm1', role: 'user', text: 'hello' }] });
    command('presence', { source: 'herdr', conversationId: 'agy-long-work', state: 'working', agent: 'agy', title: '长期调试任务' });

    now += 15_000;
    command('presence', { source: 'herdr', conversationId: 'agy-idle-new', state: 'working', agent: 'agy', title: 'LinuxDo 16点定时运行检查' });

    now = t0 + 3 * h + 45 * m;
    command('presence', { source: 'herdr', conversationId: 'agy-idle-new', state: 'closed' });
    command('presence', { source: 'herdr', conversationId: 'claude-idle-new', state: 'closed' });

    now = t0 + 5 * h + 45 * m;
    command('presence', { source: 'herdr', conversationId: 'agy-long-work', state: 'closed' });

    const tier = id => store.row('rewards', `award:session:${id}`)?.data?.entry?.tier;
    assert.equal(tier('agy-idle-new'), 'low');
    assert.equal(tier('claude-idle-new'), 'low');
    assert.equal(tier('agy-long-work'), 'medium');
  } finally { cleanup(); }
});

test('2026-11-23: same-title Herdr promotion ignores completed/deleted cards, and automatic reopen/phantom-restore still awards on close', async () => {
  let now = Date.UTC(2026, 10, 23, 0, 0, 0);
  const { store, cleanup, command } = fixture(() => now);
  const jobs = makeAIJobs({ store, now: () => now, provider: { model: () => 'test-model', async run() { return { ops: [] }; } } });
  try {
    // 1. Completed same-title card must not absorb a brand-new session.
    command('presence', { source: 'herdr', conversationId: 'done-1', state: 'working', agent: 'agy', title: '重复任务标题' });
    await jobs.promote('done-1', 'age');
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'done-1', state: 'closed' });
    assert.equal(store.row('nodes', 'session:done-1').data.status, 'completed');
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'done-2', state: 'working', agent: 'agy', title: '重复任务标题' });
    await jobs.promote('done-2', 'age');
    assert.equal(store.row('sessions', 'done-2').data.nodeId, 'session:done-2');
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'done-2', state: 'closed' });
    assert.equal(store.row('rewards', 'award:session:done-2')?.data?.entry?.title, '重复任务标题');

    // 2. Phantom-deleted agy card restored when the session comes back alive and gets a real title.
    command('presence', { source: 'herdr', conversationId: 'agy-flap', state: 'idle', agent: 'agy', title: 'agy' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'agy-flap', state: 'closed' });
    assert.equal(store.row('nodes', 'session:agy-flap').data.user.deleted, true);
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'agy-flap', state: 'working', agent: 'agy', title: '恢复后的 AGY 任务' });
    assert.equal(store.row('nodes', 'session:agy-flap').data.user.deleted, false);
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'agy-flap', state: 'closed' });
    assert.equal(store.row('rewards', 'award:session:agy-flap')?.data?.entry?.title, '恢复后的 AGY 任务');

    // 3. Reopened session does not set user.accepted=false (which would block future auto-acceptance).
    command('presence', { source: 'herdr', conversationId: 'reopen-1', state: 'working', agent: 'agy', title: '先关再开的任务' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'reopen-1', state: 'closed' });
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'reopen-1', state: 'working', agent: 'agy', title: '先关再开的任务' });
    assert.equal(Object.hasOwn(store.row('nodes', 'session:reopen-1').data.user ?? {}, 'accepted'), false);
    now += 5000;
    command('presence', { source: 'herdr', conversationId: 'reopen-1', state: 'closed' });
    assert.equal(store.row('nodes', 'session:reopen-1').data.status, 'completed');
  } finally { await jobs.close(); cleanup(); }
});
