import { displayPriority } from './desktop-priority.mjs';
import { inheritTiers } from './priority-inherit.mjs';
const STRUCTURAL = new Set(['Project', 'Goal', 'Task', 'Branch']);

// 每张 Project/Task 实际按哪一档看待（规则见 priority-inherit.mjs）。get 给出卡片，items 是 AI 的原始判断。
export function effectiveTiers(nodes, items = {}, excluded = []) {
  const rows = [], dropped = new Set(excluded);
  for (const [id, data] of nodes) {
    if (!data || !STRUCTURAL.has(data.type)) continue;
    rows.push({ id, type: data.type, parent: data.parentId ?? null, ai: items[id]?.importanceTier,
      hand: displayPriority(data, null), channel: data.user?.goalChannel || items[id]?.goalChannel,
      open: !data.user?.accepted && data.nodeStatus !== 'resolved' && data.status !== 'completed' &&
        !dropped.has(id) && items[id]?.decision !== 'exclude',
      waiting: data.status === 'waiting' });
  }
  return inheritTiers(rows);
}
const isVisible = data => data && data.visible !== false && ['unfinished', 'waiting'].includes(data.status ?? 'unfinished');
const end = (preferred, alternate) => typeof preferred === 'string' ? preferred : typeof alternate === 'string' ? alternate : null;
const endpoints = data => [end(data.from, data.source), end(data.to, data.target)];
const asRow = ({ id, version, data }) => ({ id, version, data: JSON.parse(data) });
const briefCandidate = data => ['Task', 'Project', 'Goal', 'Branch'].includes(data.type) &&
  !data.user?.hidden && !data.user?.accepted;
const comma = Buffer.from(','), edgePrefix = Buffer.from('],"edges":['), suffix = Buffer.from(']}');
const compactNode = ({ id, version, data }) => ({ id, version, data: {
  type: data.type, status: data.status, nodeStatus: data.nodeStatus ?? data.user?.status ?? data.auto?.status ?? 'normal',
  parentId: data.parentId, title: data.title,
  summary: data.summary?.slice(0, 250), displayOrder: data.displayOrder,
  waiting: data.user?.waiting, frozen: data.user?.frozen,
} });
const compactEdge = ({ id, version, data }) => {
  const [from, to] = endpoints(data);
  return { id, version, data: { from, to, type: data.type } };
};

