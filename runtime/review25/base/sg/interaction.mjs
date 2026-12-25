import { randomUUID } from 'node:crypto';
import { digestOf } from './migration.mjs';
import { coldKey, readCold } from './watchdog.mjs';
import { assertDesktopTaskReview } from './.candidate-extension/desktop-task-queue.js';
import { consoleConflict, consoleTasks, manualWaitScope } from './console-tasks.mjs';
import { replyDetails } from './sidebar-info.mjs';
import { feedbackOperations } from './priority-feedback.mjs';
import { EXTREME, canEditExtreme, desktopPriority, isExtreme, priorityError } from './desktop-priority.mjs';
import { completeCard, hiddenCard, protectedFromAutoAcceptance, reopenCard } from './acceptance.mjs';
import { childParent } from './herdr-child.mjs';
import { webCloseProof } from './web-close-proof.mjs';
import { nextReminderAt, reminderTime, repeatDaysOf, repeatMonthsOf, repeatAnchorDayOf, leadMinutesOf } from './waiting-reminders.mjs';

const problem = (status, code) => Object.assign(new Error(code), { status });
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const operation = (entity, id, row, data) => ({ entity, id, expectedVersion: row?.version ?? 0, data });
const userFields = new Set(['title','summary','status','type','waiting','priority','estimateMinutes','complexity','keep',
  'waitingReason','waitingReminder','waitingReminderLeadMinutes','waitingReminderRepeatDays','waitingReminderRepeatMonths','waitingReminderRepeatAnchorDay','frozen','size','position','color','collapsed','blockedReason','executionRoute',
  'goalChannel','estimatedMinutesP50','estimatedMinutesP80','locked']);
const put = (store, ops, entity, id, data) => {
  const row = store.row(entity, id);
  ops.push(operation(entity, id, row, data));
};

function parentCheck(store, id, parent) {
  const seen = new Set([id]);
  while (parent) {
    const row = store.row('nodes', parent);
    if (!row?.data || seen.has(parent)) throw problem(422, 'invalid_parent');
    seen.add(parent);
    parent = row.data.parentId;
  }
}

const canHaveDependency = type => type === 'Task' || type === 'Project';
const dependEdges = (store, id) => store.readRows(`SELECT id,version,data FROM edges WHERE source=? AND deleted=0
  AND json_extract(data,'$.type')='depends_on' ORDER BY id`, id);

function dependencyChange(store, ops, card, id, targets, at) {
  if (!Array.isArray(targets) || targets.length > 200 || (targets.length && !canHaveDependency(card.type)))
    throw problem(422, '前置任务列表无效');
  const next = new Set(targets), before = dependEdges(store, id), keep = new Set(before.map(row => row.data.to));
  const ancestor = (from, to) => {
    const seen = new Set();
    let parent = from;
    while (parent && !seen.has(parent)) {
      if (parent === to) return true;
      seen.add(parent); parent = store.row('nodes', parent)?.data?.parentId;
    }
    return false;
  };
  const reaches = store.db.prepare(`WITH RECURSIVE walk(id) AS (
    VALUES(?) UNION SELECT target FROM edges JOIN walk ON edges.source=walk.id WHERE edges.deleted=0
    AND json_extract(edges.data,'$.type')='depends_on') SELECT 1 FROM walk WHERE id=? LIMIT 1`);
  for (const to of next) {
    if (typeof to !== 'string' || !to) throw problem(422, '前置任务不存在');
    if (keep.has(to)) continue;
    const other = store.row('nodes', to)?.data;
    if (!canHaveDependency(other?.type) || other.user?.deleted || other.user?.mergedInto || other.auto?.mergedInto ||
        ancestor(id, to) || ancestor(to, id) || reaches.get(to, id)) throw problem(422, '前置任务无效或形成循环');
    const edgeId = 'edge:' + randomUUID();
    ops.push(operation('edges', edgeId, null,
      { id: edgeId, from: id, to, type: 'depends_on', source: { createdAt: at }, auto: {}, user: { locked: true } }));
  }
  for (const edge of before) if (!next.has(edge.data.to)) ops.push(operation('edges', edge.id, edge, null));
}

function checkEditor(store, card, id, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw problem(422, '编辑基线无效');
  const user = card.user ?? {}, auto = card.auto ?? {};
  const current = {
    title: user.title || auto.title || '未命名节点', summary: user.summary || auto.summary || '',
    status: user.status || auto.status || 'normal', type: user.type || card.type, parentId: card.parentId || '',
    priority: isExtreme(card) ? EXTREME : inboxPriority(user.priority), waitingReminder: user.waitingReminder || null, goalChannel: user.goalChannel || '',
    estimatedMinutesP50: Number(user.estimatedMinutesP50) || null, estimatedMinutesP80: Number(user.estimatedMinutesP80) || null,
    locked: Boolean(user.locked),
  };
  const list = input => Array.isArray(input) ? [...new Set(input)].sort() : input;
  const conflicts = Object.entries(expected).filter(([key, value]) => key === 'dependsOn'
    ? JSON.stringify(list(value)) !== JSON.stringify(list(dependEdges(store, id).map(row => row.data.to)))
    : !Object.hasOwn(current, key) || JSON.stringify(value) !== JSON.stringify(current[key]));
  if (conflicts.length) throw problem(409, `同一字段已在其他页面更改：${conflicts.map(([key]) => key).join('、')}。草稿已保留`);
}

function drop(store, ops, card, id, payload) {
  const target = payload.targetId ? store.row('nodes', payload.targetId)?.data : null;
  if (payload.targetId && (!target || id === payload.targetId)) throw problem(422, 'invalid_target');
  const parentId = target ? payload.position === 'inside' ? payload.targetId : target.parentId ?? null : payload.parentId || null;
  parentCheck(store, id, parentId);
  const siblings = store.readRows(`SELECT id,version,data FROM nodes WHERE deleted=0 AND visible=1 AND parent IS ?
    AND id<>? ORDER BY json_extract(data,'$.displayOrder'),id`, parentId, id);
  const where = target && payload.position !== 'inside' ? siblings.findIndex(row => row.id === payload.targetId) : -1;
  const position = where < 0 ? Math.min(siblings.length, Math.max(0, payload.index ?? siblings.length)) :
    where + Number(payload.position === 'after');
  siblings.splice(position, 0, { id, ...card });
  for (const [displayOrder, sibling] of siblings.entries()) {
    if (sibling.id !== id && sibling.data.user?.order === displayOrder) continue;
    const user = { ...sibling.data.user, order: displayOrder, lockedFields: { ...sibling.data.user?.lockedFields, order: true } };
    if (sibling.id === id) { user.parentId = parentId; user.lockedFields.parentId = true; }
    ops.push(operation('nodes', sibling.id, sibling, { ...sibling.data,
      parentId: sibling.id === id ? parentId : sibling.data.parentId, displayOrder, user }));
  }
}

// 2026-12-23: the editor's 「合并任务」 button. Same promise as the old extension worker: the target keeps its
// own title, summary, status, priority and reminder; children, sources, lines and sessions move to it.
function mergeCards(store, ops, card, sourceId, targetId, at) {
  const target = targetId && store.row('nodes', targetId);
  if (!card?.data || !target?.data || sourceId === targetId || hiddenCard(card.data) || hiddenCard(target.data) ||
      card.data.status === 'completed' || target.data.status === 'completed') throw problem(422, '请选择两个不同的未完成节点');
  if (card.data.type !== target.data.type) throw problem(422, '只能合并同类型节点');
  for (const [from, to] of [[card.data, targetId], [target.data, sourceId]]) {
    const seen = new Set();
    for (let parent = from.parentId; parent && !seen.has(parent); parent = store.row('nodes', parent)?.data?.parentId) {
      if (parent === to) throw problem(422, '不能合并存在父子关系的节点');
      seen.add(parent);
    }
  }
  const move = id => id === sourceId ? targetId : id, key = data => [data.type, data.from, data.to].join('\n');
  const kept = new Set(store.readRows('SELECT id,version,data FROM edges WHERE deleted=0 AND (source=? OR target=?)', targetId, targetId)
    .map(row => key(row.data)));
  for (const edge of store.readRows('SELECT id,version,data FROM edges WHERE deleted=0 AND (source=? OR target=?)', sourceId, sourceId)) {
    const next = { ...edge.data, from: move(edge.data.from), to: move(edge.data.to) };
    const drop = next.from === next.to || edge.data.type === 'parent_of' && edge.data.to === sourceId || kept.has(key(next));
    if (!drop) kept.add(key(next));
    ops.push(operation('edges', edge.id, edge, drop ? null : next));
  }
  const after = new Map();
  for (const { data } of store.readRows(`SELECT id,version,data FROM edges WHERE deleted=0 AND json_extract(data,'$.type')='depends_on'`)) {
    const from = move(data.from), to = move(data.to);
    if (from !== to) after.set(from, [...(after.get(from) ?? []), to]);
  }
  const queue = [...(after.get(targetId) ?? [])], reached = new Set();
  while (queue.length) {
    const id = queue.pop();
    if (id === targetId) throw problem(422, '合并后前置任务会形成循环');
    if (!reached.has(id)) { reached.add(id); queue.push(...(after.get(id) ?? [])); }
  }
  for (const child of store.readRows('SELECT id,version,data FROM nodes WHERE deleted=0 AND parent=?', sourceId))
    ops.push(operation('nodes', child.id, child, { ...child.data, parentId: targetId, updatedAt: at,
      user: { ...child.data.user, parentId: targetId, lockedFields: { ...child.data.user?.lockedFields, parentId: true } } }));
  for (const session of store.readRows('SELECT id,version,data FROM sessions WHERE deleted=0 AND node=?', sourceId)) {
    ops.push(operation('sessions', session.id, session, { ...session.data, nodeId: targetId }));
    const reply = store.row('meta', 'reply:' + session.id);
    if (reply?.data?.value) ops.push(operation('meta', 'reply:' + session.id, reply,
      { ...reply.data, value: { ...reply.data.value, nodeId: targetId, title: target.data.title } }));
  }
  const focus = store.row('meta', 'ui:focus');
  if (focus?.data?.nodeId === sourceId) ops.push(operation('meta', 'ui:focus', focus, { ...focus.data, nodeId: targetId }));
  const refs = (id, data) => data.user?.messageRefs ?? store.row('meta', 'refs:' + id)?.data?.refs ?? data.auto?.messageRefs ?? [];
  const messageRefs = [...new Map([...refs(targetId, target.data), ...refs(sourceId, card.data)].map(ref => [JSON.stringify(ref), ref])).values()];
  ops.push(operation('nodes', targetId, target, { ...target.data, updatedAt: at, user: { ...target.data.user, messageRefs,
    references: [...new Set([...(target.data.user?.references ?? []), ...(card.data.user?.references ?? [])])] } }));
  ops.push(operation('nodes', sourceId, card, { ...card.data, visible: false, updatedAt: at,
    user: { ...card.data.user, mergedInto: targetId, mergedAt: at, locked: true } }));
}

