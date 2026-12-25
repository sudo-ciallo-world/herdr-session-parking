import time
import json
from datetime import datetime

import pytest
from focusflow_web import daily_goals, daily_routines, database, dota_ledger, main_task_gate, session_graph, sg_core_client, task_console


def test_changed_card_refreshes_only_its_cached_task(tmp_path, monkeypatch):
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "TEST-ONLY-card-projection.sqlite3")
    monkeypatch.setattr(session_graph, "primary_instance", lambda user: "test-instance")
    user, instance = "TEST ONLY", "test-instance"
    a = session_graph.upsert_context(user, instance, {"node_id": "a", "title": "Old A"})
    b = session_graph.upsert_context(user, instance, {"node_id": "b", "title": "Old B"})
    notified = []
    client = sg_core_client.Client("test-only-token", on_change=lambda: notified.append(True),
                                  on_node=lambda ident, data: session_graph.project_core_card(user, ident, data))
    event = {"entity": "nodes", "id": "a", "seq": 10, "data": {"type": "Task", "visible": True,
             "title": "New A", "summary": "New summary", "status": "completed"}}
    assert client.apply(event)
    assert not client.apply(event)
    assert len(notified) == 1
    updated = session_graph.get_task(user, a["id"])
    assert updated["title"] == "New A"
    assert updated["summary"] == "New summary"
    assert updated["completed"] is False
    assert session_graph.get_task(user, b["id"]) == b
    assert not client.apply({"entity": "nodes", "id": "unknown", "seq": 11, "data": event["data"]})
    with database.connect() as conn:
        session_graph._save(conn, user, {**updated, "title": "Manual name", "desktop_title_edited": True}, "test")
    assert client.apply({**event, "seq": 12, "data": {**event["data"], "title": "Another source name", "summary": "Newer"}})
    final = session_graph.get_task(user, a["id"])
    assert final["title"] == "Manual name"
    assert final["summary"] == "Newer"


def test_core_review_receipts_drive_existing_completion_and_reward_ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "TEST-ONLY-core-review.sqlite3")
    monkeypatch.setattr(session_graph, "primary_instance", lambda user: "test-instance")
    monkeypatch.setenv("FOCUSFLOW_SG_CORE_USER", "TEST ONLY")
    noon = datetime(2026, 11, 19, 12, tzinfo=main_task_gate.ZONE)
    normalize = main_task_gate._now
    monkeypatch.setattr(main_task_gate, "_now", lambda value=None: normalize(value or noon))
    monkeypatch.setattr(daily_routines, "_now", lambda value=None: normalize(value or noon))
    monkeypatch.setattr(daily_goals, "today", lambda: noon.date().isoformat())
    user, instance = "TEST ONLY", "test-instance"
    node_id, ident = "test-task", "TEST-ONLY-conversation"
    task = session_graph.upsert_context(user, instance, {"node_id": node_id, "title": "Test review"})
    other = session_graph.upsert_context(user, instance, {"node_id": "other", "title": "Other task"})
    daily_goals.ensure_schema()
    with database.connect() as conn:
        for item in (task, other):
            step_id = item["node_id"] + "-step"
            session_graph._save(conn, user, {**item, "timeline_selected": True, "plan": {"materials": [
                {"actions": [{"id": step_id, "action": "TEST ONLY step", "minutes": 5, "completed": False}]}]}}, "test")
        day = noon.date().isoformat()
        plan = {"confirmed": True, "version": 1, "day": day, "updated_at": noon.isoformat(),
                "items": [{"task_id": item["id"], "floor": {"end": item["node_id"] + "-step",
                          "step_ids": [item["node_id"] + "-step"]}} for item in (task, other)]}
        conn.execute("INSERT OR REPLACE INTO daily_goal_plans VALUES(?,?,?,?)", (user, day, 1, json.dumps(plan)))
    task = session_graph.get_task(user, task["id"])
    assert main_task_gate.summary(user)["next_step"]["task_id"] == task["id"]
    started = session_graph.mutate(user, task["id"], "start", version=task["version"], op_id="test-start")
    assert started["ok"]
    dota_ledger.ensure_schema()
    client = sg_core_client.Client("test-only-token",
        on_node=lambda key, data: session_graph.project_core_card(user, key, data),
        on_award=sg_core_client.bank_awards)
    monkeypatch.setattr(sg_core_client, "_client", client)
    client.online = True
    client.sessions[ident] = {"state": "open"}
    at = int(time.time() * 1000)
    reply = {"conversationId": ident, "completedAt": at, "messageId": "test-reply",
             "section": "attention", "nodeId": node_id, "status": "web_reply"}
    client.pending[ident] = reply
    sent = []

    def request(path, value):
        sent.append((path, value))
        client.apply({"entity": "meta", "id": "reviewed-reply:" + ident, "seq": 1,
                      "data": {"value": reply}})
        client.apply({"entity": "meta", "id": "reply:" + ident, "seq": 2, "data": None})
        entry = {"nodeId": node_id, "title": "Test review", "savedAt": at, "tier": "low", "pointsVersion": 2}
        for seq in (3, 4):
            client.apply({"entity": "rewards", "id": "award:" + node_id, "seq": seq,
                          "data": {"coreIssued": True, "entry": entry}})
        card = {"type": "Task", "status": "completed", "visible": False,
                "reviewedAt": at, "user": {"accepted": True}}
        assert client.apply({"entity": "nodes", "id": node_id, "seq": 5, "data": card})
        assert not client.apply({"entity": "nodes", "id": node_id, "seq": 6, "data": card})
        return {"ok": True}

    monkeypatch.setattr(client, "request", request)
    entry = task_console.read(user, instance)["rows"][0]
    receipt = task_console.request_review(user, instance, entry["id"], entry["revision"])
    assert sent[0][1]["id"] == receipt["request_id"]
    assert task_console.action_status(user, instance, receipt["request_id"]) == {"status": "applied", "error": ""}
    assert task_console.read(user, instance)["rows"][0]["state"] == "reviewed"
    assert session_graph.get_task(user, task["id"])["completed"]
    assert session_graph.execution(user).get("phase") != "running"
    assert not session_graph.get_task(user, other["id"])["completed"]
    assert main_task_gate.summary(user)["next_step"]["task_id"] == other["id"]
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM dota_rewards WHERE user_id=? AND node_id=?",
                            (user, node_id)).fetchone()[0] == 1


