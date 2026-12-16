"""Independent Gal and TaskQuay deployment transactions with read-only gates."""
import json
import runpy
import sys
import time
from pathlib import Path

d = runpy.run_path(str(Path(__file__).with_name("deploy-consumers-20261126.py")))
globals().update({k: v for k, v in d.items() if not k.startswith("__")})
ROOT = Path(__file__).with_name("consumer-redeploy-20261126")
STAGE = TQ / ".runtime/agy-idle-fixed-20261126"
TQ_FILES = [(TQ / "dist" / n, STAGE / n) for n in (
    "session-graph-agents.js", "session-graph-herdr-changes.js", "session-graph-router.js")]
DIAG = STATE.parent / "logs/server-diagnostics.jsonl"


def game_gate():
    foreground = guard_game()
    games = []
    for p in psutil.process_iter(["name", "exe"]):
        (name, path) = (str(p.info[k] or "").lower() for k in ("name", "exe"))
        if ((path.startswith("f:\\gal\\") and not path.startswith("f:\\gal\\sunshinetools\\")
                and name not in {"explorer.exe", "python.exe", "pythonw.exe"}) or
                name in {"dota2.exe", "cs2.exe", "valorant-win64-shipping.exe"}):
            games.append(name)
    stream = Path("C:/Program Files/Sunshine/config/sunshine.log")
    with stream.open("rb") as handle:
        size = handle.seek(0, 2)
        handle.seek(max(0, size - 2_000_000))
        lines = handle.read().splitlines()
    # Sunshine marks an active remote client independently of the desktop foreground window.
    latest = next((line for line in reversed(lines)
                   if b"CLIENT CONNECTED" in line or b"CLIENT DISCONNECTED" in line), b"")
    if games or b"CLIENT CONNECTED" in latest:
        raise RuntimeError(f"Game/stream activity: {games}, connected={b'CLIENT CONNECTED' in latest}")
    return {"foreground": foreground, "game_processes": games, "stream_connected": False}


def tq_gate(p):
    idle_tq(p)
    with sqlite3.connect(STATE.as_uri() + "?mode=ro", uri=True, timeout=2) as db:
        states = dict(db.execute("select coalesce(json_extract(data,'$.phase'),'unknown'), count(*) "
                                 "from sg_workflows group by 1"))
    active = set(states) & {"planning", "running", "executing", "dispatching", "queued", "unknown"}
    if active:
        raise RuntimeError(f"Active TaskQuay workflows: {sorted(active)}")
    return {"pid": p.pid, "managed_agents_active": 0, "workflow_status_counts": states}


def process_for(component):
    if component == "taskquay":
        return tq_process()
    rows = gal_processes()
    if len(rows) != 1:
        raise RuntimeError("Gal process identity ambiguous")
    return rows[0]


def stop(p):
    p.terminate()
    p.wait(8)


def ready(component, old_pid):
    if component == "gal":
        return wait(lambda: ready_gal(old_pid))
    def new_process():
        p = tq_process()
        return {"pid": p.pid, "healthz": 200} if p.pid != old_pid else None
    return wait(new_process)


def transaction(component, restoring=False):
    files = FILES[:1] if component == "gal" else TQ_FILES
    folder = ROOT / component
    receipt_file = folder / "deployment.json"
    p = process_for(component)
    receipt = {"old_pid": p.pid, "game": game_gate(),
               "taskquay_preflight": tq_gate(tq_process())}
    if restoring:
        previous = json.loads(receipt_file.read_text())
        if not previous.get("passed") or previous["new"]["pid"] != p.pid:
            raise RuntimeError("Process no longer matches deployment receipt")
        receipt_file = folder / "rollback.json"
    else:
        folder.mkdir(parents=True)
    receipt["files"] = []
    for live, candidate in files:
        backup = folder / live.name
        before = digest(live)
        if restoring:
            origin = backup
            entry = next(x for x in previous["files"] if x["name"] == live.name)
            if before != entry["after"] or digest(backup) != entry["before"]:
                raise RuntimeError("Rollback hashes differ from deployment receipt")
        else:
            shutil.copy2(live, backup)
            origin = candidate
        receipt["files"].append(dict(name=live.name, before=before, after=digest(origin)))
    checker = None
    changed = []
    stopped = False
    try:
        if not restoring:
            with (folder / "no-window.log").open("wb") as output:
                checker = sp.Popen(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
                                    "-ExecutionPolicy", "Bypass", "-File", str(CHECK), "-Seconds", "30"],
                                   stdout=output, stderr=sp.STDOUT, creationflags=sp.CREATE_NO_WINDOW)
            time.sleep(1.5)
            if checker.poll() is not None:
                raise RuntimeError("No-window observer exited before startup")
        game_gate()
        if component == "taskquay":
            tq_gate(p)
        else:
            stop(p)
            stopped = True
        for index, (live, candidate) in enumerate(files):
            replace(folder / live.name if restoring else candidate, live)
            changed.append(live)
            if digest(live) != receipt["files"][index]["after"]:
                raise RuntimeError(f"Staged hash mismatch: {live.name}")
        if component == "gal":
            start_gal()
        else:
            stop(p)
            stopped = True
        receipt["new"] = ready(component, p.pid)
        if checker and checker.wait(35):
            raise RuntimeError("No-window check failed")
        receipt["passed"] = True
    except Exception as exc:
        receipt["error"] = str(exc)
        if not restoring:
            try:
                if component == "gal" and stopped:
                    for row in gal_processes():
                        stop(row)
                for live in changed:
                    replace(folder / live.name, live)
                if stopped:
                    if component == "gal":
                        start_gal()
                    else:
                        successor = wait(tq_process)
                        tq_gate(successor)
                        stop(successor)
                    receipt["restored"] = ready(component, receipt.get("new", {}).get("pid", p.pid))
            except Exception as failure:
                receipt["rollback_error"] = str(failure)
        raise
    finally:
        receipt_file.write_text(json.dumps(receipt, indent=2), encoding="utf-8")
        print(json.dumps(receipt), flush=True)


if sys.argv[1:] == ["check"]:
    print(json.dumps({"game": game_gate(), "taskquay": tq_gate(tq_process()),
                      "gal_pid": process_for("gal").pid}))
elif sys.argv[1:] in (["gal,taskquay"], ["gal"], ["taskquay"], ["rollback", "taskquay"], ["rollback", "gal"]):
    for component in sys.argv[-1].split(","):
        transaction(component, restoring=sys.argv[1] == "rollback")
else:
    raise SystemExit("expected check, gal, taskquay, gal,taskquay, or rollback <component>")
