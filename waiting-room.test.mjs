import assert from 'node:assert/strict';
import test from 'node:test';
import { commands, emptyScreen, WaitingRoom } from './waiting-room.mjs';
import { layoutPlan } from './sidebar-layout.mjs';

const screens = {
  agy: 'Antigravity CLI 1.6.4\n────────\n>\n────────\nGemini · ctx 0/1.0M',
  codex: 'OpenAI Codex (v0.180.0)\n› Ask Codex to do anything\nContext 100% left · 0 in · 0.180.0\n? for shortcuts',
  claude: 'Claude Code v2.1.358\nOpus\nX:\\projects\\debug+dev\n────────\n❯\n────────\n⏵⏵ bypass permissions on',
};
const cwd = 'X:\\projects\\debug+dev';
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
  let created = 0;
  const pipe = { async call(method, args) {
    calls.push({ method, args });
    const pane = panes.find(p => p.pane_id === args.pane_id);
    if (method === 'pane.read') return { read: { text: pane.screen ?? screens[pane.pane_id] ?? '' } };
    if (method === 'pane.process_info' && pane.noProcesses) return { process_info: {} };
    if (method === 'pane.process_info') return { process_info: { foreground_processes: [{
      name: pane.agent + '.exe', argv: [pane.agent, ...(pane.args ?? commands[pane.agent])], cwd,
    }] } };
    if (method === 'tab.create') {
      const id = ++created === 1 ? 'new' : `new${created}`;
      const root_pane = { workspace_id: workspace, terminal_id: id, pane_id: id, tab_id: id, cwd,
        screen: 'PS X:\\projects\\debug+dev>' };
      panes.push(root_pane);
      snapshot.tabs.push({ tab_id: id, workspace_id: workspace });
      return { root_pane };
    }
    if (method === 'pane.report_metadata') {
      pane.display_agent = args.display_agent;
      pane.tokens = { ...pane.tokens, ...args.tokens };
      return {};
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

test('a reset joins the other blanks and the remaining blank covers the next use', async () => {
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
  for (const now of [10000, 20000, 90000]) {
    assert.deepEqual((await room.reconcile(pipe, snapshot, options, now)).tabs, ['agy', 'codex', 'old']);
  }
  assert.ok(!calls.some(c => /create|close|send/.test(c.method)));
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

test('a process snapshot during startup can omit foreground_processes without blocking other kinds', async () => {
  const { room, pipe, snapshot, get } = fixture();
  snapshot.agents = [{ pane_id: 'codex', name: 'ready-codex-12345678' }];
  get('codex').noProcesses = true;
  assert.deepEqual((await room.reconcile(pipe, snapshot, options, 0)).tabs, ['agy', 'claude']);
  get('codex').noProcesses = false;
  assert.deepEqual((await room.reconcile(pipe, snapshot, options, 500)).tabs, ['agy', 'codex', 'claude']);
});

test('a transient unknown status or slow startup cannot create a duplicate tab', async () => {
  const { room, pipe, snapshot, get, calls } = fixture();
  await room.reconcile(pipe, snapshot, options, 0);
  get('claude').agent_status = 'unknown';
  room.jobs.agy = { terminal: 'agy', until: 60000 };
  get('agy').screen = 'Antigravity CLI';
  for (const t of [59000, 64000, 70000]) await room.reconcile(pipe, snapshot, options, t);
  get('claude').agent_status = 'idle';
  get('agy').screen = screens.agy;
  await room.reconcile(pipe, snapshot, options, 72000);
  assert.ok(!calls.some(c => c.method === 'tab.create'));
  assert.equal(room.jobs.agy, undefined);
});

test('a late Codex footer and a process timeout do not duplicate or block another kind', async () => {
  const { room, pipe, snapshot, get, calls } = fixture();
  room.jobs.codex = { terminal: 'codex', until: 60000 };
  get('codex').screen = screens.codex.split('\nContext')[0];
  const original = pipe.call;
  pipe.call = async (method, args) => {
    if (method === 'pane.process_info') throw Object.assign(Error('process timeout'), { code: 'timeout' });
    return original(method, args);
  };
  for (const now of [120000, 153000]) await room.reconcile(pipe, snapshot, options, now);
  get('codex').screen = screens.codex;
  assert.deepEqual((await room.reconcile(pipe, snapshot, options, 156000)).tabs, ['agy', 'claude']);
  pipe.call = original;
  assert.deepEqual((await room.reconcile(pipe, snapshot, options, 161000)).tabs, ['agy', 'codex', 'claude']);
  assert.ok(!calls.some(c => c.method === 'tab.create'));
});

test('a live Codex still handing off from PowerShell after three minutes gets one bounded extension', async () => {
  for (const slow of [true, false]) {
    const { room, pipe, snapshot, get, calls } = fixture();
    const p = get('codex');
    room.jobs.codex = { terminal: 'codex', until: 60000, error: 'timed out' };
    Object.assign(p, { agent: undefined, agent_status: 'unknown', screen: 'PS X:\\projects\\debug+dev> codex' });
    const orig = pipe.call;
    let queries = 0;
    pipe.call = async (method, args) => {
      if (method !== 'pane.process_info') return orig(method, args);
      queries++;
      return {process_info: {foreground_processes: [{
        name: 'codex.exe', cwd, argv: slow ? commands.codex : [],
      }]}};
    };
    for (const now of [120000, 179000, 181000, 185000, 200000]) await room.reconcile(pipe, snapshot, options, now);
    assert.equal(queries, 1);
    assert.equal(calls.filter(c => c.method === 'tab.create').length, slow ? 0 : 1);
    if (slow) {
      const restored = new WaitingRoom({ saved: JSON.parse(JSON.stringify(room)), notify() {}, log() {} });
      for (const now of [210000, 270000]) await restored.reconcile(pipe, snapshot, options, now);
      Object.assign(p, { agent: 'codex', agent_status: 'idle', screen: screens.codex });
      for (const now of [280000, 400000]) await restored.reconcile(pipe, snapshot, options, now);
      assert.equal(restored.jobs.codex, undefined);
      assert.ok(!calls.some(c => c.method === 'tab.create'));
    }
  }
});

test('refill is single flight and uses exact flags, with no keyboard input', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  get('codex').screen = '› draft';
  for (const now of [1, 2000, 4000, 66000]) await room.reconcile(pipe, snapshot, options, now);
  await new Promise(resolve => setTimeout(resolve, 450));
  const created = calls.filter(c => c.method === 'tab.create');
  assert.deepEqual(created.map(c => c.args), [{ workspace_id: workspace, cwd: 'X:/projects/debug+dev', label: 'codex', focus: false }]);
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

test('two uses require only one new blank, even with a legacy queue and a restart during startup', async () => {
  for (const kind of Object.keys(screens)) {
    const { room, pipe, snapshot, calls, get } = fixture();
    Object.assign(get('old'), { agent: kind, screen: screens[kind] });
    await room.reconcile(pipe, snapshot, options, 0);
    get(kind).agent_status = 'working';
    for (const t of [10, 1600]) await room.reconcile(pipe, snapshot, options, t);
    assert.ok(!calls.some(c => c.method === 'tab.create'));
    get('old').agent_status = 'done';
    for (const t of [1700, 3300]) await room.reconcile(pipe, snapshot, options, t);
    const saved = JSON.parse(JSON.stringify(room));
    saved.refills = { [kind]: [kind, 'old'] };
    saved.jobs[kind].replaces = kind;
    const restored = new WaitingRoom({ saved, notify() {}, log() {} });
    for (const t of [4000, 6000]) await restored.reconcile(pipe, snapshot, options, t);
    Object.assign(get('new'), { agent: kind, agent_status: 'idle', screen: screens[kind] });
    for (const t of [7000, 10000, 100000]) await restored.reconcile(pipe, snapshot, options, t);
    assert.deepEqual(restored.slots[kind].map(s => s.pane), ['new']);
    assert.deepEqual(calls.filter(c => c.method === 'tab.create').map(c => c.args.label), [kind]);
  }
});

test('a draft, quick redraw or scrolling cannot force a refill while another blank remains', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  get('old').screen = screens.claude;
  await room.reconcile(pipe, snapshot, options, 0);
  get('old').screen = screens.claude.replace('❯', '❯ draft');
  await room.reconcile(pipe, snapshot, options, 100);
  get('old').screen = screens.claude;
  await room.reconcile(pipe, snapshot, options, 1000);
  get('old').scroll = { offset_from_bottom: 2 };
  for (const t of [2000, 4000]) await room.reconcile(pipe, snapshot, options, t);
  assert.equal(calls.filter(c => c.method === 'tab.create').length, 0);
  delete get('old').scroll;
  await room.reconcile(pipe, snapshot, options, 5000);
  get('old').screen = screens.claude.replace('❯', '❯ draft');
  for (const t of [6000, 8000]) await room.reconcile(pipe, snapshot, options, t);
  assert.ok(!calls.some(c => c.method === 'tab.create'));
  get('claude').agent_status = 'working';
  for (const t of [9000, 11000]) await room.reconcile(pipe, snapshot, options, t);
  assert.deepEqual(calls.filter(c => c.method === 'tab.create').map(c => c.args.label), ['claude']);
  assert.ok(!JSON.stringify(room).includes('draft'));
});

test('a previous agy color reply stays out of Waiting and cannot trigger an extra startup', async () => {
  for (const prefix of [']11', '11', '1']) {
    const { pipe, snapshot, calls, get } = fixture();
    const leak = screens.agy.replace('>', `> ${prefix};rgb:0c0c/0c0c/0c0c`);
    Object.assign(get('old'), { agent: 'agy', screen: leak });
    const room = new WaitingRoom({ notify() {}, log() {}, saved: {
      jobs: { agy: { terminal: 'old', until: 60000 } }, refills: { agy: ['stale'] },
    } });
    for (const t of [0, 20000, 60000, 180000, 190000, 220000]) {
      assert.deepEqual((await room.reconcile(pipe, snapshot, options, t)).tabs, ['agy', 'codex', 'claude']);
    }
    assert.equal(room.jobs.agy, undefined);
    assert.ok(!calls.some(c => /create|send|close/.test(c.method)));
    assert.ok(!JSON.stringify(room).includes('rgb'));
  }
});

test('a temporarily incomplete blank editor does not cause a second startup', async () => {
  for (const kind of Object.keys(screens)) {
    const { room, pipe, snapshot, calls, get } = fixture();
    await room.reconcile(pipe, snapshot, options, 0);
    get(kind).screen = screens[kind].split(/\n(?:Context|Gemini|⏵⏵)/)[0];
    for (const now of [100, 3000, 9000]) await room.reconcile(pipe, snapshot, options, now);
    get(kind).screen = screens[kind];
    await room.reconcile(pipe, snapshot, options, 10000);
    assert.ok(!calls.some(c => c.method === 'tab.create'));
  }
});

test('a slow automatic editor after watcher recovery gets a redraw grace period', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  snapshot.agents = [{ pane_id: 'codex', name: 'wr-codex-12345678' }];
  get('codex').screen = '› Ask Codex to do anything';
  for (const now of [0, 4000, 12000]) await room.reconcile(pipe, snapshot, options, now);
  get('codex').screen = screens.codex;
  for (const now of [13000, 20000]) await room.reconcile(pipe, snapshot, options, now);
  assert.ok(!calls.some(c => c.method === 'tab.create'));
});

test('only an exact startup reply shortens the fallback timer, never a draft containing it', async () => {
  for (const prefix of ['', 'explain ']) {
    const { room, pipe, snapshot, calls, get } = fixture();
    get('agy').screen = screens.agy.replace('>', `> ${prefix}1;rgb:0c0c/0c0c/0c0c`);
    room.jobs.agy = { terminal: 'agy', until: 60000 };
    for (const t of [0, 18000, 20000, 22000]) await room.reconcile(pipe, snapshot, options, t);
    assert.equal(calls.filter(c => c.method === 'tab.create').length, prefix ? 0 : 1);
    assert.ok(!calls.some(c => /send|close|prompt/.test(c.method)));
  }
});

test('a leaked reply is not blank, one bounded fallback survives reload without touching input', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  const glitch = screens.agy.replace('>', '> [?2027;1$y');
  assert.ok(!emptyScreen('agy', glitch));
  get('agy').screen = glitch;
  room.jobs.agy = { terminal: 'agy', until: 60000, started: 1000 };
  for (const t of [3000, 59999, 60000, 62000]) await room.reconcile(pipe, snapshot, options, t);
  Object.assign(get('new'), { agent: 'agy', agent_status: 'idle', screen: glitch });
  const restored = new WaitingRoom({ saved: JSON.parse(JSON.stringify(room)), notify() {}, log() {} });
  for (const t of [200000, 900000, 1000000]) await restored.reconcile(pipe, snapshot, options, t);
  assert.equal(calls.filter(c => c.method === 'tab.create').length, 1);
  get('new').screen = screens.agy;
  await restored.reconcile(pipe, snapshot, options, 1010000);
  assert.deepEqual(restored.slots.agy.map(s => s.pane), ['new']);
  assert.equal(restored.jobs.agy, undefined);
  assert.ok(!calls.some(c => /send|close|prompt/.test(c.method)));
});

test('automatic aliases get plain labels, manual labels, titles and model colors are left alone', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  snapshot.agents = Object.keys(screens).map(k => ({ pane_id: k, name: `ready-${k}-ab12ef34` }));
  snapshot.agents.push({ pane_id: 'old', name: 'custom-task' });
  get('agy').tokens.short_model = 'neon';
  get('old').display_agent = 'personal';
  for (const t of [1, 2000]) await room.reconcile(pipe, snapshot, options, t);
  assert.equal(get('old').display_agent, 'personal');
  for (const k of Object.keys(screens)) assert.equal(get(k).display_agent, k);
  assert.equal(get('agy').tokens.short_model, 'neon');
  const writes = calls.filter(c => c.method === 'pane.report_metadata');
  assert.equal(writes.length, 3);
  assert.ok(writes.every(c => !('title' in c.args)));
  snapshot.agents[0].name = 'manual';
  await room.reconcile(pipe, snapshot, options, 3000);
  assert.equal(get('agy').display_agent, undefined);
});

test('new launches use the kind when available and keep duplicate command targets unique', async () => {
  const { room, pipe, snapshot, calls, get } = fixture();
  snapshot.agents = [{ name: 'agy', pane_id: 'old' }];
  for (const k of Object.keys(screens)) get(k).agent_status = 'working';
  for (const t of [0, 1600]) await room.reconcile(pipe, snapshot, options, t);
  await new Promise(resolve => setTimeout(resolve, 450));
  const starts = calls.filter(c => c.method === 'agent.start').map(c => c.args);
  assert.deepEqual(starts.map(s => s.kind), ['agy', 'codex', 'claude']);
  assert.match(starts[0].name, /^wr-agy-[a-f0-9]{8}$/);
  assert.deepEqual(starts.slice(1).map(s => s.name), ['codex', 'claude']);
  for (const s of starts) assert.deepEqual(s.args, commands[s.kind]);
});
