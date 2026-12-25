import { activeCard } from './acceptance.mjs';
import { placeholderTitle } from './interaction.mjs';
import { displayPriority } from './desktop-priority.mjs';
import { dependencyRows } from './step-sync.mjs';

// 8767「本周计划」(12-23)：按项目聚合，直接用图里的卡，不另存一份任务。
// groups: [{ id, roots:[节点id], picks:[节点id], match:'标题正则', within:节点id, channel:'side' }]，排在前面的先认领。
// 返回每组还开着的 Project/Task（最上层 Task，子任务只计数）和 since 之后验收掉的 Task。只读，不解析整张图。
export function weekProjects(store, groups, since) {
  if (!store.visibleTree) store.taskList();             // 可见树没建过才建一次，之后增量维护
  const { nodes, children } = store.visibleTree, tiers = store.tiers?.() ?? new Map();
  const priority = store.row('meta', 'graph:priority')?.data?.value ?? {}, items = priority.items ?? {};
  const rank = new Map((priority.orderedTaskIds ?? []).map((id, index) => [id, index]));
  const rules = groups.map(g => ({ ...g, own: new Set([...(g.roots ?? []), ...(g.picks ?? [])]), re: g.match ? new RegExp(g.match, 'i') : null }));
  const blocked = new Set(dependencyRows(store).filter(row => row.open).map(row => row.from));   // 前置还没做完
  const cold = new Map();
  const get = id => nodes.get(id)?.data ?? (cold.has(id) ? cold.get(id) : (cold.set(id, store.row('nodes', id)?.data ?? null), cold.get(id)));
  const chain = id => {
    const out = [], seen = new Set();
    for (let at = id, data; at && !seen.has(at) && (data = get(at)); at = data.parentId) { seen.add(at); out.push([at, data]); }
    return out;
  };
  const closed = data => !activeCard(data) || data.user?.accepted || data.nodeStatus === 'resolved';
  const owner = line => rules.find(g => {
    if (line.some(([id]) => g.own.has(id))) return true;
    const cut = g.within ? line.findIndex(([id]) => id === g.within) : -1;
    if (cut < 0) return false;
    const below = line.slice(0, cut);
    return (g.re && below.some(([, d]) => g.re.test(d.title ?? ''))) ||
      (g.channel && below.length > 0 && (below[0][1].user?.goalChannel || items[below[0][0]]?.goalChannel) === g.channel);
  });
  // 一次把 since 以来有回复的会话取出来（走 sessions_reply_at 索引），不逐张卡查。
  const replies = new Map();
  for (const { node, at } of store.db.prepare(`SELECT node,json_extract(data,'$.latestReplyAt') AS at FROM sessions INDEXED BY sessions_reply_at
    WHERE deleted=0 AND json_type(data,'$.latestReplyAt')='integer' AND json_extract(data,'$.latestReplyAt')>=?`).iterate(since))
    if (node && at > (replies.get(node) ?? 0)) replies.set(node, at);
  const result = Object.fromEntries(rules.map(g => [g.id, { nodes: [], done: [] }]));
  const activity = id => {                              // 这张卡和它下面所有卡的会话里，since 以来最近一次回复
    let at = 0; const stack = [id], seen = new Set();
    while (stack.length) {
      const key = stack.pop(); if (seen.has(key)) continue; seen.add(key);
      at = Math.max(at, replies.get(key) ?? 0);
      for (const child of children.get(key) ?? []) if (nodes.get(child)?.data.type === 'Task') stack.push(child);
    }
    return at;
  };
  for (const [id, { data }] of nodes) {
    if (data.type !== 'Task' && data.type !== 'Project') continue;
    const line = chain(id);
    if (line.some(([, d]) => closed(d))) continue;
    if (line.slice(1).some(([, d]) => d.type === 'Task')) continue;
    const group = owner(line);
    if (!group) continue;
    const row = { id, type: data.type, title: data.title, parentId: data.parentId ?? null, root: group.own.has(id) };
    if (data.type === 'Task') {
      if (placeholderTitle(data.title)) continue;
      Object.assign(row, { summary: (data.summary ?? '').slice(0, 220), tier: tiers.get(id) ?? displayPriority(data, items[id]) ?? null,
        rank: rank.get(id) ?? null, waiting: data.status === 'waiting', blocked: blocked.has(id), activeAt: activity(id), updatedAt: data.updatedAt ?? 0,
        subs: [...(children.get(id) ?? [])].filter(k => nodes.get(k)?.data.type === 'Task').length });
    }
    result[group.id].nodes.push(row);
  }
  const done = store.db.prepare(`SELECT id,json_extract(data,'$.title') AS title,json_extract(data,'$.acceptedAt') AS at FROM nodes INDEXED BY nodes_cold
    WHERE deleted=0 AND status='completed' AND json_type(data,'$.acceptedAt')='integer'
      AND json_extract(data,'$.acceptedAt')>=? AND json_extract(data,'$.type')='Task' ORDER BY 3 DESC`);
  const finished = done.all(since), ids = new Set(finished.map(row => row.id));
  for (const row of finished) {
    if (placeholderTitle(row.title)) continue;
    const line = chain(row.id);
    if (line.slice(1).some(([id]) => ids.has(id))) continue;   // 随父卡一起收掉的子卡不单列
    const group = owner(line);
    if (group) result[group.id].done.push({ id: row.id, title: row.title, at: row.at });
  }
  return result;
}
