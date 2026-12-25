import { FOLLOWUP7_RETRY } from './followup7-recovery.mjs';

export const FU2C_RECOVERY = 'ai:fu2c-recovery';
const INCIDENT = '2026-11-20T03:13:00.000Z';
const MODEL = 'Sol 6.2', PREFIX = `rest:${MODEL}:`;

export function requeueFu2c(store, log) {
  if (store.row('meta', FU2C_RECOVERY)?.data) return null;
  const usages = new Map(), failures = [];
  for (const line of log.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.model !== MODEL || typeof event.callId !== 'string') continue;
    if (event.event === 'ai-usage' && event.at >= INCIDENT && event.outcome === 'error' &&
        ['reorganization', 'global_brief'].includes(event.workflow)) usages.set(event.callId, event);
    if (event.event === 'service-error' && event.code === 'MODEL_RESPONSE_INVALID' &&
        event.message === 'Missing Responses completion') failures.push(event);
  }
  // Every legacy failure wrote its rest record immediately after its usage receipt.
  const failureWrite = store.db.prepare(`SELECT c.id,c.after_json FROM receipts r
    JOIN changes c ON c.seq=r.seq+1 AND c.entity='meta' WHERE r.id=?`);
  const cleared = new Map(), taskIds = new Set();
  for (const event of failures) {
    const usage = usages.get(event.callId);
    if (!usage || usage.workflow !== event.workflow || usage.purpose !== event.purpose) continue;
    const entry = failureWrite.get('usage:' + event.callId);
    if (!entry?.id.startsWith(PREFIX)) continue;
    const key = entry.id.slice(PREFIX.length);
    if (usage.workflow === 'global_brief' ? key !== 'global_brief' : key === 'global_brief' || key === 'global_order') continue;
    const saved = JSON.parse(entry.after_json), current = store.row('meta', entry.id);
    if (current?.version !== saved.version || !current.data?.consecutive ||
        current.data.reason || (current.data.lastStatus ?? null) !== (usage.status ?? null)) continue;
    cleared.set(entry.id, { entity: 'meta', id: entry.id, data: null, expectedVersion: saved.version });
    if (key !== 'global_brief') {
      const task = store.row('nodes', key)?.data;
      if (task && task.visible !== false && ['unfinished', 'waiting'].includes(task.status ?? 'unfinished')) taskIds.add(key);
    }
  }
  const queue = store.row('meta', FOLLOWUP7_RETRY);
  const result = { reset: cleared.size, reorganize: taskIds.size, brief: cleared.has(PREFIX + 'global_brief') };
  const ops = [...cleared.values()];
  if (taskIds.size) ops.push({ entity: 'meta', id: FOLLOWUP7_RETRY, expectedVersion: queue?.version ?? 0,
    data: { priority: false, ...queue?.data, taskIds: [...new Set([...(queue?.data?.taskIds ?? []), ...taskIds])] } });
  ops.push({ entity: 'meta', id: FU2C_RECOVERY, expectedVersion: 0, data: result });
  store.apply(ops);
  return result;
}
