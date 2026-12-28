import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { turnSignal } from './agy-events.mjs';

export const agySource = 'custom:agy-db';
const turnSource = 'custom:agy-turn';
export const agyRoot = () => path.join(os.homedir(), '.gemini', 'antigravity-cli');
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const sessionPattern = /^[a-f0-9-]{36}$/i;
const SETTLE_MS = 12_000;

function signature(file) {
  return ['', '-wal'].map(suffix => {
    try {
      const s = fs.statSync(file + suffix, { bigint: true });
      return `${s.ino}/${s.mtimeNs}/${s.size}`;
    } catch (error) {
      if (suffix && error.code === 'ENOENT') return '-';
      throw error;
    }
  }).join(':');
}

function read(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  try { return fn(db); } finally { db.close(); }
}

export class AgyState {
  constructor(root = agyRoot()) {
    this.root = root;
    this.steps = new Map();
    this.summaries = null;
  }

  observe(ids, now = Date.now()) {
    const live = [...new Set(ids)].filter(id => sessionPattern.test(id || ''));
    for (const id of this.steps.keys()) if (!live.includes(id)) this.steps.delete(id);
    const result = new Map();
    if (!live.length) { this.summaries = null; return result; }
    const file = path.join(this.root, 'conversation_summaries.db');
    let summary, childParents;
    try {
      const key = `${signature(file)}:${live.slice().sort().join(',')}`;
      if (this.summaries?.key !== key) {
        const data = read(file, db => {
          const waiting = db.prepare('PRAGMA table_info(conversation_summaries)').all()
            .some(c => c.name === 'has_waiting_steps') ? 'has_waiting_steps' : '0';
          const get = db.prepare(`SELECT status, step_count, title, last_modified_time, ${waiting} AS waiting
            FROM conversation_summaries WHERE conversation_id = ?`);
          // The stock DB has no index on parent_conversation_id. Use its time index
          // and a bounded recent window; do not scan the summaries table every pass.
          const recent = db.prepare(`SELECT parent_conversation_id, status, killed
            FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 512`).all();
          return {
            summary: new Map(live.map(id => [id, get.get(id)])),
            childParents: new Set(recent.filter(r => !r.killed && r.status === RUNNING && r.parent_conversation_id)
              .map(r => r.parent_conversation_id)),
          };
        });
        this.summaries = { key, ...data };
      }
      ({ summary, childParents } = this.summaries);
    } catch {
      this.summaries = null;
    }
    for (const id of live) {
      const stepFile = path.join(this.root, 'conversations', `${id}.db`);
      try {
        const key = signature(stepFile);
        let cached = this.steps.get(id);
        if (cached?.key !== key) {
          const data = read(stepFile, db => ({
            last: db.prepare('SELECT idx,step_type,status FROM steps ORDER BY idx DESC LIMIT 1').get(),
            waiting: Boolean(db.prepare('SELECT 1 FROM steps WHERE status = 9 LIMIT 1').get()),
            task: Boolean(db.prepare(`SELECT 1 FROM steps WHERE status = 2 AND step_type = 132
              AND task_details IS NOT NULL LIMIT 1`).get()),
          }));
          const lastChange = !cached || JSON.stringify(cached.last) !== JSON.stringify(data.last);
          // An already completed turn found on startup has no extra observation delay.
          cached = { key, ...data, changed: lastChange ? (cached ? now : 0) : cached.changed };
          this.steps.set(id, cached);
        }
        const row = summary?.get(id);
        const { last, task, changed } = cached;
        const child = childParents?.has(id) ?? false;
        const terminal = last?.step_type === 15 && last.status === 3;
        // Esc on a command approval leaves a cancelled step (6), without Stop.
        const cancelled = last?.status === 6 && row?.status === IDLE;
        const failed = cancelled || last?.step_type === 17 && last.status === 3;
        const current = (row?.step_count ?? 0) >= (last?.idx ?? -1) + 1;
        const waiting = cached.waiting || Boolean(row?.waiting && current && !terminal && !failed);
        // Some tool waits split into two agy cascades. Although the summary can be
        // IDLE in between, an open tool task or a new nonterminal step keeps it busy.
        let state;
        if (waiting || row?.status === RUNNING || task || child || (last?.step_type === 14 && !current)) state = 'working';
        else if (row?.status === IDLE && current) {
          state = changed && now - changed < SETTLE_MS ? 'working' : 'idle';
        } else if (last && (last.status === 2 || last.status === 8 || changed && now - changed < SETTLE_MS)) {
          state = 'working';
        } else if (terminal && row?.status === IDLE) {
          state = 'idle';
        }
        // 2026-12-24 user rule: a finished reply needs the user even while its background command or
        // subagent keeps running. `state` drives the running dot; `turn` is only the main conversation.
        // Step 15/3 = model reply. A tool call always follows it within a second (1075/1075 over 40 real
        // conversations), so a reply that stays last is final. Do not ask the summary: agy can leave it
        // stale for a whole run (seen at step 284 while the steps were at 307).
        // Step 17/3 = turn ended by an error (e.g. quota); agy may retry, so there the summary must agree.
        const ended = !waiting && (cancelled || !(changed && now - changed < SETTLE_MS) &&
          (terminal || failed && row?.status === IDLE && current));
        if (ended && !task && !child && row) state = 'idle';
        const turn = state === 'working' && !ended ? 'working' : 'idle';
        if (state) result.set(id, { state, turn, background: task || child, idx: last?.idx ?? -1,
          waiting, final: terminal, failed,
          title: row?.title || '', timestamp: row?.last_modified_time || null });
      } catch { this.steps.delete(id); }
    }
    return result;
  }
}

