import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { makeAIJobs, usageRows } from '../ai-jobs.mjs';
import { applyInteraction } from '../interaction.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { modelErrorLog, nextVertexReset } from '../ai-diagnostics.mjs';
import { resetFastLaneHealth } from '../.candidate-extension/semantic-adapter.js';

function fixture(t, clock) {
  const dir = mkdtempSync(join(tmpdir(), 'sg-core-followup5-'));
  const store = new Store(join(dir, 'graph.sqlite3'), { clock });
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  return store;
}

test('a real relay-shaped 429 pauses the lane across restart until the first tick after Pacific reset', async t => {
  let at = Date.parse('2026-11-19T07:57:00Z'), sends = 0;
  const reset = Date.parse('2026-11-19T08:01:00Z'), store = fixture(t, () => at);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; resetFastLaneHealth(); });
  globalThis.fetch = async (url, request) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:8767\//);
    ++sends;
    if (at < reset)
      return Response.json({ error: { message: '今日 Vertex 备用预算 $30 已用完（已记 $30.05，按太平洋时间零点重置）' } }, { status: 429 });
    const input = JSON.parse(JSON.parse(request.body).messages[1].content);
    const content = JSON.stringify(input.tasks ? {
      tasks: input.tasks.map(({ id }) => ({ id, importance_tier: 'medium', decision: 'keep' })),
    } : {});
    return Response.json({ choices: [{ message: { content } }],
      usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 240,
        prompt_tokens_details: { cached_tokens: 100 } } });
  };
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ provider: 'api', backup: { headers: {} } }), store);
  const errors = [], usage = [];
  const start = () => makeAIJobs({ store, provider, onError: (e, meta) => errors.push([e.status, meta]),
    onUsage: data => usage.push(data) });
  const add = id => {
    applyInteraction(store, { id, type: 'capture', payload: { source: 'web', conversationId: id,
      messages: [{ id: 'test', role: 'assistant', text: 'test only' }] } });
    return store.row('sessions', id).data.nodeId;
  };
  const a = add('a'), b = add('b');
  store.apply([['ai:last-tick', { at }], ['ai:daily', { day: new Date(at).toLocaleDateString('en-CA') }]]
    .map(([id, data]) => ({ entity: 'meta', id, expectedVersion: 0, data })));
  let jobs = start();
  await jobs.ensureFresh(a, 'focus');
  await jobs.ensureFresh(b, 'promote');
  assert.equal(await jobs.priority(), false);
  assert.equal(store.row('meta', 'ai:priority').data.budgetPending, true);
  assert.equal(sends, 1);
  const rest = store.row('meta', `rest:gemini-3.8-flash:${a}`).data;
  assert.deepEqual([rest.consecutive, rest.lastStatus, rest.until], [0, 429, reset]);
  assert.equal(errors[0][1].retryAt, new Date(reset).toISOString());
  await jobs.close();
  jobs = start();
  try {
    at = reset - 1;
    await jobs.tick({ wait: true });
    assert.equal(sends, 1);
    at = reset;
    await jobs.tick({ wait: true });
    // Both cards just went through quick; the title-only priority call is now skipped.
    assert.equal(sends, 3);
    assert.equal(usage[1].input, 200);
    assert.equal(usage[1].output, 40);
    assert.equal(usage[1].cost, 0.000233);
    assert.equal(usage[1].workflow, 'task-quick');
    assert.equal(usage.filter(item => item.workflow === 'task-quick' && item.ok).length, 2);
    assert.ok(usage.every(item => item.workflow !== 'priority'));
    assert.ok(store.row('meta', 'graph:priority').data.value);
    assert.equal(store.row('meta', 'ai:last-tick').data.at, reset - 240_000);
  } finally { await jobs.close(); }
});

test('ordinary 429 still rests on the third failure and records the status', async t => {
  const at = Date.now(), store = fixture(t, () => at);
  const jobs = makeAIJobs({ store, provider: { model: () => 'fixture', async run() {
    throw Object.assign(Error('Too Many Requests'), { status: 429 });
  } } });
  try {
    applyInteraction(store, { id: 'fixture', type: 'capture', payload: { source: 'web', conversationId: 'ordinary',
      messages: [{ id: 'test', role: 'assistant' }] } });
    const id = store.row('sessions', 'ordinary').data.nodeId;
    for (let i = 0; i < 4; i++) await jobs.ensureFresh(id, 'focus');
    const data = store.row('meta', `rest:fixture:${id}`).data;
    assert.deepEqual([data.consecutive, data.lastStatus, data.until], [3, 429, at + 30 * 60_000]);
    assert.equal(store.row('meta', 'ai:vertex-budget'), null);
  } finally { await jobs.close(); }
});

