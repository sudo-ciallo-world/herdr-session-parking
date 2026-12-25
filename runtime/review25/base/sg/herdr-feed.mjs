import { setTimeout as sleep } from 'node:timers/promises';
import { applySource } from './interaction.mjs';
import { childParent } from './herdr-child.mjs';
import { fixture } from './card-admission.mjs';

const stateOf = row => row.dormant || row.tokens?.session_parked === 'true' ? 'dormant' :
  row.sessionClosed || row.open === false ? 'closed' :
  ['working','idle','blocked','done'].includes(row.state) ? row.state : 'open';

export function herdrReader({ store, request, coldDirectory, onError = () => {}, notify = () => {} }) {
  const abort = new AbortController(), jobs = new Map();
  let cursor, running, caughtUp = false, retryDelay = 1000;
  const unreadable = new Map();
  const enabled = () => store.row('meta', 'ctg:herdr-sources:v1')?.data?.value?.enabled !== false;
  function waitEnabled() {
    return new Promise(resolve => {
      const done = () => {
        store.off('commit', changed);
        abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const changed = () => { if (enabled()) done(); };
      store.on('commit', changed);
      abort.signal.addEventListener('abort', done, { once: true });
      if (abort.signal.aborted || enabled()) done();
    });
  }
  function apply(type, row, details) {
    return applySource(store, { type, coldDirectory, payload: { conversationId: row.id, source: 'herdr', title: row.title,
      focusTarget: row.paneId ? { paneId: row.paneId, sessionId: row.sessionId, terminalId: row.terminalId } : undefined,
      ...details } });
  }
  async function content(row) {
    const workRound = store.row('sessions', row.id)?.data?.finishedWorkRound;
    const key = JSON.stringify([row.id, workRound]);
    if (jobs.has(key)) return jobs.get(key);
    const current = () => {
      const data = store.row('sessions', row.id)?.data;
      return enabled() && data?.finishedWorkRound === workRound && ['idle','done'].includes(data?.state);
    };
    const job = (async () => {
      const old = store.row('sessions', row.id)?.data;
      let after = old?.cursor ?? 0, revision = old?.sourceRevision;
      // Scanning walks the transcript 4 MB at a time (a long session is >120 MB), so it has its own budget.
      for (let page = 0, scans = 0; page < 32 && scans < 512 && !abort.signal.aborted; page++) {
        if (!current()) return;
        const result = await request('/herdr/session', { conversationId: row.id, cursor: after, revision }, abort.signal);
        if (!current()) return;
        if (result.sourceError) {
          // Say it once per session: a silent return hid a 9-day capture gap (2026-12-23).
          if (unreadable.get(row.id) !== result.sourceError) {
            unreadable.set(row.id, result.sourceError);
            onError(Object.assign(new Error(`agent transcript unreadable: ${row.id}`), { code: 'TRANSCRIPT_UNREADABLE' }));
          }
          return;
        }
        unreadable.delete(row.id);
        if (result.scanning) { page--; scans++; continue; }
        if (!Array.isArray(result.messages)) return;
        for (let i = 0; i < result.messages.length || i === 0; i += 200) {
          const batch = result.messages.slice(i, i + 200);
          if (abort.signal.aborted) return;
          apply('capture', row, { messages: batch, cursor: i + 200 >= result.messages.length ? result.cursor : after,
            sourceRevision: result.revision, workRound });
        }
        if (result.complete || result.cursor === after) return;
        after = result.cursor; revision = result.revision;
      }
    })().catch(onError).finally(() => jobs.delete(key));
    jobs.set(key, job);
    return job;
  }
  async function inventory(list) {
    if (!enabled() || !list?.complete || !Array.isArray(list.sessions)) return;
    const known = new Set(), behind = [];
    for (const row of list.sessions) {
      if (typeof row.id !== 'string' || !row.id) continue;
      known.add(row.id);
      if (store.guardCards && fixture(row)) continue;
      const parentSessionId = childParent(row);
      if (parentSessionId) {
        apply('presence', row, { parentSessionId });
        continue;
      }
      const state = stateOf(row), before = store.row('sessions', row.id)?.data;
      apply('presence', row, { state, agent: row.agent, background: row.background === true,
        observedAt: state !== before?.state ? list.observedAt ?? store.clock() : before?.observedAt });
      if (state !== before?.state) notify(row.id, state);
      if (before?.state === 'working' && ['idle','done'].includes(state)) void content(row);
      else if (!caughtUp && before && ['idle','done'].includes(state)) behind.push(row);
    }
    // A reply that finished while this service was down never shows working -> idle; read those once per start.
    if (!caughtUp) { caughtUp = true; void (async () => { for (const row of behind) await content(row); })(); }
    const active = store.readRows(`SELECT id,version,data FROM sessions WHERE deleted=0 AND source='herdr'
      AND state IN ('working','idle','done','blocked','open')`);
    const gone = active.filter(row => !known.has(row.id));
    // Use the existing inventory-collapse guard during Herdr restarts.
    if (gone.length >= 3 && gone.length >= active.length / 2) return;
    for (const row of gone) apply('presence', { id: row.id }, { state: 'closed' });
  }
  async function watch() {
    while (!abort.signal.aborted) {
      try {
        if (!enabled()) { cursor = undefined; await waitEnabled(); continue; }
        // One waiting HTTP connection, no timer while Taskquay is healthy.
        // A change reads one inventory and touches changed rows only.
        const started = Date.now();
        const result = await request('/herdr/changes', { after: cursor, waitSeconds: 20 }, abort.signal);
        if (result.changed && enabled()) await inventory(await request('/herdr/sessions', {}, abort.signal));
        cursor = result.seq; retryDelay = 1000;
        if (!result.changed && Date.now() - started < 1000) await sleep(5000, null, { signal: abort.signal });
      } catch (error) {
        if (abort.signal.aborted) break;
        onError(error);
        await sleep(retryDelay, null, { signal: abort.signal }).catch(() => {});
        retryDelay = Math.min(60000, retryDelay * 2);
      }
    }
  }
  return { inventory, start: () => running ??= watch(), async close() {
    abort.abort(); await Promise.allSettled([running, ...jobs.values()]);
  } };
}

export function taskquayReader({ origin, token, port = 7676, fetcher = fetch }, { allowClose = false } = {}) {
  if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin) || !token || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Missing local Taskquay pairing');
  return async (route, body, signal) => {
    if (!['/herdr/session','/herdr/sessions','/herdr/changes'].includes(route) &&
        !(allowClose && route === '/herdr/close')) throw new Error('Invalid Herdr route');
    const timeout = AbortSignal.timeout(27_000);
    const response = await fetcher(`http://127.0.0.1:${port}/session-graph${route}`, { method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { 'Content-Type': 'application/json', 'X-Graph-Token': token, Origin: origin },
      body: JSON.stringify(body ?? {}) });
    if (!response.ok) throw Object.assign(new Error('Taskquay read failed'), { code: `TQ_${response.status}` });
    return response.json();
  };
}
