import fs from 'node:fs';
import path from 'node:path';
import { agentKind, sessionValue } from './parking-policy.mjs';

// User rule 2026-12-05: when a parent agent exits but its tab stays open (the user typed /exit
// and may `--resume` later), its spawned children park with it; when that parent session shows
// up again in any pane, the children parked for this reason wake up.
// The exited pane carries `exited_session=<id>` so links and sidebar grouping survive the gap.
export const exitSource = 'custom:exit-follow';
const KINDS = new Set(['claude', 'codex', 'agy', 'omp']);
export const EXIT_GRACE_MS = 15_000;
const WAKE_RETRY_MS = 60_000;

function liveSession(pane) {
  const kind = agentKind(pane);
  if (!KINDS.has(kind) || pane.tokens?.session_parked === 'true') return null;
  return sessionValue(pane) || pane.tokens?.claude_title_session || null;
}

// Ids that prove a session is still present somewhere (running or parked), excluding the
// exited marker itself.
function presentIds(snapshot) {
  const ids = new Set();
  for (const pane of snapshot.panes) {
    const kind = agentKind(pane);
    if (!kind || kind === 'maki') continue;
    if (pane.tokens?.session_parked === 'true') {
      if (pane.tokens?.parked_session_id) ids.add(pane.tokens.parked_session_id);
      continue;
    }
    const live = liveSession(pane);
    if (live) ids.add(live);
  }
  return ids;
}

export class ExitFollow {
  constructor(saved = {}) {
    this.seen = new Map();
    this.exited = new Map(Object.entries(saved.exited || {}));
    this.parked = new Map(Object.entries(saved.parked || {}));
    this.epoch = undefined;
  }

  toJSON() {
    return { exited: Object.fromEntries(this.exited), parked: Object.fromEntries(this.parked) };
  }

  get busy() { return this.exited.size > 0 || this.parked.size > 0; }

  // Returns the work for one pass; the caller performs it (pipe calls, parking.py).
  observe(snapshot, epoch, enabled, now = Date.now(), parking = new Set()) {
    const result = { tokens: [], park: [], wake: [], resumed: [], exitedNow: [] };
    if (this.epoch !== epoch || !enabled) this.seen.clear();
    this.epoch = epoch;
    if (!enabled) return result;
    const panes = new Map(snapshot.panes.map(pane => [pane.pane_id, pane]));
    const present = presentIds(snapshot);

    for (const [paneId, record] of this.seen) {
      const pane = panes.get(paneId);
      if (!pane || pane.terminal_id !== record.terminal_id) { this.seen.delete(paneId); continue; }
      // A parked waiter takes ownership of the terminal. Its later handoff to
      // the resumed process can temporarily show only the login shell.
      if (pane.tokens?.session_parked === 'true' || String(pane.agent ?? '').startsWith('parked-')) {
        this.seen.delete(paneId);
        continue;
      }
      if (present.has(record.session) || parking.has(record.terminal_id)) continue;
      this.seen.delete(paneId);
      // A new session in the same pane (/clear) is not an exit.
      if (liveSession(pane) || String(pane.agent ?? '').startsWith('parked-')) continue;
      if (!this.exited.has(record.session)) {
        this.exited.set(record.session, { pane_id: paneId, terminal_id: pane.terminal_id, since: now });
        result.exitedNow.push({ session: record.session, pane: paneId });
      }
    }
    for (const pane of snapshot.panes) {
      const session = liveSession(pane);
      if (session) this.seen.set(pane.pane_id, { session, terminal_id: pane.terminal_id });
    }

    const marked = new Map();
    for (const [session, record] of this.exited) {
      const pane = panes.get(record.pane_id);
      if (present.has(session)) {
        this.exited.delete(session);
        result.resumed.push(session);
        continue;
      }
      // Tab closed (family cleanup closes children) or a different agent took the pane over.
      if (!pane || pane.terminal_id !== record.terminal_id || liveSession(pane)
          || String(pane.agent ?? '').startsWith('parked-')) {
        this.exited.delete(session);
        continue;
      }
      marked.set(pane.pane_id, session);
      if (now - record.since < EXIT_GRACE_MS) continue;
      const links = new Set([session, record.pane_id, record.terminal_id]);
      for (const child of snapshot.panes) {
        if (!links.has(child.tokens?.spawned_by) || !liveSession(child)) continue;
        result.park.push({ pane: child, parent: session });
      }
    }
    for (const pane of snapshot.panes) {
      const want = marked.get(pane.pane_id) ?? null;
      if ((pane.tokens?.exited_session ?? null) !== want) {
        result.tokens.push({ pane_id: pane.pane_id, source: exitSource, tokens: { exited_session: want } });
      }
    }

    for (const [terminal, record] of this.parked) {
      const pane = snapshot.panes.find(item => item.terminal_id === terminal);
      if (!pane || pane.tokens?.parked_session_id !== record.session
          || !String(pane.agent ?? '').startsWith('parked-')) {
        this.parked.delete(terminal);
        continue;
      }
      if (!present.has(record.parent) || this.exited.has(record.parent)) continue;
      if ((record.wake_at || 0) > now) continue;
      result.wake.push({ pane, record });
    }
    return result;
  }

  recordParked(pane, parent, now = Date.now()) {
    this.parked.set(pane.terminal_id, {
      pane_id: pane.pane_id, session: liveSession(pane) ?? sessionValue(pane), parent,
      parked_at: new Date(now).toISOString(),
    });
  }

  deferWake(terminal, now = Date.now()) {
    const record = this.parked.get(terminal);
    if (record) record.wake_at = now + WAKE_RETRY_MS;
  }

  forget(terminal) { this.parked.delete(terminal); }
}

// Same checks as retention-wake.mjs: journal still parked and the waiter prompt empty.
export async function wakeParked(pipe, runtime, pane) {
  const session = pane.tokens?.parked_session_id;
  if (!session || path.basename(session) !== session) return 'no-session';
  const journal = path.join(runtime, 'parked', `${session}.json`);
  if (!fs.existsSync(journal)) return 'no-journal';
  const record = JSON.parse(fs.readFileSync(journal, 'utf8'));
  if (record.status !== 'parked' || record.pane?.terminal_id !== pane.terminal_id) return 'not-parked';
  const read = await pipe.call('pane.read', {
    pane_id: pane.pane_id, source: 'recent', lines: 1000, format: 'text', strip_ansi: true,
  });
  const screen = typeof read === 'string' ? read : (read.read ?? read).text ?? '';
  const clean = screen.replace(/(?:\^\[\[|\x1b\[)(?:[IO]|48(?:;[0-9]+){4}t)/g, '');
  if (clean.trimEnd().split(/\r?\n/).at(-1)?.trim() !== '>') return 'prompt-has-input';
  const got = await pipe.call('pane.get', { pane_id: pane.pane_id });
  const live = got.pane ?? got;
  if (live.terminal_id !== pane.terminal_id || live.agent !== pane.agent) return 'target-changed';
  await pipe.call('pane.send_keys', { pane_id: pane.pane_id, keys: ['enter'] });
  return 'requested';
}
