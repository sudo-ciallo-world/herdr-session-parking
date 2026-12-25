export function focusflowLink(config, { fetcher = fetch, clock = Date.now } = {}) {
  const { token, origin, port = 8767 } = config;
  if (typeof token !== 'string' || !token || (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Missing FocusFlow pairing configuration');
  async function request(path, data = {}, timeout = 8000) {
    const res = await fetcher(`http://127.0.0.1:${port}/api/session-graph/${path}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json', 'X-Session-Graph-Token': token, ...(origin && { Origin: origin }) },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw Object.assign(Error('FocusFlow request failed'), { code: `FF_${res.status}` });
    return res.json();
  }
  let cached, cachedAt = -Infinity, flight;
  let modelCache, modelAt = -Infinity, modelRead, modelVersion = 0;
  async function requestModelSettings(update) {
    const res = await fetcher(`http://127.0.0.1:${port}/api/session-graph/core-model-settings`, {
      method: update ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(update ? 2000 : 300),
      headers: { 'X-Session-Graph-Token': token, ...(update && { 'Content-Type': 'application/json' }) },
      ...(update && { body: JSON.stringify(update) }),
    });
    if (!res.ok) throw Object.assign(Error('FocusFlow model settings unavailable'), { code: `FF_${res.status}` });
    return res.json();
  }
  return {
    async modelSettings(update) {
      if (update) {
        const value = await requestModelSettings(update);
        modelVersion++;
        modelCache = value;
        modelAt = clock();
        return value;
      }
      // Only requests refresh this short cache; a successful PUT replaces it.
      if (clock() - modelAt < 2000) return modelCache;
      const version = modelVersion;
      return modelRead ??= requestModelSettings().then(value => {
        if (version !== modelVersion) return modelCache;
        modelCache = value;
        modelAt = clock();
        return value;
      }).finally(() => { modelRead = null; });
    },
    async briefGoals() {
      const res = await fetcher(`http://127.0.0.1:${port}/api/session-graph/core-brief-goals`, {
        redirect: 'error', signal: AbortSignal.timeout(500),
        headers: { 'X-Session-Graph-Token': token },
      });
      if (!res.ok) throw Object.assign(Error('FocusFlow global brief input unavailable'), { code: `FF_${res.status}` });
      return (await res.json()).direction;
    },
    queue() {
      // Scheduled call at most once per minute while a candidate reply is due.
      if (clock() - cachedAt < 60_000) return Promise.resolve(cached);
      return flight ??= request('core-queue').then(value => {
        cached = value; cachedAt = clock(); return value;
      }).finally(() => { flight = null; });
    },
    steps: nodeId => request('core-refresh-steps', { nodeId }),
    rewardReceipt: key => request('core-reward-receipt', { key }, 600),
    notice: (title, eventId) => request('core-notice', { title, eventId }),
    consoleOutbox: {
      waits: nodeId => request('console/wait-outbox', { nodeId }, 1500),
      resolve: resolutions => request('console/receipts', { resolutions }, 1500),
    },
  };
}
