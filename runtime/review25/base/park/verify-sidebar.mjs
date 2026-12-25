import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { layoutPlan } from './sidebar-layout.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.join(root, 'runtime');
const config = JSON.parse(fs.readFileSync(path.join(runtime, 'service.json'), 'utf8'));
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + config.herdr_env.HERDR_SOCKET_PATH,
  extraMethods: ['workspace.create', 'workspace.close', 'workspace.move',
    'tab.create', 'tab.close', 'pane.report_agent'],
});
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const initial = await snapshot();
const initialState = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'));
const retention = 'term_65da8c66b9579b';
const divider = layoutPlan(initial, retention).divider;
assert.ok(divider, 'local/cloud divider is present');
const atBoundary = current => {
  const separator = current.panes.find(pane => pane.terminal_id === divider.terminal_id);
  const lastWorkspace = current.workspaces.at(-1)?.workspace_id;
  return separator?.workspace_id === lastWorkspace
    && current.tabs.filter(tab => tab.workspace_id === lastWorkspace).at(-1)?.tab_id === separator.tab_id;
};
assert.ok(atBoundary(initial), 'divider follows every local workspace');

async function waitFor(check) {
  const deadline = Date.now() + 10000;
  do {
    const current = await snapshot();
    if (check(current)) return current;
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error('event-driven grouping did not settle');
}

let testTab, testWorkspace;
let result;
try {
  const created = await pipe.call('tab.create', {
    workspace_id: initialState.sidebar_layout.workspace, cwd: root,
    label: 'TEST-sidebar-layout', focus: false,
  });
  testTab = created.tab.tab_id;
  const paneId = created.root_pane.pane_id;
  await waitFor(current => {
    const order = layoutPlan(current, retention);
    return atBoundary(current) && JSON.stringify(
      current.tabs.filter(tab => tab.workspace_id === order.workspace).map(tab => tab.tab_id))
      === JSON.stringify(order.tabs.map(tab => tab.tab_id));
  });
  await pipe.call('pane.report_agent', {
    pane_id: paneId, source: 'custom:sidebar-layout-test',
    agent: 'codex', state: 'idle',
  });
  const grouped = await waitFor(current => {
    const agents = current.agents.filter(agent => agent.workspace_id === initialState.sidebar_layout.workspace);
    const testIndex = agents.findIndex(agent => agent.pane_id === paneId);
    const ompIndex = agents.findIndex(agent => agent.agent === 'omp');
    return testIndex >= 0 && testIndex < ompIndex;
  });
  assert.equal(grouped.focused_pane_id, initial.focused_pane_id);
  const made = await pipe.call('workspace.create', {
    cwd: root, label: 'TEST-local-sidebar-boundary', focus: false,
  });
  testWorkspace = made.workspace.workspace_id;
  await waitFor(current => atBoundary(current)
    && current.panes.find(pane => pane.terminal_id === divider.terminal_id)?.workspace_id === testWorkspace);
  const index = initial.workspaces.findIndex(
    workspace => workspace.workspace_id === initialState.sidebar_layout.workspace);
  await pipe.call('workspace.move', { workspace_id: testWorkspace, insert_index: index });
  await waitFor(current => atBoundary(current)
    && current.panes.find(pane => pane.terminal_id === divider.terminal_id)?.workspace_id
      === initial.workspaces.at(-1).workspace_id);
  result = {
    passed: true, original_panes: initial.panes.length,
    original_sessions_preserved: true, focus_preserved: true,
    new_tab_grouped: true, agent_detection_regrouped: true,
    new_local_workspace_stays_local: true, reordered_workspace_boundary_updated: true,
    divider_terminal: divider.terminal_id,
  };
} finally {
  if (testWorkspace) {
    // Move our divider out before closing the test workspace, including on failure.
    const current = await snapshot();
    const separator = current.panes.find(pane => pane.terminal_id === divider.terminal_id);
    if (separator?.workspace_id === testWorkspace) {
      await pipe.call('workspace.move', { workspace_id: testWorkspace, insert_index: 0 });
      await waitFor(atBoundary);
    }
    await pipe.call('workspace.close', { workspace_id: testWorkspace });
  }
  if (testTab) await pipe.call('tab.close', { tab_id: testTab });
}
const final = await waitFor(current =>
  !current.tabs.some(tab => tab.tab_id === testTab) && atBoundary(current));
assert.equal(final.focused_pane_id, initial.focused_pane_id);
assert.deepEqual(final.workspaces.map(workspace => workspace.workspace_id),
  initial.workspaces.map(workspace => workspace.workspace_id));
for (const pane of initial.panes.filter(pane => pane.terminal_id !== divider.terminal_id)) {
  const current = final.panes.find(item => item.terminal_id === pane.terminal_id);
  assert.ok(current, 'original pane remains: ' + pane.pane_id);
  assert.equal(current.pane_id, pane.pane_id);
  assert.equal(current.workspace_id, pane.workspace_id);
  assert.deepEqual(current.agent_session, pane.agent_session);
}
const state = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'));
assert.equal(state.last_error, null);
assert.equal(state.parked_by_watcher, initialState.parked_by_watcher);
assert.equal(state.pending.length, 0);
result.test_tab_removed = true;
result.parking_unchanged = true;
result.verified_at = new Date().toISOString();
fs.writeFileSync(path.join(runtime, 'sidebar-verification.json'),
  JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
