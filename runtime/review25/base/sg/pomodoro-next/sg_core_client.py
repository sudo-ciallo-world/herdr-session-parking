"""FocusFlow's loopback client for SG Core. Inactive unless explicitly configured."""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener

_OPENER = build_opener(ProxyHandler({}))
_BASE = "http://127.0.0.1:8789"
_USAGE = ContextVar("sg_core_usage", default=None)


@contextmanager
def usage_scope(user, purpose):
    key = _USAGE.set((for_user(user), purpose))
    try:
        yield
    finally:
        _USAGE.reset(key)


def report_usage(model, started, ok, raw=None):
    scope = _USAGE.get()
    if not scope or scope[0] is None:
        return
    core, purpose = scope
    raw = raw if isinstance(raw, dict) else {}
    usage = raw.get("usage") or raw.get("usageMetadata") or {}
    usage = usage if isinstance(usage, dict) else {}
    details = usage.get("input_tokens_details") or usage.get("prompt_tokens_details") or {}
    details = details if isinstance(details, dict) else {}
    row = {"callId": uuid.uuid4().hex, "model": model, "purpose": purpose, "ok": ok,
           "input": usage.get("input_tokens", usage.get("prompt_tokens", usage.get("promptTokenCount"))),
           "cache": details.get("cached_tokens", usage.get("cachedContentTokenCount")),
           "output": usage.get("output_tokens", usage.get("completion_tokens", usage.get("candidatesTokenCount"))),
           "cost": usage.get("estimated_cost"), "duration": round((time.monotonic() - started) * 1000)}
    try:
        with core._open("/usage", row, timeout=.5) as response:
            response.read()
    except (OSError, ValueError):
        pass


