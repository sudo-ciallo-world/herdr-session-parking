import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { activityRank, layoutPlan } from './sidebar-layout.mjs';
import { positionMap, primaryRetention } from './retention-layout.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.join(root, 'runtime');
const config = JSON.parse(fs.readFileSync(path.join(runtime, 'service.json'), 'utf8'));
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + config.herdr_env.HERDR_SOCKET_PATH,
  extraMethods: ['tab.create', 'tab.close', 'tab.move', 'pane.report_agent'],
});
const retention = 'term_65da8c66b9579b';
const snapshot = async () => (await pipe.call('session.snapshot')).snapshot;
const baselinePath = path.join(runtime, 'status-layout-baseline.json');
const receiptPath = path.join(runtime, 'status-layout-verification.json');
const initial = await snapshot();
const identity = pane => ({
  pane_id: pane.pane_id, terminal_id: pane.terminal_id, tab_id: pane.tab_id,
  workspace_id: pane.workspace_id,
  ...(pane.agent_session ? { agent_session: pane.agent_session } : {}),
});

if (process.argv.includes('--capture')) {
  fs.writeFileSync(baselinePath, JSON.stringify({
    time: new Date().toISOString(),
    panes: initial.panes.map(identity),
    focused: initial.focused_pane_id,
    watcher_pid: JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8')).pid,
  }, null, 2));
  console.log(JSON.stringify({ baseline: baselinePath, panes: initial.panes.length }));
  process.exit(0);
}

async function waitFor(check, description) {
  const deadline = Date.now() + 12000;
  do {
    const current = await snapshot();
    if (check(current)) return current;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + description);
}

function isOrdered(current) {
  const state = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'));
  const plan = layoutPlan(current, retention, undefined, {
    retainedTerminals: new Set(state.pending.map(item => item.terminal_id)),
  });
  return [...plan.workspaceOrders].every(([workspace, tabs]) =>
    JSON.stringify(current.tabs.filter(tab => tab.workspace_id === workspace).map(tab => tab.tab_id))
      === JSON.stringify(tabs.map(tab => tab.tab_id)));
}

const marker = primaryRetention(initial, retention);
const created = [];
const checks = [];
const source = 'custom:status-layout-test';
const report = (pane, state, agent = 'pi') => pipe.call('pane.report_agent', {
  pane_id: pane.pane_id, source, agent, state,
});
async function complete(pane, agent = 'pi') {
  await report(pane, 'working', agent);
  await waitFor(current => current.panes.find(item => item.pane_id === pane.pane_id)
    ?.agent_status === 'working', 'fixture enters working');
  await report(pane, 'idle', agent);
  await waitFor(current => current.panes.find(item => item.pane_id === pane.pane_id)
    ?.agent_status === 'done', 'background completion becomes done');
}
async function create(label) {
  const made = await pipe.call('tab.create', {
    workspace_id: marker.workspace_id, cwd: root, label: 'TEST-status-' + label, focus: false,
  });
  created.push(made.tab.tab_id);
  return made.root_pane;
}
const above = (current, pane) => positionMap(current, retention).get(pane.terminal_id)?.above;
const index = (current, pane) => current.tabs.findIndex(tab => tab.tab_id === pane.tab_id);
const startupRestoreCount = () => fs.readFileSync(path.join(runtime, 'watcher.log'), 'utf8')
  .split('\n').filter(line => line.includes('"event":"startup-restore"')).length;
