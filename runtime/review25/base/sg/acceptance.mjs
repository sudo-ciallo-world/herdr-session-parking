export const wholeBranch = node => ['Task', 'Project', 'Goal', 'Branch'].includes(node?.type);
export const conclusionOrStep = node => ['Conclusion', 'Decision', 'NextAction'].includes(node?.type);
export const deletedCard = node => !!node?.user?.deleted;
export const hiddenCard = node => deletedCard(node) || !!(node?.user?.mergedInto || node?.auto?.mergedInto ||
  node?.auto?.agentEmpty || node?.auto?.replaced || node?.user?.hidden);
export const activeCard = node => !!node && node.status !== 'completed' && node.visible !== false && !hiddenCard(node);

export function protectedFromAutoAcceptance(node) {
  const user = node?.user ?? {};
  return node?.status === 'waiting' || user.waiting === true || (node?.type === 'Task' &&
    (['user', 'user-draft', 'desktop'].includes(node.source?.createdBy) || node.id?.startsWith('manual:') ||
      ['status', 'waiting', 'frozen', 'accepted'].some(key => Object.hasOwn(user, key))));
}

const refKey = ref => JSON.stringify([ref?.conversationId ?? ref?.conversation_id ?? '',
  ref?.messageId ?? ref?.message_id ?? '']);
const list = value => Array.isArray(value) ? value : [];
export function inboxEvidence(node, split) {
  const exclude = new Set([node, node.user, node.auto].flatMap(owner =>
    [...list(owner?.excluded_refs), ...list(owner?.excludedRefs)].map(refKey)));
  const inbox = new Set();
  let external = !!(node.source?.conversationId && node.source.conversationId !== 'ctg-inbox');
  for (const ref of [...list(split ?? node.auto?.messageRefs), ...list(node.user?.messageRefs), ...list(node.messageRefs)]) {
    const source = ref?.conversationId ?? ref?.conversation_id, id = ref?.messageId ?? ref?.message_id;
    if (!source || !id || (exclude.size && exclude.has(refKey(ref)))) continue;
    if (source === 'ctg-inbox') inbox.add(id);
    else external = true;
  }
  if (typeof node.source?.inboxId === 'string' && node.source.inboxId) inbox.add(node.source.inboxId);
  return { inbox, external };
}

export function reparentCard(node, parentId) {
  return { ...node, parentId, user: { ...node.user, parentId } };
}

export function completeCard(node, at) {
  const desktop = node.source?.createdBy === 'desktop';
  return { ...node, status: 'completed', visible: false, updatedAt: at, acceptedAt: at,
    previousNodeStatus: node.nodeStatus, nodeStatus: desktop ? 'resolved' : node.nodeStatus,
    user: { ...node.user, ...(desktop && { status: 'resolved' }), accepted: true, acceptedAt: at } };
}

export function reopenCard(node, at, { automatic = false } = {}) {
  const { acceptanceGroup, acceptanceOwner, acceptanceWasVisible, ratingAcceptance, ...data } = node;
  const user = { ...data.user, accepted: false, acceptedAt: null };
  if (automatic && node.type === 'Task') {
    // A cascaded close did not start with a user acceptance override.
    delete user.accepted;
    delete user.acceptedAt;
  }
  delete user.manualCompletedAt;
  const nodeStatus = user.status === 'resolved' || data.nodeStatus === 'resolved'
    ? data.previousNodeStatus === 'resolved' ? 'normal' : data.previousNodeStatus ?? 'normal'
    : data.previousNodeStatus ?? data.nodeStatus;
  if (user.status === 'resolved') user.status = nodeStatus;
  return { ...data, user, nodeStatus, acceptedAt: null, updatedAt: at,
    status: user.waiting && !user.frozen ? 'waiting' : 'unfinished',
    visible: acceptanceWasVisible !== false && !hiddenCard(data) };
}

