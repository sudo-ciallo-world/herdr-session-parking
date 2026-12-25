import { readFileSync } from 'node:fs';
import { setPriority, constants } from 'node:os';
import { Store } from './store.mjs';
import { Journal } from './journal.mjs';
import { importBytes } from './migration.mjs';

const [database, journal, stage, legacy, directory] = process.argv.slice(2);
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const store = new Store(database, { journal: new Journal(journal) });
try {
  await importBytes(store, readFileSync(stage), { legacy, directory });
} finally { store.close(); }
