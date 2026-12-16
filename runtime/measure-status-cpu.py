import json
from datetime import datetime, timezone
from pathlib import Path
import time

import psutil


def sample():
    ports = {row.pid: row.laddr.port for row in psutil.net_connections("tcp")
             if row.status == "LISTEN" and row.laddr.port in (7676, 8767, 8787, 8789)}
    result = {}
    for process in psutil.process_iter(["cmdline", "create_time", "cpu_times"]):
        row = process.info
        argv = [str(arg).lower().replace("\\", "/") for arg in row["cmdline"] or ()]
        if any(arg.endswith("/watcher.mjs") and "herdr-session-parking" in arg for arg in argv):
            kind = "parking"
        elif any(arg.endswith("/herdr-reminder/reminder.pyw") for arg in argv):
            kind = "reminder"
        elif ports.get(process.pid) == 7676:
            kind = "taskquay"
        elif ports.get(process.pid) == 8787:
            kind = "phone"
        elif ports.get(process.pid) == 8789:
            kind = "sg-core"
        elif ports.get(process.pid) == 8767:
            kind = "focusflow"
        elif any(arg.endswith("/gal-mute-hotkey/galmute.ahk") for arg in argv):
            kind = "gal"
        else:
            continue
        if row["cpu_times"]:
            cpu = row["cpu_times"]
            result[(kind, process.pid, row["create_time"])] = cpu.user + cpu.system
    return result


before = sample()
started = time.monotonic()
started_at = datetime.now(timezone.utc)
time.sleep(60)
ended_at = datetime.now(timezone.utc)
after = sample()
elapsed = time.monotonic() - started
results = [
    {"service": key[0], "pid": key[1], "one_core_percent": (after[key] - before[key]) * 100 / elapsed}
    for key in sorted(before.keys() & after.keys())]
diag = Path.home() / ".taskquay-trial/state/logs/server-diagnostics.jsonl"
pid = next((row["pid"] for row in results if row["service"] == "taskquay"), -1)
active_requests, overlaps = {}, {}
with diag.open(encoding="utf-8") as stream:
    for raw in stream:
        try:
            row = json.loads(raw)
            if row.get("pid") != pid or not row.get("requestId"):
                continue
            at = datetime.fromisoformat(row["ts"])
            if row.get("event") == "mcp_exchange_started" and at <= ended_at:
                active_requests[row["requestId"]] = row.get("tool") or row.get("method")
            elif row.get("event") == "mcp_exchange_finished":
                tool = active_requests.pop(row["requestId"], None)
                if tool and at >= started_at:
                    overlaps[row["requestId"]] = tool
        except (ValueError, KeyError):
            continue
overlaps.update(active_requests)
required = {"parking", "reminder", "taskquay", "phone", "gal", "sg-core", "focusflow"}
passed = required <= {row["service"] for row in results} and not overlaps and all(
    row["one_core_percent"] < 2 for row in results if row["service"] not in {"sg-core", "focusflow"})
print(json.dumps({"seconds": elapsed, "started_at": started_at.isoformat(), "ended_at": ended_at.isoformat(),
                  "processes": results, "mcp_requests_during_sample": list(overlaps.values()), "passed": passed}))
raise SystemExit(0 if passed else 1)
