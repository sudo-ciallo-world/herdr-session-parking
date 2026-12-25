import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';
import { feedbackPrompt } from '../priority-feedback.mjs';
import { BRIEF_ID, makeBriefInput, makeGlobalBrief, renderBrief } from '../global-brief.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { modelErrorLog } from '../ai-diagnostics.mjs';
import { makeAIJobs, recordUsage } from '../ai-jobs.mjs';
import { requeueFu2c } from '../fu2c-recovery.mjs';
import { FOLLOWUP7_RETRY } from '../followup7-recovery.mjs';
import { analyzeEndpointForTest, semanticAdapter } from '../.candidate-extension/semantic-adapter.js';
import { applyInteraction } from '../interaction.mjs';
import { applyPriorityReview } from '../.candidate-extension/priority-core.js';

const op = (entity, id, data, expectedVersion = 0) => ({ entity, id, data, expectedVersion });
const node = id => ({ id, title: id, auto: { title: id, type: 'Task' }, type: 'Task', status: 'unfinished' });
const storeFor = t => { const s = new Store(':memory:'); t.after(() => s.close()); return s; };
const write = (store, id, data) => store.apply([op('meta', id, data, store.row('meta', id)?.version ?? 0)]);

test('priority notifications only show entries into the top five', () => {
  const apply = (items, after) => {
    const nodes = Object.fromEntries([...new Set([...Object.keys(items), ...after.map(item => item.id)])].map(id => [id, node(id)]));
    return applyPriorityReview({ nodes, priority: { items, orderedTaskIds: Object.keys(items), reviewCount: 6 } },
      { tasks: after }, { taskIds: after.map(item => item.id) }).priority;
  };
  const item = (id, rank, importance_tier = 'medium', decision = 'keep') => ({ id, rank, importance_tier, decision });
  for (const [from, to, expected] of [[6,5,true], [4,2,false], [null,3,true],
    [null,8,false], [3,9,false], [12,7,false]]) {
    const beforeIds = Array.from({ length: 13 }, (_, i) => `t${i}`);
    if (from !== null) beforeIds.splice(from - 1, 0, 'target');
    const afterIds = beforeIds.filter(id => id !== 'target');
    afterIds.splice(to - 1, 0, 'target');
    const old = Object.fromEntries(beforeIds.map(id => [id, { importanceTier: 'medium' }]));
    const after = afterIds.map((id, i) => item(id, i + 1));
    const priority = apply(old, after);
    const change = priority.changes.find(c => c.taskId === 'target');
    assert.equal(Boolean(change), expected, `${from}→${to}`);
    if (expected) {
      assert.deepEqual([change.id, change.from, change.to, change.fromTier, change.toTier, change.kind],
        ['review:7:target', from, to, from === null ? null : 'medium', 'medium', 'into-top5']);
    }
    const changed = afterIds.filter((id, i) => i !== beforeIds.indexOf(id)).length;
    assert.equal(priority.suppressedChanges, changed - priority.changes.length);
  }
  const priority = apply({}, Array.from({ length: 44 }, (_, i) => item(`new${i}`, i + 1, 'high')));
  assert.equal(priority.changes.length, 5);
  assert.equal(priority.suppressedChanges, 39);
});

test('feedback writes use the interaction protocol, survive graph reads, and are bounded', async t => {
  const store = storeFor(t), token = 'fu2-fixture-core-token-not-secret';
  store.apply([op('nodes', 'task', node('task'))]);
  const snapshot = { id: 'review:301:task', taskId: 'task', title: 'One', from: null,
    to: 1, fromTier: null, toTier: 'high', kind: 'added-high', reason: 'Fixture', capturedAt: 12 };
  write(store, 'graph:priority', { value: { changes: [snapshot, { title: '旧通知，无 ID' }] } });
  const server = makeServer({ store, token }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'X-Session-Graph-Token': token };
  const save = (id, text) => fetch(base + '/interaction', { method: 'POST', headers, body: JSON.stringify({
    type: 'SG_PRIORITY_FEEDBACK', id, payload: { changeId: snapshot.id, taskId: 'task', text },
  }) });
  const read = async () => (await (await fetch(base + '/graph-ui', { headers })).json()).graph.priority.changes;
  assert.equal((await fetch(base + '/global-brief')).status, 401);
  assert.equal(await (await fetch(base + '/global-brief', { headers })).json(), null);
  assert.equal((await save('too-long', '字'.repeat(501))).status, 422);
  const seed = Array.from({ length: 300 }, (_, n) => op('meta', `priority-feedback:review:${n}:task`,
    { text: '旧'.repeat(490), taskId: 'task', change: snapshot, savedAt: n }));
  store.apply(seed);
  const text = '这是有明确时效的任务，放在常规整理之前。';
  assert.equal((await (await save('new', text)).json()).ok, true);
  assert.deepEqual((await read()).map(change => change.feedback), [text, undefined]);
  assert.equal(store.row('meta', 'priority-feedback:review:0:task').data, null);
  assert.equal(store.db.prepare("SELECT count(*) AS total FROM meta WHERE deleted=0 AND id LIKE 'priority-feedback:%'").get().total, 300);
  const prompt = feedbackPrompt(store);
  assert.ok(prompt.includes(text) && prompt.includes('added-high') && prompt.length <= 4000);
  assert.equal((await (await save('delete', '')).json()).ok, true);
  assert.equal((await read())[0].feedback, undefined);
});

