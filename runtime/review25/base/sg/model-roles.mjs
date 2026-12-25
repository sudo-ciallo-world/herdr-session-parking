import { SOL121, SOL_STOP } from './sol-responses.mjs';

const vertex = { route: 'Vertex（8767 中转）', model: 'gemini-3.8-flash', effort: 'low' };
const sol = { route: 'sub2api', model: 'gpt-6.2-sol' };
const terra = { route: 'sub2api', model: 'gpt-6.1-terra', effort: 'high' };
// 2026-12-10: AnyRouter only serves gpt-6.1-sol; quick uses it at high (xhigh stays for reorganization).
// 2026-12-10 later: high grew to 190 s+ and timed out twice; medium keeps quick under the timeout.
const quick121 = Object.freeze({ ...SOL121, effort: 'medium' });
const failoverId = 'reorg:sol-failover';
const definitions = {
  quick: { label: '快速整理', uses: ['quick', 'priority'] },
  reorganization: { label: '重整', uses: ['reorganization', 'brief'] },
  steps: { label: '细拆', uses: ['steps', 'refine', 'summary'] },
};
const selectionId = role => `model-role:${role}`;
const statusId = (role, { route, model, effort }) => `model-status:${role}:${route}:${model}:${effort}`;
const same = (a, b) => a?.route === b?.route && a?.model === b?.model && a?.effort === b?.effort;
const choose = (options, value) => options.find(option => same(option, value));
const roleFor = purpose => Object.keys(definitions).find(role => definitions[role].uses.includes(purpose));

export function modelFailure(status, code) {
  if (code === 'MODEL_REQUEST_FORMAT') return '请求格式不兼容';
  if (code === 'MODEL_INPUT_TOO_LARGE') return '输入超过上限';
  if (code === 'MODEL_REQUEST_TIMEOUT' || status === 408 || status === 504) return '请求超时';
  if (code === 'SOL_QUOTA' || status === 429) return '额度不足或请求过多';
  if (status === 401 || status === 403) return '授权或访问受限';
  if (status === 404) return '模型或通道不可用';
  if (status === 400 || status === 422) return '模型拒绝请求';
  if (status >= 500) return '上游服务异常';
  return '请求或结果解析失败';
}

export function modelRoles({ store, settingsRead, focusflow, sol121 = false }) {
  const problem = (status, message) => Object.assign(Error(message), { status });
  const solOptions = settings => {
    const api = settings?.reorganization?.api;
    return api?.model === sol.model && api.baseUrl && api.apiKeys?.some(Boolean)
      ? [...new Set([api.reasoningMode || 'high', 'high', 'medium'])].map(effort => ({ ...sol, effort }))
      : [];
  };
  function local(role, settings = settingsRead()) {
    const sols = solOptions(settings);
    const options = [...(role === 'quick' && focusflow ? [vertex] : []), ...(role === 'quick' && sols.length ? [terra] : []), ...sols];
    if (role === 'quick' && sol121) options.push(quick121);
    if (role === 'reorganization' && sol121) options.push(SOL121);
    const configured = choose(options, store.row('meta', selectionId(role))?.data) ?? options[0];
    const failover = role === 'reorganization' && sol121 && store.row('meta', failoverId)?.data;
    const active = failover && same(failover.from, configured) ? failover : null;
    return { selected: active ? SOL121 : configured, options, failover: active };
  }
  function stepOptions(settings) {
    const options = settings?.available ? ['high', 'medium'].map(effort => ({ ...sol, effort })) : [];
    return { selected: choose(options, settings?.selected), options };
  }
  async function steps(update) {
    if (!focusflow) return { options: [] };
    try {
      const value = await focusflow.modelSettings(update);
      return stepOptions(value);
    } catch (error) {
      if (error.code === 'FF_422') throw problem(422, 'invalid_model_option');
      throw problem(503, 'steps_model_settings_unavailable');
    }
  }
  function view(role, { selected, options, failover }) {
    const status = selected && store.row('meta', statusId(role, selected))?.data;
    return { ...definitions[role], route: null, model: null, effort: null, ...selected,
      options, lastOk: status?.lastOk ?? null, lastError: status?.lastError ?? null,
      ...(failover && { failover: { at: failover.at, message: failover.message } }) };
  }
  const meta = (id, data) => ({ entity: 'meta', id, expectedVersion: store.row('meta', id)?.version ?? 0, data });
  return {
    local,
    activateFallback(failed, at) {
      if (!sol121 || failed?.route !== sol.route || failed.model !== sol.model) return null;
      const active = local('reorganization');
      if (active.failover && same(active.failover.from, failed)) return { changed: false };
      if (!same(active.selected, failed)) return null;
      const message = 'Sol #120 用完，已改用 #121';
      store.apply([meta(failoverId, { from: active.selected, at, message })], { atomic: true });
      return { changed: true, message };
    },
    async read() {
      const tail = await steps();
      return { roles: { quick: view('quick', local('quick')),
        reorganization: view('reorganization', local('reorganization')), steps: view('steps', tail) } };
    },
    async set(role, value) {
      if (!Object.hasOwn(definitions, role)) throw problem(404, 'unknown_model_role');
      if (!value || Object.keys(value).length !== 3 || !['route', 'model', 'effort'].every(k => typeof value[k] === 'string'))
        throw problem(422, 'invalid_model_option');
      if (role === 'steps') {
        const saved = await steps(value);
        if (!saved.selected || !same(saved.selected, value)) throw problem(422, 'invalid_model_option');
        return { ok: true, role: view(role, saved) };
      }
      const old = local(role), data = choose(old.options, value);
      if (!data) throw problem(422, 'invalid_model_option');
      const id = selectionId(role);
      const resume = role === 'reorganization' && [failoverId, SOL_STOP].filter(key => store.row('meta', key)?.data);
      if (!same(data, old.selected) || resume?.length) {
        const ops = [meta(id, data), ...(resume || []).map(key => meta(key, null))];
        if (!store.apply(ops, { atomic: true }).results.every(r => r.ok))
          throw problem(409, 'model_settings_changed');
      }
      return { ok: true, role: view(role, { selected: data, options: old.options }) };
    },
    statusOp(entry, at) {
      const role = roleFor(entry.purpose);
      if (!role || entry.skipped) return null;
      const options = role === 'steps' ? ['high', 'medium'].map(effort => ({ ...sol, effort })) : local(role).options;
      const option = choose(options, entry);
      if (!option) return null;
      const id = statusId(role, option);
      const previous = store.row('meta', id);
      const time = new Date(at).toISOString();
      return { entity: 'meta', id, expectedVersion: previous?.version ?? 0, data: { ...previous?.data,
        ...(entry.ok ? { lastOk: time } : { lastError: modelFailure(entry.status, entry.code) }),
      } };
    },
  };
}
