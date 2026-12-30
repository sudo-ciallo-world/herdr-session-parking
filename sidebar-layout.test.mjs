import assert from 'node:assert/strict';
import test from 'node:test';
import { activityRank, layoutPlan, reconcileLayout } from './sidebar-layout.mjs';

function fixture(kinds = ['omp', 'codex', 'codex', 'omp', null, 'omp', 'codex']) {
  const ids = ['keep', 'retention', ...kinds.map((_, i) => 'run' + i), 'divider'];
  return {
    focused_pane_id: 'run1',
    workspaces: [{ workspace_id: 'local' }],
    tabs: ids.map(tab_id => ({ tab_id, workspace_id: 'local' })),
    panes: ids.map((tab_id, i) => ({
      tab_id, pane_id: tab_id, terminal_id: tab_id, workspace_id: 'local',
      agent: i < 2 || tab_id === 'divider' ? 'maki' : kinds[i - 2],
      tokens: tab_id === 'divider' ? { sidebar_separator: 'local-cloud' } : {},
    })),
  };
}

test('keeps retained tabs intact and puts local omp after codex', () => {
  assert.deepEqual(layoutPlan(fixture(), 'retention').tabs.map(tab => tab.tab_id), [
    'keep', 'retention', 'run1', 'run2', 'run6', 'run0', 'run3', 'run5',
    'run4', 'divider',
  ]);
});

test('groups other harnesses without changing their internal order', () => {
  assert.deepEqual(layoutPlan(fixture(['pi', 'omp', 'claude', 'pi', 'codex']),
    'retention').tabs.map(tab => tab.tab_id), [
    'keep', 'retention', 'run2', 'run4', 'run1', 'run0', 'run3', 'divider',
  ]);
});

test('does not alter another workspace or cross the retention line', () => {
  const snapshot = fixture();
  snapshot.workspaces.unshift({ workspace_id: 'elsewhere' });
  snapshot.tabs.unshift({ tab_id: 'other', workspace_id: 'elsewhere' });
  snapshot.panes.unshift({
    tab_id: 'other', workspace_id: 'elsewhere', agent: 'omp',
  });
  const plan = layoutPlan(snapshot, 'retention');
  assert.equal(plan.tabs[0].tab_id, 'keep');
  assert.equal(plan.tabs.some(tab => tab.tab_id === 'other'), false);
  assert.equal(layoutPlan(snapshot, 'missing'), null);
});

test('Vikunja ordinary tabs move below its retention separator', () => {
  const snapshot = fixture([null, 'omp']);
  snapshot.workspaces[0].label = 'Vikunja Task Queue';
  const ordinary = snapshot.tabs.find(tab => tab.tab_id === 'run0');
  snapshot.tabs = [ordinary, ...snapshot.tabs.filter(tab => tab !== ordinary)];
  const plan = layoutPlan(snapshot, 'retention');
  assert.ok(plan.tabs.findIndex(tab => tab.tab_id === 'retention')
    < plan.tabs.findIndex(tab => tab.tab_id === 'run0'));
  assert.equal(plan.tabs.at(-1).tab_id, 'divider');
});

test('finds both separators by tab label after restart metadata is reloaded', () => {
  const snapshot = fixture();
  snapshot.tabs.find(tab => tab.tab_id === 'retention').label = '保留线';
  snapshot.tabs.find(tab => tab.tab_id === 'divider').label = '本地 / 云端';
  snapshot.panes.find(pane => pane.pane_id === 'retention').terminal_id = 'new-retention';
  snapshot.panes.find(pane => pane.pane_id === 'divider').tokens = {};
  const plan = layoutPlan(snapshot, 'old-retention', 'local');
  assert.equal(plan.divider.pane_id, 'divider');
});

test('new tabs before or after the divider join their harness group', () => {
  const snapshot = fixture(['codex', 'omp']);
  snapshot.tabs.push({ tab_id: 'new', workspace_id: 'local' });
  snapshot.panes.push({
    tab_id: 'new', workspace_id: 'local', pane_id: 'new', agent: 'codex',
  });
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id), [
    'keep', 'retention', 'run0', 'new', 'run1', 'divider',
  ]);
});

