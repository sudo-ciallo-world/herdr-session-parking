import { createHash, randomUUID } from 'node:crypto';
import { DAY } from './store.mjs';
import { quickContext, quickThrough } from './quick-context.mjs';
import { taskContext } from './task-context.mjs';
import { selectQuickBatch } from './quick-batches.mjs';
import { httpStatus, nextVertexReset } from './ai-diagnostics.mjs';
import { FOLLOWUP7_RETRY } from './followup7-recovery.mjs';
import { makeGlobalBrief } from './global-brief.mjs';
import { GRAPH_INPUT_BYTES, buildGraphContext, graphOperations, graphQueue, isArchitectureRoot, personalGraphSources } from './graph-reorganization.mjs';
import { graphFeedback, preserveMoves } from './priority-feedback.mjs';
import { SOL_STOP, solQuota } from './sol-responses.mjs';
import { activeCard, hiddenCard, protectedFromAutoAcceptance } from './acceptance.mjs';
import { placeholderTitle } from './interaction.mjs';

const MINUTE = 60_000, HALF_HOUR = 30 * MINUTE, PRIORITY_BATCH = 12;
const scopes = new Set(['quick','reorganization','priority','steps','refine','summary','brief']);
const ms = n => Math.max(0, Number(n) || 0);
const shortDate = at => new Date(at).toLocaleDateString('en-CA');
const berlinDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });
const keyFor = (...parts) => parts.join(':');
const row = (store, id) => store.row('meta', id)?.data;
const metaOp = (store, id, data) => ({ entity: 'meta', id, expectedVersion: store.row('meta', id)?.version ?? 0, data });
const pos = value => typeof value === 'string' ? value : '';
export const QUICK_PRIORITY_BACKFILL = 'ai:quick-priority-backfill:v1';
const QUICK_PRIORITY_BACKFILL_BATCH = 2, QUICK_PRIORITY_BACKFILL_LIMIT = 512;
const QUICK_PRIORITY_FIRST = [
  'session:herdr:claude:ZGZkYmM0NjYtMmZkYi00MGIwLWE1MDItMWRkNmZlMTNiNDc0',
  'session:herdr:claude:MGQxYTVlMjAtYTY4Ny00OWI4LTkzZDQtMWVlYzBmYTY0NTMx',
];

// Once quick has read the dialogue, title-only review must not take ownership back.
export function selectPriorityTasks(list, reviewed, mergedIds, { manual = false, known = new Set() } = {}) {
  return list.filter(({ id }) => reviewed?.items?.[id]?.source !== 'quick' && !mergedIds.has(id) &&
    (manual || !known.has(id) || !reviewed?.items?.[id]));
}

export function recordUsage(store, data, at = store.clock(), models) {
  if (!scopes.has(data.purpose) || !data.model || !data.callId) return;
  const day = berlinDay.format(at), id = keyFor('usage', day, data.model, data.purpose);
  if (store.getReceipt.get('usage:' + data.callId)) return;
  const before = row(store, id) ?? { day, model: data.model, purpose: data.purpose, count: 0, success: 0,
    failure: 0, input: 0, cache: 0, output: 0, cost: 0, duration: 0, priced: 0, skipped: 0, skippedEstimatedInput: 0 };
  const next = { ...before, count: before.count + 1, success: before.success + +!!data.ok,
    failure: before.failure + +(!data.ok && !data.skipped),
    input: before.input + ms(data.input), cache: before.cache + ms(data.cache), output: before.output + ms(data.output),
    skipped: (before.skipped ?? 0) + +!!data.skipped,
    skippedEstimatedInput: (before.skippedEstimatedInput ?? 0) + (data.skipped ? ms(data.estimatedInput) : 0),
    cost: before.cost + ms(data.cost), duration: before.duration + ms(data.duration),
    priced: (before.priced ?? 0) + +(typeof data.cost === 'number' && Number.isFinite(data.cost)) };
  const status = models?.statusOp(data, at);
  store.apply([metaOp(store, id, next), ...(status ? [status] : [])], { receipt: { id: 'usage:' + data.callId, hash: 'usage-event-v1' } });
}

export function usageRows(store) {
  return store.readRows(`SELECT id,version,data FROM meta WHERE deleted=0 AND id>='usage:' AND id<'usage;' ORDER BY id DESC LIMIT 1000`)
    .map(({ data }) => ({ ...data, averageMs: data.duration / data.count }));
}

