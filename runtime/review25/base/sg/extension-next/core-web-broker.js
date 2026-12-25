import { checkedWebTarget } from "./web-focus.js";

const KEY = "ctg:focusflow:v1";
export function installWebBroker({ storage, tabs, manifestVersion, fetcher = fetch }) {
  let running, after, stopped = false;
  async function jump(input, expiresAt) {
    const start = performance.now(), target = checkedWebTarget(input);
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) throw Error("网页跳转请求已过期");
    const found = (await tabs.query({ url: ["https://chatgpt.com/*", "https://chat.openai.com/*", "https://claude.ai/*"] }))
      .find(tab => {
        try { return checkedWebTarget({ conversationId: target.conversationId, url: tab.url || tab.pendingUrl }).conversationId === target.conversationId; }
        catch { return false; }
      });
    if (Date.now() >= expiresAt) throw Error("网页跳转请求已过期");
    const tab = found ? await tabs.update(found.id, { active: true }) : await tabs.create({ url: target.url, active: true });
    if (!tab?.active) throw Error("未能选中对应网页");
    return { events: [{ stage: "browser.activated", at: Date.now(), durationMs: performance.now() - start }] };
  }
  function refresh() {
    if (stopped) return;
    if (running) return running;
    clearTimeout(after);
    let delay = 0;
    running = (async () => {
      const cfg = (await storage.get(KEY))[KEY];
      if (!cfg?.token || cfg.focusflowSyncDisabled) { delay = null; return; }
      const request = async (path, data, ms) => {
        const response = await fetcher(`http://127.0.0.1:8767/api/session-graph/web/focus/${path}`, {
          method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(ms),
          headers: { "Content-Type": "application/json", "X-Session-Graph-Token": cfg.token },
          body: JSON.stringify(data),
        });
        if (!response.ok) throw Error("FocusFlow 网页跳转不可用");
        return response.json();
      };
      // One 20s long poll while paired; failures retry every 30s without scanning tabs.
      const { requests, longPoll } = await request("claim", { extensionVersion: manifestVersion, waitSeconds: 20 }, 25_000);
      for (const item of requests ?? []) {
        let timing = {}, error = "";
        try { timing = await jump(item.target, item.expiresAt); }
        catch (failure) { error = String(failure.message).slice(0, 500); }
        await request("receipt", { requestId: item.requestId, ok: !error, error, timing }, 5_000);
      }
      if (!longPoll) delay = 2000;
    })().catch(() => { delay = 30_000; }).finally(() => {
      running = null;
      if (!stopped && delay != null) after = setTimeout(refresh, delay);
    });
    return running;
  }
  return { refresh, stop() { stopped = true; clearTimeout(after); } };
}
