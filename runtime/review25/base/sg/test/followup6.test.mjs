import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { focusflowLink } from '../focusflow-link.mjs';
import { legacyModels } from '../legacy-models.mjs';
import { migrateQuickCursors, quickBaseline, quickContext } from '../quick-context.mjs';
import { messageSignature, signatureMatches } from '../.candidate-extension/evidence-summary.js';
import { fileURLToPath } from 'node:url';

const legacy = fileURLToPath(new URL('../.candidate-extension', import.meta.url));
const node = (id, data = {}) => ({ entity: 'nodes', id, expectedVersion: 0,
  data: { id, title: id, type: 'Task', nodeStatus: 'normal', ...data } });
const reply = (id, position, text = 'fixture') => ({ id, order: position, role: 'assistant', text });
const capture = (store, id, messages) =>
  applyInteraction(store, { id, type: 'capture', payload: { source: 'web', conversationId: 'fixture', messages } });

test('cutover uses the imported head or a verified signature prefix, preserves gaps and existing cursors', async () => {
  const store = new Store(':memory:');
  try {
    const original = ['a', 'b', 'c'].map(id => ({ id, source: { role: 'assistant', text: id }, auto: { streaming: false } }));
    const baseline = quickBaseline({
      'ctg:evidence:fixture': { messages: original, semantic: {
        processedSignatures: { a: messageSignature(original[0]), c: messageSignature(original[2]) },
        chunkProgress: { b: { signature: messageSignature(original[1]) } },
      } },
      'ctg:evidence:old': { messages: original },
    }, signatureMatches);
    store.apply([node('root', { source: { conversationId: 'fixture' } }), node('fallback', { source: { conversationId: 'old' } }),
      node('existing'), { entity: 'meta', id: 'merged:existing', expectedVersion: 0, data: { through: { old: 1 }, at: 42 } },
      ...['fixture', 'old'].flatMap(sourceId => original.map((data, position) => ({
        entity: 'messages', id: JSON.stringify([sourceId, data.id]), expectedVersion: 0, data: { ...data, position, sourceId },
      })))]);
    const old = store.row('meta', 'merged:existing');
    assert.equal(migrateQuickCursors(store, baseline), 2);
    const seq = store.now().seq;
    assert.equal(migrateQuickCursors(store, baseline), 0);
    assert.equal(store.now().seq, seq);
    assert.deepEqual(store.row('meta', 'merged:existing'), old);
    const merged = id => store.row('meta', 'merged:' + id).data;
    assert.deepEqual(merged('root').through.fixture.legacy, [0, '["fixture","a"]']);
    assert.deepEqual(merged('fallback').through.old.legacy, [2, '["old","c"]']);
    assert.deepEqual(quickContext(store, 'root', undefined, baseline).messages.map(r => r.data.id), ['b']);
    assert.deepEqual(quickContext(store, 'fallback', undefined, baseline).messages, []);
    capture(store, 'update', [reply('a', 0, 'new revision'), reply('d', 0)]);
    assert.deepEqual(quickContext(store, 'root', merged('root'), baseline).messages.map(r => r.data.id), ['b', 'a', 'd']);
  } finally { store.close(); }
});

test('quick and priority use the compact completed cards; active, parked and frozen summaries stay intact', async t => {
  const store = new Store(':memory:'), requests = [], original = globalThis.fetch;
  t.after(() => { store.close(); globalThis.fetch = original; });
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const input = JSON.parse(body.messages[1].content);
    requests.push({ input, tokens: Math.ceil(Buffer.byteLength(options.body) / 3) });
    const result = input.tasks ? { tasks: input.tasks.map(({ id }) =>
      ({ id, importance_tier: 'medium', decision: 'keep', rank: 1 })) } : {};
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  };
  const summary = '长'.repeat(140);
  store.apply([node('root', { source: { conversationId: 'fixture' } }),
    node('finished', { parentId: 'root', nodeStatus: 'resolved', summary }),
    ...['one', 'two', 'three', 'four'].map(id => node(id, { parentId: 'finished', nodeStatus: 'done', summary })),
    node('active', { parentId: 'root', nodeStatus: 'active', summary }),
    node('parked', { parentId: 'root', nodeStatus: 'parked', summary }),
    node('frozen', { parentId: 'root', nodeStatus: 'resolved', user: { frozen: true }, summary })]);
  capture(store, 'first', [reply('new', 0)]);
  const provider = await legacyModels(legacy, () => ({ provider: 'api' }), store);
  const ctx = quickContext(store, 'root', null, new Map());
  await provider.run('quick', ctx);
  const batch = requests[0], cards = batch.input.local_graph.nodes;
  assert.equal(batch.tokens, provider.estimateQuick(ctx));
  assert.ok(cards.find(row => row.title === 'finished').summary.startsWith('长'.repeat(80) + '；已完成子项 4 个'));
  assert.equal(cards.filter(row => ['one', 'two', 'three', 'four'].includes(row.title)).length, 0);
  for (const id of ['active', 'parked', 'frozen']) assert.equal(cards.find(card => card.title === id).summary, summary);
  const tasks = ctx.nodes.filter(row => ['finished', 'active', 'parked', 'frozen'].includes(row.id));
  await provider.run('priority', { tasks });
  assert.deepEqual(requests[1].input.tasks.find(row => row.id === 'finished'),
    { id: 'finished', type: 'Task', title: 'finished', summary: cards.find(row => row.title === 'finished').summary });
});

