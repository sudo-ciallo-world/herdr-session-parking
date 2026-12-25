import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeServer } from '../server.mjs';
import { herdrReader } from '../herdr-feed.mjs';
import { Store } from '../store.mjs';

const token = 'local-test-token-0000000000';

test('production admission rejects fixture and blank writes across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-card-admission-'));
  try {
    for (let pass = 0; pass < 2; pass++) {
      const store = new Store(join(dir, 'temp.sqlite3'), { guardCards: true });
      const server = makeServer({ store, token });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const post = (route, body, headers) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Graph-Token': token, ...headers },
        body: JSON.stringify(body),
      });
      const create = (id, title, extra = {}) => ({
        id, type: 'SG_CREATE_NODE', payload: { id, title, ...extra },
      });
      try {
        const before = store.now().seq;
        const rejects = [
          ['/interaction', create('fu5e-test-fixture', 'FU5E TEST ONLY reminder')],
          ['/interaction', create('marked', 'Ordinary title'), { 'X-SG-Test-Only': '1' }],
          ['/interaction', create('blank', '新任务')],
          ['/interaction', { type: 'SG_CREATE_WAITING_TASKS', id: 'wait', payload: {
            items: [{ title: 'Valid task' }, { title: '[TEST] reminder' }],
          } }],
          ['/operation', { id: 'raw', ops: [{ entity: 'nodes', id: 'raw-card', expectedVersion: 0,
            data: { title: 'TEST ONLY raw' } }] }],
          ['/desktop-tasks', { tasks: [{ node_id: 'desktop:test', desktop_created: true, title: 'TEST ONLY desktop' }] }],
          ['/daily-tasks', { tasks: [{ node_id: 'daily:test', daily_created: true, title: '   ' }] }],
        ];
        for (const [route, body, headers] of rejects)
          assert.equal((await post(route, body, headers)).status, 422, route);
        const feed = herdrReader({ store });
        await feed.inventory({ complete: true, sessions: [
          { id: 'herdr:real-id', title: 'TEST-ONLY-agy-fixture', state: 'idle' },
          ...(pass ? [{ id: 'real-session-0', title: 'codex', state: 'idle' }] : []),
        ] });
        assert.equal(store.row('nodes', 'session:herdr:real-id'), null);
        if (!pass) assert.equal(store.now().seq, before);
        assert.equal((await post('/interaction', create(`real-${pass}`, 'Read test results'))).status, 200);
        assert.equal((await post('/interaction', { id: `session-${pass}`, type: 'presence',
          payload: { source: 'herdr', state: 'idle', conversationId: `real-session-${pass}`, title: 'codex' } })).status, 200);
        assert.ok(store.row('nodes', `session:real-session-${pass}`));
        const draft = create('new-draft', 'Waiting for a real reply', { mutationId: `draft-${pass}`, waiting: true,
          waitingReminder: '2037-11-30T12:00', summary: 'Draft contents' });
        delete draft.payload.id;
        const created = await (await post('/interaction', draft)).json();
        const replay = await (await post('/interaction', { ...draft, id: 'retry' })).json();
        assert.equal(replay.nodeId, created.nodeId);
        const card = store.row('nodes', created.nodeId);
        assert.equal(card.version, 1);
        assert.equal(card.data.status, 'waiting');
        assert.equal(card.data.summary, 'Draft contents');
      } finally {
        await new Promise(resolve => server.close(resolve));
        store.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
