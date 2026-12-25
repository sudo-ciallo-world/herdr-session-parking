import { placeholderTitle } from './interaction.mjs';
import { displayPriority } from './desktop-priority.mjs';
import { nodeState } from './groups.mjs';
import { childParent } from './herdr-child.mjs';

const rank = { blocked: 0, done: 1, working: 2, idle: 3 };
const activeWeb = new Set(['open', 'working', 'idle', 'done', 'blocked']);
const hidden = data => !data || data.user?.deleted || data.user?.mergedInto || data.auto?.mergedInto || data.auto?.replaced;

export function conversationTask(store, conversationId) {
  const source = store.row('sessions', conversationId)?.data;
  let id = source?.nodeId;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const data = store.row('nodes', id)?.data;
    if (!data || data.user?.deleted || data.auto?.replaced) return null;
    const redirect = data.user?.mergedInto || data.auto?.mergedInto;
    if (redirect) { id = redirect; continue; }
    if (['Task', 'Project'].includes(data.type)) {
      // 2026-11-26: a card still named after its URL shows the page's own title instead.
      const own = cleanTitle(source?.title);
      const title = placeholderTitle(data.title) && own && !placeholderTitle(own) ? own : data.title || own;
      return { nodeId: id, title: title || '未命名任务' };
    }
    id = data.parentId;
  }
  return null;
}

export function sidebarInfo(store) {
  const info = [], agents = new Map();
  const agentRows = store.readRows(`SELECT id,version,data FROM sessions WHERE deleted=0 AND source='herdr'
    AND state IN ('working','idle','done','blocked')`);
  // The core Herdr feed records closed/dormant on inventory changes. Its
  // observedAt is a state-change timestamp, not a presence heartbeat.
  const online = ({ data }) => !(data.open === false || data.sessionClosed || data.dormant ||
    data.tokens?.session_parked === 'true' || /^(?:parked(?:-|$)|maki$|shell$|terminal$)/i.test(data.agent ?? ''));
  for (const row of agentRows) {
    const { id, data } = row;
    if (!online(row) || childParent(data)) continue;
    const agent = String(data.agent ?? '').toLowerCase();
    const key = data.sessionId ? JSON.stringify([agent, data.sessionId]) :
      data.paneId && data.terminalId ? JSON.stringify([agent, data.paneId, data.terminalId]) : id;
    const prev = agents.get(key)?.data;
    if (!prev || rank[data.state] < rank[prev.state] ||
        (data.state === prev.state && (data.observedAt ?? 0) > (prev.observedAt ?? 0))) agents.set(key, row);
  }
  // 2026-11-20 sidebar v5: 仅供了解 = agents parked at idle + replies you have seen. Frozen cards
  // (188 of them) and running agents (visible in Herdr anyway) stay out.
  const frozenNode = nodeId => { const node = nodeId && store.row('nodes', nodeId)?.data; return !!node && nodeState(node) === 'frozen'; };
  for (const { id, data } of agents.values()) {
    if (data.state !== 'idle' || data.background || frozenNode(data.nodeId)) continue;
    const node = data.nodeId ? store.row('nodes', data.nodeId)?.data : null;
    const visible = !hidden(node) && node.visible !== false;
    const details = replyDetails({ sourceKind: 'agent', conversationId: id, title: (visible && node.title) || data.title }, data, visible ? node : null);
    info.push({ title: details.title === '未命名会话' ? 'Agent 会话' : details.title, agent: details.agent,
      category: 'idle', sourceKind: 'agent', focus: agentFocus(data),
      nodeId: visible ? data.nodeId : null, conversationId: id });
  }
  const appendSeen = (id, session, reply) => {
    const nodeId = session.nodeId ?? reply.nodeId ?? null;
    const node = nodeId && store.row('nodes', nodeId)?.data;
    if (node && nodeState(node) === 'frozen') return;
    info.push({ title: node?.title || reply.title || session.title || '网页已回复',
      pageTitle: cleanTitle(session.title) || null, category: 'seen',
      site: replyDetails({ sourceKind: 'web' }, session).site,
      sourceKind: 'web', nodeId: hidden(node) ? null : nodeId, conversationId: id });
  };
  const reviews = store.db.prepare(`SELECT s.id,s.data AS session,m.data AS review FROM sessions s
    JOIN meta m ON m.id='reviewed-reply:'||s.id AND m.deleted=0
    WHERE s.deleted=0 AND s.source='web' AND s.state IN ('open','working','idle','done','blocked')
    AND NOT EXISTS (SELECT 1 FROM meta p WHERE p.id='reply:'||s.id AND p.deleted=0)`).all();
  const newer = new Set();
  for (const { id, session, review } of reviews) {
    newer.add(id);
    const { accepted, value } = JSON.parse(review);
    if (accepted === false && value && !value.awaitingBaseline && !value.generating) appendSeen(id, JSON.parse(session), value);
  }
  // Legacy seen replies live in the import's replyChecks snapshot.
  const old = store.row('meta', 'graph:replyChecks')?.data?.value ?? {};
  for (const [id, value] of Object.entries(old)) {
    if (newer.has(id) || !value?.dismissed || !value.visitedAt || value.awaitingBaseline || value.generating ||
        store.row('meta', `reply:${id}`)?.data) continue;
    const session = store.row('sessions', id)?.data;
    if (session?.source === 'web' && activeWeb.has(session.state)) appendSeen(id, session, value);
  }
  const order = { idle: 0, seen: 1 };
  return info.sort((a, b) => order[a.category] - order[b.category] || a.title.localeCompare(b.title));
}

