import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

export const agySource = 'custom:agy-db';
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
          const get = db.prepare('SELECT status, step_count, title, last_modified_time FROM conversation_summaries WHERE conversation_id = ?');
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
        // Some tool waits split into two agy cascades. Although the summary can be
        // IDLE in between, an open tool task or a new nonterminal step keeps it busy.
        let state;
        if (row?.status === RUNNING || task || child) state = 'working';
        else if (row?.status === IDLE && (row.step_count ?? 0) >= (last?.idx ?? -1) + 1) {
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
        const ended = !(changed && now - changed < SETTLE_MS) && (terminal || last?.step_type === 17 &&
          last.status === 3 && row?.status === IDLE && (row.step_count ?? 0) >= last.idx + 1);
        const turn = state === 'working' && !ended ? 'working' : 'idle';
        if (state) result.set(id, { state, turn, background: task || child, idx: last?.idx ?? -1,
          title: row?.title || '', timestamp: row?.last_modified_time || null });
      } catch { this.steps.delete(id); }
    }
    return result;
  }
}

export const agySession = pane => pane.tokens?.agy_title_session ||
  (pane.agent_session?.agent === 'agy' ? pane.agent_session.value : undefined);

export class AgyReporter {
  constructor(reader = new AgyState()) {
    this.reader = reader;
  }
  async reconcile(pipe, snapshot) {
    this.updated = false;
    const panes = snapshot.panes.filter(p => p.agent === 'agy' && p.tokens?.session_parked !== 'true');
    const known = this.reader.observe(panes.map(agySession));
    for (const pane of panes) {
      const row = known.get(agySession(pane));
      const state = row?.state ?? null, turn = row?.turn ?? null;
      const before = pane.tokens?.agy_db_state ?? null;
      const args = { pane_id: pane.pane_id, agent: 'agy', source: agySource };
      if (before !== state || (pane.tokens?.agy_turn ?? null) !== turn) {
        this.updated = true;
        // Do not compete with screen detection for ownership of the raw state.
        await pipe.call('pane.report_metadata', { ...args, tokens: { agy_db_state: state, agy_turn: turn } });
      }
    }
    return known;
  }
}
