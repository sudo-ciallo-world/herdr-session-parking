export function taskContext(store, id, afterBySource = {}, maxNodes = 160, maxMessages = 250, quick = false) {
  const root = store.row('nodes', id);
  if (!root?.data) return null;
  const nodes = [{ id, ...root }], seen = new Set([id]);
  const children = store.db.prepare(`SELECT id,version,data FROM nodes WHERE deleted=0 AND visible=1 AND parent=?
    ORDER BY json_extract(data,'$.displayOrder'),id LIMIT ?`);
  let parent = root.data.parentId;
  while (parent && nodes.length < maxNodes && !seen.has(parent)) {
    const row = store.row('nodes', parent);
    if (!row?.data) break;
    seen.add(parent); nodes.push({ id: parent, ...row, contextOnly: true }); parent = row.data.parentId;
  }
  const visit = [id];
  for (let i = 0; i < visit.length && nodes.length < maxNodes; i++) {
    for (const row of children.all(visit[i], maxNodes - nodes.length)) {
      if (seen.has(row.id)) continue;
      seen.add(row.id); visit.push(row.id);
      nodes.push({ id: row.id, version: row.version, data: JSON.parse(row.data) });
    }
  }
  const sources = new Set(), bindings = {}, sessionVersions = {};
  const byNode = store.db.prepare('SELECT id,version FROM sessions WHERE node=? AND deleted=0');
  const edges = new Map();
  const bySource = store.db.prepare('SELECT id,version,data FROM edges WHERE deleted=0 AND source=?');
  const byTarget = store.db.prepare('SELECT id,version,data FROM edges WHERE deleted=0 AND target=?');
  const outOfScope = store.db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE deleted=0 AND parent=?');
  for (const node of nodes) {
    for (const { id, version } of byNode.all(node.id)) {
      sources.add(id); bindings[id] = { taskId: node.id }; sessionVersions[id] = version;
    }
    if (node.data.source?.conversationId) sources.add(node.data.source.conversationId);
    if (node.contextOnly) continue;
    for (const stmt of [bySource, byTarget]) {
      for (const row of stmt.all(node.id)) if (!edges.has(row.id))
        edges.set(row.id, { id: row.id, version: row.version, data: JSON.parse(row.data) });
    }
    node.childCount = outOfScope.get(node.id).n;
  }
  const messages = [], through = { ...afterBySource }, sourceHeads = {};
  const read = store.db.prepare(`SELECT version,id,data,position FROM messages WHERE deleted=0 AND source=?
    AND position>? ORDER BY position,id LIMIT ?`);
  const head = store.db.prepare(`SELECT position,id,version FROM messages WHERE deleted=0 AND source=?
    ORDER BY position DESC,id DESC LIMIT 1`);
  // A long session over budget keeps its opening (what the task is) and its
  // newest messages (where it stands now); the middle is dropped. Incremental
  // reads (afterBySource) keep the plain oldest-first order.
  const count = store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE deleted=0 AND source=? AND position>?');
  const tail = store.db.prepare(`SELECT version,id,data,position FROM messages WHERE deleted=0 AND source=?
    AND position>? ORDER BY position DESC,id DESC LIMIT ?`);
  const OPENING = 30;
  for (const source of sources) {
    if (quick) continue;
    sourceHeads[source] = head.get(source) ?? null;
    const budget = maxMessages - messages.length;
    if (budget <= 0) continue;
    const after = Number(afterBySource[source] ?? -1);
    let rows = read.all(source, after, budget);
    if (afterBySource[source] === undefined && budget > OPENING * 2 && count.get(source, after).n > budget) {
      const opening = read.all(source, after, OPENING);
      const last = opening.at(-1).position;
      rows = [...opening, ...tail.all(source, last, budget - OPENING).reverse()];
    }
    for (const { id, version, data, position } of rows) {
      messages.push({ id, version, source, position, data: JSON.parse(data) });
      through[source] = position;
    }
  }
  return { root: id, nodes, edges: [...edges.values()], bindings, sessionVersions, messages, through, sources: [...sources], sourceHeads };
}