test('Flash and Sol receive feedback verbatim in the requests that determine ranking', async t => {
  const store = storeFor(t), task = node('task'), changeId = 'review:1:task';
  write(store, 'graph:priority', { value: { items: { task: { aiImportanceTier: 'high', importanceTier: 'high' } },
    changes: [{ id: changeId, taskId: 'task', reason: 'Fixture', kind: 'added-high' }] } });
  applyInteraction(store, { type: 'SG_PRIORITY_FEEDBACK', id: 'test-feedback', payload: {
    changeId, taskId: 'task', text: '同类任务先考虑外部截止',
  } });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    const body = JSON.parse(request.body);
    requests.push(JSON.parse(body.input ?? body.messages[1].content));
    if (body.input) {
      const response = { type: 'response.completed', response: { output: [{ content: [
        { type: 'output_text', text: '{"order":[0]}' },
      ] }] } };
      return new Response(`data: ${JSON.stringify(response)}\n\n`);
    }
    return Response.json({ choices: [{ message: { content: '{"tasks":[{"id":"task","importance_tier":"high"}]}' } }] });
  });
  const legacy = fileURLToPath(new URL('../.candidate-extension/', import.meta.url));
  const provider = await legacyModels(legacy, () => ({ provider: 'api', reorganization: {
    provider: 'api', api: { baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['test-only'],
      model: 'test-model', protocol: 'responses' },
  } }), store);
  for (const [purpose, mode] of [['priority', 'priority_review'], ['reorganization', 'global_order']]) {
    await provider.run(purpose, { mode, tasks: [{ id: 'task', data: task }] }, new AbortController().signal);
  }
  assert.equal(requests.length, 2);
  for (const { priority_feedback } of requests) assert.ok(priority_feedback.includes('同类任务先考虑外部截止'));
});

test('brief deduplicates materials, persists quota and checks across restart, and retains five versions', async t => {
  const store = storeFor(t);
  let now = new Date(2026, 10, 20, 8).getTime(), direction = 'first', count = 0, fail = false;
  const options = { store, now: () => now, personal: () => ['TEST ONLY'], goals: async () => direction,
    model: () => 'test-sol', call: async (input, attempt) => {
      attempt();
      count++;
      return fail ? null : { text: renderBrief({ goals: input.materials.direction, modules: '组', tasks: '任务', optional: '无' }) };
    },
  };
  let brief = makeGlobalBrief(options);
  assert.equal((await brief.refresh()).status, 'generated');
  assert.equal((await brief.refresh(true)).status, 'unchanged');
  brief = makeGlobalBrief(options);
  direction = 'second';
  assert.equal((await brief.refresh()).status, 'not_due');
  now += 600_000;
  assert.equal((await brief.refresh()).status, 'generated');
  direction = 'third';
  now += 600_000;
  assert.equal((await brief.refresh()).status, 'daily_limit');
  const previous = store.row('meta', BRIEF_ID).data;
  fail = true;
  assert.equal((await brief.refresh(true)).status, 'unavailable');
  assert.deepEqual(store.row('meta', BRIEF_ID).data, previous);
  fail = false;
  assert.equal((await brief.refresh(true)).status, 'generated');
  for (let i = 0; i < 6; i++) {
    direction = `manual ${i}`;
    assert.equal((await brief.refresh(true)).status, 'generated');
  }
  assert.equal(store.db.prepare("SELECT count(*) AS total FROM meta WHERE deleted=0 AND id LIKE 'brief:history:%'").get().total, 5);
  assert.equal(count, 10);
});