// 2026-11-19 sidebar v4: what a 待处理 row shows — a usable title and where it came from.
const GENERIC_TITLE = /^(?:claude|codex|omp|pi|dsh|gemini|agent(?: 会话)?|未命名.*|新聊天|new chat)$/i;
const cleanTitle = value => typeof value === 'string' ? value.replace(/^\s*💤\s*/u, '').trim() : '';
const SITES = [['chatgpt.com', 'gpt'], ['chat.openai.com', 'gpt'], ['claude.ai', 'claude'],
  ['gemini.google.com', 'gemini'], ['aistudio.google.com', 'aistudio'], ['grok.com', 'grok'], ['chat.deepseek.com', 'deepseek']];
export function replyDetails(row, session = {}, node = null) {
  session ??= {};
  const title = [node?.title, row.title, session.title].map(cleanTitle).find(value => value && !GENERIC_TITLE.test(value))
    || cleanTitle(row.title) || '未命名会话';
  let host = '';
  try { host = new URL(session.url).host; } catch { /* agent rows have no url */ }
  const site = SITES.find(([domain]) => host === domain || host.endsWith('.' + domain))?.[1] ?? (host ? 'web' : null);
  const agent = row.sourceKind === 'agent'
    ? String(session.agent || /^herdr:([^:]+):/.exec(row.conversationId ?? '')?.[1] || 'agent').toLowerCase() : null;
  const priority = node?.user?.priority ?? node?.priority ?? node?.auto?.priority ?? null;
  const pageTitle = session.source === 'web' ? (cleanTitle(session.title) || null) : null;
  return { title, agent, site, priority, pageTitle };
}

// 2026-11-20 sidebar v5: the tint a card gets = its task's priority, same source as the main panel
// (user.priority, else the AI importance tier in graph:priority); 紧急 = AI urgency tier high.
export function taskPriority(store, nodeId) {
  const items = (store.priorityValue ? store.priorityValue() : store.row('meta', 'graph:priority')?.data?.value ?? {}).items ?? {};
  const seen = new Set();
  let id = nodeId;
  while (id && !seen.has(id) && seen.size < 32) {
    seen.add(id);
    const data = store.row('nodes', id)?.data;
    if (!data) break;
    const redirect = data.user?.mergedInto || data.auto?.mergedInto;
    if (redirect) { id = redirect; continue; }
    if (['Task', 'Project'].includes(data.type)) {
      return { priority: store.tiers?.().get(id) ?? displayPriority(data, items[id]), urgent: items[id]?.urgencyTier === 'high' };
    }
    id = data.parentId;
  }
  return { priority: null, urgent: false };
}
// Herdr jump target for 8767 /agents/focus — same identity rules as the extension's agent-focus.js:
// only pane/session/terminal ids, never a title.
export function agentFocus(session) {
  if (!session || session.open === false || session.sessionClosed) return { reason: 'Agent 会话已关闭' };
  if (session.dormant) return { reason: 'Agent 已休眠，请先在 Herdr 手动唤醒' };
  const target = Object.fromEntries(['paneId', 'sessionId', 'terminalId']
    .filter(key => typeof session[key] === 'string' && session[key]).map(key => [key, session[key]]));
  if (!target.sessionId && !(target.paneId && target.terminalId)) return { reason: '缺少会话身份，无法定位 Agent' };
  return { target };
}
// Same order as the main panel's 来源 row: a linked web chat / agent first, else where the card came from.
// 11-20 v5c: where the card came from (Inbox / 悬浮窗 / 手动), shown as its own chip next to the linked chat.
export function taskOrigin(data) {
  const refs = [...(data?.auto?.messageRefs ?? []), ...(data?.user?.messageRefs ?? [])];
  if (data?.source?.createdBy === 'inbox' || data?.source?.inboxId || refs.some(ref => ref?.conversationId === 'ctg-inbox')) return 'inbox';
  if (data?.source?.createdBy === 'desktop') return 'desktop';
  if (data?.source?.createdBy === 'user') return 'manual';
  return null;
}
export function waitingSource(store, nodeId, data) {
  const origin = taskOrigin(data);
  const session = store.readRows(`SELECT id,version,data FROM sessions WHERE node=? AND deleted=0 AND source IN ('web','herdr')
    ORDER BY source='herdr', id LIMIT 1`, nodeId)[0];
  if (session) {
    const kind = session.data.source === 'herdr' ? 'agent' : 'web';
    const { agent, site, pageTitle } = replyDetails({ sourceKind: kind, conversationId: session.id }, session.data);
    return { sourceKind: kind, agent, site, pageTitle, origin, linkId: session.id, ...(kind === 'agent' && { focus: agentFocus(session.data) }) };
  }
  return { sourceKind: origin, origin };
}
