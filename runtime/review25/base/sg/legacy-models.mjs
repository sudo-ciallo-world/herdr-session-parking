import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { feedbackPrompt, preserveMoves } from './priority-feedback.mjs';
import { briefResponse, renderBrief } from './global-brief.mjs';
import { GRAPH_INPUT_BYTES, graphPromptFor, graphSchema } from './graph-reorganization.mjs';
import { SOL121, solResponses } from './sol-responses.mjs';

const browserFree = row => ({
  id: row.id, type: row.data.type, title: row.data.title, summary: row.data.summary, status: row.data.nodeStatus,
  parent_id: row.data.parentId, order: row.data.displayOrder, user_locked: !!row.data.user?.locked,
  user_locked_fields: Object.keys(row.data.user?.lockedFields ?? {}),
  context_only: row.contextOnly === true || row.data.source?.createdBy === 'desktop',
});

export function completedForModel(data) {
  return !data.user?.frozen && !data.user?.waiting && !['waiting', 'parked', 'frozen'].includes(data.nodeStatus) &&
    data.status !== 'waiting' && ['completed', 'resolved', 'done'].some(state => [data.status, data.nodeStatus].includes(state));
}

const oneLine = (value, limit) => [...String(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, limit).join('');
const compactCard = ({ id, data }, { count = 0, titles = [] } = {}) => ({ id, type: data.type, title: data.title,
  summary: [oneLine(data.summary, 80), count && `已完成子项 ${count} 个` +
    (titles.length ? `：${titles.join('、')}` : '')].filter(Boolean).join('；') });

function completedChildren(store, root, keep) {
  const query = store.db.prepare(`SELECT id,title,status,json_extract(data,'$.nodeStatus') AS nodeStatus,
    json_extract(data,'$.user.frozen') AS frozen,json_extract(data,'$.user.waiting') AS waiting
    FROM nodes WHERE deleted=0 AND parent=? ORDER BY json_extract(data,'$.displayOrder'),id`);
  const todo = [root], seen = new Set(todo), titles = [];
  for (const id of todo) for (const child of query.all(id)) {
    if (seen.has(child.id) || keep?.has(child.id) ||
        !completedForModel({ ...child, user: { frozen: child.frozen, waiting: child.waiting } })) continue;
    seen.add(child.id);
    todo.push(child.id);
    if (child.title && titles.length < 3) titles.push(oneLine(child.title, 60));
  }
  return { count: todo.length - 1, titles };
}

function quickGraph(store, context) {
  const byId = new Map(context.nodes.map(row => [row.id, row]));
  const folded = new Set(), keptParents = new Set();
  // Keep ancestors of unfinished cards so their branch remains referable.
  for (const row of context.nodes) {
    if (completedForModel(row.data)) continue;
    for (let id = row.data.parentId; byId.has(id) && !keptParents.has(id); id = byId.get(id).data.parentId)
      keptParents.add(id);
  }
  for (const row of context.nodes) {
    if (!completedForModel(row.data) || row.id === context.root || row.contextOnly || keptParents.has(row.id)) continue;
    let parent = byId.get(row.data.parentId), anchor, seen = new Set([row.id]);
    while (parent && !seen.has(parent.id) && completedForModel(parent.data)) {
      anchor = parent.id; seen.add(parent.id);
      if (parent.id === context.root || parent.contextOnly || keptParents.has(parent.id)) break;
      parent = byId.get(parent.data.parentId);
    }
    if (!anchor) continue;
    folded.add(row.id);
  }
  const ids = new Set(context.nodes.filter(row => !folded.has(row.id)).map(row => row.id));
  const nodes = context.nodes.filter(row => ids.has(row.id)).map(row =>
    completedForModel(row.data) ? compactCard(row, completedChildren(store, row.id, ids)) : {
      ...browserFree(row), user_priority: row.data.user?.priority, user_priority_rank: row.data.user?.priorityRank,
      user_goal_channel: row.data.user?.goalChannel === 'werkstudent' ? 'job' : row.data.user?.goalChannel,
    });
  const edges = context.edges.filter(({ data }) => ids.has(data.from) && ids.has(data.to)).map(row => row.data);
  return { nodes, edges, binding: { task_id: context.root } };
}

function quickInput(context, graph, messages = context.messages) {
  const conversation = messages[0]?.source ?? context.sources[0] ?? context.root;
  return { local_graph: graph, task_priority_task_id: context.root,
    ...(context.priorityBackfill && { priority_backfill: true }),
    conversation: { id: conversation, current_binding: { task_id: context.root } },
    new_messages: messages.map(({ data, quickText }) => ({
      id: data.originalId, role: data.role ?? data.source?.role, text: quickText ?? originalText(data),
    })) };
}

const originalText = data => String(data.text ?? data.source?.text ?? '');
function reorganizationEvidence(messages) {
  // Keep the evidence within the shared byte budget even with 250 long messages.
  const limit = Math.min(24_000, Math.floor(144_000 / Math.max(1, messages.length)));
  return messages.map(({ id, data, source, position }) => {
    const body = originalText(data);
    const text = body.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
    return { conversation_id: source ?? data.sourceId, message_id: data.originalId ?? id,
      role: data.role ?? data.source?.role, order: position,
      chunks: text ? [{ start: 0, end: text.length, total_chars: body.length, text, facts: [] }] : [] };
  });
}
export const FAST_INPUT_LIMIT = 60_000;

const toUsage = result => {
  const usage = result?.usage ?? {};
  const input = usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens;
  const cache = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? usage.cachedTokens;
  const output = usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens;
  if (result?.provider === 'vertex' && Number.isFinite(input)) {
    const billedOutput = Math.max(output ?? 0, (usage.totalTokens ?? input) - input);
    const cached = cache ?? 0;
    // Same estimate as the 8767 relay; thinking can be outside completion_tokens.
    const cost = ((input - cached) * 0.75 + cached * 0.075 + billedOutput * 3.75) / 1e6;
    return { input, cache: cached, output: billedOutput, cost: +cost.toFixed(6) };
  }
  return { input, cache, output, cost: usage.estimated_cost ?? usage.estimatedCost };
};

const SOURCE = '8767-vertex';
function fastRequestOptions(signal, fastRoute) {
  const telemetry = { route: fastRoute ?? SOURCE };
  return { telemetry, options: { signal, fastRoute, inspectRequest(body) {
    if (signal?.aborted) return;
    const request = JSON.stringify(body);
    const estimatedInput = telemetry.estimatedInput = Math.ceil(Buffer.byteLength(request, 'utf8') / 3);
    if (estimatedInput > FAST_INPUT_LIMIT) throw Object.assign(new Error('快速通道估算输入超过 60000 token，未发送'), {
      code: 'MODEL_INPUT_TOO_LARGE', estimatedInput,
      inputSignature: createHash('sha256').update(request).digest('hex'),
    });
  } } };
}

export async function legacyModels(directory, settingsRead, store, { vertexTokenRead = () => '', origin, modelRoles, sol121 } = {}) {
  const use = name => import(pathToFileURL(join(directory, name)).href);
  const [{ semanticAdapter, analyzeEndpointForTest }, { assertReorganizationScope, boundReorganizationInput },
    graphCore, { applyPriorityReview, applyReorganization, recomputePriorityOrder },
    { priorityOrderInput, orderedPriorityReview }] = await Promise.all([
    use('semantic-adapter.js'), use('reorganization-safety.js'), use('graph-core.js'), use('priority-core.js'),
    use('reorganization-batches.js'),
  ]);
  const { applySemanticPatch, effectiveType, effectiveStatus, effectiveTitle, effectiveSummary, effectiveParentId,
    effectiveOrder, isNodeHidden, isNodeInActiveTaskScope } = graphCore;
  // 12-04: priority-core only reviews "Task" nodes in one flat list. Real work Projects (not the
  // project:reorg:* category containers) and Tasks nested under categories are reviewed too, so the
  // review graph sees each of them as a top-level Task.
  function reviewNode(data) {
    if (!data) return data;
    const user = { ...(data.user ?? {}), parentId: null };
    if (effectiveType(data) === 'Project') user.type = 'Task';
    return { ...data, type: effectiveType(data) === 'Project' ? 'Task' : data.type, user,
      auto: { title: data.title, summary: data.summary, status: data.nodeStatus,
        parentId: data.parentId, order: data.displayOrder, ...data.auto } };
  }
  function priorityTasks(rows) {
    const nodes = new Map(rows.map(row => [row.id, row.data]));
    return rows.filter(row => {
      const kind = effectiveType(row.data);
      if (kind !== 'Task' && !(kind === 'Project' && !String(row.id).startsWith('project:reorg:'))) return false;
      const seen = new Set();
      let id = row.id;
      while (id && !seen.has(id)) {
        seen.add(id);
        if (!nodes.has(id)) nodes.set(id, store.row('nodes', id)?.data);
        const data = nodes.get(id);
        if (!data) break;
        if (data.visible === false || isNodeHidden(data) || data.user?.accepted ||
            (['Task', 'Project'].includes(effectiveType(data)) &&
              (data.status === 'completed' || effectiveStatus(data) === 'resolved'))) return false;
        id = effectiveParentId(data) ?? data.parentId;
      }
      return true;
    });
  }
  const preference = () => store.row('meta', 'ctg:priority-settings:v1')?.data?.value?.preferenceText ?? '';
  const priorityFeedback = () => store.readRows ? feedbackPrompt(store) : '';
  const quickMaterials = context => ({ ...quickInput(context, quickGraphFor(context)),
    preference_text: preference(), priority_feedback: priorityFeedback() });
  function mergeTaskPriority(previous, context, operations, value, { at, model } = {}) {
    const tiers = ['high', 'medium', 'low'];
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        value.id != null && value.id !== context.root ||
        !tiers.includes(value.importance_tier) || !tiers.includes(value.urgency_tier) ||
        !['werkstudent', 'job', 'thesis', 'side', 'growth', 'none'].includes(value.goal_channel) ||
        !['keep', 'exclude'].includes(value.decision) || typeof value.reason !== 'string' ||
        !value.reason.trim() || value.reason.length > 1200 || !/[\u3400-\u9fff]/u.test(value.reason)) return null;
    const ids = [...new Set([...(previous?.reviewedTaskIds ?? []), ...(previous?.orderedTaskIds ?? []),
      ...Object.keys(previous?.items ?? {}), context.root])];
    const nodes = Object.fromEntries(ids.flatMap(id => {
      const data = store.row('nodes', id)?.data;
      return data ? [[id, data]] : [];
    }));
    for (const entry of context.nodes) nodes[entry.id] = entry.data;
    for (const op of operations) if (op.entity === 'nodes' && op.data) nodes[op.id] = op.data;
    const root = nodes[context.root];
    if (!root || !priorityTasks([{ id: context.root, data: root }]).length) return null;
    const allTaskIds = priorityTasks(ids.filter(id => nodes[id]).map(id => ({ id, data: nodes[id] }))).map(r => r.id);
    for (const [id, data] of Object.entries(nodes))
      if (['Task', 'Project'].includes(effectiveType(data))) nodes[id] = reviewNode(data);
    const graph = { nodes, edges: {}, priority: structuredClone(previous), bindings: {}, now: {} };
    const old = previous?.items?.[context.root] ?? {};
    const item = { id: context.root, rank: old.rank ?? ids.length, priority_layer: old.priorityLayer,
      suggested_route: old.suggestedRoute, execution_plan: old.executionPlan,
      waiting: !!root.user?.waiting || root.status === 'waiting',
      ...Object.fromEntries(['importance_tier', 'urgency_tier', 'goal_channel', 'decision', 'reason'].map(key => [key, value[key]])) };
    const applied = applyPriorityReview(graph, { tasks: [item] }, {
      taskIds: [context.root], allTaskIds, model, goalChannelMode: 'full',
    });
    const priority = (applied.graph ?? applied).priority;
    priority.items[context.root] = { ...priority.items[context.root], source: 'quick', scoredAt: at };
    return priority;
  }
  const graphs = new WeakMap();
  const quickGraphFor = context => {
    if (!graphs.has(context.nodes)) graphs.set(context.nodes, quickGraph(store, context));
    return graphs.get(context.nodes);
  };
  const fastSettings = settings => ({ ...settings, backup: { ...settings?.backup,
    headers: { ...settings?.backup?.headers, 'X-Session-Graph-Token': vertexTokenRead(), ...(origin && { Origin: origin }) } } });
  const roleFor = purpose => ['reorganization', 'brief'].includes(purpose) ? 'reorganization' : 'quick';
  const selection = (purpose, settings) => modelRoles?.local(roleFor(purpose), settings).selected;
  // 2026-12-10: quick/priority may run on #121 AnyRouter through the same direct Responses path as sub2api.
  const quick121 = option => option?.route === SOL121.route;
  const viaAnyRouter = (settings, option, key) => ({ ...settings, reorganization: { ...settings.reorganization, provider: 'api',
    api: { ...settings.reorganization?.api, baseUrl: sol121?.baseUrl ?? 'https://anyrouter.top/v1', protocol: 'responses',
      apiKey: undefined, apiKeys: [key], model: option.model, reasoningMode: option.effort, fast: false,
      // 2026-12-10: AnyRouter quick runs took 100-190 s and then hit 240 s; use the adapter's 300 s cap.
      requestTimeoutMs: 300000 } } });
  const directRoute = option => option?.route === 'sub2api' || quick121(option) ? 'sub2api' : undefined;
  const configured = (settings, option) => option?.route === 'sub2api' ? { ...settings,
    reorganization: { ...settings.reorganization, api: { ...settings.reorganization.api,
      model: option.model, reasoningMode: option.effort } } } : settings;
  // A legacy provider call can otherwise fan out across keys and retry the service tier.
  const oneSolRequest = config => {
    const field = config.provider === 'local' ? 'local' : 'api';
    const endpoint = config[field] ?? {};
    const keys = Array.isArray(endpoint.apiKeys) ? endpoint.apiKeys :
      typeof endpoint.apiKeys === 'string' ? endpoint.apiKeys.split(/\r?\n/) : [endpoint.apiKey];
    return { ...config, [field]: { ...endpoint, apiKey: undefined, apiKeys: keys.map(key => key?.trim()).filter(Boolean).slice(0, 1),
      ...(endpoint.protocol !== 'responses' && { fast: false }) } };
  };
  const patchOps = (ctx, graph, snapshot) => {
    const ops = [], before = new Map(ctx.nodes.map(row => [row.id, row]));
    const edgeBefore = new Map(ctx.edges.map(row => [row.id, row]));
    const children = new Map();
    for (const row of ctx.nodes) children.set(row.data.parentId, (children.get(row.data.parentId) ?? 0) + 1);
    for (const [id, node] of Object.entries(graph.nodes)) {
      const prior = before.get(id), old = prior?.data;
      if (prior?.contextOnly || old?.source?.createdBy === 'desktop' ||
          JSON.stringify(node) === JSON.stringify(snapshot.nodes[id])) continue;
      if (node.auto?.mergedInto && prior?.childCount > (children.get(id) ?? 0)) {
        throw Error('Model replacement would move children outside its batch');
      }
      ops.push({ entity: 'nodes', id, data: { ...node, type: effectiveType(node), nodeStatus: effectiveStatus(node),
        parentId: effectiveParentId(node) ?? null, displayOrder: effectiveOrder(node),
        title: effectiveTitle(node), summary: effectiveSummary(node),
        status: old?.status ?? 'unfinished', visible: (old?.visible ?? true) && !isNodeHidden(node),
        updatedAt: store.clock() } });
    }
    for (const id of new Set([...edgeBefore.keys(), ...Object.keys(graph.edges)])) {
      const data = graph.edges[id] ?? null;
      if (JSON.stringify(data) === JSON.stringify(snapshot.edges[id] ?? null)) continue;
      ops.push({ entity: 'edges', id, data });
    }
    for (const [id, binding] of Object.entries(graph.bindings)) {
      if (binding.taskId && binding.taskId !== ctx.bindings[id]?.taskId && ctx.sources.includes(id))
        ops.push({ entity: 'sessions', id, nodeId: binding.taskId });
    }
    return ops;
  };
  return {
    globalOrder: true,
    priorityTasks,
    mergeTaskPriority,
    rankGraph(state, get) {
      const ids = [...new Set([...(state.reviewedTaskIds ?? []), ...Object.keys(state.items)])];
      const nodes = Object.fromEntries(ids.flatMap(id => {
        const node = get(id) ?? store.row('nodes', id)?.data;
        return node && node.visible !== false && !node.user?.accepted && node.status !== 'completed' ? [[id, reviewNode(node)]] : [];
      }));
      return recomputePriorityOrder({ nodes, edges: {}, priority: { ...state,
        reviewedTaskIds: ids.filter(id => Object.hasOwn(nodes, id)) } }).priority;
    },
    model: purpose => selection(purpose)?.model ?? (roleFor(purpose) === 'reorganization' ? 'Sol 6.2' : 'gemini-3.8-flash'),
    selection,
    revision(purpose = 'quick') {
      const settings = settingsRead();
      const option = selection(purpose, settings);
      const overridden = option && (roleFor(purpose) === 'quick' ? option.route === 'sub2api' || quick121(option) :
        option.route === SOL121.route || option.effort !== (settings?.reorganization?.api?.reasoningMode || 'high'));
      return createHash('sha256').update(JSON.stringify(overridden ? [settings, option] : settings)).digest('hex');
    },
    estimateQuick(context, messages) {
      const settings = settingsRead(), option = selection('quick', settings);
      const ready = quick121(option) ? viaAnyRouter(settings, option, 'sk-estimate-only') : configured(settings, option);
      return semanticAdapter.estimateIncrement({ ...quickMaterials(context),
        ...quickInput(context, quickGraphFor(context), messages) },
        fastSettings(ready), { fastRoute: directRoute(option) });
    },
    async run(purpose, context, signal, selected) {
      const base = settingsRead(), option = selected ?? selection(purpose, base);
      const useSol = purpose === 'reorganization' || purpose === 'brief';
      const settings = !useSol && quick121(option)
        ? viaAnyRouter(base, option, await (sol121?.readKey ?? (() => { throw Error('#121 未启用'); }))(signal))
        : configured(base, option);
      if (useSol && !settings?.reorganization) throw Error('Sol configuration unavailable');
      const api = settings?.reorganization?.api;
      const endpoint = useSol && sol121 && (option?.route === SOL121.route ? sol121 : api?.protocol === 'responses' && {
        baseUrl: api.baseUrl, model: api.model, effort: api.reasoningMode || 'high', timeout: api.requestTimeoutMs,
        readKey: () => oneSolRequest(settings.reorganization).api.apiKeys[0],
      });
      const prepared = useSol ? settings : fastSettings(settings);
      const fast = useSol ? null : fastRequestOptions(signal, directRoute(option));
      if (fast && quick121(option)) fast.telemetry.route = SOL121.route;
      let billed;
      const analyzeFast = async (method, input) => {
        const result = await semanticAdapter[method](input, prepared, fast.options);
        billed = toUsage(result);
        return result;
      };
      try {
      if (purpose === 'reorganization' && ['graph_full','graph_increment'].includes(context.mode)) {
        const { estimatedInput, ...input } = context;
        const bytes = Buffer.byteLength(JSON.stringify(input), 'utf8');
        if (bytes > GRAPH_INPUT_BYTES) throw Object.assign(Error('整图重整输入超出上限'), { code: 'REORGANIZATION_INPUT_LIMIT' });
        const telemetry = { estimatedInput: estimatedInput ?? bytes, route: option?.route };
        try {
          const result = endpoint ? await solResponses(endpoint, input, {
            signal, systemPrompt: graphPromptFor(input), maxTokens: 24000,
          }) : await analyzeEndpointForTest(oneSolRequest(prepared.reorganization), input, {
            signal, systemPrompt: graphPromptFor(input), schema: graphSchema, schemaName: 'sg_graph_reorganization',
            maxTokens: 24000,
          });
          billed = toUsage(result);
          return { graphPatch: result.patch, usage: billed, telemetry };
        } catch (error) { error.telemetry = telemetry; throw error; }
      }
      if (purpose === 'brief') {
        const result = endpoint ? await solResponses(endpoint, context.materials, { signal, ...briefResponse })
          : await semanticAdapter.generateGlobalBrief(context.materials,
          { ...prepared, reorganization: oneSolRequest(prepared.reorganization) }, { signal });
        billed = toUsage(result);
        return { text: renderBrief(result.patch), model: result.model, usage: billed,
          ...(endpoint && { telemetry: { route: option?.route } }) };
      }
      if (useSol && option?.route === SOL121.route) throw Error('#121 只用于整图重整和全局简报');
      if (context.mode === 'rebuild_relations') {
        const graph = { nodes: Object.fromEntries(context.nodes.map(row => [row.id, row.data])),
          edges: Object.fromEntries(context.edges.map(row => [row.id, row.data])), bindings: {}, view: {}, now: {} };
        const included = context.nodes.filter(({ data }) => isNodeInActiveTaskScope(graph, data));
        const ids = new Set(included.map(row => row.id));
        const selected = context.edges.filter(({ data }) => ids.has(data.from) && ids.has(data.to));
        const result = await analyzeFast('analyzeIncrement', {
          mode: 'rebuild_relations',
          instruction: 'Return the complete AUTO relationship set for these semantic nodes. Do not add or update nodes.',
          graph: { focus_node_id: ids.has(context.focusId) ? context.focusId : '',
            nodes: included.map(browserFree),
            edges: selected.map(({ data: { from, to, type } }) => ({ from, to, type })) },
        });
        if (!Array.isArray(result.patch?.add_edges)) throw Error('Model did not return relationships');
        for (const { id, data } of selected) if (!data.user?.locked) delete graph.edges[id];
        const patch = { add_edges: result.patch.add_edges.filter(edge => ids.has(edge?.from) && ids.has(edge?.to)) };
        const applied = applySemanticPatch(graph, patch);
        return { relationIds: [...ids], edges: applied.graph.edges, usage: billed, telemetry: fast.telemetry };
      }
      if (purpose === 'priority' || context.mode === 'global_order') {
        const priority_feedback = feedbackPrompt(store);
        const active = priorityTasks(context.tasks);
        const changed = context.changedTasks && new Set(context.changedTasks.map(row => row.id));
        const previous = store.row('meta', 'graph:priority')?.data?.value;
        const current = previous?.items ?? {};
        const selected = purpose === 'priority' ? active.filter(row => !changed || changed.has(row.id))
          : active.filter(({ id }) => ['high', 'medium', 'low'].includes(current[id]?.aiImportanceTier));
        const selectedIds = new Set(selected.map(({ id }) => id));
        const tasks = selected.map(row => purpose === 'priority' && completedForModel(row.data)
          ? compactCard(row, completedChildren(store, row.id, selectedIds)) : ({ ...browserFree(row),
          user_priority: row.data.user?.priority,
          user_priority_rank: row.data.user?.priorityRank,
        })).map(task => purpose === 'priority' ? { ...task, type: 'Task',
          ...(task.type !== 'Task' && { original_type: task.type }),
          ...(Object.hasOwn(task, 'context_only') && { context_only: false }) } : task);
        const graph = { nodes: Object.fromEntries(active.map(row => [row.id, reviewNode(row.data)])), edges: {},
          priority: previous, bindings: {}, now: {} };
        if (context.mode === 'global_order') {
          if (!tasks.length) return { localOnly: true };
          const byId = new Map(active.map(row => [row.id, row]));
          const reviews = [{ tasks: tasks.map(task => {
            const item = current[task.id] ?? {};
            return { id: task.id, importance_tier: item.aiImportanceTier, urgency_tier: item.urgencyTier,
              decision: item.decision, waiting: byId.get(task.id)?.data.status === 'waiting',
              goal_channel: item.goalChannel, reason: item.reason };
          }) }];
          const input = priorityOrderInput({ tasks, preference_text: preference(), priority_feedback }, reviews, 1);
          const result = await semanticAdapter.analyzeReorganization(input,
            { ...prepared, reorganization: oneSolRequest(prepared.reorganization) }, { signal });
          billed = toUsage(result);
          const ordered = orderedPriorityReview(reviews, result.patch?.order);
          const applied = applyPriorityReview(graph, ordered, { taskIds: tasks.map(row => row.id),
            allTaskIds: active.map(row => row.id) });
          return { priority: (applied.graph ?? applied).priority, usage: billed };
        }
        const previous_review = { items: Object.fromEntries(tasks.filter(({ id }) => current[id]).map(({ id }) => {
          const item = current[id];
          return [id, { importance_tier: item.aiImportanceTier, urgency_tier: item.urgencyTier,
            decision: item.decision, goal_channel: item.goalChannel }];
        })) };
        const result = tasks.length && await analyzeFast('analyzePriority', { mode: 'priority_review',
          preference_text: preference(), ...(priority_feedback && { priority_feedback }),
          tasks, previous_review, open_conversations: [] });
        // 12-11: the model often drops or mangles a few ids; keep the valid ones instead of throwing the whole batch away.
        let patch = result?.patch ?? {}, reviewed = tasks, missedIds = [], extraIds = [];
        const coverage = { requested: tasks.length, returned: 0, applied: 0, missed: tasks.length, extra: 0,
          duplicateIds: 0, missingIds: 0, invalidTiers: 0,
          shape: Array.isArray(patch.tasks) ? 'tasks-array' : 'missing-tasks' };
        if (result) {
          const want = new Set(tasks.map(row => row.id)), seen = new Set();
          const entries = Array.isArray(patch.tasks) ? patch.tasks : [];
          coverage.returned = entries.length;
          const kept = entries.filter(item => {
            const id = String(item?.id || '');
            if (!id) { coverage.missingIds++; return false; }
            if (!want.has(id)) { extraIds.push(id); return false; }
            if (seen.has(id)) { coverage.duplicateIds++; return false; }
            if (!['high', 'medium', 'low'].includes(item?.importance_tier)) { coverage.invalidTiers++; return false; }
            seen.add(id); return true;
          });
          missedIds = tasks.map(row => row.id).filter(id => !seen.has(id));
          Object.assign(coverage, { applied: kept.length, missed: missedIds.length, extra: extraIds.length });
          if (!kept.length) throw Object.assign(Error(`优先级评审没有可用结果（漏 ${missedIds.length}，多 ${extraIds.length}；` +
            `返回 ${coverage.returned}，形状 ${coverage.shape}，缺ID ${coverage.missingIds}，重复 ${coverage.duplicateIds}，档位无效 ${coverage.invalidTiers}）`),
          { code: 'PRIORITY_REVIEW_EMPTY', coverage });
          patch = { ...patch, tasks: kept };
          reviewed = tasks.filter(row => seen.has(row.id));
        }
        const applied = applyPriorityReview(graph, patch, { taskIds: reviewed.map(row => row.id),
          allTaskIds: active.map(row => row.id) });
        return { priority: (applied.graph ?? applied).priority, usage: billed, telemetry: fast.telemetry, localOnly: !result,
          missedIds, extraIds, coverage };
      }
      const graph = { nodes: Object.fromEntries(context.nodes.map(row => [row.id, row.data])),
        edges: Object.fromEntries(context.edges.map(row => [row.id, row.data])),
        bindings: context.bindings, now: {}, view: {}, conversationIds: context.sources };
      const inputEdges = context.edges.filter(row => graph.nodes[row.data.from] && graph.nodes[row.data.to])
        .map(row => row.data);
      const snapshot = structuredClone(graph);
      if (purpose === 'quick') {
        const input = quickMaterials(context);
        const result = await analyzeFast('analyzeIncrement', input);
        const applied = applySemanticPatch(structuredClone(graph), result.patch, { conversationId: input.conversation.id });
        return { projected: true, ops: patchOps(context, applied.graph, snapshot),
          taskPriority: result.patch?.task_priority, usage: billed, telemetry: fast.telemetry };
      }
      const nodes = context.nodes.map(row => {
        const refs = row.data.user?.messageRefs ?? store.row('meta', 'refs:' + row.id)?.data?.refs ??
          row.data.auto?.messageRefs ?? [];
        return { ...browserFree(row), message_refs: Array.isArray(refs) ? refs
          .filter(ref => ref?.conversationId && ref?.messageId)
          .map(ref => ({ conversation_id: ref.conversationId, message_id: ref.messageId })) : [] };
      });
      const input = boundReorganizationInput({ mode: 'focused_reorganization', preference_text: preference(),
        priority_feedback: priorityFeedback(),
        batch: { phase: 'structure', index: 1, count: 1 },
        graph: { nodes, edges: inputEdges }, tasks: nodes.filter(node => node.id === context.root),
        open_conversations: context.sources.map(id => ({ id, binding: { task_id: context.root } })),
        source_evidence: reorganizationEvidence(context.messages) });
      const priorityBefore = store.row('meta', 'graph:priority');
      const result = await semanticAdapter.analyzeReorganization(input,
        { ...prepared, reorganization: oneSolRequest(prepared.reorganization) }, { signal });
      billed = toUsage(result);
      // Root-only priority is committed by the caller together with this structure.
      const patch = { ...result.patch };
      const taskPriority = patch.priority_review?.tasks?.find(item => item?.id === context.root);
      delete patch.priority_review;
      const scope = { nodeIds: nodes.filter(node => !node.context_only).map(node => node.id),
        edgeIds: inputEdges.map(edge => edge.id), conversationIds: context.sources };
      assertReorganizationScope(graph, patch, scope);
      const applied = applyReorganization(graph, patch, scope);
      const organized = applied.graph ?? applied;
      for (const annotation of [...(patch.update_nodes ?? []),
        ...(patch.splits ?? []).flatMap(split => split.new_nodes ?? [])]) {
        const node = Object.hasOwn(organized.nodes, annotation.id) && organized.nodes[annotation.id];
        if (!node || !['Question', 'Hypothesis'].includes(effectiveType(node)) || isNodeHidden(node) ||
            node.user?.locked || node.user?.lockedFields?.category || node.user?.lockedFields?.optional) continue;
        const category = typeof annotation.category === 'string' && annotation.category.trim().slice(0, 120);
        if (category) node.auto.category = category;
        if (typeof annotation.optional === 'boolean') node.auto.optional = annotation.optional;
      }
      const operations = patchOps(context, organized, snapshot);
      const priority = mergeTaskPriority(priorityBefore?.data?.value, context, operations, taskPriority,
        { at: store.clock(), model: option?.model });
      return { projected: true, ops: [...operations, ...(priority ? [{ entity: 'meta', id: 'graph:priority',
        expectedVersion: priorityBefore?.version ?? 0,
        data: { value: preserveMoves(priorityBefore?.data?.value, priority) } }] : [])],
        taskPriority, atomic: !!priority, usage: billed };
      } catch (error) {
        if (billed) error.billed = billed;
        if (fast) {
          error.telemetry = fast.telemetry;
          error.billed = billed ?? (error.usage && toUsage({ provider: fast.telemetry.route === SOURCE ? 'vertex' : 'api',
            usage: error.usage }));
        }
        throw error;
      }
    },
  };
}
