import { createServer } from 'node:http';
import { requestRejections } from './request-rejections.mjs';
import { captureHealth, WEB_CAPTURE_KEY } from './web-capture-health.mjs';
import { WEB_CLOSE_REVISION, webCloseGate } from './web-close-proof.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Journal } from './journal.mjs';
import { Store, publicChange, overlayCard, overlayCreatedAt } from './store.mjs';
import { checkImportDigest, digestOf, importBytes } from './migration.mjs';
import { scheduleSnapshots } from './snapshots.mjs';
import { scheduleWatchdog } from './watchdog.mjs';
import { makeIdleReader } from './desktop-idle.mjs';
import { applyInteraction, applySource, consoleReply, findCards, selectSourceSteps } from './interaction.mjs';
import { agentUi, graphUi, nativeAcceptance } from './ui-reads.mjs';
import { cardStates, taskChoices, taskTree } from './task-tree.mjs';
import { taskContext } from './task-context.mjs';
import { migrateQuickCursors, readQuickBaseline } from './quick-context.mjs';
import { makeAIJobs, recordUsage, usageRows } from './ai-jobs.mjs';
import { herdrReader, taskquayReader } from './herdr-feed.mjs';
import { childParent } from './herdr-child.mjs';
import { legacyModels } from './legacy-models.mjs';
import { sol121Endpoint } from './sol-responses.mjs';
import { dependencyRows, overlayView, writeSteps } from './step-sync.mjs';
import { goalPool } from './goal-pool.mjs';
import { weekProjects } from './week-projects.mjs';
import { desktopTaskRows } from './.candidate-extension/desktop-task-queue.js';
import { focusflowLink } from './focusflow-link.mjs';
import { modelRoles } from './model-roles.mjs';
import { usagePage } from './usage-page.mjs';
import { makeMobileServer } from './mobile.mjs';
import { consoleTasks, waitingReplies } from './console-tasks.mjs';
import { modelErrorLog, serviceStack } from './ai-diagnostics.mjs';
import { FOLLOWUP7_RETRY, requeueFollowup7 } from './followup7-recovery.mjs';
import { FU2C_RECOVERY, requeueFu2c } from './fu2c-recovery.mjs';
import { BRIEF_ID } from './global-brief.mjs';
import { minimalistSync } from './minimalist-sync.mjs';
import { isReminderChange, sidebarReminder } from './waiting-reminders.mjs';
import { checkInteraction, fixture } from './card-admission.mjs';
import { checkPriorityWrites, desktopPriority } from './desktop-priority.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const MAX_MIGRATION = 512 * 1024 * 1024;
const CHUNK = 2 * 1024 * 1024;
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
const problem = (status, code) => Object.assign(new Error(code), { status });
async function bytes(req, limit) {
  if (+req.headers['content-length'] > limit) throw problem(413, 'body_too_large');
  const chunks = [];
  let size = 0, tooBig = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) tooBig = true;
    else if (!tooBig) chunks.push(chunk);
  }
  if (tooBig) throw problem(413, 'body_too_large');
  return Buffer.concat(chunks, size);
}
async function payload(req, max) {
  const body = await bytes(req, max);
  try { return JSON.parse(body); } catch { throw problem(400, 'invalid_json'); }
}

