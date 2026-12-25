"""Explicit idle-pane acceptance: drag, park, Enter, and leave parked."""
import argparse
import json
import os
from pathlib import Path
import time

import psutil

import parking


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def until(check, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.5)
    raise RuntimeError("Agent parking acceptance timed out")


def snapshot():
    return parking.herdr("api", "snapshot")["snapshot"]


def api(method, params):
    address = os.environ["HERDR_SOCKET_PATH"]
    if not address.startswith("\\\\.\\pipe\\"):
        address = "\\\\.\\pipe\\" + address
    with open(address, "r+b", buffering=0) as pipe:
        pipe.write((json.dumps({"id": "parking-acceptance", "method": method,
                                "params": params}) + "\n").encode("utf-8"))
        reply = json.loads(pipe.readline())
    if reply.get("error"):
        raise RuntimeError(str(reply["error"]))
    return reply["result"]


def screen(pane_id):
    return parking.hidden_run([parking.HERDR, "pane", "read", pane_id,
                               "--source", "visible", "--lines", "60"])


def move(pane, above):
    current = snapshot()
    marker = next(p for p in current["panes"] if p["workspace_id"] == pane["workspace_id"]
                  and p.get("tokens", {}).get("sidebar_separator") == "workspace-retention")
    tabs = [tab["tab_id"] for tab in current["tabs"] if tab["workspace_id"] == pane["workspace_id"]]
    index = tabs.index(marker["tab_id"])
    api("tab.move", {"tab_id": pane["tab_id"], "insert_index": index + (0 if above else 1)})


def position(pane, above):
    state = read(parking.ROOT / "runtime/watcher-state.json")
    return any(p["terminal"] == pane["terminal_id"] and p["above"] == above
               for p in state["positions"])


def append_events(path, offset):
    with Path(path).open("rb") as handle:
        handle.seek(offset)
        return [json.loads(line) for line in handle if line.strip()]


def check_target(pane_id):
    live = parking.herdr("pane", "get", pane_id)["pane"]
    pane = parking.prepare_auto(pane_id, live, live["agent_session"]["value"])
    if pane["agent"] not in ("claude", "omp"):
        raise RuntimeError("this acceptance is for idle Claude/OMP only")
    journal = parking.state_path(pane)
    previous = read(journal) if journal.exists() else {}
    continuing = previous.get("status") == "awake" and parking.same_process(previous["resumed"])
    if continuing:
        pane = previous["pane"]
    history = pane["thread"]["rollout_path"]
    history_size = 0 if continuing else Path(history).stat().st_size
    initial_screen = screen(pane_id)
    others = []
    for item in snapshot()["panes"]:
        if item["pane_id"] != pane_id and item.get("agent") not in (None, "maki"):
            info = parking.herdr("pane", "process-info", "--pane", item["pane_id"])["process_info"]
            others.extend(parking.identity(psutil.Process(p["pid"]))
                          for p in info["foreground_processes"] if psutil.pid_exists(p["pid"]))
    result = {"pane": pane_id, "agent": pane["agent"], "session": pane["session_id"],
              "started_at": parking.now(), "before_screen": initial_screen}
    # Use the same boundary crossing as a user drag, never force parking via API.
    if continuing:
        result["continued_existing_wake"] = True
        if pane.get("title") is None and live.get("title") == pane["terminal_title_stripped"]:
            parking.restore_agent_metadata(pane)
    else:
        move(pane, False)
        until(lambda: position(pane, False), 20)
        move(pane, True)
        parked = until(lambda: journal.exists() and read(journal).get("status") == "parked" and read(journal))
        result["parking_checks"] = parking.audit_one(parked)
        parked_screen = screen(pane_id)
        assert "\u6309 Enter \u76f4\u63a5\u6062\u590d\u539f\u4f1a\u8bdd" in parked_screen
        assert parked_screen.strip().endswith(">")
        result["prompt_visible"] = True
        result["parked_screen"] = parked_screen
        parking.herdr("pane", "send-keys", pane_id, "enter")
    awake = until(lambda: read(journal).get("status") == "awake" and read(journal))
    expected = pane.get("session_ref", pane["session_id"])
    until(lambda: (p := parking.herdr("pane", "get", pane_id)["pane"]).get("agent") == pane["agent"]
          and (p.get("agent_session") or {}).get("value") == expected)
    assert not awake["prompt_submitted"]
    assert awake["wake_argv"] == pane["resume_argv"]
    assert awake["resumed"]["pid"] != pane["native"]["pid"]

    def ready():
        try:
            current = parking.herdr("pane", "get", pane_id)["pane"]
            return parking.prepare_auto(pane_id, current, expected)
        except RuntimeError:
            return False

    restored = until(ready)
    assert restored.get("effective") == pane.get("effective")
    for key in ("pane_id", "tab_id", "terminal_id", "workspace_id", "cwd", "label", "title"):
        assert restored.get(key) == pane.get(key), (key, restored.get(key), pane.get(key))
    time.sleep(2)
    assert read(journal)["status"] == "awake", "Enter wake must not immediately repark"
    result["after_screen"] = screen(pane_id)
    result["same_session_and_settings"] = True
    result["no_immediate_repark"] = True
    result["new_pid"] = awake["resumed"]["pid"]
    move(pane, False)
    until(lambda: position(pane, False), 20)
    move(pane, True)
    until(lambda: read(journal).get("status") == "parked")
    events = append_events(history, history_size)
    if continuing:
        events = [event for event in events if event.get("timestamp", "") >= previous["saved_at"]]
    if pane["agent"] == "claude":
        assert not any(e.get("type") == "api-request"
                       or e.get("type") == "user" and not e.get("isMeta") for e in events)
    else:
        assert not any(e.get("type") == "message" for e in events)
    assert all(parking.same_process(p) for p in others), "an unrelated process changed"
    result.update(no_message_or_model_request=True, unrelated_processes_preserved=True,
                  left_parked=True, appended_types=[e.get("type") for e in events],
                  completed_at=parking.now())
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pane", action="append", required=True)
    args = parser.parse_args()
    os.environ.update(read(parking.ROOT / "runtime/service.json")["herdr_env"])
    receipt = parking.ROOT / "runtime/multi-agent-parking-verification.json"
    results = read(receipt).get("panes", []) if receipt.exists() else []
    for pane_id in args.pane:
        result = check_target(pane_id)
        results = [item for item in results if item["pane"] != pane_id] + [result]
        parking.save_json(receipt, {"passed": all(
            any(item["pane"] == target for item in results) for target in args.pane),
            "panes": results})
        print(json.dumps({key: value for key, value in result.items() if "screen" not in key},
                         ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
