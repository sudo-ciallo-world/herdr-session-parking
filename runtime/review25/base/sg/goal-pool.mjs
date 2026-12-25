import { activeCard } from './acceptance.mjs';
import { placeholderTitle } from './interaction.mjs';
import { dependencyRows } from './step-sync.mjs';

// The best-ranked open Tasks of each long-term goal channel, for FocusFlow's daily goals (12-23). FocusFlow used
// to see only tasks with an open chat tab, so work done in agent sessions (thesis, applications) never got in.
export function goalPool(store, each = 5) {
  const value = store.row('meta', 'graph:priority')?.data?.value ?? {}, pool = {};
  const excluded = new Set(value.excludedTaskIds ?? []), tiers = store.tiers?.() ?? new Map();
  const blocked = new Set(dependencyRows(store).filter(row => row.open).map(row => row.from));
  for (const id of value.orderedTaskIds ?? []) {
    if (excluded.has(id) || blocked.has(id)) continue;
    const node = store.row('nodes', id)?.data;
    const channel = node?.user?.goalChannel || value.items?.[id]?.goalChannel;
    if (!channel || channel === 'none' || pool[channel]?.length >= each) continue;
    if (node.type !== 'Task' || node.status === 'waiting' || placeholderTitle(node.title) || !open(store, node)) continue;
    (pool[channel] ??= []).push({ id, title: node.title, tier: tiers.get(id) ?? value.items?.[id]?.importanceTier ?? null });
  }
  return pool;
}

// Closed anywhere above means closed: accepting a project finishes what is in it.
function open(store, node) {
  const seen = new Set();
  for (let at = node; at; at = at.parentId && !seen.has(at.parentId) ? store.row('nodes', at.parentId)?.data : null) {
    if (!activeCard(at) || at.user?.accepted || at.nodeStatus === 'resolved') return false;
    seen.add(at.id);
  }
  return true;
}
