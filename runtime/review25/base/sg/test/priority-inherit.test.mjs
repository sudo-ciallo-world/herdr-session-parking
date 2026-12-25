import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Store } from '../store.mjs';
import { inheritTiers } from '../priority-inherit.mjs';
import { taskPriority } from '../sidebar-info.mjs';
import { movementChanges } from '../priority-feedback.mjs';
import { effectiveTiers } from '../visible-tree.mjs';

const P = (id, parent = null, extra = {}) => ({ id, type: 'Project', parent, open: true, ...extra });
const T = (id, parent, ai, extra = {}) => ({ id, type: 'Task', parent, ai, open: true, channel: 'growth', ...extra });
const tiers = rows => Object.fromEntries(inheritTiers(rows));

test('主题大类里的任务跟大类同一档，任务下面的跟任务同一档', () => {
  const got = tiers([P('ai'), T('a', 'ai', 'high'), T('b', 'ai', 'low'), T('b1', 'b', 'medium'), T('b2', 'b1', 'low')]);
  assert.deepEqual(got, { ai: 'high', a: 'high', b: 'high', b1: 'high', b2: 'high' });
});

test('手动档优先：手动高的大类带动下面，手动低的卡不被抬高，手动极高不带动同类', () => {
  assert.equal(tiers([P('ai', null, { hand: 'high' }), T('a', 'ai', 'low')]).a, 'high');
  const got = tiers([P('ai'), T('a', 'ai', 'low', { hand: 'extreme' }), T('b', 'ai', 'medium'), T('c', 'ai', 'high', { hand: 'low' }), T('c1', 'c', 'high')]);
  assert.deepEqual(got, { ai: 'medium', a: 'extreme', b: 'medium', c: 'low', c1: 'low' });
});

test('副业大类可以高中混排，最多低一级，嵌套的项目也不会掉到低', () => {
  const side = { channel: 'side' };
  const got = tiers([P('money'), P('x', 'money', { ai: 'low' }), T('a', 'money', 'high', side), T('b', 'money', 'low', side), T('c', 'x', 'low', side), T('d', 'x', 'medium', side)]);
  assert.deepEqual(got, { money: 'high', x: 'medium', a: 'high', b: 'medium', c: 'medium', d: 'medium' });
});

test('杂项大类和最顶层货架不往下传档位', () => {
  const none = { channel: 'none' };
  const got = tiers([P('project:reorg:top'), P('project:reorg:tools', 'project:reorg:top'), T('a', 'project:reorg:tools', 'high', none), T('b', 'project:reorg:tools', 'low', none), T('loose', 'project:reorg:top', 'low')]);
  assert.equal(got.b, 'low'); assert.equal(got.loose, 'low'); assert.equal(got['project:reorg:tools'], 'high');
});

test('做完的任务不再撑着大类的档；断链和成环不会卡死', () => {
  assert.equal(tiers([P('ai'), T('a', 'ai', 'high', { open: false }), T('b', 'ai', 'low')]).b, 'low');
  assert.equal(tiers([T('a', 'gone', 'medium')]).a, 'medium');
  inheritTiers([P('x', 'y'), P('y', 'x'), T('a', 'x', 'low')]);
});

test('核心的列表、侧栏都用换算后的档，改了优先级表或移动卡片会跟着变', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const card = (id, type, parentId = null) => ({ entity: 'nodes', id, expectedVersion: 0, data: { id, type, title: '卡' + id, status: 'unfinished', visible: true, parentId, user: {}, auto: {} } });
  const meta = (version, tier) => ({ entity: 'meta', id: 'graph:priority', expectedVersion: version, data: { value: { orderedTaskIds: ['a', 'b'], items: { a: { importanceTier: tier, goalChannel: 'job' }, b: { importanceTier: 'low', goalChannel: 'job' } } } } });
  store.apply([card('p', 'Project'), card('a', 'Task', 'p'), card('b', 'Task', 'p'), card('b1', 'Task', 'b'), meta(0, 'high')]);
  assert.equal(taskPriority(store, 'b1').priority, 'high');
  store.apply([meta(1, 'medium')]);
  assert.equal(taskPriority(store, 'b1').priority, 'medium');
  store.apply([{ ...card('b', 'Task', null), expectedVersion: 1 }]);
  assert.equal(taskPriority(store, 'b1').priority, 'low');
  assert.equal(store.taskList().tasks.find(row => row.id === 'b').priority, 'low');
});

test('大类里某张被 AI 调低不再报成「高→中」', () => {
  const cards = new Map([['p', { id: 'p', type: 'Project', parentId: null }], ['a', { id: 'a', type: 'Task', parentId: 'p' }], ['b', { id: 'b', type: 'Task', parentId: 'p' }]]);
  const items = tier => ({ a: { importanceTier: 'high', goalChannel: 'job' }, b: { importanceTier: tier, goalChannel: 'job' } });
  const before = { items: items('high') }, after = { items: items('medium') }, get = id => cards.get(id);
  const run = extra => movementChanges({ before, after, ids: ['b'], old: get, current: get, reasons: new Map(), now: 1, ...extra }).changes.length;
  assert.equal(run({}), 1);
  assert.equal(run({ tiersBefore: effectiveTiers(cards, before.items), tiersAfter: effectiveTiers(cards, after.items) }), 0);
});

test('扩展里的那一份和核心一字不差', { skip: !existsSync('C:/Users/user/Downloads/拓展/ChatGPT-Session-Graph/priority-inherit.js') }, () => {
  assert.equal(readFileSync('C:/Users/user/Downloads/拓展/ChatGPT-Session-Graph/priority-inherit.js', 'utf8'),
    readFileSync(new URL('../priority-inherit.mjs', import.meta.url), 'utf8'));
});

test('等待中的任务不带动大类，除非大类里只剩等待中的', () => {
  assert.equal(tiers([P('ai'), T('a', 'ai', 'high', { waiting: true }), T('b', 'ai', 'medium')]).b, 'medium');
  assert.equal(tiers([P('ai'), T('a', 'ai', 'high', { waiting: true })]).ai, 'high');
});
