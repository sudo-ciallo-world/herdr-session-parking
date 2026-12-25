import { mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { Store } from './store.mjs';
import { Journal } from './journal.mjs';
import { importBytes } from './migration.mjs';
import { takeSnapshot } from './snapshots.mjs';
import { restore } from './restore.mjs';

const [, , exportFile, legacy, journalRoot] = process.argv;
if (!exportFile || !legacy || !journalRoot) throw new Error('Usage: node rehearse.mjs EXPORT LEGACY_DIR JOURNAL_TMP_PREFIX');
const root = mkdtempSync(resolve('.runtime-rehearsal-')), separate = mkdtempSync(journalRoot);
const path = join(root, 'sg.sqlite3'), journal = new Journal(separate);
const store = new Store(path, { journal });
try {
  const bytes = readFileSync(exportFile), options = { directory: join(root, 'imports'), legacy };
  const start = performance.now();
  const imported = await importBytes(store, bytes, options);
  const importMs = performance.now() - start;
  const duplicate = await importBytes(store, bytes, options);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.seq, imported.seq);
  assert.equal(store.now().seq, imported.seq);
  assert.deepEqual(duplicate.pendingIds, imported.pendingIds);
  assert.equal(journal.lastSeq(), imported.seq);
  const stateRows = store.db.prepare(`SELECT id,parent,data FROM nodes WHERE deleted=0`).all();
  const effective = ({ user, auto }) => user?.status || auto?.status || 'normal';
  const task = stateRows.find(row => {
    const data = JSON.parse(row.data);
    return data.type === 'Task' && data.visible && stateRows.some(child => child.parent === row.id);
  });
  const subtree = store.subtree(task.id);
  for (const { data } of subtree.nodes) assert.equal(data.nodeStatus, effective(data));
  for (const row of stateRows) {
    const data = JSON.parse(row.data);
    assert.equal(data.nodeStatus, effective(data));
  }
  const { pendingIds, digest, ...counts } = imported;
  console.log(JSON.stringify({ phase: 'import', root, journal: separate, ...counts, pending: pendingIds.length, duplicate: true, ms: Math.round(importMs) }));
  const directory = join(root, 'snapshots'), snapshot = await takeSnapshot(path, directory);
  const target = snapshot.at + 3000, current = target + 3_600_000;
  const testOp = (version, flag) => ({ entity: 'meta', id: 'TEST-ONLY:restore', expectedVersion: version, data: { flag } });
  store.clock = () => target;
  const { seq } = store.apply([testOp(0, 'as-of-target')]);
  store.clock = () => current;
  store.apply([testOp(1, 'after-target')]);
  const restoredPath = join(root, 'restore.sqlite3');
  const info = await restore({ directory, journalDirectory: separate, target: restoredPath, at: current - 3_600_000 });
  assert.equal(info.seq, seq);
  const restored = new Store(restoredPath);
  try { assert.equal(restored.row('meta', 'TEST-ONLY:restore').data.flag, 'as-of-target'); }
  finally { restored.close(); }
  console.log(JSON.stringify({ phase: 'snapshot_and_restore', cpuSeconds: snapshot.cpuSeconds, restoredOneHourBack: true,
    subtreeMatched: subtree.nodes.length, allStatusRowsMatched: stateRows.length }));
} finally { store.close(); }