class Client:
    def __init__(self, token, on_change=None, on_node=None, on_award=None):
        self._token = token
        self._on_change = on_change
        self._on_node = on_node
        self._on_award = on_award
        self.stop = threading.Event()
        self.lock = threading.RLock()
        self.seq = None
        self.online = False
        self.pending = {}
        self.reviewed = {}
        self.waiting = {}
        self.inbox = {}
        self.sessions = {}
        self.focus = None
        self.steps = {}
        self.desktop_focus_seen = False
        self._displayed = None
        self._published = None
        self._display_changed = threading.Event()
        self._console_tasks = None

    def _open(self, path, payload=None, timeout=8):
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("invalid path")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        headers = {"X-Session-Graph-Token": self._token}
        if body is not None:
            headers["Content-Type"] = "application/json"
        return _OPENER.open(Request(_BASE + path, headers=headers, data=body), timeout=timeout)

    def request(self, path, payload=None):
        with self._open(path, payload) as response:
            return json.load(response)

    def _seed(self):
        snapshot = self.request("/overlay")
        recovery = self.request("/overlay/recovery")
        if self._on_node:
            for row in recovery["changes"]:
                self._on_node(row["id"], row["data"])
        if self._on_award:
            self._on_award([row["data"]["entry"] for row in recovery["awards"]])
        with self.lock:
            self.pending = {row["conversationId"]: row for row in snapshot["pending"]}
            self.reviewed = {row["data"]["value"]["conversationId"]: row["data"]["value"] for row in recovery["review"]}
            self.waiting = {row["id"]: row for row in snapshot["waiting"]}
            self.focus = snapshot["focus"]
            self.desktop_focus_seen = snapshot.get("desktopFocus", False)
            self.inbox = {row["id"]: row for row in snapshot["inbox"]}
            self.sessions = {row["id"]: row for row in snapshot.get("sessions", [])}
            self.steps = {}
            self.seq = snapshot["seq"]
            if self._displayed:
                self._display_changed.set()
        self._signal()

    def _signal(self):
        if self._on_change:
            self._on_change()

    def apply(self, change):
        ident, data = change["id"], change.get("data")
        return_focus = None
        if self.seq is not None and change["seq"] <= self.seq:
            return False
        projected = bool(self._on_node and change["entity"] == "nodes" and data and
                         self._on_node(ident, data))
        if self._on_award and change["entity"] == "rewards" and data and data.get("coreIssued"):
            self._on_award([data["entry"]])
        with self.lock:
            if self.seq is not None and change["seq"] <= self.seq:
                return False
            changed = projected
            if change["entity"] == "meta" and ident.startswith("reply:"):
                visible = data and data.get("value", {}).get("section") == "attention"
                if visible:
                    self.pending[ident[6:]] = data["value"]
                else:
                    self.pending.pop(ident[6:], None)
                changed = True
            elif change["entity"] == "meta" and ident.startswith("reviewed-reply:"):
                if data:
                    self.reviewed[ident[15:]] = data["value"]
                else:
                    self.reviewed.pop(ident[15:], None)
                changed = True
            elif change["entity"] == "meta" and (ident == "ui:desktop-focus"
                    or ident == "ui:focus" and not self.desktop_focus_seen):
                self.desktop_focus_seen |= ident == "ui:desktop-focus"
                return_focus = (data or {}).get("nodeId")
                self.focus = {"id": return_focus} if return_focus else None
                changed = True
            elif change["entity"] == "nodes":
                if data and data.get("status") == "waiting" and data.get("visible", True) and not data.get("user", {}).get("frozen"):
                    self.waiting[ident] = {"id": ident, "title": data.get("title"), "state": data["status"]}
                    changed = True
                elif self.waiting.pop(ident, None):
                    changed = True
                if data and self.focus and self.focus.get("id") == ident:
                    self.focus["title"] = data.get("title")
                    changed = True
                for conversation, pending in self.pending.items():
                    if pending.get("nodeId") == ident:
                        if not data or data.get("user", {}).get("deleted"):
                            self.pending.pop(conversation, None)
                        else:
                            self.pending[conversation] = {**pending, "title": data.get("title"),
                                                          "frozen": bool(data.get("user", {}).get("frozen"))}
                        changed = True
                        break
            elif change["entity"] == "steps" and data:
                if self.focus and ident == self.focus.get("id"):
                    self.focus.update(steps=data.get("steps", []), planState=data.get("state"),
                                      planUpdatedAt=data.get("updatedAt", 0))
                    changed = True
            elif change["entity"] == "sessions":
                if data and data.get("state") not in {"closed", "unobserved"}:
                    self.sessions[ident] = {**data, "id": ident}
                else:
                    self.sessions.pop(ident, None)
                if data and data.get("inbox") and data.get("state") != "closed":
                    self.inbox[ident] = {"id": ident, "nodeId": data.get("nodeId"), "title": data.get("title"),
                                         "state": data.get("state")}
                    changed = True
                elif self.inbox.pop(ident, None):
                    changed = True
            self.seq = change["seq"]
        if return_focus:
            try:
                snap = self.request("/overlay").get("focus")
            except (OSError, ValueError):
                snap = None
            with self.lock:
                if snap and self.focus and self.focus.get("id") == snap.get("id"):
                    self.focus.update(snap)
        if changed:
            self._signal()
        return changed

    def _stream(self):
        path = "/changes?" + urlencode({"since": self.seq, "view": "overlay"})
        with self._open(path, timeout=35) as response:
            fields = {}
            self.online = True
            for raw in response:
                if self.stop.is_set():
                    return
                text = raw.decode("utf-8", errors="strict").rstrip("\r\n")
                if text.startswith(":"):
                    continue
                if not text:
                    event = fields.get("event")
                    if event == "reset":
                        self.seq = None
                        return
                    if event == "row":
                        self.apply(json.loads(fields["data"]))
                    if event == "cursor":
                        self.seq = max(self.seq, int(fields["id"]))
                    fields = {}
                else:
                    key, _, value = text.partition(":")
                    fields[key] = value.lstrip(" ")
        self.online = False

    def run(self):
        # A 25-second SSE heartbeat is the only wake-up while idle. Reconnect
        # backoff is 1–30 seconds, and a normal reconnect only reads missing rows.
        pause = 1
        while not self.stop.is_set():
            try:
                if self.seq is None:
                    self._seed()
                self._stream()
                pause = 1
            except (OSError, HTTPError, URLError, ValueError, KeyError):
                self.online = False
                self.stop.wait(pause)
                pause = min(30, pause * 2)

    def display(self, task, steps):
        """Keep one latest desktop selection; the GUI never waits on HTTP."""
        node_id = task.get("node_id") if task else None
        version = task.get("version", 0) if task else 0
        state = task.get("plan_status") if task else None
        key = (node_id, version, state)
        with self.lock:
            if self._displayed and self._displayed[0] == key:
                return
            self._displayed = (key, steps)
            self._display_changed.set()

    def run_display(self):
        while not self.stop.is_set():
            self._display_changed.wait()
            self._display_changed.clear()
            if self.stop.is_set():
                return
            with self.lock:
                displayed = self._displayed
            if not displayed:
                continue
            (node_id, version, state), steps = displayed
            try:
                prior = self._published
                if prior is None or prior[0] != node_id:
                    self.request("/desktop-focus", {"nodeId": node_id})
                self._published = (node_id, version, state)
                if node_id is not None and (steps or state in {"planning", "error"}):
                    try:
                        self.request("/steps", {"nodeId": node_id, "sourceVersion": version,
                                                "steps": steps, "state": state if state in {"planning", "error"} else "ready"})
                    except HTTPError as exc:
                        if exc.code != 409:
                            raise
            except HTTPError as exc:
                # Unknown local-only task; still allow the next selection.
                if exc.code == 404:
                    continue
            except (OSError, ValueError):
                pass

    def overlay(self):
        with self.lock:
            return {"seq": self.seq, "online": self.online, "focus": dict(self.focus) if self.focus else None,
                    "pending": list(self.pending.values()), "waiting": list(self.waiting.values()),
                    "inbox": list(self.inbox.values())}

    def sidebar(self, user, instance, legacy, frozen=()):
        with self.lock:
            if self.seq is None or not self.online:
                return legacy
            old = {row["id"]: row for row in legacy.get("rows", [])}
            web_targets = {}
            for value in self.sessions.values():
                url, node = value.get("url"), value.get("nodeId")
                if value.get("source") != "web" or not node or not url:
                    continue
                ident = value.get("id")
                if ident:
                    web_targets.setdefault(node, {"enabled": True, "reason": "",
                                                   "target": {"conversationId": ident, "url": url}})
            rows = []
            for value in self.pending.values():
                ident = value["conversationId"]
                row_id = "sidebar:" + ident
                session = self.sessions.get(ident, {})
                herdr = session.get("source") == "herdr" or value.get("sourceKind") == "agent"
                agent_state = session.get("state") or value.get("status") if herdr else ""
                url = session.get("url", "")
                rows.append({**old.get(row_id, {}), **value, "id": row_id, "url": url,
                             "revision": f'{value.get("messageId", "")}:{value.get("completedAt", 0)}',
                             "state": "pending", "reviewable": not herdr, "reviewError": "",
                             "agentState": agent_state, "conversationTitle": session.get("title") or value.get("title") or "",
                             "sourceKind": "agent" if herdr else "claude_web" if url.startswith("https://claude.ai/") else "gpt_web",
                             "completedAt": value.get("completedAt", 0), "messageId": value.get("messageId", ""),
                             "frozen": row_id in frozen or bool(value.get("frozen"))})
        rows.sort(key=lambda r: (bool(r.get("frozen")), r.get("queueRank") if r.get("queueRank") is not None else 9999,
                                 -r["completedAt"]))
        attention = [row["id"] for row in rows]
        return {**legacy, "connected": True, "expiresAt": time.time() + 45, "rows": rows,
                "userId": user, "instanceId": instance, "sectioned": True,
                "webFocusSupported": True, "webFocusByNode": web_targets,
                "sections": {"attention": attention, "informational": []},
                "next": next((row["id"] for row in rows if not row.get("frozen")), None), "pendingCount": len(rows)}

    def acknowledge(self, entry_id, revision):
        ident = entry_id.removeprefix("sidebar:")
        with self.lock:
            row = self.pending.get(ident)
            if (not self.online or not row or not revision or entry_id == ident
                    or row.get("sourceKind") == "agent"
                    or revision != f'{row.get("messageId", "")}:{row.get("completedAt", 0)}'):
                raise ValueError("侧栏未连接或回复已变化，请刷新")
        try:
            result = self.request("/interaction", {"type": "SG_ACK_REPLY", "id": str(uuid.uuid4()), "payload": {
                "conversationId": ident, "messageId": row["messageId"], "completedAt": row["completedAt"],
            }})
        except (OSError, ValueError) as exc:
            raise ValueError("无法确认这条回复，已保留原状态") from exc
        if not result.get("ok"):
            raise ValueError("回复已变化，请刷新")
        return {"ok": True}

    def console_rows(self):
        with self.lock:
            if not self.online:
                return None
            seq = self.seq
            cached = self._console_tasks
        now = time.monotonic()
        if cached is None or (cached[0] != seq and now - cached[1] >= .5) or now - cached[1] >= 30:
            # Coalesce consecutive desktop reads. A stale projection can never
            # apply a mutation: SG rechecks the actual revision under its write.
            try:
                with self._open("/console/tasks", timeout=.5) as response:
                    projected = json.load(response)
                    tasks = projected["rows"]
                    waiting_replies = set(projected.get("waitingReplies", []))
            except (OSError, ValueError, KeyError):
                tasks, waiting_replies = ([], set()) if cached is None else cached[2:]
            with self.lock:
                self._console_tasks = (seq, now, tasks, waiting_replies)
        else:
            tasks, waiting_replies = cached[2:]
        with self.lock:
            sources = {**{key: (row, True) for key, row in self.reviewed.items()},
                       **{key: (row, False) for key, row in self.pending.items()}}
            rows = [dict(row) for row in tasks]
            native_pending = {row.get("nativeConversationId") for row in tasks if row.get("state") == "pending"}
            for ident, (row, reviewed) in sources.items():
                session = self.sessions.get(ident, {})
                if row.get("status") in {"blocked", "desktop_task"} or (
                        not reviewed and (not session or session.get("state") == "dormant" or ident in native_pending)):
                    continue
                waiting = ident in waiting_replies
                revision = json.dumps([ident, row["messageId"], row["completedAt"]],
                                      ensure_ascii=False, separators=(",", ":"))
                rows.append({**row, "id": "reply:" + ident, "kind": "reply", "state": "reviewed" if reviewed else "pending",
                             "revision": revision, "reviewable": not reviewed, "latest": row.get("preview", ""),
                             "manualWaiting": waiting, "resumable": not reviewed and waiting,
                             "status": "回复已处理" if reviewed else "新答复 · 待处理"})
            return sorted(rows, key=lambda row: (row.get("queueRank", row.get("rank", 1000000)),
                                                  -row.get("updatedAt", row.get("completedAt", 0)), row["id"]))

    def freeze(self, entry_id, revision, frozen):
        ident = entry_id.removeprefix("sidebar:")
        with self.lock:
            row = self.pending.get(ident)
            if (not self.online or not row or ident == entry_id or revision is not None
                    and revision != f'{row.get("messageId", "")}:{row.get("completedAt", 0)}'):
                raise ValueError("待处理条目已变化，请刷新后重试")
        try:
            result = self.request("/interaction", {"type": "SG_SET_QUEUE_FROZEN", "id": str(uuid.uuid4()),
                "payload": {"conversationId": ident, "messageId": row["messageId"],
                            "completedAt": row["completedAt"], "frozen": bool(frozen)}})
        except (OSError, ValueError) as exc:
            raise ValueError("冻结状态保存失败，请刷新后重试") from exc
        if not result.get("ok"):
            raise ValueError("待处理条目已变化，请刷新后重试")
        return row


