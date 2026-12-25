import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { makeAIJobs } from '../ai-jobs.mjs';
import { applyInteraction } from '../interaction.mjs';
import { graphUi } from '../ui-reads.mjs';
import { buildGraphContext, graphPromptFor } from '../graph-reorganization.mjs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const empty = { updates: [], projects: [], priorities: [] };
const op = (store, entity, id, data) => ({ entity, id, data, expectedVersion: store.row(entity, id)?.version ?? 0 });
const card = (store, id, properties = {}) => op(store, 'nodes', id,
  { id, title: id, type: 'Task', status: 'unfinished', visible: true, parentId: null, ...properties });
function fixture(t) {
  let at = new Date(2026, 10, 20, 12).getTime();
  const store = new Store(':memory:', { clock: () => at });
  t.after(() => store.close());
  return { store, advance: value => { at += value; } };
}
function fixtureJobs(store, run, opts = {}) {
  return makeAIJobs({ store, graphPersonal: () => '', provider: { model: () => 'fixture', run }, ...opts });
}

test('five combined regular, full and retry requests per sliding hour, including failed calls and a scheduler restart', async t => {
  const { store, advance } = fixture(t);
  let calls = 0;
  const modes = [];
  const run = async (_purpose, input) => {
    calls++; modes.push(input.mode);
    if (calls === 2) throw Error('temporary');
    return { graphPatch: empty };
  };
  const edit = n => store.apply([card(store, 'task', { title: `task ${n}` }),
    op(store, 'meta', 'merged:task', { at: store.clock() + n })]);
  let job = fixtureJobs(store, run);
  try {
    edit(0);
    await job.reorganize();
    await job.reorganize();
    assert.equal(calls, 1);
    advance(60_000); edit(1);
    assert.equal((await job.reorganize({ all: true })).processed, 0);
    assert.equal((await job.reorganize({ retryIds: ['task'] })).processed, 1);
    for (let n = 2; n <= 3; n++) { advance(60_000); edit(n); await job.reorganize(); }
    assert.equal(calls, 5);
    await job.close();
    job = fixtureJobs(store, run);
    edit(4);
    await job.reorganize({ all: true });
    assert.equal(calls, 5);
    advance(57 * 60_000 - 1);
    await job.reorganize();
    assert.equal(calls, 5);
    advance(1);
    await job.reorganize();
    assert.equal(calls, 6);
    assert.deepEqual(modes.slice(0, 3), ['graph_increment','graph_full','graph_increment']);
  } finally { await job.close(); }
});

test('pages retain unsent changes in priority order, then stop sending once drained', async t => {
  const { store, advance } = fixture(t);
  const titles = ['1 regular','2 queue','3 main','4 high','5 regular'];
  for (const [index, title] of titles.entries()) store.apply([
    card(store, `task${index}`, { title, summary: '长'.repeat(400), ...(index === 3 && { user: { priority: 'high' } }) }),
    op(store, 'meta', `merged:task${index}`, { at: store.clock() }),
  ]);
  const sent = [];
  const job = fixtureJobs(store, async (_purpose, input) => {
    assert.ok(input.estimatedInput <= 1250);
    sent.push(...input.changes.map(([entry]) => entry[2]));
    return { graphPatch: empty };
  }, { graphLimit: 1250, queue: async () => ({ mainId: 'task2', queued: ['task1'] }) });
  try {
    assert.equal((await job.reorganize()).pending, true);
    for (let i = 0; i < 6; i++) { advance(3_600_000); await job.reorganize(); }
    assert.deepEqual(sent.slice(0, 3), ['3 main','2 queue','4 high']);
    assert.deepEqual(new Set(sent), new Set(titles));
    assert.equal(sent.length, titles.length);
  } finally { await job.close(); }
});

