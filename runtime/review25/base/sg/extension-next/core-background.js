import { coreClient, coreOutbox } from "./core-client.js";
import { localActions } from "./core-local-actions.js";
import { isDormantTab, liveConversationId, tabConversationId } from "./tab-presence.js";
import { WEB_CHAT_PATTERNS, webConversationId } from "./web-source.js";
import { installSelfReload } from "./self-reload.js";
import { CAPTURE_PREFIX, captureStatusKey, createCaptureConsumer } from "./capture-receipts.js";
import { writeConfiguredCaptureBackup } from "./capture-storage.js";
import { installCaptureSurface } from "./capture-surface.js";
import { backupPreference, priorityBackupInfo } from "./priority-backup.js";
import { installWebBroker } from "./core-web-broker.js";

const storage = chrome.storage.local;
const client = coreClient();
const webBroker = installWebBroker({ storage, tabs: chrome.tabs, manifestVersion: chrome.runtime.getManifest().version });
const localAction = localActions({ storage, permissions: chrome.permissions,
  core: { request: async (...args) => { await connect(); return client.request(...args); } } });
let ready = false;
const connect = async () => {
  if (!ready) { await client.migrate(); ready = true; }
};
const outbox = coreOutbox({
  storage,
  async send(item) {
    await connect();
    return client.request("/interaction", { method: "POST", data: item });
  },
  async onRejected(_item, response) {
    await storage.set({ "ctg:core:last-rejection": { at: Date.now(), error: response.error } });
  },
});
const tabs = new Map();
const knownTabs = chrome.tabs.query({ url: WEB_CHAT_PATTERNS }).then(items => {
  for (const tab of items) {
    const id = tabConversationId(tab);
    if (id) tabs.set(tab.id, { id, dormant: isDormantTab(tab) });
  }
});
const put = (type, payload) => outbox.push(type, payload);
const observe = async (id, url, title, state) => put("presence", { source: "web", conversationId: id, state, title, url });
const captureSurface = installCaptureSurface();
const captures = createCaptureConsumer({
  storage, backupReceipt: writeConfiguredCaptureBackup,
  async importReceipt(receipt) {
    await connect();
    const result = await client.request("/interaction", { method: "POST",
      data: { id: `quick-capture:${receipt.id}`, type: "SG_ADD_INBOX", payload: receipt } });
    if (!result.ok) throw Error("收件未确认");
    const key = captureStatusKey(receipt.id);
    const previous = (await storage.get(key))[key] || {};
    await storage.set({ [key]: { ...previous, state: "imported", importedAt: Date.now(), error: "" } });
  },
});
chrome.commands.onCommand.addListener(command => {
  if (command === "capture-inbox") void captureSurface.open().catch(logError);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["ctg:focusflow:v1"]) void webBroker.refresh();
  if (area === "local" && Object.keys(changes).some(key => key.startsWith(CAPTURE_PREFIX))) void captures.resume().catch(logError);
});

async function openSource({ conversationId, messageId, background }) {
  const query = new URLSearchParams({ id: conversationId });
  if (messageId) query.set("message", messageId);
  const source = await client.request(`/source-location?${query}`);
  if (source.kind === "herdr") {
    const fragment = new URLSearchParams({ conversation: conversationId });
    if (messageId) fragment.set("message", messageId);
    const tab = await chrome.tabs.create({ url: `${chrome.runtime.getURL("agent-session.html")}?${fragment}`, active: false });
    return { ok: true, found: true, tabId: tab.id };
  }
  const candidates = await chrome.tabs.query({ url: WEB_CHAT_PATTERNS });
  let tab = candidates.find(tab => liveConversationId(tab) === conversationId);
  if (!tab) {
    if (!messageId || webConversationId(source.url) !== conversationId) return { ok: false, error: "对话网页已关闭或休眠" };
    tab = await chrome.tabs.create({ url: source.url, active: background !== true });
  } else if (!background) {
    await chrome.tabs.update(tab.id, { active: true });
  }
  if (!messageId) return { ok: true, found: true, tabId: tab.id };
  if (tab.status !== "complete") {
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve(); };
      const timer = setTimeout(finish, 12_000);
      const listener = (id, change) => { if (id === tab.id && change.status === "complete") finish(); };
      chrome.tabs.onUpdated.addListener(listener);
      chrome.tabs.get(tab.id).then(current => { if (current.status === "complete") finish(); }, finish);
    });
  }
  const current = await chrome.tabs.get(tab.id);
  if (liveConversationId(current) !== conversationId) return { ok: false, error: "原会话已变更" };
  const result = await chrome.tabs.sendMessage(tab.id, { type: "SG_SCROLL_TO_MESSAGE",
    node: { messageId, locator: source.locator } }).catch(() => null);
  return { ok: true, tabId: tab.id, found: result?.found === true };
}

