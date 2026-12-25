import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { Store } from '../store.mjs';
import { makeAIJobs, QUICK_PRIORITY_BACKFILL, selectPriorityTasks } from '../ai-jobs.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { incrementalWire } from '../.candidate-extension/semantic-wire.js';
import { quickContext } from '../quick-context.mjs';
import { PATCH_SCHEMA } from '../.candidate-extension/semantic-adapter.js';

const directory = fileURLToPath(new URL('../.candidate-extension/', import.meta.url));
const score = {
  importance_tier: 'medium', urgency_tier: 'low', goal_channel: 'side', decision: 'keep',
  reason: '对话要求核查真实买方并完成一次报价，子卡明确先验证付费需求。',
};
const put = (store, entity, id, data) => ({ entity, id, data, expectedVersion: store.row(entity, id)?.version ?? 0 });
function seed(store, id = 'root', user = {}) {
  store.apply([
    put(store, 'nodes', id, { id, type: 'Task', title: '机会验证', summary: '', user,
      auto: { title: '机会验证', summary: '', status: 'normal' }, status: 'unfinished', source: { conversationId: 's:' + id } }),
    put(store, 'sessions', 's:' + id, { source: 'herdr', state: 'idle', nodeId: id, inbox: false }),
    put(store, 'messages', 'm:' + id, { sourceId: 's:' + id, originalId: 'm1', position: 0, role: 'user',
      capturedAt: store.clock(), text: '核查真实买方，完成一次报价，先验证付费需求。' }),
  ]);
}
async function fixture(t, { run, at = 1_800_000_000_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sg-quick-priority-'));
  const store = new Store(join(dir, 'store.sqlite3'), { clock: () => at });
  const base = await legacyModels(directory, () => ({ provider: 'api', backup: { headers: {} } }), store);
  const events = [];
  const provider = { ...base, model: () => 'test-only-sol', revision: () => 'fixture',
    run: run ?? (async () => ({ projected: true, ops: [], taskPriority: score })) };
  const jobs = makeAIJobs({ store, provider, onEvent: event => events.push(event) });
  t.after(async () => { await jobs.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, jobs, base, events };
}

test('quick score and structure share one transaction, keep move feedback and retain old items', async t => {
  const f = await fixture(t, { run: async (_purpose, ctx) => ({ projected: true, taskPriority: score,
    ops: [{ entity: 'nodes', id: ctx.root, data: { ...ctx.nodes[0].data, summary: '报价验证', auto: {
      ...ctx.nodes[0].data.auto, summary: '报价验证' } } }] }) });
  const { store, jobs } = f;
  seed(store);
  store.apply([put(store, 'nodes', 'old', { id: 'old', type: 'Task', title: '旧任务', auto: { title: '旧任务' } }),
    put(store, 'meta', 'graph:priority', { value: { moveRevision: 7, changes: [{ kind: 'move', taskId: 'old' }],
      items: { old: { importanceTier: 'high', rank: 1, executionPlan: '保留原计划' } },
      reviewedTaskIds: ['old'], orderedTaskIds: ['old'] } })]);
  await jobs.ensureFresh('root', 'focus');
  const p = store.row('meta', 'graph:priority').data.value;
  assert.equal(p.items.root.source, 'quick');
  assert.equal(p.items.root.reason, score.reason);
  assert.equal(p.items.old.executionPlan, '保留原计划');
  assert.equal(p.moveRevision, 7);
  assert.ok(p.changes.some(c => c.kind === 'move'));
  const rows = store.db.prepare(`SELECT tx,entity,id FROM changes WHERE group_id LIKE 'quick:%'`).all();
  assert.equal(new Set(rows.map(r => r.tx)).size, 1);
  assert.ok(rows.some(r => r.id === 'root'));
  assert.ok(rows.some(r => r.id === 'graph:priority'));
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 0);
});

for (const [label, bad] of [
  ['missing', undefined], ['bad tier', { ...score, importance_tier: 'highest' }],
  ['nonobject', 'high'], ['incomplete', { importance_tier: 'high' }],
  ['wrong root', { ...score, id: 'other' }], ['empty reason', { ...score, reason: '' }],
]) test(`quick ${label} priority leaves structure valid and the prior score unchanged`, async t => {
  const { store, jobs } = await fixture(t, { run: async (_purpose, ctx) => ({ projected: true, taskPriority: bad,
    ops: [{ entity: 'nodes', id: ctx.root, data: { ...ctx.nodes[0].data, summary: '结构仍生效' } }] }) });
  seed(store);
  const prior = { items: { root: { importanceTier: 'low', reason: '旧原因' } } };
  store.apply([put(store, 'meta', 'graph:priority', { value: prior })]);
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 1);
  assert.equal(store.row('nodes', 'root').data.summary, '结构仍生效');
  assert.deepEqual(store.row('meta', 'graph:priority').data.value, prior);
});

