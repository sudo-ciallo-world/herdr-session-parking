import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const GRAPH = 'ctg:graph:v2', ARCHIVE = 'ctg:graph-archive:v1', ACTIVE = 'ctg:active-graph:v1';
const SESSIONS = 'ctg:agent-sessions:v1', RUNTIME = 'ctg:graph-runtime:v1';
const EVIDENCE = 'ctg:evidence:';
const safeKeys = new Set([GRAPH, ARCHIVE, ACTIVE, SESSIONS, RUNTIME, 'ctg:inbox:v1', 'ctg:web-tasks:v1',
  'ctg:priority-settings:v1', 'ctg:priority-versions:v1', 'ctg:execution-drafts:v1', 'ctg:herdr-sources:v1',
  'ctg:reward-completions:v1', 'ctg:reward-ledger:v1', 'ctg:reward-records:v1', 'ctg:saved-rewards:v1',
  'ctg:ui:accepted:v1', 'ctg:ui:autocollapsed:v1']);
export const migrationKey = key => safeKeys.has(key) || key.startsWith(RUNTIME + ':') || key.startsWith(EVIDENCE);
export const digestOf = input => createHash('sha256').update(input).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/;
const asObject = v => v != null && typeof v === 'object' && !Array.isArray(v);

export function normalizeDump(input) {
  if (!asObject(input)) throw new Error('Expected a legacy storage export');
  const exported = Object.fromEntries(Object.entries(input).filter(([key]) => migrationKey(key)).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1));
  if (!exported[GRAPH]) throw new Error('Legacy graph key missing');
  return exported;
}

export async function readLegacy(dump, legacy) {
  const load = name => import(pathToFileURL(join(legacy, name)).href);
  const [storage, runtime, graphCore, active, replies] = await Promise.all([
    load('graph-storage.js'), load('graph-runtime.js'), load('graph-core.js'), load('active-graph.js'), load('reply-checks.js'),
  ]);
  const raw = await storage.decodeGraphSnapshot(dump[GRAPH]);
  const graph = runtime.mergeGraphRuntime(await storage.withGraphArchive(raw, dump[ARCHIVE]), dump);
  if (!asObject(graph?.nodes) || !asObject(graph?.edges)) throw new Error('Invalid legacy graph');
  if (Object.hasOwn(dump, SESSIONS)) graph.agentSessions = dump[SESSIONS] ?? {};
  const visible = active.activeGraph(graph);
  const { effectiveType, effectiveParentId, effectiveOrder, effectiveStatus, isNodeHidden, isNodeWaiting } = graphCore;
  const pending = replies.sidebarReplyRows(graph, replies.openReplyConversationIds(graph), Date.now(), {});
  const stats = { nodes: 0, edges: 0, visibleCards: 0, legacyActiveRows: Object.keys(visible.nodes).length,
    statuses: { unfinished: 0, waiting: 0, completed: 0 }, statusMatrix: Object.create(null),
    pendingIds: pending.filter(row => row.section === 'attention').map(row => row.conversationId).sort(), evidenceKeys: 0, messages: 0, sessions: 0 };
  const ops = [];
  const insert = (entity, id, data) => ops.push({ entity, id, expectedVersion: 0, data });
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (!asObject(node) || node.id !== id) throw new Error('Legacy node ID mismatch');
    const type = effectiveType(node), legacyStatus = effectiveStatus(node);
    const status = (node.user?.accepted || (['Task', 'Project'].includes(type) && legacyStatus === 'resolved')) ? 'completed' : isNodeWaiting(node) ? 'waiting' : 'unfinished';
    const isVisible = Object.hasOwn(visible.nodes, id) && status !== 'completed' && !isNodeHidden(node);
    if (isVisible) stats.visibleCards++;
    stats.statuses[status]++;
    const counts = stats.statusMatrix[legacyStatus] ??= { unfinished: 0, waiting: 0, completed: 0 };
    counts[status]++;
    const { messageRefs, ...auto } = node.auto ?? {};
    const acceptedAt = node.user?.acceptedAt;
    insert('nodes', id, { ...node, auto, type, status, nodeStatus: legacyStatus, visible: isVisible,
      ...(status === 'completed' && Number.isSafeInteger(acceptedAt) && acceptedAt > 0 ? { acceptedAt } : {}),
      displayOrder: effectiveOrder(node), parentId: effectiveParentId(node) || null,
      title: String(node.user?.title ?? node.auto?.title ?? ''), summary: String(node.user?.summary ?? node.auto?.summary ?? ''),
      updatedAt: Number(node.auto?.updatedAt ?? node.updatedAt) || 0 });
    if (messageRefs !== undefined) insert('meta', 'refs:' + id, { refs: messageRefs });
    stats.nodes++;
  }
  for (const [id, edge] of Object.entries(graph.edges)) {
    if (!asObject(edge) || (edge.id !== undefined && edge.id !== id)) throw new Error('Legacy edge ID mismatch');
    insert('edges', id, edge); stats.edges++;
  }
  for (const [id, session] of Object.entries(graph.agentSessions ?? {})) {
    if (!asObject(session) || session.spawned_by || session.metadata?.spawned_by || session.tokens?.spawned_by ||
        session.parentSessionId || session.parent_session_id) continue;
    const binding = graph.bindings?.[id];
    insert('sessions', id, { ...session, source: 'herdr', externalId: id,
      nodeId: binding?.taskId ?? binding?.branchId ?? session.nodeId ?? session.agentNodeId ?? null,
      state: session.dormant ? 'dormant' : session.open === false ? 'closed' : session.state ?? session.status ?? 'open',
      cursor: session.cursor ?? dump[EVIDENCE + id]?.auto?.agentCursor,
      sourceRevision: session.sourceRevision ?? dump[EVIDENCE + id]?.auto?.agentRevision });
    stats.sessions++;
  }
  const openWeb = new Set(Object.values(graph.tabToConversation ?? {}));
  for (const [id, binding] of Object.entries(graph.bindings ?? {})) {
    const nodeId = binding.taskId || binding.branchId || binding.projectId;
    if (!nodeId || id.startsWith('herdr:') || id === 'ctg-inbox') continue;
    insert('sessions', id, { source: 'web', externalId: id, nodeId,
      state: openWeb.has(id) ? 'open' : 'unobserved' });
    stats.webSessions = (stats.webSessions ?? 0) + 1;
  }
  for (const [key, value] of Object.entries(dump)) {
    if (key.startsWith(EVIDENCE)) {
      stats.evidenceKeys++;
      const sourceId = key.slice(EVIDENCE.length);
      const messages = value?.messages ?? (Array.isArray(value) ? value : []);
      const { messages: _messageList, ...details } = asObject(value) ? value : {};
      insert('meta', key, { value: asObject(value) ? details : null });
      const used = new Set();
      for (const [position, message] of (Array.isArray(messages) ? messages.entries() : Object.entries(messages))) {
        const originalId = message?.id ?? message?.messageId ?? String(position);
        let rowId = JSON.stringify([sourceId, originalId]);
        if (used.has(rowId)) rowId = JSON.stringify([sourceId, originalId, position]);
        used.add(rowId);
        insert('messages', rowId, { ...(asObject(message) ? message : { value: message }), originalId, sourceId,
          position: Number(position) || used.size - 1 });
        stats.messages++;
      }
    } else if (key.startsWith('ctg:reward') || key === 'ctg:saved-rewards:v1') {
      insert('rewards', key, { value });
    } else if (![GRAPH, ARCHIVE, ACTIVE, SESSIONS].includes(key) && !key.startsWith(RUNTIME)) {
      insert('meta', key, { value });
    }
  }
  const rewardRecords = new Map(Object.entries(dump['ctg:reward-records:v1'] ?? {}));
  for (const entry of dump['ctg:saved-rewards:v1'] ?? []) {
    if (entry?.nodeId && !rewardRecords.has(entry.nodeId)) rewardRecords.set(entry.nodeId, { entry, issuedAt: entry.savedAt, source: 'saved' });
  }
  for (const [id, value] of rewardRecords) insert('rewards', 'award:' + id, value);
  for (const [key, value] of Object.entries(graph)) {
    if (!['nodes', 'edges', 'agentSessions'].includes(key)) insert('meta', 'graph:' + key, { value });
  }
  for (const row of pending) insert('meta', 'reply:' + row.conversationId, { value: row });
  return { ops, stats };
}

