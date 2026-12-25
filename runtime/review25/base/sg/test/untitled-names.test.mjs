import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { graphUi } from '../ui-reads.mjs';

test('名字只是程序名或程序路径的会话卡，显示会话真正在做的事', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const card = (n, title, extra = {}) => ({ entity: 'nodes', id: 'session:' + n, expectedVersion: 0, data: { id: 'session:' + n, type: 'Task', title, status: 'unfinished', visible: true, user: {}, auto: { title }, source: { conversationId: n }, ...extra } });
  const session = (id, title, extra = {}) => ({ entity: 'sessions', id, expectedVersion: 0, data: { id, source: 'herdr', state: 'idle', title, ...extra } });
  store.apply([
    card('a', 'Codex'), session('a', '核查复查任务'),
    card('b', 'C:\\Windows\\System32\\powershell.exe'), session('b', 'claude', { state: 'closed' }), session('b2', '精选推荐优化', { nodeId: 'session:b' }),
    card('c', 'claude'), { entity: 'nodes', id: 'q', expectedVersion: 0, data: { id: 'q', type: 'Question', title: '为什么没被叫醒？', status: 'unfinished', visible: true, parentId: 'session:c', user: {}, auto: {} } },
    card('d', '已经起好名的卡'), session('d', '另一个名字'),
    card('e', 'codex', { user: { title: '我自己写的' } }), session('e', '会话名'),
  ]);
  const { graph } = graphUi(store), name = id => graph.nodes['session:' + id].auto.title;
  assert.equal(name('a'), '核查复查任务');
  assert.equal(name('b'), '精选推荐优化');
  assert.equal(name('c'), '为什么没被叫醒？');
  assert.equal(name('d'), '已经起好名的卡');
  assert.equal(name('e'), 'codex');
});