export const agySession = pane => pane.tokens?.agy_title_session ||
  (pane.agent_session?.agent === 'agy' ? pane.agent_session.value : undefined);

export class AgyReporter {
  constructor(reader = new AgyState(), events) {
    this.reader = reader;
    this.events = events;
    this.active = new Map();
  }
  async reconcile(pipe, snapshot, now = Date.now()) {
    this.updated = false;
    const panes = snapshot.panes.filter(p => p.agent === 'agy' && p.tokens?.session_parked !== 'true');
    const observed = this.reader.observe(panes.map(agySession), now);
    const known = new Map(observed);
    this.events?.drain(now);
    const live = new Set();
    for (const pane of panes) {
      const id = agySession(pane);
      const key = pane.terminal_id || pane.pane_id;
      const db = observed.get(id);
      const owner = pane.tokens?.agy_lifecycle;
      const managed = this.events && sessionPattern.test(id || '') && !pane.agent_session;
      const prior = this.active.get(key);
      const previous = prior?.id === id ? prior : undefined;
      const event = managed && this.events.take(pane, id);
      const signal = managed && turnSignal(db, previous?.signal, event, now);
      let state = db?.state ?? null, turn = db?.turn ?? null;
      if (signal) {
        turn = ['working', 'blocked'].includes(signal.status) ? 'working' : 'idle';
        state = db?.background ? 'working' : turn;
        known.set(id, { ...db, state, turn, waiting: signal.status === 'blocked' });
      }
      if (managed && (turn !== 'working' || db?.waiting || signal?.status === 'blocked')) this.events.live.add(id);
      live.add(key);
      const target = signal?.status || (db?.waiting ? 'blocked' :
        turn === 'working' ? 'working' : turn === 'idle' ? (db?.failed ? 'unknown' : 'idle') : null);
      // Take authority on a live turn and keep the result until the next
      // submit. Releasing at Stop replays the stale spinner and erases Done.
      const busy = target === 'working' || target === 'blocked';
      const changedSession = prior && !previous;
      // Short replies can complete within one debounce interval. Only bridge
      // that missed transition for a new step and an unseen, fresh Stop.
      const shortTurn = event?.event === 'stop' && signal?.status === 'idle' &&
        previous && !previous.busy && previous.idx !== db?.idx &&
        pane.agent_status === 'idle' && !pane.focused;
      const resume = owner && !changedSession;
      const lifecycle = managed && (resume || busy || signal) &&
        !(target === 'working' && db?.final && !signal && !resume && pane.agent_status === 'done')
        ? target : null;
      const before = pane.tokens?.agy_db_state ?? null;
      const args = { pane_id: pane.pane_id, agent: 'agy', source: agySource };
      const report = { ...args, source: turnSource };
      const send = async (method, params) => {
        this.updated = true;
        await pipe.call(method, params);
      };
      if (owner && (!lifecycle || changedSession)) {
        await send('pane.release_agent', report);
      }
      if (shortTurn) await send('pane.report_agent', { ...report, state: 'working' });
      if (lifecycle && busy && (owner !== target || !previous)) {
        await send('pane.report_agent', { ...report, state: target });
      }
      const tokens = { agy_db_state: state, agy_turn: turn };
      if (lifecycle || owner) tokens.agy_lifecycle = lifecycle;
      if (before !== state || (pane.tokens?.agy_turn ?? null) !== turn || (owner ?? null) !== lifecycle) {
        // Clear busy metadata before emitting idle so Herdr can notify once.
        await send('pane.report_metadata', { ...args, tokens });
      }
      if (lifecycle && !busy && (owner !== target || shortTurn || previous?.busy ||
          !previous && pane.agent_status === 'working')) {
        await send('pane.report_agent', { ...report, state: target });
      }
      if (managed) {
        this.active.set(key, { id, signal, busy, idx: db?.idx });
        if (event || (owner ?? null) !== lifecycle) this.events.log('agy-turn', {
          pane: pane.pane_id, status: target, event: event?.event ?? 'db', step: db?.idx,
        });
      } else this.active.delete(key);
    }
    for (const key of this.active.keys()) if (!live.has(key)) this.active.delete(key);
    return known;
  }
}
