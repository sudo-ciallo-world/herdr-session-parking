import assert from 'node:assert/strict';
import test from 'node:test';
import { activityRank, layoutPlan, reconcileLayout } from './sidebar-layout.mjs';
import { parkingAction } from './parking-policy.mjs';
import { childRunningMetadata, childRunningPanes } from './spawn-links.mjs';

// keep | retention | run0.. | divider, each tab holding one pane named after it.
function fixture(agents) {
  const ids = ['keep', 'retention', ...agents.map((_, i) => 'run' + i), 'divider'];
  return {
    workspaces: [{ workspace_id: 'local' }],
    tabs: ids.map(tab_id => ({ tab_id, workspace_id: 'local' })),
    panes: ids.map((id, i) => {
      const spec = agents[i - 2] || {};
      return {
        tab_id: id, pane_id: id, terminal_id: id, workspace_id: 'local',
        agent: i < 2 || id === 'divider' ? 'maki' : spec.agent || 'claude',
        agent_status: spec.status || 'idle',
        agent_session: i < 2 || id === 'divider' ? undefined : { agent: spec.agent || 'claude', value: 's-' + id },
        tokens: id === 'divider' ? { sidebar_separator: 'local-cloud' }
          : { ...(spec.parent ? { spawned_by: 's-' + spec.parent } : {}), ...(spec.tokens || {}) },
      };
    }),
  };
}

function mockPipe(snapshot) {
  const calls = [];
  const labels = new Map();
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'session.snapshot') return { snapshot };
      if (method === 'pane.report_metadata') {
        const pane = snapshot.panes.find(item => item.pane_id === params.pane_id);
        if (params.display_agent) pane.display_agent = params.display_agent;
        if (params.title) pane.title = params.title;
        // Herdr keeps state labels per source; mimic that for this source only.
        const key = pane.pane_id + '|' + params.source;
        if (params.clear_state_labels) labels.delete(key);
        if (params.state_labels) labels.set(key, params.state_labels);
        pane.state_labels = Object.assign({}, ...[...labels].filter(([k]) => k.startsWith(pane.pane_id + '|'))
          .map(([, v]) => v));
        if (!Object.keys(pane.state_labels).length) delete pane.state_labels;
        for (const [name, value] of Object.entries(params.tokens || {})) {
          if (value === null) delete pane.tokens[name]; else pane.tokens[name] = value;
        }
      }
      return {};
    },
  };
}

const labelCalls = pipe => pipe.calls.filter(call => call.method === 'pane.report_metadata'
  && call.params.source === 'custom:child-running').map(call => call.params);

test('a parent reads as running while its spawned child works, even after its own reply', () => {
  for (const status of ['idle', 'done']) {
    const snapshot = fixture([{ status }, { agent: 'codex', status: 'working', parent: 'run0' }]);
    assert.deepEqual([...childRunningPanes(snapshot)], ['run0'], status);
    const parent = snapshot.panes.find(pane => pane.pane_id === 'run0');
    assert.equal(activityRank(parent, true), 2);
    assert.deepEqual(childRunningMetadata(parent, true), {
      agent: 'claude', state_labels: { idle: '运行中', done: '运行中' }, tokens: { child_running: '运行中' },
    });
  }
});

test('grandparents follow a working grandchild; idle, blocked or parked children do not count', () => {
  const chain = fixture([{}, { parent: 'run0' }, { agent: 'codex', status: 'working', parent: 'run1' }]);
  assert.deepEqual([...childRunningPanes(chain)].sort(), ['run0', 'run1']);
  for (const child of [{ status: 'idle' }, { status: 'blocked' }, { status: 'done' },
    { status: 'working', tokens: { session_parked: 'true' } }]) {
    const snapshot = fixture([{}, { agent: 'codex', parent: 'run0', ...child }]);
    assert.equal(childRunningPanes(snapshot).size, 0, JSON.stringify(child));
  }
});

