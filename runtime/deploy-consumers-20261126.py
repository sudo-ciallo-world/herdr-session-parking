"""Replace the three prepared files and verify the two actual consumers."""
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess as sp
import sys
import time
import urllib.request

import psutil


BASE = Path("F:/work/research-build")
GAL = BASE / "gal-mute-hotkey"
TQ = BASE / "taskquay"
STATE = Path.home() / ".taskquay-trial/state/devspace.sqlite"
SAVE = Path(__file__).with_name("consumer-backup-20261126")
FILES = [(GAL / "gal_guard_events.dll", GAL / "native/target/release/gal_guard_events.dll")]
FILES += [(TQ / "dist" / name, TQ / ".runtime/agy-deploy-20261126" / name)
          for name in ("session-graph-agents.js", "session-graph-herdr-changes.js")]
CHECK = Path.home() / ".agents/skills/background-local-service/scripts/check-no-window.ps1"
WIN = c.WinDLL("user32", use_last_error=True)
WIN.GetForegroundWindow.restype = w.HWND
WIN.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
WIN.GetClassNameW.argtypes = [w.HWND, w.LPWSTR, c.c_int]


def guard_game():
    hwnd = WIN.GetForegroundWindow()
    pid, cls = w.DWORD(), c.create_unicode_buffer(160)
    if not hwnd or not WIN.GetWindowThreadProcessId(hwnd, c.byref(pid)):
        raise RuntimeError("Could not determine the foreground process")
    WIN.GetClassNameW(hwnd, cls, len(cls))
    p = psutil.Process(pid.value)
    name, image = p.name().lower(), p.exe().lower()
    if image.startswith("f:\\gal\\") or name.startswith("magpie") or (
        "magpie" in cls.value.lower() or name in {"dota2.exe", "gameoverlayui.exe"}
    ):
        raise RuntimeError(f"Game or scaling is foreground: {name}")
    info = dict(pid=pid.value, name=name, window_class=cls.value)
    return info


def path_match(p, wanted):
    return str(wanted).casefold() in " ".join(p.cmdline()).casefold()


def gal_processes():
    rows = []
    for p in psutil.process_iter(["name"]):
        if (p.info["name"] or "").lower() != "autohotkey64.exe":
            continue
        try:
            if path_match(p, GAL / "GalMute.ahk"):
                rows.append(p)
        except (psutil.AccessDenied, psutil.NoSuchProcess):
            continue
    return rows


def tq_process():
    with urllib.request.urlopen("http://127.0.0.1:7676/healthz", timeout=2) as response:
        if response.status != 200:
            raise RuntimeError("TaskQuay health response failed")
    pids = {x.pid for x in psutil.net_connections("tcp")
            if x.status == psutil.CONN_LISTEN and x.laddr.port == 7676 and x.pid}
    if len(pids) != 1:
        raise RuntimeError("TaskQuay listener owner ambiguous")
    p = psutil.Process(pids.pop())
    if not path_match(p, TQ / "dist/cli.js"):
        raise RuntimeError("Unexpected TaskQuay listener")
    return p


def idle_tq(p):
    if any((q.name() or "").lower() != "conhost.exe" for q in p.children()):
        raise RuntimeError("TaskQuay has an active child process")
    with sqlite3.connect(STATE.as_uri() + "?mode=ro", uri=True, timeout=2) as db:
        active = db.execute("select count(*) from local_agent_sessions where status not in ('idle','error')").fetchone()[0]
    if active:
        raise RuntimeError("TaskQuay has active managed agents")
    local = psutil.net_connections("tcp")
    remotes = {(x.laddr.ip, x.laddr.port): x.pid for x in local
               if x.status == psutil.CONN_ESTABLISHED and x.raddr.port == 7676}
    for peer in p.net_connections("tcp"):
        if peer.status != psutil.CONN_ESTABLISHED or peer.laddr.port != 7676:
            continue
        peer_pid = remotes.get((peer.raddr.ip, peer.raddr.port))
        if peer_pid and peer_pid != os.getpid() and not path_match(
            psutil.Process(peer_pid), BASE / "sg-core"
        ):
            raise RuntimeError(f"TaskQuay has a connection other than the sg-core reader (PID {peer_pid})")


def quiet(program, *args):
    return sp.run([program, *args], capture_output=True, check=True, timeout=12,
                  creationflags=sp.CREATE_NO_WINDOW)


def replace(origin, target):
    stage = target.with_name(target.name + ".agy-stage")
    if stage.exists():
        raise RuntimeError(f"Temporary path already exists: {stage}")
    shutil.copy2(origin, stage)
    try:
        stage.replace(target)
    finally:
        if stage.exists():
            stage.unlink()


def wait(check, seconds=55):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if value := check():
                return value
        except (OSError, psutil.NoSuchProcess):
            pass
        time.sleep(.5)
    raise RuntimeError("Service health verification timed out")


