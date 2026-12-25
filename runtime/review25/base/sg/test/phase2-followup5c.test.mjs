import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { modelRoles } from '../model-roles.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { SOL121, SOL_STOP, sol121Endpoint, solQuota } from '../sol-responses.mjs';

const empty = { updates: [], projects: [], priorities: [] };
const primary = { model: 'gpt-6.2-sol', route: 'sub2api', effort: 'high' };
const task = (store, id) => store.apply([{ entity: 'nodes', id, expectedVersion: 0,
  data: { id, type: 'Task', title: id, status: 'unfinished', visible: true } }]);
const send = (res, event) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify(event)}\n\n`);
};

test('real adapter switches on streamed primary quota, then shares the backup with the brief and pauses on backup quota', async t => {
  const primaryKey = randomUUID(), secondaryKey = randomUUID(), seen = [], events = [], usage = [], errors = [];
  let exhausted = false;
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    seen.push({ path: req.url, data, keyOk: req.headers.authorization === `Bearer ${req.url.startsWith('/primary') ? primaryKey : secondaryKey}` });
    if (req.url.startsWith('/primary')) return send(res, { type: 'response.failed',
      response: { error: { code: 'insufficient_balance', message: primaryKey } } });
    if (exhausted) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: secondaryKey } }));
      return;
    }
    const patch = data.text.format.name === 'focusflow_global_brief'
      ? { goals: '目标', modules: '项目', tasks: '任务', optional: '支线' } : empty;
    send(res, { type: 'response.completed', response: { output: [
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(patch) }] },
    ], usage: { input_tokens: 21 } } });
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const url = `http://127.0.0.1:${mock.address().port}`;
  const store = new Store(':memory:');
  t.after(() => store.close());
  const settingsRead = () => ({ reorganization: { provider: 'api', api: {
    ...primary, reasoningMode: primary.effort, baseUrl: url + '/primary', apiKeys: [primaryKey], protocol: 'responses',
  } } });
  const endpoint = { ...sol121Endpoint(async () => secondaryKey), baseUrl: url + '/secondary' };
  const build = async () => {
    const models = modelRoles({ store, settingsRead, sol121: true });
    const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension', import.meta.url)),
      settingsRead, store, { modelRoles: models, sol121: endpoint });
    const jobs = makeAIJobs({ store, provider, modelRoles: models, graphPersonal: () => '',
      briefGoals: async () => '目标', briefPersonal: () => [], onUsage: e => usage.push(e),
      onEvent: e => events.push(e), onError: e => errors.push({ message: e.message, stack: e.stack, ...e }) });
    jobs.start();
    return { jobs, models };
  };
  let lane = await build();
  try {
    task(store, 'first');
    const first = await lane.jobs.reorganize();
    assert.equal(first.processed, 1);
    assert.equal(first.calls, 2);
    assert.deepEqual(seen.map(x => x.path), ['/primary/responses', '/secondary/responses']);
    assert.deepEqual((await lane.models.read()).roles.reorganization.failover.message, 'Sol #120 用完，已改用 #121');
    assert.ok(!(await lane.models.read()).roles.quick.options.some(x => x.model === SOL121.model));
    assert.equal(events.filter(x => x.event === 'sol-fallback').length, 1);
    assert.deepEqual(usage.map(x => [x.outcome, x.route]), [['quota-fallback', primary.route], ['ok', SOL121.route]]);
    assert.ok(seen.every(x => x.keyOk));
    assert.equal(seen[1].data.model, SOL121.model);
    assert.equal(seen[1].data.reasoning.effort, 'xhigh');
    assert.equal(seen[1].data.stream, true);
    assert.equal(seen[1].data.prompt_cache_key, 'sg-core-sol121');
    assert.match(seen[1].data.input[0].content[0].text, /JSON object/);
    await lane.jobs.close();
    lane = await build();
    assert.deepEqual(lane.models.local('reorganization').selected, SOL121);
    assert.equal((await lane.jobs.refreshBrief(true)).status, 'generated');
    assert.equal(store.row('meta', 'brief:global').data.model, SOL121.model);
    exhausted = true;
    task(store, 'second');
    assert.equal((await lane.jobs.reorganize()).quota, true);
    assert.equal((await lane.jobs.reorganize()).quota, true);
    assert.equal(seen.length, 4);
    assert.equal(store.row('meta', SOL_STOP).data.model, SOL121.model);
    assert.equal(store.row('meta', 'reorg:rolling-window').data.attempts.length, 4);
    const info = JSON.stringify([events, usage, errors, await lane.models.read(), store.row('meta', SOL_STOP)]);
    assert.ok(!info.includes(primaryKey) && !info.includes(secondaryKey));
    await lane.models.set('reorganization', primary);
    assert.deepEqual(lane.models.local('reorganization').selected, primary);
    assert.equal(store.row('meta', SOL_STOP).data, null);
  } finally { await lane.jobs.close(); }
});

test('primary quota at attempt five switches the selection but defers backup until the window opens', async t => {
  let at = Date.now();
  const store = new Store(':memory:', { clock: () => at });
  t.after(() => store.close());
  const settingsRead = () => ({ reorganization: { api: { ...primary, baseUrl: 'http://localhost', apiKeys: [randomUUID()] } } });
  const models = modelRoles({ store, settingsRead, sol121: true });
  const calls = [];
  const provider = {
    model: purpose => provider.selection(purpose).model,
    revision: purpose => provider.selection(purpose).model,
    selection: () => models.local('reorganization').selected,
    async run(_purpose, _input, _signal, selection) {
      calls.push(selection.model);
      if (calls.length === 5) throw Object.assign(Error('quota'), { status: 429 });
      return { graphPatch: empty };
    },
  };
  const jobs = makeAIJobs({ store, provider, modelRoles: models, graphPersonal: () => '' });
  try {
    jobs.start();
    for (let i = 0; i < 5; i++) {
      task(store, `task${i}`);
      await jobs.reorganize();
    }
    assert.equal(calls.length, 5);
    assert.deepEqual(models.local('reorganization').selected, SOL121);
    assert.equal((await jobs.reorganize()).pending, true);
    assert.equal(calls.length, 5);
    at += 3_600_000;
    assert.equal((await jobs.reorganize()).processed, 1);
    assert.deepEqual(calls, [...Array(5).fill(primary.model), SOL121.model]);
  } finally { await jobs.close(); }
});

test('persisted primary quota migrates once and ordinary errors are not quota', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const settingsRead = () => ({ reorganization: { api: { ...primary, baseUrl: 'http://localhost', apiKeys: [randomUUID()] } } });
  const models = modelRoles({ store, settingsRead, sol121: true });
  store.apply([{ entity: 'meta', id: SOL_STOP, expectedVersion: 0, data: { settings: primary.model, model: primary.model, status: 429 } }]);
  const provider = { selection: () => models.local('reorganization').selected,
    revision: () => provider.selection().model };
  const events = [], jobs = makeAIJobs({ store, provider, modelRoles: models, onEvent: e => events.push(e) });
  try {
    jobs.start();
    jobs.start();
    assert.deepEqual(models.local('reorganization').selected, SOL121);
    assert.equal(events.filter(e => e.event === 'sol-fallback').length, 1);
    assert.equal(solQuota({ status: 402, message: '余额不足' }), true);
    assert.equal(solQuota({ status: 503, message: 'gateway unavailable' }), false);
  } finally { await jobs.close(); }
});
