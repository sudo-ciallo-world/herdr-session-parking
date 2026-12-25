"""One-shot acceptance for migrating the three observed legacy frozen panes."""
import json
import os
from pathlib import Path
import time

import psutil
import parking

ROOT = parking.ROOT
RECEIPT = ROOT / "runtime/parking-repair-verification.json"
TARGET = "w8:pEW"
EXPECTED_TERMINALS = {
    "term_65de7631d67a450",
    "term_65e26e5544fa685",
    "term_65e70ba848fd0116",
}


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def until(check, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.5)
    raise RuntimeError("acceptance condition timed out")


def screen(pane_id):
    return parking.hidden_run([parking.HERDR, "pane", "read", pane_id,
                               "--source", "visible", "--lines", "40"])


def main():
    os.environ.update(read(ROOT / "runtime/service.json")["herdr_env"])
    frozen = [read(ROOT / "runtime/frozen" / (terminal + ".json"))
              for terminal in EXPECTED_TERMINALS]
    assert {record["pane"]["terminal_id"] for record in frozen} == EXPECTED_TERMINALS
    before_panes = parking.herdr("pane", "list")["panes"]
    others = []
    for pane in before_panes:
        if pane.get("agent") and pane["terminal_id"] not in EXPECTED_TERMINALS:
            info = parking.herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
            others.extend(parking.identity(psutil.Process(p["pid"]))
                          for p in info["foreground_processes"])
    drafts = {r["pane"]["pane_id"]: screen(r["pane"]["pane_id"])
              for r in frozen if r["pane"]["pane_id"] != TARGET}
    original = parking.herdr("pane", "get", TARGET)["pane"]
    prepared = parking.prepare_auto(TARGET, original, original["agent_session"]["value"])
    journal_path = parking.state_path(prepared)
    history_size = Path(prepared["thread"]["rollout_path"]).stat().st_size
    watcher = read(ROOT / "runtime/watcher-state.json")
    old_watcher = None
    if psutil.pid_exists(watcher["pid"]):
        process = psutil.Process(watcher["pid"])
        assert process.cmdline()[1] == str(ROOT / "watcher.mjs")
        assert process.parent().cmdline()[1] == str(ROOT / "launch.pyw")
        old_watcher = parking.identity(process)
    result = {"started_at": parking.now(), "target": TARGET,
              "session": prepared["session_id"], "before_settings": prepared["effective"]}
    parking.save_json(RECEIPT, result)
    if old_watcher:
        parking.hidden_run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                            "Stop-ScheduledTask -TaskName HerdrSessionParking"])
        until(lambda: not parking.same_process(old_watcher), 20)
    parking.hidden_run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                        "Start-ScheduledTask -TaskName HerdrSessionParking"])
    until(lambda: (s := read(ROOT / "runtime/watcher-state.json"))["pid"] != watcher["pid"]
          and s["connected"] and not s["frozen"])
    until(lambda: journal_path.exists() and read(journal_path).get("status") == "parked")
    record = read(journal_path)
    result["parking_checks"] = parking.audit_one(record)
    result["prompt_visible"] = "\u6309 Enter \u76f4\u63a5\u6062\u590d\u539f\u4f1a\u8bdd" in screen(TARGET)
    assert result["prompt_visible"]
    result["legacy_recovered"] = []
    for old in frozen:
        current = read(ROOT / "runtime/frozen" / (old["pane"]["terminal_id"] + ".json"))
        assert current["status"] == "awake"
        if old["pane"]["pane_id"] != TARGET:
            live = parking.herdr("pane", "get", old["pane"]["pane_id"])["pane"]
            assert live.get("tokens", {}).get("session_parked") != "true"
            assert all(parking.same_process(p) for p in old["roots"])
        result["legacy_recovered"].append(old["pane"]["pane_id"])
    draft_pane = "w8:pGF"
    draft_line = next(line for line in drafts[draft_pane].splitlines()
                      if line.startswith("\u203a ") and "[Image #1]" in line)
    assert draft_line in screen(draft_pane)
    result["image_draft_preserved"] = True
    parking.save_json(RECEIPT, result)
    # Scoped terminal input to a verified empty waiter, never the user's composer.
    parking.herdr("pane", "send-keys", TARGET, "enter")
    until(lambda: read(journal_path).get("status") == "awake")
    until(lambda: parking.herdr("pane", "get", TARGET)["pane"].get("agent") == "codex")
    time.sleep(3)
    live = parking.herdr("pane", "get", TARGET)["pane"]
    resumed = parking.prepare_auto(TARGET, live, prepared["session_id"])
    assert resumed["session_id"] == prepared["session_id"]
    assert resumed["effective"] == prepared["effective"]
    result["enter_resumed_same_session_and_settings"] = True
    parking.auto_park(TARGET, live["terminal_id"], prepared["session_id"])
    assert "\u6309 Enter \u76f4\u63a5\u6062\u590d\u539f\u4f1a\u8bdd" in screen(TARGET)
    with open(prepared["thread"]["rollout_path"], "rb") as handle:
        handle.seek(history_size)
        appended = [json.loads(line) for line in handle if line.strip()]
    assert not any(r.get("payload", {}).get("type") in ("user_message", "task_started")
                   for r in appended)
    result["no_task_submitted"] = True
    result["unrelated_processes_preserved"] = all(parking.same_process(p) for p in others)
    assert result["unrelated_processes_preserved"]
    result["completed_at"] = parking.now()
    parking.save_json(RECEIPT, result)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
