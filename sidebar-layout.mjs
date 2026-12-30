import { primaryRetention, retentionMarkers, separatorPanes } from './retention-layout.mjs';
import { agentKind, ownStatus } from './parking-policy.mjs';
import { backgroundBusyPanes } from './background-tasks.mjs';
import { waitingMarker } from './waiting-room.mjs';
import {
  bgRunningMetadata, childMetadata, childPanes, childRunningMetadata, childRunningPanes, childRunningSource,
  parentTabs, spawnSource,
} from './spawn-links.mjs';

const separatorSource = 'custom:sidebar-layout';
const separatorToken = 'local-cloud';
const rule = '\u2500'.repeat(36);
const separatorTitle = '\u2501'.repeat(8)
  + ' \u672c \u5730 / \u4e91 \u7aef ' + '\u2501'.repeat(8);

export function activityRank(pane, childRunning = false) {
  const kind = agentKind(pane);
  if (!kind || kind === 'maki') return 4;
  if (pane.tokens?.session_parked === 'true') return 3;
  // A parent whose spawned child is still working ranks as working, even after its own reply.
  const status = ownStatus(pane);
  if (childRunning && ['idle', 'done'].includes(status)) return 2;
  return { done: 0, blocked: 1, working: 2 }[status] ?? 3;
}

function compareKeys(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3].localeCompare(b[3]);
}

