"""Deploy only the parking listener; never send input to an Agent."""
import json
import os
from pathlib import Path
import subprocess
import time

import psutil

import parking
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "runtime"


def main():
    os.environ.update(json.loads((RUNTIME / "service.json").read_text())["herdr_env"])
    before = json.loads((RUNTIME / "watcher-state.json").read_text())
    old = psutil.Process(before["pid"])
    old_created = old.create_time()
    assert str(ROOT / "watcher.mjs") in old.cmdline()
    servers = [
        {"pid": process.pid, "created": process.create_time()}
        for process in psutil.process_iter(["name", "cmdline"])
        if process.info["name"].lower() == "herdr.exe"
        and "server" in (process.info["cmdline"] or [])
    ]
    journals = sorted(path.name for path in (RUNTIME / "parked").glob("*.json"))
    receipt = {"started_at": parking.now(), "old_pid": old.pid, "servers": servers}
    destination = RUNTIME / "listener-deployment-20261030.json"
    try:
        command = (
            "$ErrorActionPreference='Stop'; "
            "Stop-ScheduledTask -TaskName 'HerdrSessionParking'; "
            "Start-Sleep -Milliseconds 600; "
            "Start-ScheduledTask -TaskName 'HerdrSessionParking'"
        )
        result = subprocess.run(
            ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
            capture_output=True, text=True, timeout=20,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        if result.returncode:
            raise RuntimeError(result.stderr.strip())
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            state = json.loads((RUNTIME / "watcher-state.json").read_text())
            if (state["pid"] != old.pid and state["connected"] and state.get("layout_ready_at")
                    and state.get("startup_attempts", 0) and not state.get("last_error")
                    and not state.get("recovery_running")):
                break
            time.sleep(.25)
        else:
            raise TimeoutError("Listener health did not settle; inspect watcher-state.json")
        receipt["watcher"] = state
        receipt["old_listener_exited"] = not (
            psutil.pid_exists(old.pid) and psutil.Process(old.pid).create_time() == old_created)
        assert receipt["old_listener_exited"]
        assert all(psutil.Process(item["pid"]).create_time() == item["created"] for item in servers)
        assert all((RUNTIME / "parked" / name).is_file() for name in journals)
        snap = parking.herdr("api", "snapshot")["snapshot"]
        receipt["panes"] = {p["pane_id"]: p for p in snap["panes"]
                            if p["pane_id"] in ("w8:pHB", "w8:pJN")}
        receipt["tabs"] = [t for t in snap["tabs"]
                           if t["tab_id"] in {p["tab_id"] for p in receipt["panes"].values()}]
        queues = {w["workspace_id"] for w in snap["workspaces"]
                  if w.get("label") == "Vikunja Task Queue"}
        receipt["vikunja_panes"] = [p for p in snap["panes"] if p["workspace_id"] in queues]
        receipt["vikunja_tabs"] = [t for t in snap["tabs"] if t["workspace_id"] in queues]
        for workspace in queues:
            assert sum(p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"
                       for p in receipt["vikunja_panes"] if p["workspace_id"] == workspace) == 1
        assert receipt["panes"]["w8:pHB"]["agent"] == "parked-omp"
        receipt["passed"] = True
        print(json.dumps({"passed": True, "old_pid": old.pid, "new_pid": state["pid"],
                          "connected": state["connected"], "last_error": state["last_error"],
                          "pHB": receipt["panes"]["w8:pHB"]["agent"],
                          "pJN_model": receipt["panes"]["w8:pJN"].get("tokens", {}).get("model"),
                          "vikunja_workspaces": sorted(queues)}))
    except Exception as error:
        receipt.update(passed=False, error=str(error))
        raise
    finally:
        receipt["finished_at"] = parking.now()
        save_json(destination, receipt)


if __name__ == "__main__":
    main()
