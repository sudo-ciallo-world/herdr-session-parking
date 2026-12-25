export function agentKind(pane) {
  return pane.agent_session?.agent || pane.agent;
}

export function sessionValue(pane) {
  return agentKind(pane) === 'agy' ? pane.tokens?.agy_title_session || pane.agent_session?.value
    : pane.agent_session?.value;
}

export function ownStatus(pane) {
  const raw = pane.agent_status;
  if (raw === 'blocked' || agentKind(pane) !== 'agy') return raw;
  const state = pane.tokens?.agy_db_state;
  if (state === 'working') return 'working';
  if (state === 'idle') return raw === 'done' ? 'done' : 'idle';
  return raw;
}

export function parkingAction(pane, { childRunning = false } = {}) {
  const kind = agentKind(pane);
  if (!kind || kind === 'maki' || pane.tokens?.session_parked === 'true') return 'ignore';
  // A parent whose spawned child is still working counts as running and parks after the child ends.
  const status = ownStatus(pane);
  if (childRunning || (!['idle', 'done'].includes(status)
      && !(status === 'unknown' && (kind === 'codex' || !sessionValue(pane))))) return 'wait';
  if (!['codex', 'omp', 'claude', 'agy'].includes(kind)) return 'wait';
  if (kind === 'agy' && sessionValue(pane) && pane.tokens?.agy_db_state !== 'idle') return 'wait';
  return 'park';
}

export function waitReason(pane, { childRunning, background }) {
  if (background) return ['background-work', '待休眠：后台任务运行中'];
  if (childRunning) return ['child-working', '待休眠：子会话运行中'];
  if (!['codex', 'omp', 'claude', 'agy'].includes(agentKind(pane))) {
    return ['unsupported-agent', '不能休眠：未识别启动方式'];
  }
  if (ownStatus(pane) === 'blocked') return ['blocked', '待休眠：等待用户确认'];
  if (ownStatus(pane) === 'working') return ['working', '待休眠：等任务跑完'];
  return ['settling', '待休眠：等空闲状态确认'];
}

export function errorLabel(reason) {
  if (/composer (?:is not on screen|border is missing|is not identifiable)/i.test(reason)) return '待休眠：读不到输入框';
  if (/background shells/i.test(reason)) return '待休眠：有后台命令在跑';
  if (/attachment/i.test(reason)) return '待休眠：输入框有附件';
  if (/draft|composer|prompt.h[a-z]+.input/i.test(reason)) return '待休眠：输入框有草稿';
  if (/background|running work/i.test(reason)) return '待休眠：后台任务运行中';
  if (/not (?:complete|idle)|busy/i.test(reason)) return '待休眠：等任务跑完';
  return '不能休眠：' + reason.slice(0, 75);
}
