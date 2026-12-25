import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyInteraction } from '../interaction.mjs';
import { Store } from '../store.mjs';
import { reminderTime } from '../waiting-reminders.mjs';

function fixture(t, start) {
  let now = start, nextId = 0;
  const timers = new Map(), dir = mkdtempSync(join(tmpdir(), 'sg-wait-edit-'));
  const store = new Store(join(dir, 'store.sqlite3'), { clock: () => now });
  store.startWaitingReminders({ setTimer(fn, ms) { timers.set(++nextId, { fn, at: now + ms }); return nextId; },
    clearTimer: id => timers.delete(id) });
  const advanceTo = at => {
    now = reminderTime(at);
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
  };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, advanceTo };
}

test('a waiting task can change its due time and its own reminder lead', t => {
  const { store, advanceTo } = fixture(t, reminderTime('2026-11-20T08:00'));
  store.apply([{ entity: 'nodes', id: 'w', expectedVersion: 0, data: { title: 'w', type: 'Task', status: 'waiting',
    visible: true, source: { createdBy: 'user' }, user: { waiting: true, waitingReminder: '2026-11-20T12:00' } } }]);
  const patch = (p, id) => applyInteraction(store, { type: 'SG_PATCH_NODE', id, payload: { nodeId: 'w', patch: p } });
  patch({ waitingReminder: '2026-11-20T18:00', waitingReminderLeadMinutes: 30 }, 'edit-1');
  advanceTo('2026-11-20T16:30');   // old default 2h lead would fire here
  assert.deepEqual(store.reminderRows(), []);
  advanceTo('2026-11-20T17:31');
  assert.deepEqual(store.reminderRows().map(r => r.nodeId), ['w']);
  // Moving it later removes the shown reminder again.
  patch({ waitingReminder: '2026-11-21T18:00' }, 'edit-2');
  assert.deepEqual(store.reminderRows(), []);
  assert.throws(() => patch({ waitingReminderLeadMinutes: -5 }, 'bad-1'), /invalid_reminder_lead/);
  assert.throws(() => patch({ waitingReminder: '2026-13-40T10:00' }, 'bad-2'), /invalid_reminder_time/);
});

test('direct acceptance of a waiting task awards once; delete never awards', t => {
  const { store } = fixture(t, reminderTime('2026-11-20T08:00'));
  for (const id of ['a', 'b']) store.apply([{ entity: 'nodes', id, expectedVersion: 0, data: { id, title: id, type: 'Task',
    status: 'waiting', visible: true, source: { createdBy: 'user' }, user: { waiting: true } } }]);
  applyInteraction(store, { type: 'SG_COMPLETE_MANUALLY', id: 'acc-a', payload: { nodeId: 'a' } });
  assert.equal(store.row('nodes', 'a').data.status, 'completed');
  assert.ok(store.row('rewards', 'award:task-complete:a')?.data);
  applyInteraction(store, { type: 'SG_DELETE_NODE', id: 'del-b', payload: { nodeId: 'b' } });
  assert.equal(store.row('nodes', 'b').data.visible, false);
  assert.equal(store.row('rewards', 'award:task-complete:b')?.data, undefined);
});

test('skip advances a month without reward, preserves anchor and ignores replays', t => {
  const { store, advanceTo } = fixture(t, reminderTime('2027-01-31T12:15'));
  const due = '2027-01-31T14:00', feb = '2027-02-28T14:00';
  const action = (type, id, expectedReminderAt) => applyInteraction(store, { type, id,
    payload: { nodeId: 'w', expectedReminderAt } });
  const skip = (id, when) => action('SG_SKIP_WAITING_REMINDER', id, when);
  const complete = (id, when) => action('SG_COMPLETE_WAITING_REMINDER', id, when);
  store.apply([{ entity: 'nodes', id: 'w', expectedVersion: 0, data: { id: 'w', title: 'w', type: 'Task',
    visible: true, status: 'waiting', source: { createdBy: 'user' }, user: { waiting: true,
      waitingReminder: due, waitingReminderRepeatMonths: 1, waitingReminderRepeatAnchorDay: 31 } } }]);
  assert.equal(store.reminderRows().length, 1);
  assert.throws(() => skip('bad', undefined), /invalid_reminder_time/);
  const a = skip('skip', due);
  assert.equal(a.nextReminderAt, feb);
  assert.equal(a.skipped, true);
  assert.equal(a.rewardKey, undefined);
  const w = store.row('nodes', 'w').data;
  assert.equal(w.status, 'waiting');
  assert.equal(w.user.lastReminderCompletedAt, undefined);
  assert.equal(w.user.lastReminderSkippedFor, due);
  assert.deepEqual(store.reminderRows(), []);
  assert.equal(skip('duplicate', due).duplicate, true);
  assert.equal(complete('stale', due).duplicate, true);
  assert.equal(store.readRows('SELECT id,data FROM rewards WHERE deleted=0').length, 0);
  advanceTo('2027-02-28T13:00');
  const next = complete('next', feb);
  assert.equal(next.nextReminderAt, '2027-03-31T14:00');
  assert.ok(next.rewardKey);
});

test('skip rejects one-off, mismatched and completed cycles', t => {
  const { store } = fixture(t, reminderTime('2027-01-31T12:15'));
  const reminder = '2027-01-31T14:00';
  const action = (type, nodeId, expectedReminderAt) => applyInteraction(store, { type,
    id: type + nodeId + expectedReminderAt, payload: { nodeId, expectedReminderAt } });
  for (const id of ['one', 'daily']) store.apply([{ entity: 'nodes', id, expectedVersion: 0,
    data: { id, title: id, type: 'Task', status: 'waiting', visible: true,
      user: { waiting: true, waitingReminder: reminder, ...(id === 'daily' && { waitingReminderRepeatDays: 1 }) } } }]);
  assert.throws(() => action('SG_SKIP_WAITING_REMINDER', 'one', reminder), /not_recurring_reminder/);
  assert.throws(() => action('SG_SKIP_WAITING_REMINDER', 'daily', '2027-01-31T13:00'), /reminder_changed/);
  assert.equal(action('SG_COMPLETE_WAITING_REMINDER', 'daily', reminder).nextReminderAt, '2027-02-01T14:00');
  assert.throws(() => action('SG_SKIP_WAITING_REMINDER', 'daily', reminder), /reminder_changed/);
});