export class AcceptanceWrites {
  constructor(store) {
    this.store = store;
    const db = store.db;
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_acceptance_owner ON nodes(json_extract(data,'$.acceptanceOwner'))
      WHERE deleted=0 AND json_type(data,'$.acceptanceOwner')='text';
      CREATE INDEX IF NOT EXISTS nodes_acceptance_move ON nodes(json_extract(data,'$.acceptanceMove.group'))
      WHERE deleted=0 AND json_type(data,'$.acceptanceMove.group')='text';
      CREATE TABLE IF NOT EXISTS card_inbox_links (inbox TEXT NOT NULL, node TEXT NOT NULL,
        PRIMARY KEY(inbox,node)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS card_inbox_by_node ON card_inbox_links(node);
      CREATE TABLE IF NOT EXISTS derived_schema (key TEXT PRIMARY KEY) WITHOUT ROWID;`);
    this.descendants = db.prepare(`WITH RECURSIVE branch(id) AS (
      SELECT id FROM nodes WHERE deleted=0 AND parent=?
      UNION SELECT n.id FROM branch b JOIN nodes n ON n.parent=b.id AND n.deleted=0
    ) SELECT n.id,n.parent,n.data FROM branch b JOIN nodes n ON n.id=b.id WHERE n.id<>?`);
    this.bound = db.prepare(`SELECT 1 FROM sessions WHERE node=? AND deleted=0 LIMIT 1`);
    this.linked = db.prepare('SELECT node FROM card_inbox_links WHERE inbox=?');
    this.drop = db.prepare('DELETE FROM card_inbox_links WHERE node=?');
    this.add = db.prepare('INSERT OR IGNORE INTO card_inbox_links VALUES (?,?)');
    this.linkedNode = db.prepare('SELECT 1 FROM card_inbox_links WHERE node=? LIMIT 1');
    this.refNode = db.prepare("SELECT 1 FROM meta WHERE id=? AND deleted=0 AND instr(data,'ctg-inbox')>0");
    this.aggregate = db.prepare("SELECT version FROM meta WHERE id='ctg:inbox:v1' AND deleted=0");
    this.owned = db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND json_type(data,'$.acceptanceOwner')='text'
      AND json_extract(data,'$.acceptanceOwner')=?`);
    this.moved = db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND json_type(data,'$.acceptanceMove.group')='text'
      AND json_extract(data,'$.acceptanceMove.group')=?`);
    if (!db.prepare("SELECT 1 FROM derived_schema WHERE key='inbox-links-v1'").get()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Seed from only the rows that could have inbox evidence; normal writes maintain these links.
        for (const { id } of db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND instr(data,'ctg-inbox')>0
          OR deleted=0 AND json_type(data,'$.source.inboxId')='text'
          UNION SELECT substr(id,6) FROM meta WHERE deleted=0 AND id>='refs:' AND id<'refs;' AND instr(data,'ctg-inbox')>0`).iterate())
          this.index(id);
        db.exec("INSERT INTO derived_schema VALUES ('inbox-links-v1'); COMMIT");
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  evidence(id, node) {
    const evidence = inboxEvidence(node, this.store.row('meta', `refs:${id}`)?.data?.refs);
    if (evidence.inbox.size && this.bound.get(id)) evidence.external = true;
    return evidence;
  }
  index(id) {
    const node = this.store.row('nodes', id)?.data;
    this.drop.run(id);
    if (!node || node.status === 'completed' || hiddenCard(node)) return;
    for (const inbox of this.evidence(id, node).inbox) this.add.run(inbox, id);
  }
  legacyCompleted(id) {
    const version = this.aggregate.get()?.version;
    if (this.legacy?.version !== version || !this.legacy) {
      this.legacy = { version, ids: new Set(list(this.store.row('meta', 'ctg:inbox:v1')?.data?.value?.items)
        .filter(item => item?.completion && !item.removed).map(item => item.id)) };
    }
    return this.legacy.ids.has(id);
  }
  reindex(rows) {
    const ids = new Set();
    for (const change of rows) {
      if (change.entity === 'nodes' &&
          /ctg-inbox|"inboxId"/.test(`${change.before_json}${change.after_json}`)) ids.add(change.id);
      if (change.entity === 'meta' && change.id.startsWith('refs:')) ids.add(change.id.slice(5));
      if (change.entity === 'meta' && change.id === 'ctg:inbox:v1') this.legacy = null;
    }
    // Nodes whose only evidence is in refs:<id> still need updates on node changes.
    for (const change of rows) if (change.entity === 'nodes' && !ids.has(change.id) &&
        (this.linkedNode.get(change.id) || this.refNode.get(`refs:${change.id}`))) ids.add(change.id);
    for (const id of ids) this.index(id);
  }
  nearest(parentId, except) {
    const seen = new Set([except]);
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const node = this.store.row('nodes', parentId)?.data;
      if (activeCard(node)) return parentId;
      parentId = node?.parentId;
    }
    return null;
  }
  branch(id, root, completed) {
    const out = [], seen = new Set([id]), queue = [[id, root]];
    const force = wholeBranch(root);
    const children = new Map();
    for (const entry of this.descendants.all(id, id)) {
      if (!children.has(entry.parent)) children.set(entry.parent, []);
      children.get(entry.parent).push(entry);
    }
    for (const [parentId, parent] of queue) {
      for (const { id: child, data } of children.get(parentId) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        const node = JSON.parse(data);
        // A previously accepted child keeps its own completion and undo ownership.
        const closesNow = node.status !== 'completed' || completed.has(child);
        if (closesNow && protectedFromAutoAcceptance(completed.get(child) ?? node)) {
          // Keep the entire branch alive and reachable after the parent disappears.
          if (!completed.has(child) && activeCard(node)) out.push({ id: child, node, escape: true });
          continue;
        }
        if (!force && conclusionOrStep(parent) && node.type === 'Question' && activeCard(node)) {
          out.push({ id: child, node, escape: true }); // Its descendants stay with it.
          continue;
        }
        if (closesNow && !hiddenCard(node)) out.push({ id: child, node });
        queue.push([child, node]);
      }
    }
    return out;
  }
  apply(rows, save, { at, tx, allowPhone = true, seededInbox = [] }) {
    const end = rows.length, completed = new Map(), reopened = new Map();
    const inboxEvents = new Set(seededInbox);
    for (let i = 0; i < end; i++) {
      const change = rows[i];
      if (change.entity === 'nodes') {
        const before = JSON.parse(change.before_json)?.data, after = JSON.parse(change.after_json).data;
        if (after?.status === 'completed' && before?.status !== 'completed' && !hiddenCard(after))
          completed.set(change.id, before);
        if (after && after.status !== 'completed' && before?.status === 'completed') reopened.set(change.id, before);
      } else if (allowPhone && change.entity === 'meta' && change.id.startsWith('inbox:')) {
        const before = JSON.parse(change.before_json)?.data, after = JSON.parse(change.after_json).data;
        if (after?.completion && !after.removed && !before?.completion) inboxEvents.add(change.id.slice(6));
      } else if (allowPhone && change.entity === 'meta' && change.id === 'ctg:inbox:v1') {
        const before = new Set(list(JSON.parse(change.before_json)?.data?.value?.items)
          .filter(item => item?.completion).map(item => item.id));
        for (const item of list(JSON.parse(change.after_json).data?.value?.items))
          if (item?.completion && !item.removed && !before.has(item.id)) inboxEvents.add(item.id);
      }
    }
    for (const [id, before] of reopened) {
      if (!before.acceptanceGroup) continue;
      const updates = [];
      for (const { id: child } of this.owned.all(before.acceptanceGroup)) {
        const node = this.store.row('nodes', child)?.data;
        if (node?.status === 'completed') updates.push([child, reopenCard(node, at, { automatic: true })]);
      }
      for (const { id: child } of this.moved.all(before.acceptanceGroup)) {
        const { acceptanceMove: move, ...node } = this.store.row('nodes', child).data;
        // A later manual move wins.
        if (node.parentId === move.to && activeCard(node)) updates.push([child, reparentCard(node, move.from)]);
      }
      save(updates);
    }
    const phone = new Set();
    if (inboxEvents.size) {
      const isComplete = id => {
        const split = this.store.row('meta', `inbox:${id}`)?.data;
        if (split) return !split.removed && !!split.completion;
        return this.legacyCompleted(id);
      };
      const ids = new Set();
      for (const id of inboxEvents) if (isComplete(id))
        for (const { node } of this.linked.all(id)) ids.add(node);
      for (const id of ids) {
        const row = this.store.row('nodes', id), node = row?.data;
        if (!node || node.status === 'completed' || hiddenCard(node) || protectedFromAutoAcceptance(node)) continue;
        const evidence = this.evidence(id, node);
        if (evidence.external || !evidence.inbox.size || ![...evidence.inbox].every(isComplete)) continue;
        // Do not indirectly close a card that still has an independent source.
        if (this.branch(id, node, completed).some(child => !child.escape &&
            (this.bound.get(child.id) || this.evidence(child.id, child.node).external))) continue;
        phone.add(id);
      }
    }
    if (!completed.size && !phone.size) return;
    const upcoming = new Set([...completed.keys(), ...phone]);
    const depth = id => {
      const seen = new Set();
      for (let p = id; p && !seen.has(p); p = this.store.row('nodes', p)?.data?.parentId) seen.add(p);
      return seen.size;
    };
    const order = [...upcoming].map(id => [id, depth(id)]).sort((a, b) => a[1] - b[1]);
    for (const [id] of order) {
      if (!upcoming.has(id)) continue;
      const original = this.store.row('nodes', id)?.data;
      if (!original || (original.status !== 'completed' && !phone.has(id))) continue;
      const group = `${tx}:${id}`;
      const node = original.status === 'completed' ? original : completeCard(original, at);
      const branch = this.branch(id, node, completed);
      if (!branch.length && original.status === 'completed') continue;
      const updates = [[id, { ...node, visible: false, acceptanceGroup: group,
        acceptanceWasVisible: (completed.has(id) ? completed.get(id)?.visible : original.visible) !== false }]];
      for (const child of branch) {
        const prior = child.node;
        if (child.escape) {
          if (upcoming.has(child.id)) continue;
          const to = this.nearest(node.parentId, child.id);
          if (to) {
            updates.push([child.id, { ...reparentCard(prior, to),
              acceptanceMove: { group, from: prior.parentId, to } }]);
            continue;
          }
          // The runtime exception may remain as a genuine root if no open ancestor exists.
          updates.push([child.id, { ...reparentCard(prior, null),
            acceptanceMove: { group, from: prior.parentId, to: null } }]);
          continue;
        }
        const next = prior.status === 'completed' ? prior : completeCard(prior, at);
        const was = completed.has(child.id) ? completed.get(child.id) : prior;
        updates.push([child.id, { ...next, acceptanceOwner: group, acceptanceWasVisible: was?.visible !== false }]);
        upcoming.delete(child.id);
      }
      save(updates);
    }
  }
}