let receipt;
try {
  await waitFor(isOrdered, 'production tabs sorted');
  const restoreCount = startupRestoreCount();
  const idle = await create('idle');
  const working = await create('working');
  const blocked = await create('blocked');
  const done = await create('done');
  for (const [pane, state] of [[idle, 'idle'], [working, 'working'], [blocked, 'blocked']]) {
    await report(pane, state);
  }
  await complete(done);
  const ordered = await waitFor(current => isOrdered(current)
    && index(current, done) < index(current, blocked)
    && index(current, blocked) < index(current, working)
    && index(current, working) < index(current, idle), 'done/blocked/working/idle priority');
  assert.equal(ordered.focused_pane_id, initial.focused_pane_id);
  checks.push('done-before-blocked-before-working-before-idle');
  await complete(idle);
  await waitFor(current => isOrdered(current)
    && index(current, idle) < index(current, blocked), 'status-only event reorders existing tab');
  checks.push('status-only-event-reorders-tab');

  const resumed = await create('resume-without-input');
  await pipe.call('tab.move', { tab_id: resumed.tab_id, insert_index: 0 });
  await waitFor(current => above(current, resumed), 'test shell placed above retention');
  // Let the shell's upward move settle before reporting an Agent, as a parked waiter would.
  await new Promise(resolve => setTimeout(resolve, 900));
  await report(resumed, 'idle');
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(above(await snapshot(), resumed), true);
  checks.push('resumed-idle-stays-above');
  await report(resumed, 'working');
  await waitFor(current => !above(current, resumed) && isOrdered(current),
    'resumed working Agent promoted');
  checks.push('resumed-working-promoted');

  await pipe.call('tab.move', { tab_id: resumed.tab_id, insert_index: 0 });
  await waitFor(current => above(current, resumed)
    && JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'))
      .pending.some(item => item.terminal_id === resumed.terminal_id), 'explicit parking remains pending');
  await report(resumed, 'blocked');
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(above(await snapshot(), resumed), true);
  checks.push('manual-parking-request-keeps-precedence');
  const current = await snapshot();
  const rows = current.tabs.filter(tab => tab.workspace_id === marker.workspace_id);
  await pipe.call('tab.move', { tab_id: resumed.tab_id,
    insert_index: rows.findIndex(tab => tab.tab_id === marker.tab_id) + 1 });
  await waitFor(current => !above(current, resumed) && isOrdered(current)
    && !JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'))
      .pending.some(item => item.terminal_id === resumed.terminal_id), 'manual move cancels parking');
  checks.push('moving-below-cancels-parking');

  const codexWorking = await create('codex-working');
  const codexIdle = await create('codex-idle');
  const omp = await create('omp-status');
  await report(codexWorking, 'working', 'codex');
  await report(codexIdle, 'idle', 'codex');
  for (const status of ['working', 'blocked', 'done']) {
    if (status === 'done') await complete(omp, 'omp');
    else await report(omp, status, 'omp');
    await waitFor(current => isOrdered(current)
      && index(current, codexWorking) < index(current, omp)
      && index(current, omp) < index(current, done)
      && index(current, done) < index(current, codexIdle),
    'active Codex > OMP ' + status + ' > other active > idle Codex');
    checks.push('omp-' + status + '-between-active-and-idle-codex');
  }
  await report(omp, 'unknown', 'omp');
  await report(omp, 'idle', 'omp');
  await waitFor(current => isOrdered(current)
    && current.panes.find(pane => pane.pane_id === omp.pane_id)?.agent_status === 'idle'
    && index(current, codexIdle) < index(current, omp), 'idle OMP returns below idle Codex');
  checks.push('idle-omp-returns-below-idle-codex');
  assert.equal(startupRestoreCount(), restoreCount,
    'subscription changes must not rerun parked-session recovery');
  checks.push('subscription-refresh-does-not-recover-sessions');
  receipt = { passed: true, checks };
} finally {
  for (const tab_id of created) await pipe.call('tab.close', { tab_id });
}
const final = await waitFor(current =>
  created.every(id => !current.tabs.some(tab => tab.tab_id === id)) && isOrdered(current),
  'fixture cleanup and final order');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
for (const pane of baseline.panes) {
  const current = final.panes.find(item => item.terminal_id === pane.terminal_id);
  assert.ok(current, 'original terminal retained: ' + pane.pane_id);
  assert.deepEqual(identity(current), pane, 'original pane/session retained: ' + pane.pane_id);
}
const state = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher-state.json'), 'utf8'));
assert.equal(state.connected, true);
assert.equal(state.status_connected, true);
assert.equal(state.last_error, null);
assert.notEqual(state.pid, baseline.watcher_pid);
assert.equal(final.focused_pane_id, initial.focused_pane_id);
receipt.verified_at = new Date().toISOString();
receipt.watcher_pid = state.pid;
receipt.original_panes_preserved = baseline.panes.length;
receipt.focus_preserved = true;
receipt.test_tabs_removed = true;
receipt.order = final.tabs.filter(tab => tab.workspace_id === marker.workspace_id).map(tab => ({
  tab: tab.tab_id, label: tab.label,
  panes: final.panes.filter(pane => pane.tab_id === tab.tab_id).map(pane => ({
    pane: pane.pane_id, state: pane.agent_status, priority: activityRank(pane),
    parked: pane.tokens?.session_parked === 'true',
  })),
}));
fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
console.log(JSON.stringify({ ...receipt, order: undefined, receipt: receiptPath }, null, 2));
