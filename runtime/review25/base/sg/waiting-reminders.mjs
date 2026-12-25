import { nodeState } from './groups.mjs';
import { taskPriority, waitingSource } from './sidebar-info.mjs';

export const REMINDER_PREFIX = 'reminder:';
export const REMINDER_LEAD_MS = 2 * 3_600_000;
const DEFAULT_WAITING_HOUR = 14;
const LOCAL_REMINDER = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
export const MAX_REMINDER_DELAY = 24 * 86_400_000;
export const MAX_REPEAT_DAYS = 3650;
// 2026-11-27: each waiting task may set how long before the due time it reminds (minutes).
export const MAX_LEAD_MINUTES = 30 * 1440;
export function leadMinutesOf(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_LEAD_MINUTES ? value : null;
}
export const leadMsOf = user => { const m = leadMinutesOf(user?.waitingReminderLeadMinutes); return m === null ? REMINDER_LEAD_MS : m * 60_000; };
export const isReminderChange = row => row.entity === 'meta' && row.id.startsWith(REMINDER_PREFIX);

export function repeatDaysOf(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_REPEAT_DAYS ? value : null;
}
export function repeatMonthsOf(value) {
  return Number.isInteger(value) && value >= 1 && value <= 1200 ? value : null;
}
export function repeatAnchorDayOf(value) {
  return Number.isInteger(value) && value >= 1 && value <= 31 ? value : null;
}

function reminderParts(value) {
  const m = typeof value === 'string' && LOCAL_REMINDER.exec(value);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? DEFAULT_WAITING_HOUR), Number(m[5] ?? 0)] : null;
}

export function reminderTime(value) {
  const parts = reminderParts(value);
  if (!parts) return null;
  const [y, month, d, h, min] = parts;
  const date = new Date(y, month - 1, d, h, min);
  return y >= 1000 && date.getFullYear() === y && date.getMonth() === month - 1 &&
    date.getDate() === d && date.getHours() === h && date.getMinutes() === min ? date.getTime() : null;
}

export function nextReminderAt(currentReminder, repeatDays, nowMs, repeatMonths = null, anchorDay = null) {
  const days = repeatDaysOf(repeatDays);
  const months = repeatMonthsOf(repeatMonths);
  if ((!days && !months) || reminderTime(currentReminder) === null) return null;
  const [y, month, d, h, min] = reminderParts(currentReminder);
  const now = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  const format = dt => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  if (months) {
    const anchor = repeatAnchorDayOf(anchorDay) || d;
    const elapsed = (now.getFullYear() - y) * 12 + now.getMonth() - (month - 1);
    let periods = Math.max(1, Math.floor(elapsed / months));
    const makeTarget = () => {
      const base = new Date(y, month - 1 + periods * months, 1);
      const last = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
      return new Date(base.getFullYear(), base.getMonth(), Math.min(anchor, last), h, min);
    };
    let target = makeTarget();
    if (target.getTime() <= nowMs) { periods++; target = makeTarget(); }
    return reminderTime(format(target)) !== null ? format(target) : null;
  }
  const dueStart = Date.UTC(y, month - 1, d);
  const todayStart = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const elapsedDays = Math.floor((todayStart - dueStart) / 86_400_000);
  let periods = Math.max(1, Math.floor(elapsedDays / days));
  let target = new Date(y, month - 1, d + periods * days, h, min);
  if (target.getTime() <= nowMs) target = new Date(y, month - 1, d + ++periods * days, h, min);
  if (target.getHours() !== h || target.getMinutes() !== min) {
    target = new Date(y, month - 1, d + periods * days, h < 23 ? h + 1 : 9, 0);
  }
  const formatted = format(target);
  return reminderTime(formatted) !== null ? formatted : null;
}

function nextCycleTrigger(value) {
  if (!value?.repeatDays && !value?.repeatMonths) return null;
  const next = nextReminderAt(value.reminderAt, value.repeatDays, value.reminderDueAt,
    value.repeatMonths, value.repeatAnchorDay);
  const at = reminderTime(next);
  return at === null ? null : at - (value.leadMs ?? REMINDER_LEAD_MS);
}

