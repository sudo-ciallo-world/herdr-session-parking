// 悬浮窗主任务用的任务树：和扩展主面板「没做完」视图同一套规则，只给一个任务下面的卡。
// 规则（与扩展 graph.js / graph-core.js 对齐）：
//   只留来源对话还开着的卡，以及用户自己建的卡；它们的上级一起留；
//   已验收的整枝不显示；问题/结论/下一步已解决的收起来只计数，下面没做完的接到最近一张还显示的卡上；
//   同一个任务下面只按做事顺序排，前置任务排在等它的任务前面。
import { nameUntitled, openWebTab } from './ui-reads.mjs';
import { dependencyRows } from './step-sync.mjs';

const OWN = new Set(['desktop', 'user', 'inbox']);
const WEIGHT = { extreme: 4, high: 3, medium: 2, low: 1 };
const typeOf = data => data.user?.type ?? data.type;
const isTask = data => ['Task', 'Project'].includes(typeOf(data));
const statusOf = data => data.user?.status || data.auto?.status || 'normal';
const settled = data => !isTask(data) && (data.user?.accepted === true || statusOf(data) === 'resolved');
const closed = data => isTask(data) && (data.user?.accepted === true || statusOf(data) === 'resolved');
const hidden = data => Boolean(data.user?.deleted || data.user?.mergedInto || data.auto?.mergedInto ||
  data.auto?.agentEmpty || data.auto?.replaced);
const orderOf = data => Number(data.user?.order ?? data.displayOrder ?? data.auto?.order) || 0;

// 悬浮窗问「这几张卡后来怎样了」：accepted 用户验收过，resolved AI 判定已解决，gone 删了或并走了，open 还没做完。
export function cardStates(store, ids) {
  return Object.fromEntries(ids.map(id => {
    const data = store.row('nodes', id)?.data;
    return [id, !data || hidden(data) ? 'gone' : data.user?.accepted === true ? 'accepted' :
      settled(data) || closed(data) ? 'resolved' : 'open'];
  }));
}

/** 从 `starts` 往下，和主面板「没做完」同一条规则：哪些卡没被收掉（scope），其中哪些该显示（kept）。 */
function openCards(store, starts, stopAt, tasksOnly = false) {
  const { nodes, children } = store.visibleTree;
  const sessions = store.readRows(`SELECT id,version,data FROM sessions INDEXED BY sessions_state WHERE deleted=0
    AND source IN ('herdr','web') AND state IN ('open','working','idle','blocked','done','dormant')`);
  const live = new Set(), current = new Set();
  for (const { id, data } of sessions) {
    if (data.state === 'dormant' || data.hasTask === false || (data.source === 'web' && !openWebTab(data))) continue;
    live.add(id);
    if (data.nodeId) current.add(data.nodeId);
  }

  // 整枝往下走；验收过的任务连同下面都不要，等待中的例外（主面板也一直留着）。
  const scope = [], stack = [...starts], seen = new Set([stopAt]);
  while (stack.length) {
    const id = stack.pop(), row = nodes.get(id);
    if (seen.has(id) || !row) continue;
    seen.add(id);
    if (hidden(row.data) || closed(row.data)) continue;
    scope.push(id);
    stack.push(...children.get(id) ?? []);
  }
  const refsOf = store.db.prepare('SELECT data FROM meta WHERE id=? AND deleted=0');
  const kept = new Set();
  // 只要任务时：先看任务自己，再看下面的卡；上级已经定下要留的，就不用再翻这张卡的来源。
  const order = tasksOnly ? [...scope.filter(id => isTask(nodes.get(id).data)), ...scope.filter(id => !isTask(nodes.get(id).data))] : scope;
  for (const id of order) {
    const { data } = nodes.get(id);
    if (kept.has(id) || tasksOnly && !isTask(data) && kept.has(data.parentId)) continue;
    const saved = refsOf.get('refs:' + id);
    const refs = [...data.user?.messageRefs ?? [], ...(saved ? JSON.parse(saved.data).refs : data.auto?.messageRefs) ?? []];
    if (!(OWN.has(data.source?.createdBy) || current.has(id) || data.status === 'waiting' ||
      refs.some(ref => ref?.messageId && live.has(ref.conversationId)))) continue;
    for (let at = id; at && at !== stopAt && !kept.has(at); at = nodes.get(at)?.data.parentId) kept.add(at);
  }
  return { sessions, scope, kept };
}

const namesOf = (store, rows, sessions) => {
  // 会话卡常常还叫「未命名节点」，用和主面板同一套起名规则。
  const names = { nodes: Object.fromEntries(rows) };
  nameUntitled(store, names, sessions);
  return (id, data) => data.user?.title || names.nodes[id]?.auto?.title || data.title || '未命名节点';
};