export class VisibleTree {
  constructor(db) {
    this.db = db;
    this.nodes = new Map();
    this.edges = new Map();
    this.incident = new Map();
    this.children = new Map();
    this.connectivity = {};
    this.briefCandidates = new Map();
    this.briefRevision = {};
    this.encodings = [new WeakMap(), new WeakMap()];
    this.parts = [];
    this.edgesBySource = db.prepare('SELECT id,version,data FROM edges WHERE source=? AND deleted=0');
    this.edgesByTarget = db.prepare('SELECT id,version,data FROM edges WHERE target=? AND deleted=0');
    const nodes = db.prepare(`SELECT id,version,data FROM nodes WHERE deleted=0 AND visible=1 AND status IN ('unfinished','waiting')`);
    for (const row of nodes.iterate()) this.keepNode(asRow(row));
    const edges = db.prepare(`SELECT e.id,e.version,e.data FROM nodes n INDEXED BY nodes_visible
      JOIN edges e ON e.source=n.id AND e.deleted=0 JOIN nodes t ON t.id=e.target
      WHERE n.deleted=0 AND n.visible=1 AND n.status IN ('unfinished','waiting')
        AND t.deleted=0 AND t.visible=1 AND t.status IN ('unfinished','waiting')`);
    for (const row of edges.iterate()) this.keepEdge(asRow(row));
  }
  dropParent(row) {
    if (!row) return;
    const key = row.data.parentId ?? null, children = this.children.get(key);
    children?.delete(row.id);
    if (!children?.size) this.children.delete(key);
  }
  keepNode(row) {
    this.dropParent(this.nodes.get(row.id));
    const key = row.data.parentId ?? null;
    if (!this.children.has(key)) this.children.set(key, new Set());
    this.children.get(key).add(row.id);
    this.nodes.set(row.id, row);
    if (briefCandidate(row.data)) this.briefCandidates.set(row.id, row);
    else this.briefCandidates.delete(row.id);
  }
  keepEdge(row) {
    const [a, b] = endpoints(row.data);
    if (!this.nodes.has(a) || !this.nodes.has(b)) return;
    this.edges.set(row.id, row);
    this.parts.length = 0;
    for (const id of [a, b]) {
      if (!this.incident.has(id)) this.incident.set(id, new Set());
      this.incident.get(id).add(row.id);
    }
  }
  dropEdge(id) {
    const previous = this.edges.get(id);
    if (!previous) return;
    this.edges.delete(id);
    this.parts.length = 0;
    for (const node of endpoints(previous.data)) {
      const edges = this.incident.get(node);
      edges?.delete(id);
      if (!edges?.size) this.incident.delete(node);
    }
  }
  update(changes) {
    const newlyVisible = new Set();
    let briefChanged = false;
    for (const change of changes) {
      if (change.entity !== 'nodes') continue;
      const row = { id: change.id, ...JSON.parse(change.after_json) };
      const wasVisible = this.nodes.has(row.id), visible = isVisible(row.data);
      if (STRUCTURAL.has(row.data?.type) || STRUCTURAL.has(this.nodes.get(row.id)?.data.type)) this.tierCache = null;
      if (wasVisible !== visible || (visible && this.nodes.get(row.id)?.data.parentId !== row.data.parentId))
        this.connectivity = {};
      briefChanged ||= this.briefCandidates.has(row.id) || (visible && briefCandidate(row.data));
      // Even an unrelated node can change how its visible children appear in the brief.
      if (!briefChanged && visible !== wasVisible) {
        for (const child of this.children.get(row.id) ?? []) {
          if (this.briefCandidates.has(child)) { briefChanged = true; break; }
        }
      }
      if (visible) {
        if (!wasVisible) newlyVisible.add(row.id);
        this.keepNode(row);
        this.parts.length = 0;
      } else if (wasVisible) {
        this.dropParent(this.nodes.get(row.id));
        this.nodes.delete(row.id);
        this.briefCandidates.delete(row.id);
        this.parts.length = 0;
        newlyVisible.delete(row.id);
        for (const id of this.incident.get(row.id) ?? []) this.dropEdge(id);
      }
    }
    if (briefChanged) this.briefRevision = {};
    for (const change of changes) {
      if (change.entity !== 'edges') continue;
      this.dropEdge(change.id);
      const row = { id: change.id, ...JSON.parse(change.after_json) };
      if (row.data) this.keepEdge(row);
    }
    for (const id of newlyVisible) {
      for (const stmt of [this.edgesBySource, this.edgesByTarget]) {
        for (const row of stmt.iterate(id)) if (!this.edges.has(row.id)) this.keepEdge(asRow(row));
      }
    }
  }
  // 按「优先级表版本 + 结构卡有没有变」缓存；明细卡（问题/结论/下一步）变动不用重算。
  tiers(version, priority) {
    if (this.tierCache?.version !== version) {
      const entries = function* (nodes) { for (const [id, row] of nodes) yield [id, row.data]; };
      const { items, excludedTaskIds } = priority() ?? {};
      this.tierCache = { version, map: effectiveTiers(entries(this.nodes), items, excludedTaskIds) };
    }
    return this.tierCache.map;
  }
  taskList(seq, tiers = new Map(), priorities = {}, full = false) {
    const tasks = [], counts = { unfinished: 0, waiting: 0 };
    for (const [parent, children] of this.children) {
      if (this.nodes.has(parent)) continue;
      for (const id of children) {
        const node = this.nodes.get(id);
        if (!['Task', 'Project'].includes(node.data.type)) continue;
        counts[node.data.status ?? 'unfinished']++;
        const item = priorities[id];
        const priority = tiers.get(id) ?? displayPriority(node.data, item);
        tasks.push({ ...(full ? node : compactNode(node)), children: this.children.get(id)?.size ?? 0,
          priority,
          urgent: item?.urgencyTier === 'high' });
      }
    }
    tasks.sort((a, b) => (a.data.displayOrder ?? 0) - (b.data.displayOrder ?? 0));
    return { seq, tasks, counts };
  }
  // 12-04: after reorganization most work sits inside category Projects, so the priority
  // review reads every main task: a Task or a real (non-category) Project whose parent is a
  // Project or is outside the visible tree. Subtasks under a Task stay with their parent.
  reviewTasks() {
    const tasks = [];
    for (const [id, node] of this.nodes) {
      const type = node.data.type, parent = this.nodes.get(node.data.parentId ?? null);
      if (parent && parent.data.type !== 'Project') continue;
      if (type === 'Task' || (type === 'Project' && !id.startsWith('project:reorg:')))
        tasks.push({ ...node, children: this.children.get(id)?.size ?? 0 });
    }
    return tasks;
  }
  subtree(id, seq) {
    if (!this.nodes.has(id)) return null;
    const ids = new Set([id]), nodes = [], candidates = new Set(), edges = [];
    for (const key of ids) {
      nodes.push(this.nodes.get(key));
      for (const child of this.children.get(key) ?? []) ids.add(child);
      for (const edge of this.incident.get(key) ?? []) candidates.add(edge);
    }
    for (const edgeId of candidates) {
      const row = this.edges.get(edgeId);
      if (endpoints(row.data).every(key => ids.has(key))) edges.push(row);
    }
    return { seq, nodes, edges };
  }
  value(seq) { return { seq, nodes: [...this.nodes.values()], edges: [...this.edges.values()] }; }
  connected({ nodes, edges }) {
    const network = this.connectivity;
    if (!network.ids) {
      const ids = network.ids = new Set(this.children.get(null));
      for (const id of ids) for (const child of this.children.get(id) ?? []) ids.add(child);
    }
    const suppressed = nodes.length - network.ids.size;
    return suppressed ? { nodes: nodes.filter(row => network.ids.has(row.id)),
      edges: edges.filter(row => endpoints(row.data).every(id => network.ids.has(id))), suppressed } :
      { nodes, edges, suppressed: 0 };
  }
  wire(seq, compact = false) {
    const index = +compact, cache = this.encodings[index];
    if (!this.parts[index]) {
      const parts = [];
      const add = (rows, project) => {
        let first = true;
        for (const row of rows.values()) {
          if (!first) parts.push(comma);
          first = false;
          let encoding = cache.get(row);
          if (!encoding) {
            encoding = Buffer.from(JSON.stringify(compact ? project(row) : row));
            cache.set(row, encoding);
          }
          parts.push(encoding);
        }
      };
      add(this.nodes, compactNode);
      parts.push(edgePrefix);
      add(this.edges, compactEdge);
      parts.push(suffix);
      this.parts[index] = Buffer.concat(parts);
    }
    return [Buffer.from(`{"seq":${seq},"nodes":[`), this.parts[index]];
  }
}
