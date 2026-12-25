"""Reload only the 8767 owner using its existing persistent monitor."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

POMODORO = Path("C:/Users/user/Downloads/meme-calculate-pnl-master/meme-calculate-pnl-master/pomodoro")
sys.path[:0] = [str(POMODORO / "src"), str(POMODORO / "scripts")]
import psutil
from reload_web_task_surface import listening_owner, read, restore_graph
from focusflow_web import database, daily_routines, service_control, session_graph
from focusflow_web.session_graph_service import REVISION


def eligibility():
    state = read("/healthz")
    desktop = read("/api/desktop-execution", True)["health"]
    pid = int(state["pid"])
    proc = psutil.Process(pid)
    if (state["service"] != "session-graph" or listening_owner() != pid or
            "focusflow_web.session_graph_service" not in proc.cmdline()):
        raise RuntimeError("Unexpected 8767 owner")
    if desktop.get("busy") or desktop.get("editor_open"):
        raise RuntimeError("Desktop action or editor active")
    monitor = service_control.try_acquire_named_mutex("Local\\FocusFlow-Service-Monitor-v1", timeout_ms=0)
    if monitor is not None:
        monitor.close()
        raise RuntimeError("FocusFlow service monitor not active")
    return state, desktop, proc


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--apply", action="store_true")
    cli.add_argument("--launcher-tree", action="store_true")
    args = cli.parse_args()
    state, desktop, proc = eligibility()
    created = proc.create_time()
    if not args.apply:
        print(json.dumps({"eligible": True, "pid": proc.pid, "renderer": desktop.get("renderer")}))
        return

    session_graph.checkpoint_executions()
    daily_routines.checkpoint()
    with database.connect() as conn:
        if conn.execute("SELECT 1 FROM sg_tasks WHERE json_extract(data,'$.plan_status')='planning' LIMIT 1").fetchone():
            raise RuntimeError("A task planner is still running")
        active = [dict(row) for row in conn.execute(
            "SELECT user_id,data FROM sg_execution WHERE json_extract(data,'$.phase')='running'")]
        routines = [dict(row) for row in conn.execute(
            "SELECT user_id,day,kind,data FROM ff_routines WHERE json_extract(data,'$.status')='running'")]
    _, latest, current = eligibility()
    if (current.pid != proc.pid or current.create_time() != created or
            latest.get("last_action") != desktop.get("last_action")):
        raise RuntimeError("8767 owner or user action changed before reload")
    if args.launcher_tree:
        launcher = proc.parent()
        if (launcher is None or launcher.name().lower() != "pythonw.exe" or
                "focusflow_web.session_graph_service" not in launcher.cmdline() or
                {child.pid for child in launcher.children()} != {proc.pid}):
            raise RuntimeError("8767 launcher tree could not be uniquely verified")
        subprocess.run([r"C:\Windows\System32\taskkill.exe", "/PID", str(launcher.pid), "/T", "/F"],
                       capture_output=True, timeout=10, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        proc.terminate()
    proc.wait(timeout=8)

    deadline = time.monotonic() + 65
    while time.monotonic() < deadline:
        try:
            state = read("/healthz")
            if state["pid"] != proc.pid and state["revision"] == REVISION:
                after = read("/api/desktop-execution", True)["health"]
                if after.get("renderer") == desktop.get("renderer") and not after.get("last_error"):
                    break
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(.5)
    else:
        raise RuntimeError("Existing monitor did not restore the service and renderer")
    restored = restore_graph(active)
    for row in routines:
        saved = json.loads(row["data"])
        routine = daily_routines.state(row["user_id"])
        if routine["day"] != row["day"]:
            continue
        item = next(item for item in routine["items"] if item["kind"] == row["kind"])
        if item.get("started_at") == saved.get("started_at") and item["status"] == "paused":
            daily_routines.update(row["user_id"], row["kind"], "start", allow_paused_temporary=True)
    print(json.dumps({"oldPid": proc.pid, "newPid": state["pid"], "renderer": after.get("renderer"),
                      "restoredAttempts": len(restored), "routinesChecked": len(routines),
                      "core": state.get("sg_core")}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"reload": False, "type": type(error).__name__,
                          "reason": error.args[0] if type(error) is RuntimeError else None}), file=sys.stderr)
        raise SystemExit(1)