function priorityOrder(store, ops, payload) {
  const before = store.row('meta', 'graph:priority')?.data?.value ?? {};
  const known = [...new Set(before.orderedTaskIds ?? [])], eligible = new Set(known);
  const reviewed = new Set([...known, ...(before.excludedTaskIds ?? [])]);
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, store.row('nodes', id));
    return nodes.get(id);
  };
  const visible = id => {
    const data = get(id)?.data;
    return data?.type === 'Task' && data.visible && !data.user?.deleted;
  };
  const release = new Set((Array.isArray(payload.releaseNodeIds) ? payload.releaseNodeIds : [])
    .filter(id => typeof id === 'string' && reviewed.has(id) && visible(id)));
  const pinned = [...new Set(Array.isArray(payload.orderedTaskIds) ? payload.orderedTaskIds : [])]
    .filter(id => typeof id === 'string' && eligible.has(id) && !release.has(id) && visible(id) &&
      before.items?.[id]?.decision !== 'exclude');
  const pins = new Set(pinned);
  let cursor = 0;
  const order = known.map(id => pins.has(id) ? pinned[cursor++] : id);
  const structure = payload.structureDrop;
  if (structure && ['before', 'after'].includes(structure.position) && visible(structure.nodeId) &&
      visible(structure.targetId) && get(structure.nodeId).data.parentId === get(structure.targetId).data.parentId) {
    drop(store, ops, get(structure.nodeId), structure.nodeId, structure);
  }
  const structureSynced = ops.length > 0;
  const edits = new Map(ops.map(op => [op.id, op]));
  const items = { ...before.items };
  const ranks = new Map(order.map((id, index) => [id, index]));
  for (const id of [...release, ...pinned]) {
    const edit = edits.get(id), previous = get(id), value = edit?.data ?? previous.data;
    const rank = release.has(id) ? null : ranks.get(id);
    const data = { ...value, user: { ...value.user, priorityRank: rank } };
    if (edit) edit.data = data;
    else ops.push(operation('nodes', id, previous, data));
    if (items[id]) items[id] = { ...items[id], userRank: rank };
  }
  const priority = { ...before, items, orderedTaskIds: order };
  if (release.size || pinned.length) put(store, ops, 'meta', 'graph:priority', { value: priority });
  return { priority, orderedTaskIds: order, structureSynced, updated: release.size + pinned.length,
    nodeUsers: Object.fromEntries(ops.filter(op => op.entity === 'nodes').map(op => [op.id, op.data.user])) };
}

export function selectSourceSteps(store, nodeId, extract) {
  const node = nodeId && store.row('nodes', nodeId)?.data;
  if (!node?.visible) throw problem(404, '节点不存在');
  if (typeof extract !== 'function') throw problem(503, 'source_steps_not_configured');
  const refs = node.user?.messageRefs ?? store.row('meta', 'refs:' + nodeId)?.data?.refs ?? node.auto?.messageRefs ?? [];
  let selected;
  for (const ref of refs) {
    const msg = store.row('messages', JSON.stringify([ref.conversationId, ref.messageId]))?.data;
    if (!msg || (msg.source?.role ?? msg.role) !== 'assistant') continue;
    if (!selected || msg.position > selected.msg.position) selected = { ref, msg };
  }
  if (!selected) throw problem(422, '此节点没有直接关联的 GPT 回答，请选择对应结论节点');
  const steps = extract(selected.msg.source?.text ?? selected.msg.text);
  if (!steps.length) throw problem(422, '关联原文没有可直接提取的 Markdown 列表');
  if (steps.length > 80) throw problem(422, '关联原文超过 80 项，请先选择更具体的结论');
  return { ok: true, ref: selected.ref, steps };
}

const inboxPriority = value => ['low', 'medium', 'high'].includes(value) ? value : '';
function inboxItem(store, id) {
  const split = store.row('meta', 'inbox:' + id);
  return split?.data ?? store.row('meta', 'ctg:inbox:v1')?.data?.value?.items?.find(item => item.id === id);
}

const TIER_ORDER = ['low', 'medium', 'high'];
// 2026-11-21 user rule: an agent card open 2h+ before it is closed/accepted counts as 中, 24h+ as 大.
// 2026-11-23 user rule: empty /new sessions sitting idle before real work starts do not count toward
// the duration; measure from firstActiveAt (first captured message, first transition into working,
// or first non-placeholder activity) instead of idle openedAt.
// The duration floor only raises the tier; web cards keep their SG priority.
export function agentDurationTier(store, cardId, at, extra = null) {
  const rows = store.readRows(`SELECT id,version,data FROM sessions WHERE node=? AND deleted=0 AND source='herdr'`, cardId);
  if (extra && !rows.some(row => row.id === extra.id)) rows.push(extra);
  let start = Infinity;
  for (const row of rows) {
    if (childParent(row.data)) continue;
    const active = Number(row.data?.firstActiveAt);
    let candidate = Infinity;
    if (Number.isFinite(active)) {
      candidate = active;
    } else {
      const firstActive = store.db.prepare(`SELECT min(at) AS at FROM changes WHERE entity='sessions' AND id=? AND (
        json_extract(after_json,'$.data.state')='working'
        OR json_extract(after_json,'$.data.lastUserId') IS NOT NULL
        OR json_extract(after_json,'$.data.lastAnswerId') IS NOT NULL
        OR COALESCE(json_extract(after_json,'$.data.messageOrdinal'),0)>0
      )`).get(row.id)?.at;
      if (Number.isFinite(firstActive)) {
        candidate = firstActive;
      } else {
        const opened = Number(row.data?.openedAt);
        const first = store.db.prepare(`SELECT min(at) AS at FROM changes WHERE entity='sessions' AND id=?`).get(row.id)?.at;
        candidate = Math.min(Number.isFinite(opened) ? opened : Infinity, Number.isFinite(first) ? first : Infinity);
      }
    }
    if (candidate < start) start = candidate;
  }
  if (!Number.isFinite(start)) return 'low';
  const span = at - start;
  return span >= 24 * 3600e3 ? 'high' : span >= 2 * 3600e3 ? 'medium' : 'low';
}

function completionTier(store, node, floor = 'low') {
  const manual = node?.user?.priority ?? node?.priority;
  const ai = node?.id && store.row('meta', 'graph:priority')?.data?.value?.items?.[node.id]?.aiImportanceTier;
  const base = TIER_ORDER.includes(manual) ? manual : TIER_ORDER.includes(ai) ? ai : 'low';
  return TIER_ORDER.indexOf(floor) > TIER_ORDER.indexOf(base) ? floor : base;
}

// Unit hints are for legacy readers. FocusFlow prices the 60-minute award at
// its savedAt rate, then applies the same session offsets as all task awards.
const tiers = { low: 1, medium: 3, high: 6, extreme: 24 };
const taskAwardId = id => `award:task-complete:${id}`;
const bindingsOf = store => store.row('meta', 'graph:bindings')?.data?.value ?? {};

function boundTask(store, id, session, bindings = bindingsOf(store)) {
  const native = session.sessionId;
  const binding = bindings[id] ?? (native && (bindings[`agent:session:${session.agent}:${native}`] ?? bindings[native]));
  let nodeId = binding?.taskId || session.nodeId;
  const seen = new Set();
  while (nodeId && !seen.has(nodeId)) {
    seen.add(nodeId);
    const node = store.row('nodes', nodeId)?.data;
    if (!node || node.user?.deleted) return null;
    const redirect = node.user?.mergedInto || node.auto?.mergedInto;
    if (redirect) { nodeId = redirect; continue; }
    if (nodeId !== `session:${id}` && ['Task','Project'].includes(node.type)) return nodeId;
    nodeId = node.parentId;
  }
  return null;
}

function legacySessionAward(store, nodeId) {
  return !!store.row('rewards', `award:${nodeId}`)?.data ||
    !!store.row('rewards', 'ctg:reward-records:v1')?.data?.value?.[nodeId] ||
    !!store.row('rewards', 'ctg:saved-rewards:v1')?.data?.value?.some(value => value.nodeId === nodeId);
}

function award(store, ops, node, at, floor = 'low', { sessionId, taskId } = {}) {
  if (childParent(store.row('sessions', node?.source?.conversationId ?? '')?.data) &&
      !store.db.prepare(`SELECT 1 FROM sessions WHERE node=? AND state<>'delegated' AND deleted=0 LIMIT 1`).get(node.id)) return;
  if (!node || node.user?.deleted || node.user?.mergedInto || node.auto?.mergedInto) return;
  if (sessionId) {
    const task = taskId && store.row('nodes', taskId)?.data;
    const completion = taskId && store.row('rewards', taskAwardId(taskId))?.data?.entry;
    if ((task?.status === 'completed' && task.completionSource !== 'session-close') || (completion && !completion.revoked)) return;
  }
  const source = sessionId ? 'session-close' : 'task-complete';
  const id = sessionId ? taskId ? `award:session-close:${sessionId}` : `award:${node.id}` : taskAwardId(node.id);
  const row = store.row('rewards', id);
  if (row?.data || ops.some(op => op.entity === 'rewards' && op.id === id)) return;
  if (sessionId && (store.row('rewards', `award:session-close:${sessionId}`)?.data ||
      legacySessionAward(store, `session:${sessionId}`) || (!taskId && legacySessionAward(store, node.id)))) return;
  // An old award for the task itself already covered it, unless it was generated by a session closure.
  const old = !sessionId && store.row('rewards', `award:${node.id}`)?.data;
  if (!sessionId && !old && legacySessionAward(store, node.id)) return;
  if (old && old.entry?.source !== 'session-close' && !store.db.prepare(`SELECT 1 FROM sessions WHERE node=? AND deleted=0
    AND state IN ('closed','dormant') AND json_extract(data,'$.closedAt')<=? LIMIT 1`).get(node.id, old.issuedAt ?? at)) return;
  const legacyIds = new Set(old ? [node.id] : []);
  if (!sessionId) {
    const bindings = bindingsOf(store);
    const ids = Object.entries(bindings).filter(([, value]) => value?.taskId === node.id).map(([key]) => key);
    const candidates = store.readRows(`WITH RECURSIVE descendants(id) AS (
      SELECT ? UNION SELECT nodes.id FROM nodes JOIN descendants ON nodes.parent=descendants.id WHERE nodes.deleted=0
    ), aliases(id) AS (SELECT value FROM json_each(?))
      SELECT id,version,data FROM sessions WHERE deleted=0 AND state IN ('closed','dormant') AND
      (node IN descendants OR id IN aliases OR json_extract(data,'$.sessionId') IN aliases OR
       'agent:session:' || json_extract(data,'$.agent') || ':' || json_extract(data,'$.sessionId') IN aliases)`,
    node.id, JSON.stringify(ids));
    for (const { id, data } of candidates) {
      if (data.nodeId && !childParent(data) && boundTask(store, id, data, bindings) === node.id) {
        if (legacySessionAward(store, `session:${id}`)) legacyIds.add(`session:${id}`);
        if (legacySessionAward(store, data.nodeId)) legacyIds.add(data.nodeId);
      }
    }
  }
  const tier = !sessionId && isExtreme(node) ? EXTREME : completionTier(store, node, floor);
  const entry = { nodeId: node.id, title: node.user?.title || node.auto?.title || node.title || '未命名任务',
    savedAt: at, tier, units: tiers[tier], units_remaining: tiers[tier], pointsVersion: 2,
    source, taskId: sessionId ? taskId : node.id,
    ...(tier === EXTREME && { rewardMinutes: 60 }),
    ...(sessionId ? { sessionId, ...(taskId && { ledgerKey: id }) } :
      { ledgerKey: id, legacyIds: [...legacyIds], offset: 0 }) };
  ops.push(operation('rewards', id, row, { entry, issuedAt: at, source, coreIssued: true }));
}