test('the local/cloud divider follows all local workspaces, including phone-created osint', () => {
  const snapshot = fixture(['codex', 'omp']);
  snapshot.workspaces.push({ workspace_id: 'osint', label: 'osint' });
  snapshot.tabs.push({ tab_id: 'phone', workspace_id: 'osint' });
  snapshot.panes.push({
    tab_id: 'phone', pane_id: 'phone', terminal_id: 'phone',
    workspace_id: 'osint', cwd: 'X:\\projects\\osint', agent: 'codex',
    display_agent: 'phone-codex-test',
  });
  const plan = layoutPlan(snapshot, 'retention');
  assert.equal(plan.dividerWorkspace, 'osint');
});

test('a divider already in the last workspace leaves local workspaces and retained tabs intact', () => {
  const snapshot = fixture(['codex', 'omp']);
  snapshot.workspaces.push({ workspace_id: 'osint' });
  snapshot.tabs.push({ tab_id: 'phone', workspace_id: 'osint' });
  snapshot.panes.push({
    tab_id: 'phone', pane_id: 'phone', terminal_id: 'phone',
    workspace_id: 'osint', agent: 'codex',
  });
  snapshot.tabs.find(tab => tab.tab_id === 'divider').workspace_id = 'osint';
  snapshot.panes.find(pane => pane.pane_id === 'divider').workspace_id = 'osint';
  const plan = layoutPlan(snapshot, 'retention');
  assert.deepEqual(plan.tabs.map(tab => tab.tab_id), [
    'keep', 'retention', 'run0', 'run1',
  ]);
  assert.deepEqual(plan.dividerTabs.map(tab => tab.tab_id), ['phone', 'divider']);
});

function mockPipe(snapshot) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'session.snapshot') return { snapshot };
      if (method === 'pane.report_metadata') {
        const pane = snapshot.panes.find(item => item.pane_id === params.pane_id);
        if (params.clear_display_agent) delete pane.display_agent;
        if (params.clear_title) delete pane.title;
        if (params.display_agent) pane.display_agent = params.display_agent;
        if (params.title) pane.title = params.title;
        return {};
      }
      if (method === 'pane.move') {
        assert.equal(params.focus, false);
        assert.equal(params.destination.type, 'new_tab');
        const pane = snapshot.panes.find(item => item.pane_id === params.pane_id);
        assert.equal(pane.tokens?.sidebar_separator, 'local-cloud');
        const tab = snapshot.tabs.find(item => item.tab_id === pane.tab_id);
        tab.workspace_id = params.destination.workspace_id;
        tab.label = params.destination.label;
        pane.workspace_id = tab.workspace_id;
        const index = snapshot.tabs.indexOf(tab);
        snapshot.tabs.splice(index, 1);
        snapshot.tabs.push(tab);
        return {};
      }
      assert.equal(method, 'tab.move');
      const rows = snapshot.tabs.filter(tab =>
        tab.workspace_id === snapshot.tabs.find(item => item.tab_id === params.tab_id).workspace_id);
      const from = rows.findIndex(tab => tab.tab_id === params.tab_id);
      const [tab] = rows.splice(from, 1);
      rows.splice(params.insert_index - (params.insert_index > from ? 1 : 0), 0, tab);
      const queue = [...rows];
      snapshot.tabs = snapshot.tabs.map(item =>
        item.workspace_id === tab.workspace_id ? queue.shift() : item);
      return {};
    },
  };
}

test('reconciliation moves only the divider when a local workspace appears after it', async () => {
  const snapshot = fixture(['codex', 'omp']);
  snapshot.workspaces.push({ workspace_id: 'osint' });
  snapshot.tabs.push({ tab_id: 'phone', workspace_id: 'osint' });
  snapshot.panes.push({
    tab_id: 'phone', pane_id: 'phone', terminal_id: 'phone',
    workspace_id: 'osint', agent: 'codex',
  });
  const pipe = mockPipe(snapshot);
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(pipe.calls.filter(call => call.method === 'pane.move'), [{
    method: 'pane.move',
    params: {
      pane_id: 'divider', focus: false,
      destination: { type: 'new_tab', workspace_id: 'osint', label: '\u672c\u5730 / \u4e91\u7aef' },
    },
  }]);
  assert.equal(snapshot.tabs.at(-1).tab_id, 'divider');
  assert.equal(snapshot.panes.find(pane => pane.pane_id === 'phone').workspace_id, 'osint');
  assert.deepEqual(snapshot.workspaces.map(workspace => workspace.workspace_id), ['local', 'osint']);
  assert.equal(snapshot.focused_pane_id, 'run1');
  pipe.calls.length = 0;
  assert.equal((await reconcileLayout(pipe, snapshot, 'retention')).state.moves, 0);
  assert.deepEqual(pipe.calls, []);
});