def test_core_console_wait_and_resume_keep_the_same_durable_receipt(monkeypatch, tmp_path):
    from focusflow_web import database, session_graph, sg_core_client, task_console

    monkeypatch.setattr(database, "DB_PATH", tmp_path / "console.sqlite3")
    user, instance = "test-console-user", "test-console-instance"
    monkeypatch.setattr(session_graph, "primary_instance", lambda candidate: instance if candidate == user else None)
    row = {"id": "task:test-node", "nodeId": "test-node", "kind": "task",
           "revision": "before-wait", "state": "active", "resumable": False}
    sent = []

    class Core:
        def console_rows(self):
            return [dict(row)]

        def request(self, path, command):
            assert path == "/interaction"
            sent.append(command)
            payload = command["payload"]
            if payload["action"] == "wait":
                queued = task_console.wait_outbox(user, instance, row["nodeId"])["requests"]
                assert queued == [{"request_id": command["id"], **payload}]
                assert task_console.wait_outbox(user, "other-instance", row["nodeId"])["requests"] == []
                # The close path consumed this request while normal delivery was in flight.
                task_console.resolve(user, instance, [{"request_id": command["id"], "error": ""}])
                row.update(state="waiting", revision="after-wait", resumable=True)
            else:
                row.update(state="active", revision="after-resume", resumable=False)
            return {"ok": True}

    core = Core()
    monkeypatch.setattr(sg_core_client, "for_user", lambda candidate: core if candidate == user else None)
    wait = task_console.request_action(user, instance, row["id"], row["revision"], "wait")
    assert task_console.action_status(user, instance, wait["request_id"]) == {"status": "applied", "error": ""}
    assert task_console.wait_outbox(user, instance, row["nodeId"])["requests"] == []
    with pytest.raises(ValueError, match="变化"):
        task_console.request_action(user, instance, row["id"], "before-wait", "resume")
    resume = task_console.request_action(user, instance, row["id"], row["revision"], "resume")
    assert task_console.action_status(user, instance, resume["request_id"]) == {"status": "applied", "error": ""}
    assert [command["id"] for command in sent] == [wait["request_id"], resume["request_id"]]
