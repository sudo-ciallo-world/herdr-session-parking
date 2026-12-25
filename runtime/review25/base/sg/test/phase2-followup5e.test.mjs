import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeServer } from '../server.mjs';
import { applyInteraction } from '../interaction.mjs';
import { overlayView } from '../step-sync.mjs';
import { Store } from '../store.mjs';
import { MAX_REMINDER_DELAY, REMINDER_LEAD_MS, nextReminderAt, reminderTime } from '../waiting-reminders.mjs';

function fixture(t, start = reminderTime('2026-11-20T10:00')) {
  let now = start, nextId = 0, store;
  const timers = new Map(), dir = mkdtempSync(join(tmpdir(), 'sg-reminder-'));
  const options = {
    setTimer(fn, ms) {
      assert.equal(timers.size, 0);
      timers.set(++nextId, { fn, at: now + ms });
      return nextId;
    },
    clearTimer: id => timers.delete(id),
  };
  function reopen() {
    store?.close();
    store = new Store(join(dir, 'store.sqlite3'), { clock: () => now });
    store.startWaitingReminders(options);
    return store;
  }
  function advanceTo(at) {
    now = typeof at === 'string' ? reminderTime(at) : at;
    for (const [id, timer] of [...timers]) if (timer.at <= now) {
      timers.delete(id);
      timer.fn();
    }
  }
  function write(id, date, patch = {}, user = {}) {
    const previous = store.row('nodes', id);
    const result = store.apply([{ entity: 'nodes', id, expectedVersion: previous?.version ?? 0,
      data: { title: id, type: 'Task', status: 'waiting', visible: true, source: { createdBy: 'user' },
        user: { waitingReminder: date, priority: 'high', ...user }, ...patch } }]);
    assert.equal(result.results[0].ok, true);
  }
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store: reopen(), reopen, write, advanceTo, timers };
}

test('a reminder appears at the local deadline, retains waiting, and drops on all exit paths', t => {
  const { store, write, advanceTo, timers } = fixture(t);
  write('first', '2026-11-20T12:01');
  write('second', '2026-11-20T12:02');
  write('invalid', '2026-02-29T12:00');
  write('hidden', '2026-11-20', { visible: false });
  write('frozen', '2026-11-20', {}, { frozen: true });
  write('parked', '2026-11-20', { nodeStatus: 'parked' });
  write('deleted', '2026-11-20', {}, { deleted: true });
  assert.equal(timers.size, 1);
  assert.equal(store.panelSidebar().pending.length, 0);
  assert.equal(reminderTime('2026-11-20'), reminderTime('2026-11-20T14:00'));
  assert.equal(reminderTime('2026-11-20T24:00'), null);
  advanceTo('2026-11-20T10:02');
  const view = store.panelSidebar();
  assert.deepEqual(view.pending.map(row => row.nodeId), ['first', 'second']);
  assert.ok(view.waiting.some(row => row.id === 'first'));
  assert.deepEqual(Object.fromEntries(['kind', 'nodeId', 'title', 'reminderAt', 'sourceKind', 'priority', 'version']
    .map(key => [key, view.pending[0][key]])), { kind: 'reminder', nodeId: 'first', title: 'first',
    reminderAt: '2026-11-20T12:01', sourceKind: 'manual', priority: 'high', version: 1 });
  assert.deepEqual(store.sidebar(false).pending, []);
  write('first', '2026-11-21T12:00');
  assert.deepEqual(store.reminderRows().map(row => row.nodeId), ['second']);
  write('second', null);
  assert.deepEqual(store.reminderRows(), []);
  write('first', '2026-11-20');
  assert.deepEqual(store.reminderRows(), []);
  advanceTo('2026-11-20T12:00');
  assert.equal(store.reminderRows()[0].reminderAt, '2026-11-20');
  write('first', '2026-11-20', { status: 'unfinished' });
  assert.deepEqual(overlayView(store).pending, []);
  write('first', '2026-11-20');
  write('first', '2026-11-20', { status: 'completed' });
  assert.deepEqual(store.reminderRows(), []);
  assert.equal(timers.size, 0);
});