test('brief reuses its digest until a material source changes', t => {
  const store = storeFor(t);
  const edit = (id, data) => store.apply([op('nodes', id, data, store.row('nodes', id)?.version ?? 0)]);
  const parent = { ...node('parent'), type: 'Other' };
  const branch = { ...node('branch'), type: 'Branch', parentId: 'parent' };
  const child = { ...node('child'), parentId: 'parent' };
  edit('parent', parent);
  edit('branch', branch);
  edit('child', child);
  edit('older', node('older'));
  for (let i = 0; i < 4; i++) edit('older', { ...node('older'), title: `v${i}` });
  const input = makeBriefInput(store);
  const read = () => input('目标', ['准则']);
  const initial = read();
  assert.deepEqual(initial.materials.nodes.map(n => n.id), ['child', 'older']);
  write(store, 'brief:global-state', { checkedAt: 123 });
  edit('parent', { ...parent, title: '不参与简报' });
  assert.strictEqual(read(), initial);

  edit('child', { ...child, title: '较低版本的节点更新' });
  const updated = read();
  assert.notEqual(updated.inputDigest, initial.inputDigest);
  assert.equal(updated.materials.nodes[0].title, '较低版本的节点更新');
  edit('parent', { ...parent, visible: false });
  assert.deepEqual(read().materials.nodes.map(n => [n.id, n.parent]), [['branch', null], ['child', null], ['older', null]]);
  edit('parent', parent);
  assert.equal(read().inputDigest, updated.inputDigest);
  edit('branch', { ...branch, parentId: null });
  edit('older', null);
  edit('child', { ...child, user: { hidden: true } });
  assert.deepEqual(read().materials.nodes.map(n => n.id), ['branch']);

  write(store, 'graph:priority', { value: { items: { branch: { importanceTier: 'high' } } } });
  assert.equal(read().materials.nodes[0].tier, 'high');
  write(store, 'ctg:priority-settings:v1', { value: { preferenceText: '排前' } });
  assert.equal(read().materials.preference, '排前');
  assert.notEqual(input('目标', ['新准则']).inputDigest, read().inputDigest);
  assert.notEqual(input('新目标', ['准则']).inputDigest, read().inputDigest);
  const beforeRebuild = read();
  store.visibleTree = null;
  assert.notStrictEqual(read(), beforeRebuild);
  assert.equal(read().inputDigest, beforeRebuild.inputDigest);
});

test('a failed brief stream reports the actual HTTP status and event without including its payload', async t => {
  const store = storeFor(t);
  const response = { type: 'response.failed', response: { error: { message: 'fixture excluded from logs' } } };
  t.mock.method(globalThis, 'fetch', async () => new Response(`data: ${JSON.stringify(response)}\n\n`, { status: 200 }));
  const legacy = fileURLToPath(new URL('../.candidate-extension/', import.meta.url));
  const provider = await legacyModels(legacy, () => ({ provider: 'api', reorganization: {
    provider: 'api', api: { baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['test-only'],
      model: 'test-model', protocol: 'responses' },
  } }), store);
  await assert.rejects(provider.run('brief', { materials: {} }, new AbortController().signal), error => {
    assert.equal(error.code, 'MODEL_RESPONSE_INVALID');
    assert.deepEqual(modelErrorLog(error), { status: 200, streamEvent: 'response.failed',
      message: 'Missing Responses completion' });
    return true;
  });
});

const api = { provider: 'api', api: { baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['test-only'],
  model: 'test-model', protocol: 'responses' } };
const formatRejection = "Response input messages must contain the word 'json' in some form to use 'text.format' of type 'json_object'.";