export function layoutPlan(snapshot, retentionTerminal, retentionWorkspace,
  { retainedTerminals = new Set(), bgBusy, promoteTerminals = new Set(), waitingTabs = [] } = {}) {
  const retention = primaryRetention(snapshot, retentionTerminal, retentionWorkspace);
  if (!retention) return null;
  const tabs = snapshot.tabs.filter(tab => tab.workspace_id === retention.workspace_id);
  const boundary = tabs.findIndex(tab => tab.tab_id === retention.tab_id);
  if (boundary < 0) throw new Error('retention tab missing');
  const dividers = separatorPanes(snapshot, separatorToken, '\u672c\u5730 / \u4e91\u7aef');
  const divider = dividers[0];
  const dividerWorkspace = snapshot.workspaces.at(-1).workspace_id;
  const sortKeys = new Map();
  const retainedTabs = new Set();
  const wokenTabs = new Set();
  const rank = pane => {
    const kind = agentKind(pane);
    if (kind === 'claude') return '0:claude';
    if (kind === 'codex') return '1:codex';
    if (kind === 'omp') {
      return '2:' + (pane.tokens?.harness_ompplan || pane.tokens?.harness_omp || 'omp');
    }
    return kind ? '3:' + kind : '4:terminal';
  };
  const running = childRunningPanes(snapshot, bgBusy);
  for (const pane of snapshot.panes) {
    const group = rank(pane);
    const priority = activityRank(pane, running.has(pane.pane_id));
    // Active harness groups precede every idle Agent; status orders each active group.
    const key = [priority < 3 ? 0 : priority - 2, Number(group[0]), priority, group];
    const previous = sortKeys.get(pane.tab_id);
    if (!previous || compareKeys(key, previous) < 0) sortKeys.set(pane.tab_id, key);
    if (retainedTerminals.has(pane.terminal_id)) retainedTabs.add(pane.tab_id);
    // User rule 2026-11-30: a session just woken in place (Enter while parked) moves below at once.
    if (promoteTerminals.has(pane.terminal_id) && pane.tokens?.session_parked !== 'true'
      && !String(pane.agent ?? '').startsWith('parked-')) wokenTabs.add(pane.tab_id);
  }
  // Spawned children ride directly under their parent; only the parent's state places the group.
  const parents = parentTabs(snapshot);
  const children = new Map();
  for (const [child, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const withChildren = (tab, rows) => [tab, ...(children.get(tab.tab_id) || [])
    .map(id => rows.find(row => row.tab_id === id)).filter(Boolean)
    .sort((a, b) => rows.indexOf(a) - rows.indexOf(b))
    .flatMap(child => withChildren(child, rows))];
  const workspaceOrders = new Map();
  const promotedTabs = [];
  for (const marker of retentionMarkers(snapshot, retentionTerminal, retentionWorkspace).values()) {
    const rows = snapshot.tabs.filter(tab => tab.workspace_id === marker.workspace_id);
    const isQueue = snapshot.workspaces.find(ws => ws.workspace_id === marker.workspace_id)?.label === 'Vikunja Task Queue';
    const boundaryIndex = rows.findIndex(tab => tab.tab_id === marker.tab_id);
    if (boundaryIndex < 0) throw new Error('retention tab missing');
    const retained = [];
    const active = [];
    const waiting = waitingMarker(snapshot, marker.workspace_id);
    const spares = waiting ? [waiting.tab_id, ...waitingTabs]
      .map(id => rows.find(t => t.tab_id === id)).filter(Boolean) : [];
    for (const [index, tab] of rows.entries()) {
      if (tab.tab_id === marker.tab_id || tab.tab_id === divider?.tab_id) continue;
      if (spares.includes(tab)) continue;
      if (parents.has(tab.tab_id)) continue;
      // An explicit upward drag remains a parking request until it completes or is cancelled.
      const ordinaryQueueTab = isQueue && snapshot.panes.filter(p => p.tab_id === tab.tab_id)
        .every(p => !agentKind(p));
      const promote = (sortKeys.get(tab.tab_id)?.[0] === 0 || ordinaryQueueTab || wokenTabs.has(tab.tab_id))
        && !retainedTabs.has(tab.tab_id);
      if (index < boundaryIndex && !promote) retained.push(tab);
      else {
        active.push(tab);
        if (index < boundaryIndex) promotedTabs.push(tab.tab_id);
      }
    }
    const terminalKey = [2, 4, 4, '4:terminal'];
    active.sort((a, b) => compareKeys(
      sortKeys.get(a.tab_id) || terminalKey, sortKeys.get(b.tab_id) || terminalKey));
    const ordered = [...retained.flatMap(tab => withChildren(tab, rows)), rows[boundaryIndex],
      ...active.flatMap(tab => withChildren(tab, rows)), ...spares];
    if (divider?.workspace_id === marker.workspace_id) {
      ordered.push(...rows.filter(tab => tab.tab_id === divider.tab_id));
    }
    workspaceOrders.set(marker.workspace_id, ordered);
  }
  const dividerTabs = snapshot.tabs.filter(tab => tab.workspace_id === dividerWorkspace);
  if (!workspaceOrders.has(dividerWorkspace)) {
    workspaceOrders.set(dividerWorkspace, [
      ...dividerTabs.filter(tab => tab.tab_id !== divider?.tab_id),
      ...dividerTabs.filter(tab => tab.tab_id === divider?.tab_id),
    ]);
  }
  return {
    workspace: retention.workspace_id,
    divider,
    dividerWorkspace,
    tabs: workspaceOrders.get(retention.workspace_id),
    dividerTabs: workspaceOrders.get(dividerWorkspace),
    workspaceOrders,
    promotedTabs,
  };
}

export async function reconcileLayout(pipe, snapshot, retentionTerminal, retentionWorkspace, options) {
  const errors = [...(snapshot.retention_errors || [])];
  const dividers = separatorPanes(snapshot, separatorToken, '\u672c\u5730 / \u4e91\u7aef');
  for (const pane of dividers.slice(1)) {
    if (pane.agent && pane.agent !== 'maki') continue;
    if (snapshot.panes.filter(item => item.tab_id === pane.tab_id).length !== 1) continue;
    try { await pipe.call('tab.close', { tab_id: pane.tab_id }); }
    catch (error) { errors.push({ workspace: pane.workspace_id, error: error.message }); }
  }
  if (dividers.length > 1) snapshot = (await pipe.call('session.snapshot')).snapshot;
  let plan = layoutPlan(snapshot, retentionTerminal, retentionWorkspace, options);
  if (!plan) return { snapshot, state: { moves: 0, errors } };
  let moves = 0;
  try {
  if (plan.divider && (plan.divider.tokens?.sidebar_separator !== separatorToken
      || plan.divider.agent !== 'maki')) {
    await pipe.call('pane.report_metadata', {
      pane_id: plan.divider.pane_id, source: separatorSource,
      display_agent: separatorTitle, title: rule,
      tokens: { sidebar_separator: separatorToken },
    });
    await pipe.call('pane.report_agent', {
      pane_id: plan.divider.pane_id, source: separatorSource, agent: 'maki', state: 'idle',
    });
    snapshot = (await pipe.call('session.snapshot')).snapshot;
    plan = layoutPlan(snapshot, retentionTerminal, retentionWorkspace, options);
  }
  if (!plan.divider) {
    const created = await pipe.call('tab.create', {
      workspace_id: plan.dividerWorkspace, cwd: 'X:\\projects\\debug+dev',
      label: '\u672c\u5730 / \u4e91\u7aef', focus: false,
    });
    const pane = created.root_pane;
    await pipe.call('pane.report_metadata', {
      pane_id: pane.pane_id, source: separatorSource,
      display_agent: separatorTitle, title: rule,
      tokens: { sidebar_separator: separatorToken },
    });
    await pipe.call('pane.report_agent', {
      pane_id: pane.pane_id, source: separatorSource, agent: 'maki', state: 'idle',
    });
    snapshot = (await pipe.call('session.snapshot')).snapshot;
    plan = layoutPlan(snapshot, retentionTerminal, retentionWorkspace, options);
  }
  if (plan.divider.workspace_id !== plan.dividerWorkspace) {
    await pipe.call('pane.move', {
      pane_id: plan.divider.pane_id, focus: false,
      destination: {
        type: 'new_tab', workspace_id: plan.dividerWorkspace,
        label: '\u672c\u5730 / \u4e91\u7aef',
      },
    });
    moves += 1;
    snapshot = (await pipe.call('session.snapshot')).snapshot;
    plan = layoutPlan(snapshot, retentionTerminal, retentionWorkspace, options);
  }
  } catch (error) {
    errors.push({ workspace: plan?.dividerWorkspace, error: error.message });
    snapshot = (await pipe.call('session.snapshot')).snapshot;
    plan = layoutPlan(snapshot, retentionTerminal, retentionWorkspace, options);
    if (!plan) return { snapshot, state: { moves, errors } };
  }
  const linked = childPanes(snapshot);
  for (const pane of snapshot.panes) {
    const metadata = childMetadata(pane, linked.has(pane.pane_id));
    if (!metadata) continue;
    try {
      await pipe.call('pane.report_metadata', { pane_id: pane.pane_id, source: spawnSource, ...metadata });
      moves += 1;
    } catch (error) { errors.push({ pane: pane.pane_id, error: error.message }); }
  }
  const bgBusy = options?.bgBusy ?? backgroundBusyPanes(snapshot);
  for (const pane of snapshot.panes) {
    if (options?.bgBusy && pane.agent === 'agy') continue; // agy-db owns agy lifecycle.
    const bg = bgRunningMetadata(pane, bgBusy.has(pane.pane_id));
    if (!bg) continue;
    try {
      // Lifecycle reports are owned by Claude's integration. Publish an
      // independent token so release cannot replace or erase that live state.
      if (bg.reportAgent && options?.bgBusy === undefined) await pipe.call('pane.report_agent', bg.reportAgent);
      if (bg.releaseAgent) await pipe.call('pane.release_agent', bg.releaseAgent);
      if (bg.metadata) await pipe.call('pane.report_metadata', bg.metadata);
      moves += 1;
    } catch (error) { errors.push({ pane: pane.pane_id, error: error.message }); }
  }
  const running = childRunningPanes(snapshot, bgBusy);
  for (const pane of snapshot.panes) {
    const metadata = childRunningMetadata(pane, running.has(pane.pane_id));
    if (!metadata) continue;
    try {
      await pipe.call('pane.report_metadata', { pane_id: pane.pane_id, source: childRunningSource, ...metadata });
      moves += 1;
    } catch (error) { errors.push({ pane: pane.pane_id, error: error.message }); }
  }
  for (const tabs of plan.workspaceOrders.values()) {
    if (!tabs.length) continue;
    try {
    const current = snapshot.tabs.filter(tab => tab.workspace_id === tabs[0].workspace_id)
      .map(tab => tab.tab_id);
    for (let index = 0; index < tabs.length; index += 1) {
      const tabId = tabs[index].tab_id;
      const from = current.indexOf(tabId);
      if (from === index) continue;
      await pipe.call('tab.move', { tab_id: tabId, insert_index: index });
      current.splice(from, 1);
      current.splice(index, 0, tabId);
      moves += 1;
    }
    } catch (error) { errors.push({ workspace: tabs[0].workspace_id, error: error.message }); }
  }
  if (moves) snapshot = (await pipe.call('session.snapshot')).snapshot;
  return {
    snapshot,
    state: {
      divider_pane: plan.divider?.pane_id, workspace: plan.workspace,
      divider_workspace: plan.dividerWorkspace,
      tab_order: plan.tabs.map(tab => tab.tab_id),
      divider_tab_order: plan.dividerWorkspace === plan.workspace
        ? plan.tabs.map(tab => tab.tab_id) : plan.dividerTabs.map(tab => tab.tab_id),
      workspace_tab_orders: Object.fromEntries([...plan.workspaceOrders]
        .map(([workspace, tabs]) => [workspace, tabs.map(tab => tab.tab_id)])),
      promoted_tabs: plan.promotedTabs,
      moves,
      errors,
    },
  };
}