def start_gal():
    quiet("schtasks.exe", "/run", "/tn", "GalMuteElevated")


def ready_gal(exclude):
    p = next((row for row in gal_processes() if row.pid != exclude), None)
    if not p:
        return None
    runtime = GAL / "GalMute.runtime"
    status = GAL / "GuardStatus.txt"
    if f"pid={p.pid}\n" not in runtime.read_text(encoding="utf-8-sig"):
        return None
    if status.stat().st_mtime < p.create_time():
        return None
    values = dict(line.split("=", 1) for line in status.read_text().splitlines() if "=" in line)
    if values.get("last_error") != "0" or int(values.get("queries", "0")) < 1:
        return None
    if not any(Path(x.path).name.lower() == "gal_guard_events.dll" for x in p.memory_maps()):
        return None
    return {"pid": p.pid, "status": values}


def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def main():
    receipt = {"foreground": guard_game()}
    g = gal_processes()
    q = tq_process()
    if len(g) != 1:
        raise RuntimeError("Gal controller process identity ambiguous")
    g = g[0]
    idle_tq(q)
    if SAVE.exists():
        raise RuntimeError(f"Backup already exists: {SAVE}")
    SAVE.mkdir()
    receipt["old"] = dict(gal=g.pid, taskquay=q.pid)
    receipt["files"] = []
    changed = []
    try:
        for live, candidate in FILES:
            before, after = digest(live), digest(candidate)
            if before == after:
                raise RuntimeError(f"Candidate already loaded at {live}")
            backup = SAVE / live.name
            shutil.copy2(live, backup)
            receipt["files"].append(dict(path=str(live), backup=str(backup), before=before, after=after))
        receipt["foreground_immediately_before"] = guard_game()
        idle_tq(q)
        with (SAVE / "no-window.log").open("wb") as output:
            checker = sp.Popen(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive",
                                "-ExecutionPolicy", "Bypass", "-File", str(CHECK), "-Seconds", "45"],
                               stdout=output, stderr=sp.STDOUT, creationflags=sp.CREATE_NO_WINDOW)
            time.sleep(2)
            guard_game()
            g.terminate()
            g.wait(8)
            for target, origin in FILES:
                replace(origin, target)
                changed.append(target)
                if digest(origin) != digest(target):
                    raise RuntimeError(f"File hash mismatch: {target}")
            start_gal()
            q.terminate()  # The existing supervisor restarts this exact service.
            q.wait(8)
            def new_quay():
                p = tq_process()
                return p.pid if p.pid != q.pid else None
            receipt["taskquay"] = wait(new_quay)
            receipt["gal"] = wait(lambda: ready_gal(g.pid))
            if checker.wait(50):
                raise RuntimeError("Gal/TaskQuay no-window check failed")
        receipt["passed"] = True
    except Exception as exc:
        receipt["error"] = str(exc)
        try:
            if changed and FILES[0][0] in changed:
                for p in gal_processes():
                    if p.pid != g.pid:
                        p.terminate()
                        p.wait(8)
            for target in changed:
                replace(SAVE / target.name, target)
            if not g.is_running():
                start_gal()
                receipt["rollback_gal"] = wait(lambda: ready_gal(g.pid))
            if not q.is_running():
                successor = tq_process()
                successor.terminate()
                successor.wait(8)
                receipt["rollback_taskquay"] = wait(lambda: tq_process().pid)
        except Exception as rollback:
            receipt["rollback_error"] = str(rollback)
        raise
    finally:
        proof = SAVE / "deployment.json"
        proof.write_text(json.dumps(receipt, indent=2), encoding="utf-8")
        print(json.dumps(receipt), flush=True)


def rollback_deployed():
    deployed = json.loads((SAVE / "deployment.json").read_text(encoding="utf-8"))
    if not deployed.get("passed"):
        raise RuntimeError("Deployment receipt is not successful")
    result = {"foreground": guard_game()}
    g = gal_processes()
    q = tq_process()
    if len(g) != 1 or g[0].pid != deployed["gal"]["pid"] or q.pid != deployed["taskquay"]:
        raise RuntimeError("Process identities changed after deployment")
    g = g[0]
    idle_tq(q)
    for i, (target, _) in enumerate(FILES):
        row = deployed["files"][i]
        if digest(target) != row["after"] or digest(SAVE / target.name) != row["before"]:
            raise RuntimeError(f"Rollback hash mismatch at {target}")
    guard_game()
    g.terminate()
    g.wait(8)
    for target, _ in FILES:
        replace(SAVE / target.name, target)
    start_gal()
    q.terminate()
    q.wait(8)

    def restarted_tq():
        p = tq_process()
        return p.pid if p.pid != q.pid else None

    result["taskquay"] = wait(restarted_tq)
    result["gal"] = wait(lambda: ready_gal(g.pid))
    result["restored"] = {str(target): digest(target) for target, _ in FILES}
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--rollback"]:
        rollback_deployed()
    else:
        main()
