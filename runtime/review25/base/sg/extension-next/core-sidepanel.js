import { coreClient, subscribeCore, OUTBOX_PREFIX } from "./core-client.js";
import { liveConversationId } from "./tab-presence.js";

const client = coreClient();
const $ = selector => document.querySelector(selector);
const call = (type, payload) => chrome.runtime.sendMessage({ type, payload }).then(result => {
  if (!result?.ok) throw Error(result?.error || "核心服务没连上");
  return result;
});
const make = (name, cls, text) => {
  const el = document.createElement(name);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
};
const selected = () => chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => liveConversationId(tabs[0]));
const state = { online: null, count: 0, rows: new Map(), waiting: new Map() };
const retry = $("#core-outage");
const roundLine = $("#core-round"), notice = $("#core-notice");
let expireRound;
function showRound(round) {
  clearTimeout(expireRound);
  roundLine.replaceChildren();
  const remainder = round?.at + 86_400_000 - Date.now();
  roundLine.hidden = !(remainder > 0 && round.groupId && round.applied);
  if (roundLine.hidden) return;
  const undo = make("button", "toolbar-button", "撤销");
  undo.type = "button";
  undo.onclick = async () => {
    undo.disabled = true;
    try {
      const result = await client.request("/undo", { method: "POST", data: { groupId: round.groupId } });
      const conflicts = (result.results || []).filter(row => !row.ok).length;
      $("#toast").textContent = conflicts ? `已撤销；保留 ${conflicts} 条较新的改动` : "已撤销整理";
      showRound(null);
    } catch { undo.disabled = false; $("#toast").textContent = "没有撤销成功，请重试"; }
  };
  roundLine.append(`刚整理了：合并 ${round.merged || 0}、移动 ${round.moved || 0} `, undo);
  expireRound = setTimeout(() => showRound(null), remainder);
}
function showNotice(id, data) {
  const label = id === "notice:cold-archive" && data?.archived
    ? `已归档 ${data.archived} 张早期验收卡` : data?.title;
  if (label) { notice.textContent = label; notice.hidden = false; }
}
function outage() {
  retry.hidden = state.online !== false && !state.count;
  retry.textContent = `核心服务没连上，已暂存 ${state.count} 条`;
}
function stats() {
  document.querySelector("#pending-count").textContent = state.rows.size;
  document.querySelector("#waiting-list-count").textContent = state.waiting.size;
}
async function updateCount() {
  state.count = (await chrome.storage.local.getKeys()).filter(key => key.startsWith(OUTBOX_PREFIX)).length;
  outage();
}
function node(section, table, id, data) {
  const old = table.get(id);
  if (!data) { old?.element.remove(); table.delete(id); stats(); return; }
  const item = old?.element ?? make("article", "waiting-item");
  item.dataset.frozen = String(!!data.frozen);
  const title = make(section === "pending" ? "button" : "span", "waiting-item-title", data.title || "未命名会话");
  if (section === "pending") {
    title.type = "button";
    title.title = "打开原会话";
    title.onclick = () => call("SG_OPEN_EVIDENCE", { conversationId: id, messageId: data.messageId })
      .catch(error => { $("#toast").textContent = error.message; });
  }
  item.replaceChildren(title);
  if (section === "pending") {
    const status = make("span", "reply-section-title", data.frozen ? "已冻结" : "要我处理");
    const done = make("button", "waiting-item-cancel", "已查看");
    done.type = "button";
    done.onclick = () => {
      done.disabled = true;
      call("SG_MARK_REPLY_SEEN", { conversationId: id, messageId: data.messageId, completedAt: data.completedAt }).catch(error => {
        $("#toast").textContent = error.message;
      }).finally(() => { done.disabled = false; });
    };
    item.append(status, done);
  } else {
    const cancel = make("button", "waiting-item-cancel", "取消等待");
    cancel.type = "button";
    cancel.onclick = () => call("SG_PATCH_NODE", { nodeId: id, expectedVersion: data.version, patch: { waiting: false } })
      .catch(error => { $("#toast").textContent = error.message; });
    item.append(cancel);
  }
  table.set(id, { element: item, data });
  const container = $(`#${section}-list-items`);
  const after = [...table.entries()].find(([key, entry]) => key !== id &&
    (Number(!!entry.data.frozen) > Number(!!data.frozen) ||
      (!!entry.data.frozen === !!data.frozen && (entry.data.queueRank ?? Infinity) > (data.queueRank ?? Infinity))));
  container.insertBefore(item, after?.[1].element ?? null);
  stats();
}
const setPending = (id, data) => node("pending", state.rows, id, data?.section === "attention" ? data : null);
const setWaiting = (id, row) => node("waiting", state.waiting, id,
  row.data?.status === "waiting" && row.data.visible !== false && !row.data.user?.frozen
    ? { title: row.data.title, version: row.version } : null);
const changed = (changes, area) => {
  if (area === "local" && Object.keys(changes).some(key => key.startsWith(OUTBOX_PREFIX))) void updateCount();
};
chrome.storage.onChanged.addListener(changed);
void updateCount();
retry.onclick = () => { void call("SG_CORE_RETRY").catch(() => {}); };
$("#page-branch-wait").onclick = async () => {
  const conversationId = await selected();
  if (conversationId) await call("SG_WAIT_CURRENT", { conversationId }).catch(error => { $("#toast").textContent = error.message; });
};
$("#open-full-graph").onclick = () => chrome.runtime.openOptionsPage();
const stop = subscribeCore({
  client, stream: "sidebar",
  async snapshot(signal) {
    await call("SG_CORE_MIGRATE");
    const { seq, pending, waiting, round, notices } = await client.request("/sidebar", { signal });
    const pendingIds = new Set(pending.map(row => row.conversationId)), waitingIds = new Set(waiting.map(row => row.id));
    for (const id of state.rows.keys()) if (!pendingIds.has(id)) setPending(id, null);
    for (const id of state.waiting.keys()) if (!waitingIds.has(id)) setWaiting(id, {});
    for (const row of pending) setPending(row.conversationId, row);
    for (const row of waiting) setWaiting(row.id, row);
    showRound(round);
    for (const item of notices || []) showNotice(item.id, item);
    return seq;
  },
  row(change) {
    if (change.entity === "nodes") {
      setWaiting(change.id, change);
      const pending = [...state.rows].find(([, entry]) => entry.data.nodeId === change.id);
      if (pending) setPending(pending[0], change.data?.status === "completed" ? null
        : { ...pending[1].data, title: change.data?.title, frozen: change.data?.user?.frozen });
    }
    if (change.entity === "meta" && change.id.startsWith("reply:")) setPending(change.id.slice(6), change.data?.value);
    if (change.entity === "meta" && change.id.startsWith("notice:")) showNotice(change.id, change.data);
    if (change.entity === "meta" && change.id === "round:last") showRound(change.data);
  },
  connection(online) { state.online = online; outage(); },
});
window.addEventListener("pagehide", () => { stop(); chrome.storage.onChanged.removeListener(changed); }, { once: true });
