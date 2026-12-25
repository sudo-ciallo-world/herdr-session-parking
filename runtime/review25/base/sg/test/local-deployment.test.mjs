import { createServer } from 'node:http';
import { once } from 'node:events';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeEndpointForTest } from '../.candidate-extension/semantic-adapter.js';
import { legacyModels } from '../legacy-models.mjs';

test('Sol adapter sends a streaming Responses request and reads the completed patch', async () => {
  let observed;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    observed = [req.url, JSON.parse(body)];
    const response = {
      type: 'response.completed',
      response: { output: [{ content: [{ type: 'output_text', text: '{"add_nodes":[]}' }] }],
        usage: { input_tokens: 12, output_tokens: 5 } },
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`: keep-alive\n\n${'data: ' + JSON.stringify(response)}\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await analyzeEndpointForTest({ provider: 'api', api: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1/responses`, apiKeys: ['TEST ONLY'],
      model: 'test-only-sol', protocol: 'responses', reasoningMode: 'high',
    } });
    assert.equal(observed[0], '/v1/responses');
    assert.equal(observed[1].stream, true);
    assert.equal(observed[1].store, false);
    assert.equal(observed[1].max_output_tokens, 2400);
    assert.deepEqual(result.patch.add_nodes, []);
    assert.equal(result.usage.input_tokens, 12);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Sol global ordering receives the saved urgency tier for each task', async t => {
  const tasks = [
    { id: 'soon', data: { id: 'soon', type: 'Task', title: 'Soon' } },
    { id: 'later', data: { id: 'later', type: 'Task', title: 'Later' } },
  ];
  const items = {
    soon: { aiImportanceTier: 'medium', urgencyTier: 'high', decision: 'keep' },
    later: { aiImportanceTier: 'medium', urgencyTier: 'low', decision: 'keep' },
  };
  const store = {
    row: (_entity, id) => id === 'graph:priority' ? { data: { value: { items } } } : null,
    readRows: () => [],
  };
  let observed;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    observed = JSON.parse(JSON.parse(request.body).input);
    const response = {
      type: 'response.completed',
      response: { output: [{ content: [{ type: 'output_text', text: '{"order":[0,1]}' }] }] },
    };
    return new Response(`data: ${JSON.stringify(response)}\n\n`);
  });
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ reorganization: { provider: 'api', api: {
      baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['TEST ONLY'], model: 'test-only-sol', protocol: 'responses',
    } } }), store);

  await provider.run('reorganization', { mode: 'global_order', tasks });

  assert.equal(observed.batch.phase, 'priority_order');
  assert.deepEqual(observed.tasks.map(({ title, urgency_tier }) => [title, urgency_tier]),
    [['Soon', 'high'], ['Later', 'low']]);
});

test('Sol focused reorganization appends group annotations without changing legacy fields', async t => {
  const nodes = [
    { id: 'task', data: { id: 'task', type: 'Task', title: 'Task', user: {}, auto: { title: 'Task' } } },
    { id: 'question', data: { id: 'question', type: 'Question', title: 'Q?', nodeStatus: 'resolved', parentId: 'task',
      user: {}, auto: { title: 'Q?', status: 'resolved', parentId: 'task' } } },
  ];
  const store = { row: () => null, clock: () => 42 };
  let observed;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    observed = JSON.parse(request.body);
    const patch = { update_nodes: [{ id: 'question', category: 'Fixture goal', optional: true }], add_edges: [],
      remove_edge_ids: [], merges: [], splits: [], priority_review: { tasks: [] } };
    const response = { type: 'response.completed', response: { output: [{ content: [
      { type: 'output_text', text: JSON.stringify(patch) },
    ] }] } };
    return new Response(`data: ${JSON.stringify(response)}\n\n`);
  });
  const provider = await legacyModels(fileURLToPath(new URL('../.candidate-extension/', import.meta.url)),
    () => ({ reorganization: { provider: 'api', api: {
      baseUrl: 'http://127.0.0.1:1/v1/responses', apiKeys: ['TEST ONLY'], model: 'test-only-sol',
      protocol: 'responses', strictSchema: true,
    } } }), store);
  const result = await provider.run('reorganization', { nodes, edges: [], messages: [], sources: [], bindings: {}, root: 'task' });
  assert.match(observed.instructions, /节点组分类：对每个可编辑的 Question 或 Hypothesis/);
  const data = result.ops.find(op => op.entity === 'nodes' && op.id === 'question').data;
  assert.deepEqual([data.auto.category, data.auto.optional, data.nodeStatus, data.parentId], ['Fixture goal', true, 'resolved', 'task']);
});