function currentCycleAt(value, now) {
  const following = nextReminderAt(value.reminderAt, value.repeatDays, now + (value.leadMs ?? REMINDER_LEAD_MS),
    value.repeatMonths, value.repeatAnchorDay);
  if (!following) return null;
  const date = new Date(reminderTime(following));
  const [hour, minute] = [date.getHours(), date.getMinutes()];
  if (value.repeatMonths) {
    const first = new Date(date.getFullYear(), date.getMonth() - value.repeatMonths, 1);
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    date.setFullYear(first.getFullYear(), first.getMonth(), Math.min(value.repeatAnchorDay || date.getDate(), last));
    date.setHours(hour, minute, 0, 0);
  } else {
    date.setDate(date.getDate() - value.repeatDays);
  }
  const pad = n => String(n).padStart(2, '0');
  const result = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return reminderTime(result) > value.reminderDueAt ? result : null;
}

function advanceCycle(nodeId, row, value, now) {
  const reminder = currentCycleAt(value, now);
  return reminder && { entity: 'nodes', id: nodeId, expectedVersion: row.version,
    data: { ...row.data, user: { ...row.data.user, waitingReminder: reminder }, updatedAt: now } };
}

function candidate(nodeId, row) {
  const d = row?.data, u = d?.user;
  if (d?.status !== 'waiting' || d.visible === false || nodeState(d) === 'frozen' ||
      u?.deleted || u?.mergedInto || d.auto?.mergedInto || d.auto?.replaced) return null;
  const reminderAt = u?.waitingReminder, reminderDueAt = reminderTime(reminderAt);
  const repeatDays = repeatDaysOf(u?.waitingReminderRepeatDays);
  const repeatMonths = repeatMonthsOf(u?.waitingReminderRepeatMonths);
  const repeatAnchorDay = repeatAnchorDayOf(u?.waitingReminderRepeatAnchorDay);
  const leadMs = leadMsOf(u);
  return reminderDueAt === null ? null : { nodeId, version: row.version, reminderAt, reminderDueAt, leadMs,
    reminderTriggerAt: reminderDueAt - leadMs,
    ...(repeatDays ? { repeatDays } : {}), ...(repeatMonths ? { repeatMonths, repeatAnchorDay } : {}) };
}

export function sidebarReminder(row) {
  // The existing sidebar filters agent rows by the agent's state. Here the agent is a link, not the reason for attention.
  return row && (row.sourceKind === 'agent' ? { ...row, sourceKind: 'reminder', reminderSourceKind: 'agent' } : row);
}