_client = None


def start(on_change=None, on_node=None, on_award=None):
    global _client
    token = os.environ.get("FOCUSFLOW_SG_CORE_TOKEN")
    if token and os.environ.get("FOCUSFLOW_SG_CORE_USER") and _client is None:
        _client = Client(token, on_change, on_node, on_award)
        threading.Thread(target=_client.run, name="sg-core-sse", daemon=True).start()
        threading.Thread(target=_client.run_display, name="sg-core-display", daemon=True).start()
    return _client


def shutdown():
    global _client
    if _client is not None:
        _client.stop.set()
        _client._display_changed.set()
        _client = None


def client():
    return _client


def for_user(user):
    return _client if user and str(user) == os.environ.get("FOCUSFLOW_SG_CORE_USER") else None


def bank_awards(entries):
    from focusflow_web import dota_ledger, session_graph
    user = os.environ.get("FOCUSFLOW_SG_CORE_USER")
    instance = session_graph.primary_instance(user) if user else None
    if not instance:
        raise OSError("FocusFlow reward ledger is not paired")
    for offset in range(0, len(entries), 1000):
        pending = []
        for entry in entries[offset:offset + 1000]:
            node_id = entry["nodeId"]
            existing = session_graph.reward_record(user, session_graph.identity(instance, node_id))
            if existing and existing.get("status") == "started" and not existing.get("data", {}).get("payment"):
                dota_ledger.record_manual_success(user, instance, node_id, entry.get("title"))
            else:
                pending.append(entry)
        dota_ledger.save(user, instance, pending)


