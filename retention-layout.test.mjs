import assert from 'node:assert/strict';
import test from 'node:test';
import { positionMap, reconcileRetentionMarkers, separatorTitle, primaryRetention } from './retention-layout.mjs';

function fixture() {
  return {
    focused_pane_id: 'active',
    workspaces: [{ workspace_id: 'osint' }, { workspace_id: 'debug' }],
    tabs: ['saved', 'active', 'retention', 'working'].map(tab_id => ({
      tab_id, workspace_id: ['saved', 'active'].includes(tab_id) ? 'osint' : 'debug',
    })),
    panes: ['saved', 'active', 'retention', 'working'].map(pane_id => ({
      pane_id, terminal_id: pane_id, tab_id: pane_id, cwd: 'X:\\projects\\osint',
      workspace_id: ['saved', 'active'].includes(pane_id) ? 'osint' : 'debug',
      agent: pane_id === 'retention' ? 'maki' : 'codex',
      display_agent: pane_id === 'retention' ? separatorTitle() : undefined,
      tokens: pane_id === 'saved' ? { session_parked: 'true' }
        : pane_id === 'retention' ? { sidebar_separator: 'workspace-retention' } : {},
    })),
  };
}

test('a workspace above debug is not automatically a retained workspace', () => {
  const positions = positionMap(fixture(), 'retention');
  assert.equal(positions.get('active').above, false);
  assert.equal(positions.get('saved').above, false);
  assert.equal(positions.get('working').above, false);
});

test('reuses a labeled retention tab after terminal ids change on restart', () => {
  const snapshot = fixture();
  snapshot.tabs.find(tab => tab.tab_id === 'retention').label = '保留线';
  snapshot.panes.find(pane => pane.pane_id === 'retention').terminal_id = 'new-terminal';
  assert.equal(positionMap(snapshot, 'old-terminal', 'debug').get('active').above, false);
  assert.equal(positionMap(snapshot, 'old-terminal', 'debug').get('saved').above, false);
});

test('adds a local separator between already parked and active sessions without focus', async () => {
  const snapshot = fixture();
  const calls = [];
  const pipe = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'session.snapshot') return { snapshot };
      if (method === 'tab.create') {
        assert.equal(params.workspace_id, 'osint');
        assert.equal(params.focus, false);
        const tab = { tab_id: 'osint-marker', workspace_id: 'osint' };
        const root_pane = {
          pane_id: 'osint-marker', terminal_id: 'osint-marker',
          tab_id: tab.tab_id, workspace_id: 'osint',
        };
        snapshot.tabs.splice(2, 0, tab);
        snapshot.panes.push(root_pane);
        return { tab, root_pane };
      }
      if (method === 'pane.report_metadata') {
        Object.assign(snapshot.panes.find(pane => pane.pane_id === params.pane_id), params);
        return {};
      }
      if (method === 'pane.report_agent') {
        snapshot.panes.find(pane => pane.pane_id === params.pane_id).agent = params.agent;
        return {};
      }
      assert.equal(method, 'tab.move');
      assert.equal(params.insert_index, 1);
      const [tab] = snapshot.tabs.splice(2, 1);
      snapshot.tabs.splice(1, 0, tab);
      return {};
    },
  };
  const updated = await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  const positions = positionMap(updated, 'retention');
  assert.equal(positions.get('saved').above, true);
  assert.equal(positions.get('active').above, false);
  assert.equal(positions.get('working').above, false);
  assert.equal(updated.focused_pane_id, 'active');
  calls.length = 0;
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  assert.deepEqual(calls, []);
  const [active] = snapshot.tabs.splice(2, 1);
  snapshot.tabs.splice(1, 0, active);
  assert.equal(positionMap(snapshot, 'retention').get('active').above, true);
  snapshot.workspaces.reverse();
  assert.equal(positionMap(snapshot, 'retention').get('active').above, true);
});

test('does not create separators in shell-only or local/cloud divider workspaces', async () => {
  const snapshot = fixture();
  snapshot.panes.filter(pane => pane.workspace_id === 'osint').forEach(pane => {
    pane.agent = null;
  });
  const pipe = { async call(method) {
    assert.equal(method, 'session.snapshot');
    return { snapshot };
  } };
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
});