function awardReminderCycle(store, ops, cardId, node, reminderAt, at) {
  if (!node || !cardId || node.user?.deleted || node.user?.mergedInto || node.auto?.mergedInto) return null;
  const id = `${taskAwardId(cardId)}:reminder:${reminderAt}`;
  const row = store.row('rewards', id);
  if (row?.data || ops.some(op => op.entity === 'rewards' && op.id === id)) return id;
  const tier = isExtreme(node) ? EXTREME : completionTier(store, { id: cardId, ...node }, 'low');
  const entry = {
    nodeId: cardId,
    title: node.user?.title || node.auto?.title || node.title || '未命名任务',
    savedAt: at,
    tier,
    ...(tier === EXTREME && { rewardMinutes: 60 }),
    units: tiers[tier],
    units_remaining: tiers[tier],
    pointsVersion: 2,
    source: 'task-complete',
    taskId: cardId,
    ledgerKey: id,
    legacyIds: [],
    offset: 0,
  };
  ops.push(operation('rewards', id, row, { entry, issuedAt: at, source: 'task-complete', coreIssued: true }));
  return id;
}

export function acceptance(store, ops, id, row, accept, at) {
  if (!row?.data) throw problem(404, 'node_not_found');
  const data = row.data;
  if (accept === (data.status === 'completed') && !(accept && data.completionSource === 'session-close')) return;
  if (accept && data.user?.deleted && childParent(store.row('sessions', data.source?.conversationId ?? '')?.data))
    throw problem(409, 'delegated_agent_task');
  if (accept) award(store, ops, data, at);
  else {
    const key = taskAwardId(id), reward = store.row('rewards', key);
    if (reward?.data?.entry && !reward.data.entry.revoked)
      ops.push(operation('rewards', key, reward, { ...reward.data, entry: { ...reward.data.entry, revoked: true, revokedAt: at } }));
  }
  ops.push(operation('nodes', id, row, accept ? { ...completeCard(data, at), completionSource: 'task-complete' } :
    { ...reopenCard(data, at), completionSource: null }));
}

export function softDeleteCard(node, at, deleted = true) {
  return { ...node, visible: !deleted && node.status !== 'completed', user: { ...node.user, deleted }, updatedAt: at };
}

const replyRevision = row => JSON.stringify([row.conversationId, row.messageId, row.completedAt]);

export function consoleReply(store, id) {
  const pending = store.row('meta', `reply:${id}`)?.data?.value;
  const reviewed = !pending && store.row('meta', `reviewed-reply:${id}`)?.data?.value;
  const row = pending || reviewed;
  if (!row || row.status === 'blocked' || row.status === 'desktop_task') return null;
  const source = store.row('sessions', id)?.data;
  if (!reviewed && (!source || ['closed', 'unobserved', 'dormant'].includes(source.state))) return null;
  const waiting = manualWaitScope(store, row.nodeId || source?.nodeId);
  return { ...row, id: `reply:${id}`, kind: 'reply', state: reviewed ? 'reviewed' : 'pending',
    status: reviewed ? '回复已处理' : '新答复 · 待处理', reviewable: !reviewed,
    manualWaiting: waiting, resumable: !reviewed && waiting,
    revision: replyRevision(row), updatedAt: row.completedAt, latest: row.preview || '' };
}

function consoleAction(store, ops, payload, at) {
  const action = payload.action || 'review', id = payload.id;
  if (!['review', 'wait', 'resume'].includes(action) || typeof id !== 'string' ||
      !/^(reply|task|waiting):.+/.test(id) || typeof payload.revision !== 'string')
    throw problem(422, 'invalid_console_review');
  const reply = id.startsWith('reply:');
  const row = reply ? consoleReply(store, id.slice(6)) : consoleTasks(store, id)[0];
  if (action === 'review' && reply && store.row('meta', `reviewed-reply:${id.slice(6)}`)?.data?.revision === payload.revision)
    return { duplicate: true };
  if (!row || row.revision !== payload.revision || (action === 'wait' ? row.state !== 'active' :
    action === 'resume' ? !row.resumable : !row.reviewable || row.state !== 'pending'))
    throw problem(409, consoleConflict(action));
  if (action === 'review' && reply) return reviewReply(store, ops, row, at, true);
  const nodeId = row.nodeId, card = store.row('nodes', nodeId);
  if (!card?.data) throw problem(409, consoleConflict(action));
  if (action === 'review') {
    acceptance(store, ops, nodeId, { ...card, data: { ...card.data, reviewedAt: at } }, true, at);
    if (row.nativeConversationId) {
      const key = 'reply:' + row.nativeConversationId, pending = store.row('meta', key);
      if (pending?.data?.value) {
        const value = pending.data.value;
        put(store, ops, 'meta', 'reviewed-' + key,
          { value, revision: replyRevision(value), accepted: true, reviewedAt: at });
        ops.push(operation('meta', key, pending, null));
      }
    }
  } else if (action === 'wait') {
    const user = { ...card.data.user, waiting: true, manualWaiting: true, waitingAt: at };
    ops.push(operation('nodes', nodeId, card, { ...card.data, user, status: user.frozen ? 'unfinished' : 'waiting', updatedAt: at }));
  } else {
    const seen = new Set();
    let current = card;
    while (current?.data && !seen.has(current.data.id)) {
      const node = current.data;
      seen.add(node.id);
      const user = { ...node.user };
      if (user.manualWaiting === true || (user.waiting && user.manualWaiting !== false && !user.executionPhase)) {
        user.waiting = user.manualWaiting = false;
        delete user.waitingAt;
        ops.push(operation('nodes', node.id, current, { ...node, user, updatedAt: at,
          status: node.status === 'waiting' ? 'unfinished' : node.status }));
      }
      current = node.parentId && store.row('nodes', node.parentId);
    }
    put(store, ops, 'meta', 'ui:focus', { nodeId });
    put(store, ops, 'meta', 'ui:desktop-focus', { nodeId });
  }
  return { nodeId };
}

function reviewReply(store, ops, payload, at, accept) {
  const id = text(payload.conversationId, 500);
  if (!id) throw problem(422, 'invalid_reply');
  const key = `reply:${id}`, pending = store.row('meta', key), reply = pending?.data?.value;
  const reviewedKey = `reviewed-reply:${id}`, reviewed = store.row('meta', reviewedKey)?.data;
  const source = store.row('sessions', id)?.data;
  const matching = row => row && row.messageId === payload.messageId &&
    (payload.completedAt === undefined ? !accept : row.completedAt === payload.completedAt);
  if (matching(reviewed?.value) && (!reply || !accept) && (!accept || reviewed.accepted)) {
    return { duplicate: true };
  }
  const desktop = accept && id.startsWith('desktop:');
  let desktopRow;
  if (desktop) {
    const nodes = Object.create(null);
    let node = store.row('nodes', id)?.data;
    while (node && !nodes[node.id]) {
      nodes[node.id] = node;
      node = node.parentId && store.row('nodes', node.parentId)?.data;
    }
    try { desktopRow = assertDesktopTaskReview({ nodes, priority: store.row('meta', 'graph:priority')?.data?.value }, payload); }
    catch (error) { throw problem(409, error.message); }
  }
  const target = desktopRow || reply;
  if (!matching(target) || target.status === 'blocked' || (accept && !desktop && !consoleReply(store, id)?.reviewable))
    throw problem(409, '已有新回复，请先查看新回复');
  put(store, ops, 'meta', reviewedKey, { value: target, revision: replyRevision(target), accepted: accept, reviewedAt: at });
  if (reply) ops.push(operation('meta', key, pending, null));
  if (accept) {
    const nodeId = desktop ? target.nodeId : target.taskId || target.nodeId || source?.nodeId;
    const card = nodeId && store.row('nodes', nodeId);
    if (card?.data && !card.data.user?.deleted && !card.data.user?.mergedInto && !card.data.auto?.mergedInto) {
      const user = card.data.user ?? {};
      if (user.waiting && !user.manualWaiting && !user.lockedFields?.waiting && Number(user.waitingAt || 0) <= target.completedAt &&
          !['running', 'queued', 'sending', 'intent', 'waiting_input'].includes(user.executionPhase)) {
        card.data = { ...card.data, user: { ...user, waiting: false } };
      }
      acceptance(store, ops, nodeId, { ...card, data: { ...card.data, reviewedAt: at } }, true, at);
    }
  }
  return {};
}

