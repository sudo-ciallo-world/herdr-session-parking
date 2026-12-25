import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { takeSnapshot } from './snapshots.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)));
const input = process.argv[2] && resolve(process.argv[2]);
if (!input?.startsWith(join(root, '.runtime-rehearsal-'))) throw new Error('Supply an isolated rehearsal database');
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const dir = mkdtempSync(join(root, '.runtime-rehearsal-'));
const external = mkdtempSync('E:/sg-core-journal-rehearsal-');
const destination = join(dir, 'scale.sqlite3');
function removeFixture(path, parent, prefix) {
  const absolute = realpathSync(path), expected = join(realpathSync(parent), basename(path));
  if (absolute.toLowerCase() !== expected.toLowerCase() || !basename(path).startsWith(prefix) || lstatSync(path).isSymbolicLink()) {
    throw Error('Refusing to remove a path outside the rehearsal directory');
  }
  rmSync(absolute, { recursive: true });
}
try {
new Store(destination).close();
console.log(JSON.stringify({ phase: 'scale_start', dir }));
const db = new DatabaseSync(destination);
try {
  // Fixture construction is offline. The server benchmarks with regular WAL/NORMAL settings.
  if (db.prepare('PRAGMA journal_mode=MEMORY').get().journal_mode !== 'memory') throw new Error('Cannot prepare disposable fixture');
  db.exec('PRAGMA synchronous=OFF; PRAGMA cache_size=-131072');
  db.prepare('ATTACH DATABASE ? AS baseline').run(input);
  const node = db.prepare(`INSERT INTO nodes SELECT id||?1,version,
    json_set(data,'$.id',id||?1,'$.parentId',parent||?1),deleted,status,visible,parent||?1,title,summary,updated
    FROM baseline.nodes WHERE id NOT LIKE 'TEST-ONLY:%'
      AND (?2 OR status='completed') ORDER BY id`);
  const edge = db.prepare(`INSERT INTO edges SELECT id||?1,version,
    json_set(data,'$.from',source||?1,'$.to',target||?1),deleted,source||?1,target||?1
    FROM baseline.edges e WHERE ?2 OR (
      EXISTS (SELECT 1 FROM baseline.nodes n WHERE n.id=e.source AND n.status='completed') AND
      EXISTS (SELECT 1 FROM baseline.nodes n WHERE n.id=e.target AND n.status='completed')) ORDER BY id`);
  const msg = db.prepare(`INSERT INTO messages SELECT id||?1,version,data,deleted,source||?1,position
    FROM baseline.messages ORDER BY id`);
  const history = db.prepare(`INSERT INTO changes SELECT -seq-?1,at,tx,group_id,entity,id,before_json,after_json
    FROM baseline.changes WHERE seq<=?2 ORDER BY seq DESC`);
  const sessions = db.prepare(`INSERT INTO sessions SELECT id||?1,version,
    json_set(data,'$.externalId',external||?1,'$.nodeId',node||?1),deleted,source,state,node||?1,external||?1
    FROM baseline.sessions ORDER BY id`);
  const meta = db.prepare(`INSERT INTO meta SELECT id||?1,version,data,deleted FROM baseline.meta
    WHERE id >= 'reply:' AND id < 'reply;'`);
  const source = db.prepare('SELECT MAX(seq) AS seq FROM baseline.changes').get().seq;
  for (let n = 0; n < 10; n++) {
    db.exec('BEGIN');
    const suffix = `:scale:${n}`;
    for (const stmt of [node, edge]) stmt.run(suffix, +(n < 2));
    for (const stmt of [msg, sessions]) stmt.run(suffix);
    if (n === 0) meta.run('');
    // Historical fixture entries occupy indexes but are outside the fresh stream's cursor range.
    history.run(n * source, source);
    db.exec('COMMIT');
    if (n === 0 || n === 4 || n === 9) console.log(JSON.stringify({ phase: 'scale_progress', replicas: n + 1 }));
  }
  console.log(JSON.stringify({ phase: 'scale_counts', ...Object.fromEntries(['nodes','edges','messages','changes','sessions'].map(name => [name, db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n])) }));
} finally { db.close(); }
const runner = spawn(process.execPath, [join(root, 'bench-stage1.mjs'), destination, external], { windowsHide: true, stdio: 'inherit' });
const [exitCode] = await once(runner, 'exit');
if (exitCode !== 0) throw new Error('Scale benchmark did not complete');
const { cpuSeconds } = await takeSnapshot(destination, join(dir, 'snapshots'));
console.log(JSON.stringify({ phase: 'scale_snapshot', cpuSeconds, databaseBytes: statSync(destination).size }));
} finally {
  removeFixture(dir, root, '.runtime-rehearsal-');
  removeFixture(external, 'E:/', 'sg-core-journal-rehearsal-');
}
