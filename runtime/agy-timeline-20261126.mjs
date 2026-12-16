import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { AgyReporter } from '../agy-state.mjs';

const paneId = process.argv[2];
const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const call = (...args) => {
  const child = spawnSync('herdr', args, { encoding: 'utf8', windowsHide: true });
  if (child.status !== 0) throw Error(child.stderr || child.stdout || String(child.error));
  return child.stdout.trim() ? JSON.parse(child.stdout).result : undefined;
};
function query(file, sql, ...args) {
  try {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  } catch { return []; }
}
let previous = '';
const reporter = process.argv.includes('--report') ? new AgyReporter() : null;
const pipe = { async call(method, row) {
  if (row.pane_id !== paneId) throw Error('wrong test pane');
  const action = method.split('.')[1].replace('_', '-');
  call('pane', action, paneId, '--source', row.source, '--agent', row.agent,
    ...(row.state ? ['--state', row.state] : []),
    ...Object.entries(row.tokens || {}).flatMap(([key, value]) =>
      value === null ? ['--clear-token', key] : ['--token', `${key}=${value}`]));
} };
for (let i = 0; i < 85; i++) {
  const pane = call('pane', 'get', paneId)?.pane;
  if (!pane) break;
  const id = pane.tokens?.agy_title_session || pane.agent_session?.value;
  const steps = id ? query(path.join(root, 'conversations', `${id}.db`),
    'SELECT idx, step_type, status, hex(substr(metadata,1,16)) stamp, length(task_details) task FROM steps ORDER BY idx DESC LIMIT 5') : [];
  const summary = id ? query(path.join(root, 'conversation_summaries.db'),
    'SELECT status,step_count,last_modified_time,last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ?', id)[0] : null;
  const derived = reporter ? (await reporter.reconcile(pipe, { panes: [pane] })).get(id) : null;
  const sample = JSON.stringify({ herdr: pane.agent_status, token: pane.tokens?.agy_db_state, id, summary, steps, derived });
  if (previous !== sample) console.log(new Date().toISOString(), sample);
  previous = sample;
  await new Promise(resolve => setTimeout(resolve, 1000));
}
