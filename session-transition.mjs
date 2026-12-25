import { agentKind, sessionValue, parkingAction, waitReason } from './parking-policy.mjs';

// Only continue the second half of a transition that already stopped its own
// agent. Never treat an arbitrary shell in a reused tab as a recovery target.
export function interruptedHandoff(item, pane, record) {
  return !!item.session && !pane.agent && !sessionValue(pane)
    && ['starting', 'stopping'].includes(record?.status)
    && record.pane?.session_id === item.session && record.pane.terminal_id === item.terminal_id
    && pane.terminal_id === item.terminal_id && pane.pane_id === record.pane.pane_id;
}

// Position is a guard, never a request. A marker move can change many positions.
export function requestedMove(old, current, events) {
  if (!old?.below || !current.above || !current.pane.terminal_id) return false;
  return events.some(({ event, data }) => event === 'tab.moved' || event === 'tab_moved'
    ? [old.pane.tab_id, current.pane.tab_id].includes(data?.tab_id)
    : data?.pane?.terminal_id === current.pane.terminal_id);
}

export function transition(item, pane, child, background, now = Date.now()) {
  const action = parkingAction(pane, { childRunning: child || background });
  const key = JSON.stringify([pane.agent, pane.agent_status, sessionValue(pane), child, background,
    pane.tokens?.omp_current_model, pane.tokens?.omp_thinking, pane.tokens?.agy_db_state, pane.tokens?.short_model]);
  if (item.fingerprint !== key) {
    item.retry_at = 0;
    delete item.screenKey;
    item.fingerprint = key;
  }
  if (action === 'ignore') return { action };
  if (child || action === 'wait' && !background)
    return { action: 'wait', reason: waitReason(pane, { childRunning: child, background }) };
  if (background && !(agentKind(pane) === 'claude' && sessionValue(pane)
      && ['idle', 'done'].includes(pane.agent_status))) {
    return { action: 'wait', reason: waitReason(pane, { childRunning: child, background }) };
  }
  if (item.retry_at > now) return { action: 'defer' };
  return { action: 'park', command: agentKind(pane) === 'claude' && sessionValue(pane)
    ? 'auto-park-hung' : 'auto-park' };
}

export function codexBackground(screen) {
  const lines = screen.trimEnd().split(/\r?\n/);
  const cursor = lines.findLastIndex(line => /^\s*›/.test(line));
  if (cursor < 0) return undefined;
  return lines.slice(Math.max(0, cursor - 5), cursor)
    .some(line => /^\s*[1-9]\d* background terminals? running\s+·\s+\/ps\b/i.test(line));
}

export async function tail(pipe, pane) {
  const result = await pipe.call('pane.read', { pane_id: pane.pane_id, source: 'recent',
    lines: 100, format: 'text', strip_ansi: true });
  return ((result.read ?? result).text ?? '').trimEnd().split(/\r?\n/).slice(-18).join('\n');
}

export class CodexBackground {
  states = new Map();
  async observe(pipe, snapshot, busy, now = Date.now()) {
    const live = new Set();
    for (const pane of snapshot.panes) {
      if (pane.agent !== 'codex' || pane.tokens?.session_parked === 'true') continue;
      const id = pane.terminal_id;
      live.add(id);
      const key = JSON.stringify([sessionValue(pane), pane.agent_status]);
      let state = this.states.get(id);
      if (!state || key !== state.key) {
        state = { key, active: pane.tokens?.bg_running === 'true', next: 0, misses: 0 };
        this.states.set(id, state);
      }
      if (['idle', 'done', 'unknown'].includes(pane.agent_status) && now >= state.next) {
        const found = codexBackground(await tail(pipe, pane));
        if (found !== undefined) state.active = found;
        state.next = state.active || (found === undefined && ++state.misses < 3) ? now + 3000 : Infinity;
      }
      if (state.active) busy.add(pane.pane_id);
    }
    for (const id of this.states.keys()) if (!live.has(id)) this.states.delete(id);
  }
}
