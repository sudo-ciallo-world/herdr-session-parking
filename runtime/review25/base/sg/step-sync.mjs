import { createHash } from 'node:crypto';
import { overlayCard, overlayCreatedAt } from './store.mjs';
import { isPhantomHerdr } from './interaction.mjs';
import { childParent } from './herdr-child.mjs';
import { reminderTime, leadMsOf } from './waiting-reminders.mjs';
import { WEB_CAPTURE_KEY } from './web-capture-health.mjs';

function retainedReminders(store) {
  const now = store.clock(), seen = new Set(), result = [];
  const rows = store.db.prepare(`SELECT id, before_json, after_json FROM changes INDEXED BY changes_time
    WHERE entity='nodes' AND at>=? AND id IN (SELECT id FROM nodes INDEXED BY nodes_visible WHERE deleted=0 AND status='completed')
    ORDER BY seq DESC`).all(now - 3 * 3600e3);   // 现在没完成的卡后面一定会被筛掉，不必先读出整张卡
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const before = row.before_json && JSON.parse(row.before_json)?.data;
    const after = row.after_json && JSON.parse(row.after_json);
    const date = before?.user?.waitingReminder, due = reminderTime(date);
    if (before?.status !== 'waiting' || after?.data?.status !== 'completed' ||
        after.data.user?.waitingReminder || due === null ||
        now < due - leadMsOf(before.user) || now >= due + 3600e3 ||
        store.row('nodes', row.id)?.version !== after.version) continue;
    result.push({ id: `retained:${row.id}`, nodeId: row.id, title: before.title || '未命名任务',
      state: 'retained', revision: 'retained', kind: 'reminder', reminderAt: date, reminderDueAt: due });
  }
  return result;
}

export function writeSteps(store, payload) {
  const { nodeId, sourceVersion, steps, state } = payload ?? {};
  if (typeof nodeId !== 'string' || !nodeId || !Number.isSafeInteger(sourceVersion) ||
      sourceVersion < 0 || !Array.isArray(steps) || steps.length > 200 || !['planning','ready','error'].includes(state)) {
    return { ok: false, reason: 'invalid_steps' };
  }
  const current = store.row('steps', nodeId);
  if (!store.row('nodes', nodeId)?.data) return { ok: false, reason: 'node_not_found' };
  if (current?.data?.sourceVersion > sourceVersion ||
      (current?.data?.sourceVersion === sourceVersion && current.data.state === 'ready' && state !== 'ready'))
    return { ok: false, reason: 'stale_steps' };
  const values = steps.map((row, index) => ({
    id: typeof row?.id === 'string' ? row.id : String(index),
    title: String(row?.action ?? row?.title ?? '').slice(0, 900),
    question: String(row?.question ?? '').slice(0, 900),
    completed: row?.completed === true, minutes: Math.max(0, Math.min(180, Number(row?.minutes) || 0)),
  }));
  const proposed = { nodeId, sourceVersion, state, steps: state === 'ready' ? values : current?.data?.steps ?? values,
    updatedAt: store.clock() };
  if (JSON.stringify({ ...current?.data, updatedAt: undefined }) ===
      JSON.stringify({ ...proposed, updatedAt: undefined })) return { ok: true, unchanged: true };
  const body = JSON.stringify(proposed), hash = createHash('sha256').update(body).digest('hex');
  const { results } = store.apply([{ entity: 'steps', id: nodeId,
    expectedVersion: current?.version ?? 0, data: proposed }], { receipt: { id: 'steps:' + hash, hash } });
  return { ok: results[0]?.ok === true };
}

export function closedReceipt(id, data, fallbackAt = 0) {
  return { id, source: data.source, agent: data.agent || '', sessionId: data.sessionId || '',
    title: data.title || '', url: data.url || '', closedAt: data.closedAt || fallbackAt, state: data.state,
    nodeId: data.nodeId, tier: data.completionTier };
}

// Every "do this first" line, with whether the earlier task is still open. FocusFlow blocks on it.
export function dependencyRows(store) {
  return store.readRows(`SELECT id,version,data FROM edges WHERE deleted=0
    AND json_extract(data,'$.type')='depends_on' ORDER BY id`).map(({ id, data }) => {
    const node = store.row('nodes', data.from)?.data, first = store.row('nodes', data.to)?.data;
    const gone = card => !card || card.user?.deleted || card.user?.mergedInto || card.auto?.mergedInto;
    return { id, from: data.from, to: data.to, title: first?.title || '', summary: String(first?.summary || '').slice(0, 400),
      waiting: first?.status === 'waiting', open: !gone(node) && !gone(first) && first.status !== 'completed' };
  });
}

