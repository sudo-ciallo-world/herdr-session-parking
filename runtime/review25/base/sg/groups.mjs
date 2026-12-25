const types = new Map([['Question', 'question'], ['Hypothesis', 'question'],
  ['Conclusion', 'conclusion'], ['Decision', 'conclusion'], ['NextAction', 'next']]);
const containers = new Set(['Task', 'Project', 'Goal', 'Branch']);
const categoryRoots = new Set(['Task', 'Branch']);
const legacyType = data => data.type ?? data.user?.type ?? data.auto?.type;
const legacyStatus = data => data.nodeStatus ?? data.user?.status ?? data.auto?.status ?? data.status;
export function nodeKind(data) { return types.get(legacyType(data)) ?? null; }
export function nodeState(data) {
  return data.user?.frozen || legacyStatus(data) === 'parked' ? 'frozen'
    : legacyStatus(data) === 'resolved' ? 'completed' : 'unfinished';
}

const kept = data => !data.user?.deleted && !data.user?.mergedInto && !data.auto?.mergedInto && !data.auto?.replaced &&
  legacyStatus(data) !== 'merged';
const ends = edge => [edge.from ?? edge.source, edge.to ?? edge.target];
const groupEdge = edge => ['parent_of', 'derived_from', 'supports', 'resolves'].includes(edge.type);
const header = row => ({ id: row.id, title: row.data.title ?? '' });
const detail = row => ({ ...header(row), summary: row.data.summary ?? '' });
function sourceLabel(data) {
  const source = data.source ?? {};
  return source.label || source.agent || ({
    herdr: 'Agent', web: '网页', desktop: 'FocusFlow', inbox: '收件箱', daily: '每日任务',
    user: '手动', manual: '手动', ai: 'AI',
  })[source.kind ?? source.createdBy] || (String(source.conversationId ?? '').startsWith('herdr:') ? 'Agent'
    : source.conversationId || source.url ? '网页' : 'Session Graph');
}

export function projectGroups(taskId, rows, edges) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const root = byId.get(taskId);
  if (!root || !containers.has(legacyType(root.data))) return null;
  const parents = new Map(), linked = new Map(), children = new Map();
  const add = (map, from, to) => {
    if (!map.has(from)) map.set(from, []);
    map.get(from).push(to);
  };
  const ordered = [...rows].sort((a, b) => (a.data.displayOrder ?? 0) - (b.data.displayOrder ?? 0) || a.id.localeCompare(b.id));
  for (const row of ordered) {
    const parent = row.id !== taskId && row.data.parentId;
    if (byId.has(parent)) { parents.set(row.id, parent); add(children, parent, row.id); }
  }
  for (const { data } of edges) {
    const [from, to] = ends(data);
    if (!byId.has(from) || !byId.has(to) || from === to) continue;
    const a = nodeKind(byId.get(from).data), b = nodeKind(byId.get(to).data);
    if (data.type === 'parent_of') add(linked, from, to);
    else if (data.type === 'derived_from') add(linked, to, from);
    else if (['resolves', 'supports'].includes(data.type) && (a === 'question') !== (b === 'question'))
      add(linked, a === 'question' ? from : to, a === 'question' ? to : from);
  }

  // Parentage takes precedence. A question always starts its own group,
  // including a question reached through an earlier conclusion or action.
  const owners = new Map(), questions = ordered.filter(row => nodeKind(row.data) === 'question');
  for (const { id } of questions) owners.set(id, id);
  function nearest(id, parentsOf, cache) {
    const trail = new Set();
    while (id && !cache.has(id) && !trail.has(id)) {
      trail.add(id);
      id = parentsOf.get(id);
    }
    const result = cache.get(id) ?? null;
    for (const key of trail) cache.set(key, result);
    return result;
  }
  for (const { id } of ordered) nearest(id, parents, owners);
  const queue = ordered.filter(({ id }) => owners.get(id)).map(({ id }) => id);
  for (const id of queue) {
    for (const target of [...(children.get(id) ?? []), ...(linked.get(id) ?? [])]) {
      if (target === taskId || owners.get(target)) continue;
      owners.set(target, owners.get(id));
      queue.push(target);
    }
  }
  const categories = new Map([[taskId, root.data.title || '未分类']]);
  for (const { id, data } of ordered) if (categoryRoots.has(legacyType(data)) && data.title) categories.set(id, data.title);
  const categoryOf = row => {
    const label = row.data.auto?.category;
    return { category: (typeof label === 'string' && label.trim()) || nearest(parents.get(row.id), parents, categories) ||
      root.data.title || '未分类', optional: row.data.auto?.optional === true };
  };
  const groups = new Map(questions.map(row => [row.id, { id: row.id, title: row.data.title ?? '', ...categoryOf(row),
    status: nodeState(row.data), question: detail(row), conclusions: [], next: [] }]));
  for (const row of ordered) {
    const kind = nodeKind(row.data), owner = owners.get(row.id);
    if (kind !== 'conclusion' && kind !== 'next') continue;
    let group = groups.get(owner);
    if (!group && kind === 'next') {
      group = groups.get(null);
      if (!group) groups.set(null, group = { id: null, title: '其他下一步', category: root.data.title || '未分类',
        optional: false, status: 'unfinished', question: null, conclusions: [], next: [] });
    }
    if (!group) continue;
    if (kind === 'conclusion') group.conclusions.push(detail(row));
    else group.next.push({ ...detail(row), status: nodeState(row.data), sourceLabel: sourceLabel(row.data), version: row.version });
  }
  const result = { taskId, active: [], completed: [], frozen: [] };
  for (const group of [...groups.values()].sort((a, b) => Number(a.optional) - Number(b.optional))) {
    const completedNext = group.next.filter(step => step.status === 'completed').length;
    const counts = { conclusions: group.conclusions.length, next: group.next.length, completedNext };
    if (group.id === null && completedNext === counts.next) group.status = 'completed';
    else if (group.id === null && group.next.every(step => step.status === 'frozen')) group.status = 'frozen';
    else if (group.status === 'completed' && completedNext !== counts.next) group.status = 'unfinished';
    if (group.status === 'completed') {
      const { id, title, category, optional, status } = group;
      result.completed.push({ id, title, category, optional, status, counts });
    } else result[group.status === 'frozen' ? 'frozen' : 'active'].push({ ...group, counts });
  }
  return result;
}

