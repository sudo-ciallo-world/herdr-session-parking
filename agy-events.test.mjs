import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AgyEvents, turnSignal } from './agy-events.mjs';
import { AgyState, AgyReporter } from './agy-state.mjs';
import { parkingAction } from './parking-policy.mjs';

const id = '50259c5d-9d45-48bb-9db3-c2e98e24147f';
const now = 1798419335000;
const work = { state: 'working', turn: 'working', idx: 0 };
const idle = { state: 'idle', turn: 'idle', final: true, idx: 3 };

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turn-'));
  const events = new AgyEvents(root, 'test');
  fs.mkdirSync(events.dir, { recursive: true });
  t.after(() => { events.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const pane = { pane_id: 'w1:p2', agent: 'agy', agent_status: 'idle', terminal_id: 'term1',
    tokens: { agy_title_session: id, spawned_by: 'unchanged' } };
  const calls = [];
  const pipe = { async call(method, args) {
    calls.push(method === 'pane.report_agent' ? args.state : method);
    if (method === 'pane.report_agent') pane.agent_status = args.state;
    if (args.tokens) Object.assign(pane.tokens, args.tokens);
  } };
  let observed;
  const reporter = new AgyReporter({ observe: () => new Map(observed ? [[id, observed]] : []) }, events);
  let serial = 0;
  function emit(event, extra = {}) {
    const file = path.join(events.dir, `${now}000000-${++serial}.json`);
    fs.writeFileSync(file, JSON.stringify({ event, pane: pane.pane_id, id, at: now, ...extra }));
    events.dirty = true;
  }
  async function check(row, at = now) {
    observed = row;
    calls.length = 0;
    await reporter.reconcile(pipe, { panes: [pane] }, at);
    assert.equal(pane.tokens.spawned_by, 'unchanged');
    return [...calls];
  }
  return { root, events, pane, emit, check };
}

test('real AGY step sequence including permission waiting and cancellation, without text or callbacks', t => {
  const { root } = harness(t);
  fs.mkdirSync(path.join(root, 'conversations'));
  const db = new DatabaseSync(path.join(root, 'conversations', id + '.db'));
  const summary = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,task_details);
      INSERT INTO steps VALUES (0,14,3,NULL)`);
    summary.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,
      status,step_count,title,last_modified_time,parent_conversation_id,killed,has_waiting_steps);
      INSERT INTO conversation_summaries VALUES ('${id}','CASCADE_RUN_STATUS_RUNNING',0,'','',NULL,0,0)`);
    const reader = new AgyState(root);
    const read = offset => reader.observe([id], now + offset).get(id);
    assert.equal(read(0).turn, 'working');
    db.exec('INSERT INTO steps VALUES (1,15,3,NULL),(2,132,9,NULL)');
    assert.equal(read(100).waiting, true, 'waiting before summary catches up');
    summary.exec('UPDATE conversation_summaries SET step_count=3,has_waiting_steps=1');
    db.exec('UPDATE steps SET status=2 WHERE idx=2');
    assert.equal(read(200).waiting, true, 'waiting summary alone');
    db.exec('UPDATE steps SET status=6 WHERE idx=2');
    summary.exec("UPDATE conversation_summaries SET has_waiting_steps=0,status='CASCADE_RUN_STATUS_IDLE'");
    const cancelled = read(400);
    assert.equal(cancelled.turn, 'idle');
    assert.equal(cancelled.failed, true);
    db.exec('INSERT INTO steps VALUES (3,14,3,NULL),(4,15,3,NULL)');
    summary.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'");
    assert.equal(read(800).turn, 'working');
    assert.equal(read(13000).turn, 'idle', 'stale running summary does not mask a settled reply');
  } finally { db.close(); summary.close(); }
});

test('question, answer, stop and next submit keep Done independent of a lingering spinner', async t => {
  const { pane, emit, check } = harness(t);
  assert.deepEqual(await check(work), ['working', 'pane.report_metadata']);
  emit('ask', { call: 'a' });
  await check({ ...work, idx: 2 });
  assert.equal(pane.agent_status, 'blocked');
  assert.equal(parkingAction(pane), 'wait');
  emit('answer', { call: 'b' });
  assert.deepEqual(await check({ ...work, idx: 2, waiting: true }), []);
  emit('answer', { call: 'a' });
  await check({ ...work, idx: 2, waiting: true });
  assert.equal(pane.agent_status, 'working');
  emit('stop', { error: false });
  const db = { ...work, idx: 3, final: true };
  assert.deepEqual(await check(db), ['pane.report_metadata', 'idle']);
  pane.agent_status = 'done';
  assert.deepEqual(await check(db, now + 3000), []);
  assert.equal(pane.tokens.agy_db_state, 'idle');
  pane.focused = true;
  pane.agent_status = 'idle';
  assert.deepEqual(await check(idle, now + 15_000), []);
  assert.deepEqual(await check({ ...work, idx: 4 }, now + 16_000), ['working', 'pane.report_metadata']);
  assert.deepEqual(await check(null, now + 17_000), ['pane.release_agent', 'pane.report_metadata']);
});

test('missing callbacks use DB, old stop cannot turn a new step green, errors and cancellation stay unseen-neutral', async t => {
  const { pane, emit, check } = harness(t);
  await check({ ...work, waiting: true });
  assert.equal(pane.agent_status, 'blocked');
  emit('stop');
  await check({ ...work, idx: 2 });
  assert.equal(pane.agent_status, 'working');
  await check({ ...idle, final: false, failed: true });
  assert.equal(pane.agent_status, 'unknown');
  await check({ ...work, idx: 4 });
  emit('stop', { error: true });
  await check({ ...work, idx: 5, failed: true });
  assert.equal(pane.agent_status, 'unknown');
  await check({ ...work, idx: 6 });
  await check({ ...idle, idx: 7, state: 'working', background: true });
  assert.equal(pane.tokens.agy_turn, 'idle');
  assert.equal(pane.tokens.agy_db_state, 'working');
  assert.equal(parkingAction(pane), 'wait');
});

test('attach, duplicated and stale events, wrong pane/session, parked and foreign identity', async t => {
  const { pane, emit, check, events } = harness(t);
  emit('ask', { at: now - 60_000 });
  emit('ask', { pane: 'w2:p2' });
  emit('ask', { id: 'foreign' });
  await check(idle);
  assert.equal(pane.agent_status, 'idle');
  assert.equal(pane.tokens.agy_lifecycle, undefined);
  assert.deepEqual(fs.readdirSync(events.dir), []);
  emit('stop');
  assert.deepEqual(await check({ ...idle, idx: 5 }), ['working', 'pane.report_metadata', 'idle']);
  pane.agent_status = 'done';
  emit('stop');
  assert.deepEqual(await check({ ...idle, idx: 5 }), []);
  pane.tokens.session_parked = 'true';
  assert.deepEqual(await check(work), []);
  delete pane.tokens.session_parked;
  delete pane.tokens.agy_lifecycle;
  pane.agent_session = { agent: 'agy', value: id };
  assert.deepEqual(await check(work), ['pane.report_metadata']);
});

test('callbacks can bridge a DB outage but cannot override later steps indefinitely', () => {
  const ask = turnSignal(null, null, { event: 'ask', at: now }, now);
  assert.equal(ask.status, 'blocked');
  assert.equal(turnSignal(null, ask, null, now + 16_000), undefined);
  const stop = turnSignal(idle, null, { event: 'stop', at: now }, now);
  assert.equal(turnSignal({ ...work, idx: 4 }, stop, null, now + 1), undefined);
});
