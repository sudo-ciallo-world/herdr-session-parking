import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeCard, completeCard, conclusionOrStep, deletedCard, inboxEvidence,
  protectedFromAutoAcceptance, reparentCard, wholeBranch } from '../acceptance.mjs';
import { takeSnapshot } from '../snapshots.mjs';

export function inventory(db) {
  const all = new Map(db.prepare('SELECT id,version,data FROM nodes WHERE deleted=0').all()
    .map(row => [row.id, { ...row, data: JSON.parse(row.data) }]));
  const items = new Map();
  const get = db.prepare('SELECT data FROM meta WHERE id=? AND deleted=0');
  for (const item of JSON.parse(get.get('ctg:inbox:v1')?.data ?? '{}').value?.items ?? []) items.set(item.id, item);
  for (const { data } of db.prepare(`SELECT data FROM meta WHERE deleted=0 AND id>='inbox:' AND id<'inbox;'`).iterate()) {
    const item = JSON.parse(data);
    if (item.removed) items.delete(item.id);
    else items.set(item.id, item);
  }
  const visible = [...all.values()].filter(row => activeCard(row.data));
  const orphans = visible.filter(({ data }) => data.parentId && !activeCard(all.get(data.parentId)?.data));
  const inbox = [], missing = [], protectedCards = [];
  for (const { id, data } of visible) {
    const evidence = inboxEvidence(data, JSON.parse(get.get(`refs:${id}`)?.data ?? '{}').refs);
    if (!evidence.inbox.size) continue;
    if ([...evidence.inbox].some(key => !items.has(key))) missing.push(id);
    else if ([...evidence.inbox].every(key => items.get(key).completion)) {
      inbox.push(id);
      if (evidence.external) protectedCards.push(id);
    }
  }
  return { all, items, visible, orphans, inbox, missing, protectedCards,
    roots: visible.filter(({ data }) => !data.parentId || !activeCard(all.get(data.parentId)?.data)).length };
}

export function planBackfill(db, at = Date.now()) {
  const before = inventory(db), { all, orphans, items } = before;
  const getDeleted = db.prepare('SELECT 1 FROM nodes WHERE id=? AND deleted=1');
  const read = id => all.get(id)?.data;
  const ops = orphans.filter(({ data }) => !protectedFromAutoAcceptance(data)).map(({ id, version, data }) => {
    const parent = read(data.parentId);
    const ancestors = [], seen = new Set([id]);
    for (let p = data.parentId; p && !seen.has(p); p = read(p)?.parentId) {
      seen.add(p); ancestors.push(p);
    }
    const open = ancestors.find(p => activeCard(read(p))) ?? null;
    const closedParent = ancestors.find(p => read(p)?.status === 'completed');
    const deleted = deletedCard(parent) || !!getDeleted.get(data.parentId);
    const complete = !deleted && (wholeBranch(read(closedParent)) || wholeBranch(data) ||
      (data.type === 'Question' && conclusionOrStep(parent) && !open) || (parent?.status === 'completed' && !open));
    const reason = deleted ? 'deleted-parent' : complete ? 'closed-branch' : !open ? 'no-open-ancestor' : 'hidden-parent';
    return { reason, from: data.parentId, op: { entity: 'nodes', id, expectedVersion: version,
      data: complete ? completeCard(data, at) : reparentCard(data, open) } };
  });
  return { before, moves: ops, ops: ops.map(item => item.op),
    completedInboxIds: [...items.values()].filter(item => item.completion).map(item => item.id) };
}

export function reportBackfill(before, after, moves, groupId, snapshot) {
  const reasons = new Map(moves.map(item => [item.op.id, item.reason]));
  const describe = (id, kind) => {
    const old = before.all.get(id).data, next = after.all.get(id)?.data;
    const result = next?.status === 'completed' ? '验收' : old.parentId !== next?.parentId ? '改挂' : '保留';
    return { id, type: old.type, result, parentBefore: old.parentId ?? null,
      parentAfter: next?.parentId ?? null, ...(kind === 'orphan' && { reason: reasons.get(id) }) };
  };
  return { groupId, snapshot,
    before: { visible: before.visible.length, roots: before.roots, orphans: before.orphans.length, inbox: before.inbox.length },
    after: { visible: after.visible.length, roots: after.roots, orphans: after.orphans.length, inbox: after.inbox.length },
    orphans: before.orphans.map(row => describe(row.id, 'orphan')),
    inbox: before.inbox.map(id => describe(id, 'inbox')),
    missingInbox: before.missing.map(id => describe(id, 'missing')) };
}

