import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { quickContext, quickThrough } from '../quick-context.mjs';

const heartbeat = '<task-notification>\n<summary>cachebeat heartbeat</summary>\n</task-notification>\n' +
  '<system-reminder>\n[cachebeat] idle heartbeat to keep the prompt cache warm. Reply with exactly . and nothing else; no tools.\n</system-reminder>';
const put = (store, entity, id, data) => ({ entity, id, data, expectedVersion: store.row(entity, id)?.version ?? 0 });
function fixture(t) {
  let at = 1_800_000_000_000, calls = 0;
  const store = new Store(':memory:', { clock: () => at });
  const events = [];
  store.apply([put(store, 'nodes', 'root', { id: 'root', type: 'Task', title: '真实交付', status: 'unfinished',
    auto: { title: '真实交付' }, source: { conversationId: 'herdr:fixture' } }),
  put(store, 'sessions', 'herdr:fixture', { source: 'herdr', nodeId: 'root', state: 'idle', inbox: false })]);
  const provider = { model: () => 'test-only', async run() { calls++; return { projected: true, ops: [] }; } };
  let jobs = makeAIJobs({ store, provider, onEvent: e => events.push(e) });
  t.after(async () => { await jobs.close(); store.close(); });
  const message = (id, position, role, text, capturedAt = at) => store.apply([
    put(store, 'messages', id, { originalId: id, sourceId: 'herdr:fixture', position, role, text, capturedAt })]);
  const pair = (prefix, position, capturedAt) => {
    message(prefix + 'u', position, 'user', heartbeat, capturedAt);
    message(prefix + 'a', position + 1, 'assistant', '.', capturedAt);
  };
  return { store, events, message, pair, get jobs() { return jobs; }, calls: () => calls,
    advance: () => { at += 50 * 60_000; },
    async reopen() { await jobs.close(); jobs = makeAIJobs({ store, provider, onEvent: e => events.push(e) }); } };
}

test('heartbeat-only new IDs advance the cursor without a model call and survive scheduler restart', async t => {
  const f = fixture(t);
  f.pair('first', 0);
  assert.equal((await f.jobs.ensureFresh('root', 'quiet-session')).batches, 0);
  assert.equal(f.calls(), 0);
  assert.equal(f.store.row('meta', 'merged:root').data.through['herdr:fixture'].captured[1], 1);
  await f.reopen();
  f.advance(); f.pair('second', 2);
  await f.jobs.ensureFresh('root', 'quiet-session');
  assert.equal(f.calls(), 0);
  assert.equal(f.store.row('meta', 'merged:root').data.through['herdr:fixture'].captured[1], 3);
  assert.ok(f.events.some(e => e.event === 'task-quick-skipped' && e.reason === 'content-unchanged' && e.skippedMessages === 2));
  f.advance(); f.message('business', 4, 'assistant', '完成真实买方核查，报价 30 欧元。');
  assert.equal((await f.jobs.ensureFresh('root', 'quiet-session')).batches, 1);
  assert.equal(f.calls(), 1);
});

test('a real period reply and discussion of cachebeat remain model evidence', async t => {
  const f = fixture(t);
  f.message('u', 0, 'user', '请解释 cachebeat heartbeat 是否影响任务。');
  f.message('a', 1, 'assistant', '.');
  await f.jobs.ensureFresh('root', 'focus');
  assert.equal(f.calls(), 1);
});

test('skipped trailing heartbeat cannot advance past an unselected business message', t => {
  const f = fixture(t);
  f.message('first', 0, 'assistant', '第一条真实结果');
  f.pair('h1', 1);
  f.message('second', 3, 'assistant', '第二条真实结果');
  f.pair('h2', 4);
  const context = quickContext(f.store, 'root', null, new Map());
  assert.deepEqual(context.messages.map(m => m.id), ['first', 'second']);
  const through = quickThrough(context, [context.messages[0]]);
  assert.equal(through['herdr:fixture'].captured[1], 2);
  const next = quickContext(f.store, 'root', { through }, new Map());
  assert.deepEqual(next.messages.map(m => m.id), ['second']);
  assert.equal(quickThrough(next, next.messages)['herdr:fixture'].captured[1], 5);
});

test('legacy heartbeat cursors are consumed without skipping a following real message', async t => {
  const f = fixture(t);
  f.pair('legacy', 0, 0);
  await f.jobs.ensureFresh('root', 'quiet-session');
  assert.equal(f.calls(), 0);
  assert.equal(f.store.row('meta', 'merged:root').data.through['herdr:fixture'].legacy[0], 1);
  f.message('real', 2, 'assistant', '新的验收条件', 0);
  await f.jobs.ensureFresh('root', 'quiet-session');
  assert.equal(f.calls(), 1);
});

test('more than one page of heartbeat messages is consumed with bounded work and no model', async t => {
  const f = fixture(t);
  for (let i = 0; i < 150; i++) f.pair('heartbeat-' + i, i * 2);
  await f.jobs.ensureFresh('root', 'quiet-session');
  assert.equal(f.calls(), 0);
  assert.equal(f.store.row('meta', 'merged:root').data.through['herdr:fixture'].captured[1], 299);
  assert.equal(f.store.row('meta', 'ai:budget-quick:root')?.data ?? null, null);
});
