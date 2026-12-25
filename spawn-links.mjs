import { agentKind, ownStatus } from './parking-policy.mjs';
import { backgroundBusyPanes } from './background-tasks.mjs';

// A dispatching agent marks its child pane with `spawned_by=<parent id>`; the id may be the
// parent's session, terminal or pane id, so the link survives parking and workspace moves.
export const spawnSource = 'custom:spawn-link';
// The agent row gets a branch mark (any wider prefix squeezes the agent name to "co…");
// the title row is padded to line up under the agent name.
export const childAgentPrefix = '╰ ';
export const childTitlePrefix = '⠀⠀';
export const childIndent = /^[⠀╰][⠀╰ ]*/;

export function identities(pane) {
  return [pane.agent_session?.value, pane.tokens?.parked_session_id,
    pane.tokens?.claude_title_session, pane.tokens?.agy_title_session,
    pane.tokens?.exited_session, pane.terminal_id, pane.pane_id].filter(Boolean);
}

// 2026-12-05: a parent whose agent exited (tab still open, waiting for resume) keeps owning
// its children through the `exited_session` token written by exit-follow.mjs.
export function ownsChildren(pane) {
  const kind = agentKind(pane);
  return (kind && kind !== 'maki') || !!pane.tokens?.exited_session;
}

export class OrphanLinks {
  constructor() { this.missing = new Map(); }
  observe(snapshot, epoch, enabled, now = Date.now()) {
    if (this.epoch !== epoch || !enabled) this.missing.clear();
    this.epoch = epoch;
    if (!enabled) return [];
    const owners = new Set(snapshot.panes.flatMap(identities));
    const next = new Map(), clear = [];
    for (const pane of snapshot.panes) {
      const parent = pane.tokens?.spawned_by;
      if (!parent || owners.has(parent)) continue;
      const key = JSON.stringify([pane.pane_id, pane.terminal_id, parent]);
      const old = this.missing.get(key) || { since: now, count: 0 };
      next.set(key, { since: old.since, count: old.count + 1 });
      if (old.count >= 2 && now - old.since >= 6000) clear.push(pane);
    }
    this.missing = next;
    return clear;
  }
}

export function baseKind(pane) {
  return (agentKind(pane) || '').replace(/^parked-/, '');
}

// Maps child tab id -> parent tab id within one workspace; cycles and same-tab links are dropped.
export function parentTabs(snapshot) {
  const owner = new Map();
  for (const pane of snapshot.panes) {
    if (!ownsChildren(pane)) continue;
    for (const id of identities(pane)) if (!owner.has(id)) owner.set(id, pane);
  }
  const parents = new Map();
  for (const pane of snapshot.panes) {
    const link = pane.tokens?.spawned_by;
    if (!link || parents.has(pane.tab_id)) continue;
    const parent = owner.get(link);
    if (!parent || parent.tab_id === pane.tab_id
        || parent.workspace_id !== pane.workspace_id) continue;
    parents.set(pane.tab_id, parent.tab_id);
  }
  for (const start of [...parents.keys()]) {
    const seen = new Set([start]);
    for (let tab = parents.get(start); tab; tab = parents.get(tab)) {
      if (seen.has(tab)) { parents.delete(start); break; }
      seen.add(tab);
    }
  }
  return parents;
}

export function childPanes(snapshot) {
  const parents = parentTabs(snapshot);
  return new Set(snapshot.panes.filter(pane => parents.has(pane.tab_id)
    && pane.tokens?.spawned_by).map(pane => pane.pane_id));
}

// Children are indented on both sidebar rows by prefixing their agent label and title;
// a separate row token would make Herdr insert a visible separator dot.
export function childMetadata(pane, isChild) {
  const strip = text => (text || '').replace(childIndent, '');
  if (!isChild) {
    return [pane.display_agent, pane.title].some(text => childIndent.test(text || ''))
      ? { clear_display_agent: true, clear_title: true } : null;
  }
  const parked = pane.tokens?.session_parked === 'true';
  const terminal = pane.terminal_title_stripped || '';
  const live = !parked && terminal && !/^管理员:|\.exe$/i.test(terminal) ? terminal : '';
  const display_agent = childAgentPrefix + baseKind(pane) + (parked ? ' (休眠)' : '');
  const title = childTitlePrefix + (live || strip(pane.title) || baseKind(pane));
  return display_agent === pane.display_agent && title === pane.title
    ? null : { display_agent, title };
}

// The patched Herdr client draws a working dot from this token on idle/done rows.
// A visible blocker keeps its own dot.
export const childRunningSource = 'custom:child-running';
export const childRunningLabel = '运行中';

function liveAgent(pane) {
  const kind = agentKind(pane);
  return kind && kind !== 'maki' && pane.tokens?.session_parked !== 'true';
}