test('restores separator metadata without creating tabs or changing their order', async () => {
  const snapshot = fixture();
  const marker = snapshot.panes.find(pane => pane.pane_id === 'retention');
  marker.terminal_id = 'new-terminal';
  marker.agent = undefined;
  marker.tokens = {};
  snapshot.tabs.find(tab => tab.tab_id === 'retention').label = '\u4fdd\u7559\u7ebf';
  snapshot.panes = snapshot.panes.filter(pane => pane.workspace_id === 'debug');
  const before = structuredClone(snapshot.tabs);
  const calls = [];
  const pipe = { async call(method, params) {
    calls.push(method);
    if (method === 'session.snapshot') return { snapshot };
    assert.ok(['pane.report_agent', 'pane.report_metadata'].includes(method));
    Object.assign(marker, params);
    return {};
  } };
  await reconcileRetentionMarkers(pipe, snapshot, 'old-terminal', 'debug');
  assert.equal(marker.agent, 'maki');
  assert.equal(marker.tokens.sidebar_separator, 'workspace-retention');
  assert.deepEqual(snapshot.tabs, before);
  calls.length = 0;
  await reconcileRetentionMarkers(pipe, snapshot, 'old-terminal', 'debug');
  assert.deepEqual(calls, []);
});

test('a user agent in a tab named retention is never adopted as a separator', () => {
  const snapshot = fixture();
  snapshot.tabs.find(tab => tab.tab_id === 'active').label = '\u4fdd\u7559\u7ebf';
  assert.equal(positionMap(snapshot, 'retention').get('saved').above, false);
});

test('removes a secondary separator once its workspace has no agents left', async () => {
  const snapshot = fixture();
  snapshot.tabs.push({ tab_id: 'osint-marker', workspace_id: 'osint' });
  snapshot.panes.push({
    pane_id: 'osint-marker', terminal_id: 'osint-marker', tab_id: 'osint-marker',
    workspace_id: 'osint', agent: 'maki', display_agent: separatorTitle(),
    tokens: { sidebar_separator: 'workspace-retention' },
  });
  snapshot.panes.filter(pane => ['saved', 'active'].includes(pane.pane_id))
    .forEach(pane => { pane.agent = null; });
  const calls = [];
  const pipe = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'tab.close') {
      snapshot.tabs = snapshot.tabs.filter(tab => tab.tab_id !== params.tab_id);
      snapshot.panes = snapshot.panes.filter(pane => pane.tab_id !== params.tab_id);
      return {};
    }
    assert.equal(method, 'session.snapshot');
    return { snapshot };
  } };
  await reconcileRetentionMarkers(pipe, snapshot, 'retention', 'debug');
  assert.deepEqual(calls.map(call => call.method), ['tab.close', 'session.snapshot']);
  assert.equal(calls[0].params.tab_id, 'osint-marker');
  snapshot.panes.find(pane => pane.pane_id === 'working').agent = null;
  calls.length = 0;
  await reconcileRetentionMarkers(pipe, snapshot, 'retention', 'debug');
  assert.deepEqual(calls, []);
});

test('captions each separator by its workspace label and repaints stale ones', async () => {
  const snapshot = fixture();
  snapshot.workspaces.find(item => item.workspace_id === 'debug').label = 'debug+dev';
  snapshot.panes = snapshot.panes.filter(pane => pane.workspace_id === 'debug');
  const marker = snapshot.panes.find(pane => pane.pane_id === 'retention');
  const calls = [];
  const pipe = { async call(method, params) {
    calls.push(method);
    if (method === 'session.snapshot') return { snapshot };
    Object.assign(marker, params);
    return {};
  } };
  await reconcileRetentionMarkers(pipe, snapshot, 'retention', 'debug');
  assert.equal(marker.display_agent, separatorTitle('debug+dev'));
  assert.notEqual(separatorTitle('debug+dev'), separatorTitle());
  calls.length = 0;
  await reconcileRetentionMarkers(pipe, snapshot, 'retention', 'debug');
  assert.deepEqual(calls, []);
});

function mutablePipe(snapshot, failWorkspace) {
  return { async call(method, params) {
    if (method === 'session.snapshot') return { snapshot };
    if (params.workspace_id === failWorkspace && failWorkspace) throw new Error('workspace closed');
    if (method === 'tab.create') {
      const id = params.workspace_id + '-marker';
      const tab = { tab_id: id, workspace_id: params.workspace_id, label: params.label };
      const root_pane = { pane_id: id, terminal_id: id, tab_id: id, workspace_id: params.workspace_id };
      snapshot.tabs.push(tab); snapshot.panes.push(root_pane);
      return { tab, root_pane };
    }
    if (method === 'tab.close') {
      snapshot.tabs = snapshot.tabs.filter(tab => tab.tab_id !== params.tab_id);
      snapshot.panes = snapshot.panes.filter(pane => pane.tab_id !== params.tab_id);
      return {};
    }
    if (method === 'tab.move') {
      const tab = snapshot.tabs.find(tab => tab.tab_id === params.tab_id);
      const rows = snapshot.tabs.filter(row => row.workspace_id === tab.workspace_id && row !== tab);
      rows.splice(params.insert_index, 0, tab);
      snapshot.tabs = [...snapshot.tabs.filter(row => row.workspace_id !== tab.workspace_id), ...rows];
      return {};
    }
    Object.assign(snapshot.panes.find(pane => pane.pane_id === params.pane_id), params);
    return {};
  } };
}