export function findCards(store, query, includeAccepted) {
  const value = text(query, 120);
  if (!value) return { cards: [] };
  const pattern = '%' + value.replace(/[\\%_]/g, match => '\\' + match) + '%';
  const cards = store.readRows(`SELECT id,version,data FROM nodes WHERE id IN (
    SELECT id FROM nodes INDEXED BY nodes_find WHERE deleted=0 AND
    (? OR (visible=1 AND status IN ('unfinished','waiting'))) AND
    (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\') ORDER BY updated DESC LIMIT 50)
    ORDER BY updated DESC`,
  +includeAccepted, pattern, pattern);
  if (includeAccepted) {
    for (const { data } of store.readRows(`SELECT meta.id,meta.version,meta.data FROM meta
      JOIN nodes ON nodes.id=json_extract(meta.data,'$.id') AND nodes.deleted=1
      AND nodes.version=json_extract(meta.data,'$.version')
      WHERE meta.deleted=0 AND meta.id>='cold-card:' AND meta.id<'cold-card;'
      AND (json_extract(meta.data,'$.title') LIKE ? ESCAPE '\\' OR json_extract(meta.data,'$.summary') LIKE ? ESCAPE '\\')
      ORDER BY json_extract(meta.data,'$.updatedAt') DESC LIMIT 50`, pattern, pattern)) {
      cards.push({ id: data.id, version: data.version, data });
    }
    cards.sort((a,b) => (b.data.updatedAt ?? 0) - (a.data.updatedAt ?? 0));
  }
  return { cards: cards.slice(0, 50).map(({ id, version, data }) => ({ id, version, title: data.title, summary: data.summary,
    status: data.status, nodeStatus: data.nodeStatus, parentId: data.parentId })) };
}

// A rating is a receipt of a deliberate whole-task action, never a guess from
// status/reward/close. Annotate only direct writes BEFORE Store derives descendants.
function markRatingAcceptance(ops, at, { type, id, payload, nativeTaskId }) {
  const desktop = /^focusflow-/.test(id || '') || type === 'SG_CREATE_DESKTOP_COMPLETED';
  if (desktop ? payload.ratingIntent !== 'manual-task' : payload.ratingIntent === 'none') return;
  if (!nativeTaskId && !['SG_COMPLETE_MANUALLY', 'SG_SET_ACCEPTANCE', 'SG_CREATE_DESKTOP_COMPLETED'].includes(type) &&
      !(type === 'SG_CONSOLE_REVIEW' && (payload.action || 'review') === 'review' && payload.id?.startsWith('task:'))) return;
  for (const { entity, data, id: nodeId } of ops) {
    if (entity !== 'nodes' || data?.type !== 'Task' || hiddenCard(data) || data.status !== 'completed' ||
        data.acceptedAt !== at || data.user?.accepted !== true ||
        (nativeTaskId ? nodeId !== nativeTaskId || data.completionSource !== 'session-close'
          : data.completionSource !== 'task-complete')) continue;
    data.ratingAcceptance = { version: 1, at, source: desktop ? 'focusflow' : 'sg' };
  }
}

