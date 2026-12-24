import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgyReporter, AgyState } from './agy-state.mjs';
import { OrphanLinks } from './spawn-links.mjs';

test('agy distinguishes an idle cascade with a live task; indexed 10x reads are bounded', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parking-agy-'));
  const conversation = 'cb23a578-6cfa-4aee-8e28-1ea8151b9b69';
  fs.mkdirSync(path.join(root, 'conversations'));
  const db = new DatabaseSync(path.join(root, 'conversations', `${conversation}.db`));
  const summaries = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  t.after(() => { db.close(); summaries.close(); });
  db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,task_details);
    CREATE INDEX step_status ON steps(status);`);
  summaries.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,
    status,step_count,title,last_modified_time,parent_conversation_id,killed);
    CREATE INDEX modified ON conversation_summaries(last_modified_time);`);
  const reader = new AgyState(root);
  const read = now => reader.observe([conversation], now).get(conversation);
  const put = db.prepare('INSERT INTO steps VALUES (?,?,?,?)');
  const insertSummary = summaries.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)');
  const cold = [];
  for (const count of [10_000, 100_000]) {
    db.exec('DELETE FROM steps; BEGIN');
    for (let i = 0; i < count; i++) put.run(i, 15, 3, null);
    put.run(count, 132, 2, new Uint8Array([1]));
    put.run(count + 1, 15, 3, null);
    db.exec('COMMIT');
    summaries.exec('DELETE FROM conversation_summaries');
    insertSummary.run(conversation, 'CASCADE_RUN_STATUS_IDLE', count + 2, 'test', '2026-11-26', '', 0);
    const start = performance.now();
    assert.equal(read(100_000).state, 'working');
    assert.equal(read(100_000).background, true);
    cold.push(performance.now() - start);
  }
  t.diagnostic(`10k/100k steps, two reads: ${cold.map(n => n.toFixed(2)).join(' / ')} ms`);
  assert.equal(read(113_000).state, 'working');
  assert.equal(read(113_000).turn, 'idle', 'a finished reply is over even while its command runs');
  // The model picks the turn up again under the same live command, then a tool step is still open.
  db.exec('INSERT INTO steps VALUES (100002,15,8,NULL)');
  assert.equal(read(114_000).turn, 'working');
  db.exec('UPDATE steps SET step_type=132,status=3 WHERE idx=100002');
  summaries.exec('UPDATE conversation_summaries SET step_count=100003');
  assert.equal(read(130_000).turn, 'working', 'a finished tool step is not a reply');
  db.exec('DELETE FROM steps WHERE idx=100002');
  summaries.exec('UPDATE conversation_summaries SET step_count=100002');
  assert.equal(read(131_000).turn, 'working', 'settle time after the last change');
  assert.equal(read(144_000).turn, 'idle');
  // Real case 2026-12-24: the summary stayed at step 284 while the steps reached 307.
  summaries.exec('UPDATE conversation_summaries SET step_count=99000');
  assert.equal(read(145_000).turn, 'idle', 'a stale summary must not hide a finished reply');
  assert.equal(read(145_000).state, 'working', 'its command still runs');
  db.exec('UPDATE steps SET step_type=17 WHERE idx=100001');
  assert.equal(read(158_000).turn, 'working');
  assert.equal(read(171_000).turn, 'working', 'an error step needs a matching summary');
  db.exec('UPDATE steps SET step_type=15 WHERE idx=100001');
  summaries.exec('UPDATE conversation_summaries SET step_count=100002');
  read(172_000);
  assert.equal(read(185_000).turn, 'idle');
  db.exec('UPDATE steps SET status=3 WHERE status=2');
  assert.equal(read(198_001).state, 'idle');
  assert.equal(read(198_001).turn, 'idle');
  db.exec('INSERT INTO steps VALUES (100002,15,8,NULL)');
  assert.equal(read(199_000).state, 'working');
  db.exec('UPDATE steps SET status=3 WHERE idx=100002');
  summaries.exec('UPDATE conversation_summaries SET step_count=100003');
  assert.equal(read(200_000).state, 'working');
  assert.equal(read(212_001).state, 'idle');
});

test('agy reports working, preserves blocked and withdraws authority when data disappears', async () => {
  const calls = [];
  const pipe = { call: async (...args) => { calls.push(args); } };
  let rows = new Map([['session', { state: 'working', turn: 'working' }]]);
  const reporter = new AgyReporter({ observe: () => rows });
  const pane = { agent: 'agy', pane_id: 'p', terminal_id: 't', agent_status: 'blocked',
    tokens: { agy_title_session: 'session' } };
  await reporter.reconcile(pipe, { panes: [pane] });
  assert.equal(calls[0][0], 'pane.report_metadata');
  assert.equal(calls[0][1].tokens.agy_db_state, 'working');
  pane.tokens.agy_db_state = pane.tokens.agy_turn = 'working';
  pane.agent_status = 'idle';
  await reporter.reconcile(pipe, { panes: [pane] });
  assert.equal(calls.length, 1);
  rows = new Map([['session', { state: 'working', turn: 'idle', background: true }]]);
  await reporter.reconcile(pipe, { panes: [pane] });
  assert.deepEqual(calls.at(-1)[1].tokens, { agy_db_state: 'working', agy_turn: 'idle' });
  rows = new Map();
  await reporter.reconcile(pipe, { panes: [pane] });
  assert.equal(calls.at(-1)[1].tokens.agy_db_state, null);
});

test('orphan confirmation resets on reconnection and honors restore window', () => {
  const tracker = new OrphanLinks();
  const child = { pane_id: 'p', terminal_id: 'term', tokens: { spawned_by: 'parent-id' } };
  const gone = { panes: [child] };
  assert.deepEqual(tracker.observe(gone, 1, true, 0), []);
  assert.deepEqual(tracker.observe(gone, 2, true, 3_000), []);
  assert.deepEqual(tracker.observe(gone, 2, true, 6_000), []);
  assert.deepEqual(tracker.observe(gone, 2, false, 9_000), []);
  assert.deepEqual(tracker.observe(gone, 2, true, 12_000), []);
  assert.deepEqual(tracker.observe(gone, 2, true, 15_000), []);
  assert.deepEqual(tracker.observe(gone, 2, true, 18_000), [child]);
});