export function makeAIJobs({ store, provider, queue = async () => ({}), steps = async () => {},
  idleMs = async () => 0, notify = async () => {}, inboxMs = HALF_HOUR,
  now = store.clock, onError = () => {}, onUsage = () => {}, onEvent = () => {},
  quickBaseline = async () => new Map(), briefGoals, briefPersonal, modelRoles,
  graphPersonal = personalGraphSources(), graphLimit, reorganizationLimit = 5 }) {
  const inflight = new Map(), reorg = { promise: null }, abort = new AbortController();
  let scheduled, maintenance;
  const quietEmpty = new Map();
  function enqueue(key, action) {
    if (inflight.has(key)) return inflight.get(key);
    const job = Promise.resolve().then(action).finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }
  const budgetId = 'ai:vertex-budget';
  const budgetUntil = settings => {
    if (provider.selection?.('quick')?.route === 'sub2api') return 0;
    const budget = row(store, budgetId);
    return budget?.settings === settings ? budget?.until ?? 0 : 0;
  };
  const budgetQuickId = id => 'ai:budget-quick:' + id;
  const sol = purpose => ['reorganization', 'brief'].includes(purpose);
  const solBudget = 'reorg:rolling-window', quotaKey = SOL_STOP;
  const window = () => (row(store, solBudget)?.attempts ?? []).filter(at => at > now() - 60 * MINUTE);
  const quota = () => {
    const stop = row(store, quotaKey);
    return stop?.settings === (provider.revision?.('reorganization') ?? '') ? stop : null;
  };
  let work;
  const graphWork = () => {
    if (work) return work;
    work = graphQueue(store);
    if (!row(store, 'reorg:queue-initialized')) {
      work.seed(row(store, 'ai:last-reorg')?.at ?? 0);
      store.apply([metaOp(store, 'reorg:queue-initialized', { at: now() })]);
    }
    return work;
  };
  const brief = briefGoals && makeGlobalBrief({ store, goals: briefGoals, personal: briefPersonal, now, onError,
    call: (input, onAttempt) => modelCall('brief', 'global_brief', input, onAttempt),
    model: () => provider.model('brief') });
  function failover(selected, status) {
    const fallback = modelRoles?.activateFallback?.(selected, new Date(now()).toISOString());
    if (fallback?.changed) onEvent({ event: 'sol-fallback', message: fallback.message, from: '#120', to: '#121', status });
    return fallback;
  }
  async function modelCall(purpose, key, input, onAttempt, attempt, retried = false) {
    if (abort.signal.aborted) return null;
    const selected = provider.selection?.(purpose);
    const model = selected?.model ?? provider.model(purpose);
    const id = keyFor('rest', model, key);
    const generation = row(store, `model:${model}`)?.generation ?? 0;
    const settings = provider.revision?.(purpose) ?? '';
    const stored = row(store, id);
    const previous = stored?.generation === generation && stored?.settings === settings ? stored : {};
    if (previous.until > now() || (!sol(purpose) && budgetUntil(settings) > now())) return null;
    if (sol(purpose)) {
      const attempts = window();
      if (quota() || attempts.length >= reorganizationLimit) return null;
      // Reserve synchronously before the provider can send. Crashes and failed requests count too.
      store.apply([metaOp(store, solBudget, { attempts: [...attempts, now()] })]);
    }
    onAttempt?.();
    const start = now(), callId = randomUUID();
    const workflow = input.mode ?? (purpose === 'quick' ? 'task-quick' : purpose);
    function note(usage, telemetry, outcome, status = null, code = null) {
      const at = now(), estimatedInput = telemetry?.estimatedInput;
      const entry = { input: usage?.input, cache: usage?.cache, output: usage?.output, cost: usage?.cost,
        route: selected?.route, effort: selected?.effort, model, purpose, callId, status, code, ok: outcome === 'ok',
        skipped: outcome === 'input-too-large', estimatedInput, duration: at - start };
      recordUsage(store, entry, at, modelRoles);
      onUsage({ ...entry, at: new Date(at).toISOString(), source: 'sg-core', workflow,
        ...(workflow === 'task-quick' && { taskId: key }),
        ...(attempt?.details ?? {}),
        route: telemetry?.route ?? entry.route, outcome, status });
    }
    let result;
    try {
      result = await provider.run(purpose, input, abort.signal, selected);
      if (result?.localOnly) return result;
      if (result) attempt?.validate?.(result);
      note(result?.usage, result?.telemetry, 'ok');
      if (previous.consecutive || stored) {
        store.apply([metaOp(store, id, null), metaOp(store, `model:${model}`, { generation: generation + 1 })]);
      } else {
        // Releasing other resting tasks does not scan or write each record.
        const hasRest = store.db.prepare(`SELECT 1 FROM meta WHERE deleted=0 AND id>=? AND id<? LIMIT 1`)
          .get(`rest:${model}:`, `rest:${model};`);
        if (hasRest) store.apply([metaOp(store, `model:${model}`, { generation: generation + 1 })]);
      }
      return result;
    } catch (error) {
      if (abort.signal.aborted) return null;
      const status = httpStatus(error);
      if (sol(purpose) && solQuota(error)) {
        const fallback = !retried && failover(selected, status);
        if (fallback) {
          note(error.billed, error.telemetry, 'quota-fallback', status, error.code);
          // A fallback is a second real attempt, with the same persistent sliding window.
          return modelCall(purpose, key, input, onAttempt, attempt, true);
        }
        note(error.billed, error.telemetry, 'quota-stop', status, error.code);
        if ((provider.revision?.(purpose) ?? '') === settings)
          store.apply([metaOp(store, quotaKey, { at: now(), model, settings, status })]);
        onError(error, { model, purpose, workflow, callId });
        return null;
      }
      if (error.code === 'MODEL_REQUEST_FORMAT' && purpose !== 'reorganization') {
        note(error.billed, error.telemetry, 'request-format', status, error.code);
        onError(error, { model, purpose, workflow, callId });
        return null;
      }
      if (error.code === 'MODEL_INPUT_TOO_LARGE') {
        if (error.inputSignature !== previous.inputSignature) {
          note({ cost: 0 }, error.telemetry, 'input-too-large');
          store.apply([metaOp(store, id, { generation, settings, consecutive: previous.consecutive ?? 0,
            until: 0, lastStatus: null, inputSignature: error.inputSignature })]);
          onError(error, { model, purpose, workflow, estimatedInput: error.estimatedInput });
        }
        return null;
      }
      if (status === 429 && error.vertexBudgetExhausted && !sol(purpose) && selected?.route !== 'sub2api') {
        const until = nextVertexReset(now());
        note(error.billed, error.telemetry, 'budget-exhausted', status);
        store.apply([metaOp(store, id, { generation, settings, consecutive: previous.consecutive ?? 0,
          until, lastStatus: status, reason: 'vertex-budget' }),
        metaOp(store, budgetId, { settings, until })]);
        onError(error, { model, purpose, workflow, retryAt: new Date(until).toISOString() });
        return null;
      }
      note(error.billed ?? result?.usage, error.telemetry ?? result?.telemetry, 'error', status, error.code);
      if (purpose === 'reorganization' && error.code === 'REORGANIZATION_OUT_OF_SCOPE' && attempt?.signature) {
        attempt.rejected = true;
        onError(error, { model, purpose, workflow, callId });
        return null;
      }
      const consecutive = (previous.consecutive ?? 0) + 1;
      const rest = consecutive < 3 ? 0 : Math.min(6 * 60 * MINUTE, HALF_HOUR * 2 ** Math.min(10, consecutive - 3));
      const failing = { generation, settings, consecutive, until: rest ? now() + rest : 0, lastStatus: status };
      const alertId = `notice:model:${model}`, alert = row(store, alertId) ?? {};
      const recent = Object.fromEntries(Object.entries(alert.recent ?? {}).filter(([, at]) => now() - at < 60 * MINUTE));
      if (rest) for (const id of attempt?.taskIds ?? [key]) recent[id] = now();
      const shouldNotify = rest && Object.keys(recent).length > 3 && now() - (alert.sentAt ?? 0) >= 120 * MINUTE;
      store.apply([metaOp(store, id, failing), ...(rest ? [metaOp(store, alertId, { recent,
        title: `检查 ${model} 是否可用`, sentAt: shouldNotify ? now() : alert.sentAt })] : [])]);
      if (shouldNotify) await notify(`检查 ${model} 是否可用`).catch(onError);
      onError(error, { model, purpose, workflow, callId });
      return null;
    }
  }
  async function ensureFresh(id, reason, { refreshSteps = true, priorityBackfill = false } = {}) {
    return enqueue('quick:' + id, async () => {
      const baseline = await quickBaseline(), mergedId = 'merged:' + id;
      const retryId = budgetQuickId(id);
      const results = [];
      let batches = 0, more = false, empty = false, skippedMessages = 0;
      for (let batch = 0; batch < 3 && !abort.signal.aborted; batch++) {
        const last = row(store, mergedId);
        let context = quickContext(store, id, last, baseline), historical = false;
        const needsPriority = row(store, 'graph:priority')?.value?.items?.[id]?.source !== 'quick';
        const reviewable = context && (!provider?.priorityTasks || provider.priorityTasks([context.nodes[0]]).length > 0);
        if (provider?.mergeTaskPriority && reviewable && !context.messages.length && batch === 0 && needsPriority &&
            (priorityBackfill || last?.at && !last.priorityBackfillAttempted)) {
          const evidence = taskContext(store, id, {}, 160, 80);
          context = { ...context, messages: evidence.messages, priorityBackfill: true, more: false };
          historical = true;
        }
        const began = now();
        if (!context || !context.messages.length) {
          empty = batch === 0;
          if (context?.ignored?.length) {
            more = context.more;
            skippedMessages += context.ignored.length;
            store.apply([metaOp(store, mergedId, { ...last, at: began, through: quickThrough(context, []) }),
              ...(more ? [metaOp(store, retryId, { reason })] : row(store, retryId) ? [metaOp(store, retryId, null)] : [])]);
            onEvent({ event: 'task-quick-skipped', taskId: id, reason: 'content-unchanged',
              trigger: reason, skippedMessages: context.ignored.length, more });
            if (more) continue;
          } else if (row(store, retryId)) store.apply([metaOp(store, retryId, null)]);
          break;
        }
        const chosen = selectQuickBatch(context, provider.estimateQuick && (messages => provider.estimateQuick(context, messages)));
        if (chosen.blocked) {
          onEvent({ event: 'quick-context-too-large', taskId: id });
          break;
        }
        const { messages } = chosen;
        if (chosen.truncated) onEvent({ event: 'quick-message-truncated', taskId: id, ...chosen.truncated });
        more = !historical && (context.more || messages.length < context.messages.length);
        const priorityBefore = store.row('meta', 'graph:priority');
        const result = await modelCall('quick', id, { ...context, messages, reason });
        if (!result) {
          if ((more || batches || budgetUntil(provider.revision?.() ?? '') > now()) && !row(store, retryId))
            store.apply([metaOp(store, retryId, { reason })]);
          break;
        }
        // 12-04: a quick merge only sees this task's subtree; keep new cards and its sessions inside it,
        // otherwise the task loses its own conversation (job radar V2 lost its session to a sibling on 12-01).
        const checked = checkedOps(store, context, result.ops, result.projected, id);
        const through = historical ? context.through : quickThrough(context, messages);
        more ||= !historical && !!quickContext(store, id, { through }, baseline, 0)?.more;
        let priority = null;
        if (result.taskPriority != null && provider.mergeTaskPriority) {
          priority = provider.mergeTaskPriority(priorityBefore?.data?.value, context, checked, result.taskPriority,
            { at: now(), model: provider.model('quick') });
          const conflict = (store.row('meta', 'graph:priority')?.version ?? 0) !== (priorityBefore?.version ?? 0);
          const stale = context.nodes.some(node => !node.contextOnly &&
            store.row('nodes', node.id)?.version !== node.version) ||
            Object.entries(context.sessionVersions).some(([source, version]) =>
              store.row('sessions', source)?.version !== version) ||
            messages.some(message => store.row('messages', message.id)?.version !== message.version);
          if (priority && (conflict || stale)) {
            onEvent({ event: 'quick-priority-conflict', taskId: id, priorityConflict: conflict, contextConflict: stale });
            break; // No structure, score or cursor from a stale scored response is committed.
          }
          if (!priority) onEvent({ event: 'quick-priority-invalid', taskId: id });
        }
        let saved;
        try {
          saved = store.apply([...checked, metaOp(store, mergedId, { at: began, through,
            priorityBackfillAttempted: true }),
            ...(priority ? [{ entity: 'meta', id: 'graph:priority', expectedVersion: priorityBefore?.version ?? 0,
              data: { value: preserveMoves(priorityBefore?.data?.value, priority) } }] : []),
            ...(more ? [metaOp(store, retryId, { reason })] : row(store, retryId) ? [metaOp(store, retryId, null)] : []),
            ...(refreshSteps ? [metaOp(store, 'ff:steps:' + id, { attempts: 0 })] : [])],
            { groupId: 'quick:' + randomUUID(), atomic: !!priority });
        } catch (error) {
          if (!priority || error.status !== 409) throw error;
          onEvent({ event: 'quick-priority-conflict', taskId: id, commitConflict: true,
            reason: error.message, entity: error.entity, target: error.target, expected: error.expected, version: error.version });
          break;
        }
        if (priority) onEvent({ event: 'quick-priority-applied', taskId: id, source: 'quick',
          tier: priority.items[id].importanceTier, reason: priority.items[id].reason, historical });
        results.push(...saved.results);
        batches++;
        if (!more || priorityBackfill) break;
      }
      if (refreshSteps && batches) await deliverSteps(id);
      onEvent({ event: 'task-quick-finished', taskId: id, reason, batches, more });
      return { updated: batches > 0, results, batches, more, empty, skippedMessages };
    });
  }
  function seedPriorityBackfill() {
    const saved = row(store, QUICK_PRIORITY_BACKFILL);
    if (saved) return saved;
    const priority = row(store, 'graph:priority')?.value;
    // One bounded initialization, persisted across restarts; never a full scan per heartbeat.
    const candidates = store.db.prepare(`SELECT id FROM nodes WHERE deleted=0 AND visible=1
      AND id>='session:herdr:' AND id<'session:herdr;'
      AND status<>'completed' AND json_extract(data,'$.user.accepted') IS NOT 1
      AND EXISTS (SELECT 1 FROM messages WHERE deleted=0
        AND source=json_extract(nodes.data,'$.source.conversationId'))
      ORDER BY id IN (?,?) DESC, CASE id WHEN ? THEN 0 WHEN ? THEN 1 ELSE 2 END,id LIMIT ?`)
      .all(...QUICK_PRIORITY_FIRST, ...QUICK_PRIORITY_FIRST, QUICK_PRIORITY_BACKFILL_LIMIT + 1);
    const pending = candidates.slice(0, QUICK_PRIORITY_BACKFILL_LIMIT).map(r => r.id)
      .filter(id => priority?.items?.[id]?.source !== 'quick');
    const value = { pending, attempts: {}, seededAt: now(), completed: 0, abandoned: 0,
      capped: candidates.length > QUICK_PRIORITY_BACKFILL_LIMIT, done: !pending.length };
    store.apply([metaOp(store, QUICK_PRIORITY_BACKFILL, value)]);
    if (pending.length) onEvent({ event: 'quick-priority-backfill-seeded', pending: pending.length,
      batchLimit: QUICK_PRIORITY_BACKFILL_BATCH, capped: value.capped });
    return value;
  }
  async function backfillPriority() {
    const initial = seedPriorityBackfill();
    if (initial.done || !provider.mergeTaskPriority) return;
    for (const id of initial.pending.slice(0, QUICK_PRIORITY_BACKFILL_BATCH)) {
      if (abort.signal.aborted) break;
      let value = row(store, QUICK_PRIORITY_BACKFILL);
      if (!value.pending.includes(id)) continue;
      const node = store.row('nodes', id);
      const valid = node?.data && (provider.priorityTasks?.([{ id, ...node }]) ?? [node]).length;
      let scored = row(store, 'graph:priority')?.value?.items?.[id]?.source === 'quick';
      if (valid && !scored) {
        try { await ensureFresh(id, 'priority-backfill', { refreshSteps: false, priorityBackfill: true }); }
        catch (error) { onError(error, { purpose: 'quick', workflow: 'task-quick', taskId: id }); }
      }
      if (abort.signal.aborted) break;
      scored ||= row(store, 'graph:priority')?.value?.items?.[id]?.source === 'quick';
      value = row(store, QUICK_PRIORITY_BACKFILL);
      const attempts = { ...value.attempts, [id]: (value.attempts[id] ?? 0) + 1 };
      const retire = scored || !valid || attempts[id] >= 3;
      const pending = retire ? value.pending.filter(task => task !== id) : value.pending;
      if (retire) delete attempts[id];
      store.apply([metaOp(store, QUICK_PRIORITY_BACKFILL, { ...value, pending, attempts,
        completed: value.completed + +scored, abandoned: value.abandoned + +(retire && !scored),
        done: !pending.length })]);
      onEvent({ event: 'quick-priority-backfill-progress', taskId: id, scored, remaining: pending.length, retired: retire });
    }
  }
  function deliverSteps(id) {
    return enqueue('steps:' + id, async () => {
      const key = 'ff:steps:' + id, pending = store.row('meta', key);
      if (!pending?.data || pending.data.after > now()) return;
      try {
        const result = await steps(id);
        store.apply([{ entity: 'meta', id: key, expectedVersion: pending.version, data: null }]);
        if (result?.recovered) onEvent({ event: 'ff-steps-recovered', taskId: id, queued: result.queued });
      } catch (error) {
        const attempts = (pending.data.attempts ?? 0) + 1;
        store.apply([{ entity: 'meta', id: key, expectedVersion: pending.version,
          data: attempts < 5 ? { attempts, after: now() + MINUTE * 2 ** (attempts - 1) } : null }]);
        onError(error);
      }
    });
  }
  async function promote(sessionId, reason) {
    const entry = store.row('sessions', sessionId);
    if (!entry?.data?.inbox || entry.data.state === 'closed' || entry.data.inboxAcceptedAt) return false;
    const isHerdr = entry.data.source === 'herdr';
    const realTitle = isHerdr && !placeholderTitle(entry.data.title) ? entry.data.title : '';
    let existing = null, existingId = null;
    if (realTitle) {
      for (const candidate of store.db.prepare(`SELECT id,data FROM sessions
        WHERE source='herdr' AND deleted=0 AND id<>? AND json_extract(data,'$.title')=? AND json_extract(data,'$.inbox') IS NOT 1
        ORDER BY state='closed',id LIMIT 20`).all(sessionId, realTitle)) {
        const matched = JSON.parse(candidate.data).nodeId;
        const found = matched && store.row('nodes', matched);
        if (found?.data && activeCard(found.data)) { existing = found; existingId = matched; break; }
      }
    }
    const nodeId = existingId || entry.data.nodeId;
    const ops = [{ entity: 'sessions', id: sessionId, expectedVersion: entry.version,
      data: { ...entry.data, nodeId, inbox: false, promotedAt: now(), promotionReason: reason } }];
    if (nodeId !== entry.data.nodeId) {
      const provisional = store.row('nodes', entry.data.nodeId);
      if (provisional?.data?.source?.conversationId === sessionId && !Object.keys(provisional.data.user ?? {}).length) {
        ops.push({ entity: 'nodes', id: entry.data.nodeId, expectedVersion: provisional.version,
          data: { ...provisional.data, visible: false, auto: { ...provisional.data.auto, mergedInto: nodeId } } });
      }
      const pending = row(store, `reply:${sessionId}`);
      if (pending?.value) ops.push(metaOp(store, `reply:${sessionId}`,
        { ...pending, value: { ...pending.value, nodeId, title: existing.data.title } }));
    }
    store.apply(ops);
    if (!existing && nodeId &&
        (!isHerdr || row(store, 'ctg:herdr-sources:v1')?.value?.semanticNew !== false))
      await ensureFresh(nodeId, 'promote');
    return true;
  }
  const ready = () => !quota() && window().length < reorganizationLimit;
  const resting = () => {
    const model = provider.model('reorganization'), rest = row(store, `rest:${model}:whole_graph`);
    return rest?.settings === (provider.revision?.('reorganization') ?? '') &&
      rest.generation === (row(store, `model:${model}`)?.generation ?? 0) && rest.until > now();
  };
  let recent = new Set();
  function reorganize({ all = false, retryIds = null, daily = false, manual = false } = {}) {
    if (reorg.promise) return reorg.promise;
    reorg.promise = (async () => {
      const work = graphWork();
      if (all && (!daily || !work.dayPending())) work.all(daily);
      if (retryIds?.length) work.add(retryIds);
      if ((!work.has() && !all && !manual) || !ready() || resting())
        return { processed: 0, quota: !!quota(), pending: work.has() };
      const q = await queue();
      if (abort.signal.aborted || !ready()) return { processed: 0 };
      const groupId = 'round:' + randomUUID(), began = now();
      const trigger = manual ? 'manual' : retryIds ? 'retry' : all ? 'all' : 'dirty';
      const priorityRow = store.row('meta', 'graph:priority');
      const priority = priorityRow?.data?.value ?? {};
      const pending = work.pending();
      const context = buildGraphContext(work.snapshot(), pending, { priority, queue: q, recent, limit: graphLimit,
        mode: manual || all || work.dayPending() ? 'graph_full' : 'graph_increment',
        materials: { brief: String(row(store, 'brief:global')?.text ?? '').slice(0, 6000),
          ...graphFeedback(store), personal: graphPersonal(),
          preference: String(row(store, 'ctg:priority-settings:v1')?.value?.preferenceText ?? '').slice(0, 2000) } });
      const selected = context.selected.length;
      const architecture = context.architecture;
      if (!selected && (!architecture || context.estimatedInput > (graphLimit ?? GRAPH_INPUT_BYTES))) {
        if (!architecture && !pending.length) return { processed: 0, pending: false };
        onEvent({ event: 'reorganization-input-blocked', estimatedInput: context.estimatedInput, pending: pending.length });
        return { processed: 0, pending: true };
      }
      const scope = architecture ? { projectRootsBefore: architecture.rootCount } : {};
      let calls = 0;
      const estimate = context.estimatedInput;
      onEvent({ event: 'reorganization-round-start', groupId, trigger, selected, pending: pending.length, estimatedInput: estimate, ...scope });
      store.apply([metaOp(store, 'graph:reorganization', { value: { status: 'analyzing', began, groupId, trigger, selected, ...scope } })]);
      const attempt = { taskIds: [...new Set(context.selected.map(item => item.root))],
        details: { groupId, trigger, selected, inputBytes: estimate, ...scope },
        validate: result => {
          if (architecture && !Object.hasOwn(result, 'graphPatch'))
            throw Object.assign(Error('顶层重整没有返回改挂方案'), { code: 'REORGANIZATION_BAD_OPS' });
          if (Object.hasOwn(result, 'graphPatch')) {
            result.plan = graphOperations(context, result.graphPatch, priority, {
              now: began, rankGraph: (state, get) => provider.rankGraph?.(state, get, context) ?? state,
            });
            result.checked = checkedOps(store, context, result.plan.ops, true);
            if (result.checked.length !== result.plan.ops.length)
              throw Object.assign(Error('整图重整改挂未通过校验'), { code: 'REORGANIZATION_BAD_OPS' });
          }
        } };
      const result = await modelCall('reorganization', 'whole_graph', { ...context.input, estimatedInput: estimate },
        () => { calls++; }, attempt);
      const finish = (data, ops = [], beforeCommit) => {
        const metrics = { groupId, trigger, selected, calls, ...scope, ...data };
        if (ops.length || beforeCommit) store.apply(ops, { groupId, atomic: true, beforeCommit });
        store.apply([metaOp(store, 'graph:reorganization', { value: {
          status: data.conflicts || data.failed ? 'error' : data.quota ? 'quota' : 'idle', groupId, ...scope, ...data,
        } })]);
        onEvent({ event: 'reorganization-round-finish', ...metrics });
        return metrics;
      };
      if (!result || abort.signal.aborted)
        return finish({ processed: 0, applied: 0, conflicts: 0, quota: !!quota(), ...(architecture && { failed: calls > 0 && !quota() }) });
      const plan = result.plan ?? { ops: result.ops ?? [], priority, moved: 0, projects: 0, changes: [], suppressed: 0 };
      const ops = result.checked ?? checkedOps(store, context, plan.ops, result.projected);
      const beforeNodes = new Map(context.nodes.map(node => [node.id, node]));
      if (ops.length !== plan.ops.length || ops.some(op => {
        if (op.entity !== 'nodes') return false;
        const before = beforeNodes.get(op.id)?.data;
        const after = op.data;
        return protectedFromAutoAcceptance(before) && (!after || hiddenCard(after) || after.visible === false ||
          after.status === 'completed' || after.user?.accepted === true ||
          (before.nodeStatus !== 'resolved' && after.nodeStatus === 'resolved'));
      }) ||
          (architecture && ([...work.snapshot().values()].filter(({ data }) => isArchitectureRoot(data)).length !== architecture.rootCount ||
            context.nodes.some(({ id, version }) => store.row('nodes', id)?.version !== version))) ||
          (plan.priority !== priority && (store.row('meta', 'graph:priority')?.version ?? 0) !== (priorityRow?.version ?? 0)) ||
          ops.some(op => (store.row(op.entity, op.id)?.version ?? 0) !== op.expectedVersion) ||
          ops.some(op => {
            const parent = op.data?.parentId, original = beforeNodes.get(op.id)?.data?.parentId;
            if (!parent || parent === original || !beforeNodes.has(parent)) return false;
            return store.row('nodes', parent)?.version !== beforeNodes.get(parent).version;
          })) return finish({ processed: 0, applied: 0, conflicts: 1 });
      const bag = new Set(pending.map(({ id }) => id)), selectedIds = new Set(context.selected.map(({ id }) => id));
      const touched = new Set(ops.filter(op => op.entity === 'nodes').map(op => op.id));
      const retry = row(store, FOLLOWUP7_RETRY);
      const nextRetry = retry?.taskIds?.filter(id => !selectedIds.has(id));
      const moves = plan.changes.length, moved = plan.moved, merged = plan.projects;
      const totals = { processed: selected, applied: touched.size, conflicts: 0, moved, merged,
        ...(architecture && { ...scope, projectRootsAfter: plan.rootCount }),
        moves, suppressedMoves: plan.suppressed, input: result.usage?.input ?? null };
      const applied = finish(totals, [...ops,
        ...(plan.priority !== priority ? [metaOp(store, 'graph:priority', { value: plan.priority })] : [])],
      () => {
        work.settle([...context.selected, ...[...touched].filter(id => !bag.has(id)).map(id => ({ id, rev: 0 }))], touched);
        work.add(context.deferred, true);
      });
      if (!architecture) recent = selectedIds;
      store.apply([metaOp(store, 'round:last', { groupId, at: now(), trigger, selected, calls, ...totals }),
        ...(retry && nextRetry.length !== retry.taskIds.length ? [metaOp(store, FOLLOWUP7_RETRY, { ...retry, taskIds: nextRetry })] : []),
        ...(!architecture && !work.has() ? [metaOp(store, 'ai:last-reorg', { at: began })] : [])]);
      return { ...applied, pending: work.has() };
    })().catch(error => {
      store.apply([metaOp(store, 'graph:reorganization', { value: { status: 'error' } })]);
      throw error;
    }).finally(() => { reorg.promise = null; });
    return reorg.promise;
  }
  function finishRetry(taskId) {
    const pending = row(store, FOLLOWUP7_RETRY);
    if (pending) store.apply([metaOp(store, FOLLOWUP7_RETRY, taskId
      ? { ...pending, taskIds: pending.taskIds.filter(id => id !== taskId) }
      : { ...pending, priority: false })]);
  }
  function logPriority(result, purpose) {
    onEvent({ event: 'priority-review-applied', notified: result.priority?.changes?.length ?? 0,
      suppressed: result.priority?.suppressedChanges ?? 0, reviewCount: result.priority?.reviewCount,
      model: provider.model(purpose), localOnly: !!result.localOnly, ...result.coverage });
  }
  async function priority({ manual = false } = {}) {
    return enqueue('priority', async () => {
      const last = row(store, 'ai:priority'), time = now(), settings = provider.revision?.() ?? '';
      // A run that left cards for later continues after 5 minutes instead of half an hour.
      if (!manual && last && time - last.at < (last.deferred ? 5 * MINUTE : HALF_HOUR) && !last.budgetPending) return false;
      const tasks = store.reviewTaskList?.() ?? store.taskList(true).tasks, list = provider.priorityTasks?.(tasks) ?? tasks;
      const signature = list.map(({ id }) => id).sort().join('\0');
      if (!manual && signature === last?.signature) return false;
      const prior = store.row('meta', 'graph:priority');
      const reviewed = prior?.data?.value;
      const known = new Set(last?.signature != null ? last.signature.split('\0') : reviewed?.reviewedTaskIds);
      const mergedIds = new Set(store.db.prepare(`SELECT substr(id,8) AS id FROM meta WHERE deleted=0
        AND id>='merged:' AND id<'merged;' AND json_extract(data,'$.at')>0`).all().map(r => r.id));
      const allChanged = selectPriorityTasks(list, reviewed, mergedIds, { manual, known });
      onEvent({ event: 'priority-review-selection', total: list.length, candidates: allChanged.length,
        skippedQuick: list.filter(({ id }) => reviewed?.items?.[id]?.source === 'quick' || mergedIds.has(id)).length });
      // 12-11: newest cards first, so fresh sessions get a rank before the old backlog.
      allChanged.sort((x, y) => (y.data?.updatedAt ?? 0) - (x.data?.updatedAt ?? 0));
      // Bound each review; remaining cards continue on the existing five-minute backlog schedule.
      const changedTasks = allChanged.slice(0, PRIORITY_BATCH);
      const deferred = new Set(allChanged.slice(PRIORITY_BATCH).map(({ id }) => id));
      const savedSignature = deferred.size ? list.map(({ id }) => id).filter(id => !deferred.has(id)).sort().join('\0')
        : signature;
      if (budgetUntil(settings) > time) {
        if (!last?.budgetPending) store.apply([metaOp(store, 'ai:priority',
          { at: time, signature: last?.signature ?? null, budgetPending: true })]);
        return false;
      }
      // Persist the attempt too so failures respect the same 30-minute cap.
      store.apply([metaOp(store, 'ai:priority', { at: time, signature: last?.signature ?? null })]);
      const result = await modelCall('priority', 'global', { tasks: list, changedTasks });
      if (!result) {
        if (budgetUntil(settings) > time) store.apply([metaOp(store, 'ai:priority',
          { at: time, signature: last?.signature ?? null, budgetPending: true })]);
        return false;
      }
      if ((store.row('meta', 'graph:priority')?.version ?? 0) !== (prior?.version ?? 0)) return false;
      // 12-11: cards the model skipped stay out of the saved signature so the next run (5 min) retries them.
      for (const id of result.missedIds ?? []) deferred.add(id);
      const finalSignature = deferred.size ? list.map(({ id }) => id).filter(id => !deferred.has(id)).sort().join('\0')
        : savedSignature;
      if (result.missedIds?.length || result.extraIds?.length) onEvent({ event: 'priority-review-partial',
        missed: result.missedIds?.length ?? 0, extra: result.extraIds?.length ?? 0,
        missedIds: result.missedIds?.slice(0, 10), extraIds: result.extraIds?.slice(0, 10) });
      store.apply([metaOp(store, 'graph:priority', { value: preserveMoves(reviewed, result.priority) }),
        metaOp(store, 'ai:priority', { at: time, signature: finalSignature, ...(deferred.size && { deferred: deferred.size }) })]);
      logPriority(result, 'priority');
      return true;
    });
  }
  // A transcript that was unreadable for days arrives with its original (old) times, so "newest reply is later than
  // the last merge" misses it. Text past the saved cursor is unread no matter how old it is (12-23).
  function unread(id) {
    for (const [source, cursor] of Object.entries(row(store, 'merged:' + id)?.through ?? {})) {
      if (!cursor?.captured?.[0]) continue;
      if (store.db.prepare(`SELECT 1 FROM messages WHERE source=? AND position>? AND deleted=0
        AND json_extract(data,'$.capturedAt')>=? LIMIT 1`).get(source, cursor.captured[1], cursor.captured[0])) return true;
    }
    return false;
  }
  // A merge that failed waits 2, 4, 8 … 60 minutes, so one stuck task neither burns a call a minute nor blocks the rest.
  const setbacks = new Map();
  const coolingDown = id => (setbacks.get(id)?.until ?? 0) > now();
  function noteOutcome(id, result) {
    if (!result || result.batches || result.empty) return setbacks.delete(id);
    const times = (setbacks.get(id)?.times ?? 0) + 1;
    setbacks.set(id, { times, until: now() + Math.min(60, 2 ** times) * MINUTE });
  }
  async function sweep(wait) {
      const time = now(), last = row(store, 'ai:last-tick');
      await backfillPriority();
      // Reuse the minute heartbeat; only one brief input check per 10 minutes (<50ms locally).
      // Input/output I/O stays asynchronous and does not hold the other jobs.
      void brief?.refresh();
      const refresh = store.db.prepare(`SELECT substr(id,10) AS id FROM meta
        WHERE deleted=0 AND id>='ff:steps:' AND id<'ff:steps;' AND coalesce(json_extract(data,'$.after'),0)<=?
        ORDER BY id LIMIT 10`).all(time);
      for (const { id } of refresh) await deliverSteps(id);
      const inbox = store.db.prepare(`SELECT id FROM sessions WHERE deleted=0 AND json_extract(data,'$.inbox')=1
        AND state<>'closed' AND json_extract(data,'$.openedAt')<=? ORDER BY json_extract(data,'$.openedAt') LIMIT 10`);
      for (const { id } of inbox.all(time - inboxMs)) await promote(id, 'age');
      if (budgetUntil(provider.revision?.() ?? '') <= time) {
        const delayed = store.readRows(`SELECT substr(id,17) AS id,version,data FROM meta
          WHERE deleted=0 AND id>='ai:budget-quick:' AND id<'ai:budget-quick;' ORDER BY meta.id LIMIT 10`);
        for (const { id, data } of delayed) {
          await ensureFresh(id, data.reason);
          if (budgetUntil(provider.revision?.() ?? '') > time) break;
        }
      }
      const due = store.db.prepare(`SELECT 1 FROM sessions
        LEFT JOIN meta ON meta.id='merged:'||sessions.node AND meta.deleted=0
        WHERE sessions.deleted=0 AND json_type(sessions.data,'$.latestReplyAt')='integer'
        AND json_extract(sessions.data,'$.latestReplyAt')<=?
        AND json_extract(sessions.data,'$.latestReplyAt')>coalesce(json_extract(meta.data,'$.at'),0)
        AND state NOT IN ('closed','unobserved') AND json_extract(sessions.data,'$.inbox') IS NOT 1 LIMIT 1`).get(time - 10 * MINUTE);
      if (due) {
        const q = await queue();
        for (const id of new Set([q.mainId, ...(q.queued ?? []), ...(q.ranked ?? [])].filter(Boolean))) {
          // Sessions bound anywhere in the task's subtree feed it (same scope as quickContext).
          const sources = taskContext(store, id, {}, 160, 0, true)?.sources ?? [];
          const latest = sources.length ? store.db.prepare(`SELECT max(json_extract(data,'$.latestReplyAt')) AS at
            FROM sessions WHERE deleted=0 AND id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(sources))?.at : null;
          // A reply that left nothing new to merge is not retried every minute until another reply arrives.
          if (!latest || quietEmpty.get(id) === latest || coolingDown(id)) continue;
          if (time - latest >= 10 * MINUTE && (latest > (row(store, 'merged:' + id)?.at ?? 0) || unread(id))) {
            const result = await ensureFresh(id, 'quiet-queue');
            noteOutcome(id, result);
            if (result?.empty) {
              if (quietEmpty.size >= 200) quietEmpty.clear();
              quietEmpty.set(id, latest);
            } else quietEmpty.delete(id);
          }
        }
        // 12-04: sessions bound outside the queue (thesis, side cards) had no automatic merge at all.
        // Merge where the session is already being read (nearest ancestor whose cursor holds it), so a
        // session re-bound to a child card is not re-read from the start; at most one task per minute.
        const handled = new Set([q.mainId, ...(q.queued ?? []), ...(q.ranked ?? [])].filter(Boolean));
        const loose = store.db.prepare(`SELECT id, json_extract(data,'$.nodeId') AS node,
            json_extract(data,'$.latestReplyAt') AS at FROM sessions
          WHERE deleted=0 AND json_type(data,'$.latestReplyAt')='integer'
          AND json_extract(data,'$.latestReplyAt') BETWEEN ? AND ? AND json_extract(data,'$.nodeId') IS NOT NULL
          AND state NOT IN ('closed','unobserved') AND json_extract(data,'$.inbox') IS NOT 1
          ORDER BY json_extract(data,'$.latestReplyAt') DESC LIMIT 40`).all(time - 3 * 24 * 60 * MINUTE, time - 10 * MINUTE);
        for (const { id: source, node, at } of loose) {
          let target = null;
          for (let cur = node, seen = new Set(); cur && !seen.has(cur); cur = store.row('nodes', cur)?.data?.parentId) {
            seen.add(cur);
            if (row(store, 'merged:' + cur)?.through?.[source]) { target = cur; break; }
          }
          target ??= store.row('nodes', node)?.data ? node : null;
          if (!target || handled.has(target) || quietEmpty.get(target) === at || coolingDown(target)) continue;
          handled.add(target);
          if (at <= (row(store, 'merged:' + target)?.at ?? 0) && !unread(target)) continue;
          const result = await ensureFresh(target, 'quiet-session');
          noteOutcome(target, result);
          if (result?.empty) {
            if (quietEmpty.size >= 200) quietEmpty.clear();
            quietEmpty.set(target, at);
          } else quietEmpty.delete(target);
          break;
        }
      }
      const budgetPriorityDue = row(store, 'ai:priority')?.budgetPending && budgetUntil(provider.revision?.() ?? '') <= time;
      const maintenanceDue = !last || time - last.at >= HALF_HOUR;
      const priorityRow = row(store, 'ai:priority');
      const deferredPriorityDue = Boolean(priorityRow?.deferred) && time - priorityRow.at >= 5 * MINUTE;
      const retry = row(store, FOLLOWUP7_RETRY);
      const retryPriority = retry?.priority && budgetUntil(provider.revision?.() ?? '') <= time;
      const daily = row(store, 'ai:daily');
      const fullDue = daily?.day !== shortDate(time) && (new Date(time).getHours() >= 4 ||
        maintenanceDue && await idleMs() >= HALF_HOUR);
      const graph = graphWork(), workDue = fullDue || retry?.taskIds?.length || graph.has();
      if (!maintenance && (budgetPriorityDue || deferredPriorityDue || maintenanceDue || retryPriority || workDue && ready() && !resting())) {
        maintenance = (async () => {
          if (workDue && ready() && !resting() && !abort.signal.aborted) {
            await reorganize({ all: fullDue, daily: fullDue, retryIds: retry?.taskIds?.length ? retry.taskIds : null });
            if (fullDue && !graph.dayPending() && !abort.signal.aborted)
              store.apply([metaOp(store, 'ai:daily', { day: shortDate(time) })]);
          }
          if (budgetPriorityDue || retryPriority || deferredPriorityDue && !maintenanceDue) await priority();
          if (retryPriority && !abort.signal.aborted && budgetUntil(provider.revision?.() ?? '') <= now()) finishRetry();
          if (!maintenanceDue || abort.signal.aborted) return;
          store.apply([metaOp(store, 'ai:last-tick', { at: time })]);
          if (!budgetPriorityDue && !retryPriority) await priority();
        })().catch(onError).finally(() => { maintenance = null; });
      }
      if (wait) await maintenance;
  }
  function tick({ wait = false } = {}) {
    if (abort.signal.aborted) return;
    scheduled ??= Promise.resolve().then(() => sweep(wait)).catch(onError).finally(() => { scheduled = null; });
    if (wait) return scheduled;
  }
  function rebuildRelations() {
    return enqueue('rebuild-relations', async () => {
      const { nodes, edges } = store.tree();
      const focusId = row(store, 'ui:focus')?.nodeId;
      const result = await modelCall('quick', 'rebuild-relations', { mode: 'rebuild_relations', nodes, edges, focusId });
      if (!result) return { ok: false };
      const original = new Map(edges.map(edge => [edge.id, edge]));
      const scoped = new Set(result.relationIds);
      const unchanged = new Set(nodes.filter(item => scoped.has(item.id) &&
        store.row('nodes', item.id)?.version === item.version).map(item => item.id));
      const operations = [];
      for (const id of new Set([...original.keys(), ...Object.keys(result.edges)])) {
        const before = original.get(id), after = result.edges[id] ?? null, pair = after ?? before?.data;
        if (!pair || before?.data?.user?.locked || !unchanged.has(pair.from) || !unchanged.has(pair.to) ||
            JSON.stringify(before?.data ?? null) === JSON.stringify(after)) continue;
        operations.push({ entity: 'edges', id, expectedVersion: before?.version ?? 0, data: after });
      }
      return { ok: true, ...store.apply(operations, { groupId: 'relations:' + randomUUID() }) };
    });
  }
  let timer;
  return { ensureFresh, prioritize(id) {
    if (inflight.has('quick:' + id)) return false;
    void ensureFresh(id, 'prioritize').catch(onError);
    return true;
  }, promote, reorganize, priority, tick, rebuildRelations, refreshBrief: brief?.refresh, start() {
    // 60s: indexed inbox time/clock checks, < 10ms without due work.
    graphWork();
    seedPriorityBackfill();
    // Honor a primary quota stop recorded before failover was deployed.
    const stopped = quota();
    const selected = stopped && provider.selection?.('reorganization');
    if (selected && stopped.model === selected.model) failover(selected, stopped.status);
    timer ??= setInterval(tick, MINUTE);
    timer.unref();
  }, async close() { clearInterval(timer); abort.abort(); await Promise.allSettled([...inflight.values(), reorg.promise, scheduled, maintenance, brief?.close()]); } };
}

function checkedOps(store, context, proposed, projected = false, scope = null) {
  if (projected) return checkedProjection(store, context, proposed, scope);
  const snap = new Map(context.nodes.map(value => [value.id, value]));
  const checked = [];
  for (const operation of proposed ?? []) {
    const source = snap.get(operation.id), current = source?.data;
    if (operation.entity !== 'nodes' || !current || source.contextOnly || !operation.data) continue;
    const next = { ...current }, auto = { ...current.auto };
    for (const field of ['title','summary','status']) {
      if (current.user?.lockedFields?.[field] || current.user?.[field] != null) continue;
      const value = pos(operation.data.auto?.[field] ?? (field === 'status' ? operation.data.nodeStatus : operation.data[field]));
      if (!value) continue;
      auto[field] = value;
      next[field === 'status' ? 'nodeStatus' : field] = value;
    }
    if (!Object.hasOwn(current.user ?? {}, 'parentId') && !current.user?.lockedFields?.parentId &&
        operation.data.parentId && snap.has(operation.data.parentId) && operation.data.parentId !== operation.id) {
      let parent = operation.data.parentId;
      const seen = new Set([operation.id]);
      while (parent && !seen.has(parent)) { seen.add(parent); parent = store.row('nodes', parent)?.data?.parentId; }
      if (!parent) { next.parentId = operation.data.parentId; auto.parentId = operation.data.parentId; }
    }
    next.auto = auto;
    checked.push({ entity: 'nodes', id: source.id, expectedVersion: source.version, data: next });
  }
  return checked;
}

// Two tasks can read one conversation, and the model then proposes a card the other task already has. A quick merge
// sees only its own subtree, so that id looked new, failed the whole atomic write and was retried every minute
// (387 discarded merges by 12-23). Same conversation or already deleted: skip it. Same id by chance: new id.
function withoutTakenIds(store, context, proposed, snapshot, scope) {
  const talks = new Set(context.sources), dropped = new Set(), renamed = new Map();
  for (const op of proposed ?? []) {
    if (op.entity !== 'nodes' || !op.data || snapshot.has(op.id)) continue;
    const live = store.row('nodes', op.id);
    if (!live) continue;
    const refs = [...live.data?.auto?.messageRefs ?? [], ...live.data?.user?.messageRefs ?? []];
    const id = `${op.id}_${createHash('sha1').update(scope).digest('hex').slice(0, 8)}`;
    if (!live.data || refs.some(ref => talks.has(ref?.conversationId)) || store.row('nodes', id)) dropped.add(op.id);
    else renamed.set(op.id, id);
  }
  if (!dropped.size && !renamed.size) return proposed;
  const to = id => renamed.get(id) ?? id;
  return proposed.filter(op => !(op.entity === 'nodes' && dropped.has(op.id)) &&
    !(op.entity === 'edges' && op.data && (dropped.has(op.data.from) || dropped.has(op.data.to)))).map(op => {
    if (op.entity === 'sessions') return { ...op, nodeId: to(op.nodeId) };
    if (!op.data) return op;
    if (op.entity === 'edges') return { ...op, data: { ...op.data, from: to(op.data.from), to: to(op.data.to) } };
    if (op.entity !== 'nodes') return op;
    const under = id => dropped.has(id) ? scope : to(id);
    const parentId = under(op.data.parentId), auto = op.data.auto && 'parentId' in op.data.auto
      ? { ...op.data.auto, parentId: under(op.data.auto.parentId) } : op.data.auto;
    return { ...op, id: to(op.id), data: { ...op.data, id: to(op.data.id), parentId, ...(auto && { auto }) } };
  });
}

function checkedProjection(store, context, proposed, scope = null) {
  const snapshot = new Map(context.nodes.map(row => [row.id, row]));
  const edgeVersions = new Map(context.edges.map(row => [row.id, row.version]));
  if (scope) proposed = withoutTakenIds(store, context, proposed, snapshot, scope);
  const admitted = new Map(), checked = [], rejected = new Set();
  const liveNodes = new Map();
  function liveNode(id) {
    if (!liveNodes.has(id)) liveNodes.set(id, store.row('nodes', id));
    return liveNodes.get(id);
  }
  for (const op of proposed ?? []) {
    if (op.entity !== 'nodes' || !op.data || op.data.id !== op.id) continue;
    const before = snapshot.get(op.id), live = liveNode(op.id);
    if (before?.contextOnly || before?.data.source?.createdBy === 'desktop') continue;
    const write = { ...op, expectedVersion: before?.version ?? 0 };
    if ((live?.version ?? 0) === write.expectedVersion) admitted.set(op.id, write);
    else { checked.push(write); rejected.add(op.id); } // Keep the conflict in the receipt.
  }
  const readNode = id => admitted.get(id)?.data ?? liveNode(id)?.data ?? null;
  const keep = id => !rejected.has(id) && Boolean(readNode(id));
  const invalid = [];
  for (const [id, write] of admitted) {
    let parent = write.data.parentId;
    const seen = new Set([id]);
    let valid = true;
    while (parent) {
      if (seen.has(parent)) { valid = false; break; }
      seen.add(parent);
      const node = readNode(parent);
      if (!node) { valid = false; break; }
      parent = node.parentId;
    }
    if (!valid) invalid.push(id);
  }
  for (const id of invalid) { admitted.delete(id); rejected.add(id); }
  const inScope = id => {
    const seen = new Set();
    for (let at = id; at && !seen.has(at); at = readNode(at)?.parentId) {
      if (at === scope) return true;
      seen.add(at);
    }
    return false;
  };
  if (scope) for (const [id, write] of admitted)
    if (id !== scope && !inScope(id)) admitted.set(id, { ...write, data: { ...write.data, parentId: scope } });
  checked.push(...admitted.values());
  for (const op of proposed ?? []) {
    if (op.entity === 'edges') {
      const row = store.row('edges', op.id), expectedVersion = edgeVersions.get(op.id) ?? 0;
      if (expectedVersion === 0 && row) continue;
      const edge = op.data ?? row?.data;
      if (edge && (!keep(edge.from) || !keep(edge.to))) continue;
      checked.push({ ...op, expectedVersion });
    } else if (op.entity === 'sessions') {
      const source = store.row('sessions', op.id), expectedVersion = context.sessionVersions[op.id];
      if (!source?.data || !Number.isSafeInteger(expectedVersion) || !keep(op.nodeId) ||
          rejected.has(source.data.nodeId) || scope && !inScope(op.nodeId)) continue;
      checked.push({ entity: 'sessions', id: op.id, expectedVersion, data: { ...source.data, nodeId: op.nodeId } });
    }
  }
  return checked;
}