export function applyInteraction(store, input, { coldDirectory, extractSourceSteps, pairedOverlay = false } = {}) {
  const { type, id, payload = {} } = input ?? {};
  if (typeof id !== 'string' || !id || id.length > 180 || typeof type !== 'string' || !payload || typeof payload !== 'object') {
    throw problem(400, 'invalid_interaction');
  }
  const mutation = ['SG_PATCH_NODE', 'SG_CREATE_NODE', 'SG_MERGE_NODE'].includes(type) &&
    /^[a-z0-9-]{1,100}$/i.test(payload.mutationId ?? '') ? payload.mutationId : null;
  const receipt = { id: mutation ? `edit:${mutation}` : 'interaction:' + id,
    hash: digestOf(JSON.stringify(mutation ? { type, payload } : input)) };
  const itemId = text(payload.id, 500) || id;
  const prior = store.getReceipt.get(receipt.id);
  if (prior) {
    if (prior.hash !== receipt.hash) throw problem(409, 'interaction_id_reused');
    const result = JSON.parse(prior.result);
    return { ok: result.results.every(row => row.ok), ...result,
      ...(type === 'SG_ADD_INBOX' ? { item: inboxItem(store, itemId) } : {}) };
  }
  const cardId = payload.nodeId ?? (type === 'SG_UNDELETE_NODE' ? payload.undo?.nodeId : undefined);
  let card = cardId && store.row('nodes', cardId);
  if (type === 'SG_RESTORE_ACCEPTED' && card && !card.data) card = readCold(store, coldDirectory, cardId) ?? card;
  const ops = [];
  let response = {};
  const at = store.clock();
  if (card && Number.isInteger(payload.expectedVersion) && card.version !== payload.expectedVersion) {
    throw problem(409, 'version_conflict');
  }
  switch (type) {
    case 'capture':
    case 'presence':
      return applySource(store, { type, payload, receipt, at, coldDirectory, closeProof: webCloseProof(input, at) });
    case 'SG_PATCH_NODE': {
      if (!card?.data) throw problem(404, 'node_not_found');
      if (mutation) checkEditor(store, card.data, cardId, payload.expectedFields);
      const patch = payload.patch ?? {}, user = { ...card.data.user, lockedFields: { ...card.data.user?.lockedFields } };
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'dependsOn') continue;
        if (key === 'parentId') {
          const next = value || null;
          if (next && (typeof next !== 'string' || !store.row('nodes', next)?.data?.visible))
            throw problem(422, '父节点不存在或已隐藏');
          parentCheck(store, cardId, next);
          user.parentId = next; user.lockedFields.parentId = true;
          continue;
        }
        if (!userFields.has(key)) throw problem(422, 'unsupported_node_field');
        if (key === 'priority' && (value === EXTREME || isExtreme(card.data))) {
          if (value === EXTREME && isExtreme(card.data)) continue;
          if (!canEditExtreme(payload.priorityOrigin, pairedOverlay)) throw priorityError();
          if (value === EXTREME) {
            user.priority = EXTREME;
            user.priorityOrigin = 'overlay-edit';
            user.lockedFields.priority = true;
          } else {
            if (!value) {
              delete user.priority;
              delete user.lockedFields.priority;
            } else {
              if (!['high', 'medium', 'low'].includes(value)) throw problem(422, 'invalid_priority');
              user.priority = value;
              user.lockedFields.priority = true;
            }
            delete user.priorityOrigin;
          }
          continue;
        }
        if (['waitingReminderRepeatDays', 'waitingReminderRepeatMonths', 'waitingReminderRepeatAnchorDay'].includes(key)) {
          if (value === null || value === '' || value === false || value === undefined) {
            delete user[key]; delete user.lockedFields[key];
          } else {
            const valid = key === 'waitingReminderRepeatDays' ? repeatDaysOf(value) :
              key === 'waitingReminderRepeatMonths' ? repeatMonthsOf(value) : repeatAnchorDayOf(value);
            if (!valid) throw problem(422, 'invalid_repeat_interval');
            user[key] = valid; user.lockedFields[key] = true;
          }
          continue;
        }
        if (key === 'waitingReminderLeadMinutes') {
          if (value === null || value === '' || value === undefined) { delete user[key]; delete user.lockedFields[key]; continue; }
          if (leadMinutesOf(value) === null) throw problem(422, 'invalid_reminder_lead');
          user[key] = value; user.lockedFields[key] = true;
          continue;
        }
        if (key === 'waitingReminder' && value && reminderTime(value) === null) throw problem(422, 'invalid_reminder_time');
        if (['title','summary','status'].includes(key) && !value) {
          delete user[key]; delete user.lockedFields[key];
        } else { user[key] = value; user.lockedFields[key] = true; }
      }
      const status = card.data.status === 'completed' ? 'completed' : user.waiting && !user.frozen ? 'waiting' : 'unfinished';
      const node = { ...card.data, user, status, updatedAt: at,
        parentId: Object.hasOwn(user, 'parentId') ? user.parentId : card.data.parentId,
        nodeStatus: user.status || card.data.auto?.status || 'normal',
        type: user.type || card.data.type,
        title: user.title ?? card.data.auto?.title ?? card.data.title,
        summary: user.summary ?? card.data.auto?.summary ?? (Object.hasOwn(patch, 'summary') ? '' : card.data.summary) };
      if (user.waitingReminderRepeatDays && user.waitingReminderRepeatMonths) throw problem(422, 'conflicting_repeat_intervals');
      if (Object.hasOwn(patch, 'dependsOn')) dependencyChange(store, ops, node, cardId, patch.dependsOn, at);
      if (!canHaveDependency(node.type) && node.type !== card.data.type &&
          (dependEdges(store, cardId).length || store.db.prepare(`SELECT 1 FROM edges WHERE target=? AND deleted=0
            AND json_extract(data,'$.type')='depends_on' LIMIT 1`).get(cardId))) throw problem(422, '含前置任务的节点必须保留为任务或项目');
      ops.push(operation('nodes', cardId, card, node));
      if (mutation) response = { committed: true, nodeId: cardId };
      break;
    }
    case 'SG_REPARENT_NODE': {
      if (!card?.data || card.data.status === 'completed') throw problem(404, 'node_not_found');
      const mutationKey = text(payload.mutationKey, 500), version = text(payload.mutationVersion, 120);
      const key = mutationKey && version && `manual-drop:${mutationKey}`;
      if (key && (store.row('meta', key)?.data?.version ?? '') >= version) break;
      drop(store, ops, card, cardId, payload);
      if (key) put(store, ops, 'meta', key, { version, at });
      break;
    }
    case 'SG_MERGE_NODE':
      mergeCards(store, ops, store.row('nodes', payload.sourceNodeId), payload.sourceNodeId, payload.targetNodeId, at);
      response = { committed: true, nodeId: payload.sourceNodeId, targetNodeId: payload.targetNodeId };
      break;
    case 'SG_SET_PRIORITY_ORDER':
      response = priorityOrder(store, ops, payload);
      break;
    case 'SG_RESTORE_EXCLUDED_TASK': {
      if (!card?.data?.visible) throw problem(404, 'node_not_found');
      const priority = store.row('meta', 'graph:priority')?.data?.value ?? {};
      const items = { ...priority.items };
      if (items[cardId]) items[cardId] = { ...items[cardId], decision: 'keep', decisionOverride: '',
        userKept: true, updatedAt: at };
      ops.push(operation('nodes', cardId, card, { ...card.data, user: { ...card.data.user, keep: true } }));
      put(store, ops, 'meta', 'graph:priority', { value: { ...priority, items,
        orderedTaskIds: [...new Set([...(priority.orderedTaskIds ?? []), cardId])],
        excludedTaskIds: (priority.excludedTaskIds ?? []).filter(id => id !== cardId) } });
      break;
    }
    case 'SG_PRIORITY_FEEDBACK':
      ops.push(...feedbackOperations(store, payload, at));
      break;
    case 'SG_SAVE_PRIORITY_PREFERENCES':
    case 'SG_APPLY_PRIORITY_DIFF':
    case 'SG_DISMISS_PRIORITY_DIFF': {
      const key = 'ctg:priority-settings:v1';
      const previous = store.row('meta', key)?.data?.value?.preferenceText ?? '';
      const priority = store.row('meta', 'graph:priority')?.data?.value ?? {};
      const diff = priority.pendingPreferenceDiff;
      if (type === 'SG_DISMISS_PRIORITY_DIFF') {
        if (diff) put(store, ops, 'meta', 'graph:priority', { value: { ...priority, pendingPreferenceDiff: null } });
      } else {
        let preferenceText = payload.preferenceText;
        if (type === 'SG_APPLY_PRIORITY_DIFF') {
          if (!diff?.after || diff.before !== previous) throw problem(409, '偏好已变化，请重新评审');
          const addition = diff.after.trim();
          preferenceText = previous.includes(addition) ? previous : previous + '\n\n补充建议：\n' + addition;
          put(store, ops, 'meta', 'graph:priority', { value: { ...priority, pendingPreferenceDiff: null } });
        }
        if (typeof preferenceText !== 'string' || !preferenceText.trim() || preferenceText.length > 1_048_576)
          throw problem(422, '优先级偏好文本为空或超过上限');
        put(store, ops, 'meta', key, { value: { preferenceText } });
        response = { preferenceText, previousPreferenceText: previous };
      }
      break;
    }
    case 'SG_ANSWER_PRIORITY_QUESTION': {
      const questionId = text(payload.questionId, 500), answer = text(payload.answer, 25_000);
      const priority = store.row('meta', 'graph:priority')?.data?.value ?? {};
      const questions = priority.questions ?? [];
      const question = questions.find(row => String(row.id) === questionId);
      if (!question || !answer) throw problem(409, '问题已变化或回答为空');
      put(store, ops, 'meta', 'graph:priority', { value: { ...priority,
        questions: questions.map(row => row === question ? { ...row, answer } : row) } });
      const node = question.taskId && store.row('nodes', question.taskId);
      if (node?.data) ops.push(operation('nodes', question.taskId, node, { ...node.data, user: { ...node.data.user,
        taskClarifications: [...(node.data.user?.taskClarifications ?? []).filter(row => row.id !== questionId),
          { id: questionId, question: question.question, answer }] } }));
      break;
    }
    case 'SG_ADD_SOURCE_STEPS': {
      const { ref, steps } = selectSourceSteps(store, cardId, extractSourceSteps);
      if (digestOf(JSON.stringify([payload.ref, payload.steps])) !== digestOf(JSON.stringify([ref, steps])))
        throw problem(409, '来源已变化，请重新预览');
      const keys = new Set(store.db.prepare(`SELECT json_extract(data,'$.user.sourceStepKey') AS key
        FROM nodes WHERE parent=? AND deleted=0`).all(cardId).map(row => row.key));
      let count = 0;
      for (const index of new Set(Array.isArray(payload.indexes) ? payload.indexes : [])) {
        if (!Number.isInteger(index) || !steps[index]) continue;
        const step = steps[index], sourceStepKey = JSON.stringify([cardId, ref, step.text]);
        if (keys.has(sourceStepKey)) continue;
        keys.add(sourceStepKey);
        const id = 'source-step:' + digestOf(sourceStepKey), old = store.row('nodes', id);
        if (old) continue;
        const title = step.title, summary = [step.section, step.text].filter(Boolean).join('\n');
        ops.push(operation('nodes', id, old, { id, type: 'NextAction', parentId: cardId, title, summary,
          status: 'unfinished', nodeStatus: 'normal', displayOrder: at + count, updatedAt: at, visible: true, auto: {},
          user: { title, summary, parentId: cardId, messageRefs: [ref], sourceStepKey,
            lockedFields: { parentId: true, title: true, summary: true } } }));
        count++;
      }
      response = { count };
      break;
    }
    case 'SG_MOVE_NODE': {
      if (!card?.data?.visible || !['up','down'].includes(payload.direction)) throw problem(422, 'invalid_move');
      const siblings = store.db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND visible=1 AND parent IS ?
        ORDER BY json_extract(data,'$.displayOrder'),id`).all(card.data.parentId ?? null);
      const index = siblings.findIndex(row => row.id === cardId);
      const target = siblings[index + (payload.direction === 'up' ? -1 : 1)];
      if (index >= 0 && target) drop(store, ops, card, cardId,
        { targetId: target.id, position: payload.direction === 'up' ? 'before' : 'after' });
      break;
    }
    case 'SG_CREATE_NODE': {
      const cardId = payload.id || 'manual:' + (mutation || id), parentId = payload.parentId || null;
      if (store.row('nodes', cardId)) throw problem(409, 'node_already_exists');
      parentCheck(store, cardId, parentId);
      const title = text(payload.title, 250) || '未命名节点', type = text(payload.type, 80) || 'Task';
      const summary = text(payload.summary, 25_000);
      const waiting = payload.waiting === true;
      const waitingReminder = waiting && payload.waitingReminder;
      if (waitingReminder && reminderTime(waitingReminder) === null) throw problem(422, 'invalid_reminder_time');
      if (payload.priority === EXTREME) throw priorityError();
      const priority = ['low', 'medium', 'high'].includes(payload.priority) ? payload.priority : undefined;
      put(store, ops, 'nodes', cardId, { id: cardId, title, summary, type, status: waiting ? 'waiting' : 'unfinished', nodeStatus: 'normal',
        parentId, visible: true, updatedAt: at, displayOrder: at, source: { createdBy: 'user' }, user: { parentId, title, order: at,
          ...(summary && { summary }), ...(priority && { priority }), ...(payload.locked === true && { locked: true }),
          ...(waiting && { waiting, waitingAt: at }), ...(waitingReminder && { waitingReminder }),
          lockedFields: { parentId: true, order: true, title: true, ...(summary && { summary: true }),
            ...(waiting && { waiting: true }), ...(waitingReminder && { waitingReminder: true }) } }, auto: {} });
      response = { nodeId: cardId, committed: true };
      break;
    }
    case 'SG_CREATE_WAITING_TASKS': {
      const items = payload.items;
      if (!Array.isArray(items) || !items.length || items.length > 50) throw problem(422, 'invalid_waiting_items');
      const created = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i] || {};
        const title = text(item.title, 250);
        if (!title) throw problem(422, 'invalid_waiting_title');
        const summary = text(item.summary, 25_000);
        const cardId = text(item.id, 500) || `desktop:wait:${id}:${i}`;
        const userPriority = desktopPriority(item.priority, item.priorityOrigin, pairedOverlay, cardId);
        const rawReminder = typeof item.waitingReminder === 'string' ? item.waitingReminder.trim() : '';
        let waitingReminder = null;
        if (rawReminder) {
          if (reminderTime(rawReminder) === null) throw problem(422, 'invalid_reminder_time');
          waitingReminder = rawReminder;
        }
        const rawRepeat = item.waitingReminderRepeatDays;
        const repeatDays = rawRepeat === null || rawRepeat === undefined || rawRepeat === '' ? null : repeatDaysOf(rawRepeat);
        if (rawRepeat !== null && rawRepeat !== undefined && rawRepeat !== '' && !repeatDays) {
          throw problem(422, 'invalid_repeat_days');
        }
        const rawMonths = item.waitingReminderRepeatMonths;
        const repeatMonths = rawMonths === null || rawMonths === undefined || rawMonths === '' ? null : repeatMonthsOf(rawMonths);
        const rawAnchor = item.waitingReminderRepeatAnchorDay;
        const anchorDay = rawAnchor === null || rawAnchor === undefined || rawAnchor === '' ? null : repeatAnchorDayOf(rawAnchor);
        if ((rawMonths != null && rawMonths !== '' && !repeatMonths) ||
            (rawAnchor != null && rawAnchor !== '' && !anchorDay) || (repeatDays && repeatMonths) ||
            ((repeatDays || repeatMonths) && !waitingReminder)) throw problem(422, 'invalid_repeat_interval');
        if (store.row('nodes', cardId)) {
          created.push(cardId);
          continue;
        }
        const order = at + i;
        const lockedFields = { type: true, title: true, summary: true, parentId: true, order: true, status: true, waiting: true };
        const user = {
          type: 'Task', title, summary, parentId: null, order, priority: userPriority, status: 'normal',
          waiting: true, waitingAt: at, lockedFields,
          focusflowTimeline: true, executionRoute: 'human', keep: true, keepAt: at, desktopKeepApplied: true,
          messageRefs: [], updatedAt: at,
        };
        if (waitingReminder) {
          user.waitingReminder = waitingReminder;
          lockedFields.waitingReminder = true;
        }
        if (repeatDays) {
          user.waitingReminderRepeatDays = repeatDays;
          lockedFields.waitingReminderRepeatDays = true;
        }
        if (repeatMonths) {
          user.waitingReminderRepeatMonths = repeatMonths;
          user.waitingReminderRepeatAnchorDay = anchorDay || Number(waitingReminder.slice(8, 10));
          lockedFields.waitingReminderRepeatMonths = true;
          lockedFields.waitingReminderRepeatAnchorDay = true;
        }
        put(store, ops, 'nodes', cardId, {
          id: cardId, type: 'Task', title, summary, status: 'waiting', nodeStatus: 'normal', parentId: null,
          visible: true, updatedAt: at, displayOrder: order,
          source: { createdAt: at, createdBy: 'desktop' }, user, auto: { status: 'normal' },
        });
        created.push(cardId);
      }
      response = { created };
      break;
    }
    case 'SG_CREATE_DESKTOP_COMPLETED': {
      const cardId = text(payload.nodeId, 500);
      if (!cardId || !cardId.startsWith('desktop:')) throw problem(422, 'invalid_desktop_task');
      const title = text(payload.title, 250);
      if (!title) throw problem(422, 'invalid_desktop_title');
      const summary = text(payload.summary, 25_000);
      const userPriority = desktopPriority(payload.priority, payload.priorityOrigin, pairedOverlay, cardId);
      const existing = store.row('nodes', cardId);
      if (existing?.data) {
        if (existing.data.status !== 'completed') acceptance(store, ops, cardId, existing, true, at);
        response = { nodeId: cardId, duplicate: true };
        break;
      }
      const createdAt = Number.isFinite(payload.createdAt) ? Math.round(payload.createdAt) : at;
      const node = {
        id: cardId, type: 'Task', title, summary, status: 'unfinished', nodeStatus: 'normal', parentId: null,
        visible: true, updatedAt: at, displayOrder: at,
        source: { createdAt, createdBy: 'desktop', taskId: text(payload.taskId, 200) },
        user: {
          type: 'Task', title, summary, parentId: null, order: at, priority: userPriority, status: 'normal',
          lockedFields: { type: true, title: true, summary: true, parentId: true, order: true, status: true },
          focusflowTimeline: true, executionRoute: 'human', keep: true, keepAt: at, desktopKeepApplied: true,
          messageRefs: [], updatedAt: at, manualCompletedAt: at,
        },
        auto: { status: 'normal' },
      };
      award(store, ops, node, at);
      put(store, ops, 'nodes', cardId, { ...completeCard(node, at), completionSource: 'task-complete' });
      response = { nodeId: cardId };
      break;
    }
    case 'SG_DELETE_NODE':
    case 'SG_UNDELETE_NODE': {
      if (!card?.data) throw problem(404, 'node_not_found');
      const deleted = type === 'SG_DELETE_NODE';
      ops.push(operation('nodes', cardId, card, softDeleteCard(card.data, at, deleted)));
      break;
    }
    case 'SG_ACTIVATE_NODE':
      if (cardId && !card?.data) throw problem(404, 'node_not_found');
      put(store, ops, 'meta', 'ui:focus', { nodeId: cardId || null });
      break;
    case 'SG_AGENT_SETTINGS': {
      if (typeof payload.enabled !== 'boolean' || typeof payload.semanticNew !== 'boolean')
        throw problem(422, 'invalid_agent_settings');
      const value = { enabled: payload.enabled, semanticNew: payload.semanticNew };
      put(store, ops, 'meta', 'ctg:herdr-sources:v1', { value });
      response = { settings: value };
      break;
    }
    case 'SG_SET_ACCEPTANCE':
    case 'SG_COMPLETE_MANUALLY': {
      // Native and desktop review receipts have their own live guards.
      if (payload.nativeAcceptance || payload.consoleReceipt || payload.desktopAcceptance) throw problem(422, 'review_receipt_required');
      const changes = type === 'SG_COMPLETE_MANUALLY' ? [{ nodeId: cardId, accepted: true }] :
        payload.changes ?? payload.nodeIds?.map(nodeId => ({ nodeId, accepted: payload.accepted }));
      if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw problem(422, 'invalid_acceptance');
      for (const nodeId of new Set(changes.map(row => row.nodeId))) {
        const change = changes.find(row => row.nodeId === nodeId);
        if (typeof change.accepted !== 'boolean') throw problem(422, 'invalid_acceptance');
        acceptance(store, ops, nodeId, store.row('nodes', nodeId), change.accepted, at);
      }
      if (type === 'SG_COMPLETE_MANUALLY') response = { nodeId: cardId, rewardKey: taskAwardId(cardId) };
      break;
    }
    case 'SG_COMPLETE_INBOX': {
      const previous = inboxItem(store, itemId);
      if (payload.source !== 'minimalist' || typeof payload.listKey !== 'string' || !payload.listKey ||
          payload.listKey.length > 500 || !Number.isSafeInteger(payload.snapshotRevision) || payload.snapshotRevision < 1 ||
          !Number.isSafeInteger(payload.completedAt) || payload.completedAt < 1)
        throw problem(422, 'invalid_minimalist_completion');
      if (!previous || previous.removed || previous.source !== 'minimalist') throw problem(404, 'inbox_item_not_found');
      if (previous.listKey && previous.listKey !== payload.listKey) throw problem(422, 'inbox_list_mismatch');
      if (previous.completion) break;
      const completion = { source: 'minimalist_snapshot', listKey: payload.listKey,
        revision: payload.snapshotRevision, at: payload.completedAt, acceptanceSynced: true };
      put(store, ops, 'meta', 'inbox:' + itemId, { ...previous, completion,
        ...(previous.autoRoute && { autoRoute: { ...previous.autoRoute, state: 'completed' } }) });
      break;
    }
    case 'SG_ADD_INBOX':
    case 'SG_SET_INBOX_PRIORITY':
    case 'SG_DELETE_INBOX': {
      const seen = inboxItem(store, itemId);
      const previous = seen?.removed ? null : seen;
      if (type !== 'SG_ADD_INBOX' && !previous) throw problem(404, 'inbox_item_not_found');
      if (type === 'SG_DELETE_INBOX') {
        put(store, ops, 'meta', 'inbox:' + itemId, { id: itemId, removed: true });
        break;
      }
      const body = type === 'SG_ADD_INBOX' ? text(payload.text || payload.title, 25_000) : previous.text;
      if (!body) throw problem(422, 'empty_inbox_item');
      const item = { ...previous, id: itemId, text: body,
        title: text(payload.title || body, 250), capturedAt: previous?.capturedAt || Number(payload.capturedAt) || at,
        source: previous?.source ?? text(payload.source, 80),
        ...(previous?.listKey || (payload.source === 'minimalist' && payload.listKey)
          ? { listKey: previous?.listKey ?? text(payload.listKey, 500) } : {}),
        backupFileName: previous?.backupFileName ?? text(payload.backupFileName, 250),
        priority: payload.priority === undefined ? inboxPriority(previous?.priority) : inboxPriority(payload.priority),
        executionMode: payload.executionMode === 'direct' ? 'direct' : previous?.executionMode ?? 'discuss',
        executionRoute: text(payload.executionRoute, 40) || previous?.executionRoute || 'assist' };
      put(store, ops, 'meta', 'inbox:' + itemId, item);
      if (previous && (previous.text !== body || previous.priority !== item.priority)) {
        const linked = store.readRows(`SELECT id,version,data FROM nodes WHERE deleted=0
          AND json_extract(data,'$.source.inboxId')=?`, itemId);
        for (const { id: nodeId, version, data } of linked) {
          const auto = { ...data.auto, title: body.slice(0, 120), summary: body };
          ops.push(operation('nodes', nodeId, { version }, { ...data, auto,
            title: data.user?.title ?? auto.title, summary: data.user?.summary ?? auto.summary,
            user: { ...data.user, priority: item.priority }, updatedAt: at }));
        }
      }
      break;
    }
    case 'SG_WAIT_CURRENT': {
      const bound = store.row('sessions', payload.conversationId)?.data?.nodeId;
      const existing = bound && store.row('nodes', bound);
      if (!existing?.data || existing.data.status === 'completed') throw problem(404, 'node_not_found');
      ops.push(operation('nodes', bound, existing, { ...existing.data, status: 'waiting',
        user: { ...existing.data.user, frozen: false, waiting: true, lockedFields: { ...existing.data.user?.lockedFields, waiting: true } } }));
      break;
    }
    case 'SG_COMPLETE_WAITING_REMINDER':
    case 'SG_SKIP_WAITING_REMINDER': {
      const skipping = type === 'SG_SKIP_WAITING_REMINDER';
      if (!card?.data || card.data.status !== 'waiting' || card.data.visible === false || card.data.user?.frozen)
        throw problem(404, 'waiting_reminder_not_found');
      const current = card.data.user?.waitingReminder;
      const repeatDays = repeatDaysOf(card.data.user?.waitingReminderRepeatDays);
      const repeatMonths = repeatMonthsOf(card.data.user?.waitingReminderRepeatMonths);
      const currentMs = reminderTime(current);
      if (currentMs === null || (!repeatDays && !repeatMonths)) throw problem(422, 'not_recurring_reminder');
      if (skipping && reminderTime(payload.expectedReminderAt) === null)
        throw problem(422, 'invalid_reminder_time');
      if (payload.expectedReminderAt !== undefined && payload.expectedReminderAt !== current) {
        const expectedMs = reminderTime(payload.expectedReminderAt);
        const alreadySkipped = card.data.user?.lastReminderSkippedFor === payload.expectedReminderAt;
        if (expectedMs !== null && currentMs > expectedMs && (!skipping || alreadySkipped)) {
          response = { duplicate: true, nodeId: cardId, nextReminderAt: current, repeatDays, repeatMonths,
            ...(skipping && { skipped: true }) };
          break;
        }
        throw problem(409, 'reminder_changed');
      }
      const nextAt = nextReminderAt(current, repeatDays, at, repeatMonths, card.data.user?.waitingReminderRepeatAnchorDay);
      if (!nextAt) throw problem(422, 'invalid_next_reminder');
      const user = { ...card.data.user, waiting: true, waitingAt: at, waitingReminder: nextAt,
        ...(skipping ? { lastReminderSkippedAt: at, lastReminderSkippedFor: current } : { lastReminderCompletedAt: at }),
        lockedFields: { ...card.data.user?.lockedFields, waiting: true, waitingReminder: true } };
      const disposition = skipping ? { skipped: true } : { rewardKey: awardReminderCycle(store, ops, cardId, card.data, current, at) };
      ops.push(operation('nodes', cardId, card, { ...card.data, status: 'waiting', user, updatedAt: at }));
      response = { nodeId: cardId, previousReminderAt: current, nextReminderAt: nextAt, repeatDays, repeatMonths, ...disposition };
      break;
    }
    case 'SG_DISMISS_WAITING_REMINDER': {
      if (!card?.data) throw problem(404, 'waiting_reminder_not_found');
      const current = card.data.user?.waitingReminder ?? null;
      if (card.data.status !== 'waiting' || !current) {
        response = { duplicate: true, nodeId: cardId };
        break;
      }
      if (payload.expectedReminderAt !== undefined && payload.expectedReminderAt !== current) {
        throw problem(409, 'reminder_changed');
      }
      const lockedFields = { ...card.data.user?.lockedFields, waiting: true };
      delete lockedFields.waitingReminder;
      delete lockedFields.waitingReminderRepeatDays;
      delete lockedFields.waitingReminderRepeatMonths;
      delete lockedFields.waitingReminderRepeatAnchorDay;
      const user = { ...card.data.user, waiting: false, lockedFields, updatedAt: at };
      delete user.waitingReminder;
      delete user.waitingReminderRepeatDays;
      delete user.waitingReminderRepeatMonths;
      delete user.waitingReminderRepeatAnchorDay;
      const base = { id: cardId, ...card.data, status: 'unfinished', user, updatedAt: at };
      acceptance(store, ops, cardId, { ...card, data: base }, true, at);
      response = { nodeId: cardId, dismissedReminderAt: current, completed: true, rewardKey: taskAwardId(cardId) };
      break;
    }
    case 'SG_SET_QUEUE_FROZEN': {
      const pendingId = 'reply:' + payload.conversationId;
      const pending = store.row('meta', pendingId), entry = pending?.data?.value;
      if (!entry || entry.section !== 'attention' || entry.messageId !== payload.messageId ||
          entry.completedAt !== payload.completedAt) throw problem(409, 'reply_changed');
      if (typeof payload.frozen !== 'boolean') throw problem(422, 'invalid_freeze');
      const row = store.row('nodes', entry.nodeId);
      if (!row?.data || row.data.status === 'completed') throw problem(409, 'reply_changed');
      const user = { ...row.data.user, frozen: payload.frozen, lockedFields: { ...row.data.user?.lockedFields, frozen: true } };
      const status = user.waiting && !user.frozen ? 'waiting' : 'unfinished';
      ops.push(operation('nodes', entry.nodeId, row, { ...row.data, user, status, updatedAt: at }));
      ops.push(operation('meta', pendingId, pending, { ...pending.data, value: { ...entry, frozen: payload.frozen } }));
      break;
    }
    case 'SG_MARK_REPLY_SEEN':
    case 'SG_ACK_REPLY':
      response = reviewReply(store, ops, payload, at, type === 'SG_ACK_REPLY');
      break;
    case 'SG_CONSOLE_REVIEW': {
      response = consoleAction(store, ops, payload, at);
      break;
    }
    case 'SG_RESTORE_ACCEPTED': {
      if (card?.data?.status !== 'completed') throw problem(422, 'not_accepted');
      const priorParent = card.data.parentId ?? null;
      const parent = priorParent && store.row('nodes', priorParent)?.data;
      const parentId = priorParent && (!parent || !parent.visible || parent.status === 'completed') ? payload.parentId : priorParent;
      if (parentId === undefined) throw problem(422, 'choose_parent');
      parentCheck(store, cardId, parentId);
      const restored = reopenCard(card.data, at);
      ops.push(operation('nodes', cardId, card, { ...restored, user: { ...restored.user, parentId }, parentId }));
      if (card.archived) put(store, ops, 'meta', coldKey(cardId), null);
      break;
    }
    default: throw problem(422, 'unsupported_interaction');
  }
  markRatingAcceptance(ops, at, { type, id, payload });
  const result = store.apply(ops, { atomic: true, receipt: { ...receipt, response } });
  return { ok: result.results.every(row => row.ok), ...result,
    ...(type === 'SG_ADD_INBOX' ? { item: inboxItem(store, itemId) } : {}),
    ...(type === 'SG_DELETE_NODE' ? { undo: { nodeId: cardId } } : {}) };
}

const PLACEHOLDER_TITLES = new Set(['未命名节点','未命名任务','未命名会话','claude','codex','agy','omp','pi','gemini','opencode','dsh']);
const cleanSessionTitle = value => typeof value === 'string' ? value.replace(/^\s*💤\s*/u, '').trim() : '';
export function placeholderTitle(title) {
  const normalized = String(title ?? '').trim().toLowerCase();
  // 2026-11-26: a web card created before the page had a title is named after its URL
  // ("chatgpt.com/c/<id>"); that is a placeholder too, so the real page title replaces it.
  return !normalized || PLACEHOLDER_TITLES.has(normalized) || URL_TITLE.test(normalized);
}
const URL_TITLE = /^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+\/\S*$/;

export function isPhantomHerdr(session, cardData = null) {
  if (!session || session.source !== 'herdr') return false;
  if (Number.isFinite(session.firstWorkingAt) || session.state === 'working' ||
      session.lastAnswerId || session.lastUserId || session.messageOrdinal) return false;
  const title = String(cardData?.user?.title || cardData?.auto?.title || cardData?.title || session.title || '').trim();
  // Keep previously admitted agy sessions eligible; new sessions use the same evidence for all harnesses.
  return !(!session.workTracking && session.agent === 'agy' && Boolean(title) && !placeholderTitle(title));
}

export function applySource(store, { type, payload, receipt, at = store.clock(), coldDirectory, nativeTaskId, closeProof }) {
  const id = text(payload.conversationId, 500), kind = payload.source;
  if (!id || !['web', 'herdr'].includes(kind)) throw problem(422, 'invalid_source');
  const old = store.row('sessions', id);
  const session = old?.data ?? { source: kind, externalId: id, inbox: true, openedAt: at };
  if (session.source !== kind) throw problem(409, 'source_id_collision');
  const parentSessionId = kind === 'herdr' && (childParent(payload) || childParent(session));
  if (parentSessionId) {
    const pendingId = `reply:${id}`, reviewedId = `reviewed-reply:${id}`;
    const pending = store.row('meta', pendingId), reviewed = store.row('meta', reviewedId);
    const ops = [];
    if (pending?.data) ops.push(operation('meta', pendingId, pending, null));
    if (reviewed?.data) ops.push(operation('meta', reviewedId, reviewed, null));
    if (old?.data && (session.state !== 'delegated' || session.parentSessionId !== parentSessionId)) {
      const cardId = session.nodeId, card = cardId && store.row('nodes', cardId);
      const shared = card && store.db.prepare(`SELECT 1 FROM sessions WHERE node=? AND id<>?
        AND state<>'delegated' AND deleted=0 LIMIT 1`).get(cardId, id);
      const own = !shared && card?.data?.source?.conversationId === id;
      const autoCompleted = own && card.data.status === 'completed' && card.data.completionSource === 'session-close' &&
        (card.data.completionSessionId === id || (!card.data.completionSessionId &&
          Number.isFinite(session.closedAt) && card.data.acceptedAt === session.closedAt));
      if (autoCompleted) {
        const { completionSessionId, ...data } = reopenCard(card.data, at, { automatic: true });
        ops.push(operation('nodes', cardId, card, softDeleteCard({ ...data, completionSource: null }, at)));
      } else if (own && card.data.status !== 'completed' && !card.data.user?.deleted) {
        ops.push(operation('nodes', cardId, card, softDeleteCard(card.data, at)));
      }
      const { completionTier, inboxAcceptedAt, ...data } = session;
      ops.push(operation('sessions', id, old, { ...data, state: 'delegated', parentSessionId, closedAt: null }));
    }
    for (const key of new Set([`award:session-close:${id}`, `award:session:${id}`, session.nodeId && `award:${session.nodeId}`])) {
      if (!key) continue;
      const reward = store.row('rewards', key), entry = reward?.data?.entry;
      if (reward?.data?.coreIssued && entry?.source === 'session-close' && entry.sessionId === id && !entry.revoked)
        ops.push(operation('rewards', key, reward, { ...reward.data, entry: { ...entry, revoked: true, revokedAt: at } }));
    }
    if (ops.length) store.apply(ops, { receipt });
    return { ok: true, ignored: true };
  }
  const state = type === 'presence' ? payload.state : session.state ?? 'open';
  if (!['open','working','idle','blocked','done','dormant','closed','unobserved'].includes(state)) throw problem(422, 'invalid_session_state');
  const browserSeen = kind === 'web' && type === 'presence' && (state === 'open' || state === 'dormant') &&
    Number.isSafeInteger(payload.observedAt) && payload.observedAt > 0 && payload.observedAt <= at + 1000;
  // Delayed startup/open echoes must not resurrect a session from before its verified close.
  if (browserSeen && session.state === 'closed' && session.webCloseEvidence &&
      payload.observedAt <= session.webCloseEvidence.closedAt) return { ok: true, ignored: true };
  const next = { ...session, state };
  if (browserSeen) next.webLastSeenAt = Math.max(session.webLastSeenAt || 0, payload.observedAt);
  if (kind === 'web' && type === 'presence' && state === 'closed' && closeProof) next.webCloseEvidence = closeProof;
  if (payload.title) next.title = text(payload.title, 250);
  if (payload.url) next.url = text(payload.url, 1200);
  if (payload.agent) next.agent = text(payload.agent, 80);
  if (Number.isFinite(payload.observedAt)) next.observedAt = payload.observedAt;
  if (payload.cursor !== undefined) next.cursor = payload.cursor;
  if (payload.sourceRevision !== undefined) next.sourceRevision = payload.sourceRevision;
  if (payload.focusTarget) {
    next.focusTarget = payload.focusTarget;
    for (const key of ['paneId','sessionId','terminalId'])
      if (typeof payload.focusTarget[key] === 'string') next[key] = payload.focusTarget[key];
  }
  const herdr = kind === 'herdr', enteringWork = herdr && state === 'working' && session.state !== 'working';
  // 2026-12-24: `state` is the agent's own turn; `background` = its command or child still runs after the reply.
  if (herdr && type === 'presence') {
    if (payload.background === true && ['idle', 'done'].includes(state)) next.background = true;
    else delete next.background;
  }
  const endingWork = herdr && session.state === 'working' && ['idle', 'done'].includes(state);
  if (herdr && !old?.data) next.workTracking = true;
  if (herdr && !String(next.sessionId || '').startsWith('unreported:') &&
      (state === 'working' || session.state === 'working'))
    next.firstWorkingAt ??= session.workStartedAt ?? session.observedAt ?? next.observedAt ?? at;
  if (enteringWork) { next.workStartedAt = next.observedAt ?? at; next.workStartOrdinal = session.messageOrdinal ?? 0; }
  if (endingWork) next.finishedWorkRound = (session.finishedWorkRound ?? 0) + 1;
  // 12-04: cachebeat wakes idle Claude panes every ~50 min for a 1-2 s "." turn that never reaches the
  // transcript. Such a round is not a reply: no completion card, no latestReplyAt bump.
  const heartbeat = endingWork && state === 'idle' && Number.isFinite(session.workStartedAt) &&
    (next.observedAt ?? at) - session.workStartedAt < 5000 &&
    Number.isFinite(session.workStartOrdinal) && (session.messageOrdinal ?? 0) <= session.workStartOrdinal;
  const pendingId = 'reply:' + id;
  const pending = store.row('meta', pendingId), cardId = session.nodeId || `session:${id}`;
  const stored = store.row('nodes', cardId), ops = [];
  const card = state !== 'closed' && old?.data?.state === 'closed' && stored && !stored.data
    ? readCold(store, coldDirectory, cardId) ?? stored : stored;
  // 2026-11-21 user rule: a card still named after the agent default ("claude") takes the session's
  // real title, so rewards and the overlay show the task name instead of the harness name.
  // 2026-11-27: a web card whose name was only copied from the page title (no user or AI title) follows
  // the page title. Switching chats in one tab used to name the new card after the previous chat.
  const newTitle = cleanSessionTitle(next.title);
  const copiedTitle = kind === 'web' && card?.data && !card.data.auto?.title &&
    card.data.source?.conversationId === id && cleanSessionTitle(session.title) === String(card.data.title ?? '').trim();
  const retitle = card?.data && !card.data.user?.title && (placeholderTitle(card.data.title) || copiedTitle) &&
    !placeholderTitle(newTitle) && newTitle !== card.data.title ? newTitle : null;
  const cardData = retitle ? { ...card.data, title: retitle } : card?.data;
  // 2026-11-21 user rule: a Herdr agent going to sleep (dormant) counts as finished, like closing it.
  // Only the transition into dormant counts, so agents already asleep are not paid retroactively.
  const herdrSleep = kind === 'herdr' && state === 'dormant' && old?.data?.state !== 'dormant';
  const wasDone = old?.data?.state === 'closed' || (kind === 'herdr' && old?.data?.state === 'dormant');
  // 2026-11-21: a Herdr pane swaps session ids on startup ("unreported:term_*" -> real id) and on
  // resume / clear; the old id then shows up as closed. A session with no captured message did no work,
  // so its closing is not a finished task (it produced "完成任务：claude" rewards and fake +1s).
  const phantom = isPhantomHerdr(next, cardData);
  const hasMessages = type === 'capture' && Array.isArray(payload.messages) && payload.messages.length > 0;
  const isActiveEvent = hasMessages || state === 'working' || !phantom;
  if (herdr && !Number.isFinite(next.firstActiveAt) && isActiveEvent) next.firstActiveAt = next.firstWorkingAt ?? at;
  if ((state === 'closed' || herdrSleep) && phantom) {
    if (pending?.data) ops.push(operation('meta', pendingId, pending, null));
    // Its own empty card (still "claude", nothing in it) is dropped instead of lingering in the inbox.
    if (cardData && cardData.status !== 'completed' && !cardData.user?.deleted &&
        cardData.source?.conversationId === id && placeholderTitle(cardData.title))
      ops.push(operation('nodes', cardId, card, softDeleteCard({ ...cardData, auto: { ...cardData.auto, phantomDeleted: true } }, at)));
    next.closedAt ??= at;
  } else if (state === 'closed' || herdrSleep) {
    if (pending?.data) ops.push(operation('meta', pendingId, pending, null));
    const others = store.db.prepare(`SELECT 1 FROM sessions WHERE node=? AND id<>? AND deleted=0
      AND state IN ('open','working','idle','blocked','done'${kind === 'herdr' ? '' : ",'dormant'"}) LIMIT 1`).get(cardId, id);
    const floor = kind === 'herdr' ? agentDurationTier(store, cardId, at, { id, data: next }) : 'low';
    next.completionTier ??= completionTier(store, cardData, floor);
    const taskId = !wasDone && !next.closedAt ? boundTask(store, id, next) : null;
    const canComplete = cardData && !others && cardData.status !== 'completed' &&
      !protectedFromAutoAcceptance(cardData) && !manualWaitScope(store, cardId);
    if (!wasDone && !next.closedAt && cardData && (canComplete || (taskId && !manualWaitScope(store, cardId))) &&
        (!next.inbox || herdr))
      award(store, ops, cardData, at, floor, { sessionId: id, taskId });
    if (canComplete) {
      // Herdr agents are paid even while still in the inbox (user 2026-11-21: closing an agent = done).
      ops.push(operation('nodes', cardId, card, { ...completeCard(cardData, at), completionSource: 'session-close',
        completionSessionId: id }));
    }
    if (next.inbox) next.inboxAcceptedAt ??= at;
    next.closedAt ??= at;
  } else if (state === 'dormant' && kind === 'herdr') {
    // still asleep: nothing to do
  } else if (!['unobserved','dormant'].includes(state)) {
    if (wasDone) { next.closedAt = null; delete next.completionTier; }
    if (!card?.data && !card) {
      ops.push(operation('nodes', cardId, card, { id: cardId, title: next.title || '未命名会话', summary: '',
        type: 'Task', status: 'unfinished', nodeStatus: 'normal', visible: true, displayOrder: at,
        parentId: null, source: { createdBy: kind, conversationId: id }, user: {}, auto: {}, updatedAt: at }));
    } else if (card?.data?.status === 'completed' && wasDone && card.data.completionSource !== 'task-complete') {
      ops.push(operation('nodes', cardId, card, reopenCard(cardData, at, { automatic: true })));
      if (card.archived) put(store, ops, 'meta', coldKey(cardId), null);
      next.openedAt = at;
      if (isActiveEvent) next.firstActiveAt = at; else delete next.firstActiveAt;
      next.inboxAcceptedAt = null;
    } else if (card?.data?.user?.deleted && wasDone && cardData.source?.conversationId === id &&
               cardData.auto?.phantomDeleted) {
      ops.push(operation('nodes', cardId, card, softDeleteCard({ ...cardData, auto: { ...cardData.auto, phantomDeleted: false } }, at, false)));
      next.openedAt = at;
      if (isActiveEvent) next.firstActiveAt = at; else delete next.firstActiveAt;
    }
  }
  if (retitle && !ops.some(op => op.entity === 'nodes' && op.id === cardId))
    ops.push(operation('nodes', cardId, card, { ...cardData, updatedAt: at }));
  next.nodeId = cardId;
  if (type === 'capture') {
    if (!Array.isArray(payload.messages) || payload.messages.length > 250) throw problem(422, 'invalid_message_batch');
    const capturedAt = Math.max(at, store.now().at + 1);
    const identities = new Set();
    let lastAssistant;
    const minimumReplyTime = herdr && payload.workRound !== undefined && Number.isFinite(next.workStartedAt)
      ? next.workStartedAt - 60_000 : -Infinity;
    for (const entry of payload.messages) {
      const originalId = text(entry?.id, 500);
      if (!originalId || identities.has(originalId) || entry.streaming || !['assistant','user'].includes(entry.role)) continue;
      identities.add(originalId);
      const msgId = JSON.stringify([id, originalId]), old = store.row('messages', msgId);
      const prior = old?.data?.source ?? old?.data;
      if (prior && (entry.role !== 'assistant' || !String(entry.text ?? '').trim() || prior.text === entry.text)) continue;
      let position = Number.isSafeInteger(entry.order) ? entry.order :
        Number.isSafeInteger(entry.locator?.ordinal) ? entry.locator.ordinal : (old?.data?.position ?? next.messageOrdinal ?? 0);
      if (!old && !payload.baseline && !herdr && Number.isFinite(next.messageOrdinal) && position < next.messageOrdinal) {
        position = next.messageOrdinal;
      }
      next.messageOrdinal = Math.max(next.messageOrdinal ?? 0, position + 1);
      const data = { ...entry, sourceId: id, originalId, position, capturedAt };
      ops.push(operation('messages', msgId, old, data));
      if (entry.role === 'assistant') {
        if ((!entry.capturedAt || entry.capturedAt >= minimumReplyTime) &&
            (!lastAssistant || position >= lastAssistant.position)) lastAssistant = data;
        if (kind === 'herdr') next.lastAnswerId = originalId;
      } else if (kind === 'herdr') next.lastUserId = originalId;
    }
    const reviewed = store.row('meta', 'reviewed-reply:' + id)?.data;
    const lastReply = pending?.data?.value ?? reviewed?.value;
    const round = pending?.data?.value?.workRound;
    const sameRound = herdr && round !== undefined && round === payload.workRound && round === next.finishedWorkRound;
    const legacyDone = herdr && payload.workRound === undefined && !next.finishedWorkRound && state === 'done';
    // 2026-11-19: an agent reply only needs the user while Herdr still says done (unseen).
    // idle means the user already looked at the pane; working means they continued it.
    if (lastAssistant && String(lastAssistant.text ?? '').trim() && !payload.baseline &&
        !['dormant','closed'].includes(state) && (!herdr || legacyDone || sameRound) &&
        (herdr || pending?.data?.value || reviewed?.accepted || lastAssistant.id !== lastReply?.messageId) &&
        (!Number.isFinite(lastReply?.messageOrder) || lastAssistant.position >= lastReply.messageOrder)) {
      const value = {
        nodeId: cardId, conversationId: id, title: card?.data?.title || next.title,
        sourceKind: kind === 'herdr' ? 'agent' : 'web', section: 'attention',
        status: herdr ? 'done' : 'web_reply', messageId: sameRound ? lastReply.messageId : lastAssistant.id,
        completedAt: sameRound ? lastReply.completedAt : at,
        ...(sameRound ? { workRound: round, contentMessageId: lastAssistant.id } : {}),
        messageOrder: lastAssistant.position, preview: String(lastAssistant.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
        frozen: !!card?.data?.user?.frozen,
      };
      ops.push(operation('meta', pendingId, pending, { value: { ...value, ...replyDetails(value, next, card?.data) } }));
      next.latestReplyAt = at;
    }
  }
  if (endingWork && !heartbeat) {
    const value = { nodeId: cardId, conversationId: id, title: next.title, sourceKind: 'agent',
      section: 'attention', status: 'done', messageId: `work-round:${next.finishedWorkRound}`,
      workRound: next.finishedWorkRound, completedAt: at, preview: '已完成，未读到回复原文',
      frozen: !!cardData?.user?.frozen };
    ops.push(operation('meta', pendingId, pending, { value: { ...value, ...replyDetails(value, next) } }));
    next.latestReplyAt = at;
  } else if (state === 'blocked' && pending?.data?.value?.status !== 'blocked') {
    const value = { nodeId: cardId, conversationId: id,
      title: next.title, sourceKind: 'agent', section: 'attention', status: 'blocked', messageId: `blocked:${at}`, completedAt: at };
    ops.push(operation('meta', pendingId, pending, { value: { ...value, ...replyDetails(value, next, card?.data) } }));
  } else if (herdr && (state === 'working' || (state === 'idle' && session.state === 'done')) && pending?.data) {
    ops.push(operation('meta', pendingId, pending, null)); // seen in Herdr, or the user answered it
  }
  ops.push(operation('sessions', id, old, next));
  // nativeTaskId comes only from the revision-checked /herdr/accept route, never from presence payload.
  if (nativeTaskId) {
    // closeHerdr can publish an ordinary close before its HTTP receipt returns.
    // Upgrade only that same session's completed card, never other closed cards.
    const raced = cardId === nativeTaskId && cardData?.status === 'completed' &&
      cardData.completionSource === 'session-close' && cardData.completionSessionId === id &&
      !cardData.ratingAcceptance && !ops.some(op => op.entity === 'nodes' && op.id === cardId);
    if (raced) ops.push(operation('nodes', cardId, card, { ...cardData }));
    markRatingAcceptance(ops, raced ? cardData.acceptedAt : at, { payload: {}, nativeTaskId });
  }
  const result = store.apply(ops, { atomic: true, receipt });
  return { ok: result.results.every(row => row.ok), ...result };
}
