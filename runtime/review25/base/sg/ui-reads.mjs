import { consoleReply } from './interaction.mjs';
import { attachFeedback } from './priority-feedback.mjs';

const graphMeta = new Set(['version', 'createdAt', 'conversationIds', 'bindings', 'tabToConversation', 'replyChecks',
  'now', 'view', 'semantic', 'reorganization', 'priority', 'consoleReviewReceipts']);

// 网页对话的标签还开着，而且扩展真的见过它（更早的老记录没有见过的时间，不算）。
export const openWebTab = session => session.source === 'web' && session.state === 'open' && !!session.webLastSeenAt;

export function graphUi(store, onSuppressed = () => {}) {
  const tree = store.tree();
  const graph = { nodes: {}, edges: {}, agentSessions: {}, view: {}, now: {}, semantic: {}, reorganization: {}, priority: {},
    bindings: {}, replyChecks: {}, tabToConversation: {}, conversationIds: [] };
  const { nodes, edges, suppressed } = store.visibleTree.connected(tree);
  if (suppressed && store.lastOrphanLog !== store.visibleTree.connectivity) {
    store.lastOrphanLog = store.visibleTree.connectivity;
    onSuppressed({ event: 'graph-ui-orphans-suppressed', count: suppressed });
  }
  const refs = store.db.prepare('SELECT data FROM meta WHERE id=? AND deleted=0');
  for (const { id, data } of nodes) {
    const found = refs.get('refs:' + id);
    graph.nodes[id] = found ? { ...data, auto: { ...data.auto, messageRefs: JSON.parse(found.data).refs } } : data;
  }
  for (const { id, data } of edges) graph.edges[id] = data;
  const metadata = store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id >= 'graph:' AND id < 'graph;'`);
  for (const { id, data } of metadata) if (graphMeta.has(id.slice(6))) graph[id.slice(6)] = data.value;
  graph.priority = attachFeedback(store, graph.priority);
  const focus = store.row('meta', 'ui:focus')?.data;
  if (focus) graph.view = { ...graph.view, userFocusNodeId: focus.nodeId };
  graph.replyChecks = Object.fromEntries(store.sidebar(false).pending.map(row => [row.conversationId, row]));
  const sessions = store.readRows(`SELECT id,version,data FROM sessions WHERE deleted=0
    AND state IN ('open','working','idle','blocked','done','dormant')`);
  const conversations = {};
  // 开着的网页对话。以前读的是搬家那天留下的旧名单，开着的网页对话的卡全被当成已关闭藏起来（12-23）。
  graph.tabToConversation = Object.fromEntries(sessions.filter(row => openWebTab(row.data)).map(({ id }) => [id, id]));
  for (const { id, data } of sessions) {
    if (data.source === 'herdr') graph.agentSessions[id] = { id, ...data, open: data.state !== 'closed', dormant: data.state === 'dormant' };
    conversations[id] = { id, title: data.title || '未命名会话', url: data.url || '', lastSeen: data.latestReplyAt,
      messageCount: data.messageOrdinal ?? 0, pendingCount: graph.replyChecks[id] ? 1 : 0,
      openTabs: [], binding: graph.bindings[id] ?? (data.nodeId ? { taskId: data.nodeId } : null) };
  }
  nameUntitled(store, graph, sessions);
  const inbox = store.row('meta', 'ctg:inbox:v1')?.data?.value ?? { items: [] };
  const items = new Map((inbox.items || []).map(item => [item.id, item]));
  for (const { data } of store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id>='inbox:' AND id<'inbox;'`)) {
    if (data.removed) items.delete(data.id);
    else items.set(data.id, data);
  }
  return { seq: tree.seq, graph, conversations, inbox: { ...inbox, items: [...items.values()] },
    priorityPreferences: store.row('meta', 'ctg:priority-settings:v1')?.data?.value?.preferenceText ?? '' };
}