test('moving the final workspace updates the divider without moving user workspaces', async () => {
  const snapshot = fixture(['codex']);
  snapshot.workspaces.unshift({ workspace_id: 'osint' });
  const divider = snapshot.panes.find(pane => pane.pane_id === 'divider');
  divider.workspace_id = 'osint';
  snapshot.tabs.find(tab => tab.tab_id === 'divider').workspace_id = 'osint';
  const pipe = mockPipe(snapshot);
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.equal(divider.workspace_id, 'local');
  assert.equal(snapshot.tabs.at(-1).tab_id, 'divider');
  assert.deepEqual(snapshot.workspaces.map(workspace => workspace.workspace_id), ['osint', 'local']);
});

test('reconciliation is idempotent and never invokes focus or pane input', async () => {
  const snapshot = fixture();
  const calls = [];
  const pipe = {
    async call(method, params) {
      calls.push(method);
      if (method === 'session.snapshot') return { snapshot };
      assert.equal(method, 'tab.move');
      const from = snapshot.tabs.findIndex(tab => tab.tab_id === params.tab_id);
      const [tab] = snapshot.tabs.splice(from, 1);
      snapshot.tabs.splice(params.insert_index, 0, tab);
    },
  };
  const first = await reconcileLayout(pipe, snapshot, 'retention');
  assert.ok(first.state.moves > 0);
  calls.length = 0;
  const second = await reconcileLayout(pipe, snapshot, 'retention');
  assert.equal(second.state.moves, 0);
  assert.deepEqual(calls, []);
  assert.equal(snapshot.focused_pane_id, 'run1');
});

test('active Claude precedes active Codex, OMP and other harnesses, then every idle Agent', () => {
  const snapshot = fixture(['codex', 'omp', 'claude', 'codex', 'omp', null, 'codex']);
  const states = ['idle', 'working', 'blocked', 'done', 'done', 'done', 'working'];
  states.forEach((state, index) => {
    snapshot.panes.find(pane => pane.pane_id === 'run' + index).agent_status = state;
  });
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id), [
    'keep', 'retention', 'run2', 'run3', 'run6', 'run4', 'run1', 'run0', 'run5', 'divider',
  ]);
});

test('resumed active tabs leave retention, while idle and parked tabs stay above', () => {
  for (const [kind, state] of ['codex', 'omp', 'pi', 'claude', 'agy', 'opencode']
    .flatMap(kind => ['done', 'blocked', 'working'].map(state => [kind, state]))) {
    const snapshot = fixture(['codex']);
    const kept = snapshot.panes.find(pane => pane.pane_id === 'keep');
    kept.agent = kind;
    kept.agent_status = state;
    assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id), [
      'retention', 'keep', 'run0', 'divider',
    ], kind + ':' + state);
    assert.deepEqual(layoutPlan(snapshot, 'retention').promotedTabs, ['keep']);
    kept.tokens.session_parked = 'true';
    assert.equal(layoutPlan(snapshot, 'retention').tabs[0].tab_id, 'keep');
    delete kept.tokens.session_parked;
    kept.agent_status = 'idle';
    assert.equal(layoutPlan(snapshot, 'retention').tabs[0].tab_id, 'keep');
    kept.agent_status = 'unknown';
    assert.equal(layoutPlan(snapshot, 'retention').tabs[0].tab_id, 'keep');
  }
});

test('all non-idle OMP states fall between non-idle and idle Codex', () => {
  for (const state of ['done', 'blocked', 'working']) {
    const snapshot = fixture(['codex', 'omp', 'codex', 'pi']);
    ['idle', state, 'working', 'done'].forEach((status, index) => {
      snapshot.panes.find(pane => pane.pane_id === 'run' + index).agent_status = status;
    });
    assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
      ['keep', 'retention', 'run2', 'run1', 'run3', 'run0', 'divider'], state);
  }
});