test('manual priority and rank remain authoritative over the quick model', async t => {
  const { store, jobs } = await fixture(t, { run: async () => ({ ops: [], taskPriority: {
    ...score, importance_tier: 'low', decision: 'exclude', goal_channel: 'none',
  } }) });
  seed(store, 'root', { priority: 'high', priorityRank: 0, goalChannel: 'job' });
  await jobs.ensureFresh('root', 'focus');
  const item = store.row('meta', 'graph:priority').data.value.items.root;
  assert.equal(item.aiImportanceTier, 'low');
  assert.equal(item.importanceTier, 'high');
  assert.equal(item.userRank, 0);
  assert.equal(item.decision, 'keep');
  assert.equal(item.goalChannel, 'job');
  assert.equal(store.row('nodes', 'root').data.user.priorityRank, 0);
});

test('an intervening priority version change saves neither stale score nor structure/cursor, then recovers', async t => {
  let first = true;
  const { store, jobs, events } = await fixture(t, { run: async (_purpose, ctx) => {
    if (first) {
      first = false;
      store.apply([put(store, 'meta', 'graph:priority', { value: { items: { root: { reason: '并发评审' } } } })]);
    }
    return { projected: true, taskPriority: score, ops: [
      { entity: 'nodes', id: ctx.root, data: { ...ctx.nodes[0].data, summary: '模型结构' } },
    ] };
  } });
  seed(store);
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 0);
  assert.equal(store.row('nodes', 'root').data.summary, '');
  assert.equal(store.row('meta', 'merged:root'), null);
  assert.equal(store.row('meta', 'graph:priority').data.value.items.root.reason, '并发评审');
  assert.ok(events.some(e => e.event === 'quick-priority-conflict'));
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 1);
});

test('a changed dialogue while quick is running cannot attach an old score to new content', async t => {
  const { store, jobs } = await fixture(t, { run: async () => {
    const entry = store.row('sessions', 's:root');
    store.apply([put(store, 'sessions', 's:root', { ...entry.data, latestReplyAt: store.clock() + 1 })]);
    return { ops: [], taskPriority: score };
  } });
  seed(store);
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 0);
  assert.equal(store.row('meta', 'graph:priority'), null);
});

test('a conflict detected inside the atomic commit rolls back structure and cursor', async t => {
  const { store, jobs } = await fixture(t, { run: async (_purpose, ctx) => ({ projected: true,
    taskPriority: score, ops: [{ entity: 'nodes', id: ctx.root,
      data: { ...ctx.nodes[0].data, summary: '不得部分提交' } }] }) });
  seed(store);
  const apply = store.apply.bind(store);
  let conflict = true;
  store.apply = (ops, options) => {
    if (conflict && options?.groupId?.startsWith('quick:')) {
      conflict = false;
      apply([put(store, 'meta', 'graph:priority', { value: { items: { root: { reason: '提交前并发更新' } } } })]);
    }
    return apply(ops, options);
  };
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 0);
  assert.equal(store.row('nodes', 'root').data.summary, '');
  assert.equal(store.row('meta', 'merged:root'), null);
  assert.equal(store.row('meta', 'graph:priority').data.value.items.root.reason, '提交前并发更新');
  assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 1);
});

