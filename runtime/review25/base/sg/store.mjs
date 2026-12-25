import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { VisibleTree } from './visible-tree.mjs';
import { affectedGroups, GroupReads } from './groups.mjs';
import { agentFocus, conversationTask, replyDetails, sidebarInfo, taskPriority, waitingSource } from './sidebar-info.mjs';
import { AcceptanceWrites } from './acceptance.mjs';
import { WaitingReminders, isReminderChange, sidebarReminder } from './waiting-reminders.mjs';
import { desktopTaskRows } from './.candidate-extension/desktop-task-queue.js';
import { checkNewNode } from './card-admission.mjs';

// 2026-11-20: 待处理 = the overlay's 要我处理 — the user's own tasks (desktop_task) plus replies / agents waiting on them.
export function attentionRow(store, row) {
  if (!row) return false;
  if (row.sourceKind !== 'agent') return true;
  const state = store.row('sessions', row.conversationId)?.data?.state;
  return state === undefined || state === 'done' || state === 'blocked' || (state === 'idle' && row.workRound !== undefined);
}
// The fields a 待处理 card shows (title, chips, tint), shared by the sidebar and — as `card` — the overlay.
function cardFields(store, row) {
  const session = store.row('sessions', row.conversationId)?.data;
  const node = row.nodeId ? store.row('nodes', row.nodeId)?.data : null;
  const details = replyDetails(row, session, node);
  const task = taskPriority(store, row.nodeId ?? conversationTask(store, row.conversationId)?.nodeId);
  // An own task has no reply session; its chip and click follow whatever chat / agent the task is linked to.
  const mine = row.status !== 'desktop_task' ? null : row.nodeId ? waitingSource(store, row.nodeId, node) : {};
  const focus = row.sourceKind === 'agent' ? { focus: agentFocus(session) } : null;
  return { ...details, ...focus, ...(mine && { linkKind: mine.linkId ? mine.sourceKind : null, linkId: mine.linkId ?? null, focus: mine.focus, origin: mine.origin ?? 'desktop',
    ...(mine.linkId && { agent: mine.agent, site: mine.site, ...(mine.pageTitle ? { pageTitle: mine.pageTitle } : {}) }) }), priority: task.priority ?? details.priority, urgent: task.urgent };
}
const panelRow = (store, row) => ({ ...row, ...cardFields(store, row) });
// 2026-11-20 v5d: the overlay draws its 要我处理 cards like the sidebar; its own row fields stay untouched.
export function overlayCard(store, row) {
  const { title, agent, site, priority, urgent, origin, linkKind, pageTitle } = cardFields(store, row);
  return { title, agent, site, priority, urgent, origin: origin ?? null, linkKind: linkKind ?? null,
    ...(pageTitle ? { pageTitle } : {}) };
}

export function overlayCreatedAt(store, row) {
  const session = row.conversationId && store.row('sessions', row.conversationId)?.data;
  const nodeId = row.nodeId || session?.nodeId;
  const node = nodeId ? store.row('nodes', nodeId)?.data : null;
  const value = node?.source?.createdAt ?? node?.createdAt;
  return Number.isFinite(value) && value > 0 ? value : null;
}

const NODES = `status TEXT NOT NULL, visible INTEGER NOT NULL, parent TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, updated INTEGER NOT NULL`;
const textOrNull = value => typeof value === 'string' ? value : null;
const tables = {
  nodes: [NODES, 'status,visible,parent,title,summary,updated', d => [d.status ?? 'unfinished', +(d.visible !== false), d.parentId ?? null, d.title ?? '', d.summary ?? '', d.updatedAt ?? 0]],
  edges: ['source TEXT, target TEXT', 'source,target', d => [textOrNull(d.from) ?? textOrNull(d.source), textOrNull(d.to) ?? textOrNull(d.target)]],
  messages: ['source TEXT, position INTEGER NOT NULL', 'source,position', d => [d.sourceId ?? null, d.position ?? 0]],
  sessions: ['source TEXT, state TEXT, node TEXT, external TEXT', 'source,state,node,external', d => [d.source ?? null, d.state ?? null, d.nodeId ?? null, d.externalId ?? null]],
  meta: ['', '', () => []], steps: ['', '', () => []], rewards: ['', '', () => []],
};

