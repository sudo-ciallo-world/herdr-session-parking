import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digestOf } from './migration.mjs';
import { taskContext } from './task-context.mjs';

const empty = { legacy: [-1, ''], captured: [0, -1, ''] };
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareKeys = (a, b) => compare(a[0], b[0]) || compare(a[1], b[1]) || compare(a[2], b[2]);
const capturedAt = "coalesce(json_extract(data,'$.capturedAt'),0)";
const messageText = data => String(data.text ?? data.source?.text ?? '').trim();
const messageRole = data => data.role ?? data.source?.role;
const cacheHeartbeat = data => messageRole(data) === 'user' &&
  /^<task-notification>\s*<summary>cachebeat heartbeat<\/summary>\s*<\/task-notification>\s*<system-reminder>\s*\[cachebeat\] idle heartbeat to keep the prompt cache warm\./u.test(messageText(data)) &&
  /Reply with exactly \. and nothing else; no tools\.\s*<\/system-reminder>$/u.test(messageText(data));

export async function readQuickBaseline(store, directory, legacy) {
  const entry = store.db.prepare('SELECT digest FROM imports LIMIT 1').get();
  if (!entry) return new Map();
  const bytes = readFileSync(join(directory, `${entry.digest}.json`));
  if (digestOf(bytes) !== entry.digest) throw Error('Quick cursor import backup hash mismatch');
  const { signatureMatches } = await import(pathToFileURL(join(legacy, 'evidence-summary.js')).href);
  return quickBaseline(JSON.parse(bytes), signatureMatches);
}

export function quickBaseline(dump, signatureMatches) {
  const result = new Map();
  for (const [key, evidence] of Object.entries(dump)) {
    if (!key.startsWith('ctg:evidence:')) continue;
    const source = key.slice('ctg:evidence:'.length);
    const entries = evidence?.messages ?? (Array.isArray(evidence) ? evidence : []);
    const signatures = evidence?.semantic?.processedSignatures ?? {};
    const partial = evidence?.semantic?.chunkProgress ?? {};
    const marked = Object.keys(signatures).length > 0 || Object.keys(partial).length > 0;
    const used = new Set(), done = new Set(), ordered = [];
    for (const [position, message] of (Array.isArray(entries) ? entries.entries() : Object.entries(entries))) {
      const id = message?.id ?? message?.messageId ?? String(position);
      let rowId = JSON.stringify([source, id]);
      if (used.has(rowId)) rowId = JSON.stringify([source, id, position]);
      used.add(rowId);
      ordered.push([Number(position) || used.size - 1, rowId]);
      if (!marked || (Object.hasOwn(signatures, id) && signatureMatches(signatures[id], message))) done.add(rowId);
    }
    ordered.sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
    let legacy = empty.legacy;
    for (const key of ordered) {
      if (!done.delete(key[1])) break;
      legacy = key;
    }
    result.set(source, { legacy, done });
  }
  return result;
}

function initial(source, last, baseline) {
  const saved = last?.through?.[source];
  if (saved && typeof saved === 'object') return saved;
  if (Number.isFinite(saved)) return { ...empty, legacy: [saved, '\u{10ffff}'], previous: [last.at ?? 0, saved] };
  return { ...empty, legacy: baseline.get(source)?.legacy ?? empty.legacy };
}

export function migrateQuickCursors(store, baseline) {
  const ops = [];
  for (const { id } of store.taskList().tasks) {
    const key = 'merged:' + id;
    if (store.row('meta', key)?.data) continue;
    const context = taskContext(store, id, {}, 160, 0, true);
    ops.push({ entity: 'meta', id: key, expectedVersion: store.row('meta', key)?.version ?? 0,
      data: { through: Object.fromEntries(context.sources.map(source => [source, initial(source, null, baseline)])) } });
  }
  if (ops.length) store.apply(ops);
  return ops.length;
}

export function quickContext(store, id, last, baseline, limit = 250) {
  const ctx = taskContext(store, id, {}, 160, 0, true);
  if (!ctx) return null;
  const through = Object.fromEntries(Object.entries(last?.through ?? {}));
  const candidates = [];
  const legacyRead = store.db.prepare(`SELECT id,version,data,position,0 AS captured
    FROM messages WHERE source=? AND deleted=0 AND ${capturedAt}=0
    AND (position,id)>(?,?) ORDER BY position,id LIMIT ?`);
  const capturedRead = store.db.prepare(`SELECT id,version,data,position,${capturedAt} AS captured
    FROM messages WHERE source=? AND deleted=0 AND ${capturedAt}>0
    AND (${capturedAt},position,id)>(?,?,?)
    AND NOT (${capturedAt}<=? AND position<=?)
    ORDER BY ${capturedAt},position,id LIMIT ?`);
  for (const source of ctx.sources) {
    const cursor = initial(source, last, baseline);
    through[source] = cursor;
    const already = baseline.get(source)?.done;
    let key = cursor.legacy, count = 0;
    // Imported matches beyond the first gap remain excluded without moving past the gap.
    if (!cursor.captured[0]) while (count <= limit) {
      const page = legacyRead.all(source, ...key, limit + 1 - count);
      if (!page.length) break;
      for (const entry of page) {
        key = [entry.position, entry.id];
        if (entry.version === 1 && already?.has(entry.id)) continue;
        candidates.push({ ...entry, source, cursorKey: [0, ...key] });
        count++;
      }
    }
    if (count <= limit) {
      for (const entry of capturedRead.all(source, ...cursor.captured, ...(cursor.previous ?? [0, -1]), limit + 1 - count))
        candidates.push({ ...entry, source, cursorKey: [entry.captured, entry.position, entry.id] });
    }
  }
  candidates.sort((a, b) => compareKeys(a.cursorKey, b.cursorKey));
  const entries = candidates.slice(0, limit).map(({ data, ...entry }) => ({ ...entry, data: JSON.parse(data) }));
  // Cache warming writes a fresh user/assistant pair every ~50 minutes. Its new IDs and
  // timestamps are not new task evidence. Keep the originals; only consume their quick cursors.
  const previous = store.db.prepare(`SELECT data FROM messages WHERE deleted=0 AND source=?
    AND (position,id)<(?,?) ORDER BY position DESC,id DESC LIMIT 1`);
  const ignored = [], messages = [];
  for (const entry of entries) {
    let skip = false;
    if (entry.source.startsWith('herdr:')) {
      skip = cacheHeartbeat(entry.data);
      if (!skip && messageRole(entry.data) === 'assistant' && messageText(entry.data) === '.') {
        const prior = previous.get(entry.source, entry.position, entry.id);
        skip = !!prior && cacheHeartbeat(JSON.parse(prior.data));
      }
    }
    (skip ? ignored : messages).push(entry);
  }
  return { ...ctx, through, more: candidates.length > limit,
    messages, ignored };
}

export function quickThrough(context, messages) {
  const through = { ...context.through };
  const selected = new Set(messages.map(m => m.id)), barriers = new Map();
  for (const entry of context.messages) if (!selected.has(entry.id) && !barriers.has(entry.source))
    barriers.set(entry.source, entry.cursorKey);
  const ignored = (context.ignored ?? []).filter(entry => !barriers.has(entry.source) ||
    compareKeys(entry.cursorKey, barriers.get(entry.source)) < 0);
  for (const { source, cursorKey: key } of [...messages, ...ignored].sort((a, b) => compareKeys(a.cursorKey, b.cursorKey))) {
    if (key[0]) through[source] = { ...through[source], captured: key };
    else through[source] = { ...through[source], legacy: key.slice(1) };
  }
  return through;
}
