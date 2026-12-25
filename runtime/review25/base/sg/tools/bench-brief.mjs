import { DatabaseSync } from 'node:sqlite';
import { Store } from '../store.mjs';
import { makeBriefInput, personalBriefSources } from '../global-brief.mjs';

const source = new DatabaseSync(process.argv[2] ?? '.runtime/sg.sqlite3', { readOnly: true });
const nodes = source.prepare(`SELECT id,data FROM nodes WHERE deleted=0 AND visible=1
  AND status IN ('unfinished','waiting')`).all().map(row => ({ id: row.id, data: JSON.parse(row.data) }));
const meta = id => JSON.parse(source.prepare('SELECT data FROM meta WHERE id=? AND deleted=0').get(id)?.data ?? 'null');
const priority = meta('graph:priority')?.value ?? {};
const preference = meta('ctg:priority-settings:v1');
source.close();

const op = (entity, id, data, expectedVersion = 0) => ({ entity, id, data, expectedVersion });
for (const scale of [1, 10]) {
  const store = new Store(':memory:');
  try {
    const work = [], items = {}, orderedTaskIds = [];
    for (let copy = 0; copy < scale; copy++) {
      const key = id => `${copy}:${id}`;
      for (const { id, data } of nodes) work.push(op('nodes', key(id),
        { ...data, id: key(id), parentId: data.parentId == null ? data.parentId : key(data.parentId) }));
      for (const [id, item] of Object.entries(priority.items ?? {})) items[key(id)] = item;
      for (const id of priority.orderedTaskIds ?? []) orderedTaskIds.push(key(id));
    }
    const target = work.find(row => row.data.type === 'Task' && !row.data.user?.hidden && !row.data.user?.accepted);
    store.apply(work);
    store.apply([op('meta', 'graph:priority', { value: { ...priority, items, orderedTaskIds } }),
      op('meta', 'ctg:priority-settings:v1', preference)]);
    const input = makeBriefInput(store), personal = personalBriefSources();
    const read = () => input('benchmark goal directions', personal()).inputDigest;
    const measurements = { unchanged: [], changed: [] };
    let digest = read();
    for (let iteration = 0; iteration < 120; iteration++) {
      const measure = (kind, prior, same) => {
        const start = performance.now(), next = read(), ms = performance.now() - start;
        if ((next === prior) !== same) throw Error(`Unexpected ${kind} digest`);
        if (iteration >= 20) measurements[kind].push(ms);
        return next;
      };
      measure('unchanged', digest, true);
      store.apply([op('nodes', target.id, { ...target.data, user: { ...target.data.user, title: `Benchmark ${iteration}` } }, iteration + 1)]);
      digest = measure('changed', digest, false);
    }
    const percentiles = values => {
      values.sort((a, b) => a - b);
      return { p50: values[Math.ceil(values.length * .5) - 1], p95: values[Math.ceil(values.length * .95) - 1] };
    };
    console.log(JSON.stringify({ tasks: work.filter(row => row.data.type === 'Task').length,
      visible: work.length, unchanged: percentiles(measurements.unchanged), changed: percentiles(measurements.changed) }));
  } finally {
    store.close();
  }
}