function planLegacyCycles(db, baseline) {
  const parents = new Map([
    ['question_top3_mutation_types_selection', 'nextaction_select_top3_mutation_events'],
    ['conclusion_stop_full_tests_for_diagnostics', 'nextaction_reload_9222_clean_and_observe'],
  ]);
  const node = db.prepare('SELECT version,data FROM nodes WHERE deleted=0 AND id=?');
  const oldNode = baseline.prepare('SELECT data FROM nodes WHERE deleted=0 AND id=?');
  const edges = db.prepare(`SELECT id,version FROM edges WHERE deleted=0 AND source=? AND target=?
    AND json_extract(data,'$.type')='parent_of'`);
  const ops = [], moves = [];
  for (const [id, reverse] of parents) {
    if (JSON.parse(oldNode.get(id)?.data ?? 'null')?.parentId !== reverse ||
        JSON.parse(oldNode.get(reverse)?.data ?? 'null')?.parentId !== id)
      throw new Error('Snapshot does not contain the legacy cycle');
    const row = node.get(id), peer = node.get(reverse);
    const data = JSON.parse(row?.data ?? 'null'), child = JSON.parse(peer?.data ?? 'null');
    if (data && data.parentId == null && child?.parentId === id) continue;
    if (!activeCard(data) || !activeCard(child) || data.parentId !== reverse || child.parentId !== id ||
        Object.hasOwn(data.user ?? {}, 'parentId') || data.user?.lockedFields?.parentId)
      throw new Error('Legacy cycle changed; refusing to overwrite it');
    ops.push({ entity: 'nodes', id, expectedVersion: row.version,
      data: { ...data, parentId: null, auto: { ...data.auto, parentId: null } } });
    for (const link of edges.all(reverse, id))
      ops.push({ entity: 'edges', id: link.id, expectedVersion: link.version, data: null });
    moves.push({ id, parentBefore: reverse, parentAfter: null, reason: 'legacy-cycle' });
  }
  return { ops, moves, completedInboxIds: [] };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const path = join(root, '.runtime', 'sg.sqlite3');
  const directory = join(root, '.runtime', 'fu4');
  const live = process.argv.includes('--apply');
  const cycles = process.argv.includes('--cycles');
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  if (!live) {
    try {
      const plan = planBackfill(db);
      console.log(JSON.stringify({ visible: plan.before.visible.length, roots: plan.before.roots,
        orphans: plan.moves.length, inboxCards: plan.before.inbox.length, missingInbox: plan.before.missing.length,
        protected: plan.before.protectedCards.length, completedInbox: plan.completedInboxIds.length }));
    } finally { db.close(); }
  } else {
    const token = process.env.SG_FU4_LOCAL_TOKEN;
    delete process.env.SG_FU4_LOCAL_TOKEN;
    if (!token) throw new Error('Core local pairing unavailable');
    mkdirSync(directory, { recursive: true });
    const snapshot = cycles ? JSON.parse(readFileSync(join(directory, 'backfill-result.json'), 'utf8')).snapshot
      : await takeSnapshot(path, directory);
    const baseline = cycles ? new DatabaseSync(snapshot.path, { readOnly: true }) : null;
    const groupId = 'fu4:' + randomUUID();
    let plan;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        db.exec('BEGIN');
        let seq;
        try {
          seq = db.prepare('SELECT seq FROM clock WHERE singleton=1').get().seq;
          plan = cycles ? planLegacyCycles(db, baseline) : planBackfill(db);
        } finally { db.exec('COMMIT'); }
        const response = await fetch('http://127.0.0.1:8789/operation', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Graph-Token': token },
          body: JSON.stringify({ id: groupId, groupId, expectedSeq: seq, atomic: true, ops: plan.ops,
            completedInboxIds: plan.completedInboxIds }), signal: AbortSignal.timeout(10_000) });
        if (response.status === 409 && attempt < 7) continue;
        if (!response.ok) throw new Error(`Backfill HTTP ${response.status}`);
        break;
      }
      const report = cycles ? { groupId, snapshot, moves: plan.moves }
        : reportBackfill(plan.before, inventory(db), plan.moves, groupId, snapshot);
      const file = join(directory, cycles ? 'cycle-repair.json' : 'backfill-result.json');
      writeFileSync(file, JSON.stringify(report, null, 2), { mode: 0o600 });
      console.log(JSON.stringify({ ...report, ...(!cycles && { orphans: report.orphans.length, inbox: report.inbox.length,
        missingInbox: report.missingInbox.length }), file }));
    } finally { baseline?.close(); db.close(); }
  }
}
