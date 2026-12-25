import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [keep, keepJournal, mode] = process.argv.slice(2);
if (!keep || !keepJournal || !['--preview', '--clean'].includes(mode)) {
  throw new Error('Usage: node clean-rehearsals.mjs KEEP_DIRECTORY KEEP_JOURNAL --preview|--clean');
}
const root = realpathSync(dirname(fileURLToPath(import.meta.url)));
let total = 0, removed = 0;
function bytes(path) {
  return readdirSync(path, { withFileTypes: true }).reduce((sum, file) => {
    const child = join(path, file.name), stats = lstatSync(child);
    if (stats.isSymbolicLink()) return sum;
    return sum + (stats.isDirectory() ? bytes(child) : stats.size);
  }, 0);
}
for (const [parent, pattern, keepPath] of [
  [root, /^\.runtime-rehearsal-[a-z0-9]{6}$/i, keep],
  [realpathSync('E:/'), /^sg-core-journal-rehearsal-[a-z0-9]{6}$/i, keepJournal],
]) {
  const dirs = readdirSync(parent, { withFileTypes: true }).filter(file => file.isDirectory() && pattern.test(file.name));
  const retained = realpathSync(resolve(keepPath)).toLowerCase();
  if (!dirs.some(file => join(parent, file.name).toLowerCase() === retained)) throw new Error('Retained rehearsal path does not match its root');
  for (const file of dirs) {
    const expected = join(parent, file.name), target = realpathSync(expected);
    if (target.toLowerCase() !== expected.toLowerCase()) throw new Error('Rehearsal directory moved outside expected root');
    if (target.toLowerCase() === retained) continue;
    const size = bytes(target);
    if (mode === '--clean') rmSync(target, { recursive: true });
    total += size;
    removed++;
    console.log(JSON.stringify({ target, bytes: size }));
  }
}
console.log(JSON.stringify({ mode, directories: removed, bytes: total }));