/** 能拿来当前置的任务：主面板里没做完的任务和项目，带上它属于哪个项目。只装别的项目的分类不算任务。 */
export function taskChoices(store) {
  store.tree();
  const { nodes } = store.visibleTree;
  const top = [...nodes].filter(([, row]) => !nodes.has(row.data.parentId)).map(([id]) => id);
  const { sessions, scope, kept } = openCards(store, top, null, true);
  const folders = new Set(scope.filter(id => typeOf(nodes.get(id).data) === 'Project').map(id => nodes.get(id).data.parentId));
  const tasks = scope.filter(id => kept.has(id) && isTask(nodes.get(id).data) && !folders.has(id)).map(id => [id, nodes.get(id).data]);
  const titleOf = namesOf(store, tasks, sessions), tiers = store.tiers();
  const rank = new Map((store.priorityValue().orderedTaskIds ?? []).map((id, index) => [id, index]));
  const place = id => rank.get(id) ?? Number.MAX_SAFE_INTEGER;
  return tasks.map(([id, data]) => {
    const under = [];
    for (let at = data.parentId; nodes.has(at) && under.length < 50; at = nodes.get(at).data.parentId) under.push(at);
    const project = under.find(at => isTask(nodes.get(at).data) && !folders.has(at)) ?? under.at(-1);
    return { id, title: titleOf(id, data).slice(0, 200), tier: tiers.get(id) ?? '',
      ...(project && { under, project: titleOf(project, nodes.get(project).data).slice(0, 80) }),
      ...(data.status === 'waiting' && { waiting: true }) };
  }).sort((a, b) => Number(!!a.waiting) - Number(!!b.waiting) || (WEIGHT[b.tier] ?? 0) - (WEIGHT[a.tier] ?? 0) || place(a.id) - place(b.id) || (a.id < b.id ? -1 : 1));
}

export function taskTree(store, taskId) {
  store.tree();
  const { nodes, children } = store.visibleTree, root = nodes.get(taskId);
  if (!root || !isTask(root.data)) return null;
  const { sessions, scope, kept } = openCards(store, children.get(taskId) ?? [], taskId);

  const settledCount = new Map(), shown = new Map();
  for (const id of scope) {
    if (!kept.has(id)) continue;
    const { data } = nodes.get(id);
    if (!settled(data)) { shown.set(id, data); continue; }
    let owner = data.parentId;
    while (owner && owner !== taskId && !isTask(nodes.get(owner)?.data ?? {})) owner = nodes.get(owner)?.data.parentId;
    settledCount.set(owner, (settledCount.get(owner) ?? 0) + 1);
  }
  const parentOf = id => {
    let parent = nodes.get(id).data.parentId;
    while (parent && parent !== taskId && !shown.has(parent)) parent = nodes.get(parent)?.data.parentId;
    return parent && parent !== taskId ? parent : null;
  };

  const titleOf = namesOf(store, [...shown], sessions);

  // 步骤按来源会话挂到对应任务，会话已经关了也要认得出。
  const bySession = store.db.prepare('SELECT id FROM sessions WHERE node=? AND deleted=0');
  const sourcesOf = id => bySession.all(id).map(row => row.id);

  const priority = store.priorityValue(), tiers = store.tiers();
  const rank = new Map((priority.orderedTaskIds ?? []).map((id, index) => [id, index]));
  const dependencies = dependencyRows(store), first = new Map();
  for (const row of dependencies) if (row.open) first.set(row.from, [...first.get(row.from) ?? [], row.to]);

  const groups = new Map();
  for (const id of shown.keys()) {
    const parent = parentOf(id);
    groups.set(parent, [...groups.get(parent) ?? [], id]);
  }
  const cards = [];
  const walk = parent => {
    const ids = groups.get(parent) ?? [], ownerType = typeOf(nodes.get(parent ?? taskId).data);
    const manual = ids.some(id => shown.get(id).user?.manualOrder === true);
    const last = id => shown.get(id).status === 'waiting' || shown.get(id).user?.frozen || statusOf(shown.get(id)) === 'parked' ? 1 : 0;
    const weight = id => ownerType === 'Task' ? 0 : WEIGHT[tiers.get(id)] ?? 0;
    const place = id => manual ? 0 : rank.get(id) ?? Number.MAX_SAFE_INTEGER;
    ids.sort((a, b) => last(a) - last(b) || weight(b) - weight(a) || place(a) - place(b) ||
      orderOf(shown.get(a)) - orderOf(shown.get(b)) || (a < b ? -1 : 1));
    const placed = new Set(), sorted = [];
    const put = id => {
      if (placed.has(id)) return;
      placed.add(id);
      for (const before of manual ? [] : first.get(id) ?? []) if (ids.includes(before)) put(before);
      sorted.push(id);
    };
    ids.forEach(put);
    for (const id of sorted) {
      const data = shown.get(id), task = isTask(data);
      cards.push({ id, type: typeOf(data), title: titleOf(id, data).slice(0, 300), parent,
        ...(task && { tier: tiers.get(id) ?? '' }), ...(task && settledCount.has(id) && { settled: settledCount.get(id) }),
        ...(data.status === 'waiting' && { waiting: true }),
        ...((data.user?.frozen || statusOf(data) === 'parked') && { frozen: true }),
        ...(task && { sources: sourcesOf(id) }) });
      walk(id);
    }
  };
  walk(null);
  return { taskId, title: titleOf(taskId, root.data), settled: settledCount.get(taskId) ?? 0, cards,
    sources: sourcesOf(taskId),
    before: dependencies.filter(row => row.from === taskId && row.title).map(({ to, title, open, waiting }) => ({ id: to, title, open, waiting })),
    after: dependencies.filter(row => row.to === taskId && row.open).map(({ from }) =>
      ({ id: from, title: store.row('nodes', from)?.data?.title ?? '' })) };
}
