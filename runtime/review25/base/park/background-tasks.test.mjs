import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backgroundBusyPanes, taskRunning } from './background-tasks.mjs';
import { bgRunningMetadata, childRunningMetadata, childRunningPanes } from './spawn-links.mjs';

const require = createRequire(import.meta.url);
const hook = require(path.join(os.homedir(), '.claude', 'hooks', 'herdr-bg-tasks.cjs'));

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-tasks-'));
  const dir = path.join(base, 'registry');
  const root = path.join(base, 'claude');
  const tasks = path.join(root, 'proj', 'sess', 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  return { dir, root, tasks };
}

const claude = (pane_id, tab_id, extra = {}) => ({
  pane_id, tab_id, agent: 'claude', agent_status: 'idle', agent_session: { value: 'S1' }, tokens: {}, ...extra,
});

test('hook registers a background Bash task and the listener sees it until it exits', () => {
  const { dir, root, tasks } = sandbox();
  const out = path.join(tasks, 'b123.output');
  fs.writeFileSync(out, 'working...\n');
  const payload = { tool_name: 'Bash', session_id: 'S1', tool_response: { backgroundTaskId: 'b123' } };
  hook.register(payload, { HERDR_PANE_ID: 'w8:pA' }, dir, root);
  hook.register({ ...payload, tool_response: {} }, { HERDR_PANE_ID: 'w8:pA' }, dir, root); // foreground: ignored
  const record = JSON.parse(fs.readFileSync(hook.registryPath('w8:pA', dir), 'utf8'));
  assert.equal(record.tasks.length, 1);
  assert.equal(record.tasks[0].output, out);
  const snapshot = { panes: [claude('w8:pA', 't1')], tabs: [] };
  assert.deepEqual([...backgroundBusyPanes(snapshot, { dir, root })], ['w8:pA']);
  fs.appendFileSync(out, '\n[exited with code 0]\n');
  assert.equal(backgroundBusyPanes(snapshot, { dir, root }).size, 0);
  assert.equal(fs.existsSync(hook.registryPath('w8:pA', dir)), false, 'finished record is pruned');
});

test('records of closed panes, other sessions or parked panes are dropped', () => {
  const { dir, root, tasks } = sandbox();
  fs.writeFileSync(path.join(tasks, 'b1.output'), '');
  hook.register({ tool_name: 'Bash', session_id: 'S1', tool_response: { backgroundTaskId: 'b1' } },
    { HERDR_PANE_ID: 'w8:pB' }, dir, root);
  const other = { panes: [claude('w8:pB', 't1', { agent_session: { value: 'S2' } })] };
  assert.equal(backgroundBusyPanes(other, { dir, root }).size, 0);
  assert.equal(fs.existsSync(hook.registryPath('w8:pB', dir)), false);
  hook.register({ tool_name: 'Bash', session_id: 'S1', tool_response: { backgroundTaskId: 'b1' } },
    { HERDR_PANE_ID: 'w8:pB' }, dir, root);
  assert.equal(backgroundBusyPanes({ panes: [] }, { dir, root }).size, 0);
});

test('stale tasks expire', () => {
  const { root } = sandbox();
  assert.equal(taskRunning({ id: 'x', output: null, started_at: Date.now() - 3 * 86400e3 }, Date.now(), root), false);
  assert.equal(taskRunning({ id: 'x', output: null, started_at: Date.now() }, Date.now(), root), true);
});

