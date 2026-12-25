import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { goalPool } from '../goal-pool.mjs';

test('each channel offers its best-ranked Task that is really still open', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-goal-pool-')), store = new Store(join(dir, 's.sqlite3'), { clock: () => 1_800_000_000_000 });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const card = (id, extra = {}) => ({ entity: 'nodes', id, expectedVersion: 0, data: { id, type: 'Task', title: '卡 ' + id, status: 'unfinished', visible: true, user: {}, auto: {}, ...extra } });
  const ids = ['done', 'under-done', 'waits', 'folder', 'blocked', 'excluded', 'untitled', 'best', 'second', 'thesis', 'moved', 'plain'];
  store.apply([card('closed', { status: 'completed', user: { accepted: true } }),
    card('done', { status: 'completed' }), card('under-done', { parentId: 'closed' }), card('waits', { status: 'waiting' }),
    card('folder', { type: 'Project' }), card('blocked'), card('excluded'), card('untitled', { title: '未命名节点' }),
    card('best'), card('second'), card('thesis'), card('moved', { user: { goalChannel: 'thesis' } }), card('plain'),
    { entity: 'edges', id: 'e', expectedVersion: 0, data: { id: 'e', type: 'depends_on', from: 'blocked', to: 'plain' } },
    { entity: 'meta', id: 'graph:priority', expectedVersion: 0, data: { value: { orderedTaskIds: ids, excludedTaskIds: ['excluded'],
      items: { ...Object.fromEntries(ids.map(id => [id, { goalChannel: 'job', importanceTier: 'high' }])),
        thesis: { goalChannel: 'thesis' }, plain: { goalChannel: 'none' } } } } }]);
  const pool = goalPool(store);
  assert.deepEqual(pool.job.map(row => row.id), ['best', 'second']);
  assert.deepEqual(pool.thesis.map(row => row.id), ['thesis', 'moved']);
  assert.equal(pool.none, undefined);
  assert.equal(pool.job[0].tier, 'high');
});
