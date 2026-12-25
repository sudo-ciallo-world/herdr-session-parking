// Reads production data without printing titles, messages, or credentials.
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { makeServer } from '../server.mjs';
import { GroupReads } from '../groups.mjs';

const db = new DatabaseSync(new URL('../.runtime/sg.sqlite3', import.meta.url), { readOnly: true });
db.exec('BEGIN');
const indexStart = performance.now();
const index = new GroupReads(db);
const indexMs = +(performance.now() - indexStart).toFixed(2);
const open = db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND visible=1 AND status<>'completed'`).iterate();
let largest;
for (const { id } of open) {
  if (!['Task', 'Project'].includes(index.nodes.get(id)?.data.type)) continue;
  const input = index.taskRows(id);
  if (input && (!largest || input.rows.length > largest.size)) largest = { id, size: input.rows.length };
}
if (!largest) throw new Error('No task for benchmark');
const { id } = largest;
const nodes = index.taskRows(id).rows;
const ids = new Set(nodes.map(row => row.id));
const edges = [...index.edges].filter(([, edge]) => ids.has(edge.source) && ids.has(edge.target));
const root = nodes[0];
const payload = db.prepare(`SELECT data FROM nodes WHERE id=?`);
const source = nodes.map(row => ({ id: row.id, data: JSON.parse(payload.get(row.id).data) }));
console.log(JSON.stringify({ largest: id, nodes: nodes.length, edges: edges.length, indexMs }));
db.close();
const token = 'fixture-only-local-benchmark-token';
for (const copies of [1, 10]) {
  const store = new Store(':memory:');
  const remap = (id, copy) => id === root.id || !copy ? id : `${copy}:${id}`;
  const ops = [];
  for (let copy = 0; copy < copies; copy++) {
    for (const { id, data } of source) {
      if (copy && id === root.id) continue;
      ops.push({ entity: 'nodes', id: remap(id, copy), expectedVersion: 0,
        data: { ...data, parentId: data.parentId && remap(data.parentId, copy) } });
    }
    for (const [edgeId, { data, source, target }] of edges) {
      ops.push({ entity: 'edges', id: `${copy}:${edgeId}`, expectedVersion: 0,
        data: { ...data, from: remap(source, copy), to: remap(target, copy) } });
    }
  }
  const added = store.apply(ops);
  if (added.results.some(row => !row.ok)) throw new Error('Incomplete benchmark data');
  store.warmGroups();
  let projectionMs;
  const groups = store.groups.bind(store);
  store.groups = (...args) => {
    const start = performance.now(), result = groups(...args);
    projectionMs = +(performance.now() - start).toFixed(2);
    return result;
  };
  const server = makeServer({ store, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = base + '/groups?' + new URLSearchParams({ task: root.id });
  const headers = { 'X-Session-Graph-Token': token };
  await (await fetch(base + '/health')).arrayBuffer();
  const timings = [], projection = [];
  let bytes;
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 0) store.groupReads.cache.delete(root.id);
    const start = performance.now();
    const response = await fetch(url, { headers });
    const data = await response.arrayBuffer();
    if (!response.ok || JSON.parse(Buffer.from(data)).taskId !== root.id) throw new Error('Groups request failed');
    bytes = data.byteLength;
    timings.push(+((performance.now() - start).toFixed(2)));
    projection.push(projectionMs);
  }
  console.log(JSON.stringify({ copies, nodes: (nodes.length - 1) * copies + 1,
    edges: edges.length * copies, bytes, coldMs: timings.filter((_, i) => i % 2 === 0), warmMs: timings.filter((_, i) => i % 2),
    coldProjectionMs: projection.filter((_, i) => i % 2 === 0) }));
  server.closeAllConnections(); server.close();
  store.close();
}
