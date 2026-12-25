import { applyInteraction } from './interaction.mjs';

const INTERVAL = 5 * 60_000;

export function minimalistSync(store, config, { request = fetch, onEvent = () => {}, onError = () => {} } = {}) {
  if (!config?.endpoint || !config.token) return null;
  const base = new URL(config.endpoint);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error('Invalid Minimalist sync endpoint');
  const baseUrl = base.toString().replace(/\/+$/, '');
  const abort = new AbortController();
  let next = 0, running;
  async function api(path, data) {
    const response = await request(baseUrl + path, { redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
      headers: { Authorization: `Bearer ${config.token}`, ...(data && { 'Content-Type': 'application/json' }) },
      ...(data && { method: 'POST', body: JSON.stringify(data) }) });
    if (!response.ok) throw Object.assign(new Error('Minimalist sync request failed'), { code: `SYNC_HTTP_${response.status}` });
    return response.json();
  }
  async function pull() {
    const { commands } = await api('/api/v1/sync/pull');
    if (!Array.isArray(commands)) throw new Error('Invalid Minimalist queue');
    const ids = [];
    let added = 0, completed = 0, rejected = 0;
    for (const command of commands.slice(0, 100)) {
      if (abort.signal.aborted) return;
      const payload = command.payload;
      if (payload?.source !== 'minimalist' || !['add_inbox', 'complete_inbox'].includes(command.type) ||
          typeof command.id !== 'string' || !command.id || command.id.length > 160 || !payload.id) continue;
      const type = command.type === 'complete_inbox' ? 'SG_COMPLETE_INBOX' : 'SG_ADD_INBOX';
      try {
        const result = applyInteraction(store, { id: 'minimalist:' + command.id, type, payload });
        if (result.ok) {
          ids.push(command.id);
          if (type === 'SG_COMPLETE_INBOX') completed++;
          else added++;
        } else rejected++;
      } catch (error) {
        if (!error.status || error.status >= 500) throw error;
        rejected++;
      }
      // Yield between committed events so a backlog does not block interactive requests.
      await new Promise(resolve => setImmediate(resolve));
    }
    if (ids.length && !abort.signal.aborted) await api('/api/v1/sync/ack', { ids });
    onEvent({ event: 'minimalist-sync', added, completed, rejected, pending: commands.length });
  }
  return {
    tick(at = Date.now()) {
      if (running || at < next || abort.signal.aborted) return running;
      next = at + INTERVAL;
      running = pull().catch(error => { if (!abort.signal.aborted) onError(error); })
        .finally(() => { running = null; });
      return running;
    },
    async close() { abort.abort(); await running; },
  };
}