async function update(tabId, tab) {
  await knownTabs;
  const previous = tabs.get(tabId), id = tabConversationId(tab), dormant = isDormantTab(tab);
  if (id) tabs.set(tabId, { id, dormant }); else tabs.delete(tabId);
  if (previous && previous.id !== id && ![...tabs.values()].some(item => item.id === previous.id)) {
    await observe(previous.id, undefined, undefined, previous.dormant ? "dormant" : "closed");
  }
  if (id && (id !== previous?.id || dormant !== previous?.dormant)) {
    const awake = [...tabs.values()].some(item => item.id === id && !item.dormant);
    await observe(id, tab.url ?? tab.pendingUrl, tab.title, awake ? "open" : "dormant");
  }
}

function logError(error) {
  console.warn("[SG Core]", Number(error?.status) || 0);
}
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (["url", "discarded", "frozen", "status", "title"].some(key => Object.hasOwn(change, key))) update(tabId, tab).catch(logError);
});
chrome.tabs.onRemoved.addListener((tabId, info) => {
  if (info.isWindowClosing) { tabs.delete(tabId); return; }
  update(tabId, {}).catch(logError);
});
chrome.alarms.create("ctg-core-outbox", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => {
  // Key-only lookup every 30 seconds (< 10 ms when empty); no request when empty.
  if (alarm.name === "ctg-core-outbox") {
    outbox.count().then(n => n && outbox.retry()).catch(logError);
    void webBroker.refresh();
  }
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  let work;
  const type = message?.type, payload = message?.payload ?? {};
  if (["SG_SESSION_SNAPSHOT","SG_MESSAGE_BATCH","SG_SESSION_META"].includes(type)) {
    const id = webConversationId(sender.url);
    if (!id || id !== payload.conversationId) return false;
    const finished = (payload.messages ?? []).filter(message => !message.streaming);
    work = (async () => {
      if (sender.tab?.id != null) await update(sender.tab.id, sender.tab);
      if (!finished.length) return { ok: true };
      let result;
      for (let i = 0; i < finished.length; i += 125) {
        result = await put("capture", { source: "web", conversationId: id, url: sender.url, title: payload.title,
          baseline: !!payload.baseline, messages: finished.slice(i, i + 125) });
        if (!result.ok) return result;
      }
      return result;
    })();
  } else if (sender.url?.startsWith(chrome.runtime.getURL("")) && type?.startsWith("SG_")) {
    if (type === "SG_CORE_RETRY") work = outbox.retry().then(result => ({ ok: !result.offline }));
    else if (type === "SG_CORE_MIGRATE") work = connect().then(() => ({ ok: true }));
    else if (type === "SG_CORE_OUTBOX_COUNT") work = outbox.count().then(count => ({ ok: true, count }));
    else if (type === "SG_FF_DIAGNOSTICS") work = Promise.all([client.request("/import-status"), outbox.count()])
      .then(([core, pending]) => ({ ok: true, core, pending }));
    else if (type === "SG_AGENT_SETTINGS" && typeof payload.enabled !== "boolean")
      work = connect().then(() => client.request("/agent-settings"));
    else if (type === "SG_REBUILD_AUTO_RELATIONS")
      work = connect().then(() => client.request("/interaction", {
        method: "POST", timeout: 180_000, data: { type, id: crypto.randomUUID(), payload },
      }));
    else if (type === "SG_CLAIM_CAPTURE") work = captureSurface.claim(sender.tab);
    else if (type === "SG_RESUME_CAPTURES") work = captures.resume().then(() => ({ ok: true }));
    else if (type === "SG_OPEN_EVIDENCE") work = openSource(payload);
    else if (type === "SG_FF_WEB_FOCUS") work = openSource({ conversationId: payload.conversationId });
    else if (type === "SG_SET_ACCEPTANCE" && payload.nativeAcceptance && payload.accepted && payload.nodeIds?.length === 1) {
      work = client.request("/herdr/accept", { method: "POST", timeout: 30_000, data: {
        conversationId: payload.nativeAcceptance.conversationId, revision: payload.nativeAcceptance.revision,
        nodeId: payload.nodeIds[0],
      } });
    }
    else if (type === "SG_GET_NODE_DETAILS") work = client.request(`/node?id=${encodeURIComponent(payload.nodeId)}`)
      .then(row => ({ ok: true, details: { node: row.data, version: row.version, evidence: row.evidence } }));
    else if (type === "SG_PREVIEW_SOURCE_STEPS") work = client.request(`/source-steps?id=${encodeURIComponent(payload.nodeId)}`);
    else if (type === "SG_GET_DROP_RECEIPT") work = client.request(`/manual-drop?key=${encodeURIComponent(payload.key)}`)
      .then(result => ({ ok: true, ...result }));
    else if (type === "SG_GET_EDIT_RESULT") work = client.request(`/editor-receipt?${new URLSearchParams({
      id: payload.mutationId, node: payload.nodeId,
    })}`);
    else if (type === "SG_MODELS_GET") work = connect().then(() => client.request("/models"));
    else if (type === "SG_MODELS_SET") work = connect().then(() => client.request(
      `/models/${encodeURIComponent(payload.role ?? "")}`, { method: "PUT",
        data: { route: payload.route, model: payload.model, effort: payload.effort } }));
    else if (type === "SG_PRIORITY_FEEDBACK") {
      work = connect().then(() => client.request("/interaction", {
        method: "POST", data: { type, id: crypto.randomUUID(), payload },
      })).then(({ ok }) => ok ? { ok: true } : { ok: false, error: "排序变化已更新，请刷新后重试" });
    }
    else if (type === "SG_SAVE_PRIORITY_PREFERENCES" || type === "SG_APPLY_PRIORITY_DIFF") {
      work = put(type, payload).then(async result => {
        if (result.ok && typeof result.preferenceText === "string") {
          await backupPreference(result.previousPreferenceText ?? "", "保存前备份");
          await backupPreference(result.preferenceText, "保存优先级偏好");
        }
        return result;
      });
    } else if (type === "SG_BACKUP_PRIORITY" || type === "SG_SHOW_PRIORITY_BACKUP") {
      work = client.request("/priority-preferences").then(async ({ preferenceText }) => {
        const file = await priorityBackupInfo(preferenceText);
        if (type === "SG_SHOW_PRIORITY_BACKUP") {
          const cfg = (await storage.get("ctg:focusflow:v1"))["ctg:focusflow:v1"];
          if (!file?.path || !cfg?.token) throw Error("请先连接后台并保存偏好");
          const response = await fetch("http://127.0.0.1:8767/api/session-graph/preferences/open", {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
            headers: { "X-Session-Graph-Token": cfg.token },
          });
          if (!response.ok) throw Error("无法打开备份目录，请检查后台连接");
        }
        return { ok: true, file };
      });
    }
    else {
      const args = /^SG_FF_/.test(type) && typeof message.nodeId === "string"
        ? { ...payload, nodeId: message.nodeId } : payload;
      work = localAction(type, args) ?? put(type, payload);
    }
  } else return false;
  work.then(reply, error => reply({ ok: false,
    error: [400, 404, 409, 410, 422, 507].includes(error?.status) || (error?.status === undefined && error?.message)
      ? error.message : "核心服务操作失败" }));
  return true;
});

installSelfReload();
void webBroker.refresh();
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(logError);
connect().then(async () => { await outbox.retry(); await captures.resume(); }).catch(logError);
