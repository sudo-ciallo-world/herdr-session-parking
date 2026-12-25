import { Store } from '../store.mjs';
import { writeSync } from 'node:fs';
const store = new Store(process.argv[2]);
store.db.exec('PRAGMA cache_size=-32; PRAGMA cache_spill=8');
store.apply(Array.from({ length: 24 }, (_, i) => ({ entity: 'nodes', id: `partial:${i}`, expectedVersion: 0,
  data: { summary: 'x'.repeat(16_000) } })), { beforeCommit() {
    writeSync(1, 'uncommitted\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  } });