export function makeServer({ store, token, verifyPair, migrationDirectory, legacy, allowedOrigin, migrationWorker = false, jobs, coldDirectory,
  closeHerdr, extractSourceSteps, consoleOutbox, rewardReceipt, beforeMeasuredOperation, measureOperation, models, onEvent = () => {}, onError = () => {} }) {
  if (typeof token !== 'string' || token.length < 20) throw new Error('Local pairing token not configured');
  store.reconcileDesktopTaskReplies();
  const reminders = store.startWaitingReminders({ onError });
  const rejections = requestRejections();
  const allowed = new Set(allowedOrigin ? [].concat(allowedOrigin) : []);
  const matches = candidate => typeof candidate === 'string' && Buffer.byteLength(candidate) === Buffer.byteLength(token) &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(token));
  const tickets = new Map(), clients = new Set(), imports = new Map(), migrationFailures = new Set(), closing = new Set();
  const validateHost = req => /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(req.headers.host ?? '');
  const consume = (key, origin) => {
    const ticket = tickets.get(key);
    // 2026-11-19: Brave omits Origin on an extension's privileged EventSource GET (host permission,
    // no CORS), while the ticket POST carries chrome-extension://…; the sidebar retried 1×/s forever.
    // A different non-empty origin is still refused — a web page cannot drop its Origin header.
    if (!ticket || ticket.expires <= Date.now() || (origin && ticket.origin !== origin)) return false;
    tickets.delete(key);
    return true;
  };
  const issue = origin => {
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
    if (tickets.size >= 128) throw problem(429, 'too_many_stream_tickets');
    const key = randomBytes(24).toString('base64url');
    tickets.set(key, { origin, expires: now + 30_000 });
    return key;
  };

  function events(req, res, url) {
    const start = req.headers['last-event-id'] ?? url.searchParams.get('since') ?? '0';
    if (!/^\d+$/.test(start) || !Number.isSafeInteger(+start)) throw problem(400, 'invalid_sequence');
    if (clients.size >= 64) throw problem(429, 'too_many_streams');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    let since = +start, pending = false, timer = null, closed = false, blocked = false;
    const view = url.searchParams.get('view');
    const hasRewardLedger = url.searchParams.get('rewardSchema') === '2';
    const withGroups = view === 'groups' || (view === 'overlay' && url.searchParams.get('groups') === '1');
    const stop = () => { closed = true; clearInterval(timer); clients.delete(schedule); };
    res.on('close', stop);
    // write() returning false is only backpressure (the chunk is buffered); wait for 'drain'
    // instead of closing, otherwise any catch-up burst > ~16KB kills the stream.
    const send = value => {
      if (closed) return false;
      if (!res.write(value) && !blocked) {
        blocked = true;
        res.once('drain', () => { blocked = false; schedule(); });
      }
      return true;
    };
    function drain() {
      pending = false;
      if (closed || blocked) return;
      try {
        const page = store.changes(since, 64);
        if (page.reset) {
          send(`event: reset\ndata: ${JSON.stringify({ seq: page.seq, floor: page.floor })}\n\n`);
          stop(); res.end(); return;
        }
        const last = page.rows.at(-1)?.seq;
        if (withGroups && last > since) {
          const tasks = new Set(store.groupPage.all(since, last).flatMap(row => JSON.parse(row.tasks)));
          for (const taskId of tasks) {
            if (!send(`event: groups\ndata: ${JSON.stringify({ taskId })}\n\n`)) return;
          }
        }
        for (const row of page.rows) {
          if (view === 'groups') break;
          if (isReminderChange(row)) {
            if (view !== 'sidebar' && view !== 'overlay') continue;
            const change = publicChange(row);
            const value = reminders.project(change.data);
            if (view === 'sidebar') {
              change.id = 'reply:' + row.id;
              change.data = value ? { value: sidebarReminder(value) } : null;
            } else change.data = value;
            if (!send(`id: ${row.seq}\nevent: row\ndata: ${JSON.stringify(change)}\n\n`)) return;
            since = row.seq;
            if (blocked) return;
            continue;
          }
          if (view === 'sidebar' && !(row.entity === 'nodes' || row.entity === 'sessions' ||
              (row.entity === 'meta' && /^(?:reply:|reviewed-reply:|notice:|round:)/.test(row.id)))) continue;
          if (view === 'graph' && !['nodes', 'edges', 'sessions'].includes(row.entity) &&
              !(row.entity === 'meta' && /^(?:graph:|refs:|reply:|ui:focus|ctg:inbox:|ctg:priority-settings:|inbox:|round:)/.test(row.id))) continue;
          if (view === 'agent' && !['sessions', 'messages', 'nodes'].includes(row.entity) &&
              !(row.entity === 'meta' && row.id.startsWith('reply:'))) continue;
          if (view === 'overlay' && !['nodes', 'steps', 'sessions'].includes(row.entity) &&
              !(row.entity === 'edges' && /"depends_on"/.test(row.after_json + row.before_json)) &&
              !(row.entity === 'rewards' && row.id.startsWith('award:')) &&
              !(row.entity === 'meta' && /^(?:reply:|reviewed-reply:|ui:(?:desktop-)?focus|notice:|round:)/.test(row.id))) continue;
          const change = publicChange(row);
          if (view === 'overlay' && !hasRewardLedger && row.entity === 'rewards' && change.data?.entry?.source) continue;
          if (view === 'overlay' && row.entity === 'meta' && row.id.startsWith('reply:') && change.data?.value) {
            const value = change.data.value;
            change.data = { ...change.data, value: { ...value, createdAt: overlayCreatedAt(store, value), card: overlayCard(store, value) } };
          }
          if (!send(`id: ${row.seq}\nevent: row\ndata: ${JSON.stringify(change)}\n\n`)) return;
          since = row.seq;
          if (blocked) return;
        }
        if (last > since) {
          if (!send(`id: ${last}\nevent: cursor\ndata: {}\n\n`)) return;
          since = last;
        }
        if (since < page.seq) schedule();
      } catch (error) { onError(error); stop(); res.end(); }
    }
    function schedule() { if (!pending && !closed && !blocked) { pending = true; setImmediate(drain); } }
    clients.add(schedule);
    // Only open streams get a 25s heartbeat; each writes one comment (< 2 ms).
    timer = setInterval(() => send(': heartbeat\n\n'), 25_000); timer.unref();
    schedule();
  }

  async function ingest(req, res, url) {
    if (!migrationDirectory || !legacy) throw problem(404, 'migration_unavailable');
    const route = url.pathname.match(/^\/import\/([a-f0-9]{64})(?:\/(\d+))?$/);
    if (!route || !checkImportDigest(route[1])) throw problem(404, 'invalid_import');
    const digest = route[1], part = route[2] === undefined ? null : +route[2];
    const old = store.db.prepare('SELECT result FROM imports WHERE digest=?').get(digest);
    if (imports.has(digest) && req.method === 'GET') return json(res, 202, { running: true });
    if (old) return json(res, 200, { ...JSON.parse(old.result), duplicate: true });
    if (req.method === 'GET') {
      if (migrationFailures.has(digest)) throw problem(409, 'import_failed');
      throw problem(404, 'import_not_started');
    }
    if (store.now().seq) throw problem(409, 'already_initialized');
    if (imports.size && !imports.has(digest)) throw problem(409, 'another_import_active');
    const stage = join(migrationDirectory, 'incoming', digest);
    if (req.method === 'PUT' && part !== null && part < MAX_MIGRATION / CHUNK) {
      const data = await bytes(req, CHUNK);
      if (!data.length) throw problem(400, 'empty_chunk');
      mkdirSync(stage, { recursive: true });
      const path = join(stage, `${part}.part`);
      if (!existsSync(path)) writeFileSync(path, data, { flag: 'wx', flush: true, mode: 0o600 });
      else if (!data.equals(readFileSync(path))) throw problem(409, 'changed_chunk');
      return json(res, 200, { ok: true });
    }
    if (req.method !== 'POST' || part !== null) throw problem(405, 'invalid_import_method');
    const { chunks } = await payload(req, 2048);
    if (!Number.isInteger(chunks) || chunks < 1 || chunks > MAX_MIGRATION / CHUNK) throw problem(400, 'invalid_chunk_count');
    let running = imports.get(digest);
    if (!running) {
      running = (async () => {
        const segments = [];
        for (let i = 0; i < chunks; i++) {
          const path = join(stage, `${i}.part`);
          if (!existsSync(path)) throw problem(409, 'missing_chunk');
          const data = readFileSync(path);
          if (i < chunks - 1 && data.length !== CHUNK) throw problem(409, 'short_chunk');
          segments.push(data);
        }
        const joined = Buffer.concat(segments);
        if (digestOf(joined) !== digest) throw problem(409, 'import_hash_mismatch');
        if (!migrationWorker) return importBytes(store, joined, { legacy, directory: migrationDirectory });
        const path = join(stage, 'payload.bin');
        writeFileSync(path, joined, { mode: 0o600 });
        const cp = spawn(process.execPath, [join(ROOT, 'migrate-worker.mjs'), store.path, store.journal.dir,
          path, legacy, migrationDirectory], { windowsHide: true, stdio: 'ignore', timeout: 30 * 60_000 });
        const [code] = await once(cp, 'exit');
        store.visibleTree = null;
        store.groupReads = null;
        store.exported = store.journal.lastSeq();
        if (store.now().seq) store.flush();
        if (code !== 0) throw new Error('Import worker failed');
        reminders.start();
        store.warmGroups();
        store.emit('commit');
        return JSON.parse(store.db.prepare('SELECT result FROM imports WHERE digest=?').get(digest).result);
      })().finally(() => {
        imports.delete(digest);
        if (store.db.prepare('SELECT 1 FROM imports WHERE digest=?').get(digest)) store.emit('migration-ready');
      });
      imports.set(digest, running);
      migrationFailures.delete(digest);
      running.catch(error => {
        if (migrationFailures.size > 16) migrationFailures.clear();
        migrationFailures.add(digest);
        onError(error);
      });
    }
    if (migrationWorker) return json(res, 202, { running: true });
    return json(res, 200, await running);
  }

  const server = createServer(async (req, res) => {
    if (req.destroyed || res.closed || res.writableEnded) return;
    try {
      if (!validateHost(req)) throw problem(403, 'invalid_host');
      const origin = req.headers.origin ?? '';
      const pairedOrigin = allowed.has(origin);
      if (origin) {
        if (!pairedOrigin) throw problem(403, 'invalid_origin');
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Session-Graph-Token, X-SG-Test-Only, Last-Event-ID' }); res.end(); return;
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (req.method === 'GET' && path === '/health') {
        res.setHeader('X-SG-Rating', 'manual-task-v1');
        res.setHeader('X-SG-Reminder-Skip', 'recurring-cycle-v1');
        res.setHeader('X-SG-Desktop-Priority', 'extreme-60-v1');
        res.setHeader('X-SG-Web-Close', WEB_CLOSE_REVISION);
        return json(res, 200, { ok: true, service: 'sg-core', pid: process.pid, port: req.socket.localPort,
          webCaptureWarning: store.row('meta', WEB_CAPTURE_KEY)?.data?.text || '' });
      }
      const credential = req.headers['x-session-graph-token'];
      const isStream = path === '/changes' && req.method === 'GET';
      const common = matches(credential) || (isStream && consume(url.searchParams.get('ticket'), origin));
      const verified = !common && typeof credential === 'string' && (await verifyPair?.(credential, origin));
      const pairedOverlay = !origin && verified === true;
      const auth = common || verified;
      if (!auth) throw problem(401, 'local_pairing_required');
      if (store.guardCards && req.method !== 'GET' && req.headers['x-sg-test-only'] !== undefined)
        throw problem(422, 'test_fixture_not_allowed');
      if (path === '/web-capture-health' && req.method === 'POST')
        return json(res, 200, captureHealth(store, await payload(req, 4096) ?? {}));
      if (path === '/task-reward-receipt' && req.method === 'GET') {
        const key = url.searchParams.get('key');
        if (!key?.startsWith('award:task-complete:') || key.length > 550) throw problem(422, 'invalid_reward_key');
        if (!store.row('rewards', key)?.data) return json(res, 200, { reward: null, alreadyCompleted: true });
        return json(res, 200, rewardReceipt ? await rewardReceipt(key).catch(() => ({ reward: null })) : { reward: null });
      }
      if (path.startsWith('/import/')) return await ingest(req, res, url);
      if (path === '/import-status' && req.method === 'GET') {
        const imported = store.db.prepare('SELECT result FROM imports LIMIT 1').get();
        return json(res, 200, { ready: !!imported && !imports.size, running: !!imports.size,
          digest: imports.size ? imports.keys().next().value : undefined, seq: store.now().seq });
      }
      if (migrationWorker && (imports.size || !store.db.prepare('SELECT 1 FROM imports LIMIT 1').get()))
        throw problem(503, 'import_required');
      if (isStream) return events(req, res, url);
      if (path === '/stream-ticket' && req.method === 'POST') return json(res, 200, { ticket: issue(origin) });
      if (imports.size && req.method === 'POST') throw problem(503, 'import_running');
      if (path === '/tree' && req.method === 'GET') {
        const [prefix, body] = store.treeWire(url.searchParams.get('projection') === 'compact');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Length': prefix.length + body.length });
        res.write(prefix);
        return res.end(body);
      }
      if (path === '/node' && req.method === 'GET') {
        const id = url.searchParams.get('id'), row = id && store.row('nodes', id);
        if (!row?.data) throw problem(404, 'node_not_found');
        const refs = row.data.user?.messageRefs ?? store.row('meta', 'refs:' + id)?.data?.refs ?? row.data.auto?.messageRefs ?? [];
        const evidence = Array.isArray(refs) ? refs.filter(ref => ref?.conversationId && ref?.messageId) : [];
        return json(res, 200, { id, ...row, evidence });
      }
      if (path === '/source-steps' && req.method === 'GET')
        return json(res, 200, selectSourceSteps(store, url.searchParams.get('id'), extractSourceSteps));
      if (path === '/manual-drop' && req.method === 'GET') {
        const id = url.searchParams.get('key');
        if (!id || id.length > 500) throw problem(422, 'invalid_mutation_key');
        return json(res, 200, store.row('meta', `manual-drop:${id}`)?.data ?? {});
      }
      if (path === '/editor-receipt' && req.method === 'GET') {
        const id = url.searchParams.get('id'), nodeId = url.searchParams.get('node');
        if (!/^[a-z0-9-]{1,100}$/i.test(id ?? '') || !nodeId) throw problem(422, 'invalid_editor_receipt');
        const saved = store.getReceipt.get(`edit:${id}`);
        const result = saved && JSON.parse(saved.result);
        return json(res, 200, { ok: true,
          committed: result?.committed === true && result.nodeId === nodeId && result.results.every(row => row.ok) });
      }
      if (path === '/sidebar' && req.method === 'GET') return json(res, 200, store.panelSidebar());
      // 2026-11-21: web conversations whose new reply waits in 待处理 must never be put to sleep.
      if (path === '/keep-awake' && req.method === 'GET')
        return json(res, 200, { ids: store.sidebar(false).pending.map(row => row.conversationId).filter(Boolean) });
      // 2026-11-20: the desktop overlay's 仅供了解 + Herdr targets for its 要我处理 agent rows.
      if (path === '/sidebar/info' && req.method === 'GET') return json(res, 200, store.overlayInfo());
      if (path === '/groups' && req.method === 'GET') {
        const taskId = url.searchParams.get('task');
        if (!taskId || taskId.length > 2048) throw problem(422, 'invalid_task_id');
        const value = store.groups(taskId, url.searchParams.get('nextOnly') === '1', true);
        if (!value) throw problem(404, 'task_not_found');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Length': value.byteLength });
        return res.end(value);
      }
      // 2026-12-23: 悬浮窗主任务的任务树，规则和主面板一致。
      if (path === '/task-tree' && req.method === 'GET') {
        const taskId = url.searchParams.get('task');
        if (!taskId || taskId.length > 2048) throw problem(422, 'invalid_task_id');
        const value = taskTree(store, taskId);
        if (!value) throw problem(404, 'task_not_found');
        return json(res, 200, value);
      }
      if (path === '/task-choices' && req.method === 'GET') return json(res, 200, { choices: taskChoices(store) });
      if (path === '/conversation-task' && req.method === 'GET') {
        const id = url.searchParams.get('conversationId');
        if (!id || id.length > 500) throw problem(422, 'invalid_conversation_id');
        const value = store.conversationTask(id);
        if (!value) throw problem(404, 'task_not_found');
        return json(res, 200, value);
      }
      if (path === '/prioritize' && req.method === 'POST') {
        if (!jobs) throw problem(503, 'scheduler_not_configured');
        const { conversationId } = await payload(req, 4096) ?? {};
        if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 500)
          throw problem(422, 'invalid_conversation_id');
        const value = store.conversationTask(conversationId);
        if (!value) throw problem(404, 'task_not_found');
        const enqueued = jobs.prioritize(value.nodeId);
        return json(res, enqueued ? 202 : 200, { taskId: value.nodeId, enqueued });
      }
      if (path === '/console/tasks' && req.method === 'GET')
        return json(res, 200, { rows: consoleTasks(store), waitingReplies: waitingReplies(store) });
      if (path === '/graph-ui' && req.method === 'GET') return json(res, 200, graphUi(store, onEvent));
      if (path === '/global-brief' && req.method === 'GET')
        return json(res, 200, store.row('meta', BRIEF_ID)?.data ?? null);
      if (path === '/global-brief/refresh' && req.method === 'POST') {
        if (!jobs?.refreshBrief) throw problem(503, '全局简报暂未配置');
        void jobs.refreshBrief(true);
        return json(res, 202, { ok: true, status: 'queued' });
      }
      if (path === '/priority-preferences' && req.method === 'GET') return json(res, 200,
        { preferenceText: store.row('meta', 'ctg:priority-settings:v1')?.data?.value?.preferenceText ?? '' });
      if (path === '/agent-ui' && req.method === 'GET') return json(res, 200, agentUi(store, url.searchParams.get('id'), !!closeHerdr));
      if (path === '/agent-settings' && req.method === 'GET') return json(res, 200, {
        ok: true, settings: store.row('meta', 'ctg:herdr-sources:v1')?.data?.value ?? { enabled: true, semanticNew: true },
      });
      if (path === '/agent-review' && req.method === 'GET') {
        const id = url.searchParams.get('id');
        const taskId = id && store.row('sessions', id)?.data?.nodeId;
        const task = taskId ? store.row('nodes', taskId)?.data ?? null : null;
        return json(res, 200, { taskId, task, waiting: task?.status === 'waiting', review: consoleReply(store, id),
          nativeAcceptance: closeHerdr ? nativeAcceptance(store, id) : null });
      }
      if (path === '/source-location' && req.method === 'GET') {
        const id = url.searchParams.get('id'), messageId = url.searchParams.get('message');
        const source = id && store.row('sessions', id)?.data;
        const message = source && messageId ? store.row('messages', JSON.stringify([id, messageId]))?.data : null;
        if (!source || (messageId && !message)) throw problem(404, 'source_not_found');
        return json(res, 200, { kind: source.source, url: message?.source?.conversationUrl || source.url,
          locator: message?.source?.locator ?? message?.locator });
      }
      if (path === '/task-context' && req.method === 'GET') {
        const context = taskContext(store, url.searchParams.get('id'));
        return context ? json(res, 200, { seq: store.now().seq, ...context }) : json(res, 404, { error: 'node_not_found' });
      }
      if (path === '/goal-pool' && req.method === 'GET') return json(res, 200, { channels: goalPool(store) });
      if (path === '/week-projects' && req.method === 'POST') {
        const { groups, since } = await payload(req, 32 * 1024);
        if (!Array.isArray(groups) || groups.length > 20 || !Number.isSafeInteger(since)) throw problem(400, 'invalid_groups');
        return json(res, 200, { groups: weekProjects(store, groups, since) });
      }
      if (path === '/overlay/dependencies' && req.method === 'GET') return json(res, 200, dependencyRows(store));
      if (path === '/overlay' && req.method === 'GET') return json(res, 200, overlayView(store));
      if (path === '/overlay/recovery' && req.method === 'GET') {
        const review = store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0
          AND id>='reviewed-reply:' AND id<'reviewed-reply;' ORDER BY id`);
        const since = store.clock() - 48 * 3600e3;
        const changes = store.readRows(`SELECT id,version,data FROM nodes WHERE deleted=0 AND status='completed'
          AND (json_extract(data,'$.reviewedAt')>0 OR json_extract(data,'$.acceptedAt')>=?)`, since);
        const awards = store.readRows(`SELECT id,version,data FROM rewards WHERE deleted=0
          AND id>='award:' AND id<'award;' AND json_extract(data,'$.coreIssued')=1
          AND (? OR COALESCE(json_extract(data,'$.entry.source'),'')='')
          ORDER BY json_extract(data,'$.issuedAt'),CASE WHEN json_extract(data,'$.source')='task-complete' THEN 1 ELSE 0 END,id`,
        Number(url.searchParams.get('rewardSchema') === '2'));
        return json(res, 200, { review, changes, awards });
      }
      if (path === '/daily-tasks' && req.method === 'POST') {
        const input = await payload(req, 1024 * 1024), { tasks } = input;
        if (!Array.isArray(tasks) || tasks.length > 250) throw problem(422, 'invalid_daily_tasks');
        if (store.guardCards && (fixture(input) || tasks.some(fixture))) throw problem(422, 'test_fixture_not_allowed');
        const at = store.clock(), ops = [], seen = new Set();
        for (const task of tasks) {
          const id = task?.node_id;
          if (!task?.daily_created || typeof id !== 'string' || !id.startsWith('daily:') || id.length > 500 ||
              seen.has(id) || store.row('nodes', id)) continue;
          seen.add(id);
          const title = String(task.title || '未命名任务').slice(0, 250), summary = String(task.summary || '').slice(0, 25_000);
          const priority = ['low','medium','high'].includes(task.user_priority) ? task.user_priority : '';
          ops.push({ entity: 'nodes', id, expectedVersion: 0, data: {
            id, type: 'Task', title, summary, status: task.completed ? 'completed' : 'unfinished',
            nodeStatus: task.completed ? 'resolved' : 'normal', parentId: null,
            visible: !task.completed, updatedAt: at, displayOrder: at + ops.length, source: { createdBy: 'daily', taskId: task.id },
            user: { title, summary, priority, focusflowTimeline: true, executionRoute: 'human',
              status: task.completed ? 'resolved' : 'normal', accepted: !!task.completed }, auto: {},
          } });
        }
        return json(res, 200, { ok: true, ...store.apply(ops) });
      }
      // 2026-11-21: tasks created in the FocusFlow overlay ("desktop:" ids). Before SG Core the old
      // extension imported them; after the 11-19 cutover nothing did, so new overlay tasks never got a
      // card (no 验收 button, no reward). Existing cards are never touched.
      if (path === '/desktop-tasks' && req.method === 'POST') {
        const input = await payload(req, 1024 * 1024), { tasks } = input;
        if (!Array.isArray(tasks) || tasks.length > 250) throw problem(422, 'invalid_desktop_tasks');
        if (store.guardCards && (fixture(input) || tasks.some(fixture))) throw problem(422, 'test_fixture_not_allowed');
        const at = store.clock(), ops = [], seen = new Set();
        const priority = store.row('meta', 'graph:priority')?.data?.value;
        let lastRank = Math.max(0, ...store.sidebar(false).pending.map(row => Number(row.queueRank) || 0));
        for (const task of tasks) {
          const id = task?.node_id;
          if (!task?.desktop_created || task.completed || task.hidden || typeof id !== 'string' ||
              !id.startsWith('desktop:') || id.length > 500 || seen.has(id)) continue;
          seen.add(id);
          let node = store.row('nodes', id)?.data;
          if (!store.row('nodes', id)) {
            const title = String(task.title || '未命名任务').slice(0, 250), summary = String(task.summary || '').slice(0, 25_000);
            const userPriority = desktopPriority(task.user_priority, task.priority_origin, pairedOverlay, id);
            const createdAt = Number.isFinite(task.created_at) ? Math.round(task.created_at * 1000) : at;
            const order = at + ops.length;
            node = { id, type: 'Task', title, summary, status: 'unfinished', nodeStatus: 'normal', parentId: null,
              visible: true, updatedAt: at, displayOrder: order,
              source: { createdAt, createdBy: 'desktop', taskId: String(task.id || '') },
              user: { type: 'Task', title, summary, parentId: null, order, priority: userPriority, status: 'normal',
                lockedFields: { type: true, title: true, summary: true, parentId: true, order: true, status: true },
                focusflowTimeline: true, executionRoute: 'human', keep: true, keepAt: at, desktopKeepApplied: true,
                messageRefs: [], updatedAt: at },
              auto: { status: 'normal' } };
            ops.push({ entity: 'nodes', id, expectedVersion: 0, data: node });
          }
          // The overlay's 要我处理 (and its 验收 button) reads these queue rows; the extension used to write them.
          if (node?.status === 'unfinished' && node.source?.createdBy === 'desktop' && !store.row('meta', 'reply:' + id)) {
            const row = desktopTaskRows({ nodes: { [id]: node }, priority })[0];
            if (row) ops.push({ entity: 'meta', id: 'reply:' + id, expectedVersion: 0,
              data: { value: { ...row, rank: Number.isFinite(row.rank) ? row.rank : null, queueRank: ++lastRank } } });
          }
        }
        return json(res, 200, { ok: true, created: ops.length, ...store.apply(ops) });
      }
      if (path === '/steps' && req.method === 'POST') {
        const result = writeSteps(store, await payload(req, 4 * 1024 * 1024));
        return json(res, result.ok ? 200 : 409, result);
      }
      if (path === '/card-states' && req.method === 'POST') {
        const { ids } = await payload(req, 256 * 1024);
        if (!Array.isArray(ids) || ids.length > 200 || !ids.every(id => typeof id === 'string' && id)) throw problem(422, 'invalid_card_ids');
        return json(res, 200, { states: cardStates(store, ids) });
      }
      if (path === '/desktop-focus' && req.method === 'POST') {
        const { nodeId } = await payload(req, 4096);
        if (!(nodeId === null || typeof nodeId === 'string' && store.row('nodes', nodeId)?.data))
          throw problem(404, 'node_not_found');
        const id = 'ui:desktop-focus', before = store.row('meta', id);
        if (before?.data?.nodeId !== nodeId)
          store.apply([{ entity: 'meta', id, expectedVersion: before?.version ?? 0, data: { nodeId } }]);
        if (nodeId && jobs) void jobs.ensureFresh(nodeId, 'focus').catch(onError);
        return json(res, 200, { ok: true });
      }
      if (path === '/models' && req.method === 'GET') {
        if (!models) throw problem(503, 'model_settings_unavailable');
        return json(res, 200, await models.read());
      }
      if (/^\/models\/[^/]+$/.test(path) && req.method === 'PUT') {
        if (!models) throw problem(503, 'model_settings_unavailable');
        return json(res, 200, await models.set(path.slice(8), await payload(req, 4096)));
      }
      if (path === '/usage' && req.method === 'GET') {
        const rows = usageRows(store);
        if (!req.headers.accept?.includes('text/html')) return json(res, 200, { rows });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
        return res.end(usagePage(rows));
      }
      if (path === '/usage' && req.method === 'POST') {
        recordUsage(store, await payload(req, 4096), store.clock(), models);
        return json(res, 200, { ok: true });
      }
      if (path === '/ensure-fresh' && req.method === 'POST') {
        if (!jobs) throw problem(503, 'scheduler_not_configured');
        const { taskId } = await payload(req, 4096);
        if (typeof taskId !== 'string' || !store.row('nodes', taskId)?.data) throw problem(404, 'node_not_found');
        void jobs.ensureFresh(taskId, 'focus').catch(onError);
        return json(res, 202, { ok: true });
      }
      if (path === '/tasks' && req.method === 'GET') return json(res, 200, store.taskList());
      if (path === '/subtree' && req.method === 'GET') {
        const tree = store.subtree(url.searchParams.get('id'));
        return tree ? json(res, 200, tree) : json(res, 404, { error: 'node_not_found' });
      }
      if (path === '/operation' && req.method === 'POST') {
        const started = measureOperation && performance.now();
        const data = await payload(req, 16 * 1024 * 1024);
        if (typeof data?.id !== 'string' || !data.id || !Array.isArray(data.ops) || data.ops.length > 512) throw problem(400, 'invalid_operation_envelope');
        if (store.guardCards && (fixture(data) || data.ops.some(op => fixture(op) || fixture(op?.data))))
          throw problem(422, 'test_fixture_not_allowed');
        checkPriorityWrites(store, data.ops);
        const hash = digestOf(JSON.stringify(data));
        const parsed = measureOperation && performance.now();
        const timings = measureOperation ? {} : undefined;
        beforeMeasuredOperation?.();
        if (data.expectedSeq !== undefined && !Number.isSafeInteger(data.expectedSeq)) throw problem(400, 'invalid_sequence');
        const seededInbox = data.completedInboxIds;
        if (seededInbox !== undefined && (!Array.isArray(seededInbox) || seededInbox.length > 512 ||
            seededInbox.some(id => typeof id !== 'string' || !id || id.length > 500)))
          throw problem(400, 'invalid_inbox_ids');
        const value = store.apply(data.ops, { groupId: data.groupId ?? null, receipt: { id: data.id, hash }, timings,
          atomic: data.atomic === true, expectedSeq: data.expectedSeq, seededInbox });
        if (!measureOperation) return json(res, 200, value);
        const send = performance.now();
        res.once('finish', () => measureOperation({ ...timings, http: parsed - started, reply: performance.now() - send }));
        return json(res, 200, value);
      }
      if (path === '/cards/find' && req.method === 'GET') {
        return json(res, 200, findCards(store, url.searchParams.get('q'), url.searchParams.get('accepted') === '1'));
      }
      if (path === '/interaction' && req.method === 'POST') {
        const command = await payload(req, 16 * 1024 * 1024);
        if (store.guardCards) checkInteraction(command);
        const p = command.payload;
        const closingWeb = command.type === 'presence' && p?.source === 'web' && p.state === 'closed';
        if (closingWeb) {
          const ignored = webCloseGate(store, command);
          if (ignored) return json(res, 200, { ok: true, ignored });
        }
        if (consoleOutbox && closingWeb) {
          const source = typeof p.conversationId === 'string' && store.row('sessions', p.conversationId)?.data;
          if (source?.nodeId && source.state !== 'closed') {
            try {
              const { requests } = await consoleOutbox.waits(source.nodeId);
              const ignored = webCloseGate(store, command);
              if (ignored) return json(res, 200, { ok: true, ignored, retry: ignored === 'unverified_close' });
              const receipts = [];
              for (const item of requests ?? []) {
                if (item.action !== 'wait' || item.id !== `task:${source.nodeId}`) continue;
                try {
                  const applied = applyInteraction(store, { type: 'SG_CONSOLE_REVIEW', id: item.request_id,
                    payload: { id: item.id, revision: item.revision, action: 'wait' } });
                  if (!applied.ok) throw problem(409, '任务已变化，请刷新后恢复');
                  receipts.push({ request_id: item.request_id, error: '' });
                } catch (error) {
                  if (error.status !== 409) throw error;
                  receipts.push({ request_id: item.request_id, error: error.message });
                }
              }
              if (receipts.length) void consoleOutbox.resolve(receipts).catch(onError);
            } catch (error) { onError(error); }
          }
        }
        if (command.type === 'SG_REBUILD_AUTO_RELATIONS') {
          if (!jobs) throw problem(503, 'scheduler_not_configured');
          const result = await jobs.rebuildRelations();
          return json(res, result.ok ? 200 : 409, result.ok ? result : { error: 'relations_not_rebuilt' });
        }
        if (command.type === 'SG_RUN_REORGANIZATION' && jobs) {
          void jobs.reorganize({ manual: true }).catch(onError);
          return json(res, 202, { ok: true, status: 'analyzing' });
        }
        if (command.type === 'SG_RUN_PRIORITY_REVIEW' && jobs) {
          void jobs.priority({ manual: true }).catch(onError);
          return json(res, 202, { ok: true, status: 'analyzing' });
        }
        if (command.type === 'SG_RUN_PENDING_SEMANTIC' && jobs) {
          jobs.tick();
          return json(res, 202, { ok: true });
        }
        if (closingWeb) {
          const ignored = webCloseGate(store, command);
          if (ignored) return json(res, 200, { ok: true, ignored, retry: ignored === 'unverified_close' });
        }
        const result = applyInteraction(store, command, { coldDirectory, extractSourceSteps, pairedOverlay });
        if (result.ok && jobs && (['SG_WAIT_CURRENT','SG_ACTIVATE_NODE','SG_REPARENT_NODE'].includes(command.type) ||
            command.type === 'SG_CONSOLE_REVIEW' && ['wait','resume'].includes(p?.action))) {
          const pick = command.payload ?? {};
          const nodeId = pick.nodeId ?? result.nodeId;
          const id = pick.conversationId ?? store.db.prepare('SELECT id FROM sessions WHERE node=? AND deleted=0 LIMIT 1').get(nodeId ?? '')?.id;
          if (id) void jobs.promote(id, command.type).catch(onError);
          if (nodeId && (command.type === 'SG_ACTIVATE_NODE' || p?.action === 'resume')) void jobs.ensureFresh(nodeId, 'focus').catch(onError);
        }
        return json(res, 200, result);
      }
      if (path === '/herdr/accept' && req.method === 'POST') {
        if (!closeHerdr) throw problem(503, 'herdr_close_not_configured');
        const { conversationId, revision, nodeId } = await payload(req, 4096);
        const checked = typeof conversationId === 'string' && nativeAcceptance(store, conversationId);
        if (!checked?.reviewable || checked.revision !== revision || checked.taskId !== nodeId || closing.has(conversationId))
          throw problem(409, 'herdr_review_changed');
        closing.add(conversationId);
        try {
          const before = store.row('sessions', conversationId).data;
          const { paneId, sessionId, terminalId } = before;
          const reply = await closeHerdr({ conversationId, paneId, sessionId, terminalId, confirmed: true });
          if (!reply?.closed) throw problem(409, 'herdr_close_unconfirmed');
          const after = store.row('sessions', conversationId)?.data;
          if (after?.sessionId !== sessionId || after?.terminalId !== terminalId || after?.paneId !== paneId ||
              after?.lastAnswerId !== before.lastAnswerId || after.nodeId !== nodeId ||
              !['idle','done','closed'].includes(after.state)) throw problem(409, 'herdr_review_changed');
          const result = applySource(store, { type: 'presence', coldDirectory, nativeTaskId: nodeId,
            payload: { source: 'herdr', conversationId, state: 'closed' } });
          return json(res, 200, result);
        } finally { closing.delete(conversationId); }
      }
      if (path === '/undo' && req.method === 'POST') {
        const { groupId, cardId, at, expectedSeq } = await payload(req, 4096);
        const result = typeof groupId === 'string' ? store.undoGroup(groupId) :
          typeof cardId === 'string' ? store.undoCard(cardId, at) : store.undoSince(at, expectedSeq);
        if (result && groupId && groupId === store.row('meta', 'round:last')?.data?.groupId) {
          const round = store.row('meta', 'round:last');
          store.apply([{ entity: 'meta', id: 'round:last', expectedVersion: round.version, data: null }]);
        }
        return json(res, result ? 200 : 404, result || { error: 'group_not_found_or_expired' });
      }
      throw problem(404, 'not_found');
    } catch (error) {
      if (!error.status) onError(error);
      else if (error.status !== 404 && (error.status !== 422 ||
        ['test_fixture_not_allowed','empty_card_not_allowed'].includes(error.message)))
        rejections.record({ event: 'request-rejected', status: error.status, reason: error.message,
          method: req.method, path: String(req.url).split('?')[0].slice(0, 80), origin: req.headers.origin ?? '',
          client: req.headers['x-sg-client'] === 'sg-extension' ? 'sg-extension' :
            /\b(?:Chrome|Chromium)\//.test(req.headers['user-agent'] ?? '') ? 'chromium' :
              /^Python-urllib\//.test(req.headers['user-agent'] ?? '') ? 'python-urllib' : 'unknown' });
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'service_error' });
      else res.end();
    }
  });
  const notify = () => { for (const schedule of clients) schedule(); };
  store.on('commit', notify);
  server.importRunning = () => imports.size > 0;
  server.once('close', () => { store.off('commit', notify); rejections.close(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const fromLauncher = process.env.SG_CORE_BOOTSTRAP;
  delete process.env.SG_CORE_BOOTSTRAP;
  const config = JSON.parse(fromLauncher || readFileSync(process.env.SG_CORE_CONFIG || join(ROOT, '.runtime', 'local.json'), 'utf8'));
  const secrets = [config.token, config.focusflow?.token, config.mobile?.token, config.taskquay?.token, config.minimalistSync?.token];
  const report = (error, modelContext) => {
    const secretFields = (value, secret = false) => typeof value === 'string' ? (secret ? [value] : []) :
      value && typeof value === 'object' ? Object.entries(value)
        .flatMap(([key, child]) => secretFields(child, secret || /token|api.?key|secret|password|authorization|cookie|credential/i.test(key))) : [];
    const models = modelContext && config.modelConfigPath && !config.models
      ? (() => { try { return JSON.parse(readFileSync(config.modelConfigPath, 'utf8')); } catch { return null; } })()
      : config.models;
    console.error(JSON.stringify({ event: 'service-error', name: error.name, code: error.code || '',
      stack: serviceStack(error),
      ...(modelContext && { ...modelContext, ...modelErrorLog(error, [...secrets, ...secretFields(models)]) }) }));
  };
  const store = new Store(config.database, { guardCards: true, journal: new Journal(config.journalDirectory, { onError: report }) });
  store.treeWire(true);
  store.warmGroups();
  const idleMs = makeIdleReader(config.python, report);
  const coldDirectory = config.coldDirectory ?? join(ROOT, '.runtime', 'cold');
  const ff = config.focusflow?.token && focusflowLink({
    ...config.focusflow,
  });
  let jobs, herdr, closeHerdr, baseline, models;
  const quickBaseline = () => baseline ??= readQuickBaseline(store,
    config.migrationDirectory ?? join(ROOT, '.runtime', 'migration'), config.legacyDirectory);
  if (config.modelConfigPath || config.models) {
    const settingsRead = () => config.models ?? JSON.parse(readFileSync(config.modelConfigPath, 'utf8'));
    const sol121 = config.sol121 === true ? sol121Endpoint() : undefined;
    models = modelRoles({ store, settingsRead, focusflow: ff, sol121: !!sol121 });
    const provider = await legacyModels(config.legacyDirectory, settingsRead, store,
      { vertexTokenRead: () => config.focusflow?.token, origin: config.focusflow?.origin, modelRoles: models, sol121 });
    jobs = makeAIJobs({ store, provider, idleMs, onError: report, inboxMs: config.inboxMs, quickBaseline,
      modelRoles: models, onUsage: data => console.log(JSON.stringify({ event: 'ai-usage', ...data })),
      onEvent: data => console.log(JSON.stringify({ ...data, at: new Date().toISOString() })),
      async queue() {
        const ranked = store.row('meta', 'graph:priority')?.data?.value?.orderedTaskIds?.slice(0, 3) ?? [];
        const local = ff ? await ff.queue().catch(error => (report(error), {})) : {};
        return { ranked, ...local };
      },
      steps: ff ? ff.steps : undefined,
      briefGoals: ff ? ff.briefGoals : undefined,
      notify: ff ? title => ff.notice(title, `model:${title}:${Math.floor(Date.now() / 7_200_000)}`) : undefined,
    });
  }
  if (config.taskquay) {
    herdr = herdrReader({ store, request: taskquayReader(config.taskquay), coldDirectory, onError: report });
    const taskquay = taskquayReader(config.taskquay, { allowClose: true });
    closeHerdr = async data => {
      const listed = await taskquay('/herdr/sessions', {});
      const session = listed.complete && listed.sessions?.find(row => row.id === data.conversationId);
      if (!session || childParent(session) || session.dormant || session.sessionClosed || session.open === false || session.sourceError ||
          !['idle','done'].includes(session.state) ||
          ['paneId','sessionId','terminalId'].some(key => session[key] !== data[key])) return { closed: false };
      return taskquay('/herdr/close', data);
    };
  }
  const server = makeServer({ store, token: config.token, legacy: config.legacyDirectory,
    allowedOrigin: config.allowedOrigins, migrationDirectory: config.migrationDirectory, migrationWorker: true,
    verifyPair(candidate, origin) {
      const local = config.focusflow?.token;
      return !origin && typeof local === 'string' && Buffer.byteLength(candidate) === Buffer.byteLength(local) &&
        timingSafeEqual(Buffer.from(candidate), Buffer.from(local));
    },
    jobs, models, coldDirectory, closeHerdr, onError: report, consoleOutbox: ff?.consoleOutbox, rewardReceipt: ff?.rewardReceipt,
    onEvent: data => console.log(JSON.stringify({ ...data, at: new Date().toISOString() })),
    extractSourceSteps: config.legacyDirectory &&
      (await import(pathToFileURL(join(config.legacyDirectory, 'source-steps.js')).href)).extractSourceSteps });
  const imported = () => !!store.db.prepare('SELECT 1 FROM imports LIMIT 1').get() && !server.importRunning();
  const minimalist = minimalistSync(store, config.minimalistSync, { onError: report,
    onEvent: data => console.log(JSON.stringify({ ...data, at: new Date().toISOString() })) });
  let activation;
  const activate = () => {
    if (activation || !imported()) return;
    activation = Promise.resolve().then(async () => {
      if (jobs) {
        const count = migrateQuickCursors(store, await quickBaseline());
        if (count) console.log(JSON.stringify({ event: 'quick-cursors-migrated', count }));
        jobs.start();
        if (resolve(config.database) === resolve(ROOT, '.runtime', 'sg.sqlite3')) {
          const fu7 = !store.row('meta', FOLLOWUP7_RETRY)?.data;
          const fu2c = !store.row('meta', FU2C_RECOVERY)?.data;
          const log = join(ROOT, '.port-dashboard-logs', 'sg-core.log');
          if ((fu7 || fu2c) && existsSync(log)) {
            const contents = readFileSync(log, 'utf8');
            if (fu7) {
              const result = requeueFollowup7(store, contents);
              if (result) console.log(JSON.stringify({ event: 'followup7-requeued', ...result }));
            }
            if (fu2c) {
              const result = requeueFu2c(store, contents);
              if (result) console.log(JSON.stringify({ event: 'fu2c-requeued', ...result }));
            }
          }
        }
      }
      void herdr?.start();
      void minimalist?.tick();
    }).catch(report);
  };
  store.on('commit', activate);
  store.on('migration-ready', activate);
  activate();
  await activation;
  const stopSnapshots = scheduleSnapshots(store, config.snapshotDirectory, report, { idleMs,
    canRun: () => !server.importRunning() });
  const stopWatchdog = scheduleWatchdog(store, coldDirectory, report, {
    canRun: () => !server.importRunning(),
    notify: info => {
      const id = 'notice:cold-archive';
      const before = store.row('meta', id);
      store.apply([{ entity: 'meta', id, expectedVersion: before?.version ?? 0,
        data: { ...info, archived: (before?.data?.archived ?? 0) + info.archived } }]);
      if (ff) void ff.notice(`SG 已归档 ${info.archived} 张旧卡`, `cold:${store.now().seq}`).catch(report);
    },
  });
  // 60s trim heartbeat (<5ms idle). Every 5 minutes also pull the existing mobile command queue
  // (async request timeout 5s); only received items cause local acceptance work.
  const timer = setInterval(() => {
    try {
      if (!server.importRunning()) store.trim(100);
      if (activation) void minimalist?.tick();
    } catch (error) { report(error); }
  }, 60_000); timer.unref();
  server.listen(config.port ?? 8789, '127.0.0.1', () => console.log(JSON.stringify({ event: 'listening', seq: store.now().seq })));
  const mobile = config.mobile && makeMobileServer(store, { ...config.mobile, onError: report });
  mobile?.listen(config.mobile.port, '127.0.0.1');
  async function close() {
    clearInterval(timer); stopSnapshots(); stopWatchdog(); store.off('commit', activate);
    store.off('migration-ready', activate);
    await Promise.allSettled([herdr?.close(), jobs?.close(), minimalist?.close()]);
    const servers = [server, mobile].filter(Boolean);
    await Promise.all(servers.map(instance => new Promise(resolve => {
      instance.close(resolve);
      instance.closeAllConnections();
    })));
    store.close();
  }
  process.once('SIGTERM', close); process.once('SIGINT', close);
}