test('a priority call started before quick cannot overwrite the quick score when it finishes', async t => {
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  const { store, jobs } = await fixture(t, { run: async purpose => {
    if (purpose === 'quick') return { ops: [], taskPriority: score };
    started(); await wait;
    return { priority: { items: { root: { importanceTier: 'low', reason: '过时标题评审' } } } };
  } });
  seed(store);
  const old = jobs.priority({ manual: true });
  await ready;
  await jobs.ensureFresh('root', 'focus');
  finish();
  assert.equal(await old, false);
  const item = store.row('meta', 'graph:priority').data.value.items.root;
  assert.equal(item.source, 'quick');
  assert.equal(item.reason, score.reason);
});

test('priority sends only never-quick cards, including a manually requested round', async t => {
  const calls = [];
  const { store, jobs } = await fixture(t, { run: async (purpose, ctx) => {
    calls.push([purpose, ctx.changedTasks?.map(r => r.id)]);
    if (purpose === 'quick') return { ops: [], taskPriority: score };
    return { priority: store.row('meta', 'graph:priority')?.data.value ?? {} };
  } });
  seed(store);
  seed(store, 'merged-without-score');
  await jobs.ensureFresh('root', 'focus');
  store.apply([put(store, 'meta', 'merged:merged-without-score', { at: store.clock(), through: {} }),
    put(store, 'nodes', 'manual', { id: 'manual', type: 'Task', title: '手建任务', auto: { title: '手建任务' } })]);
  await jobs.priority({ manual: true });
  assert.deepEqual(calls.at(-1), ['priority', ['manual']]);
});

test('unchanged quick-scored card does not make another model request', async t => {
  let requests = 0;
  const { store, base } = await fixture(t);
  seed(store);
  store.apply([put(store, 'meta', 'graph:priority', { value: { items: {
    root: { source: 'quick', importanceTier: 'medium', aiImportanceTier: 'medium', rank: 1, decision: 'keep' },
  }, reviewedTaskIds: ['root'], orderedTaskIds: ['root'] } })]);
  const provider = { ...base, model: () => 'test-only', run: async (...args) => {
    requests++; return base.run(...args);
  } };
  const jobs = makeAIJobs({ store, provider });
  t.after(() => jobs.close());
  let httpRequests = 0;
  t.mock.method(globalThis, 'fetch', () => { httpRequests++; throw Error('unexpected network request'); });
  await jobs.priority();
  assert.equal(requests, 1); // Local ordering provider invocation; no analyzePriority HTTP request.
  assert.equal(httpRequests, 0);
  assert.equal(store.row('meta', 'graph:priority').data.value.items.root.source, 'quick');
  assert.equal(await jobs.priority(), false);
});

test('historical backfill scores without moving the existing message cursor', async t => {
  let seen;
  const { store, jobs } = await fixture(t, { run: async (_purpose, ctx) => {
    seen = ctx; return { ops: [], taskPriority: score };
  } });
  seed(store);
  const initial = quickContext(store, 'root', null, new Map());
  const through = { 's:root': { legacy: [-1, ''], captured: initial.messages[0].cursorKey } };
  store.apply([put(store, 'meta', 'merged:root', { at: store.clock(), through })]);
  await jobs.ensureFresh('root', 'focus');
  assert.equal(seen.priorityBackfill, true);
  assert.match(seen.messages[0].data.text, /完成一次报价/);
  assert.deepEqual(store.row('meta', 'merged:root').data.through, through);
});