test('blocked and parked parents keep their own state', () => {
  const blocked = fixture([{ status: 'blocked' }, { status: 'working', parent: 'run0' }]);
  const parent = blocked.panes.find(pane => pane.pane_id === 'run0');
  assert.equal(activityRank(parent, childRunningPanes(blocked).has('run0')), 1);
  const parked = fixture([{ agent: 'parked-claude', tokens: { session_parked: 'true' } },
    { status: 'working', parent: 'run0' }]);
  parked.panes.find(pane => pane.pane_id === 'run0').agent_session = undefined;
  parked.panes.find(pane => pane.pane_id === 'run0').tokens.parked_session_id = 's-run0';
  assert.equal(childRunningPanes(parked).size, 0);
});

test('the group sorts with working agents instead of floating to the done block', () => {
  const snapshot = fixture([{ status: 'working' }, { status: 'done' },
    { status: 'done' }, { agent: 'codex', status: 'working', parent: 'run2' }]);
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run1', 'run0', 'run2', 'run3', 'divider']);
});

test('labels are written once, left alone while unchanged, and cleared when the child stops', async () => {
  const snapshot = fixture([{ status: 'done' }, { agent: 'codex', status: 'working', parent: 'run0' }]);
  const pipe = mockPipe(snapshot);
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(labelCalls(pipe), [{ pane_id: 'run0', source: 'custom:child-running', agent: 'claude',
    state_labels: { idle: '运行中', done: '运行中' }, tokens: { child_running: '运行中' } }]);
  pipe.calls.length = 0;
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(labelCalls(pipe), []);
  snapshot.panes.find(pane => pane.pane_id === 'run1').agent_status = 'idle';
  pipe.calls.length = 0;
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(labelCalls(pipe), [{ pane_id: 'run0', source: 'custom:child-running',
    clear_state_labels: true, tokens: { child_running: null } }]);
  const parent = snapshot.panes.find(pane => pane.pane_id === 'run0');
  assert.equal(parent.state_labels, undefined);
  assert.equal(parent.tokens.child_running, undefined);
  pipe.calls.length = 0;
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(labelCalls(pipe), []);
});

test('panes without a child link are never relabelled', () => {
  assert.equal(childRunningMetadata({ agent: 'claude', tokens: {} }, false), null);
  const snapshot = fixture([{ status: 'working' }, { status: 'done' }]);
  assert.equal(childRunningPanes(snapshot).size, 0);
});

test('dragging a running parent above the line waits for the child before parking', () => {
  const pane = { agent: 'claude', agent_status: 'done', agent_session: { agent: 'claude', value: 's' } };
  assert.equal(parkingAction(pane), 'park');
  assert.equal(parkingAction(pane, { childRunning: true }), 'wait');
});

test('a session woken in place above the line drops below at once, even while idle', () => {
  const snapshot = fixture([{ status: 'working' }]);
  const keep = snapshot.panes.find(pane => pane.pane_id === 'keep');
  Object.assign(keep, { agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', value: 's-keep' } });
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run0', 'divider']);
  const woken = layoutPlan(snapshot, 'retention', undefined, { promoteTerminals: new Set(['keep']) });
  assert.deepEqual(woken.tabs.map(tab => tab.tab_id), ['retention', 'run0', 'keep', 'divider']);
  assert.deepEqual(woken.promotedTabs, ['keep']);
  // A drag back up (pending park) still wins over the wake.
  const dragged = layoutPlan(snapshot, 'retention', undefined,
    { promoteTerminals: new Set(['keep']), retainedTerminals: new Set(['keep']) });
  assert.equal(dragged.tabs[0].tab_id, 'keep');
  // Still parked (waiter not resumed yet): stays put.
  keep.agent = 'parked-claude';
  assert.equal(layoutPlan(snapshot, 'retention', undefined,
    { promoteTerminals: new Set(['keep']) }).tabs[0].tab_id, 'keep');
});
