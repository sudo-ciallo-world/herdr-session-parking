import { backup, DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';

const namePattern = /^(hour|day)-(\d{13})-(\d+)\.sqlite3$/;
const worker = fileURLToPath(import.meta.url);
export function listSnapshots(directory) {
  try {
    return readdirSync(directory).flatMap(file => {
      const m = file.match(namePattern);
      return m ? [{ path: join(directory, file), kind: m[1], at: +m[2], seq: +m[3] }] : [];
    }).sort((a, b) => b.seq - a.seq || b.at - a.at);
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function takeSnapshot(source, directory, { timeout = 15 * 60_000 } = {}) {
  mkdirSync(directory, { recursive: true });
  const tmp = join(directory, randomUUID() + '.tmp');
  try {
    const cpuSeconds = await new Promise((done, fail) => {
      const cp = spawn(process.execPath, [worker, '--backup', source, tmp], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout });
      let measurement = '';
      cp.stdout.setEncoding('utf8').on('data', part => { measurement += part; });
      cp.once('error', fail);
      cp.once('close', code => code === 0 && /^\d+(\.\d+)?\s*$/.test(measurement)
        ? done(Number(measurement)) : fail(new Error(`Snapshot worker exit ${code}`)));
    });
    const db = new DatabaseSync(tmp, { readOnly: true });
    let stamp;
    try { stamp = db.prepare('SELECT seq,at FROM clock').get(); }
    finally { db.close(); }
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    const suffix = `${String(stamp.at).padStart(13, '0')}-${stamp.seq}.sqlite3`;
    const path = join(directory, 'day-' + suffix);
    renameSync(tmp, path);
    for (const item of listSnapshots(directory).filter(s => s.kind === 'day').slice(14)) unlinkSync(item.path);
    return { ...stamp, path, cpuSeconds };
  } finally {
    for (const path of [tmp, tmp + '-wal', tmp + '-shm', tmp + '-journal']) {
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function scheduleSnapshots(store, directory, onError, { idleMs = async () => 0, now = Date.now, canRun = () => true } = {}) {
  const date = time => new Date(time).toDateString();
  let last = listSnapshots(directory).find(x => x.kind === 'day');
  let lastDay = last && date(statSync(last.path).mtimeMs);
  let running = null;
  const tick = () => {
    if (!canRun()) return;
    const { seq } = store.now(), time = now();
    if (!seq || seq === last?.seq || running || lastDay === date(time)) return;
    running = Promise.resolve().then(async () => {
      const cutoff = new Date(time);
      cutoff.setHours(4, 0, 0, 0);
      // Catch the 04:00 obligation after downtime only for changes already pending then.
      const pending = store.db.prepare('SELECT at FROM changes WHERE seq>? ORDER BY seq LIMIT 1').get(last?.seq ?? 0)?.at;
      if (!(time >= +cutoff && pending != null && pending <= +cutoff) && await idleMs() < 30 * 60_000) return;
      last = await takeSnapshot(store.path, directory);
      lastDay = date(time);
    }).catch(onError).finally(() => { running = null; });
  };
  // Every 60s: one clock row (< 5 ms); only a changed, eligible database starts a worker (15 min cap).
  const timer = setInterval(tick, 60_000); timer.unref();
  tick();
  return () => clearInterval(timer);
}

if (process.argv[1] && resolve(process.argv[1]) === worker && process.argv[2] === '--backup') {
  const cpuStart = process.cpuUsage();
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  const db = new DatabaseSync(process.argv[3], { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    // Pin the WAL snapshot so ongoing writes do not restart the copy.
    db.prepare('SELECT seq FROM clock').get();
    // node:sqlite yields between backup steps. Copy 512 pages, then give
    // other I/O a short turn before the next step in this dedicated worker.
    const pause = new Int32Array(new SharedArrayBuffer(4));
    await backup(db, process.argv[4], { rate: 512, progress: () => Atomics.wait(pause, 0, 0, 2) });
    const copy = new DatabaseSync(process.argv[4]);
    try { copy.exec("PRAGMA journal_mode=DELETE"); } finally { copy.close(); }
  }
  finally { db.close(); }
  const { user, system } = process.cpuUsage(cpuStart);
  console.log((user + system) / 1_000_000);
}
