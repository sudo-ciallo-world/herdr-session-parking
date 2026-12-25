import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeSnapshot } from './snapshots.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const [originalDb, originalJournal, mode] = process.argv.slice(2);
if (!originalDb || !originalJournal ||
    !resolve(originalDb).startsWith(join(root, '.runtime-rehearsal-')) ||
    !/^E:[\\/]sg-core-journal-rehearsal-[a-z\d]+$/i.test(resolve(originalJournal))) {
  throw Error('Supply the retained isolated database and its E: rehearsal journal');
}
const dir = mkdtempSync(join(root, '.runtime-rehearsal-'));
const external = mkdtempSync('E:/sg-core-journal-rehearsal-');
const db = join(dir, 'sg.sqlite3');
function removeFixture(path, parent, prefix) {
  const absolute = realpathSync(path), expected = join(realpathSync(parent), basename(path));
  if (absolute.toLowerCase() !== expected.toLowerCase() || !basename(absolute).startsWith(prefix) || lstatSync(path).isSymbolicLink()) {
    throw Error('Refusing to remove a path outside the rehearsal directory');
  }
  rmSync(absolute, { recursive: true });
}
try {
  copyFileSync(originalDb, db);
  for (const entry of readdirSync(originalJournal, { withFileTypes: true })) {
    if (entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)) {
      copyFileSync(join(originalJournal, entry.name), join(external, entry.name));
    }
  }
  const runner = spawn(process.execPath, [join(root, 'bench-stage1.mjs'), db, external, ...(mode?.startsWith('segments') ? [mode] : [])],
    { windowsHide: true, stdio: 'inherit' });
  const [code] = await once(runner, 'exit');
  if (code !== 0) throw Error('Current-size benchmark failed');
  if (!mode?.startsWith('segments')) {
    const { cpuSeconds } = await takeSnapshot(db, join(dir, 'snapshots'));
    console.log(JSON.stringify({ phase: 'current_snapshot', cpuSeconds }));
  }
} finally {
  removeFixture(dir, root, '.runtime-rehearsal-');
  removeFixture(external, 'E:/', 'sg-core-journal-rehearsal-');
}
