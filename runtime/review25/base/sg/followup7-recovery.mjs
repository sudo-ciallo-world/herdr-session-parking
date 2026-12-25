export const FOLLOWUP7_RETRY = 'ai:followup7-retry';

export function requeueFollowup7(store, log) {
  if (store.row('meta', FOLLOWUP7_RETRY)?.data) return null;
  const reports = log.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const failureWrite = store.db.prepare(`SELECT c.id,c.after_json FROM receipts r
    JOIN changes c ON c.seq=r.seq+1 AND c.entity='meta' WHERE r.id=?`);
  const selected = new Map();
  for (const [i, error] of reports.entries()) {
    if (error?.event !== 'service-error') continue;
    const sol = error.purpose === 'reorganization' && error.workflow === 'reorganization' &&
      error.name === 'TypeError' && error.message === "Cannot read properties of undefined (reading 'map')";
    const flash = error.purpose === 'priority' && error.workflow === 'priority' &&
      error.message?.startsWith('优先级评审输入包含非活动 Task：');
    if (!sol && !flash) continue;
    const usage = reports[i - 1];
    if (usage?.event !== 'ai-usage' || usage.outcome !== 'error' || usage.status !== null ||
        usage.purpose !== error.purpose || usage.model !== error.model || typeof usage.callId !== 'string') continue;
    // The old worker wrote each local failure immediately after its usage receipt.
    const entry = failureWrite.get('usage:' + usage.callId);
    const prefix = `rest:${error.model}:`;
    if (!entry || (sol ? !entry.id.startsWith(prefix) : entry.id !== prefix + 'global')) continue;
    const saved = JSON.parse(entry.after_json), current = store.row('meta', entry.id);
    if (current?.version !== saved.version || !current.data?.consecutive ||
        current.data.lastStatus !== null || current.data.reason) continue;
    selected.set(entry.id, { version: saved.version, taskId: sol ? entry.id.slice(prefix.length) : null });
  }
  const taskIds = [], ops = [];
  let priority = false;
  for (const [id, { version, taskId }] of selected) {
    ops.push({ entity: 'meta', id, expectedVersion: version, data: null });
    if (taskId && store.row('nodes', taskId)?.data) taskIds.push(taskId);
    if (!taskId) priority = true;
  }
  if (priority) {
    const prior = store.row('meta', 'ai:priority');
    ops.push({ entity: 'meta', id: 'ai:priority', expectedVersion: prior?.version ?? 0,
      data: { ...prior?.data, at: 0 } });
  }
  ops.push({ entity: 'meta', id: FOLLOWUP7_RETRY, expectedVersion: 0, data: { taskIds, priority } });
  store.apply(ops);
  return { reset: selected.size, reorganize: taskIds.length, priority };
}
