import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../store.mjs';
import { takeSnapshot } from '../snapshots.mjs';
import { graphUi } from '../ui-reads.mjs';
import { applyInteraction } from '../interaction.mjs';
import { inventory, planBackfill, reportBackfill } from './fu4-backfill.mjs';

const output = '.runtime/fu4';
mkdirSync(output, { recursive: true });
const measure = fn => { const start = performance.now(); fn(); return +(performance.now() - start).toFixed(2); };
const stats = samples => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: sorted[Math.floor(sorted.length * 0.5)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
};
const node = (id, type, parentId, fields = {}) => ({ entity: 'nodes', id, expectedVersion: 0,
  data: { id, type, parentId, visible: true, status: 'unfinished', title: `TEST ONLY ${id}`, summary: 'test-only '.repeat(12),
    auto: {}, user: {}, ...fields } });
const call = (store, type, payload) => applyInteraction(store, { id: randomUUID(), type, payload });

function bench(count, branch, loops = 12) {
  const store = new Store(':memory:');
  const sample = { accept: [], inbox: [], graph: [] };
  try {
    for (let i = 0; i < count; i += 1000) {
      const ops = [];
      for (let j = i; j < Math.min(i + 1000, count); j++) {
        const mod = j % branch, base = j - mod;
        ops.push(node(`c${j}`, !mod ? 'Task' : 'NextAction', mod ? `c${base}` : null));
        if (j % 4 === 0) ops.push({ entity: 'meta', id: `refs:c${j}`, expectedVersion: 0,
          data: { refs: [{ conversationId: 'web-test', messageId: `m${j}` }] } });
      }
      store.apply(ops);
    }
    const coldGraph = measure(() => { assert.equal(Object.keys(graphUi(store).graph.nodes).length, count); });
    for (let i = 0; i <= loops; i++) {
      const manual = measure(() => call(store, 'SG_COMPLETE_MANUALLY', { nodeId: 'c0' }));
      assert.equal(store.row('nodes', 'c' + (branch - 1)).data.status, 'completed');
      call(store, 'SG_RESTORE_ACCEPTED', { nodeId: 'c0' });
      const item = `bench-${i}`, card = `bench-card-${i}`;
      call(store, 'SG_ADD_INBOX', { id: item, source: 'minimalist', text: 'TEST ONLY', listKey: 'test' });
      store.apply([node(card, 'Task', null, { source: { inboxId: item } }),
        ...Array.from({ length: 7 }, (_, j) => node(`${card}-${j}`, 'NextAction', card))]);
      const inbox = measure(() => call(store, 'SG_COMPLETE_INBOX', {
        id: item, source: 'minimalist', listKey: 'test', completedAt: Date.now(), snapshotRevision: 1,
      }));
      assert.equal(store.row('nodes', card + '-6').data.status, 'completed');
      const graph = measure(() => JSON.stringify(graphUi(store)));
      if (i) { sample.accept.push(manual); sample.inbox.push(inbox); sample.graph.push(graph); }
    }
    return { nodes: count, acceptanceBranch: branch, inboxBranch: 8, coldGraphMs: coldGraph,
      ...Object.fromEntries(Object.entries(sample).map(([key, samples]) => [key, stats(samples)])) };
  } finally { store.close(); }
}

let results = { benchmark: [] };
if (!process.argv.includes('--measure-only')) {
 const snapshots = join(output, 'rehearsal-backup');
 const snapshot = await takeSnapshot('.runtime/sg.sqlite3', snapshots);
 const rehearsal = join(output, `rehearsal-${randomUUID()}.sqlite3`);
 copyFileSync(snapshot.path, rehearsal);
 const copy = new Store(rehearsal);
 try {
  const plan = planBackfill(copy.db), groupId = 'fu4:rehearsal';
  const commit = () => copy.apply(plan.ops, { atomic: true, groupId, seededInbox: plan.completedInboxIds });
  const backfillMs = measure(commit);
  const after = inventory(copy.db);
  const report = reportBackfill(plan.before, after, plan.moves, groupId, snapshot);
  assert.equal(after.orphans.length, 0);
  const seq = copy.now().seq;
  const rerun = planBackfill(copy.db);
  copy.apply(rerun.ops, { atomic: true, seededInbox: rerun.completedInboxIds });
  assert.equal(copy.now().seq, seq);
  assert.ok(copy.undoGroup(groupId).results.every(result => result.ok));
  assert.equal(inventory(copy.db).orphans.length, plan.before.orphans.length);
  results = { before: report.before, after: report.after, backfillMs, rehearsal, undo: 'verified', benchmark: [] };
 } finally { copy.close(); }
}
for (const [count, branch] of [[3700, 86], [3700, 504], [37_000, 86]]) results.benchmark.push(bench(count, branch));
writeFileSync(join(output, process.argv.includes('--measure-only') ? 'benchmark-writes.json' : 'benchmark.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results));