test('notification or successful TaskStop clears zero-byte output on the next pass', t => {
  const { dir, root, tasks } = sandbox();
  const projects = path.join(root, 'projects');
  const history = path.join(projects, 'proj', 'S1.jsonl');
  fs.mkdirSync(path.dirname(history), { recursive: true });
  const out = path.join(tasks, 'b123.output');
  const fixture = { panes: [claude('w8:pA', 't1')], tabs: [] };
  const options = { dir, root, projects };
  const register = (id) => hook.register({ tool_name: 'Bash', session_id: 'S1',
    tool_response: { backgroundTaskId: id } }, { HERDR_PANE_ID: 'w8:pA' }, dir, root);
  fs.writeFileSync(out, '');
  fs.writeFileSync(path.join(tasks, 'b124.output'), '');
  fs.closeSync(fs.openSync(history, 'w'));
  register('b123');
  register('b124');
  assert.equal(backgroundBusyPanes(fixture, options).size, 1);
  const prefix = JSON.stringify({ type: 'assistant', message: { content: [] }, pad: 'x'.repeat(1000) }) + '\n';
  const append = row => fs.appendFileSync(history, JSON.stringify(row) + '\n');
  const timing = [];
  for (const count of [1000, 10_000]) {
    fs.appendFileSync(history, prefix.repeat(count));
    const started = performance.now();
    assert.equal(backgroundBusyPanes(fixture, options).size, 1);
    timing.push(performance.now() - started);
  }
  t.diagnostic(`1MB/10MB append, one bounded pass: ${timing.map(n => n.toFixed(2)).join(' / ')} ms`);
  // Advance the bounded reader through the oversized backlog before checking the two new events.
  for (let i = 0; i < 26; i++) backgroundBusyPanes(fixture, options);
  append({ type: 'user', message: { content: '<task-notification><task-id>b123</task-id><status>completed</status></task-notification>' } });
  append({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TaskStop', id: 'call', input: { task_id: 'b124' } }] } });
  assert.equal(backgroundBusyPanes(fixture, options).size, 1, 'TaskStop request alone must not stop a task');
  append({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', is_error: false }] } });
  assert.equal(backgroundBusyPanes(fixture, options).size, 0);
});

test('a pane with background work reads as running, and so does its parent', () => {
  const parent = claude('p0', 'tp');
  const child = claude('c0', 'tc', { tokens: { spawned_by: 'S0' } });
  parent.agent_session = { value: 'S0' };
  const snapshot = { panes: [parent, child], tabs: [{ tab_id: 'tp' }, { tab_id: 'tc' }] };
  const none = childRunningPanes(snapshot, new Set());
  assert.equal(none.size, 0);
  const running = childRunningPanes(snapshot, new Set(['c0']));
  assert.ok(running.has('c0') && running.has('p0'));
  assert.equal(childRunningMetadata(child, true).tokens.child_running, '运行中');
});

test('hook registers Claude background Agent and SubagentStart/SubagentStop', () => {
  const { dir, root, tasks } = sandbox();
  const out = path.join(tasks, 'a123.output');
  fs.writeFileSync(out, 'running subagent\n');
  hook.register(
    { tool_name: 'Agent', session_id: 'S1', tool_response: { isAsync: true, agentId: 'a123', outputFile: out } },
    { HERDR_PANE_ID: 'w8:pSub' }, dir, root,
  );
  hook.register(
    { hook_event_name: 'SubagentStart', session_id: 'S1', agent_id: 'sub99' },
    { HERDR_PANE_ID: 'w8:pSub' }, dir, root,
  );
  const snapshot = { panes: [claude('w8:pSub', 't1')], tabs: [] };
  assert.deepEqual([...backgroundBusyPanes(snapshot, { dir, root })], ['w8:pSub']);

  fs.appendFileSync(out, '\n[exited with code 0]\n');
  assert.deepEqual([...backgroundBusyPanes(snapshot, { dir, root })], ['w8:pSub'], 'SubagentStart still active');

  hook.register(
    { hook_event_name: 'SubagentStop', session_id: 'S1', agent_id: 'sub99' },
    { HERDR_PANE_ID: 'w8:pSub' }, dir, root,
  );
  assert.equal(backgroundBusyPanes(snapshot, { dir, root }).size, 0);
  assert.equal(fs.existsSync(hook.registryPath('w8:pSub', dir)), false);
});

test('AGY panes read as background-busy only for running child conversations or live background tasks', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bg-'));
  const dbPath = path.join(base, 'conversation_summaries.db');
  const agyBgDir = path.join(base, 'agy-bg');
  fs.mkdirSync(agyBgDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT '',
    not_fully_idle NUMERIC NOT NULL DEFAULT 0,
    parent_conversation_id TEXT NOT NULL DEFAULT ''
  )`);
  // Stale not_fully_idle = 1 on an IDLE main conversation must NOT trigger busy.
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('conv-stale', 'CASCADE_RUN_STATUS_IDLE', 1, '');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('conv-parent', 'CASCADE_RUN_STATUS_IDLE', 0, '');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('conv-child', 'CASCADE_RUN_STATUS_RUNNING', 1, 'conv-parent');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('conv-task', 'CASCADE_RUN_STATUS_IDLE', 0, '');
  db.close();

  fs.writeFileSync(path.join(agyBgDir, 'p3.json'), JSON.stringify({
    pane_id: 'p3',
    conversation_id: 'conv-task',
    task_count: 1,
    running_subagents: 0,
    updated_at: Date.now(),
  }));

  const snapshot = {
    panes: [
      { pane_id: 'p1', tab_id: 't1', agent: 'agy', agent_status: 'idle', tokens: { agy_title_session: 'conv-stale' } },
      { pane_id: 'p2', tab_id: 't2', agent: 'agy', agent_status: 'idle', tokens: { agy_title_session: 'conv-parent' } },
      { pane_id: 'p3', tab_id: 't3', agent: 'agy', agent_status: 'idle', tokens: { agy_title_session: 'conv-task' } },
    ],
    tabs: [{ tab_id: 't1' }, { tab_id: 't2' }, { tab_id: 't3' }],
  };
  const busy = backgroundBusyPanes(snapshot, { dir: path.join(base, 'empty'), dbPath, agyBgDir });
  assert.deepEqual([...busy].sort(), ['p2', 'p3']);

  const setAction = bgRunningMetadata(snapshot.panes[1], true);
  assert.equal(setAction.reportAgent.state, 'working');
  assert.equal(setAction.metadata.tokens.bg_running, 'true');

  // An idle pane that already carries the token is settled; writing it again would loop forever.
  assert.equal(bgRunningMetadata({ agent: 'claude', pane_id: 'p', agent_status: 'idle', tokens: { bg_running: 'true' } }, true), null);

  const clearAction = bgRunningMetadata(
    { ...snapshot.panes[1], agent_status: 'working', tokens: { ...snapshot.panes[1].tokens, bg_running: 'true' } },
    false,
  );
  assert.equal(clearAction.releaseAgent.source, 'custom:bg-running');
  assert.equal(clearAction.metadata.tokens.bg_running, null);
});
