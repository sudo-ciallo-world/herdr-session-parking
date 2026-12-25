import { constants, copyFileSync, createReadStream, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Store } from './store.mjs';
import { journalName, Journal } from './journal.mjs';
import { listSnapshots } from './snapshots.mjs';

export async function restore({ directory, journalDirectory, target, at }) {
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('An explicit valid target time is required');
  const snapshot = listSnapshots(directory).find(item => item.at <= at);
  mkdirSync(dirname(target), { recursive: true });
  if (snapshot) copyFileSync(snapshot.path, target, constants.COPYFILE_EXCL);
  else {
    const { closeSync, openSync } = await import('node:fs');
    closeSync(openSync(target, 'wx'));
  }
  const store = new Store(target);
  let transaction = [], current = store.now(), seq = current.seq;
  const start = current.at;
  try {
    const firstSeq = snapshot?.seq ?? 0;
    if (seq !== firstSeq || start !== (snapshot?.at ?? 0)) throw new Error('Snapshot filename does not match its contents');
    const journal = new Journal(journalDirectory);
    replay: for (const name of journal.files().filter(name => name >= journalName(start) && name <= journalName(at))) {
      const input = createReadStream(join(journalDirectory, name));
      try {
        for await (const line of createInterface({ input, crlfDelay: Infinity })) {
          let row;
          try { row = JSON.parse(line); } catch { throw new Error('Incomplete journal; restore output must not be used'); }
          if (row.seq <= firstSeq) continue;
          if (row.at > at) break replay;
          if (row.seq !== ++seq || journalName(row.at) !== name || row.at <= current.at ||
              (transaction.length && (row.tx !== transaction[0].tx || row.at !== transaction[0].at))) {
            throw new Error('Journal gap or incomplete transaction; restore output must not be used');
          }
          transaction.push(row);
          if (!row.end) continue;
          store.replay(transaction);
          transaction = [];
          current = store.now();
        }
      } finally { input.destroy(); }
    }
    if (transaction.length) throw new Error('Journal ends inside a transaction; restore output must not be used');
    if (store.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('SQLite integrity check failed');
    return { seq: current.seq, at: current.at, snapshot: firstSeq };
  } finally { store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, journalDirectory, target, timestamp] = process.argv.slice(2);
  if (!directory || !journalDirectory || !target || !timestamp) throw new Error('Usage: node restore.mjs SNAPSHOTS JOURNAL NEW_DB TIME_WITH_OFFSET');
  console.log(JSON.stringify(await restore({ directory, journalDirectory, target, at: Date.parse(timestamp) })));
}