test('a changed detail pages its unfinished siblings once without repeating the task', async t => {
  const { store, advance } = fixture(t);
  const sent = new Set();
  let calls = 0;
  const job = fixtureJobs(store, async (_purpose, input) => {
    calls++;
    for (const [row] of input.changes) sent.add(row?.[2]);
    for (const [, details] of input.task_details) for (const row of details) sent.add(row[2]);
    return { graphPatch: empty };
  }, { graphLimit: 1480 });
  const titles = Array.from({ length: 9 }, (_, n) => `detail ${n}`);
  store.apply([card(store, 'root'), ...titles.map(title => card(store, title, {
    type: 'NextAction', parentId: 'root', summary: '待办'.repeat(75),
  }))]);
  try {
    await job.reorganize(); // Initialize the queue. Only the following edit is new.
    store.apply([card(store, titles[0], { type: 'NextAction', parentId: 'root', summary: '变更'.repeat(75) })]);
    for (let turn = 0; turn < titles.length + 2; turn++) {
      advance(3_600_000);
      const result = await job.reorganize();
      if (!result.pending) break;
    }
    assert.deepEqual(sent, new Set(titles));
    assert.ok(calls > 1 && calls <= titles.length);
    const done = calls;
    await job.reorganize();
    assert.equal(calls, done);
  } finally { await job.close(); }
});

test('high moves and tier changes reach graph UI and feed the next round; low moves stay out', async t => {
  const { store } = fixture(t);
  store.apply([
    card(store, 'high', { user: { priority: 'high' } }), card(store, 'low'), card(store, 'low2'),
    card(store, 'up', { type: 'Question', parentId: 'low' }),
    card(store, 'down', { type: 'NextAction', parentId: 'high' }),
    card(store, 'lateral', { type: 'Conclusion', parentId: 'low' }), card(store, 'tier'),
    op(store, 'meta', 'merged:high', { at: store.clock() }),
    op(store, 'meta', 'merged:low', { at: store.clock() }),
    op(store, 'meta', 'graph:priority', { value: { items: { tier: { importanceTier: 'medium' } } } }),
  ]);
  const job = fixtureJobs(store, async (_purpose, input) => {
    if (input.move_feedback.length) {
      assert.equal(input.move_feedback[0].at(-1), '同一个交付目标再往里放');
      return { graphPatch: empty };
    }
    const handles = new Map([...input.skeleton, ...input.task_details.flatMap(([, list]) => list)]
      .map(entry => [entry[2], entry[0]]));
    const move = (name, destination) => ({ id: handles.get(name), parent: handles.get(destination), reason: '同一个交付目标' });
    return { graphPatch: { ...empty, updates: [move('up','high'), move('down','low'), move('lateral','low2')],
      priorities: [{ id: handles.get('tier'), tier: 'high', rank: 1, reason: '先做这项' }] } };
  });
  try {
    const first = await job.reorganize();
    assert.equal(first.moves, 3);
    assert.equal(first.suppressedMoves, 1);
    const changes = graphUi(store).graph.priority.changes;
    assert.deepEqual(new Set(changes.map(({ taskId }) => taskId)), new Set(['up','down','tier']));
    const { id: changeId, taskId, fromParent, toParent } = changes.find(row => row.taskId === 'up');
    assert.deepEqual(fromParent, { id: 'low', title: 'low', tier: null });
    assert.deepEqual(toParent, { id: 'high', title: 'high', tier: 'high' });
    assert.equal(applyInteraction(store, { id: 'feedback-fu5', type: 'SG_PRIORITY_FEEDBACK',
      payload: { changeId, taskId, text: '同一个交付目标再往里放' } }).ok, true);
    assert.equal(graphUi(store).graph.priority.changes.find(row => row.id === changeId).feedback, '同一个交付目标再往里放');
    store.apply([card(store, 'new-card')]);
    assert.equal((await job.reorganize()).processed, 1);
  } finally { await job.close(); }
});

