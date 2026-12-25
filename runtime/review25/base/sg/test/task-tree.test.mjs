import assert from 'node:assert/strict'; import test from 'node:test';
import { Store } from '../store.mjs'; import { cardStates, taskChoices, taskTree } from '../task-tree.mjs'; import { graphUi } from '../ui-reads.mjs'; import { applyInteraction as interact } from '../interaction.mjs';

const ref = conversationId => ({ messageRefs: [{ conversationId, messageId: 'm' }] });
function seed() {
  const store = new Store(':memory:');
  const node = (id, type, parentId, extra = {}) => ({ entity: 'nodes', id, expectedVersion: 0, data: { id, type, title: id, summary: '', parentId,
    status: 'unfinished', nodeStatus: 'normal', visible: true, displayOrder: extra.order ?? 0, updatedAt: 1, source: {}, user: {}, auto: {}, ...extra } });
  store.apply([
    node('main', 'Task', null), node('sub', 'Task', 'main', { auto: ref('web-open') }), node('later', 'Task', 'main', { status: 'waiting', user: { waiting: true } }),
    node('gone', 'Task', 'main', { user: { accepted: true } }), node('gone-next', 'NextAction', 'gone', { auto: ref('web-open') }),
    node('q', 'Question', 'main', { auto: { ...ref('web-open'), status: 'resolved' } }), node('n1', 'NextAction', 'q', { auto: ref('web-open'), order: 2 }),
    node('n2', 'NextAction', 'main', { auto: ref('web-old'), order: 1 }), node('mine', 'NextAction', 'sub', { source: { createdBy: 'user' } }),
  ]);
  const session = (id, extra) => ({ entity: 'sessions', id, expectedVersion: 0, data: { source: 'web', title: id, nodeId: 'sub', ...extra } });
  store.apply([session('web-open', { state: 'open', webLastSeenAt: 5 }), session('web-old', { state: 'open' }), session('agent-gone', { source: 'herdr', state: 'closed' })]);
  return store;
}

test('the tree keeps open work only, lifts cards out of settled ones, and puts waiting last', () => {
  const store = seed(), tree = taskTree(store, 'main');
  assert.deepEqual(tree.cards.map(c => [c.id, c.parent]), [['sub', null], ['mine', 'sub'], ['n1', null], ['later', null]]);
  assert.equal(tree.settled, 1);                       // q 已解决：只计数，它下面的 n1 接到主任务上
  assert.deepEqual(tree.cards[0].sources.sort(), ['agent-gone', 'web-old', 'web-open']);
  assert.equal(taskTree(store, 'n1'), null);
  assert.equal(taskTree(store, 'nope'), null);
  // 主面板读到的「开着的网页对话」和这里用的是同一份。
  assert.deepEqual(graphUi(store).graph.tabToConversation, { 'web-open': 'web-open' });
  store.close();
});

test('prerequisites are listed on the task and come first among siblings', async () => {
  const store = seed();
  await interact(store, { type: 'SG_CREATE_NODE', id: 'mk', payload: { id: 'zfirst', title: '先做这个', parentId: 'main', type: 'Task' } });
  await interact(store, { type: 'SG_CREATE_NODE', id: 'mk2', payload: { id: 'outside', title: '外面的前置', type: 'Task' } });
  await interact(store, { type: 'SG_PATCH_NODE', id: 'd1', payload: { nodeId: 'sub', patch: { dependsOn: ['zfirst'] } } });
  await interact(store, { type: 'SG_PATCH_NODE', id: 'd2', payload: { nodeId: 'main', patch: { dependsOn: ['outside'] } } });
  const tree = taskTree(store, 'main'), order = tree.cards.filter(c => !c.parent).map(c => c.id);
  assert.ok(order.indexOf('zfirst') < order.indexOf('sub'), order.join());
  assert.deepEqual(tree.before, [{ id: 'outside', title: '外面的前置', open: true, waiting: false }]);
  assert.deepEqual(taskTree(store, 'outside').after, [{ id: 'main', title: 'main' }]);
  store.close();
});

test('card states tell a linked step what became of its card', () => {
  const store = seed();
  store.apply([{ entity: 'nodes', id: 'merged', expectedVersion: 0, data: { id: 'merged', type: 'NextAction', title: 'merged', parentId: 'main', status: 'unfinished', source: {}, user: { mergedInto: 'n1' }, auto: {} } }]);
  assert.deepEqual(cardStates(store, ['gone', 'q', 'n1', 'merged', 'nope', 'main']),
    { gone: 'accepted', q: 'resolved', n1: 'open', merged: 'gone', nope: 'gone', main: 'open' });
  store.close();
});

test('the shared priority read follows every new version', () => {
  const store = seed(), put = (value, expectedVersion) => store.apply([{ entity: 'meta', id: 'graph:priority', expectedVersion, data: { value } }]);
  assert.deepEqual(store.priorityValue(), {});
  put({ orderedTaskIds: ['sub'] }, 0);
  assert.deepEqual(store.priorityValue().orderedTaskIds, ['sub']);
  assert.equal(store.priorityValue(), store.priorityValue());
  put({ orderedTaskIds: ['main'] }, 1);
  assert.deepEqual(store.priorityValue().orderedTaskIds, ['main']);
  store.close();
});

test('any unfinished task on the main panel can be picked as a prerequisite, with its project', () => {
  const store = seed();
  store.apply([{ entity: 'nodes', id: 'shelf', expectedVersion: 0, data: { id: 'shelf', type: 'Project', title: 'shelf', parentId: null, status: 'unfinished', source: { createdBy: 'user' }, user: {}, auto: {} } },
    { entity: 'nodes', id: 'inner', expectedVersion: 0, data: { id: 'inner', type: 'Project', title: 'inner', parentId: 'shelf', status: 'unfinished', source: { createdBy: 'user' }, user: {}, auto: {} } }]);
  const rows = taskChoices(store);
  assert.deepEqual(rows.map(row => row.id).sort(), ['inner', 'later', 'main', 'sub']);   // 验收过的、不是任务的、只装项目的分类都不给
  assert.equal(rows.at(-1).id, 'later');               // 等待中的排最后
  assert.deepEqual([rows.find(row => row.id === 'inner').project, rows.find(row => row.id === 'sub').under], ['shelf', ['main']]);
  assert.equal(rows.find(row => row.id === 'sub').project, 'main');
  assert.equal(rows.find(row => row.id === 'main').project, undefined);
  assert.equal(rows.find(row => row.id === 'later').waiting, true);
  store.close();
});
