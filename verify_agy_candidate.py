"""Candidate UI and dispatch CLI against a disposable server using the installed protocol."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime" / ("agy-candidate-" + uuid.uuid4().hex[:8])
RUN.mkdir()
SESSION = RUN.name
OLD = Path("X:/tools/Herdr/bin/herdr.exe").resolve()
BUILD = Path("X:/projects/debug+dev/tmp/herdr-codex-authority-20260921/target/release/herdr.exe")
CLIENT = Path("X:/projects/debug+dev/herdr-retention-color-20261029/test-client.py")
CAND = RUN / "candidate/herdr.exe"
CAND.parent.mkdir()
BUILD_ID = b"0.9.3-local-agy-db-20261126"
assert BUILD_ID in BUILD.read_bytes(), "wrong candidate build"
shutil.copy2(BUILD, CAND)
for name in ("conpty", "THIRD-PARTY-NOTICES", "ssh.exe"):
    item = OLD.parent / name
    if item.is_dir():
        shutil.copytree(item, CAND.parent / name)
    elif item.is_file():
        shutil.copy2(item, CAND.parent / name)

env = {k: v for k, v in os.environ.items() if not k.startswith("HERDR_")}
env.update(XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           PATH=str(RUN) + os.pathsep + os.environ["PATH"])
servers = []
started = []


def cli(session, *args, exe=OLD, extra_env=None):
    p = sp.run([str(exe), "--session", session, *args], env={**env, **(extra_env or {})},
               capture_output=True, stdin=sp.DEVNULL, timeout=20, creationflags=sp.CREATE_NO_WINDOW)
    text = p.stdout.decode("utf-8", errors="replace")
    if p.returncode:
        raise RuntimeError(p.stderr.decode("utf-8", errors="replace") or text)
    if text.startswith("{"):
        data = json.loads(text)
        return data.get("result", data)
    return text


def wait(check, seconds=22):
    end = time.monotonic() + seconds
    error = None
    while time.monotonic() < end:
        try:
            if value := check():
                return value
        except (RuntimeError, KeyError, StopIteration) as exc:
            error = str(exc)
        time.sleep(.25)
    raise TimeoutError(error or "candidate result did not arrive")


def tab(label, session=SESSION):
    return cli(session, "tab", "create", "--cwd", str(RUN), "--label", label,
               "--no-focus")["root_pane"]["pane_id"]


def report(pane, agent, state, identity):
    cli(SESSION, "pane", "report-agent", pane, "--source", "custom:candidate-test",
        "--agent", agent, "--state", state, "--agent-session-id", identity)


def probe_color(text, label):
    lines = [line.split("│", 1)[0] for line in text.splitlines()]
    for i, line in enumerate(lines):
        plain = re.sub(r"\x1b\[[0-9;]*m", "", line)
        if label not in plain:
            continue
        color = None
        dot_line = line if "●" in line or "○" in line else lines[max(0, i - 1)]
        for token in re.split(r"(\x1b\[[0-9;]*m)", dot_line):
            if token.startswith("\x1b["):
                match = re.search(r"(?:^|;)38;2;(\d+);(\d+);(\d+)(?:;|$)", token[2:-1])
                if match:
                    color = tuple(map(int, match.groups()))
            elif "●" in token or "○" in token:
                return color


def dispatch_checks():
    receipts = RUN / "receipts"
    receipts.mkdir()
    csc = r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    sp.run([csc, "/nologo", f"/out:{RUN / 'agy.exe'}", str(ROOT / "restart-agy-fixture.cs")],
           capture_output=True, check=True, timeout=20, creationflags=sp.CREATE_NO_WINDOW)
    output = []
    for kind in ("codex", "agy", "omp"):
        parent = tab("parent-" + kind)
        child = tab("child-" + kind)
        cli(SESSION, "pane", "run", parent, "Start-Sleep -Seconds 180")
        wait(lambda: cli(SESSION, "pane", "read", child, "--lines", "5").strip().endswith(">"))
        cli(SESSION, "pane", "run", child, '$env:PATH="$pwd;$env:PATH"; '
            "if ((Get-Command agy).Source -eq (Join-Path $pwd 'agy.exe')) { 'TEST-FIXTURE-OK' }")
        def resolved():
            text = cli(SESSION, "pane", "read", child, "--lines", "12")
            return "TEST-FIXTURE-OK" in text.splitlines() and text.strip().endswith(">")
        wait(resolved)
        identity = "dispatch-parent-" + kind
        report(parent, kind, "working", identity)
        parent_pane = cli(SESSION, "pane", "get", parent)["pane"]
        assert parent_pane["agent"] == kind
        parent_key = ((parent_pane.get("agent_session") or {}).get("value")
                      or parent_pane.get("tokens", {}).get("agy_title_session")
                      or parent_pane["terminal_id"])
        args = ["--conversation", "test-child-" + kind]
        with (RUN / ("dispatch-" + kind + ".log")).open("wb") as log:
            proc = sp.Popen([str(CAND), "--session", SESSION, "agent", "start", "test-child-" + kind,
                            "--kind", "agy", "--pane", child, "--", *args],
                            env={**env, "HERDR_PANE_ID": parent}, stdin=sp.DEVNULL, stdout=log, stderr=log,
                            creationflags=sp.CREATE_NO_WINDOW)
            started.append(proc)
        wait(lambda: any(r.read_text().splitlines() == args for r in receipts.glob("*.txt")))
        wait(lambda: cli(SESSION, "pane", "get", child)["pane"].get("tokens", {}).get("spawned_by") == parent_key)
        report(child, "agy", "idle", "test-child-" + kind)
        assert proc.wait(25) == 0
        output.append({"kind": kind, "matched": parent_key})
    return output


try:
    outer = SESSION + "-outer"
    for name in (SESSION, outer):
        log = (RUN / (name + ".log")).open("wb")
        ss = sp.Popen([str(OLD), "--session", name, "server"], env=env,
                      stdin=sp.DEVNULL, stdout=log, stderr=log, creationflags=sp.CREATE_NO_WINDOW)
        servers.append((name, ss, log))
        wait(lambda: cli(name, "workspace", "list"))
        cli(name, "workspace", "create", "--cwd", str(RUN), "--label", "TEST ONLY", "--focus")
    main = tab("agyprobe")
    active = tab("workprobe")
    blocked = tab("blockprobe")
    idle = tab("idleprobe")
    for pane, label, agent in ((main, "agyprobe", "agy"), (active, "workprobe", "codex"),
                                (blocked, "blockprobe", "codex"), (idle, "idleprobe", "codex")):
        cli(SESSION, "pane", "run", pane, "Start-Sleep -Seconds 180")
        cli(SESSION, "pane", "report-metadata", pane, "--source", "custom:candidate-title",
            "--agent", agent, "--title", label)
    out = cli(outer, "api", "snapshot")["snapshot"]["focused_pane_id"]
    command = "& " + " ".join("'" + str(p).replace("'", "''") + "'" for p in
                               (sys.executable, CLIENT, CAND, SESSION))
    cli(outer, "pane", "run", out, command)
    results = []
    for raw, db, expect in (("done", "working", "workprobe"),
                            ("working", "idle", "idleprobe"),
                            ("blocked", "working", "blockprobe")):
        cli(SESSION, "pane", "report-metadata", main, "--agent", "agy",
            "--source", "custom:agy-db", "--token", "agy_db_state=" + db)

        def frame():
            for p, agent, state, label in ((main, "agy", raw, "agyprobe"),
                    (active, "codex", "working", "workprobe"), (idle, "codex", "idle", "idleprobe"),
                    (blocked, "codex", "blocked", "blockprobe")):
                if state == "done":
                    report(p, agent, "working", label)
                    report(p, agent, "idle", label)
                else:
                    report(p, agent, state, label)
            ansi = cli(outer, "pane", "read", out, "--source", "visible", "--lines", "120", "--raw")
            (RUN / (raw + ".ansi")).write_text(ansi, encoding="utf-8")
            colors = {name: probe_color(ansi, name) for name in ("agyprobe", expect)}
            return colors if colors["agyprobe"] and colors["agyprobe"] == colors[expect] else None

        results.append({"raw": raw, "agy_db_state": db, "colors": wait(frame)})
    data = {"passed": True, "build": BUILD_ID.decode(), "sha256": hashlib.sha256(CAND.read_bytes()).hexdigest(),
            "candidate": str(CAND), "render": results}
    if "--dispatch" in sys.argv:
        data["dispatch"] = dispatch_checks()
    (RUN / "result.json").write_text(json.dumps(data, indent=2), encoding="utf-8")
    print(json.dumps(data), flush=True)
finally:
    for proc in started:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(10)
    for name, server, log in reversed(servers):
        try:
            cli(name, "server", "stop")
            server.wait(10)
        except (RuntimeError, sp.TimeoutExpired):
            if server.poll() is None:
                server.terminate()
                server.wait(10)
        log.close()
