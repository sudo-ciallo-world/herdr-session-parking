"""Reload only the installed parking task and record process/window evidence."""
from pathlib import Path
import subprocess
import time

import psutil

from verify_agy_manual_live import CHECK, ROOT, RUN, TASK, cpu, hidden, load, panes, state, wait
from parking import now
from parking_state import save_json
from process_control import identity, same_process
import os


def originals():
    return [identity(p) for p in psutil.process_iter(["name", "cmdline"])
            if (p.info["name"] or "").lower() == "herdr.exe"
            and "server" in (p.info["cmdline"] or []) and "--session" not in p.info["cmdline"]]


def verify_idle_service(s):
    if not s["connected"] or s["pending"] or s["frozen"] or s.get("recovery_running") or s["last_error"]:
        raise RuntimeError("production listener is not ready or has a pending transition")


def main():
    os.environ.update(load(RUN / "service.json")["herdr_env"])
    dest = RUN / "park-matrix-service-20261126.json"
    receipt = {"started_at": now()}
    try:
        prior = state()
        verify_idle_service(prior)
        servers = originals()
        current = panes()
        above = {p["pane_id"] for p in prior["positions"] if p["above"]}
        if not servers or any(current.get(key, {}).get("agent") and
                              not current[key]["agent"].startswith("parked-") for key in above):
            raise RuntimeError("unexpected production server or a live Agent above retention")
        original_agents = {p["terminal_id"]: p["agent"] for p in current.values() if p.get("agent")}
        previous = psutil.Process(prior["pid"])
        if str(ROOT / "watcher.mjs") not in previous.cmdline():
            raise RuntimeError("old parking PID identity changed")
        previous_id = identity(previous)
        receipt["previous_pid"] = previous.pid
        result = hidden(["schtasks.exe", "/end", "/tn", TASK], 15)
        if result.returncode:
            raise RuntimeError(result.stdout or result.stderr)
        receipt["old_task_stopped"] = True
        wait(lambda: not same_process(previous_id), 15)
        check_log = RUN / "park-matrix-check-no-window-20261126.log"
        with check_log.open("wb") as output:
            result = subprocess.run(
                ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
                 "-ExecutionPolicy", "Bypass", "-File", str(CHECK), "-Task", TASK, "-Seconds", "30"],
                stdout=output, stderr=subprocess.STDOUT, timeout=120,
                creationflags=subprocess.CREATE_NO_WINDOW)
        text = check_log.read_text(encoding="utf-8", errors="replace").strip()
        receipt["no_window"] = {"exit_code": result.returncode, "output": text}

        def new_state():
            s = state()
            return s if s["pid"] != previous_id["pid"] and s["connected"] and s.get("layout_ready_at") else None

        current_state = wait(new_state, 20)
        verify_idle_service(current_state)
        watcher = psutil.Process(current_state["pid"])
        if str(ROOT / "watcher.mjs") not in watcher.cmdline():
            raise RuntimeError("new PID is not running the intended listener")
        receipt["listener_pid"] = watcher.pid
        if result.returncode or "OK: no new visible window" not in text:
            raise RuntimeError("no-window check did not pass")
        print(f"listener PID {watcher.pid}; no-window passed; sampling 60s", flush=True)
        started, before = cpu(watcher)
        time.sleep(60)
        finished, after = cpu(watcher)
        elapsed = finished - started
        if set(before) != set(after):
            raise RuntimeError("parking process tree changed during sample")
        rows = [{"pid": key[0], "name": key[2], "started": key[1],
                 "cpu_start_s": initial, "cpu_end_s": after[key],
                 "single_core_percent": (after[key] - initial) / elapsed * 100}
                for key, initial in before.items()]
        receipt["cpu"] = {"elapsed_s": elapsed, "processes": rows,
                          "single_core_percent": sum(row["single_core_percent"] for row in rows)}
        if not all(same_process(s) for s in servers):
            raise RuntimeError("a production Herdr server changed")
        receipt["unchanged_server_pids"] = [s["pid"] for s in servers]
        remaining = {p["terminal_id"]: p["agent"] for p in panes().values() if p.get("agent")}
        receipt["preexisting_agent_count"] = len(original_agents)
        receipt["preexisting_agents_unchanged"] = all(remaining.get(k) == v for k, v in original_agents.items())
        if receipt["cpu"]["single_core_percent"] >= 2:
            raise RuntimeError("parking listener exceeded 2% of one core")
        receipt["passed"] = True
    except Exception as error:
        receipt.update(passed=False, error=repr(error))
        raise
    finally:
        receipt["finished_at"] = now()
        save_json(dest, receipt)


if __name__ == "__main__":
    main()