test('empty Vikunja persists, recreates only its divider, and never recreates a workspace', async () => {
  const snapshot = fixture();
  snapshot.workspaces[0].label = 'Vikunja Task Queue';
  snapshot.panes.filter(pane => pane.workspace_id === 'osint').forEach(pane => { pane.agent = null; });
  const pipe = mutablePipe(snapshot);
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  assert.equal(snapshot.panes.filter(pane => pane.pane_id === 'osint-marker').length, 1);
  assert.equal(positionMap(snapshot).get('active').below, true);
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  assert.ok(snapshot.tabs.some(tab => tab.tab_id === 'osint-marker'));
  await pipe.call('tab.close', { tab_id: 'osint-marker' });
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  assert.ok(snapshot.tabs.some(tab => tab.tab_id === 'osint-marker'));
  snapshot.workspaces = snapshot.workspaces.filter(ws => ws.workspace_id !== 'osint');
  snapshot.tabs = snapshot.tabs.filter(tab => tab.workspace_id !== 'osint');
  snapshot.panes = snapshot.panes.filter(pane => pane.workspace_id !== 'osint');
  await reconcileRetentionMarkers(pipe, snapshot, 'retention');
  assert.equal(snapshot.workspaces.length, 1);
});

test('duplicate retention rows converge and debug+dev label wins over stale ids', async () => {
  const snapshot = fixture();
  snapshot.workspaces[1].label = 'debug+dev';
  const marker = snapshot.panes.find(pane => pane.pane_id === 'retention');
  snapshot.tabs.push({ tab_id: 'duplicate', workspace_id: 'debug', label: '保留线' });
  snapshot.panes.push({ ...marker, pane_id: 'duplicate', tab_id: 'duplicate', terminal_id: 'duplicate' });
  assert.equal(primaryRetention(snapshot, 'saved', 'osint').pane_id, 'retention');
  await reconcileRetentionMarkers(mutablePipe(snapshot), snapshot, null);
  assert.equal(snapshot.panes.filter(pane => pane.workspace_id === 'debug'
    && pane.tokens?.sidebar_separator === 'workspace-retention').length, 1);
});

test('a vanished workspace cannot stop another workspace from getting its divider', async () => {
  const snapshot = fixture();
  snapshot.workspaces.push({ workspace_id: 'queue', label: 'Vikunja Task Queue' });
  const updated = await reconcileRetentionMarkers(mutablePipe(snapshot, 'osint'), snapshot, 'retention');
  assert.ok(snapshot.panes.some(pane => pane.workspace_id === 'queue'));
  assert.equal(updated.retention_errors[0].workspace, 'osint');
});

test('secondary debug workspaces lose only their retention rows and never recreate them', async () => {
  const snapshot = fixture();
  snapshot.workspaces[1].label = 'debug+dev';
  snapshot.workspaces[0].label = 'debug+dev';
  // The first workspace with the main label owns the running/retained boundary.
  snapshot.workspaces.reverse();
  const marker = snapshot.panes.find(pane => pane.pane_id === 'retention');
  snapshot.tabs.push({ tab_id: 'secondary-marker', workspace_id: 'osint', label: '保留线' });
  snapshot.panes.push({ ...marker, pane_id: 'secondary-marker',
    tab_id: 'secondary-marker', terminal_id: 'secondary-marker', workspace_id: 'osint' });
  const agents = snapshot.panes.filter(pane => pane.agent === 'codex').map(pane => pane.pane_id);
  const pipe = mutablePipe(snapshot);
  await reconcileRetentionMarkers(pipe, snapshot);
  assert.deepEqual(snapshot.panes.filter(pane => pane.agent === 'codex').map(pane => pane.pane_id), agents);
  assert.deepEqual(snapshot.panes.filter(pane => pane.tokens?.sidebar_separator === 'workspace-retention')
    .map(pane => pane.pane_id), ['retention']);
  await reconcileRetentionMarkers(pipe, snapshot);
  assert.ok(!snapshot.tabs.some(tab => tab.tab_id === 'secondary-marker'));
  assert.equal(positionMap(snapshot).get('active').above, false);
});

test('empty secondary debug workspaces never get a retention row', async () => {
  const snapshot = fixture();
  snapshot.workspaces[1].label = 'debug+dev';
  snapshot.workspaces.push({ workspace_id: 'empty-debug', label: 'debug+dev' });
  snapshot.tabs.push({ tab_id: 'empty-shell', workspace_id: 'empty-debug' });
  snapshot.panes.push({ pane_id: 'empty-shell', terminal_id: 'empty-shell',
    tab_id: 'empty-shell', workspace_id: 'empty-debug' });
  await reconcileRetentionMarkers(mutablePipe(snapshot), snapshot);
  assert.equal(snapshot.panes.filter(pane => pane.workspace_id === 'empty-debug').length, 1);
});