test('OMP status order precedes provider variants and session kinds resolve custom labels', () => {
  const snapshot = fixture(['omp', 'omp', 'omp', 'phone-custom']);
  ['working', 'done', 'blocked', 'working'].forEach((state, index) => {
    const pane = snapshot.panes.find(pane => pane.pane_id === 'run' + index);
    pane.agent_status = state;
    pane.tokens.harness_omp = ['aaa', 'zzz', 'mmm', ''][index];
  });
  snapshot.panes.find(pane => pane.pane_id === 'run3').agent_session =
    { agent: 'codex', value: 'phone-session' };
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run3', 'run1', 'run2', 'run0', 'divider']);
});

test('an explicit pending parking request is not pulled back below the separator', () => {
  const snapshot = fixture(['codex']);
  Object.assign(snapshot.panes[0], { agent: 'codex', agent_status: 'working' });
  const options = { retainedTerminals: new Set(['keep']) };
  for (const state of ['working', 'blocked', 'done']) {
    snapshot.panes[0].agent_status = state;
    assert.equal(layoutPlan(snapshot, 'retention', undefined, options).tabs[0].tab_id, 'keep');
  }
});

test('status promotion and ordering apply independently in every retained workspace', async () => {
  const snapshot = fixture(['codex', 'omp']);
  snapshot.panes.find(pane => pane.pane_id === 'run1').agent_status = 'working';
  snapshot.workspaces.unshift({ workspace_id: 'other' });
  for (const [id, state] of [['awake', 'blocked'], ['separator', 'idle'],
    ['idle', 'idle'], ['done', 'done'], ['working', 'working']]) {
    snapshot.tabs.push({ tab_id: id, workspace_id: 'other' });
    snapshot.panes.push({
      tab_id: id, pane_id: id, terminal_id: id, workspace_id: 'other',
      agent: id === 'separator' ? 'maki' : 'codex', agent_status: state,
      tokens: id === 'separator' ? { sidebar_separator: 'workspace-retention' } : {},
    });
  }
  const pipe = mockPipe(snapshot);
  const result = await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(result.state.workspace_tab_orders.other,
    ['separator', 'done', 'awake', 'working', 'idle']);
  assert.deepEqual(snapshot.tabs.filter(tab => tab.workspace_id === 'other').map(tab => tab.tab_id),
    result.state.workspace_tab_orders.other);
  assert.deepEqual(result.state.promoted_tabs, ['awake']);
  assert.deepEqual(result.state.tab_order, ['keep', 'retention', 'run1', 'run0', 'divider']);
  assert.equal(snapshot.focused_pane_id, 'run1');
  pipe.calls.length = 0;
  assert.equal((await reconcileLayout(pipe, snapshot, 'retention')).state.moves, 0);
  assert.deepEqual(pipe.calls, []);
});

test('a split tab follows its highest priority agent without changing pane membership', () => {
  const snapshot = fixture(['codex', 'codex']);
  snapshot.panes.push({
    pane_id: 'split', tab_id: 'run1', terminal_id: 'split', workspace_id: 'local',
    agent: 'omp', agent_status: 'done',
  });
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run1', 'run0', 'divider']);
  assert.equal(snapshot.panes.filter(pane => pane.tab_id === 'run1').length, 2);
});

test('parked metadata and dividers cannot masquerade as active agents', () => {
  assert.equal(activityRank({ agent: 'parked-codex', agent_status: 'done',
    tokens: { session_parked: 'true' } }), 3);
  assert.equal(activityRank({ agent: 'maki', agent_status: 'working' }), 4);
  assert.equal(activityRank({ agent_status: 'done' }), 4);
  assert.equal(activityRank({ agent: 'phone-codex', agent_status: 'blocked',
    agent_session: { agent: 'codex', value: 'session' } }), 1);
});

function family(snapshot, child, parent, link = parent) {
  const pane = snapshot.panes.find(item => item.pane_id === child);
  pane.tokens = { ...pane.tokens, spawned_by: link };
}

