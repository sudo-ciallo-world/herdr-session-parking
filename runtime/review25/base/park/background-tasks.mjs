// Claude hook registrations are reconciled with the session transcript and output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { endedTasks, pruneTaskHistory } from './claude-task-history.mjs';
import { agySession } from './agy-state.mjs';

export const registryDir = () => process.env.HERDR_BG_TASKS_DIR || path.join(os.homedir(), '.claude', 'herdr-bg');
export const agyBgRegistryDir = () =>
  process.env.HERDR_AGY_BG_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'herdr-agy-bg');
const taskRoot = () => path.join(os.tmpdir(), 'claude');
const MAX_AGE_MS = 48 * 3600 * 1000; // a task with no end marker after two days is treated as gone
const ENDED = /\[(?:exited with code -?\d+|killed|stopped|cancelled)[^\]]*\]\s*$/i;

function tail(file, bytes = 256) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(bytes, size);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally { fs.closeSync(fd); }
}

function findOutput(id, root = taskRoot()) {
  let projects = [];
  try { projects = fs.readdirSync(root); } catch { return null; }
  for (const project of projects) {
    let sessions = [];
    try { sessions = fs.readdirSync(path.join(root, project)); } catch { continue; }
    for (const session of sessions) {
      const file = path.join(root, project, session, 'tasks', `${id}.output`);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

export function taskRunning(task, now = Date.now(), root = taskRoot()) {
  if (!task || now - (task.started_at || 0) > MAX_AGE_MS) return false;
  const file = task.output || findOutput(task.id, root);
  if (!file) {
    if (task.kind === 'subagent') return true;
    return now - (task.started_at || 0) < 10 * 60 * 1000; // file not written yet
  }
  try { return !ENDED.test(tail(file)); } catch { return false; } // deleted output = gone
}

export function agyBusyPanes(snapshot, {
  dbPath = process.env.HERDR_AGY_DB_PATH || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
  agyBgDir = agyBgRegistryDir(),
  now = Date.now(),
} = {}) {
  const agyPanes = (snapshot.panes || []).filter(
    pane => pane.agent === 'agy' && pane.tokens?.session_parked !== 'true' && pane.tokens?.agy_title_session
  );
  if (!agyPanes.length) return new Set();

  const busy = new Set();

  // 1. Running child conversations (subagents) in conversation_summaries.db.
  // Do NOT treat main conversation's `not_fully_idle = 1` as busy — AGY can leave
  // `not_fully_idle = 1` after a background command exits even when status is IDLE.
  if (fs.existsSync(dbPath)) {
    const busyParents = new Set();
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare(
          "SELECT parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id != '' AND status = 'CASCADE_RUN_STATUS_RUNNING'"
        ).all();
        for (const row of rows) {
          if (row.parent_conversation_id) busyParents.add(row.parent_conversation_id);
        }
      } finally {
        db.close();
      }
    } catch { /* optional */ }
    for (const pane of agyPanes) {
      if (busyParents.has(pane.tokens.agy_title_session)) busy.add(pane.pane_id);
    }
  }

  // 2. Live background tasks / running subagents reported by agy-statusline.cjs.
  let bgFiles = [];
  try { bgFiles = fs.readdirSync(agyBgDir).filter(name => name.endsWith('.json')); } catch { return busy; }
  const panesById = new Map(agyPanes.map(pane => [pane.pane_id, pane]));
  for (const name of bgFiles) {
    const file = path.join(agyBgDir, name);
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const pane = panesById.get(record.pane_id);
    const fresh = typeof record.updated_at === 'number' && now - record.updated_at <= MAX_AGE_MS;
    const sameConv = !record.conversation_id || record.conversation_id === pane?.tokens?.agy_title_session;
    const active = Boolean(pane && fresh && sameConv && ((record.task_count || 0) > 0 || (record.running_subagents || 0) > 0));
    if (active) {
      busy.add(pane.pane_id);
    } else {
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return busy;
}

// pane_id set of live Claude/AGY panes that still have unfinished background tasks. Records for
// closed panes, other sessions or finished tasks are pruned as a side effect.
export function backgroundBusyPanes(snapshot, { dir = registryDir(), now = Date.now(), root, dbPath,
  agyBgDir = agyBgRegistryDir(), agyStates, projects = path.join(os.homedir(), '.claude', 'projects') } = {}) {
  const busy = agyStates ? new Set() : agyBusyPanes(snapshot, { dbPath, agyBgDir, now });
  if (agyStates) {
    for (const pane of snapshot.panes) {
      if (pane.agent !== 'agy' || pane.tokens?.session_parked === 'true') continue;
      const row = agyStates.get(agySession(pane));
      if (row?.background) busy.add(pane.pane_id);
      if (row?.state !== 'idle') continue;
      const file = path.join(agyBgDir, pane.pane_id.replace(/[^\w.-]/g, '_') + '.json');
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const registration = JSON.parse(raw);
        if (registration.conversation_id === agySession(pane) &&
          registration.updated_at <= Date.parse(row.timestamp) + 12_000 &&
          fs.readFileSync(file, 'utf8') === raw) fs.unlinkSync(file);
      } catch {}
    }
  }
  let files = [];
  try { files = fs.readdirSync(dir).filter(name => name.endsWith('.json')); } catch { pruneTaskHistory(new Set()); return busy; }
  const panes = new Map(snapshot.panes.map(pane => [pane.pane_id, pane]));
  const histories = new Set();
  for (const name of files) {
    const file = path.join(dir, name);
    let record, raw;
    try { raw = fs.readFileSync(file, 'utf8'); record = JSON.parse(raw); } catch { continue; }
    if (!record || !Array.isArray(record.tasks)) continue;
    const pane = panes.get(record.pane_id);
    const live = pane && pane.agent === 'claude' && pane.tokens?.session_parked !== 'true'
      && (!record.session_id || pane.agent_session?.value === record.session_id);
    const id = record.session_id || pane?.agent_session?.value;
    let ended;
    if (live && id) {
      histories.add(`${projects}:${id}`);
      ended = endedTasks(projects, id, pane.cwd, record.tasks.map(task => task?.id));
    }
    const tasks = live ? record.tasks.filter(task => !ended?.has(task?.id) && taskRunning(task, now, root)) : [];
    try {
      if (tasks.length === record.tasks.length && tasks.length) { busy.add(record.pane_id); continue; }
      if (fs.readFileSync(file, 'utf8') !== raw) { if (live) busy.add(record.pane_id); continue; }
      if (!tasks.length) fs.unlinkSync(file);
      else {
        const temporary = `${file}.${process.pid}.tmp`;
        try {
          fs.writeFileSync(temporary, JSON.stringify({ ...record, tasks }));
          if (fs.readFileSync(file, 'utf8') === raw) fs.renameSync(temporary, file);
        } finally { fs.rmSync(temporary, { force: true }); }
      }
    } catch { /* the hook may be rewriting it right now; next pass retries */ }
    if (tasks.length) busy.add(record.pane_id);
  }
  pruneTaskHistory(histories);
  return busy;
}
