// Require positive browser proof to enter the existing session-close acceptance path.
export const WEB_CLOSE_REVISION = 'tab-removed-five-minute-v1';
export const WEB_CLOSE_DELAY = 5 * 60_000;
const PROOF_TTL = 20_000;
const CLOCK_SKEW = 1_000;

export function webCloseProof(command, now) {
  const e = command?.payload?.webCloseEvidence;
  if (!e || e.version !== 1 || e.kind !== 'tab-removed' ||
      !/^web-close:[a-f0-9-]{36}$/i.test(command.id) ||
      !Number.isSafeInteger(e.closedAt) || !Number.isSafeInteger(e.checkedAt) ||
      e.closedAt <= 0 || e.checkedAt - e.closedAt < WEB_CLOSE_DELAY ||
      e.checkedAt > now + CLOCK_SKEW || now - e.checkedAt > PROOF_TTL)
    return null;
  return { version: 1, kind: 'tab-removed', eventId: command.id, closedAt: e.closedAt, checkedAt: e.checkedAt };
}
export function webCloseGate(store, command) {
  const p = command.payload, now = store.clock();
  const proof = webCloseProof(command, now);
  const old = typeof p?.conversationId === 'string' && store.row('sessions', p.conversationId)?.data;
  if (!proof) return 'unverified_close';
  if (!old || old.source !== 'web') return 'unobserved_session';
  if (old.state === 'closed' || old.webCloseEvidence?.eventId === proof.eventId) return 'already_closed';
  if ((old.webLastSeenAt || 0) >= proof.closedAt) return 'seen_after_close';
  return null;
}