test('Responses inputs explicitly request JSON for structure, ordering, and the brief; Chat JSON mode does too', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    const body = JSON.parse(request.body);
    bodies.push(body);
    if (body.input) return new Response(`data: ${JSON.stringify({ type: 'response.completed',
      response: { output: [{ content: [{ type: 'output_text', text: '{}' }] }] } })}\n\n`);
    return Response.json({ choices: [{ message: { content: '{}' } }] });
  });
  const sol = { ...api, reorganization: api };
  const structure = { batch: { phase: 'structure' } };
  const order = { batch: { phase: 'priority_order' } };
  const brief = { direction: '目标' };
  const review = { mode: 'priority_review' };
  const quick = { mode: 'rebuild_relations' };
  await semanticAdapter.analyzeReorganization(structure, sol);
  await semanticAdapter.analyzeReorganization(order, sol);
  await semanticAdapter.generateGlobalBrief(brief, sol);
  const chat = { ...api, api: { ...api.api, protocol: 'chat', strictSchema: false, baseUrl: 'http://127.0.0.1:1/v1' } };
  await analyzeEndpointForTest(chat, review);
  await analyzeEndpointForTest(chat, quick);
  await analyzeEndpointForTest({ ...chat, api: { ...chat.api, strictSchema: true } }, review);
  for (const [i, payload] of [structure, order, brief, review, quick].entries()) {
    const body = bodies[i], input = body.input ?? body.messages.at(-1).content;
    assert.equal((body.text?.format ?? body.response_format).type, i === 2 ? 'json_schema' : 'json_object');
    assert.match(input, /\bjson\b/i);
    const { response_format_instruction: instruction, ...original } = JSON.parse(input);
    assert.match(instruction, /\bjson\b/i);
    assert.deepEqual(original, payload);
  }
  assert.deepEqual(bodies[2].text.format, { type: 'json_schema', name: 'focusflow_global_brief', strict: true,
    schema: { type: 'object', required: ['goals', 'modules', 'tasks', 'optional'], additionalProperties: false,
      properties: Object.fromEntries(['goals', 'modules', 'tasks', 'optional'].map(key => [key, { type: 'string' }])) } });
  assert.equal(bodies[5].response_format.type, 'json_schema');
  assert.deepEqual(JSON.parse(bodies[5].messages.at(-1).content), review);
});

test('JSON input rejection is classified in direct and streamed responses without creating a rest', async t => {
  const store = storeFor(t), errors = [];
  let streamed = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!streamed) return Response.json({ error: { message: formatRejection } }, { status: 400 });
    return new Response(`data: ${JSON.stringify({ type: 'response.failed',
      response: { error: { message: formatRejection } } })}\n\n`);
  });
  await assert.rejects(analyzeEndpointForTest(api), { code: 'MODEL_REQUEST_FORMAT', status: 400, upstreamStatus: 400 });
  streamed = true;
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ ...api, reorganization: api }), store);
  const jobs = makeAIJobs({ store, provider, briefGoals: async () => '目标', briefPersonal: () => [],
    onError: e => errors.push([e.code, modelErrorLog(e)]) });
  t.after(() => jobs.close());
  for (let i = 0; i < 4; i++) assert.equal((await jobs.refreshBrief(true)).status, 'unavailable');
  assert.equal(errors.length, 4);
  assert.deepEqual(errors[3], ['MODEL_REQUEST_FORMAT', { status: 200, upstreamStatus: 400, streamEvent: 'response.failed',
    message: 'JSON object mode requires JSON in the request input messages' }]);
  assert.equal(store.row('meta', 'rest:Sol 6.2:global_brief'), null);
});

test('FU2c recovery only resets matching current failures and merges pending tasks once', t => {
  const store = storeFor(t), reports = [];
  store.apply([op('nodes', 'task', node('task')), op('nodes', 'older', node('older')), op('nodes', 'unrelated', node('unrelated'))]);
  write(store, FOLLOWUP7_RETRY, { taskIds: ['already-queued'], priority: true });
  const failure = (key, at, message = 'Missing Responses completion') => {
    const model = 'Sol 6.2', purpose = key === 'global_brief' ? 'brief' : 'reorganization';
    const workflow = key === 'global_brief' ? key : purpose, callId = key;
    recordUsage(store, { model, purpose, callId, ok: false });
    write(store, `rest:${model}:${key}`, { consecutive: 3, until: 1e15, lastStatus: 200 });
    reports.push({ event: 'ai-usage', model, purpose, workflow, callId, at, outcome: 'error', status: 200 },
      { event: 'service-error', model, purpose, workflow, callId, code: 'MODEL_RESPONSE_INVALID', message });
  };
  const at = '2026-11-20T03:30:00.000Z';
  failure('task', at);
  failure('global_brief', at);
  failure('older', '2026-11-20T03:12:00.000Z');
  failure('unrelated', at, 'Timeout');
  const log = reports.map(row => JSON.stringify(row)).join('\n');
  assert.deepEqual(requeueFu2c(store, log), { reset: 2, reorganize: 1, brief: true });
  assert.deepEqual(store.row('meta', FOLLOWUP7_RETRY).data, { taskIds: ['already-queued', 'task'], priority: true });
  assert.equal(store.row('meta', 'rest:Sol 6.2:global_brief').data, null);
  assert.equal(store.row('meta', 'rest:Sol 6.2:older').data.consecutive, 3);
  assert.equal(store.row('meta', 'rest:Sol 6.2:unrelated').data.consecutive, 3);
  assert.equal(requeueFu2c(store, log), null);
});
