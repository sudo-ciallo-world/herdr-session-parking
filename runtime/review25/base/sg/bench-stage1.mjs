import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Agent, request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import { statSync } from 'node:fs';
import { Store } from './store.mjs';
import { Journal } from './journal.mjs';
import { makeServer } from './server.mjs';

const [, , database, journalPath, mode, workerMode] = process.argv;
const root = resolve(dirname(fileURLToPath(import.meta.url)));
if (!database || !journalPath || !resolve(database).startsWith(join(root, '.runtime-rehearsal-')) ||
    !/^E:[\\/]sg-core-journal-rehearsal-[a-z\d]+$/i.test(resolve(journalPath))) {
  throw new Error('Usage: node bench-stage1.mjs ISOLATED_REHEARSAL_DB ISOLATED_E_DRIVE_JOURNAL');
}
if (mode === 'server') {
  const store = new Store(database, { journal: new Journal(journalPath) });
  if (workerMode === 'segments-no-autocheckpoint') store.db.exec('PRAGMA wal_autocheckpoint=0');
  const walAutoCheckpointPages = store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint;
  const token = randomUUID();
  const measures = [];
  const walSize = () => statSync(`${database}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  let walBefore;
  const server = makeServer({ store, token, ...(workerMode?.startsWith('segments') ? {
    beforeMeasuredOperation: () => { walBefore = walSize(); },
    measureOperation: row => measures.push({ ...row, walBefore, walAfter: walSize() }),
  } : {}) });
  process.on('message', message => {
    if (message === 'segments') process.send(measures);
  });
  const start = performance.now();
  store.treeWire(true);
  const prewarmMs = +(performance.now() - start).toFixed(2);
  const before = store.tree().nodes.length;
  const task = store.taskList().tasks.reduce((best, row) => (row.children > (best?.children ?? -1) ? row : best), null);
  const stop = () => {
    server.close(() => store.close());
    server.closeAllConnections();
  };
  process.once('disconnect', stop);
  server.listen(0, '127.0.0.1', () => process.send({
    token, prewarmMs, before, task, port: server.address().port, subtreeCards: store.subtree(task.id).nodes.length, walAutoCheckpointPages,
  }));
} else {
const cpu = () => cpus().reduce(([total, idle], { times }) => [
  total + Object.values(times).reduce((a, b) => a + b, 0), idle + times.idle], [0, 0]);
const [total0, idle0] = cpu();
await delay(5000);
const [total1, idle1] = cpu();
const hostCpuPct = +(100 * (1 - (idle1 - idle0) / (total1 - total0))).toFixed(2);
const worker = fork(fileURLToPath(import.meta.url), [database, journalPath, 'server', mode ?? ''], { windowsHide: true });
const exited = new Promise(resolve => worker.once('exit', resolve));
const ready = new Promise((resolve, reject) => {
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', code => reject(Error(`Benchmark server exited: ${code}`)));
});
const p95 = times => +times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1].toFixed(2);
const writes = [], reads = [], headers = [], wire = [], parseTimes = [];
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
try {
  const { port, token, prewarmMs, before, task, subtreeCards, walAutoCheckpointPages } = await ready;
  const segmented = mode?.startsWith('segments');
  const id = 'TEST-ONLY:' + randomUUID();
  const request = (path, { method = 'GET', body } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, agent,
      signal: AbortSignal.timeout(15_000), headers: { 'X-Session-Graph-Token': token } }, res => {
      const firstByte = performance.now(), chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ firstByte, text: Buffer.concat(chunks).toString(), status: res.statusCode }));
    });
    req.once('error', reject);
    req.end(body);
  });
  for (let i = 0; i < (segmented ? 210 : 110); i++) {
    const body = JSON.stringify({ id: id + ':' + i, ops: [{ entity: 'nodes', id,
      expectedVersion: i, data: { id, status: 'completed', visible: false, title: 'TEST-ONLY', updatedAt: Date.now() } }] });
    const t = performance.now();
    const response = await request('/operation', { method: 'POST', body });
    const result = JSON.parse(response.text);
    assert.equal(result.results[0].ok, true);
    if (i >= 10) writes.push(performance.now() - t);
  }
  if (segmented) {
    const report = once(worker, 'message');
    worker.send('segments');
    const [rows] = await report, samples = rows.slice(10);
    assert.equal(samples.length, writes.length);
    const keys = ['http', 'sqlite', 'view', 'journal', 'reply', 'outsideHandler'];
    samples.forEach((row, i) => {
      row.full = writes[i];
      row.outsideHandler = Math.max(0, row.full - keys.slice(0, -1).reduce((sum, key) => sum + row[key], 0));
    });
    const tail = [...samples].sort((a, b) => b.full - a.full).slice(0, 10);
    console.log(JSON.stringify({ phase: 'write_segments', walAutoCheckpointPages, hostCpuPct, samples: samples.length, fullP95Ms: p95(writes),
      p95Ms: Object.fromEntries(keys.map(key => [key, p95(samples.map(row => row[key]))])),
      tailMedianMs: Object.fromEntries(keys.map(key => {
        const sorted = tail.map(row => row[key]).sort((a,b) => a-b);
        return [key, +((sorted[4] + sorted[5]) / 2).toFixed(2)];
      })), tail: tail.map(({ full, sqlite, walBefore, walAfter }) =>
        ({ fullMs: +full.toFixed(2), sqliteMs: +sqlite.toFixed(2), walBefore, walAfter })),
      maxWalBytes: Math.max(...samples.map(row => row.walAfter)) }));
  } else {
  for (let i = 0; i < 32; i++) {
    const t = performance.now();
    const { firstByte: a, text } = await request('/tree?projection=compact');
    const b = performance.now();
    const tree = JSON.parse(text), c = performance.now();
    assert.equal(tree.nodes.length, before);
    if (i >= 2) { reads.push(c - t); headers.push(a - t); wire.push(b - a); parseTimes.push(c - b); }
  }
  assert.ok(task);
  const routes = { sidebar: '/sidebar', tasks: '/tasks', subtree: '/subtree?id=' + encodeURIComponent(task.id) };
  const readsByRoute = {};
  for (const [key, path] of Object.entries(routes)) {
    const times = [];
    for (let i = 0; i < 32; i++) {
      const started = performance.now();
      const response = await request(path), result = JSON.parse(response.text);
      assert.equal(response.status, 200);
      assert.equal(typeof result.seq, 'number');
      if (i >= 2) times.push(performance.now() - started);
      if (key === 'subtree') assert.equal(result.nodes[0].id, task.id);
    }
    readsByRoute[key] = p95(times);
  }
  console.log(JSON.stringify({ hostCpuPct, prewarmMs, writeP95Ms: p95(writes), treeP95Ms: p95(reads),
    readsByRoute, subtreeCards,
    firstByteP95Ms: p95(headers), bodyP95Ms: p95(wire), parseP95Ms: p95(parseTimes),
    writeSamples: writes.length, treeSamples: reads.length, visibleCards: before }));
  }
} finally {
  agent.destroy();
  if (worker.connected) worker.disconnect();
  assert.equal(await exited, 0);
}
}
