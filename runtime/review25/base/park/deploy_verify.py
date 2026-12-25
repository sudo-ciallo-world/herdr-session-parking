"""One authorized plugin reload and listener-only deployment, with readbacks."""
import json
import os
from pathlib import Path
import subprocess
import time

import psutil
import parking
from agent_adapters import empty_omp_composer
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
config = json.loads((ROOT / "runtime/service.json").read_text(encoding="utf-8"))
os.environ.update(config["herdr_env"])
receipt = {"started_at": parking.now(), "steps": []}
destination = ROOT / "runtime/deployment-verification-20261030.json"
if destination.exists() and "single-plugin-reload-submitted" in json.loads(
        destination.read_text(encoding="utf-8")).get("steps", []):
    raise RuntimeError("The authorized single reload was already submitted; use read-only checks")


def wait(predicate, timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(.2)
    raise TimeoutError("Deployment readback did not become ready")


def pane():
    return parking.herdr("pane", "get", "w8:pJN")["pane"]


def screen():
    return parking.hidden_run([parking.HERDR, "pane", "read", "w8:pJN",
                               "--source", "visible", "--lines", "30"])


before = pane()
receipt["before"] = before
before_state = json.loads((ROOT / "runtime/watcher-state.json").read_text())
receipt["old_watcher_pid"] = before_state["pid"]
try:
    assert before.get("agent") == "omp" and before.get("agent_status") in ("idle", "done")
    assert empty_omp_composer(screen()), "pJN has input; do not reload"
    session = before["agent_session"]["value"]
    parking.herdr("pane", "send-text", "w8:pJN", "/reload-plugins")
    wait(lambda: "/reload-plugins" in screen())
    time.sleep(.5)
    current = pane()
    assert current["agent_session"]["value"] == session and current["agent_status"] in ("idle", "done")
    parking.herdr("pane", "send-keys", "w8:pJN", "enter")
    reload_at = time.monotonic()
    receipt["steps"].append("single-plugin-reload-submitted")
    save_json(destination, receipt)
    after = wait(lambda: (p := pane()) and p.get("tokens", {}).get("model") == "gemini"
                 and p.get("tokens", {}).get("short_model") == "gemini" and p)
    receipt["after_reload"] = after
    receipt["reload_to_model_seconds"] = time.monotonic() - reload_at
    def title():
        snap = parking.herdr("api", "snapshot")["snapshot"]
        tab = next(t for t in snap["tabs"] if t["tab_id"] == after["tab_id"])
        return tab if "gemini" in tab.get("label", "") else None
    receipt["updated_tab"] = wait(title, 5)
    receipt["reload_to_tab_seconds"] = time.monotonic() - reload_at
    receipt["history_exists"] = Path(session).is_file()
    receipt["pJN_screen"] = screen()
    command = ("Stop-ScheduledTask -TaskName 'HerdrSessionParking'; "
               "Start-Sleep -Milliseconds 600; Start-ScheduledTask -TaskName 'HerdrSessionParking'")
    result = subprocess.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
                             "-Command", command], capture_output=True, text=True,
                            timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    def listener():
        state = json.loads((ROOT / "runtime/watcher-state.json").read_text())
        return state if (state["pid"] != before_state["pid"] and state["connected"]
                         and not state["last_error"] and not state.get("recovery_running")) else None
    state = wait(listener, 60)
    receipt["watcher"] = state
    receipt["pHB"] = parking.herdr("pane", "get", "w8:pHB")["pane"]
    snap = parking.herdr("api", "snapshot")["snapshot"]
    receipt["pJN_tab"] = next(tab for tab in snap["tabs"] if tab["tab_id"] == after["tab_id"])
    receipt["vikunja"] = [p for p in snap["panes"] if p["workspace_id"] in {
        ws["workspace_id"] for ws in snap["workspaces"] if ws.get("label") == "Vikunja Task Queue"}]
    receipt["old_listener_exited"] = not psutil.pid_exists(before_state["pid"])
    receipt["completed_at"] = parking.now()
    receipt["passed"] = True
    print(json.dumps({"passed": True, "new_watcher": state["pid"],
        "pHB": receipt["pHB"]["agent"], "pJN_model": after["tokens"]["model"],
        "pJN_tab": receipt["pJN_tab"]["label"], "history_exists": receipt["history_exists"]}), flush=True)
except Exception as error:
    receipt["error"] = str(error)
    receipt["passed"] = False
    raise
finally:
    save_json(destination, receipt)