test('batches commit in order, resume a failure and stop after three successes per trigger', async t => {
  const store = new Store(':memory:'), sent = [], events = [], original = globalThis.fetch;
  t.after(() => { store.close(); globalThis.fetch = original; });
  let fail = true;
  globalThis.fetch = async (_url, options) => {
    const received = JSON.parse(JSON.parse(options.body).messages[1].content).new_messages;
    assert.ok(Math.ceil(Buffer.byteLength(options.body) / 3) <= 60_000);
    sent.push(received.map(m => m.id));
    if (received[0].id === '2' && fail) { fail = false; throw Error('fixture failure'); }
    return Response.json({ choices: [{ message: { content: '{}' } }] });
  };
  capture(store, 'many', Array.from({ length: 6 }, (_, i) => reply(String(i), 0, '中'.repeat(i === 0 ? 90_000 : 40_000))));
  const id = store.row('sessions', 'fixture').data.nodeId;
  const provider = await legacyModels(legacy, () => ({ provider: 'api' }), store);
  const job = () => makeAIJobs({ store, provider, onEvent: data => events.push(data) });
  let jobs = job();
  try {
    assert.equal((await jobs.ensureFresh(id, 'focus')).batches, 2);
    assert.equal(store.row('meta', 'merged:' + id).data.through.fixture.captured[2], '["fixture","1"]');
    await jobs.close();
    jobs = job();
    assert.equal((await jobs.ensureFresh(id, 'focus')).batches, 3);
    assert.equal((await jobs.ensureFresh(id, 'focus')).batches, 1);
    assert.deepEqual(sent, [['0'], ['1'], ['2'], ['2'], ['3'], ['4'], ['5']]);
    assert.equal(events.filter(item => item.event === 'quick-message-truncated').length, 1);
    assert.equal((await jobs.ensureFresh(id, 'focus')).batches, 0);
  } finally { await jobs.close(); }
});

test('FocusFlow refresh remains queued after a 404 and retries the same ID on the next due tick', async () => {
  const received = [];
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now });
  capture(store, 'initial', [reply('new', 0)]);
  const id = store.row('sessions', 'fixture').data.nodeId;
  store.apply([{ entity: 'meta', id: 'ai:last-tick', expectedVersion: 0, data: { at: now } }]);
  const link = focusflowLink({ token: 'fixture' }, { async fetcher(url, options) {
    const { nodeId } = JSON.parse(options.body);
    assert.equal(new URL(url).pathname.split('/').at(-1), 'core-refresh-steps');
    received.push(nodeId);
    if (received.length === 1) return new Response('', { status: 404 });
    return Response.json({ ok: true, queued: true });
  } });
  const jobs = makeAIJobs({ store, steps: link.steps,
    provider: { model: () => 'fixture', async run() { return { ops: [] }; } } });
  try {
    await jobs.ensureFresh(id, 'focus');
    assert.ok(store.row('meta', 'ff:steps:' + id).data);
    assert.equal(jobs.tick(), undefined);
    await jobs.tick({ wait: true });
    assert.deepEqual(received, [id]);
    now += 60_000;
    await jobs.tick({ wait: true });
    await jobs.tick({ wait: true });
    assert.equal(store.row('meta', 'ff:steps:' + id).data, null);
    assert.deepEqual(received, [id, id]);
  } finally { await jobs.close(); store.close(); }
});