function nextOnly(value) {
  const titles = ({ id, title }) => ({ id, title });
  const clipped = group => ({ ...group, question: group.question && titles(group.question),
    conclusions: group.conclusions.map(titles), next: group.next.filter(step => step.status === 'unfinished') });
  return { ...value, active: value.active.map(clipped), frozen: value.frozen.map(clipped) };
}

export class GroupReads {
  cache = new Map();
  nodes = new Map();
  children = new Map();
  edges = new Map();
  bySource = new Map();

  constructor(db) {
    // Scan sequentially once at startup. A cache miss never touches SQLite.
    const nodes = db.prepare(`SELECT id,version,data FROM nodes WHERE deleted=0 AND
      (visible=1 OR status='completed' OR coalesce(json_extract(data,'$.type'),
        json_extract(data,'$.user.type'),json_extract(data,'$.auto.type')) IN ('Task','Project','Goal','Branch'))`);
    for (const { id, version, data } of nodes.iterate()) this.keepNode(id, version, JSON.parse(data));
    const edges = db.prepare(`SELECT id,data FROM edges WHERE deleted=0 AND json_extract(data,'$.type') IN
      ('parent_of','derived_from','supports','resolves')`);
    for (const { id, data } of edges.iterate()) this.keepEdge(id, JSON.parse(data));
  }

