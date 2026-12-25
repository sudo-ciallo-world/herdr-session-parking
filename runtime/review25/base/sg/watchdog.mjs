import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digestOf } from './migration.mjs';
import { DAY } from './store.mjs';

export const SIZE_LIMIT = 1024 ** 3;
export const coldPath = (dir, id) => join(dir, digestOf(id) + '.json');
export const coldKey = id => 'cold-card:' + id;

export function readCold(store, directory, id) {
  if (!directory) return null;
  const entry = store.row('meta', coldKey(id))?.data;
  const tombstone = store.row('nodes', id);
  if (!entry || !tombstone || tombstone.data || tombstone.version !== entry.version) return null;
  const body = readFileSync(coldPath(directory, id), 'utf8');
  if (digestOf(body) !== entry.digest) throw new Error('Cold card checksum mismatch');
  const card = JSON.parse(body);
  if (card.id !== id || card.data?.status !== 'completed') throw new Error('Invalid cold card');
  return { version: tombstone.version, data: card.data, archived: true };
}

export function archiveBatch(store, directory, { limit = SIZE_LIMIT, batch = 32,
  now = store.clock(), notify = () => {} } = {}) {
  if (statSync(store.path).size <= limit) return { overLimit: false, archived: 0 };
  const cards = store.readRows(`SELECT id,version,data FROM nodes INDEXED BY nodes_cold WHERE deleted=0 AND status='completed'
    AND json_type(data,'$.acceptedAt')='integer' AND json_extract(data,'$.acceptedAt')<=?
    ORDER BY json_extract(data,'$.acceptedAt'),id LIMIT ?`, now - 30 * DAY, batch);
  if (!cards.length) return { overLimit: true, archived: 0 };
  mkdirSync(directory, { recursive: true });
  const ops = [];
  for (const card of cards) {
    const body = JSON.stringify(card), file = coldPath(directory, card.id);
    writeFileSync(file + '.part', body, { flush: true, mode: 0o600 });
    if (readFileSync(file + '.part', 'utf8') !== body) throw new Error('Cold archive verification failed');
    renameSync(file + '.part', file);
    const key = coldKey(card.id), before = store.row('meta', key);
    const { title, summary, nodeStatus, parentId, updatedAt } = card.data;
    ops.push({ entity: 'meta', id: key, expectedVersion: before?.version ?? 0, data: {
      id: card.id, title, summary, nodeStatus, parentId, updatedAt, status: 'completed',
      version: card.version + 1, digest: digestOf(body),
    } }, { entity: 'nodes', id: card.id, expectedVersion: card.version, data: null });
  }
  const { results } = store.apply(ops);
  const archived = results.filter(x => x.entity === 'nodes' && x.ok).length;
  if (archived) {
    store.db.exec('PRAGMA incremental_vacuum(32)');
    notify({ archived, at: now });
  }
  return { overLimit: true, archived };
}

export function scheduleWatchdog(store, directory, onError, options = {}) {
  let seen = null, eligibleAt = Infinity, more = true;
  const tick = () => {
    try {
      if (options.canRun && !options.canRun()) return;
      const now = Date.now(), seq = store.now().seq;
      if (seq === seen && !more && now < eligibleAt) return;
      const result = archiveBatch(store, directory, { ...options, now });
      seen = store.now().seq;
      more = result.overLimit && result.archived > 0;
      eligibleAt = result.overLimit && !more ? now + DAY : Infinity;
    } catch (error) { onError(error); }
  };
  // Every 60s; one indexed clock read below the size limit, < 5 ms.
  // Above the limit, copy at most 32 cards per run, target < 250 ms excluding disk flush latency.
  const timer = setInterval(tick, 60_000); timer.unref();
  return () => clearInterval(timer);
}
