import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { semanticAdapter } from '../.candidate-extension/semantic-adapter.js';
import { makeAIJobs } from '../ai-jobs.mjs';

const directory = fileURLToPath(new URL('../.candidate-extension/', import.meta.url));
const item = id => ({ id, rank: 1, importance_tier: 'medium', urgency_tier: 'low',
  goal_channel: 'growth', decision: 'keep', reason: '核查当前交付结果。' });
const put = (store, entity, id, data) => ({ entity, id, data,
  expectedVersion: store.row(entity, id)?.version ?? 0 });
async function fixture(t) {
  const store = new Store(':memory:');
  const base = await legacyModels(directory, () => ({ provider: 'api', backup: { headers: {} } }), store);
  t.after(() => store.close());
  const card = (id, type = 'Task', extra = {}) => {
    store.apply([put(store, 'nodes', id, { id, type, title: id, status: 'unfinished',
      nodeStatus: 'normal', user: {}, auto: { title: id, status: 'normal' }, ...extra })]);
    return { id, ...store.row('nodes', id) };
  };
  return { store, base, card };
}

test('standalone review presents real Projects and manual cards as reviewable Tasks with exact IDs', async t => {
  const { base, card } = await fixture(t);
  const tasks = [card('project_agent_dispatch', 'Project'), card('project_job_radar', 'Project'),
    card('project_sg_task_graph', 'Project'), card('desktop:manual', 'Task', { source: { createdBy: 'desktop' } })];
  t.mock.method(semanticAdapter, 'analyzePriority', async input => {
    assert.deepEqual(input.tasks.map(t => t.type), ['Task', 'Task', 'Task', 'Task']);
    assert.ok(input.tasks.every(t => t.context_only === false));
    return { patch: { tasks: input.tasks.filter(t => t.type === 'Task' && !t.context_only).map(t => item(t.id)) } };
  });
  const result = await base.run('priority', { tasks });
  assert.deepEqual(result.missedIds, []);
  assert.equal(result.coverage.applied, 4);
  assert.ok(tasks.every(t => result.priority.items[t.id]));
});

test('priority prompt treats the input list as authoritative even with empty conversations', async t => {
  let prompt;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    prompt = JSON.parse(request.body).instructions;
    return new Response('data: ' + JSON.stringify({ type: 'response.completed',
      response: { output: [{ content: [{ type: 'output_text', text: JSON.stringify({ tasks: [item('project_job_radar')] }) }] }],
        usage: { input_tokens: 100, output_tokens: 100 } } }) + '\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const result = await semanticAdapter.analyzePriority({ tasks: [{ id: 'project_job_radar', type: 'Task' }],
    open_conversations: [] }, { provider: 'api', reorganization: { provider: 'api', api: {
      baseUrl: 'https://fixture.invalid/v1', model: 'test-only', apiKeys: ['test-only-key'], protocol: 'responses' } } },
  { fastRoute: 'sub2api' });
  assert.match(prompt, /input\.tasks/);
  assert.match(prompt, /open_conversations.*为空/);
  assert.match(prompt, /id.*原样/);
  assert.equal(result.patch.tasks[0].id, 'project_job_radar');
});

test('partial review distinguishes unknown IDs, duplicate IDs and invalid tiers', async t => {
  const { base, card } = await fixture(t);
  const tasks = ['a', 'b', 'c'].map(id => card(id));
  t.mock.method(semanticAdapter, 'analyzePriority', async () => ({ patch: { tasks: [
    item('a'), item('a'), item('wrong'), { ...item('b'), importance_tier: 'highest' }, item(''),
  ] } }));
  const result = await base.run('priority', { tasks });
  assert.deepEqual(result.missedIds, ['b', 'c']);
  assert.deepEqual(result.extraIds, ['wrong']);
  assert.deepEqual(result.coverage, { requested: 3, returned: 5, applied: 1, missed: 2, extra: 1,
    duplicateIds: 1, missingIds: 1, invalidTiers: 1, shape: 'tasks-array' });
});

for (const [label, patch, shape] of [
  ['empty array', { tasks: [] }, 'tasks-array'], ['wrong wrapper', { priority_review: { tasks: [item('a')] } }, 'missing-tasks'],
]) test(`unusable ${label} reports coverage instead of silently applying`, async t => {
  const { base, card } = await fixture(t);
  t.mock.method(semanticAdapter, 'analyzePriority', async () => ({ patch }));
  await assert.rejects(base.run('priority', { tasks: [card('a')] }), error =>
    error.code === 'PRIORITY_REVIEW_EMPTY' && error.coverage.requested === 1 &&
    error.coverage.missed === 1 && error.coverage.shape === shape);
});

test('applied event reports this batch coverage including zero misses', async t => {
  const { store, base, card } = await fixture(t);
  card('project_job_radar', 'Project');
  const events = [];
  t.mock.method(semanticAdapter, 'analyzePriority', async input => ({ patch: { tasks: input.tasks.map(t => item(t.id)) } }));
  const jobs = makeAIJobs({ store, provider: { ...base, model: () => 'test-only' }, onEvent: e => events.push(e) });
  t.after(() => jobs.close());
  assert.equal(await jobs.priority(), true);
  const event = events.find(e => e.event === 'priority-review-applied');
  assert.equal(event.requested, 1);
  assert.equal(event.applied, 1);
  assert.equal(event.missed, 0);
  assert.equal(event.extra, 0);
});
