"""Read-only resource and identity audit of parked panes and their listener."""
import json
from pathlib import Path
import time

import psutil

from parking import ROOT, audit_one, identity, now, same_process, save_json

entries = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in (ROOT / "runtime/parked").glob("*.json")
]
entries = [entry for entry in entries if entry.get("status") == "parked"]
checks = {entry["pane"]["pane_id"]: audit_one(entry) for entry in entries}
listener = json.loads((ROOT / "runtime/watcher-state.json").read_text(encoding="utf-8"))
processes = [psutil.Process(entry["waiter"]["pid"]) for entry in entries]
watcher = psutil.Process(listener["pid"])
if (Path(watcher.cmdline()[-1]).resolve() != ROOT / "watcher.mjs"
        or watcher.name().lower() != "node.exe"):
    raise RuntimeError("listener process identity changed")
launcher = watcher.parent()
if (launcher.name().lower() != "pythonw.exe"
        or Path(launcher.cmdline()[-1]).resolve() != ROOT / "launch.pyw"):
    raise RuntimeError("listener launcher identity changed")
processes.extend([watcher, launcher])
identities = [identity(process) for process in processes]
before = sum(sum(process.cpu_times()[:2]) for process in processes)
started = time.monotonic()
time.sleep(5)
elapsed = time.monotonic() - started
after = sum(sum(process.cpu_times()[:2]) for process in processes)
if not all(same_process(record) for record in identities):
    raise RuntimeError("owned process changed during CPU observation")
receipt = {
    "checked_at": now(), "parked_count": len(entries),
    "owned_process_count": len(processes), "sample_seconds": round(elapsed, 3),
    "owned_cpu_percent": round((after - before) / elapsed / psutil.cpu_count() * 100, 4),
    "owned_memory_mb": round(sum(process.memory_info().rss for process in processes) / 1048576, 1),
    "waiter_memory_mb": round(sum(process.memory_info().rss for process in processes[:-2]) / 1048576, 1),
    "listener_connected": listener["connected"], "pending": listener["pending"],
    "checks": checks, "processes": identities,
}
save_json(ROOT / "runtime/current-audit.json", receipt)
print(json.dumps({key: value for key, value in receipt.items() if key not in ("checks", "processes")}))