test('one reversible group nests projects and preserves their original nodes', async t => {
  const { store } = fixture(t);
  store.apply([card(store, 'a', { type: 'Project' }), card(store, 'b', { type: 'Project' }),
    card(store, 'task', { parentId: 'a' }), op(store, 'meta', 'merged:task', { at: store.clock() })]);
  const job = fixtureJobs(store, async (_p, input) => ({ graphPatch: { ...empty,
    projects: [{ title: '赚钱', members: input.skeleton.filter(row => row[1] === 'Project').map(row => row[0]) }],
  } }));
  try {
    const result = await job.reorganize();
    assert.equal(result.merged, 1);
    const parent = store.row('nodes', 'a').data.parentId;
    assert.equal(store.row('nodes', parent).data.title, '赚钱');
    assert.equal(store.row('nodes', 'b').data.parentId, parent);
    assert.equal(store.row('nodes', 'task').data.parentId, 'a');
    store.apply([op(store, 'meta', 'round:last', { groupId: 'round:later' })]);
    assert.ok(store.undoGroup(result.groupId).results.every(row => row.ok));
    assert.equal(store.row('nodes', parent).data, null);
    assert.equal(store.row('nodes', 'a').data.parentId, null);
  } finally { await job.close(); }
});

test('full graph reserves every top-level project and asks for 8–15 categories', () => {
  const rows = new Map(Array.from({ length: 96 }, (_, i) => {
    const id = `card${i}`, parentId = i < 16 ? null : `card${i % 16}`;
    return [id, { id, version: 1, data: { id, title: id, parentId, type: parentId ? 'Task' : 'Project',
      summary: '证据'.repeat(900) } }];
  }));
  const pending = [...rows.keys()].map(id => ({ id }));
  const context = buildGraphContext(rows, pending, { mode: 'graph_full', limit: 2600, materials: { brief: '简报'.repeat(3000) } });
  assert.equal(context.input.architecture.roots.length, 16);
  assert.ok(context.input.architecture.roots.every(root => root[4] === 5));
  assert.ok(context.estimatedInput <= 2600);
  assert.match(graphPromptFor(context.input), /约8–15个大类/);
  assert.match(graphPromptFor(context.input), /不得把整张卡改名成其中一个子步骤/);
  assert.match(graphPromptFor({}), /Project\/Goal 用名词短语/);
  assert.equal(buildGraphContext(rows, [], { mode: 'graph_increment' }).architecture, undefined);
});

test('architecture validates and atomically undoes new and existing parents without moving locked roots', async t => {
  const { store } = fixture(t);
  const ids = ['副业', '线上变现', 'Dota', 'Dota 联网', '新项目', ...Array.from({ length: 13 }, (_, i) => `project${i}`)];
  store.apply([...ids.map(id => card(store, id, { type: 'Project', ...(id === '新项目' && { user: { parentId: null } }) })),
    card(store, 'branch', { parentId: '副业' })]);
  const job = fixtureJobs(store, async (_p, input) => {
    const index = new Map(input.architecture.roots.map(row => [row[1], row[0]]));
    assert.equal(input.architecture.roots.find(row => row[1] === '新项目')[3], true);
    const move = (a, b) => ({ id: index.get(a), parent: index.get(b) });
    return { graphPatch: { ...empty,
      projects: [{ title: '赚钱', members: [index.get('副业'), index.get('线上变现')] }],
      updates: [move('Dota 联网', 'Dota'), move('新项目', 'Dota'), move('project0', 'project1'), move('project2', 'project3'),
        { id: index.get('Dota'), title: '抹掉原名' }] } };
  });
  try {
    const result = await job.reorganize({ manual: true });
    assert.equal(result.trigger, 'manual');
    assert.equal(result.projectRootsAfter, 14);
    const parent = store.row('nodes', '副业').data.parentId;
    assert.equal(store.row('nodes', parent).data.title, '赚钱');
    assert.equal(store.row('nodes', '线上变现').data.parentId, parent);
    assert.equal(store.row('nodes', 'Dota 联网').data.parentId, 'Dota');
    assert.equal(store.row('nodes', 'Dota').data.title, 'Dota');
    assert.equal(store.row('nodes', '新项目').data.parentId, null);
    assert.equal(store.row('nodes', 'branch').data.parentId, '副业');
    assert.ok(store.undoGroup(result.groupId).results.every(row => row.ok));
    assert.ok(ids.every(id => store.row('nodes', id).data.parentId === null));
    assert.equal(store.row('nodes', parent).data, null);
  } finally { await job.close(); }
});