test('a spawned child sits directly under its parent whatever its own state', () => {
  for (const state of ['working', 'done', 'idle', 'blocked']) {
    const snapshot = fixture(['codex', 'claude', 'codex', 'codex']);
    const status = { run0: 'working', run1: 'working', run2: 'done', run3: state };
    for (const pane of snapshot.panes) if (status[pane.pane_id]) pane.agent_status = status[pane.pane_id];
    family(snapshot, 'run3', 'run1');
    assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
      ['keep', 'retention', 'run1', 'run3', 'run2', 'run0', 'divider'], state);
  }
});

test('siblings keep their relative order and the parent state places the whole group', () => {
  const snapshot = fixture(['codex', 'claude', 'codex', 'codex']);
  snapshot.panes.find(pane => pane.pane_id === 'run0').agent_status = 'working';
  snapshot.panes.find(pane => pane.pane_id === 'run2').agent_status = 'working';
  family(snapshot, 'run3', 'run1');
  family(snapshot, 'run2', 'run1');
  // Parent idle: the working children do not pull it above the active Codex.
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run0', 'run1', 'run2', 'run3', 'divider']);
  snapshot.panes.find(pane => pane.pane_id === 'run1').agent_status = 'working';
  snapshot.panes.find(pane => pane.pane_id === 'run2').agent_status = 'done';
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run1', 'run2', 'run3', 'run0', 'divider']);
});

test('a retained parent keeps its children with it above the line', () => {
  const snapshot = fixture(['codex', 'codex']);
  const keep = snapshot.panes.find(pane => pane.pane_id === 'keep');
  Object.assign(keep, { agent: 'parked-claude', agent_status: 'idle',
    tokens: { session_parked: 'true', parked_session_id: 'parent-session' } });
  snapshot.panes.find(pane => pane.pane_id === 'run1').agent_status = 'working';
  family(snapshot, 'run1', 'keep', 'parent-session');
  const plan = layoutPlan(snapshot, 'retention');
  assert.deepEqual(plan.tabs.map(tab => tab.tab_id),
    ['keep', 'run1', 'retention', 'run0', 'divider']);
  assert.deepEqual(plan.promotedTabs, []);
});

test('unknown, cross-workspace and cyclic links fall back to normal ordering', () => {
  const snapshot = fixture(['codex', 'claude', 'codex']);
  family(snapshot, 'run0', 'run2');
  family(snapshot, 'run2', 'run0');
  family(snapshot, 'run1', 'missing');
  assert.deepEqual(layoutPlan(snapshot, 'retention').tabs.map(tab => tab.tab_id),
    ['keep', 'retention', 'run1', 'run0', 'run2', 'divider']);
});

test('children are indented on both rows and restored once unlinked', async () => {
  const snapshot = fixture(['claude', 'codex']);
  family(snapshot, 'run1', 'run0');
  const child = snapshot.panes.find(pane => pane.pane_id === 'run1');
  Object.assign(child, { title: 'OSINT', terminal_title_stripped: 'OSINT' });
  const pipe = mockPipe(snapshot);
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual([child.display_agent, child.title], ['╰ codex', '⠀⠀OSINT']);
  assert.equal(snapshot.panes.find(pane => pane.pane_id === 'run0').display_agent, undefined);
  pipe.calls.length = 0;
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(pipe.calls, []);
  child.terminal_title_stripped = 'OSINT renamed';
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.equal(child.title, '⠀⠀OSINT renamed');
  Object.assign(child, { agent: 'parked-codex', display_agent: 'codex (休眠)',
    terminal_title_stripped: '管理员: C:\Windows\powershell.exe',
    tokens: { ...child.tokens, session_parked: 'true' } });
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual([child.display_agent, child.title], ['╰ codex (休眠)', '⠀⠀OSINT renamed']);
  delete child.tokens.spawned_by;
  pipe.calls.length = 0;
  await reconcileLayout(pipe, snapshot, 'retention');
  assert.deepEqual(pipe.calls.filter(call => call.method === 'pane.report_metadata')
    .map(call => call.params), [{ pane_id: 'run1',
    source: 'custom:spawn-link', clear_display_agent: true, clear_title: true }]);
});
