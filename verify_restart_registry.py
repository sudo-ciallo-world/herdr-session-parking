"""Cold-restart the real named Herdr server with a local fake agy executable."""
import json
import os
from pathlib import Path
import subprocess
import time
import uuid
from datetime import datetime

import psutil

ROOT = Path(__file__).resolve().parent
SESSION = "registry-test-" + uuid.uuid4().hex[:10]
RUN = ROOT / "runtime" / SESSION
RUN.mkdir()
RECEIPTS = RUN / "receipts"
RECEIPTS.mkdir()
HERDR = r"X:\tools\Herdr\bin\herdr.exe"
NODE = r"C:\Program Files\nodejs\node.exe"
CSC = r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
ENV = {key: value for key, value in os.environ.items() if not key.startswith("HERDR_")}
ENV.update(HERDR_SESSION=SESSION, HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_PARKING_RUNTIME=str(RUN),
           PATH=os.pathsep.join([str(RUN), r"C:\Windows\System32", r"C:\Windows"]))
FLAGS = subprocess.CREATE_NO_WINDOW
OWNED = []


def cli(*args):
    result = subprocess.run([HERDR, "--session", SESSION, *args], env=ENV,
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=15, creationflags=FLAGS)
    output = result.stdout.decode("utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace") or output)
    try:
        data = json.loads(output)
        return data.get("result", data) if isinstance(data, dict) else data
    except ValueError:
        return output


def wait(test, seconds=30):
    end = time.monotonic() + seconds
    error = None
    while time.monotonic() < end:
        try:
            if value := test():
                return value
        except (KeyError, OSError, ValueError, RuntimeError) as exc:
            error = exc
        time.sleep(.25)
    raise TimeoutError(f"{test.__name__}: {error or 'condition not met'}")


def launch(label, args):
    with (RUN / (label + ".log")).open("wb") as log:
        child = subprocess.Popen(args, env=ENV, cwd=ROOT, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=log, creationflags=FLAGS)
    OWNED.append(child)
    return child


def stop_server(server):
    descendants = psutil.Process(server.pid).children(recursive=True)
    cli("server", "stop")
    server.wait(15)
    processes = [p for p in descendants if p.is_running()]
    for process in processes:
        try:
            process.terminate()
        except psutil.NoSuchProcess:
            pass
    _, alive = psutil.wait_procs(processes, timeout=5)
    assert not [p for p in alive if p.is_running()], alive


def snapshot():
    return cli("api", "snapshot")["snapshot"]


def pane_get(pane):
    return cli("pane", "get", pane)["pane"]


def fresh_receipt(old, expected):
    return next((item for item in RECEIPTS.glob("*.txt")
                 if item.name not in old and item.read_text().splitlines() == expected), None)


def report_fake(pane, session, receipt):
    info = cli("pane", "process-info", "--pane", pane)["process_info"]
    assert any(item["pid"] == int(receipt.stem)
               and Path(item["argv"][0]).resolve() == (RUN / "agy.exe").resolve()
               for item in info["foreground_processes"]), info
    cli("pane", "report-agent", pane, "--source", "custom:registry-test",
        "--agent", "agy", "--state", "idle")
    cli("pane", "report-metadata", pane, "--source", "custom:agy-title-sync",
        "--agent", "agy", "--token", f"agy_title_session={session}")
    wait(lambda: pane_get(pane).get("tokens", {}).get("agy_title_session") == session)


def events():
    return [json.loads(line) for line in (RUN / "watcher.log").read_text(encoding="utf-8").splitlines()]


def configure_fake(panes, stage):
    for pane in panes:
        def at_prompt():
            return cli("pane", "read", pane, "--source", "recent-unwrapped", "--lines", "6").strip().endswith(">")
        wait(at_prompt)
        probe = RUN / (stage + "-" + pane.split(":")[-1] + ".txt")
        cli("pane", "run", pane, "$env:PATH=\"$pwd;$env:PATH\"; (gcm agy).Source > " + probe.name)
        def resolves_fake():
            return probe.exists() and probe.read_text(encoding="utf-16").strip()
        resolved = wait(resolves_fake, 10)
        assert resolved.casefold() == str(RUN / "agy.exe").casefold(), resolved
        wait(at_prompt)


