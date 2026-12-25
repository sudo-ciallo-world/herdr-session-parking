import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { applyInteraction } from '../interaction.mjs';
import { dependencyRows } from '../step-sync.mjs';
import { makeServer } from '../server.mjs';

test('the overlay sees a prerequisite, its completion and its removal, and no other kind of line', async t => {
  const store = new Store(':memory:'), token = 'TEST-ONLY-dependency-overlay-token';
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); store.close(); });
  const get = path => fetch(`http://127.0.0.1:${server.address().port}${path}`,
    { headers: { 'X-Session-Graph-Token': token }, signal: AbortSignal.timeout(3000) });
  let serial = 0;
  const command = (type, payload) => applyInteraction(store, { id: `dep-${++serial}`, type, payload });
  command('SG_CREATE_NODE', { id: 'job', title: 'Job' });
  command('SG_CREATE_NODE', { id: 'visa', title: 'Visa' });
  const edge = (id, from, to, type) => ({ entity: 'edges', id, expectedVersion: 0, data: { id, from, to, type } });
  store.apply([edge('e-need', 'job', 'visa', 'depends_on'), edge('e-other', 'job', 'visa', 'related_to')]);
  const read = async () => (await (await get('/overlay/dependencies')).json()).map(({ from, to, title, open }) => [from, to, title, open]);
  assert.deepEqual(await read(), [['job', 'visa', 'Visa', true]]);
  assert.equal((await (await get('/overlay')).json()).dependencies.length, 1);
  const visa = store.row('nodes', 'visa');
  store.apply([{ entity: 'nodes', id: 'visa', expectedVersion: visa.version, data: { ...visa.data, status: 'completed' } }]);
  assert.equal((await read())[0][3], false);
  store.apply([{ entity: 'edges', id: 'e-need', expectedVersion: 1, data: null }]);
  assert.deepEqual(await read(), []);
  const { seq } = store.now(), reader = (await get('/changes?view=overlay&since=0')).body.getReader();
  let text = '';
  while (!text.includes(`id: ${seq}\n`)) text += Buffer.from((await reader.read()).value).toString();
  await reader.cancel();
  assert.equal(text.split('"id":"e-need"').length - 1 >= 2, true, 'added and removed line are both streamed');
  assert.equal(text.includes('e-other'), false);
});

test('a Project card, like the job radar, can need a task done first; a note cannot', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  let n = 0;
  const command = (type, payload) => applyInteraction(store, { id: `project-dep-${++n}`, type, payload });
  command('SG_CREATE_NODE', { id: 'radar', title: 'TEST radar', type: 'Project' });
  command('SG_CREATE_NODE', { id: 'visa', title: 'TEST visa' });
  command('SG_CREATE_NODE', { id: 'note', title: 'TEST note', type: 'Question' });
  command('SG_PATCH_NODE', { nodeId: 'radar', patch: { dependsOn: ['visa'] } });
  assert.deepEqual(dependencyRows(store).map(x => [x.from, x.to, x.open]), [['radar', 'visa', true]]);
  assert.throws(() => command('SG_PATCH_NODE', { nodeId: 'note', patch: { dependsOn: ['visa'] } }));
});