export class WaitingReminders {
  constructor(store, { setTimer = setTimeout, clearTimer = clearTimeout, onError = console.error } = {}) {
    this.store = store;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onError = onError;
    this.future = new Map();
    this.timer = null;
    this.wakeAt = null;
    this.closed = false;
    this.markers = store.db.prepare(`SELECT id, version, data FROM meta
      WHERE deleted=0 AND id>='reminder:' AND id<'reminder;'`);
  }
  start() {
    const now = this.store.clock(), pending = new Map(), advances = new Map();
    this.future.clear();
    for (const row of this.store.readRows(`SELECT id,version,data FROM nodes
      WHERE deleted=0 AND visible=1 AND status='waiting' AND json_type(data,'$.user.waitingReminder')='text'`)) {
      const value = candidate(row.id, row);
      if (!value) continue;
      if (value.reminderTriggerAt > now) this.future.set(row.id, value.reminderTriggerAt);
      else {
        const next = nextCycleTrigger(value);
        const advance = next !== null && next <= now && advanceCycle(row.id, row, value, now);
        if (advance) advances.set(row.id, advance);
        else pending.set(row.id, value);
        if (next !== null) this.future.set(row.id, Math.max(now, next));
      }
    }
    for (const { id } of this.markers.all()) {
      const nodeId = id.slice(REMINDER_PREFIX.length);
      if (!pending.has(nodeId) && !advances.has(nodeId)) pending.set(nodeId, null);
    }
    this.publish(pending, [...advances.values()]);
    this.schedule();
  }
  markerOp(nodeId, value) {
    const id = REMINDER_PREFIX + nodeId, before = this.store.row('meta', id);
    return JSON.stringify(before?.data ?? null) === JSON.stringify(value) ? null :
      { entity: 'meta', id, expectedVersion: before?.version ?? 0, data: value };
  }
  publish(entries, ops = []) {
    for (const [nodeId, value] of entries) {
      const op = this.markerOp(nodeId, value);
      if (op) ops.push(op);
    }
    if (ops.length) this.store.apply(ops, { atomic: true, deriveAcceptance: false });
  }
  // Called inside the node transaction. Removal and already-due edits share its commit and cursor.
  derive(rows, write, now) {
    const updated = new Map();
    for (const row of rows) {
      if (row.entity !== 'nodes' || (!this.future.has(row.id) &&
          !row.after_json.includes('"waitingReminder":') && !row.before_json?.includes('"waitingReminder":'))) continue;
      updated.set(row.id, candidate(row.id, JSON.parse(row.after_json)));
    }
    for (const [nodeId, value] of updated) {
      const op = this.markerOp(nodeId, value?.reminderTriggerAt <= now ? value : null);
      if (op) write(op, false);
    }
    return updated;
  }
  committed(updated, now) {
    let changed = false;
    for (const [id, value] of updated) {
      const next = value?.reminderTriggerAt > now ? value.reminderTriggerAt : nextCycleTrigger(value);
      if (next !== null && next !== undefined) {
        const at = Math.max(now, next);
        if (this.future.get(id) === at) continue;
        this.future.set(id, at);
        changed = true;
      } else if (this.future.delete(id)) changed = true;
    }
    if (changed) this.schedule();
  }
  schedule(retry = false) {
    if (this.closed) return;
    let next = Infinity;
    for (const at of this.future.values()) if (at < next) next = at;
    const now = this.store.clock();
    const wakeAt = retry ? now + 5000 : Math.min(next, now + MAX_REMINDER_DELAY);
    if (!retry && Number.isFinite(next) && this.wakeAt === wakeAt) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.wakeAt = null;
    if (!Number.isFinite(next)) return;
    this.wakeAt = wakeAt;
    // At most one timeout. Each wake only scans future reminders; 24 days is below Node's timeout limit.
    this.timer = this.setTimer(() => {
      this.timer = this.wakeAt = null;
      const current = this.store.clock(), due = new Map(), advances = [];
      for (const [id, at] of this.future) {
        if (at <= current) {
          const row = this.store.row('nodes', id), value = candidate(id, row);
          const next = nextCycleTrigger(value);
          if (value && next !== null && next <= current) {
            const advance = advanceCycle(id, row, value, current);
            if (advance) advances.push(advance);
          } else if (value?.reminderTriggerAt <= current) due.set(id, value);
        }
      }
      try {
        this.publish(due);
        if (advances.length) {
          const result = this.store.apply(advances, { atomic: true, deriveAcceptance: false });
          if (result.results.some(item => !item.ok)) throw new Error('Recurring reminder update conflicted');
        }
        for (const [id, at] of this.future) if (at <= current) {
          const value = candidate(id, this.store.row('nodes', id));
          const next = nextCycleTrigger(value);
          if (next !== null && next > current) this.future.set(id, next);
          else this.future.delete(id);
        }
        this.schedule();
      } catch (error) {
        this.onError(error);
        this.schedule(true);
      }
    }, Math.max(0, wakeAt - now));
    this.timer?.unref?.();
  }
  project(marker) {
    if (!marker) return null;
    const node = this.store.row('nodes', marker.nodeId);
    const value = candidate(marker.nodeId, node);
    if (!value || value.reminderTriggerAt > this.store.clock()) return null;
    const { sourceKind = null, agent = null, site = null, origin = null, linkId = null, focus } =
      waitingSource(this.store, value.nodeId, node.data);
    const title = node.data.title || '未命名任务';
    const { priority, urgent } = taskPriority(this.store, value.nodeId);
    const card = { title, agent, site, priority, urgent, origin, linkKind: linkId ? sourceKind : null };
    return { ...value, ...card, kind: 'reminder', section: 'attention', status: 'desktop_task',
      conversationId: REMINDER_PREFIX + value.nodeId, sourceKind, linkId, ...(focus && { focus }),
      createdAt: Number.isFinite(node.data.source?.createdAt) ? node.data.source.createdAt : null,
      completedAt: value.reminderDueAt, card };
  }
  pending() {
    return this.markers.all().map(row => this.project(JSON.parse(row.data))).filter(Boolean)
      .sort((a, b) => a.reminderDueAt - b.reminderDueAt || a.nodeId.localeCompare(b.nodeId));
  }
  close() {
    this.closed = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.wakeAt = null;
  }
}
