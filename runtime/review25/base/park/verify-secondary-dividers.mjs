import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
import { reconcileRetentionMarkers } from './retention-layout.mjs';

const config = JSON.parse(fs.readFileSync(new URL('./runtime/service.json', import.meta.url)));
const pipe = new HerdrPipe({
  pipePath: '\\\\.\\pipe\\' + config.herdr_env.HERDR_SOCKET_PATH,
});
const snapshot = (await pipe.call('session.snapshot')).snapshot;
const debug = snapshot.workspaces.filter(ws => ws.label === 'debug+dev');
const secondary = new Set(debug.slice(1).map(ws => ws.workspace_id));
const extras = snapshot.panes.filter(pane => secondary.has(pane.workspace_id)
  && pane.tokens?.sidebar_separator === 'workspace-retention');
assert.equal(extras.length, 0, 'secondary running rows remain');
assert.equal(snapshot.panes.filter(pane => pane.workspace_id === debug[0].workspace_id
  && pane.tokens?.sidebar_separator === 'workspace-retention').length, 1);
assert.ok(snapshot.panes.some(pane => pane.tokens?.sidebar_separator === 'local-cloud'));

// Read-only reconciliation must be stable: no API mutations or extra polling.
const readOnly = { async call(method) {
  assert.equal(method, 'session.snapshot', 'unexpected layout mutation: ' + method);
  return { snapshot };
} };
await reconcileRetentionMarkers(readOnly, snapshot);
const expanded = { workspaces: [], tabs: [], panes: [] };
for (let index = 0; index < 10; index++) {
  const suffix = '-' + index;
  expanded.workspaces.push(...snapshot.workspaces.map(ws => ({
    ...ws, workspace_id: ws.workspace_id + suffix,
    label: ws.label === 'debug+dev' && index > 0 ? 'load-fixture-' + index : ws.label,
  })));
  expanded.tabs.push(...snapshot.tabs.map(tab => ({
    ...tab, tab_id: tab.tab_id + suffix, workspace_id: tab.workspace_id + suffix,
  })));
  expanded.panes.push(...snapshot.panes.map(pane => ({
    ...pane, pane_id: pane.pane_id + suffix, terminal_id: pane.terminal_id + suffix,
    tab_id: pane.tab_id + suffix, workspace_id: pane.workspace_id + suffix,
  })));
}
const start = performance.now();
await reconcileRetentionMarkers({ async call(method) {
  assert.equal(method, 'session.snapshot', '10x snapshot unexpectedly mutated');
  return { snapshot: expanded };
} }, expanded);
const elapsed = performance.now() - start;
assert.ok(elapsed < 1000, '10x reconciliation exceeded one second');
console.log(JSON.stringify({
  secondary_workspaces: [...secondary], secondary_retention_rows: extras.length,
  main_retention_rows: 1, local_cloud_preserved: true,
  live_panes: snapshot.panes.length, load_panes: expanded.panes.length,
  load_reconcile_ms: elapsed, mutation_calls: 0,
}));
process.exit(0);