test('backfill runs at most two cards per heartbeat, survives reopen and clears attempts when done', async t => {
  let calls = 0;
  const { store, jobs, base } = await fixture(t, { run: async purpose => {
    if (purpose === 'quick') calls++;
    return { ops: [], taskPriority: score };
  } });
  const ids = ['session:herdr:a', 'session:herdr:b', 'session:herdr:c'];
  for (const id of ids) seed(store, id);
  store.apply([put(store, 'meta', 'ai:last-tick', { at: store.clock() }),
    put(store, 'meta', 'ai:daily', { day: new Date(store.clock()).toLocaleDateString('en-CA') })]);
  await jobs.tick({ wait: true });
  assert.equal(calls, 2);
  assert.equal(store.row('meta', QUICK_PRIORITY_BACKFILL).data.pending.length, 1);
  await jobs.close();
  const reopened = makeAIJobs({ store, provider: { ...base, model: () => 'test-only',
    run: async purpose => { if (purpose === 'quick') calls++; return { ops: [], taskPriority: score }; } } });
  t.after(() => reopened.close());
  await reopened.tick({ wait: true });
  assert.equal(calls, 3);
  const done = store.row('meta', QUICK_PRIORITY_BACKFILL).data;
  assert.equal(done.done, true);
  assert.equal(done.completed, 3);
  assert.deepEqual(done.attempts, {});
  await reopened.tick({ wait: true });
  assert.equal(calls, 3);
});

test('missing backfill scores retire after three attempts rather than looping forever', async t => {
  let calls = 0;
  const { store, jobs } = await fixture(t, { run: async purpose => {
    if (purpose === 'quick') calls++; return { ops: [] };
  } });
  seed(store, 'session:herdr:a');
  store.apply([put(store, 'meta', 'ai:last-tick', { at: store.clock() }),
    put(store, 'meta', 'ai:daily', { day: new Date(store.clock()).toLocaleDateString('en-CA') })]);
  for (let i = 0; i < 4; i++) await jobs.tick({ wait: true });
  assert.equal(calls, 3);
  const done = store.row('meta', QUICK_PRIORITY_BACKFILL).data;
  assert.equal(done.done, true);
  assert.equal(done.abandoned, 1);
  assert.deepEqual(done.attempts, {});
});

test('wire aliases the root priority target and restores a returned root ID without touching evidence', () => {
  const original = { local_graph: { nodes: [{ id: 'long:root', parent_id: null }] },
    task_priority_task_id: 'long:root', preference_text: '偏好 long:root', priority_feedback: '反馈 long:root',
    new_messages: [{ id: 'm1', text: 'long:root 是原文' }] };
  const wire = incrementalWire(original);
  assert.equal(wire.input.task_priority_task_id, 'sgref_0');
  assert.equal(wire.input.preference_text, original.preference_text);
  assert.equal(wire.input.priority_feedback, original.priority_feedback);
  assert.equal(wire.input.new_messages[0].text, original.new_messages[0].text);
  assert.equal(wire.restore({ task_priority: { ...score, id: 'sgref_0' } }).task_priority.id, 'long:root');
});

test('real quick adapter carries the shared preferences/feedback and optional priority schema', async t => {
  const { store, base } = await fixture(t);
  seed(store, 'root', { priority: 'low', priorityRank: 2 });
  store.apply([put(store, 'meta', 'ctg:priority-settings:v1', { value: { preferenceText: '先真实报价，后长研究' } }),
    put(store, 'meta', 'priority-feedback:review:1:root', { savedAt: 1, taskId: 'root', text: '先接触买方',
      change: { title: '机会验证', kind: 'into-top5', reason: '真实行动' } })]);
  let request, input;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    request = JSON.parse(options.body);
    input = JSON.parse(request.input);
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ content: [{
      type: 'output_text', text: JSON.stringify({ add_nodes: [], update_nodes: [], add_edges: [], task_priority: score }),
    }] }] } }) + '\n\n');
  });
  const real = await legacyModels(directory, () => ({ reorganization: { provider: 'api', api: {
    baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['TEST ONLY'], model: 'test-only',
    protocol: 'responses', strictSchema: true,
  } } }), store);
  const result = await real.run('quick', quickContext(store, 'root', null, new Map()), undefined,
    { model: 'test-only', route: 'sub2api', effort: 'high' });
  assert.equal(input.preference_text, '先真实报价，后长研究');
  assert.match(input.priority_feedback, /先接触买方/);
  assert.equal(input.task_priority_task_id, 'sgref_0');
  assert.equal(input.local_graph.nodes[0].user_priority, 'low');
  assert.match(request.instructions, /reason MUST be Chinese/);
  assert.equal(request.max_output_tokens, 16384);
  assert.ok(PATCH_SCHEMA.properties.task_priority);
  assert.ok(!PATCH_SCHEMA.required.includes('task_priority'));
  assert.deepEqual(result.taskPriority, score);
  assert.equal(typeof base.mergeTaskPriority, 'function');
});

