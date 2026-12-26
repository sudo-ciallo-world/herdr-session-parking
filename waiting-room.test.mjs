import assert from 'node:assert/strict';
import test from 'node:test';
import { commands, emptyScreen, WaitingRoom } from './waiting-room.mjs';
import { layoutPlan } from './sidebar-layout.mjs';

const screens = {
  agy: 'Antigravity CLI 1.6.4\n────────\n>\n────────\nGemini · ctx 0/1.0M',
  codex: 'OpenAI Codex (v0.180.0)\n› Ask Codex to do anything\nContext 100% left · 0 in · 0.180.0\n? for shortcuts',
  claude: 'Claude Code v2.1.358\nOpus\nF:\\work\\debug+dev\n────────\n❯\n────────\n⏵⏵ bypass permissions on',
};
const cwd = 'F:\\work\\debug+dev';
const workspace = 'dev';
const options = { workspace, excluded: new Set(), busy: new Set(), allowStart: true };
function fixture() {
  const panes = ['retention', 'claude', 'old', 'codex', 'divider', 'waiting', 'agy'].map(id => ({
    pane_id: id, terminal_id: id, tab_id: id, workspace_id: workspace, cwd,
    agent: id === 'old' ? 'claude' : screens[id] ? id : 'maki', agent_status: 'idle',
    tokens: { sidebar_separator: { divider: 'local-cloud', waiting: 'waiting-room',
      retention: 'workspace-retention' }[id] },
    display_agent: id === 'waiting' ? '━━━━━━━━━ 等 待 中 ━━━━━━━━━━' : undefined,
  }));
  const snapshot = { workspaces: [{ workspace_id: workspace, label: 'debug+dev' }], panes,
    tabs: panes.map(({ tab_id, workspace_id }) => ({ tab_id, workspace_id })) };
  const calls = [];
  const pipe = { async call(method, args) {
    calls.push({ method, args });
    const pane = panes.find(p => p.pane_id === args.pane_id);
    if (method === 'pane.read') return { read: { text: pane.screen ?? screens[pane.pane_id] ?? '' } };
    if (method === 'pane.process_info') return { process_info: { foreground_processes: [{
      name: pane.agent + '.exe', argv: [pane.agent, ...(pane.args ?? commands[pane.agent])], cwd,
    }] } };
    if (method === 'tab.create') {
      const root_pane = { workspace_id: workspace, terminal_id: 'new', pane_id: 'new', cwd,
        screen: 'PS F:\\work\\debug+dev>' };
      panes.push(root_pane);
      return { root_pane };
    }
    if (method === 'pane.get') return { pane };
    if (method === 'agent.start') return {};
    throw Error(method);
  } };
  const room = new WaitingRoom({ notify() {}, log() {} });
  return { room, pipe, snapshot, calls, get: id => panes.find(p => p.pane_id === id) };
}

test('only empty editors qualify, including after a reset', () => {
  for (const [kind, screen] of Object.entries(screens)) assert.ok(emptyScreen(kind, screen));
  assert.ok(!emptyScreen('agy', screens.agy.replace('>', '> draft')));
  assert.ok(!emptyScreen('agy', screens.agy.replace('ctx 0', 'ctx 50')));
  assert.ok(!emptyScreen('claude', screens.claude.replace('❯', '❯\nwrapped draft')));
  assert.ok(!emptyScreen('codex', screens.codex.replace('Ask Codex to do anything', '/new')));
  assert.ok(!emptyScreen('codex', screens.codex.replace('0 in', '700 in')));
});

test('a reset joins the other blank tabs and using one leaves the rest in place', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  const { tabs } = await room.reconcile(pipe, snapshot, options);
  assert.deepEqual(layoutPlan(snapshot, 'retention', workspace, { waitingTabs: tabs }).tabs.map(t => t.tab_id),
    ['retention', 'old', 'waiting', 'agy', 'codex', 'claude', 'divider']);
  get('old').screen = screens.claude;
  for (const now of [1, 3000]) {
    const next = await room.reconcile(pipe, snapshot, options, now);
    assert.deepEqual(layoutPlan(snapshot, 'retention', workspace, { waitingTabs: next.tabs }).tabs.map(t => t.tab_id),
      ['retention', 'waiting', 'agy', 'codex', 'claude', 'old', 'divider']);
    assert.equal(room.slots.claude.length, 2);
  }
  get('claude').agent_status = 'working';
  for (const now of [5000, 9000]) assert.deepEqual((await room.reconcile(pipe, snapshot, options, now)).tabs,
    ['agy', 'codex', 'old']);
  assert.ok(calls.every(c => c.method === 'pane.read' || c.method === 'pane.process_info'));
});

test('manual Codex and ready Codex both stay, even across a watcher reload', async () => {
  const { room, pipe, snapshot, get } = fixture();
  snapshot.agents = [{ pane_id: 'codex', name: 'ready-codex-123' }];
  Object.assign(get('old'), { agent: 'codex', args: [], screen: screens.codex });
  const first = await room.reconcile(pipe, snapshot, options);
  assert.deepEqual(first.tabs, ['agy', 'old', 'codex', 'claude']);
  const restored = new WaitingRoom({ saved: JSON.parse(JSON.stringify(room)) });
  assert.deepEqual((await restored.reconcile(pipe, snapshot, options)).tabs, first.tabs);
  assert.equal(restored.slots.codex.length, 2);
});

test('wrong folder, wrong automatic launch flags, child, parking, busy or scrolled pane cannot fill a slot', async () => {
  for (const patch of [{ cwd: 'C:\\Users\\user' }, { args: [] }, { tokens: { spawned_by: 'x' } },
    { tokens: { session_parked: 'true' } }, { agent_status: 'working' }, { scroll: { offset_from_bottom: 2 } }]) {
    const { room, pipe, snapshot, get } = fixture();
    snapshot.agents = [{ pane_id: 'agy', name: 'ready-agy-123' }];
    Object.assign(get('agy'), patch);
    assert.deepEqual((await room.reconcile(pipe, snapshot, options)).tabs, ['codex', 'claude']);
  }
});

test('refill is single flight and uses exact flags, with no keyboard input', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  get('codex').screen = '› draft';
  for (const now of [1, 2000, 4000, 66000]) await room.reconcile(pipe, snapshot, options, now);
  await new Promise(resolve => setTimeout(resolve, 450));
  const created = calls.filter(c => c.method === 'tab.create');
  assert.deepEqual(created.map(c => c.args), [{ workspace_id: workspace, cwd: 'F:/work/debug+dev', label: 'codex', focus: false }]);
  assert.deepEqual(calls.filter(c => c.method === 'agent.start').map(c => c.args.args),
    [['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust']]);
});

test('a newly created shell in the home folder is never started', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  get('claude').agent_status = 'working';
  await room.reconcile(pipe, snapshot, options, 1);
  await room.reconcile(pipe, snapshot, options, 2000);
  get('new').cwd = 'C:\\Users\\user';
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.ok(room.jobs.claude.error.includes('wrong directory'));
  assert.ok(!calls.some(c => c.method === 'agent.start'));
});
