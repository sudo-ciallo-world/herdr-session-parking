import { consoleSnapshot } from './.candidate-extension/task-console-core.js';
import { manualWaiting } from './.candidate-extension/task-lifecycle.js';

const live = "('open','working','idle','blocked','done','dormant')";
export const consoleConflict = action => action === 'review'
  ? '任务或回复已变化，请查看最新成果后验收' : '任务已变化，请刷新后恢复';

function graphFor(store, targets) {
  const graph = {
    nodes: Object.create(null), bindings: Object.create(null), agentSessions: Object.create(null),
    replyChecks: Object.create(null), tabToConversation: Object.create(null),
    priority: store.row('meta', 'graph:priority')?.data?.value ?? {},
    view: { userFocusNodeId: store.row('meta', 'ui:focus')?.data?.nodeId ??
      store.row('meta', 'ui:desktop-focus')?.data?.nodeId ?? store.row('meta', 'graph:view')?.data?.value?.userFocusNodeId },
  };
  const queue = new Set(targets);
  const add = (id, data) => {
    if (!data || Object.hasOwn(graph.nodes, id)) return;
    graph.nodes[id] = { ...data, id, user: { ...data.user, parentId: data.parentId },
      auto: { ...data.auto, title: data.auto?.title ?? data.title, summary: data.auto?.summary ?? data.summary } };
    if (data.parentId) queue.add(data.parentId);
  };
  for (const id of queue) {
    add(id, store.row('nodes', id)?.data);
    for (const { id: sourceId, data } of store.readRows(`SELECT id,version,data FROM sessions
      WHERE node=? AND deleted=0 AND state IN ${live} ORDER BY id`, id)) {
      graph.bindings[sourceId] = { taskId: id };
      if (data.source === 'herdr') graph.agentSessions[sourceId] = {
        ...data, id: sourceId, open: true, dormant: data.state === 'dormant', hasTask: true,
      };
      else if (data.state === 'open') graph.tabToConversation[sourceId] = sourceId;
      const pending = store.row('meta', `reply:${sourceId}`)?.data?.value;
      if (pending) graph.replyChecks[sourceId] = { ...pending, taskId: id };
      else {
        const reviewed = store.row('meta', `reviewed-reply:${sourceId}`)?.data?.value;
        if (reviewed) graph.replyChecks[sourceId] = { ...reviewed, taskId: id, dismissed: true };
      }
    }
  }
  return graph;
}

export function consoleTasks(store, requestedId) {
  const nodeId = requestedId && typeof requestedId === 'string' && /^(task|waiting):/.test(requestedId)
    ? requestedId.slice(requestedId.indexOf(':') + 1) : null;
  const ids = nodeId ? [nodeId] : [...new Set([
    ...store.db.prepare(`SELECT DISTINCT node AS id FROM sessions WHERE deleted=0 AND state IN ${live} AND node IS NOT NULL
      UNION SELECT id FROM nodes WHERE deleted=0 AND status='waiting' AND visible=1
      UNION SELECT id FROM nodes WHERE deleted=0 AND status='unfinished' AND visible=1 AND
        (json_extract(data,'$.user.executionPhase') IS NOT NULL OR json_extract(data,'$.source.createdBy')='inbox')`).all().map(row => row.id),
    store.row('meta', 'ui:focus')?.data?.nodeId,
    store.row('meta', 'ui:desktop-focus')?.data?.nodeId,
    store.row('meta', 'graph:view')?.data?.value?.userFocusNodeId,
  ].filter(Boolean))];
  const graph = graphFor(store, ids);
  const selected = new Set(ids);
  return consoleSnapshot(graph, { web: store.row('meta', 'ctg:web-tasks:v1')?.data?.value }, store.clock()).rows
    .filter(row => row.kind === 'task' && (requestedId ? row.id === requestedId : selected.has(row.nodeId)));
}

export function manualWaitScope(store, id) {
  const nodes = Object.create(null);
  let current = id;
  while (current && !Object.hasOwn(nodes, current)) {
    const data = store.row('nodes', current)?.data;
    if (!data) break;
    nodes[current] = { ...data, user: { ...data.user, parentId: data.parentId } };
    current = data.parentId;
  }
  return manualWaiting({ nodes }, nodes[id]);
}

export function waitingReplies(store) {
  return store.sidebar(false).pending.filter(row => manualWaitScope(store, row.nodeId ||
    store.row('sessions', row.conversationId)?.data?.nodeId)).map(row => row.conversationId);
}