test('focused reorganization returns only this root priority for the atomic caller', async t => {
  const { store } = await fixture(t);
  seed(store);
  let prompt;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    prompt = JSON.parse(options.body).instructions;
    const patch = { update_nodes: [], merges: [], splits: [], remove_edge_ids: [], add_edges: [],
      priority_review: { tasks: [{ ...score, id: 'other' }, { ...score, id: 'root' }] } };
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ content: [{
      type: 'output_text', text: JSON.stringify(patch),
    }] }] } }) + '\n\n');
  });
  const provider = await legacyModels(directory, () => ({ reorganization: { provider: 'api', api: {
    baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['TEST ONLY'], model: 'test-only',
    protocol: 'responses', strictSchema: true,
  } } }), store);
  const result = await provider.run('reorganization', quickContext(store, 'root', null, new Map()));
  assert.equal(result.taskPriority.id, 'root');
  const priorityOp = result.ops.find(op => op.entity === 'meta' && op.id === 'graph:priority');
  assert.equal(priorityOp.data.value.items.root.source, 'quick');
  assert.equal(priorityOp.data.value.items.other, undefined);
  assert.equal(result.atomic, true);
  store.apply(result.ops.map(op => ({ ...op,
    expectedVersion: op.expectedVersion ?? store.row(op.entity, op.id)?.version ?? 0 })), { atomic: result.atomic });
  assert.equal(store.row('meta', 'graph:priority').data.value.items.root.reason, score.reason);
  assert.match(prompt, /priority_review.tasks 中只评本次 tasks 给出的根任务/);
});

test('priority candidate selection remains bounded at 4500 cards', () => {
  const list = Array.from({ length: 4500 }, (_, i) => ({ id: String(i) }));
  const reviewed = { items: Object.fromEntries(list.slice(0, 4000).map(({ id }) => [id, { source: 'quick' }])) };
  const began = performance.now();
  for (let i = 0; i < 100; i++) assert.equal(selectPriorityTasks(list, reviewed, new Set()).length, 500);
  const elapsed = (performance.now() - began) / 100;
  console.log(JSON.stringify({ benchmark: 'priority-selection-4500', averageMs: elapsed, iterations: 100 }));
  assert.ok(elapsed < 100);
});

test('SIGKILL during a scored quick transaction leaves no half-write and the next quick recovers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-quick-crash-')), path = join(dir, 'store.sqlite3');
  let store = new Store(path);
  seed(store);
  store.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./quick-priority-crash.mjs', import.meta.url)), path],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const ready = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString()),
    once(child, 'exit').then(([code]) => { throw Error(`crash child exited ${code}: ${stderr}`); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('crash child timeout')), 10000); timer.unref(); }),
  ]);
  assert.match(ready, /inside-quick-transaction/);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  store = new Store(path);
  const provider = await legacyModels(directory, () => ({}), store);
  const jobs = makeAIJobs({ store, provider: { ...provider, model: () => 'test-only',
    run: async () => ({ ops: [], taskPriority: score }) } });
  try {
    assert.equal(store.row('nodes', 'root').data.summary, '');
    assert.equal(store.row('meta', 'merged:root'), null);
    assert.equal(store.row('meta', 'graph:priority'), null);
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal((await jobs.ensureFresh('root', 'focus')).batches, 1);
    assert.equal(store.row('meta', 'graph:priority').data.value.items.root.source, 'quick');
  } finally { await jobs.close(); store.close(); }
});