  addTo(index, key, id) {
    if (!index.has(key)) index.set(key, new Set());
    const ids = index.get(key);
    ids.add(id);
    // Retain the SQLite index's ID order for deterministic graph walks.
    this.orders.delete(ids);
  }
  dropFrom(index, key, id) {
    const ids = index.get(key);
    if (!ids?.delete(id)) return;
    this.orders.delete(ids);
    if (!ids.size) index.delete(key);
  }
  orders = new WeakMap();
  ordered(ids) {
    if (!ids) return [];
    if (!this.orders.has(ids)) {
      this.orders.set(ids, [...ids].sort((a, b) => {
        if (!/[\uD800-\uDFFF]/.test(a) && !/[\uD800-\uDFFF]/.test(b)) return a < b ? -1 : a > b ? 1 : 0;
        return Buffer.compare(Buffer.from(a), Buffer.from(b));
      }));
    }
    return this.orders.get(ids);
  }
  keepNode(id, version, data) {
    const previous = this.nodes.get(id);
    const visible = data && (data.visible !== false || data.status === 'completed');
    const parent = visible && typeof data.parentId === 'string' ? data.parentId : null;
    if (previous?.parent != null && previous.parent !== parent) this.dropFrom(this.children, previous.parent, id);
    if (parent != null && previous?.parent !== parent) this.addTo(this.children, parent, id);
    const type = data && legacyType(data);
    if (!data || (!visible && !containers.has(type))) { this.nodes.delete(id); return; }
    this.nodes.set(id, { id, version, parent, kept: kept(data), data: {
      type, parentId: data.parentId, title: data.title, summary: data.summary, displayOrder: data.displayOrder,
      nodeStatus: legacyStatus(data), user: data.user?.frozen ? { frozen: true } : undefined,
      auto: { category: data.auto?.category, optional: data.auto?.optional },
      source: nodeKind(data) === 'next' ? { label: sourceLabel(data) } : undefined,
    } });
  }
  keepEdge(id, data) {
    const previous = this.edges.get(id);
    const source = data && groupEdge(data) && (typeof data.from === 'string' ? data.from : data.source);
    if (previous && previous.source !== source) this.dropFrom(this.bySource, previous.source, id);
    if (typeof source !== 'string') { this.edges.delete(id); return; }
    if (previous?.source !== source) this.addTo(this.bySource, source, id);
    const target = typeof data.to === 'string' ? data.to : data.target;
    const [from, to] = ends(data);
    this.edges.set(id, { source, target, data: { from, to, type: data.type } });
  }
  update(rows, changedTasks) {
    for (const { entity, id, after_json } of rows) {
      if (entity !== 'nodes' && entity !== 'edges') continue;
      const { version, data } = JSON.parse(after_json);
      if (entity === 'nodes') this.keepNode(id, version, data);
      else this.keepEdge(id, data);
    }
    for (const task of changedTasks) this.cache.delete(task);
  }
  taskRows(taskId) {
    const root = this.nodes.get(taskId);
    if (!root?.kept || !containers.has(legacyType(root.data))) return null;
    const visited = new Set([taskId]), rows = [];
    for (const id of visited) {
      const row = this.nodes.get(id);
      if (row?.kept) rows.push(row);
      for (const child of this.ordered(this.children.get(id))) visited.add(child);
    }
    const scope = new Set(rows.map(row => row.id)), edges = [];
    for (const { id } of rows) {
      for (const key of this.ordered(this.bySource.get(id))) {
        const edge = this.edges.get(key);
        if (scope.has(edge.target)) edges.push(edge);
      }
    }
    return { rows, edges };
  }

  read(taskId, clip, wire = false) {
    let cached = this.cache.get(taskId);
    if (cached) this.cache.delete(taskId);
    else {
      const input = this.taskRows(taskId);
      if (!input) return null;
      cached = { value: projectGroups(taskId, input.rows, input.edges) };
    }
    this.cache.set(taskId, cached);
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value);
    const value = clip ? (cached.clipped ??= nextOnly(cached.value)) : cached.value;
    if (!wire) return value;
    const key = clip ? 'clippedWire' : 'valueWire';
    return cached[key] ??= Buffer.from(JSON.stringify(value));
  }
}

// Record both sides of a move. Parent lookups are shared across the whole
// transaction, and a content-only update never walks the task's descendants.
export function affectedGroups(rows, node) {
  const before = new Map(), after = new Map(), edges = [];
  for (const row of rows) {
    if (row.entity !== 'nodes' && row.entity !== 'edges') continue;
    const old = JSON.parse(row.before_json)?.data;
    const next = JSON.parse(row.after_json)?.data;
    if (row.entity === 'edges') { edges.push([old, next]); continue; }
    if (!before.has(row.id)) before.set(row.id, old);
    after.set(row.id, next);
  }
  const tasks = new Set(), unchanged = new Map();
  const dataFor = (id, versions) => {
    if (versions.has(id)) return versions.get(id);
    if (!unchanged.has(id)) unchanged.set(id, node(id));
    return unchanged.get(id);
  };
  function collect(id, versions, visited) {
    while (id && !visited.has(id)) {
      visited.add(id);
      const data = dataFor(id, versions);
      if (!data) break;
      if (containers.has(legacyType(data))) tasks.add(id);
      id = data.parentId;
    }
  }
  const visited = [new Set(), new Set()];
  for (const id of before.keys()) {
    collect(id, before, visited[0]); collect(id, after, visited[1]);
  }
  for (const [old, next] of edges) {
    for (const [edge, versions] of [[old, before], [next, after]]) {
      if (!edge || !groupEdge(edge)) continue;
      const [from, to] = ends(edge), ancestors = new Set(), seen = new Set();
      let id = from;
      while (id && !ancestors.has(id)) {
        ancestors.add(id);
        id = dataFor(id, versions)?.parentId;
      }
      id = to;
      while (id && !seen.has(id)) {
        seen.add(id);
        const data = dataFor(id, versions);
        if (!data) break;
        if (ancestors.has(id) && containers.has(legacyType(data))) tasks.add(id);
        id = data.parentId;
      }
    }
  }
  return [...tasks].sort();
}