// 2026-11-20: a captured session card keeps its first placeholder title ("未命名节点",
// or the bare agent kind such as "claude") until the AI names it. Show the session's
// own title, else the stored title, else the opening user message; never written back.
const placeholder = new Set(['', '未命名节点', '未命名会话', 'claude', 'codex', 'agy', 'pi', 'omp', 'opencode', 'gemini']);
const usable = value => {
  const clean = typeof value === 'string' ? value.replace(/^💤\s*/u, '').trim() : '';
  // 程序路径（C:\\…\\powershell.exe）和「Codex」「claude」这种程序名都不算标题。
  return placeholder.has(clean.toLowerCase()) || /^[a-z]:\\.*\.(?:exe|cmd|bat|ps1)$/i.test(clean) ? '' : clean;
};
const NOISE = /^\s*(?:<(?:local-command|command-|system-reminder|bash-|environment_context)|# AGENTS\.md instructions)/;   // 终端自动插进来的消息，不是用户的话
export function nameUntitled(store, graph, sessions) {
  const byId = new Map(sessions.map(row => [row.id, row.data]));
  // 现在挂在这张卡上的会话；卡片建立时会话还没编号的，来源里记的是一个临时号，这里才对得上真会话。
  const attached = new Map();
  for (const { data } of sessions) if (data.nodeId && usable(data.title)) attached.set(data.nodeId, usable(data.title));
  const opening = store.db.prepare(`SELECT data FROM messages WHERE source=? AND deleted=0
    AND json_extract(data,'$.role')='user' ORDER BY position LIMIT 6`);
  let children = null;
  const childTitle = id => {
    if (!children) {
      children = new Map();
      for (const child of Object.values(graph.nodes)) {
        if (child.parentId && !children.has(child.parentId) && usable(child.title)) children.set(child.parentId, usable(child.title));
      }
    }
    return children.get(id) ?? '';
  };
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (node.user?.title || usable(node.auto?.title) || !id.startsWith('session:')) continue;
    const sourceId = node.source?.conversationId;
    let title = usable(byId.get(sourceId)?.title) || attached.get(id) || usable(node.title)
      || usable(sourceId && store.row('sessions', sourceId)?.data?.title);
    if (!title && sourceId) {
      const first = opening.all(sourceId).map(row => String(JSON.parse(row.data).text ?? '')).find(text => text.trim() && !NOISE.test(text));
      title = first ? first.replace(/<\/?USER_REQUEST>/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    }
    if (!title) title = childTitle(id);
    if (title) graph.nodes[id] = { ...node, auto: { ...node.auto, title } };
  }
}

export function nativeAcceptance(store, id) {
  if (!id) return null;
  const source = store.row('sessions', id), node = source?.data?.nodeId && store.row('nodes', source.data.nodeId);
  const session = source?.data;
  if (session?.source !== 'herdr' || !node?.data) return null;
  const taskId = session.nodeId;
  const peers = store.readRows(`SELECT id,version,data FROM sessions WHERE node=? AND source='herdr'
    AND deleted=0 AND id<>? AND state IN ('open','working','idle','blocked','done','dormant')`, taskId, id);
  const revision = digestOf(JSON.stringify([id, source.version, node.version, ...peers.map(row => [row.id, row.version])]));
  const reviewable = node.data.status === 'unfinished' && ['idle','done'].includes(session.state) &&
    peers.length === 0 && !session.sourceError && !!session.lastAnswerId &&
    ['paneId','sessionId','terminalId'].every(key => typeof session[key] === 'string' && session[key]);
  return { conversationId: id, revision, reviewable, taskId };
}

export function agentUi(store, id, canClose = false) {
  const sessions = store.readRows(`SELECT id,version,data FROM sessions WHERE deleted=0 AND source='herdr' AND state<>'closed'`)
    .map(({ id, data }) => ({ id, ...data, open: true, dormant: data.state === 'dormant' }));
  const data = id ? store.row('sessions', id)?.data : null;
  const session = data?.source === 'herdr' ? { id, ...data, open: data.state !== 'closed', dormant: data.state === 'dormant' } : null;
  const taskId = session?.nodeId, task = taskId ? store.row('nodes', taskId)?.data : null;
  const messages = session ? store.readRows(`SELECT id,version,data FROM messages WHERE deleted=0 AND source=? ORDER BY position DESC LIMIT 250`, id) : [];
  const messageRows = Object.fromEntries(messages.reverse().map(({ data }) => [data.originalId, data.source
    ? data : { id: data.originalId, source: data, auto: { order: data.position } }]));
  return { ok: true, seq: store.now().seq, sessions, session, taskId, task, waiting: task?.status === 'waiting',
    nativeAcceptance: canClose ? nativeAcceptance(store, id) : null, review: session ? consoleReply(store, id) : null,
    evidence: { messages: messageRows, auto: { agentInitialComplete: !!session?.cursor } },
    reply: session ? store.row('meta', 'reply:' + id)?.data?.value : null };
}
import { digestOf } from './migration.mjs';

