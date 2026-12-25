export const CORE_URL = "http://127.0.0.1:8789";
export const OUTBOX_PREFIX = "ctg:core:outbox:";
const PAIR_KEY = "ctg:taskquay:v1";
const MIGRATED_KEY = "ctg:core:migrated:v1";
const CHUNK = 2 * 1024 * 1024;
const LEGACY = new Set(["ctg:graph:v2", "ctg:graph-archive:v1", "ctg:active-graph:v1", "ctg:graph-runtime:v1",
  "ctg:agent-sessions:v1", "ctg:inbox:v1", "ctg:web-tasks:v1", "ctg:priority-settings:v1", "ctg:priority-versions:v1",
  "ctg:herdr-sources:v1",
  "ctg:execution-drafts:v1", "ctg:reward-completions:v1", "ctg:reward-ledger:v1", "ctg:reward-records:v1",
  "ctg:saved-rewards:v1", "ctg:ui:accepted:v1", "ctg:ui:autocollapsed:v1"]);

export class CoreError extends Error {
  constructor(status, reason) { super(reason || `SG Core HTTP ${status}`); this.status = status; }
}

export function coreClient({ storage = chrome.storage.local, url = CORE_URL, fetcher = fetch } = {}) {
  let credential;
  async function request(path, { method = "GET", data, binary, signal, timeout = 8000 } = {}) {
    credential ??= (await storage.get(PAIR_KEY))[PAIR_KEY]?.token;
    if (!credential) throw new CoreError(401, "local_pairing_required");
    const useSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
    const result = await fetcher(url + path, { method, signal: useSignal, cache: "no-store",
      headers: { "X-Session-Graph-Token": credential, ...(data === undefined ? {} : { "Content-Type": "application/json" }) },
      body: binary ?? (data === undefined ? undefined : JSON.stringify(data)) });
    const body = await result.json();
    if (!result.ok) {
      if (result.status === 401) credential = undefined;
      throw new CoreError(result.status, body.error);
    }
    return body;
  }
  let migrating;
  async function awaitImport(hash) {
    // One progress request per 2s during import; a revived worker can rejoin.
    for (let attempt = 0; attempt < 900; attempt++) {
      const state = await request(`/import/${hash}`);
      if (!state.running) {
        await storage.set({ [MIGRATED_KEY]: { at: Date.now(), seq: state.seq } });
        return state;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new CoreError(503, "import_taking_too_long");
  }
  function migrate() {
    return migrating ??= (async () => {
      const state = await request("/import-status");
      if (state.ready) return state;
      if (state.running) return awaitImport(state.digest);
      const local = (await storage.get(MIGRATED_KEY))[MIGRATED_KEY];
      // A formerly initialized service returning an empty database requires restore.
      if (local) throw new CoreError(503, "core_database_needs_restore");
      const keys = (await storage.getKeys()).filter(key =>
        LEGACY.has(key) || key.startsWith("ctg:graph-runtime:v1:") || key.startsWith("ctg:evidence:")).sort();
      const dump = {};
      for (let i = 0; i < keys.length; i += 40) Object.assign(dump, await storage.get(keys.slice(i, i + 40)));
      if (!dump["ctg:graph:v2"]) dump["ctg:graph:v2"] = { nodes: {}, edges: {} };
      const bytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(Object.entries(dump).sort())));
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map(value => value.toString(16).padStart(2, "0")).join("");
      for (let i = 0; i < bytes.length; i += CHUNK) {
        await request(`/import/${hash}/${i / CHUNK}`, { method: "PUT", binary: bytes.subarray(i, i + CHUNK), timeout: 60_000 });
      }
      const imported = await request(`/import/${hash}`, { method: "POST", data: { chunks: Math.ceil(bytes.length / CHUNK) } });
      if (imported.running) return awaitImport(hash);
      await storage.set({ [MIGRATED_KEY]: { at: Date.now(), seq: imported.seq } });
      return imported;
    })().finally(() => { migrating = null; });
  }
  return { request, migrate, url };
}

export function coreOutbox({ storage, send, onRejected = () => {}, now = Date.now, uuid = () => crypto.randomUUID(), limit = 2000 }) {
  let serial = Promise.resolve(), offline = false;
  const keys = async () => (await storage.getKeys()).filter(key => key.startsWith(OUTBOX_PREFIX)).sort();
  const use = work => {
    const result = serial.then(work);
    serial = result.catch(() => {});
    return result;
  };
  async function drain() {
    for (const key of await keys()) {
      const item = (await storage.get(key))[key];
      if (!item) continue;
      let response;
      try { response = await send(item); }
      catch (error) {
        if (![400, 404, 409, 410, 422].includes(error.status)) {
          offline = true;
          return { offline: true };
        }
        response = { ok: false, error: error.message };
        await onRejected(item, response);
      }
      await storage.remove(key);
      completed.set(item.id, response);
      if (completed.size > 32) completed.delete(completed.keys().next().value);
    }
    offline = false;
    return { offline: false };
  }
  const completed = new Map();
  return {
    count: async () => (await keys()).length,
    retry: () => use(drain),
    push: (type, payload) => use(async () => {
      const pending = await keys();
      if (pending.length >= limit) throw new CoreError(507, "核心服务没连上，暂存已满");
      const last = pending.at(-1)?.slice(OUTBOX_PREFIX.length, OUTBOX_PREFIX.length + 16);
      const stamp = String(Math.max(now() * 100, (Number(last) || 0) + 1)).padStart(16, "0");
      const id = uuid(), key = `${OUTBOX_PREFIX}${stamp}:${id}`;
      await storage.set({ [key]: { id, type, payload } });
      await drain();
      const result = completed.get(id);
      completed.delete(id);
      return result ?? { ok: true, queued: offline, pending: (await keys()).length };
    }),
  };
}

export function subscribeCore({ client, snapshot, row, reset, connection, EventSourceImpl = EventSource,
  retryMs = 1500, stream = "all" }) {
  let source, timer, stopped = false, cursor = null, connecting = false;
  const abort = new AbortController();
  function retry(needSnapshot = false) {
    source?.close(); source = null;
    if (stopped) return;
    if (needSnapshot) cursor = null;
    connection?.(false);
    clearTimeout(timer);
    timer = setTimeout(connect, retryMs);
  }
  async function connect() {
    if (stopped || connecting) return;
    connecting = true;
    try {
      if (cursor === null) cursor = await snapshot(abort.signal);
      const { ticket } = await client.request("/stream-ticket", { method: "POST", signal: abort.signal });
      if (stopped) return;
      source = new EventSourceImpl(`${client.url}/changes?since=${cursor}&ticket=${encodeURIComponent(ticket)}&view=${stream}`);
      source.onopen = () => connection?.(true);
      source.onerror = () => retry();
      source.addEventListener("row", event => {
        const change = JSON.parse(event.data);
        if (change.seq <= cursor) return;
        try { row(change); cursor = change.seq; } catch { retry(true); }
      });
      source.addEventListener("cursor", event => { cursor = Math.max(cursor, Number(event.lastEventId)); });
      source.addEventListener("reset", () => { reset?.(); retry(true); });
    } catch { retry(); }
    finally { connecting = false; }
  }
  void connect();
  return () => { stopped = true; abort.abort(); clearTimeout(timer); source?.close(); };
}