def task_context(node_id, user):
    core = for_user(user)
    if not core or not node_id:
        return None
    try:
        return core.request("/task-context?" + urlencode({"id": node_id}))
    except HTTPError as exc:
        if exc.code == 404:
            return None
        raise


def ensure_fresh(node_id, user):
    core = for_user(user)
    if core and node_id:
        return core.request("/ensure-fresh", {"taskId": node_id})
    return None


def save_steps(task, steps, state, user):
    core = for_user(user)
    if core and task.get("node_id"):
        result = core.request("/steps", {"nodeId": task["node_id"], "sourceVersion": task["version"],
                                         "steps": steps, "state": state})
        core._signal()
        return result
    return None


def same_context(before, after):
    if not after or before["root"] != after["root"] or before["sourceHeads"] != after["sourceHeads"]:
        return False
    for table in ("nodes", "messages"):
        if [(row["id"], row["version"]) for row in before[table]] != [
            (row["id"], row["version"]) for row in after[table]
        ]:
            return False
    return True


def planning_context(task, context):
    """Translate only the selected task. Preserve old exclusions and local steps."""
    raw = context["nodes"]
    node_ids = {row["id"] for row in raw}
    parent_by_id = {row["id"]: row["data"].get("parentId") for row in raw}
    root = context["root"]
    parents, seen = [], {root}
    parent = parent_by_id.get(root)
    while parent in node_ids and parent not in seen:
        parents.append(parent)
        seen.add(parent)
        parent = parent_by_id.get(parent)
    local = {row["id"]: row for row in (task.get("nodes") or [])}
    nodes = [{**local.get(row["id"], {}), "id": row["id"], "title": row["data"].get("title"),
              "summary": row["data"].get("summary"), "status": row["data"].get("nodeStatus"),
              "type": row["data"].get("type")} for row in raw]
    root_value = next((row for row in nodes if row["id"] == root), {})
    excluded = set(task.get("excluded_refs") or [])
    messages = []
    for record in context["messages"]:
        data = record["data"]
        value = data.get("source", data)
        ident = f'{data["sourceId"]}:{data["originalId"]}'
        if ident in excluded or not value.get("text"):
            continue
        messages.append({"ref": ident, "role": value.get("role", ""), "text": value["text"]})
    return {**task, "nodes": nodes, "parents": [row for row in nodes if row["id"] in parents],
            "summary": root_value.get("summary", task.get("summary"))}, {
                "required": bool(context["sources"]), "partial": len(context["messages"]) >= 250,
                "messages": messages, "missing": [],
            }