test('one timer tracks the earliest deadline, segments long delays, and catches up after restart', t => {
  const start = reminderTime('2026-11-20T10:00');
  const f = fixture(t, start);
  const next = () => [...f.timers.values()][0]?.at;
  f.write('later', '2027-01-05T13:15');
  assert.equal(next(), start + MAX_REMINDER_DELAY);
  f.write('sooner', '2026-11-20T12:01');
  assert.equal(next(), start + 60_000);
  f.write('sooner', '');
  assert.equal(next(), start + MAX_REMINDER_DELAY);
  f.advanceTo(start + MAX_REMINDER_DELAY);
  assert.equal(next(), reminderTime('2027-01-05T13:15') - REMINDER_LEAD_MS);
  const fn = [...f.timers.values()][0].fn;
  f.timers.values().next().value.at += 60_000; // timer didn't fire before the process exited
  f.advanceTo('2027-01-05T11:15');
  const store = f.reopen();
  assert.equal(overlayView(store).pending[0].nodeId, 'later');
  assert.equal(f.timers.size, 0);
  assert.equal(typeof fn, 'function');
});

test('real sidebar and overlay streams wake at deadline and replay a removal', { timeout: 5000 }, async t => {
  const { store, write, advanceTo } = fixture(t);
  const token = 'test-only-reminder-not-credential', headers = { 'X-Session-Graph-Token': token };
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  write('linked', '2026-11-20T12:01');
  store.apply([{ entity: 'sessions', id: 'agent-test', expectedVersion: 0,
    data: { source: 'herdr', nodeId: 'linked', state: 'working', agent: 'codex', sessionId: 'session-test' } }]);
  const base = `http://127.0.0.1:${server.address().port}`, before = store.now().seq;
  const [sidebar, overlay] = await Promise.all(['sidebar', 'overlay'].map(view =>
    fetch(`${base}/changes?view=${view}&since=${before}`, { headers, signal: AbortSignal.timeout(4000) })));
  async function* events(response) {
    let text = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      while (text.includes('\n\n')) {
        const split = text.indexOf('\n\n'), frame = text.slice(0, split);
        text = text.slice(split + 2);
        if (frame.includes('event: row')) yield JSON.parse(frame.split('\ndata: ')[1]);
      }
    }
  }
  const sideEvents = events(sidebar), overlayEvents = events(overlay);
  advanceTo('2026-11-20T10:01');
  const [side, over] = await Promise.all([sideEvents.next(), overlayEvents.next()]);
  assert.equal(side.value.id, 'reply:reminder:linked');
  assert.equal(side.value.data.value.reminderSourceKind, 'agent');
  assert.equal(side.value.data.value.linkKind, 'agent');
  assert.equal(over.value.id, 'reminder:linked');
  assert.equal(over.value.data.sourceKind, 'agent');
  assert.equal(over.value.seq, side.value.seq);
  write('linked', null);
  const replay = await fetch(`${base}/changes?view=sidebar&since=${side.value.seq}`, {
    headers, signal: AbortSignal.timeout(3000) });
  const replayEvents = events(replay);
  assert.equal((await replayEvents.next()).value.entity, 'nodes');
  assert.equal((await replayEvents.next()).value.data, null);
  await Promise.all([replayEvents.return(), sideEvents.return(), overlayEvents.return()]);
});