// `background` = panes whose own Claude session still has background commands running
// (background-tasks.mjs). Such a pane reads as running itself and, like a working child,
// makes every ancestor read as running.
export function childRunningPanes(snapshot, background = backgroundBusyPanes(snapshot), includeSelf = true) {
  const parents = parentTabs(snapshot);
  const busyTabs = new Set();
  const bySelf = new Set();
  for (const pane of snapshot.panes) {
    const ownBackground = background.has(pane.pane_id) && liveAgent(pane);
    if (ownBackground && includeSelf) bySelf.add(pane.pane_id);
    if ((ownStatus(pane) !== 'working' && !ownBackground) || !liveAgent(pane)) continue;
    const seen = new Set([pane.tab_id]);
    for (let tab = parents.get(pane.tab_id); tab && !seen.has(tab); tab = parents.get(tab)) {
      busyTabs.add(tab);
      seen.add(tab);
    }
  }
  return new Set(snapshot.panes.filter(pane => (busyTabs.has(pane.tab_id) || bySelf.has(pane.pane_id))
    && liveAgent(pane)).map(pane => pane.pane_id));
}

export const bgRunningSource = 'custom:bg-running';

export function bgRunningMetadata(pane, bgBusy) {
  const active = !!bgBusy && liveAgent(pane);
  const marked = pane.tokens?.bg_running === 'true';
  if (!active) {
    if (!marked) return null;
    return {
      releaseAgent: { pane_id: pane.pane_id, source: bgRunningSource, agent: pane.agent },
      metadata: { pane_id: pane.pane_id, source: bgRunningSource, agent: pane.agent, tokens: { bg_running: null } },
    };
  }
  // The token alone carries this state (an idle pane never turns `working` here). Rewriting it for
  // an idle pane published an update event that started the next pass: an endless loop (2026-12-24).
  if (marked) return null;
  return {
    reportAgent: { pane_id: pane.pane_id, source: bgRunningSource, agent: pane.agent, state: 'working' },
    metadata: { pane_id: pane.pane_id, source: bgRunningSource, agent: pane.agent, tokens: { bg_running: 'true' } },
  };
}

export function childRunningMetadata(pane, running) {
  const marked = !!pane.tokens?.child_running;
  if (!running) return marked ? { clear_state_labels: true, tokens: { child_running: null } } : null;
  const labels = pane.state_labels || {};
  if (pane.tokens?.child_running === childRunningLabel && labels.idle === childRunningLabel
      && labels.done === childRunningLabel) return null;
  return {
    agent: pane.agent,
    state_labels: { idle: childRunningLabel, done: childRunningLabel },
    tokens: { child_running: childRunningLabel },
  };
}

// Tabs spawned (directly or transitively) by any of the given tabs.
export function descendantTabs(snapshot, tabIds) {
  const parents = parentTabs(snapshot);
  const roots = new Set(tabIds);
  const result = new Set();
  for (const child of parents.keys()) {
    const seen = new Set([child]);
    for (let tab = parents.get(child); tab && !seen.has(tab); tab = parents.get(tab)) {
      if (roots.has(tab)) { result.add(child); break; }
      seen.add(tab);
    }
  }
  return result;
}

// child tab id -> { parentTab, parentIds, childIds }, remembered between passes so a closed
// parent can be recognised even though its panes (and the link target) are gone.
export function families(snapshot) {
  const parents = parentTabs(snapshot);
  const result = new Map();
  for (const [child, parent] of parents) {
    const parentIds = snapshot.panes.filter(pane => pane.tab_id === parent && ownsChildren(pane))
      .flatMap(identities);
    const childIds = snapshot.panes.filter(pane => pane.tab_id === child).map(pane => pane.pane_id);
    if (parentIds.length && childIds.length) result.set(child, { parentTab: parent, parentIds, childIds });
  }
  return result;
}

// Child tabs whose parent agent vanished entirely (tab closed and no pane carries any of its
// ids any more — parking or moving keeps an id). Grandchildren follow on the next pass.
export function orphanedChildTabs(previous, snapshot) {
  if (!previous?.size) return [];
  const tabs = new Set(snapshot.tabs.map(tab => tab.tab_id));
  const panes = new Set(snapshot.panes.map(pane => pane.pane_id));
  const live = new Set(snapshot.panes.flatMap(identities));
  const orphans = [];
  for (const [child, family] of previous) {
    if (!tabs.has(child) || tabs.has(family.parentTab)) continue;
    if (family.parentIds.some(id => live.has(id))) continue;
    if (!family.childIds.every(id => panes.has(id))) continue;
    orphans.push(child);
  }
  return orphans;
}

// When a parent tab stays open in the same workspace but its agent rotates session ID
// (e.g. /clear or starting a fresh session in place), rebind its children's spawned_by
// to the parent's new identity so OrphanLinks does not detach them into top-level tabs.
export function rebindParentLinks(previous, snapshot) {
  if (!previous?.size) return [];
  const owners = new Set(snapshot.panes.filter(ownsChildren).flatMap(identities));
  const rebinds = [];
  for (const [childTab, family] of previous) {
    const parentPane = snapshot.panes.find(pane => pane.tab_id === family.parentTab && ownsChildren(pane));
    if (!parentPane) continue;
    const nextParent = identities(parentPane)[0];
    if (!nextParent) continue;
    for (const pane of snapshot.panes) {
      if (pane.tab_id !== childTab || pane.workspace_id !== parentPane.workspace_id) continue;
      const current = pane.tokens?.spawned_by;
      if (!current || owners.has(current) || current === nextParent) continue;
      rebinds.push({
        pane_id: pane.pane_id,
        terminal_id: pane.terminal_id,
        old_parent: current,
        parent: nextParent,
        parent_tab: family.parentTab,
      });
    }
  }
  return rebinds;
}