export async function importBytes(store, bytes, { legacy, directory }) {
  const dump = normalizeDump(JSON.parse(bytes));
  const canonical = JSON.stringify(dump), digest = digestOf(canonical);
  const old = store.db.prepare('SELECT result FROM imports WHERE digest=?').get(digest);
  if (old) return { ...JSON.parse(old.result), duplicate: true };
  if (store.now().seq) throw new Error('A different graph is already initialized');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, digest + '.json');
  if (!existsSync(path)) {
    writeFileSync(path + '.part', canonical, { flush: true, mode: 0o600 });
    renameSync(path + '.part', path);
  } else if (digestOf(readFileSync(path)) !== digest) throw new Error('Legacy backup hash mismatch');
  const { ops, stats } = await readLegacy(dump, legacy);
  if (store.now().seq) throw new Error('A different graph is already initialized');
  // A one-off import is large. Retain its dirty pages up to the enlarged cache
  // instead of repeatedly spilling a few pages at a time. The import is one transaction.
  store.db.exec('PRAGMA cache_size=-262144; PRAGMA cache_spill=32768');
  let result;
  try { result = store.apply(ops, { importId: digest, result: { digest, ...stats } }); }
  finally { store.db.exec('PRAGMA cache_size=-32768; PRAGMA cache_spill=ON'); }
  const counts = store.db.prepare('SELECT status,count(*) AS n FROM nodes WHERE deleted=0 GROUP BY status').all();
  const importedPending = store.db.prepare(`SELECT substr(id,7) AS source FROM meta WHERE deleted=0 AND id >= 'reply:' AND id < 'reply;' AND json_extract(data,'$.value.section')='attention' ORDER BY id`).all().map(row => row.source);
  if (store.tree().nodes.length !== stats.visibleCards || Object.entries(stats.statuses).some(([status, n]) => (counts.find(row => row.status === status)?.n ?? 0) !== n) ||
      JSON.stringify(importedPending) !== JSON.stringify(stats.pendingIds)) throw new Error('Legacy migration count verification failed');
  return result;
}

export function checkImportDigest(value) { return typeof value === 'string' && digestPattern.test(value); }