test('recurring waiting reminder advances by repeatDays on completion, clears pending, and reschedules 2h early', t => {
  const start = reminderTime('2027-01-23T10:00');
  const f = fixture(t, reminderTime('2026-11-24T10:00'));
  f.write('vodafone', '2027-01-23T10:00', {}, { waiting: true, waitingReminderRepeatDays: 75 });
  assert.equal(f.store.reminderRows().length, 0);
  f.advanceTo('2027-01-23T07:59');
  assert.equal(f.store.reminderRows().length, 0);
  f.advanceTo('2027-01-23T08:00');
  const due = f.store.reminderRows();
  assert.equal(due.length, 1);
  assert.equal(due[0].nodeId, 'vodafone');
  assert.equal(due[0].repeatDays, 75);
  assert.equal(nextReminderAt('2027-01-23T10:00', 75, start), '2027-04-08T10:00');
  const advanced = applyInteraction(f.store, {
    type: 'SG_COMPLETE_WAITING_REMINDER',
    id: 'complete-round-1',
    payload: { nodeId: 'vodafone', expectedReminderAt: '2027-01-23T10:00' },
  });
  assert.equal(advanced.ok, true);
  assert.equal(advanced.nextReminderAt, '2027-04-08T10:00');
  assert.equal(f.store.reminderRows().length, 0);
  assert.equal(f.store.row('nodes', 'vodafone').data.status, 'waiting');
  assert.equal(f.store.row('nodes', 'vodafone').data.user.waitingReminder, '2027-04-08T10:00');
  assert.equal(f.timers.size, 1);
  const dup = applyInteraction(f.store, {
    type: 'SG_COMPLETE_WAITING_REMINDER',
    id: 'complete-round-1-dup',
    payload: { nodeId: 'vodafone', expectedReminderAt: '2027-01-23T10:00' },
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.nextReminderAt, '2027-04-08T10:00');
  f.advanceTo('2027-04-08T08:00');
  const secondDue = f.store.reminderRows();
  assert.equal(secondDue.length, 1);
  assert.equal(secondDue[0].reminderAt, '2027-04-08T10:00');
});

test('late completion retains the original weekly weekday', () => {
  assert.equal(nextReminderAt('2026-12-02T14:00', 7, reminderTime('2026-12-03T15:00')), '2026-12-09T14:00');
  assert.equal(nextReminderAt('2026-12-02T14:00', 7, reminderTime('2026-12-24T15:00')), '2026-12-30T14:00');
});

test('weekly reminders recur automatically without completing the previous occurrence', t => {
  const f = fixture(t, reminderTime('2026-12-02T11:59'));
  f.write('weekly', '2026-12-02T14:00', {}, { waiting: true, waitingReminderRepeatDays: 7 });
  f.advanceTo('2026-12-02T12:00');
  assert.equal(f.store.reminderRows()[0].reminderAt, '2026-12-02T14:00');
  f.advanceTo('2026-12-09T12:00');
  assert.equal(f.store.reminderRows()[0].reminderAt, '2026-12-09T14:00');
  assert.equal(f.store.row('nodes', 'weekly').data.status, 'waiting');
  f.advanceTo('2026-12-24T12:00');
  assert.equal(f.store.reminderRows()[0].reminderAt, '2026-12-23T14:00');
  assert.equal(f.timers.size, 1);
});

test('monthly reminders use the month end and return to the original day', t => {
  const f = fixture(t, reminderTime('2027-01-31T12:00'));
  f.write('monthly', '2027-01-31T14:00', {}, {
    waiting: true, waitingReminderRepeatMonths: 1, waitingReminderRepeatAnchorDay: 31,
  });
  assert.equal(f.store.reminderRows()[0].repeatMonths, 1);
  assert.equal(nextReminderAt('2027-01-31T14:00', null, reminderTime('2027-02-01T15:00'), 1, 31), '2027-02-28T14:00');
  f.advanceTo('2027-02-28T12:00');
  assert.equal(f.store.reminderRows()[0].reminderAt, '2027-02-28T14:00');
  f.advanceTo('2027-03-31T12:00');
  assert.equal(f.store.reminderRows()[0].reminderAt, '2027-03-31T14:00');
  assert.equal(f.store.row('nodes', 'monthly').data.user.waitingReminderRepeatAnchorDay, 31);
});

test('recurring reminders recover missed cycles after a service restart', t => {
  const f = fixture(t, reminderTime('2026-12-01T10:00'));
  f.write('weekly-restart', '2026-12-02', {}, { waiting: true, waitingReminderRepeatDays: 7 });
  const timer = [...f.timers.values()][0];
  timer.at = reminderTime('2027-01-06T12:00') + 1;
  f.advanceTo('2027-01-06T12:00');
  const store = f.reopen();
  assert.equal(store.reminderRows()[0].reminderAt, '2027-01-06T14:00');
  assert.equal([...f.timers.values()][0].at, reminderTime('2027-01-13T12:00'));
  const { seq } = store.now();
  assert.equal(f.reopen().now().seq, seq);
});

test('date-only waiting creation recurs at local noon across the DST change; explicit 20:00 still fires at 18:00', t => {
  const f = fixture(t, reminderTime('2027-03-24T11:59'));
  const result = applyInteraction(f.store, { type: 'SG_CREATE_WAITING_TASKS', id: 'date-only-test',
    payload: { items: [
      { title: '每周三提醒我吃维生素 D', waitingReminder: '2027-03-24', waitingReminderRepeatDays: 7 },
      { title: '周五晚上20:00', waitingReminder: '2027-03-26T20:00' },
      { title: '等待回复' },
    ] } });
  const [weekly, explicit, undated] = result.created;
  assert.equal(f.store.row('nodes', undated).data.user.waitingReminder, undefined);
  assert.deepEqual(f.store.reminderRows(), []);
  f.advanceTo('2027-03-24T12:00');
  assert.equal(f.store.reminderRows()[0].nodeId, weekly);
  assert.equal(f.store.reminderRows()[0].reminderDueAt, reminderTime('2027-03-24T14:00'));
  f.advanceTo('2027-03-26T17:59');
  assert.ok(!f.store.reminderRows().some(row => row.nodeId === explicit));
  f.advanceTo('2027-03-26T18:00');
  assert.equal(f.store.reminderRows().find(row => row.nodeId === explicit).reminderAt, '2027-03-26T20:00');
  f.advanceTo('2027-03-31T11:59');
  assert.equal(f.store.reminderRows()[0].reminderDueAt, reminderTime('2027-03-24T14:00'));
  f.advanceTo('2027-03-31T12:00');
  assert.equal(f.store.reminderRows().find(row => row.nodeId === weekly).reminderAt, '2027-03-31T14:00');
});

test('a failed recurrence update remains scheduled for retry', t => {
  const f = fixture(t, reminderTime('2026-12-02T11:59'));
  f.write('retry-weekly', '2026-12-02T14:00', {}, { waitingReminderRepeatDays: 7 });
  f.advanceTo('2026-12-02T12:00');
  const original = f.store.apply.bind(f.store);
  let failed = false;
  f.store.waitingReminders.onError = () => {};
  f.store.apply = (ops, options) => {
    if (!failed && ops.some(op => op.entity === 'nodes')) {
      failed = true;
      throw new Error('TEST ONLY transient write failure');
    }
    return original(ops, options);
  };
  f.advanceTo('2026-12-09T12:00');
  assert.equal(failed, true);
  assert.equal(f.timers.size, 1);
  f.advanceTo(reminderTime('2026-12-09T12:00') + 5000);
  assert.equal(f.store.row('nodes', 'retry-weekly').data.user.waitingReminder, '2026-12-09T14:00');
});

test('closed waiting reminder remains available to the banner until one hour after due', t => {
  const f = fixture(t, reminderTime('2026-11-25T19:00'));
  f.write('desktop:wait:banner-test', '2026-11-25T21:00');
  applyInteraction(f.store, { type: 'SG_DISMISS_WAITING_REMINDER', id: 'banner-dismiss-test',
    payload: { nodeId: 'desktop:wait:banner-test', expectedReminderAt: '2026-11-25T21:00' } });
  assert.equal(f.store.row('nodes', 'desktop:wait:banner-test').data.status, 'completed');
  assert.equal(overlayView(f.store).retainedReminders[0].reminderAt, '2026-11-25T21:00');
  const reopened = f.reopen();
  assert.equal(overlayView(reopened).retainedReminders[0].title, 'desktop:wait:banner-test');
  f.advanceTo('2026-11-25T22:00');
  assert.deepEqual(overlayView(reopened).retainedReminders, []);
});

test('monthly recurrence survives create and complete actions', t => {
  const f = fixture(t, reminderTime('2027-01-31T12:00'));
  const created = applyInteraction(f.store, { type: 'SG_CREATE_WAITING_TASKS', id: 'monthly-create', payload: {
    items: [{ title: 'TEST ONLY monthly', waitingReminder: '2027-01-31T14:00',
      waitingReminderRepeatMonths: 1, waitingReminderRepeatAnchorDay: 31 }],
  } });
  const id = created.created[0];
  assert.equal(f.store.reminderRows()[0].repeatMonths, 1);
  const completed = applyInteraction(f.store, { type: 'SG_COMPLETE_WAITING_REMINDER', id: 'monthly-complete',
    payload: { nodeId: id, expectedReminderAt: '2027-01-31T14:00' } });
  assert.equal(completed.nextReminderAt, '2027-02-28T14:00');
  assert.equal(f.store.row('nodes', id).data.user.waitingReminderRepeatAnchorDay, 31);
});

test('SG_CREATE_WAITING_TASKS creates multi-item waiting tasks with optional 2h-lead reminders and SG_CREATE_DESKTOP_COMPLETED awards immediately', t => {
  const f = fixture(t, reminderTime('2026-11-24T20:00'));
  const res = applyInteraction(f.store, {
    type: 'SG_CREATE_WAITING_TASKS',
    id: 'batch-1',
    payload: {
      items: [
        { title: '周三21点拿锤子', waitingReminder: '2026-11-25T21:00', priority: 'medium' },
        { title: '等快递到了拆箱' },
      ],
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.created.length, 2);
  assert.equal(f.store.panelSidebar().waiting.length, 2);
  assert.equal(f.store.reminderRows().length, 0);
  f.advanceTo('2026-11-25T18:59');
  assert.equal(f.store.reminderRows().length, 0);
  f.advanceTo('2026-11-25T19:00');
  assert.equal(f.store.reminderRows().length, 1);
  assert.equal(f.store.reminderRows()[0].title, '周三21点拿锤子');
  // Stays active indefinitely past deadline until explicitly dismissed
  f.advanceTo('2026-11-26T12:00');
  assert.equal(f.store.reminderRows().length, 1);
  const dismissed = applyInteraction(f.store, {
    type: 'SG_DISMISS_WAITING_REMINDER',
    id: 'dismiss-1',
    payload: { nodeId: res.created[0], expectedReminderAt: '2026-11-25T21:00' },
  });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.completed, true);
  assert.equal(f.store.reminderRows().length, 0);
  assert.equal(f.store.row('nodes', res.created[0]).data.status, 'completed');

  const done = applyInteraction(f.store, {
    type: 'SG_CREATE_DESKTOP_COMPLETED',
    id: 'done-1',
    payload: { nodeId: 'desktop:done-1', title: '顺手完成的小事', priority: 'high' },
  });
  assert.equal(done.ok, true);
  const node = f.store.row('nodes', 'desktop:done-1');
  assert.equal(node.data.status, 'completed');
  assert.equal(node.data.visible, false);
  const reward = f.store.row('rewards', 'award:task-complete:desktop:done-1');
  assert.equal(reward.data.entry.units, 6);
  assert.equal(f.store.sidebar(false).pending.length, 0);
});

test('desktop task reply row stays synced after title/summary edit and can be reviewed', t => {
  const f = fixture(t);
  const id = 'desktop:edit-review-1';
  const createdAt = f.store.clock();
  const node = {
    id, type: 'Task', title: '原标题 16点', summary: '原说明', status: 'unfinished', nodeStatus: 'normal',
    parentId: null, visible: true, updatedAt: createdAt, displayOrder: createdAt,
    source: { createdAt, createdBy: 'desktop', taskId: 'task-1' },
    user: {
      type: 'Task', title: '原标题 16点', summary: '原说明', parentId: null, order: createdAt, priority: '',
      status: 'normal', lockedFields: { type: true, title: true, summary: true, parentId: true, order: true, status: true },
      focusflowTimeline: true, executionRoute: 'human', keep: true, keepAt: createdAt, desktopKeepApplied: true,
      messageRefs: [], updatedAt: createdAt,
    },
    auto: { status: 'normal' },
  };
  assert.equal(f.store.desktopReplyRow(id), null);
  f.store.apply([
    { entity: 'nodes', id, expectedVersion: 0, data: node },
  ]);
  const initial = f.store.row('meta', 'reply:' + id)?.data?.value;
  assert.ok(initial, 'active desktop task creates reply row');
  assert.equal(initial.title, '原标题 16点');
  const initialRank = initial.queueRank;

  // Edit title and summary via SG_PATCH_NODE
  const patched = applyInteraction(f.store, {
    type: 'SG_PATCH_NODE',
    id: 'edit-title-1',
    payload: { nodeId: id, patch: { title: '新标题 15点', summary: '新说明' } },
  });
  assert.equal(patched.ok, true);
  const updated = f.store.row('meta', 'reply:' + id)?.data?.value;
  assert.equal(updated.title, '新标题 15点');
  assert.equal(updated.preview, '新说明');
  assert.equal(updated.queueRank, initialRank, 'queueRank is preserved across edits');
  assert.notEqual(updated.messageId, initial.messageId);

  // Clearing summary on desktop task actually clears node.summary and reply.preview
  const cleared = applyInteraction(f.store, {
    type: 'SG_PATCH_NODE',
    id: 'clear-summary-1',
    payload: { nodeId: id, patch: { title: '新标题 15点', summary: '' } },
  });
  assert.equal(cleared.ok, true);
  const afterClear = f.store.row('meta', 'reply:' + id)?.data?.value;
  assert.equal(afterClear.preview, '');

  // Review/accept with latest reply row must succeed
  const ack = applyInteraction(f.store, {
    type: 'SG_ACK_REPLY',
    id: 'ack-after-edit-1',
    payload: { conversationId: id, messageId: afterClear.messageId, completedAt: afterClear.completedAt },
  });
  assert.equal(ack.ok, true);
  assert.equal(f.store.row('nodes', id).data.status, 'completed');
  assert.equal(f.store.row('meta', 'reply:' + id)?.data, null);
});

test('reconcileDesktopTaskReplies heals pre-existing stale reply rows on startup', t => {
  const f = fixture(t);
  const id = 'desktop:stale-1';
  const createdAt = f.store.clock();
  const node = {
    id, type: 'Task', title: '已改好的新标题', summary: '', status: 'unfinished', nodeStatus: 'normal',
    parentId: null, visible: true, updatedAt: createdAt, displayOrder: createdAt,
    source: { createdAt, createdBy: 'desktop', taskId: 'task-2' },
    user: {
      type: 'Task', title: '已改好的新标题', summary: '', parentId: null, order: createdAt, priority: '',
      status: 'normal', lockedFields: { type: true, title: true, summary: true, parentId: true, order: true, status: true },
      focusflowTimeline: true, executionRoute: 'human', keep: true, keepAt: createdAt, desktopKeepApplied: true,
      messageRefs: [], updatedAt: createdAt,
    },
    auto: { status: 'normal' },
  };
  f.store.apply([{ entity: 'nodes', id, expectedVersion: 0, data: node }]);
  const replyKey = 'reply:' + id;
  const current = f.store.row('meta', replyKey);
  // Simulate a legacy stale reply row whose messageId still contains the old title
  f.store.apply([{
    entity: 'meta', id: replyKey, expectedVersion: current.version,
    data: { value: { ...current.data.value, title: '旧标题', messageId: JSON.stringify(['旧标题', '', null, createdAt, 'human', false]), queueRank: 44 } },
  }]);
  assert.equal(f.store.reconcileDesktopTaskReplies(), 1);
  const healed = f.store.row('meta', replyKey).data.value;
  assert.equal(healed.title, '已改好的新标题');
  assert.equal(healed.queueRank, 44);
  const ack = applyInteraction(f.store, {
    type: 'SG_ACK_REPLY',
    id: 'ack-healed-1',
    payload: { conversationId: id, messageId: healed.messageId, completedAt: healed.completedAt },
  });
  assert.equal(ack.ok, true);
});

test('SG_DISMISS_WAITING_REMINDER accepts and awards both desktop:wait and normal waiting tasks once', t => {
  const f = fixture(t, reminderTime('2026-12-05T10:00'));
  f.write('desktop:wait:med-1', '2026-12-05T12:00', {}, { waiting: true, priority: 'medium' });
  f.write('desktop:normal-1', '2026-12-05T12:00', {}, { waiting: true, priority: 'high' });
  for (const [id, units] of [['desktop:wait:med-1', 3], ['desktop:normal-1', 6]]) {
    const res = applyInteraction(f.store, {
      type: 'SG_DISMISS_WAITING_REMINDER',
      id: `dismiss-${id}`,
      payload: { nodeId: id, expectedReminderAt: '2026-12-05T12:00' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.completed, true);
    assert.equal(res.rewardKey, `award:task-complete:${id}`);
    const node = f.store.row('nodes', id).data;
    assert.equal(node.status, 'completed');
    assert.equal(node.visible, false);
    assert.equal(node.completionSource, 'task-complete');
    assert.equal(node.user.waiting, false);
    const reward = f.store.row('rewards', `award:task-complete:${id}`)?.data;
    assert.equal(reward?.coreIssued, true);
    assert.equal(reward?.source, 'task-complete');
    assert.equal(reward?.entry?.units, units);
    const dup = applyInteraction(f.store, {
      type: 'SG_DISMISS_WAITING_REMINDER',
      id: `dismiss-dup-${id}`,
      payload: { nodeId: id, expectedReminderAt: '2026-12-05T12:00' },
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.duplicate, true);
  }
});

test('SG_COMPLETE_WAITING_REMINDER awards task-complete once per recurring cycle', t => {
  const f = fixture(t, reminderTime('2026-12-05T10:00'));
  f.write('desktop:wait:weekly-1', '2026-12-05T12:00', {}, {
    waiting: true, priority: 'medium', waitingReminderRepeatDays: 7,
  });
  const r1 = applyInteraction(f.store, {
    type: 'SG_COMPLETE_WAITING_REMINDER',
    id: 'cycle-1',
    payload: { nodeId: 'desktop:wait:weekly-1', expectedReminderAt: '2026-12-05T12:00' },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.rewardKey, 'award:task-complete:desktop:wait:weekly-1:reminder:2026-12-05T12:00');
  const award1 = f.store.row('rewards', r1.rewardKey)?.data;
  assert.equal(award1?.coreIssued, true);
  assert.equal(award1?.source, 'task-complete');
  assert.equal(award1?.entry?.units, 3);
  assert.equal(award1?.entry?.ledgerKey, r1.rewardKey);
  const dup = applyInteraction(f.store, {
    type: 'SG_COMPLETE_WAITING_REMINDER',
    id: 'cycle-1-dup',
    payload: { nodeId: 'desktop:wait:weekly-1', expectedReminderAt: '2026-12-05T12:00' },
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  f.advanceTo('2026-12-12T10:00');
  const r2 = applyInteraction(f.store, {
    type: 'SG_COMPLETE_WAITING_REMINDER',
    id: 'cycle-2',
    payload: { nodeId: 'desktop:wait:weekly-1', expectedReminderAt: '2026-12-12T12:00' },
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.rewardKey, 'award:task-complete:desktop:wait:weekly-1:reminder:2026-12-12T12:00');
  assert.equal(f.store.row('rewards', r2.rewardKey)?.data?.entry?.units, 3);
});

test('virtualized web chat new reply with lower DOM ordinal still enters pending attention queue', t => {
  const f = fixture(t, reminderTime('2026-12-05T19:00'));
  const cid = 'web-virt-1';
  applyInteraction(f.store, {
    type: 'presence',
    id: 'virt-open',
    payload: { source: 'web', conversationId: cid, state: 'open', title: '长对话测试', url: `https://chatgpt.com/c/${cid}` },
  });
  applyInteraction(f.store, {
    type: 'capture',
    id: 'virt-r1',
    payload: {
      source: 'web',
      conversationId: cid,
      url: `https://chatgpt.com/c/${cid}`,
      title: '长对话测试',
      baseline: false,
      messages: [
        { id: 'u-10', role: 'user', text: '问题1', locator: { kind: 'unit-key', ordinal: 10 }, streaming: false },
        { id: 'a-11', role: 'assistant', text: '回复1', locator: { kind: 'unit-key', ordinal: 11 }, streaming: false },
      ],
    },
  });
  const pending1 = f.store.row('meta', `reply:${cid}`)?.data?.value;
  assert.equal(pending1?.messageId, 'a-11');
  assert.equal(pending1?.messageOrder, 11);
  applyInteraction(f.store, {
    type: 'SG_MARK_REPLY_SEEN',
    id: 'virt-seen',
    payload: { conversationId: cid, messageId: 'a-11', completedAt: pending1.completedAt, status: 'web_reply' },
  });
  assert.equal(f.store.row('meta', `reply:${cid}`)?.data, null);
  // Next reply after DOM virtualization resets ordinal to 3 (< 11)
  applyInteraction(f.store, {
    type: 'capture',
    id: 'virt-r2',
    payload: {
      source: 'web',
      conversationId: cid,
      url: `https://chatgpt.com/c/${cid}`,
      title: '长对话测试',
      baseline: false,
      messages: [
        { id: 'u-12', role: 'user', text: '问题2', locator: { kind: 'unit-key', ordinal: 2 }, streaming: false },
        { id: 'a-13', role: 'assistant', text: '回复2', locator: { kind: 'unit-key', ordinal: 3 }, streaming: false },
      ],
    },
  });
  const pending2 = f.store.row('meta', `reply:${cid}`)?.data?.value;
  assert.equal(pending2?.section, 'attention');
  assert.equal(pending2?.messageId, 'a-13');
  assert.ok(pending2.messageOrder >= 12);
});