def main():
    subprocess.run([CSC, "/nologo", f"/out:{RUN / 'agy.exe'}", str(ROOT / "restart-agy-fixture.cs")],
                   capture_output=True, check=True, timeout=20, creationflags=FLAGS)
    server = launch("server-before", [HERDR, "--session", SESSION, "server"])
    wait(snapshot)
    cli("workspace", "create", "--cwd", str(RUN), "--label", "TEST registry", "--focus")
    snap = snapshot()
    parent = next(p for p in snap["panes"] if p["pane_id"] == snap["focused_pane_id"])
    sessions = cli("session", "list", "--json")
    if isinstance(sessions, dict):
        sessions = sessions["sessions"]
    socket = next(item["socket_path"] for item in sessions if item["name"] == SESSION)
    ENV.update(HERDR_SOCKET_PATH=socket, HERDR_ENV="1")
    assert SESSION in socket
    cli("pane", "report-agent", parent["pane_id"], "--source", "custom:registry-parent", "--agent", "codex",
        "--state", "idle", "--agent-session-id", "TEST-parent")
    named = cli("tab", "create", "--workspace", parent["workspace_id"], "--cwd", str(RUN),
                "--label", "TEST linked named", "--no-focus")["root_pane"]["pane_id"]
    manual = cli("tab", "create", "--workspace", parent["workspace_id"], "--cwd", str(RUN),
                 "--label", "TEST manual", "--no-focus")["root_pane"]["pane_id"]
    configure_fake((named, manual), "before")
    named_args = ["--conversation", "TEST-named", "--model", "gemini-4-neon-high", "--mode", "auto"]
    manual_args = ["--conversation", "TEST-manual", "--model", "gemini-4-hydrogen-high"]
    starter = launch("agent-start-before", [HERDR, "--session", SESSION, "agent", "start", "test-named",
                                           "--kind", "agy", "--pane", named, "--", *named_args])
    first_named = wait(lambda: fresh_receipt(set(), named_args))
    report_fake(named, "TEST-named", first_named)
    assert starter.wait(25) == 0
    cli("pane", "run", manual, "agy " + " ".join(manual_args))
    first_manual = wait(lambda: fresh_receipt(set(), manual_args))
    report_fake(manual, "TEST-manual", first_manual)
    (RUN / "restart-registry.json").write_bytes(b"\x00" * 128)
    watcher = launch("watcher-console", [NODE, str(ROOT / "watcher.mjs")])

    def registry_ready():
        data = json.loads((RUN / "restart-registry.json").read_text(encoding="utf-8"))
        return data if data["panes"][named]["spawned_by"] == "TEST-parent" and all(
            data["panes"][p]["agy"]["launch_known"] for p in (named, manual)) else None

    wait(lambda: any(e["event"] == "restart-registry-invalid" for e in events()))
    wait(lambda: json.loads((RUN / "watcher-state.json").read_text())["connected"])
    cli("pane", "report-metadata", named, "--source", "custom:spawn-link", "--token", "REDACTED")
    prior = wait(registry_ready)
    assert prior["panes"][named]["agy"]["name"] == "test-named"
    assert prior["panes"][manual]["agy"]["launch"] == "manual"
    original = {pane: pane_get(pane)["terminal_id"] for pane in (named, manual)}
    time.sleep(2)
    watcher.terminate()
    watcher.wait(10)
    stop_server(server)
    server = launch("server-after", [HERDR, "--session", SESSION, "server"])
    wait(snapshot)
    configure_fake((named, manual), "after")
    watcher = launch("watcher-after", [NODE, str(ROOT / "watcher.mjs")])
    old = {first_named.name, first_manual.name}
    restored_named = wait(lambda: fresh_receipt(old, named_args), 55)
    report_fake(named, "TEST-named", restored_named)
    restored_manual = wait(lambda: fresh_receipt(old, manual_args), 35)
    report_fake(manual, "TEST-manual", restored_manual)
    wait(lambda: sum(e["event"] == "restart-agy-verified" for e in events()) == 2)
    assert all(pane_get(pane)["terminal_id"] != terminal for pane, terminal in original.items())
    assert pane_get(named)["tokens"]["spawned_by"] == "TEST-parent"
    assert watcher.poll() is None
    observed = events()
    dispatched = [e for e in observed if e["event"] == "restart-agy-dispatch"]
    seconds = (datetime.fromisoformat(dispatched[1]["time"]) - datetime.fromisoformat(dispatched[0]["time"])).total_seconds()
    assert len(dispatched) == 2 and seconds >= 4.99
    assert not [e for e in observed if e["event"].endswith("-failed") or e["event"].endswith("-error")]
    result = {"passed": True, "session": SESSION, "restored_spawned_by": 1,
              "verified_agy": 2, "dispatch_spacing_seconds": seconds,
              "bad_file_recovered": True, "directory": str(RUN)}
    print(json.dumps(result), flush=True)
    if "--cpu" in os.sys.argv:
        p = psutil.Process(watcher.pid)
        usage = lambda: sum(p.cpu_times()[:2])
        before, started = usage(), time.monotonic()
        time.sleep(60)
        elapsed = time.monotonic() - started
        print(json.dumps({"isolated_seconds": elapsed, "one_core_percent": (usage() - before) / elapsed * 100,
                          "watcher_connected": json.loads((RUN / "watcher-state.json").read_text())["connected"]}),
              flush=True)
    watcher.terminate()
    watcher.wait(10)
    stop_server(server)


try:
    main()
finally:
    for child in reversed(OWNED):
        if child.poll() is not None:
            continue
        descendants = psutil.Process(child.pid).children(recursive=True)
        for process in descendants:
            try:
                process.terminate()
            except psutil.NoSuchProcess:
                pass
        child.terminate()
        child.wait(10)
        _, alive = psutil.wait_procs(descendants, timeout=5)
        assert not [p for p in alive if p.is_running()], alive
