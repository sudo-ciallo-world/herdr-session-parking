"""Reload only the parking listener and measure its actual task startup and idle CPU."""
import json
import os
from pathlib import Path
import subprocess
import time

import psutil

import parking
from parking_state import save_json
from process_control import identity, same_process

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime"
TASK = "HerdrSessionParking"
TARGET = "w8:p0W"
SESSION = "ed89b650-5a43-4b3f-97c8-3b8450d0c9dc"
PROTECTED = {"w8:p0S", "w8:p0V", "w8:p0Y"}
CHECK = Path.home() / ".agents/skills/background-local-service/scripts/check-no-window.ps1"
DEST = RUN / "agy-manual-acceptance-20261126.json"
TEST_RUNS = {
    "bare": "agy-drag-5df541e6",
    "switched": "agy-drag-8ea122c6",
    "launch_options": "agy-drag-1498fa48",
}


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def state():
    return load(RUN / "watcher-state.json")


def panes():
    return {p["pane_id"]: p for p in parking.herdr("api", "snapshot")["snapshot"]["panes"]}


def hidden(args, timeout):
    return subprocess.run(args, capture_output=True, encoding="utf-8", errors="replace",
                          timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)


def wait(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := check():
            return value
        time.sleep(.25)
    raise TimeoutError("parking listener stop/start did not settle")


def process_group(watcher):
    parent = watcher.parent()
    owner = parent if parent and str(ROOT / "launch.pyw") in parent.cmdline() else watcher
    return [owner, *owner.children(recursive=True)]


def cpu(watcher):
    now = time.monotonic()
    values = {}
    for process in process_group(watcher):
        try:
            user, kernel, *_ = process.cpu_times()
            values[(process.pid, process.create_time(), process.name())] = user + kernel
        except psutil.NoSuchProcess:
            continue
    return now, values


def main():
    os.environ.update(load(RUN / "service.json")["herdr_env"])
    receipt = {"started_at": parking.now()}
    try:
        if DEST.exists():
            previous = load(DEST)
            if not previous.get("passed"):
                receipt["previous_check_error"] = previous.get("error")
        receipt["isolated_tests"] = {
            name: {"evidence": f"{directory}/result.json", **load(RUN / directory / "result.json")}
            for name, directory in TEST_RUNS.items()
        }
        assert all(result["passed"] and result["park_seconds"] <= 12
                   for result in receipt["isolated_tests"].values())
        prior = state()
        assert prior["connected"] and not prior["pending"] and not prior["frozen"]
        assert not prior.get("recovery_running") and not prior.get("last_error")
        current = panes()
        assert current[TARGET]["agent"] == "parked-agy"
        above = {p["pane_id"] for p in prior["positions"] if p["above"]}
        assert not any((p.get("agent") or "") and not p["agent"].startswith("parked-")
                       for key, p in current.items() if key in above)
        assert not PROTECTED & above
        assert all(not (p.get("agent") or "").startswith("parked-") or key in above or
                   p.get("tokens", {}).get("spawned_by")
                   for key, p in current.items())
        receipt["protected_terminals"] = {key: current[key]["terminal_id"] for key in sorted(PROTECTED)}
        journal = load(RUN / "parked" / (SESSION + ".json"))
        assert journal["status"] == "parked" and journal["pane"]["pane_id"] == TARGET
        receipt["p0W"] = {"status": journal["status"], "session": SESSION,
                         "parked_at": journal["parked_at"], "effective": journal["pane"]["effective"],
                         "resume_argv": journal["pane"]["resume_argv"], "dragged_again": False}
        servers = [identity(p) for p in psutil.process_iter(["name", "cmdline"])
                   if (p.info["name"] or "").lower() == "herdr.exe"
                   and "server" in (p.info["cmdline"] or []) and "--session" not in p.info["cmdline"]]
        assert servers
        old = psutil.Process(prior["pid"])
        assert str(ROOT / "watcher.mjs") in old.cmdline()
        old_identity = identity(old)
        receipt["previous_pid"] = old.pid
        result = hidden(["schtasks.exe", "/end", "/tn", TASK], 15)
        assert result.returncode == 0, result.stdout or result.stderr
        wait(lambda: not same_process(old_identity), 15)
        check_output = RUN / "agy-manual-check-no-window-20261126.log"
        with check_output.open("wb") as output:
            result = subprocess.run(
                ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
                 "-ExecutionPolicy", "Bypass", "-File", str(CHECK), "-Task", TASK,
                 "-Seconds", "30"], stdout=output, stderr=subprocess.STDOUT,
                timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
        check_text = check_output.read_text(encoding="utf-8", errors="replace").strip()
        receipt["no_window"] = {"exit_code": result.returncode, "output": check_text}

        def ready():
            new = state()
            if (new["pid"] != old.pid and new["connected"] and new.get("layout_ready_at")
                    and not new.get("recovery_running") and not new["last_error"]):
                return new

        new = wait(ready, 20)
        assert result.returncode == 0 and "OK: no new visible window" in check_text
        assert not new["pending"] and not new["frozen"]
        watcher = psutil.Process(new["pid"])
        assert str(ROOT / "watcher.mjs") in watcher.cmdline()
        receipt["listener_pid"] = watcher.pid
        print(f"listener pid {watcher.pid}: no-window check passed; sampling 60s", flush=True)
        started, before = cpu(watcher)
        time.sleep(60)
        finished, after = cpu(watcher)
        elapsed = finished - started
        assert set(before) == set(after), "a service process changed during the CPU sample"
        rows = [{"pid": pid, "name": name, "cpu_start_s": old_cpu, "cpu_end_s": after[key],
                 "single_core_percent": (after[key] - old_cpu) / elapsed * 100}
                for key, old_cpu in before.items() for pid, _, name in [key]]
        receipt["cpu"] = {"elapsed_s": elapsed, "processes": rows,
                          "single_core_percent": sum(p["single_core_percent"] for p in rows)}
        assert receipt["cpu"]["single_core_percent"] < 2.0
        assert all(same_process(server) for server in servers)
        receipt["unchanged_server_pids"] = [server["pid"] for server in servers]
        current = panes()
        assert current[TARGET]["agent"] == "parked-agy"
        assert all(current[k]["terminal_id"] == v
                   for k, v in receipt["protected_terminals"].items())
        receipt["passed"] = True
    except Exception as error:
        receipt.update(passed=False, error=repr(error))
        raise
    finally:
        receipt["finished_at"] = parking.now()
        save_json(DEST, receipt)


if __name__ == "__main__":
    main()
