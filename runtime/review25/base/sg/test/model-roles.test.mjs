import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';
import { modelRoles } from '../model-roles.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { semanticAdapter } from '../.candidate-extension/semantic-adapter.js';
import { fileURLToPath } from 'node:url';

test('paired API exposes only vetted options and changes the live adapter; records usage in Berlin time', async t => {
  const now = Date.parse('2026-11-20T23:01:00Z');
  const store = new Store(':memory:', { clock: () => now });
  const token = 'fixture-local-model-test-token';
  const secret = 'fixture-private-provider-key';
  const sol = { route: 'sub2api', model: 'gpt-6.2-sol', effort: 'high' };
  const medium = { ...sol, effort: 'medium' };
  const settings = { provider: 'api', reorganization: { provider: 'api', api: {
    model: sol.model, baseUrl: 'http://example.invalid', apiKeys: [secret], protocol: 'responses',
  } } };
  let saved = sol;
  const focusflow = { async modelSettings(update) {
    if (update && ![sol, medium].some(option => Object.keys(option).every(k => option[k] === update[k])))
      throw Object.assign(Error(), { code: 'FF_422' });
    return { available: true, selected: (saved = update ?? saved), key: secret };
  } };
  const models = modelRoles({ store, settingsRead: () => settings, focusflow });
  const server = makeServer({ store, token, models }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, body, method = 'PUT') => fetch(base + path, {
    headers: { 'X-Session-Graph-Token': token, 'Content-Type': 'application/json' },
    ...(body && { method, body: JSON.stringify(body) }),
  });
  assert.equal((await fetch(base + '/models')).status, 401);
  const body = await (await request('/models')).text();
  assert.ok(!body.includes(secret) && !body.includes(token) && !body.includes('example.invalid'));
  assert.equal(JSON.parse(body).roles.quick.model, 'gemini-3.8-flash');
  assert.equal((await request('/models/quick', { ...medium, model: 'fixture-unknown-model' })).status, 422);
  assert.equal((await request('/models/steps', { ...medium, effort: 'xhigh' })).status, 422);
  assert.equal((await request('/models/steps', medium)).status, 200);
  assert.deepEqual(saved, medium);
  assert.equal((await request('/models/quick', medium)).status, 200);

  const adapter = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => settings, store, { modelRoles: models });
  const probe = t.mock.method(semanticAdapter, 'analyzePriority', async () => ({ patch: { tasks: [
    { id: 'a', rank: 1, importance_tier: 'medium', urgency_tier: 'normal', decision: 'keep' },
  ] } }));
  const task = { id: 'a', data: { type: 'Task', title: 'fixture' } };
  await adapter.run('priority', { tasks: [task] });
  const [, actualSettings, requestOptions] = probe.mock.calls[0].arguments;
  assert.equal(requestOptions.fastRoute, 'sub2api');
  assert.equal(actualSettings.reorganization.api.reasoningMode, 'medium');
  assert.equal(adapter.model('priority'), 'gpt-6.2-sol');
  for (const [ok, callId] of [[true, 'fixture-1'], [false, 'fixture-2'], [false, 'fixture-2']])
    assert.equal((await request('/usage', { ...medium, purpose: 'refine', ok, callId, status: 429 }, 'POST')).status, 200);
  const { rows } = await (await request('/usage')).json();
  assert.deepEqual(rows.map(row => [row.day, row.success, row.failure]), [['2026-11-21', 1, 1]]);
  const { roles } = await (await request('/models')).json();
  assert.equal(roles.steps.lastOk, '2026-11-20T23:01:00.000Z');
  assert.equal(roles.steps.lastError, '额度不足或请求过多');
});
