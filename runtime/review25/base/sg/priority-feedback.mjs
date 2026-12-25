const PREFIX = 'priority-feedback:';
const HEADER = '用户对过去排序变化的判断，按这些修正你的排序习惯';
const rows = store => store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0
  AND id>='priority-feedback:' AND id<'priority-feedback;'
  ORDER BY json_extract(data,'$.savedAt') DESC, version DESC, id DESC`);
const problem = (status, message) => Object.assign(Error(message), { status });
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));

export function feedbackOperations(store, { changeId, taskId, text }, at) {
  if (typeof taskId !== 'string' || !taskId || taskId.length > 2048 ||
      typeof changeId !== 'string' || changeId.match(/^(?:review|move):\d+:(.+)$/s)?.[1] !== taskId ||
      PREFIX.length + changeId.length > 2048 || changeId.includes('\0') ||
      typeof text !== 'string' || [...text].length > 500) {
    throw problem(422, '排序变化或反馈格式不正确，反馈最多 500 字');
  }
  const id = PREFIX + changeId;
  const before = store.row('meta', id);
  if (before?.data && before.data.taskId !== taskId) throw problem(409, '反馈对应的任务已变化，请刷新');
  const operation = (id, version, data) => ({ entity: 'meta', id, expectedVersion: version, data });
  if (!text.trim()) return before?.data ? [operation(id, before.version, null)] : [];
  const changes = store.row('meta', 'graph:priority')?.data?.value?.changes ?? [];
  const change = before?.data?.change ?? changes.find(item => item.id === changeId && item.taskId === taskId);
  if (!change) throw problem(409, '这条排序变化已更新，请刷新后再反馈');
  if (before?.data?.text === text) return [];
  const snapshot = pick(change, ['title', 'from', 'to', 'fromTier', 'toTier', 'fromParent', 'toParent', 'kind', 'reason', 'capturedAt']);
  return [operation(id, before?.version ?? 0, { changeId, taskId, text, change: snapshot, savedAt: at }),
    ...rows(store).filter(row => row.id !== id).slice(299).map(({ id, version }) => operation(id, version, null))];
}

export function attachFeedback(store, priority) {
  if (!Array.isArray(priority?.changes) || !priority.changes.some(change => change.id)) return priority;
  return { ...priority, changes: priority.changes.map(change => {
    const feedback = change.id && store.row('meta', PREFIX + change.id)?.data;
    return feedback?.taskId === change.taskId && feedback?.text ? { ...change, feedback: feedback.text } : change;
  }) };
}

export function feedbackPrompt(store) {
  let result = '';
  for (const { data } of rows(store).filter(({ data }) => data.change?.kind !== 'move').slice(0, 30)) {
    const { title, reason, ...snapshot } = data.change;
    const line = '\n' + JSON.stringify({ ...snapshot, title: title?.slice(0, 250), reason: reason?.slice(0, 350), text: data.text });
    const next = (result || HEADER) + line;
    if (next.length > 4000) break;
    result = next;
  }
  return result;
}

export function graphFeedback(store) {
  const sort = [], move = [];
  for (const { data } of rows(store)) {
    const target = data.change?.kind === 'move' ? move : sort;
    if (target.length >= 30) continue;
    const { title, fromParent, toParent, fromTier, toTier, from, to } = data.change ?? {};
    target.push([title?.slice(0, 42),
      fromParent ? [fromParent.title?.slice(0, 22), fromParent.tier] : from ?? fromTier,
      toParent ? [toParent.title?.slice(0, 22), toParent.tier] : to ?? toTier, data.text?.slice(0, 120)]);
    if (sort.length === 30 && move.length === 30) break;
  }
  return { feedback_fields: ['卡片','从哪','到哪','用户建议'], sort_feedback: sort, move_feedback: move };
}

// tiersBefore/tiersAfter：换算过的档（任务下面跟任务、主题大类里跟大类）。AI 在大类里调高调低一张不算变化。
export function movementChanges({ before, after, ids, old, current, reasons, now, tiersBefore = null, tiersAfter = null }) {
  const revision = (Number(before.moveRevision) || 0) + 1;
  const changes = [];
  let suppressed = 0;
  const tier = (node, priority) => (priority === before ? tiersBefore : tiersAfter)?.get(node?.id) ?? node?.user?.priority ??
    (Object.hasOwn(priority.items ?? {}, node?.id) ? priority.items[node.id]?.importanceTier ?? null : null);
  const parent = (id, get, priority) => {
    const d = get(id);
    return { id: id ?? null, title: String(d?.user?.title ?? d?.title ?? '').slice(0, 250),
      tier: tier(d, priority) };
  };
  const belongsToHigh = (id, get, priority) => {
    const seen = new Set();
    for (; id && !seen.has(id); id = get(id)?.parentId) {
      seen.add(id);
      const node = get(id);
      if (['Task','Project'].includes(node?.type) && ['extreme', 'high'].includes(tier(node, priority))) return true;
    }
    return false;
  };
  for (const taskId of ids) {
    const a = old(taskId), b = current(taskId);
    if (!a || !b) continue;
    const fromTier = tier(a, before), toTier = tier(b, after);
    const moved = (a.parentId ?? null) !== (b.parentId ?? null);
    const crossed = ['extreme', 'high'].includes(fromTier) !== ['extreme', 'high'].includes(toTier);
    const crossedParent = moved &&
      belongsToHigh(a.parentId, old, before) !== belongsToHigh(b.parentId, current, after);
    if (!crossed && !crossedParent) { suppressed += +moved; continue; }
    changes.push({ id: `move:${revision}:${taskId}`, kind: 'move', taskId,
      title: String(b.user?.title ?? b.title ?? '').slice(0, 250),
      fromParent: parent(a.parentId, old, before), toParent: parent(b.parentId, current, after),
      fromTier, toTier, reason: reasons.get(taskId) || (moved ? '整理时调整了任务归属' : '整理时调整了优先级'),
      capturedAt: now });
  }
  return { changes, revision: changes.length ? revision : before.moveRevision ?? 0, suppressed };
}

export function preserveMoves(previous, next) {
  return { ...next, moveRevision: previous?.moveRevision ?? 0,
    changes: [...(previous?.changes ?? []).filter(change => change.kind === 'move'), ...(next?.changes ?? [])].slice(0, 120) };
}
