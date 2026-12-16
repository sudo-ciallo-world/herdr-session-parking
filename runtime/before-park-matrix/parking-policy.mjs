export function agentKind(pane) {
  return pane.agent_session?.agent || pane.agent;
}

export function sessionValue(pane) {
  return agentKind(pane) === 'agy' ? pane.tokens?.agy_title_session || pane.agent_session?.value
    : pane.agent_session?.value;
}

export function ownStatus(pane) {
  const raw = pane.agent_status;
  if (raw === 'blocked' || agentKind(pane) !== 'agy') return raw;
  const state = pane.tokens?.agy_db_state;
  if (state === 'working') return 'working';
  if (state === 'idle') return raw === 'done' ? 'done' : 'idle';
  return raw;
}

export function parkingAction(pane, { childRunning = false } = {}) {
  const kind = agentKind(pane);
  if (!kind || kind === 'maki' || pane.tokens?.session_parked === 'true') return 'ignore';
  // A parent whose spawned child is still working counts as running and parks after the child ends.
  if (childRunning || !['idle', 'done'].includes(ownStatus(pane))) return 'wait';
  if (!sessionValue(pane) || !['codex', 'omp', 'claude', 'agy'].includes(kind)) return 'wait';
  if (kind === 'agy' && pane.tokens?.agy_db_state !== 'idle') return 'wait';
  return 'park';
}
