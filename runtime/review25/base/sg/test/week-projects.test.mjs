import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { weekProjects } from '../week-projects.mjs';

test('week plan groups open cards by project and lists what was accepted this week', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-week-')), store = new Store(join(dir, 's.sqlite3'), { clock: () => 1_800_000_000_000 });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const card = (id, parentId = null, extra = {}) => ({ entity: 'nodes', id, expectedVersion: 0, data: { id, type: 'Task', title: '卡 ' + id, status: 'unfinished', visible: true, parentId, user: {}, auto: {}, ...extra } });
  const P = { type: 'Project' }, done = at => ({ status: 'completed', visible: false, acceptedAt: at, user: { accepted: true } });
  store.apply([card('biz', null, P), card('thesis', null, P), card('chapter', 'thesis', P), card('job', 'biz', P), card('money', 'biz', P),
    card('t1', 'thesis'), card('t2', 'chapter'), card('t2sub', 't2'), card('unnamed', 'thesis', { title: '未命名节点' }),
    card('told', 'thesis', done(5)), card('tnew', 'chapter', done(50)), card('under-closed', 'tnew'),
    card('j1', 'job', { title: '投币圈公司' }), card('c1', 'money', { title: '币圈机会扫描' }), card('c2', 'c1'), card('m1', 'money'),
    card('loose', 'biz', { user: { goalChannel: 'side' } }), card('other', 'biz'),
    { entity: 'sessions', id: 's1', expectedVersion: 0, data: { id: 's1', source: 'herdr', nodeId: 't2sub', latestReplyAt: 77 } },
    { entity: 'meta', id: 'graph:priority', expectedVersion: 0, data: { value: { orderedTaskIds: ['t2', 't1'], items: { t2: { importanceTier: 'high' } } } } }]);
  const out = weekProjects(store, [{ id: 'thesis', roots: ['thesis'] }, { id: 'job', roots: ['job'] },
    { id: 'crypto', match: '币圈', within: 'biz' }, { id: 'side', roots: ['money'], within: 'biz', channel: 'side' }], 10);
  const ids = g => out[g].nodes.map(n => n.id).sort();
  assert.deepEqual(ids('thesis'), ['chapter', 't1', 't2', 'thesis']);
  assert.deepEqual(ids('job'), ['j1', 'job']);
  assert.deepEqual(ids('crypto'), ['c1']);
  assert.deepEqual(ids('side'), ['loose', 'm1', 'money']);
  assert.deepEqual(out.thesis.done.map(d => d.id), ['tnew']);
  const t2 = out.thesis.nodes.find(n => n.id === 't2');
  assert.equal(t2.rank, 0); assert.equal(t2.subs, 1); assert.equal(t2.activeAt, 77); assert.equal(t2.tier, 'high');
});