export const DAY = 86_400_000;
export const parse = row => row && ({ version: row.version, data: JSON.parse(row.data) });
function safeId(value) { return typeof value === 'string' && value.length > 0 && value.length <= 2048 && !value.includes('\0'); }

export class Store extends EventEmitter {
  constructor(path, { journal, clock = Date.now, retention = 30 * DAY, guardCards = false } = {}) {
    super();
    this.path = path;
    this.clock = clock;
    this.guardCards = guardCards;
    this.retention = retention;
    this.journal = journal;
    mkdirSync(dirname(path), { recursive: true });
    const db = this.db = new DatabaseSync(path);
    db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=4000; PRAGMA cache_size=-32768;
      PRAGMA journal_size_limit=67108864;
      CREATE TABLE IF NOT EXISTS clock (singleton INTEGER PRIMARY KEY CHECK(singleton=1), seq INTEGER NOT NULL, at INTEGER NOT NULL, floor INTEGER NOT NULL);
      INSERT OR IGNORE INTO clock VALUES (1,0,0,0);
      CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, tx TEXT NOT NULL, group_id TEXT, entity TEXT NOT NULL, id TEXT NOT NULL, before_json TEXT, after_json TEXT);
      CREATE INDEX IF NOT EXISTS changes_time ON changes(at,seq);
      CREATE INDEX IF NOT EXISTS changes_group ON changes(group_id,seq) WHERE group_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS changes_entity ON changes(entity,id,seq);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS receipts_age ON receipts(at);
      CREATE TABLE IF NOT EXISTS commits (seq INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_changes (seq INTEGER PRIMARY KEY, tasks TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS imports (digest TEXT PRIMARY KEY, result TEXT NOT NULL) WITHOUT ROWID;`);
    this.stmts = {};
    for (const [name, [extra, names, values]] of Object.entries(tables)) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${name} (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL, deleted INTEGER NOT NULL CHECK(deleted IN (0,1))${extra ? ', ' + extra : ''}) WITHOUT ROWID`);
      const namesList = ['version', 'data', 'deleted', ...(names ? names.split(',') : [])];
      this.stmts[name] = {
        get: db.prepare(`SELECT version,data,deleted${names ? ',' + names : ''} FROM ${name} WHERE id=?`),
        insert: db.prepare(`INSERT INTO ${name}(id,${namesList}) VALUES (${Array(namesList.length + 1).fill('?')}) ON CONFLICT(id) DO UPDATE SET ${namesList.map(x => `${x}=excluded.${x}`).join(',')}`),
        updateBody: db.prepare(`UPDATE ${name} SET version=?,data=? WHERE id=?`),
        indexed: names ? names.split(',') : [],
        values,
      };
    }
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_visible ON nodes(status,visible,id) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS nodes_parent ON nodes(parent) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS nodes_siblings ON nodes(parent,json_extract(data,'$.displayOrder'),id) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS nodes_cold ON nodes(json_extract(data,'$.acceptedAt'),id)
        WHERE deleted=0 AND status='completed' AND json_type(data,'$.acceptedAt')='integer';
      CREATE INDEX IF NOT EXISTS edges_source ON edges(source) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS edges_target ON edges(target) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS messages_source ON messages(source,position,id) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS messages_capture ON messages(source,coalesce(json_extract(data,'$.capturedAt'),0),position,id)
        WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS sessions_external ON sessions(source,external) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS sessions_node ON sessions(node) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS sessions_state ON sessions(source,state) WHERE deleted=0;`);
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_frozen ON nodes(id) WHERE deleted=0 AND visible=1
      AND (json_extract(data,'$.user.frozen')=1 OR json_extract(data,'$.nodeStatus')='parked')`);
    // 前置任务连线（只有几条）不用每次扫全部 2.5 万条连线。
    db.exec(`CREATE INDEX IF NOT EXISTS edges_depends ON edges(id) WHERE deleted=0 AND json_extract(data,'$.type')='depends_on'`);
    // 悬浮窗整份读取要数「最近 48 小时关掉的会话」和「还开着的会话」。没有这两条时，前者把两天的全部改动记录
    // （散在 2.5 GB 里）翻一遍，后者扫整张会话表：各约 4000 次读盘，硬盘一忙核心就卡住二十多秒。
    db.exec(`CREATE INDEX IF NOT EXISTS changes_sessions ON changes(at,id) WHERE entity='sessions'`);
    db.exec(`CREATE INDEX IF NOT EXISTS sessions_live ON sessions(state,id) WHERE deleted=0`);
    // 搜全部卡只读标题和摘要，不碰整段正文（2.4 万张卡：5.2 秒 → 约 15 毫秒）。
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_find ON nodes(updated,visible,status,title,summary) WHERE deleted=0`);
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_projects ON nodes(id) WHERE deleted=0 AND json_extract(data,'$.type')='Project'`);
    db.exec(`CREATE INDEX IF NOT EXISTS nodes_console_unfinished ON nodes(status,visible,id)
      WHERE deleted=0 AND status='unfinished' AND visible=1 AND
        (json_extract(data,'$.user.executionPhase') IS NOT NULL OR json_extract(data,'$.source.createdBy')='inbox')`);
    db.exec(`CREATE INDEX IF NOT EXISTS sessions_reply_at ON sessions(json_extract(data,'$.latestReplyAt'),node)
      WHERE deleted=0 AND json_type(data,'$.latestReplyAt')='integer';
      CREATE INDEX IF NOT EXISTS sessions_inbox_age ON sessions(json_extract(data,'$.openedAt'),id)
      WHERE deleted=0 AND json_extract(data,'$.inbox')=1;
      CREATE INDEX IF NOT EXISTS meta_merge_at ON meta(json_extract(data,'$.at'),id)
      WHERE deleted=0 AND id>='merged:' AND id<'merged;';`);
    this.nowStmt = db.prepare('SELECT seq,at,floor FROM clock WHERE singleton=1');
    this.metaVersion = db.prepare('SELECT version FROM meta WHERE id=? AND deleted=0');
    this.clockUpdate = db.prepare('UPDATE clock SET seq=?,at=? WHERE singleton=1');
    this.addChange = db.prepare('INSERT INTO changes VALUES (?,?,?,?,?,?,?,?)');
    this.derivedNodes = db.prepare(`SELECT n.id,n.version,n.data FROM json_each(?) j
      CROSS JOIN nodes n ON n.id=j.value WHERE n.deleted=0`);
    this.putDerivedNodes = db.prepare(`UPDATE nodes SET version=x.version,data=x.body,status=x.status,
      visible=x.visible,parent=x.parent,updated=x.updated
      FROM (SELECT key,json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS version,
        json_extract(value,'$[2]') AS body,json_extract(value,'$[3]') AS status,json_extract(value,'$[4]') AS visible,
        json_extract(value,'$[5]') AS parent,json_extract(value,'$[6]') AS updated FROM json_each(?)) x WHERE nodes.id=x.id`);
    this.addDerivedChanges = db.prepare(`INSERT INTO changes SELECT ?+key,?,?,?,'nodes',
      json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)`);
    this.changePage = db.prepare('SELECT * FROM changes WHERE seq>? ORDER BY seq LIMIT ?');
    this.commitPage = db.prepare('SELECT seq,data FROM commits WHERE seq>? AND seq<=?');
    this.groupPage = db.prepare('SELECT seq,tasks FROM group_changes WHERE seq>? AND seq<=?');
    this.addGroupChange = db.prepare('INSERT INTO group_changes VALUES (?,?)');
    this.getReceipt = db.prepare('SELECT hash,result,seq FROM receipts WHERE id=?');
    this.putReceipt = db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?)');
    this.acceptance = new AcceptanceWrites(this);
    this.exported = journal?.lastSeq({ sync: true }) ?? this.now().seq;
    if (this.exported > this.now().seq) this.recoverAhead();
    if (journal) this.flush();
  }
  recoverAhead() {
    const from = this.now();
    let seq = from.seq, group = [], currentAt = from.at;
    for (const part of this.journal.ahead(from.at, seq)) {
      const row = part.row;
      if (row.seq !== seq + 1 || row.at <= currentAt ||
          (group.length && (row.tx !== group[0].row.tx || row.at !== group[0].row.at))) throw new Error('Unexpected journal sequence after power loss');
      seq++;
      group.push(part);
      if (!row.end) continue;
      this.replay(group.map(part => part.row));
      currentAt = row.at;
      group = [];
    }
    if (group.length) this.journal.truncate(group[0]);
    this.exported = this.now().seq;
  }
  replay(rows) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const before = this.row(row.entity, row.id), after = JSON.parse(row.after_json);
        if (JSON.stringify(before) !== JSON.stringify(JSON.parse(row.before_json)) ||
            (before?.version ?? 0) + 1 !== after.version) throw new Error(`History mismatch at sequence ${row.seq}`);
        this.put(row.entity, row.id, after);
        this.addChange.run(row.seq, row.at, row.tx, row.group_id, row.entity, row.id, row.before_json, row.after_json);
        const receipt = row.commit?.receipt;
        if (receipt) this.putReceipt.run(receipt.id, receipt.hash, receipt.result, row.at, row.seq);
        if (row.commit?.import) this.db.prepare('INSERT INTO imports VALUES (?,?)').run(...row.commit.import);
        if (row.commit) this.db.prepare('INSERT INTO commits VALUES (?,?)').run(row.seq, JSON.stringify(row.commit));
      }
      this.acceptance.reindex(rows);
      const last = rows.at(-1);
      const changedGroups = this.recordGroupChanges(rows);
      this.clockUpdate.run(last.seq, last.at);
      this.db.exec('COMMIT');
      this.visibleTree = null;
      this.groupReads?.update(rows, changedGroups);
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  now() { return this.nowStmt.get(); }
  row(entity, id) {
    return this.decodeRow(this.stmts[entity]?.get.get(id));
  }
  decodeRow(row) { return row ? { version: row.version, data: row.deleted ? null : JSON.parse(row.data) } : null; }
  put(entity, id, row, previous = null) {
    const { insert, updateBody, indexed, values } = this.stmts[entity];
    const data = JSON.stringify(row.data), deleted = +(row.data === null), cols = values(row.data ?? {});
    if (previous && previous.deleted === deleted && indexed.every((key, i) => previous[key] === cols[i])) {
      updateBody.run(row.version, data, id);
    } else {
      insert.run(id, row.version, data, deleted, ...cols);
    }
  }
  readRows(sql, ...args) { return this.db.prepare(sql).all(...args).map(row => ({ id: row.id, ...parse(row) })); }
  /** 整份优先级（约 77 万字）。给只读的地方用：同一个版本只解析一次，拿到的不要改。 */
  priorityValue() {
    if (this.db.isTransaction) return this.row('meta', 'graph:priority')?.data?.value ?? {};
    const version = this.db.prepare("SELECT version FROM meta WHERE id='graph:priority'").get()?.version ?? 0;
    if (this.priorityRead?.version !== version)
      this.priorityRead = { version, value: this.row('meta', 'graph:priority')?.data?.value ?? {} };
    return this.priorityRead.value;
  }
  tree() {
    return (this.visibleTree ??= new VisibleTree(this.db)).value(this.now().seq);
  }
  visibleNodes() {
    return (this.visibleTree ??= new VisibleTree(this.db)).nodes;
  }
  briefTree() { return this.visibleTree ??= new VisibleTree(this.db); }
  treeWire(compact = false) {
    return (this.visibleTree ??= new VisibleTree(this.db)).wire(this.now().seq, compact);
  }
  taskList(full = false) {
    return (this.visibleTree ??= new VisibleTree(this.db)).taskList(this.now().seq,
      this.tiers(), this.row('meta', 'graph:priority')?.data?.value?.items, full);
  }
  // 每张开着的项目/任务实际按哪一档看待：任务下面的跟任务，主题大类里的跟大类。
  tiers() {
    const version = this.db.prepare("SELECT version FROM meta WHERE id='graph:priority'").get()?.version ?? 0;
    return this.briefTree().tiers(version, () => this.row('meta', 'graph:priority')?.data?.value);
  }
  reviewTaskList() {
    return (this.visibleTree ??= new VisibleTree(this.db)).reviewTasks();
  }
  subtree(id) {
    return (this.visibleTree ??= new VisibleTree(this.db)).subtree(id, this.now().seq);
  }
  warmGroups() { return this.groupReads ??= new GroupReads(this.db); }
  groups(task, clip = false, wire = false) { return this.warmGroups().read(task, clip, wire); }
  conversationTask(id) { return conversationTask(this, id); }
  startWaitingReminders(options) {
    if (!this.waitingReminders) {
      this.waitingReminders = new WaitingReminders(this, options);
      this.waitingReminders.start();
    }
    return this.waitingReminders;
  }
  desktopReplyRow(id, priority = this.row('meta', 'graph:priority')?.data?.value) {
    let node = this.row('nodes', id)?.data;
    if (!node) return null;
    const nodes = Object.create(null);
    while (node && !nodes[node.id]) {
      nodes[node.id] = node;
      node = node.parentId && this.row('nodes', node.parentId)?.data;
    }
    const row = desktopTaskRows({ nodes, priority })[0];
    return row ? { ...row, rank: Number.isFinite(row.rank) ? row.rank : null } : null;
  }
  syncDesktopTaskReplies(rows, write) {
    const ids = new Set();
    for (const row of rows) {
      if (row.entity !== 'nodes') continue;
      if (row.id.startsWith('desktop:')) ids.add(row.id);
      else {
        for (const child of this.db.prepare(`SELECT id FROM nodes WHERE parent=? AND deleted=0 AND id>='desktop:' AND id<'desktop;'`).all(row.id)) {
          ids.add(child.id);
        }
      }
    }
    if (!ids.size) return;
    const priority = this.row('meta', 'graph:priority')?.data?.value;
    let lastRank = null;
    const nextQueueRank = () => (lastRank ??= Math.max(0, ...this.sidebar(false).pending.map(row => Number(row.queueRank) || 0)), ++lastRank);
    for (const id of ids) {
      const key = 'reply:' + id, before = this.row('meta', key), existing = before?.data?.value;
      const computed = this.desktopReplyRow(id, priority);
      if (!computed) {
        if (before?.data) write({ entity: 'meta', id: key, data: null }, false);
        continue;
      }
      const node = this.row('nodes', id)?.data;
      const queueRank = Number.isFinite(existing?.queueRank) ? existing.queueRank : nextQueueRank();
      const frozen = node?.user?.frozen !== undefined ? Boolean(node.user.frozen) : existing?.frozen;
      const value = { ...computed, queueRank, ...(frozen !== undefined ? { frozen } : {}) };
      const data = { ...(before?.data ?? {}), value };
      write({ entity: 'meta', id: key, data }, false);
    }
  }
  reconcileDesktopTaskReplies() {
    const existingRows = this.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id>='reply:desktop:' AND id<'reply:desktop;'`);
    if (!existingRows.length) return 0;
    const priority = this.row('meta', 'graph:priority')?.data?.value;
    let lastRank = Math.max(0, ...this.sidebar(false).pending.map(row => Number(row.queueRank) || 0));
    const ops = [];
    for (const { id: key, version, data } of existingRows) {
      const nodeId = key.slice(6);
      const rawNode = this.stmts.nodes.get.get(nodeId);
      if (!rawNode) continue;
      const computed = this.desktopReplyRow(nodeId, priority);
      if (!computed) {
        ops.push({ entity: 'meta', id: key, expectedVersion: version, data: null });
        continue;
      }
      const existing = data?.value;
      const node = this.decodeRow(rawNode)?.data;
      const queueRank = Number.isFinite(existing?.queueRank) ? existing.queueRank : ++lastRank;
      const frozen = node?.user?.frozen !== undefined ? Boolean(node.user.frozen) : existing?.frozen;
      const value = { ...computed, queueRank, ...(frozen !== undefined ? { frozen } : {}) };
      const nextData = { ...(data ?? {}), value };
      if (JSON.stringify(data) !== JSON.stringify(nextData)) {
        ops.push({ entity: 'meta', id: key, expectedVersion: version, data: nextData });
      }
    }
    if (ops.length) this.apply(ops, { atomic: true, deriveAcceptance: false });
    return ops.length;
  }
  reminderRows() { return this.waitingReminders?.pending() ?? []; }
  recordGroupChanges(rows) {
    const tasks = affectedGroups(rows, id => this.row('nodes', id)?.data);
    if (tasks.length) this.addGroupChange.run(rows.at(-1).seq, JSON.stringify(tasks));
    return tasks;
  }
  sidebar(includeInfo = true) {
    const pending = this.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id >= 'reply:' AND id < 'reply;'
      AND json_extract(data,'$.value.section')='attention' LIMIT 200`).map(row => row.data.value)
      .sort((a, b) => Number(!!a.frozen) - Number(!!b.frozen) || (a.queueRank ?? 0) - (b.queueRank ?? 0));
    const waiting = this.readRows(`SELECT id,version,data FROM nodes WHERE deleted=0 AND visible=1 AND status='waiting'
      AND NOT coalesce(json_extract(data,'$.user.frozen'),0) LIMIT 200`);
    const round = this.row('meta', 'round:last')?.data;
    const notices = this.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id>='notice:' AND id<'notice;'
      ORDER BY id LIMIT 15`).map(({ id, data }) => {
        // sidebar v5: a model notice carries how many tasks failed and when the latest failure was.
        const times = Object.values(data.recent ?? {}).filter(Number.isFinite);
        return { id, ...data, recent: undefined, ...(times.length && { count: times.length, lastAt: Math.max(...times) }) };
      });
    return { seq: this.now().seq, pending, waiting, round, notices, ...(includeInfo && { info: sidebarInfo(this) }) };
  }
  // 2026-11-19 sidebar v4: the panel's 待处理 only lists what needs the user, with a usable
  // title and the source details the row chip needs. Other callers keep the raw list.
  overlayInfo() {
    const { seq, pending } = this.sidebar(false), agentFocusById = {};
    for (const row of pending) {
      const id = row.conversationId ?? row.id, session = id && this.row('sessions', id)?.data;
      if (session?.source === 'herdr') agentFocusById[id] = agentFocus(session);
    }
    return { seq, info: sidebarInfo(this), agentFocus: agentFocusById };
  }
  panelSidebar() {
    const view = this.sidebar();
    view.pending = [...this.reminderRows().map(sidebarReminder),
      ...view.pending.filter(row => attentionRow(this, row)).map(row => panelRow(this, row))];
    view.waiting = view.waiting.map(row => ({ ...row, ...taskPriority(this, row.id), ...waitingSource(this, row.id, row.data) }));
    return view;
  }
  changes(since, limit = 256) {
    const { seq, floor } = this.now();
    return { seq, floor, reset: since < floor || since > seq, rows: since < floor || since > seq ? [] : this.changePage.all(since, limit) };
  }
  flush() {
    if (!this.journal) return;
    const { floor, seq } = this.now();
    const was = this.exported;
    if (this.journalUncertain) {
      this.exported = this.journal.lastSeq({ sync: true });
      this.journalUncertain = false;
    }
    if (this.exported < floor || this.exported > seq) throw new Error('Journal does not match SQLite history');
    while (this.exported < seq) {
      const page = this.changePage.all(this.exported, 513);
      const commits = this.commitPage.all(this.exported, page[Math.min(page.length, 512) - 1]?.seq ?? this.exported);
      const metadata = new Map(commits.map(row => [row.seq, JSON.parse(row.data)]));
      const rows = page.slice(0, 512).map((row, index) => ({ ...row, end: page[index + 1]?.tx !== row.tx, commit: metadata.get(row.seq) }));
      if (!rows.length || rows[0].seq !== this.exported + 1) throw new Error('History gap in SQLite');
      try { this.journal.append(rows); }
      catch (error) { this.journalUncertain = true; throw error; }
      this.exported = rows.at(-1).seq;
    }
    if (was < this.exported) this.emit('commit');
  }
  apply(ops, { groupId = null, receipt = null, importId = null, result: importResult = null, beforeCommit = null,
    timings, atomic = false, expectedSeq, deriveAcceptance = true, seededInbox = [] } = {}) {
    if (!Array.isArray(ops) || (groupId !== null && !safeId(groupId))) throw new TypeError('Invalid transaction');
    if (receipt && (!safeId(receipt.id) || !safeId(receipt.hash))) throw new TypeError('Invalid receipt');
    const start = timings && performance.now();
    this.flush();
    const preflush = timings && performance.now();
    const prior = receipt && this.getReceipt.get(receipt.id);
    if (prior) {
      if (prior.hash !== receipt.hash) throw new Error('Operation id reused with different content');
      return JSON.parse(prior.result);
    }
    const found = importId && this.db.prepare('SELECT result FROM imports WHERE digest=?').get(importId);
    if (found) return { ...JSON.parse(found.result), duplicate: true };
    const tx = randomUUID(), rows = [], results = [], old = this.now();
    const at = Math.max(old.at + 1, this.clock());
    let seq;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.now();
      seq = current.seq;
      if (expectedSeq !== undefined && expectedSeq !== seq) throw Object.assign(new Error('sequence_conflict'), { status: 409 });
      const write = (op, report = true) => {
        const { entity, id, data } = op ?? {};
        const result = value => { if (report) results.push({ entity, id, ...value }); };
        const fail = (reason, version) => {
          if (atomic || !report) throw Object.assign(new Error(reason), { status: 409, entity, target: id, expected: op?.expectedVersion, version });
          result({ ok: false, reason, ...(version !== undefined && { version }) });
        };
        if (!Object.hasOwn(this.stmts, entity) || !safeId(id) ||
          (report && (!Number.isSafeInteger(op.expectedVersion) || op.expectedVersion < 0)) ||
          !(data === null || (data && typeof data === 'object' && !Array.isArray(data)))) {
          return fail('invalid_operation');
        }
        const raw = this.stmts[entity].get.get(id);
        const expectedVersion = report ? op.expectedVersion : raw?.version ?? 0;
        const before = this.decodeRow(raw);
        if (this.guardCards && !importId && entity === 'nodes' && !raw && data) checkNewNode(id, data);
        if ((before?.version ?? 0) !== expectedVersion) {
          return fail('version_conflict', before?.version ?? 0);
        }
        if (JSON.stringify(before?.data ?? null) === JSON.stringify(data)) {
          return result({ ok: true, unchanged: true, version: expectedVersion });
        }
        const after = { data, version: expectedVersion + 1 };
        this.put(entity, id, after, raw);
        const a = JSON.stringify(after), b = before && JSON.stringify(before);
        this.addChange.run(++seq, at, tx, groupId, entity, id, b, a);
        rows.push({ seq, at, tx, group_id: groupId, entity, id, before_json: b, after_json: a });
        result({ ok: true, version: after.version, seq });
      };
      for (const op of ops) write(op);
      this.acceptance.reindex(rows);
      if (!importId && deriveAcceptance) {
        const original = rows.length;
        const save = updates => {
          if (updates.length < 24) {
            for (const [id, data] of updates) write({ entity: 'nodes', id, data }, false);
            return;
          }
          const oldRows = new Map(this.derivedNodes.all(JSON.stringify(updates.map(([id]) => id))).map(row => [row.id, row]));
          const nodeBatch = [], changeBatch = [], firstSeq = seq + 1;
          for (const [id, data] of updates) {
            const raw = oldRows.get(id), body = JSON.stringify(data);
            if (!raw) throw new Error('Acceptance target missing inside transaction');
            if (body === raw.data) continue;
            const version = raw.version + 1;
            const before = `{"version":${raw.version},"data":${raw.data}}`;
            const after = `{"version":${version},"data":${body}}`;
            nodeBatch.push([id, version, body, data.status, +(data.visible !== false), data.parentId ?? null, data.updatedAt ?? 0]);
            changeBatch.push([id, before, after]);
            rows.push({ seq: ++seq, at, tx, group_id: groupId, entity: 'nodes', id, before_json: before, after_json: after });
          }
          this.putDerivedNodes.run(JSON.stringify(nodeBatch));
          this.addDerivedChanges.run(firstSeq, at, tx, groupId, JSON.stringify(changeBatch));
        };
        this.acceptance.apply(rows, save, { at, tx, seededInbox });
        if (rows.length !== original) this.acceptance.reindex(rows.slice(original));
      }
      if (!importId) this.syncDesktopTaskReplies(rows, write);
      const reminderNow = this.clock();
      const reminders = this.waitingReminders?.derive(rows, write, reminderNow);
      const result = { seq, results, ...receipt?.response };
      if (seq !== current.seq) this.clockUpdate.run(seq, at);
      if (receipt) this.putReceipt.run(receipt.id, receipt.hash, JSON.stringify(result), at, seq);
      const commit = {};
      if (receipt) commit.receipt = { ...receipt, result: JSON.stringify(result) };
      if (importId) {
        if (results.some(item => !item.ok)) throw new Error('Import has invalid rows or conflicts');
        commit.import = [importId, JSON.stringify({ ...importResult, seq })];
        this.db.prepare('INSERT INTO imports VALUES (?,?)').run(...commit.import);
      }
      if (seq !== current.seq && (receipt || importId)) this.db.prepare('INSERT INTO commits VALUES (?,?)').run(seq, JSON.stringify(commit));
      const changedGroups = this.recordGroupChanges(rows);
      beforeCommit?.();
      this.db.exec('COMMIT');
      if (reminders?.size) this.waitingReminders.committed(reminders, reminderNow);
      this.groupReads?.update(rows, changedGroups);
      const committed = timings && performance.now();
      if (importId) this.visibleTree = null;
      else this.visibleTree?.update(rows);
      const updated = timings && performance.now();
      this.flush();
      if (timings) {
        timings.sqlite = committed - preflush;
        timings.view = updated - committed;
        timings.journal = preflush - start + performance.now() - updated;
      }
      if (!this.journal && seq !== current.seq) this.emit('commit');
      return importId ? { ...importResult, seq } : result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  undoGroup(groupId, { maxAge = DAY } = {}) {
    const isRound = groupId.startsWith('round:');
    const changes = this.db.prepare('SELECT * FROM changes WHERE group_id=? ORDER BY seq').all(groupId)
      .filter(row => !isRound || row.entity !== 'meta' || row.id !== 'round:last');
    if (!changes.length || changes.at(-1).at < this.clock() - maxAge) return null;
    return this.undoChanges(changes, 'undo:' + groupId, /^(?:fu4|fu5d|round):/.test(groupId));
  }
  undoCard(id, at) {
    if (!safeId(id) || !Number.isSafeInteger(at) || at < this.clock() - this.retention) return null;
    const changes = this.db.prepare(`SELECT * FROM changes WHERE entity='nodes' AND id=? AND at>? ORDER BY seq`).all(id, at);
    return changes.length ? this.undoChanges(changes, 'undo-card:' + randomUUID()) : null;
  }
  undoSince(at, expectedSeq) {
    const clock = this.now();
    if (clock.seq !== expectedSeq || !Number.isSafeInteger(at) || at < this.clock() - this.retention ||
        (clock.floor && at < this.db.prepare('SELECT at FROM changes ORDER BY seq LIMIT 1').get()?.at)) return null;
    const changes = this.db.prepare('SELECT * FROM changes WHERE at>? ORDER BY at,seq').all(at);
    return changes.length ? this.undoChanges(changes, 'undo-since:' + randomUUID()) : null;
  }
  undoChanges(changes, groupId, atomic = false) {
    const byEntity = new Map();
    for (const ch of changes) {
      if (isReminderChange(ch)) continue; // a delivery cursor, rebuilt from the node
      const key = JSON.stringify([ch.entity, ch.id]);
      const last = byEntity.get(key);
      byEntity.set(key, { entity: ch.entity, id: ch.id, data: last ? last.data : JSON.parse(ch.before_json)?.data ?? null,
        expectedVersion: JSON.parse(ch.after_json).version });
    }
    return this.apply([...byEntity.values()], { groupId, atomic, deriveAcceptance: !atomic });
  }
  trim(max = 2000) {
    this.flush();
    const cutoff = this.clock() - this.retention;
    const end = this.db.prepare(`SELECT MAX(seq) AS seq FROM (SELECT seq FROM changes WHERE at<? ORDER BY at,seq LIMIT ?)`).get(cutoff, max).seq;
    if (end === null) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = this.db.prepare('DELETE FROM changes WHERE seq<=?').run(end);
      this.db.prepare('DELETE FROM commits WHERE seq<=?').run(end);
      this.db.prepare('DELETE FROM group_changes WHERE seq<=?').run(end);
      this.db.prepare('UPDATE clock SET floor=? WHERE singleton=1').run(end);
      this.db.prepare('DELETE FROM receipts WHERE id IN (SELECT id FROM receipts WHERE at<? LIMIT ?)').run(cutoff, max);
      this.db.exec('COMMIT');
      return changes;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.waitingReminders?.close(); this.db.close(); this.journal?.close(); }
}

export function publicChange(row) {
  return { seq: row.seq, at: row.at, groupId: row.group_id, entity: row.entity, id: row.id, ...JSON.parse(row.after_json) };
}