test('manual architecture and dirty reorganizations share five calls; incomplete plans write no moves', async t => {
  const { store, advance } = fixture(t);
  store.apply(Array.from({ length: 16 }, (_, i) => card(store, `project${i}`, { type: 'Project' })));
  let calls = 0;
  const job = fixtureJobs(store, async (_p, input) => {
    calls++;
    if (input.architecture) return { graphPatch: empty };
    return { graphPatch: empty };
  });
  try {
    assert.equal((await job.reorganize({ manual: true })).failed, true);
    for (let i = 0; i < 4; i++) {
      store.apply([card(store, `task${i}`)]);
      assert.equal((await job.reorganize()).processed, 1);
    }
    assert.equal(calls, 5);
    await job.reorganize({ manual: true });
    assert.equal(calls, 5);
    advance(3_600_000);
    assert.equal((await job.reorganize({ manual: true })).failed, true);
    assert.equal(calls, 6);
    assert.ok(Array.from({ length: 16 }, (_, i) => !store.row('nodes', `project${i}`).data.parentId).every(Boolean));
  } finally { await job.close(); }
});

test('three invalid structure responses rest the round without losing its input', async t => {
  const { store, advance } = fixture(t);
  store.apply([card(store, 'a'), card(store, 'b'),
    op(store, 'meta', 'merged:a', { at: store.clock() }), op(store, 'meta', 'merged:b', { at: store.clock() })]);
  let calls = 0;
  const job = fixtureJobs(store, async (_p, input) => {
    calls++;
    const [a,b] = input.changes.map(([card]) => card[0]);
    return { graphPatch: calls <= 3 ? { ...empty, updates: [{ id: a, parent: b }, { id: b, parent: a }] } : empty };
  });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await job.reorganize()).processed, 0);
    assert.equal(calls, 3);
    assert.equal(store.row('nodes', 'a').data.parentId, null);
    advance(30 * 60_000);
    assert.equal((await job.reorganize()).processed, 2);
    assert.equal(calls, 4);
  } finally { await job.close(); }
});

test('Sol quota stops requests and keeps pending work across job instances', async t => {
  const { store, advance } = fixture(t);
  store.apply([card(store, 'task'), op(store, 'meta', 'merged:task', { at: store.clock() })]);
  let n = 0;
  const run = async () => { n++; throw Object.assign(Error('quota'), { status: 429 }); };
  let job = fixtureJobs(store, run);
  try {
    assert.equal((await job.reorganize()).quota, true);
    await job.close();
    advance(3_600_000);
    job = fixtureJobs(store, run);
    assert.equal((await job.reorganize({ all: true })).pending, true);
    assert.equal(n, 1);
  } finally { await job.close(); }
});

test('automatic submission is disabled while status and explicit replies are allowed', async () => {
  const directory = process.env.SG_EXTENSION_DIR ?? 'C:/Users/user/Downloads/拓展/ChatGPT-Session-Graph';
  const { AUTOMATIC_AGENT_EXECUTION, allowAgentCommand, allowAgentRequest } =
    await import(pathToFileURL(join(directory, 'automatic-execution.js')));
  assert.equal(AUTOMATIC_AGENT_EXECUTION, false);
  for (const command of ['SG_TQ_HERDR_SUBMIT','SG_AGENT_DISPATCH','SG_AUTO_RUN_AGENT'])
    assert.equal(allowAgentCommand(command), false);
  for (const route of ['/submit','/herdr/submit','/dispatch','/plan']) assert.equal(allowAgentRequest(route), false);
  for (const route of ['/state','/herdr/state','/herdr/reply','/herdr/control']) assert.equal(allowAgentRequest(route), true);
});
