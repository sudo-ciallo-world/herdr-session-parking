const TASKQUAY = "ctg:taskquay:v1";
const FOCUSFLOW = "ctg:focusflow:v1";
const agentRoutes = {
  SG_AGENT_INPUT: "/herdr/input",
  SG_AGENT_REPLY: "/herdr/reply",
  SG_AGENT_REPLY_RESOLVE: "/herdr/reply/resolve",
  SG_TQ_STATE: "/state",
};
const recorderRoutes = {
  SG_FF_DAILY_STATUS: "daily-state",
  SG_FF_DAILY_SHOW: "show-plan",
  SG_FF_RECORDER_SHOW: "show",
  SG_FF_PHONE_PAIR: "pair-code",
};
const taskActions = new Set(["SG_FF_STATUS", "SG_FF_SYNC", "SG_FF_CONNECT", "SG_FF_PLAN", "SG_FF_ACTION"]);
const executionOrigin = "http://127.0.0.1:8767/api/session-graph";

export function localActions({ storage, permissions, core, fetcher = fetch }) {
  let executionCache;
  async function request(url, tokenHeader, token, data, timeout) {
    if (!token || !await permissions.contains({ origins: ["http://127.0.0.1/*"] }))
      throw Error("本机服务尚未配对或缺少权限");
    const response = await fetcher(url, { method: "POST", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(timeout), headers: { "Content-Type": "application/json", [tokenHeader]: token },
      body: JSON.stringify(data) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false)
      throw Error(typeof body.detail === "string" ? body.detail :
        typeof body.error === "string" ? body.error : `本机服务返回 ${response.status}`);
    return { ...body, ok: true };
  }
  return function run(type, payload) {
    if (taskActions.has(type)) return (async () => {
      const cfg = (await storage.get(FOCUSFLOW))[FOCUSFLOW];
      const credential = cfg?.focusflowSyncDisabled ? null : cfg?.token;
      if (!credential) return { ok: true, connected: false, state: { tasks: [] } };
      const post = (path, data = {}, timeout = 5000) =>
        request(executionOrigin + path, "X-Session-Graph-Token", credential, data, timeout);
      const readState = async () => {
        const cached = executionCache && executionCache.instanceId === cfg.instanceId ? executionCache.state : null;
        const remote = await post("/state", cached ? { if_fingerprint: cached.fingerprint,
          if_tasks_fingerprint: cached.tasks_fingerprint } : {});
        const state = remote.unchanged && cached ? cached :
          remote.tasks_unchanged && cached ? { ...remote, tasks: cached.tasks } : remote;
        executionCache = { instanceId: cfg.instanceId, state };
        return state;
      };
      const { nodeId, expectedVersion, ...body } = payload;
      let state = await readState();
      let task = state.tasks?.find(row => row.node_id === nodeId);
      const mutate = type === "SG_FF_PLAN" || type === "SG_FF_ACTION";
      if (nodeId && !task && (mutate || type === "SG_FF_SYNC")) {
        const result = await post("/core-task", { nodeId });
        task = result.task;
        state = { ...state, tasks: [...(state.tasks ?? []), task] };
      }
      if (mutate) {
        if (!task) throw Error("任务尚未同步，请刷新");
        const plan = type === "SG_FF_PLAN";
        if (!plan && Number.isInteger(expectedVersion) && expectedVersion !== task.version)
          throw Error("任务已变化，请刷新后重试");
        await post(`/tasks/${encodeURIComponent(task.id)}/${plan ? "plan" : "action"}`,
          plan ? body : { ...body, version: task.version, op_id: crypto.randomUUID() }, 8000);
        state = await readState();
      }
      return { ok: true, connected: true, state, pending: [] };
    })();
    if (Object.hasOwn(agentRoutes, type)) return (async () => {
      const cfg = (await storage.get(TASKQUAY))[TASKQUAY];
      const origin = new URL(cfg?.endpoint ?? "http://127.0.0.1:7676");
      if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.href !== origin.origin + "/")
        throw Error("Taskquay 配对地址无效");
      const result = await request(`${origin.origin}/session-graph${agentRoutes[type]}`, "X-Graph-Token",
        cfg?.needsPairing ? null : cfg?.token, payload, type === "SG_TQ_STATE" ? 5000 : 45000);
      return type === "SG_TQ_STATE" ? { ...result, connected: true, transport: "online" } : result;
    })();
    if (type === "SG_FF_AGENT_FOCUS" || Object.hasOwn(recorderRoutes, type)) return (async () => {
      const cfg = (await storage.get(FOCUSFLOW))[FOCUSFLOW];
      const agent = type === "SG_FF_AGENT_FOCUS";
      const url = agent ? "http://127.0.0.1:8767/api/session-graph/agents/focus"
        : `http://127.0.0.1:8768/record/api/${recorderRoutes[type]}`;
      const result = await request(url, "X-Session-Graph-Token", cfg?.focusflowSyncDisabled ? null : cfg?.token,
        agent ? payload : {}, agent ? 18000 : 15000);
      if (type === "SG_FF_DAILY_STATUS" && result.tasks?.length) {
        await core.request("/daily-tasks", { method: "POST", data: { tasks: result.tasks } });
      }
      return result;
    })();
    return null;
  };
}
