import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { applyInteraction, applySource } from '../interaction.mjs';
import { consoleTasks } from '../console-tasks.mjs';

function fixture(t) {
  let time = 1792947000000;
  const store = new Store(':memory:', { clock: () => ++time });
  t.after(() => store.close());
  function add(id, props = {}) {
    const data = { id, title: '整理笔记', summary: '', type: 'Task', status: 'unfinished', visible: true,
      user: {}, auto: {}, source: {}, updatedAt: time, ...props };
    assert.ok(store.apply([{ entity: 'nodes', id, data, expectedVersion: 0 }]).results[0].ok);
  }
  const task = id => store.row('nodes', id)?.data;
  const run = (type, id, payload) => applyInteraction(store, { type, id, payload });
  return { store, add, task, run };
}

test('direct task only; receipt retry, implicit child completion, reopen, conflict', t => {
  const { add, task, run } = fixture(t);
  add('parent'); add('child', { parentId: 'parent' }); add('step', { type: 'NextAction' });
  const click = () => run('SG_SET_ACCEPTANCE', 'click', { changes: [
    { nodeId: 'parent', accepted: true }, { nodeId: 'step', accepted: true }
  ] });
  assert.equal(click().ok, true);
  const marker = { version: 1, source: 'sg', at: task('parent').acceptedAt };
  assert.deepEqual(task('parent').ratingAcceptance, marker);
  assert.equal(task('child').ratingAcceptance, undefined);
  assert.equal(task('step').ratingAcceptance, undefined);
  assert.equal(click().ok, true);
  assert.deepEqual(task('parent').ratingAcceptance, marker);
  run('SG_SET_ACCEPTANCE', 'undo', { nodeIds: ['parent'], accepted: false });
  assert.equal(task('parent').ratingAcceptance, undefined);
  assert.throws(() => run('SG_SET_ACCEPTANCE', 'bad', { nodeIds: ['parent','missing'], accepted: true }));
  assert.equal(task('parent').ratingAcceptance, undefined);
  assert.equal(run('SG_COMPLETE_MANUALLY', 'manual', { nodeId: 'parent' }).ok, true);
  assert.equal(task('parent').ratingAcceptance.source, 'sg');
});

test('three FocusFlow actions require manual-task; fallback and retry cannot create a second receipt', t => {
  const { add, task, run } = fixture(t);
  for (const [command, prefix] of [['SG_SET_ACCEPTANCE','focusflow-whole:'],
    ['SG_CREATE_DESKTOP_COMPLETED','focusflow-desktop-done:'], ['SG_COMPLETE_MANUALLY','focusflow-waiting-accept:']]) {
    for (const ratingIntent of [undefined, 'none', 'manual-task']) {
      const nodeId = 'desktop:' + command + ':' + ratingIntent;
      if (command !== 'SG_CREATE_DESKTOP_COMPLETED') add(nodeId);
      const payload = { nodeId, nodeIds: [nodeId], accepted: true, title: '悬浮任务', ratingIntent };
      assert.equal(run(command, prefix + ratingIntent, payload).ok, true);
      const first = task(nodeId);
      assert.equal(first.ratingAcceptance?.source, ratingIntent === 'manual-task' ? 'focusflow' : undefined);
      assert.equal(first.status, 'completed');
      run('SG_SET_ACCEPTANCE', 'focusflow-whole:replay-' + nodeId, { ...payload, ratingIntent: 'manual-task' });
      assert.deepEqual(task(nodeId).ratingAcceptance, first.ratingAcceptance);
    }
  }
});

test('presence/ordinary close/dormancy never count; verified native acceptance alone can mark the matching task', t => {
  const { store, task } = fixture(t);
  for (const [conversationId, ending, manual] of [['web','closed',false],['automatic','closed',false],
    ['sleep','dormant',false],['confirmed','closed',true]]) {
    const source = conversationId === 'web' ? 'web' : 'herdr';
    const send = (state, nativeTaskId) => applySource(store, { type: 'presence', nativeTaskId, payload: {
      conversationId, source, state, title: '项目复盘', ratingIntent: 'manual-task', nativeTaskId: 'session:' + conversationId
    } });
    send('working'); send('done'); const nodeId = store.row('sessions', conversationId).data.nodeId;
    assert.equal(task(nodeId)?.ratingAcceptance, undefined);
    send(ending, manual ? nodeId : undefined);
    assert.equal(task(nodeId)?.ratingAcceptance?.source, manual ? 'sg' : undefined);
  }
});

test('a closure notification racing the verified Herdr receipt does not lose the task', t => {
  const { store, task } = fixture(t);
  const send = (state, nativeTaskId) => applySource(store, { type: 'presence', nativeTaskId,
    payload: { conversationId: 'native', source: 'herdr', state, title: '项目复盘' } });
  send('working'); send('done'); send('closed');
  const id = store.row('sessions', 'native').data.nodeId;
  assert.equal(task(id).ratingAcceptance, undefined);
  send('closed', 'other');
  assert.equal(task(id).ratingAcceptance, undefined);
  send('closed', id);
  assert.deepEqual(task(id).ratingAcceptance, { version: 1, at: task(id).acceptedAt, source: 'sg' });
});

test('accepting a reply is not accepting an entire task, even when SG updates card status', t => {
  const { store, task, run } = fixture(t);
  for (const id of ['panel','console']) {
    applySource(store, { type: 'presence', payload: { source: 'web', conversationId: id, title: '答复', state: 'open' } });
    applySource(store, { type: 'capture', payload: { source: 'web', conversationId: id,
      messages: [{ id: 'm1', role: 'assistant', text: '第一步' }] } });
    const row = store.row('meta', 'reply:' + id).data.value;
    const result = id === 'panel' ? run('SG_ACK_REPLY', 'ack', row) :
      run('SG_CONSOLE_REVIEW', 'ack2', { id: 'reply:' + id, revision: JSON.stringify([id,row.messageId,row.completedAt]) });
    assert.equal(result.ok, true);
    assert.equal(task(row.nodeId).ratingAcceptance, undefined);
  }
});

test('console review requires the current whole task revision', t => {
  const { store, add, task, run } = fixture(t);
  add('console', { user: { executionPhase: 'completed', executionRoute: 'agent' } });
  const row = consoleTasks(store, 'task:console')[0];
  assert.ok(row?.reviewable);
  assert.throws(() => run('SG_CONSOLE_REVIEW', 'stale', { id: row.id, revision: 'old' }));
  assert.equal(task('console').ratingAcceptance, undefined);
  assert.ok(run('SG_CONSOLE_REVIEW', 'review', { id: row.id, revision: row.revision }).ok);
  assert.equal(task('console').ratingAcceptance.source, 'sg');
});