export function overlayView(store, { omitSessions = false } = {}) {
  const { seq, pending, waiting } = store.sidebar(false);
  const id = (store.row('meta', 'ui:desktop-focus')?.data ?? store.row('meta', 'ui:focus')?.data)?.nodeId;
  const focus = id ? store.row('nodes', id)?.data : null;
  const steps = id ? store.row('steps', id)?.data : null;
  const sessions = store.readRows(`SELECT id,version,data FROM sessions INDEXED BY sessions_live WHERE deleted=0
    AND state IN ('open','working','idle','blocked','done','dormant')
    ${omitSessions ? "AND json_extract(data,'$.inbox')=1 ORDER BY id LIMIT 100" : ''}`)
    .map(({ id, data }) => ({ id, nodeId: data.nodeId, title: data.title, state: data.state,
      source: data.source, url: data.url, inbox: data.inbox,
      agent: data.agent || '', paneId: data.paneId || '', sessionId: data.sessionId || '',
      terminalId: data.terminalId || '', open: data.open, dormant: data.dormant }));
  const projects = Object.fromEntries(
    store.readRows(`SELECT id,data FROM nodes WHERE deleted=0 AND json_extract(data,'$.type')='Project'`)
      .map(({ id, data }) => [id, { title: data.title || '', parentId: data.parentId || null }])
  );
  const inbox = [...sessions.filter(row => row.inbox),
    ...store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id>='inbox:' AND id<'inbox;'
      AND json_extract(data,'$.removed') IS NOT 1 LIMIT 100`)
      .map(({ id, data }) => ({ id, title: data.title, state: 'captured' }))].slice(0, 100);
  // 2026-11-21: accepted-and-closed receipts for FocusFlow's 0/3 counter (closed web/agent sessions
  // and sleeping Herdr agents). Before SG Core these came from the old extension background.
  // Sessions closed before closedAt existed fall back to their last change time (a closed session no
  // longer changes), so closures made just before this rule shipped still count.
  const since = store.clock() - 48 * 3600e3;
  const closed = store.readRows(`SELECT s.id, s.version, s.data, c.last AS last FROM sessions s
    JOIN (SELECT id, max(at) AS last FROM changes INDEXED BY changes_sessions WHERE entity='sessions' AND at >= ? GROUP BY id) c ON c.id = s.id
    WHERE s.deleted=0 AND (s.state='closed' OR (s.source='herdr' AND s.state='dormant'))
    ORDER BY c.last DESC LIMIT 200`, since)
    // 2026-11-21: a Herdr session id that never captured a message is a pane swapping ids
    // (startup placeholder, resume, /clear), not a finished agent, so it is no receipt.
    .filter(({ id, data }) => !childParent(data) &&
      !isPhantomHerdr(data, store.row('nodes', data.nodeId || `session:${id}`)?.data))
    .map(({ id, data }) => closedReceipt(id, data, data.closedAt ? 0 : store.db.prepare(
      `SELECT max(at) AS at FROM changes WHERE entity='sessions' AND id=?`).get(id)?.at))
    .filter(row => row.closedAt >= since);
  return { seq, closed, webCaptureWarning: store.row('meta', WEB_CAPTURE_KEY)?.data?.text || '',
    retainedReminders: retainedReminders(store), dependencies: dependencyRows(store), desktopFocus: !!store.row('meta', 'ui:desktop-focus')?.data,
    focus: focus ? { id, title: focus.title, steps: steps?.steps ?? [], planState: steps?.state ?? 'idle',
    planUpdatedAt: steps?.updatedAt ?? 0 } : null,
    pending: [...store.reminderRows(), ...pending.map(row => ({ ...row, createdAt: overlayCreatedAt(store, row), card: overlayCard(store, row) }))],
    waiting: waiting.map(({ id, version, data }) => ({
      id, version, title: data.title, summary: String(data.summary || '').slice(0, 400),
      state: data.status, priority: data.user?.priority || '',
      waitingAt: data.user?.waitingAt ?? data.updatedAt ?? 0,
      reminderAt: data.user?.waitingReminder ?? null,
      repeatDays: data.user?.waitingReminderRepeatDays ?? null,
      repeatMonths: data.user?.waitingReminderRepeatMonths ?? null,
      repeatAnchorDay: data.user?.waitingReminderRepeatAnchorDay ?? null,
    })), inbox, sessions, projects };
}