test('the final request guard rejects an oversized quick request even without batch planning', async t => {
  const store = fixture(t), original = globalThis.fetch, errors = [];
  let sends = 0;
  globalThis.fetch = async () => { sends++; throw Error('unexpected fetch'); };
  t.after(() => { globalThis.fetch = original; });
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ provider: 'api', backup: { headers: {} } }), store);
  provider.estimateQuick = undefined;
  const jobs = makeAIJobs({ store, provider, onError: error => errors.push(error) });
  try {
    applyInteraction(store, { id: 'capture', type: 'capture', payload: { source: 'web', conversationId: 'large',
      messages: Array.from({ length: 12 }, (_, i) => ({ id: `line-${i}`, role: 'assistant', text: 'a'.repeat(23_000) })) } });
    const id = store.row('sessions', 'large').data.nodeId;
    await jobs.ensureFresh(id, 'focus');
    await jobs.ensureFresh(id, 'focus');
    assert.equal(sends, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'MODEL_INPUT_TOO_LARGE');
    assert.ok(usageRows(store)[0].skippedEstimatedInput > 60_000);
    assert.equal(usageRows(store)[0].skipped, 1);
    assert.equal(usageRows(store)[0].input, 0);
    assert.equal(store.row('meta', 'merged:' + id), null);
  } finally { await jobs.close(); }
});

test('priority only sends the newly added task and retains an existing task assessment', async t => {
  let at = Date.now();
  const store = fixture(t, () => at), requests = [], original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const node = id => ({ entity: 'nodes', id, expectedVersion: store.row('nodes', id)?.version ?? 0,
    data: { id, type: 'Task', title: id, auto: { title: id }, status: 'unfinished' } });
  store.apply([node('prior')]);
  const previous = { aiImportanceTier: 'high', importanceTier: 'high', rank: 1,
    decision: 'keep', executionPlan: 'a'.repeat(200_000) };
  store.apply([{ entity: 'meta', id: 'graph:priority', expectedVersion: 0,
    data: { value: { items: { prior: previous }, reviewedTaskIds: ['prior'], orderedTaskIds: ['prior'] } } }]);
  globalThis.fetch = async (_url, request) => {
    const prompt = JSON.parse(JSON.parse(request.body).messages[1].content);
    requests.push(prompt);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      tasks: prompt.tasks.map(({ id }) => ({ id, importance_tier: 'medium', decision: 'keep', rank: 1 })),
    }) } }], usage: { prompt_tokens: 200 } });
  };
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ provider: 'api', backup: { headers: {} } }), store);
  const jobs = makeAIJobs({ store, provider });
  try {
    store.apply([node('new')]);
    assert.equal(await jobs.priority(), true);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].tasks.map(task => task.id), ['new']);
    assert.deepEqual(requests[0].previous_review.items, {});
    const saved = () => store.row('meta', 'graph:priority').data.value;
    assert.equal(saved().items.prior.executionPlan, previous.executionPlan);
    assert.deepEqual(saved().orderedTaskIds, ['prior', 'new']);
    at += 1_800_000;
    store.apply([{ ...node('new'), data: null }]);
    assert.equal(await jobs.priority(), true);
    assert.equal(requests.length, 1);
    assert.deepEqual(saved().orderedTaskIds, ['prior']);
  } finally { await jobs.close(); }
});

test('Pacific midnight handles both DST transitions and logs redact before truncation', () => {
  for (const [from, to] of [['2026-03-07T20:00Z','2026-03-08T08:01Z'],
    ['2026-03-08T20:00Z','2026-03-09T07:01Z'], ['2026-10-31T20:00Z','2026-11-01T07:01Z'],
    ['2026-11-01T20:00Z','2026-11-02T08:01Z']]) {
    assert.equal(nextVertexReset(Date.parse(from)), Date.parse(to));
  }
  const error = Object.assign(Error(`429 Bearer test-bearer api_key="test-key" test-literal ${'界'.repeat(240)}`), { status: 429 });
  const log = modelErrorLog(error, ['test-literal']);
  assert.equal(log.status, 429);
  assert.equal(Array.from(log.message).length, 200);
  assert.doesNotMatch(log.message, /test-(bearer|key|literal)/);
});

test('WAL returns to the 64 MiB limit on reuse without changing the default automatic checkpoint', t => {
  const store = fixture(t), { db } = store;
  const cap = 64 * 1024 * 1024, bytes = () => statSync(store.path + '-wal').size;
  assert.equal(db.prepare('PRAGMA journal_size_limit').get().journal_size_limit, cap);
  assert.equal(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 1000);
  db.exec('CREATE TABLE wal_fixture (payload BLOB); BEGIN;');
  const insert = db.prepare('INSERT INTO wal_fixture VALUES (zeroblob(1048576))');
  for (let i = 0; i < 68; i++) insert.run();
  db.exec('COMMIT');
  const peak = bytes();
  assert.ok(peak > cap);
  insert.run();
  const reused = bytes();
  assert.ok(reused <= cap);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  assert.equal(bytes(), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM wal_fixture').get().n, 69);
  t.diagnostic(`WAL bytes: ${peak} -> ${reused} -> ${bytes()}`);
});
