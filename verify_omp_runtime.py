"""Real OMP UI probes in a disposable named Herdr; never sends a model prompt."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid

import psutil
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime" / ("omp-test-" + uuid.uuid4().hex[:10])
EXE = r"X:\tools\Herdr\bin\herdr.exe"
OMP = shutil.which("omp")
SESSION = RUN.name
RUN.mkdir()
ENV = {key: value for key, value in os.environ.items()
       if not key.startswith("HERDR_") and key != "CODEX_THREAD_ID"}
ENV.update(HERDR_SESSION=SESSION, HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_PARKING_RUNTIME=str(RUN))
server = None
title_watcher = None
parking_watcher = None
drag = "--drag" in sys.argv
owned = {}
stages = []


def cli(*args):
    result = subprocess.run([EXE, "--session", SESSION, *args], env=ENV,
        capture_output=True, stdin=subprocess.DEVNULL, timeout=20,
        creationflags=subprocess.CREATE_NO_WINDOW)
    text = result.stdout.decode("utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace") or text)
    if text.startswith(("{", "[")):
        value = json.loads(text)
        return value.get("result", value) if isinstance(value, dict) else value
    return text


def wait(check, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (FileNotFoundError, json.JSONDecodeError, RuntimeError):
            pass
        time.sleep(.15)
    raise TimeoutError("OMP verification condition failed")


def live():
    return cli("pane", "get", pane["pane_id"])["pane"]


def screen():
    return cli("pane", "read", pane["pane_id"], "--source", "visible", "--lines", "45")


def run_command(text):
    from agent_adapters import empty_omp_composer
    assert empty_omp_composer(screen()), "refuse to replace input"
    cli("pane", "send-text", pane["pane_id"], text)
    wait(lambda: text in screen())
    time.sleep(.5)
    cli("pane", "send-keys", pane["pane_id"], "enter")


def shell_launch(argv):
    command = "& " + " ".join("'" + str(arg).replace("'", "''") + "'" for arg in argv)
    cli("pane", "run", pane["pane_id"], command)


try:
    output = (RUN / "server.log").open("wb")
    server = subprocess.Popen([EXE, "--session", SESSION, "server"], env=ENV,
        stdin=subprocess.DEVNULL, stdout=output, stderr=output,
        creationflags=subprocess.CREATE_NO_WINDOW)
    wait(lambda: cli("workspace", "list"))
    cli("workspace", "create", "--cwd", str(RUN), "--label",
        "debug+dev" if drag else "TEST ONLY OMP", "--focus")
    sessions = cli("session", "list", "--json")
    if isinstance(sessions, dict):
        sessions = sessions["sessions"]
    socket = next(item["socket_path"] for item in sessions if item["name"] == SESSION)
    assert SESSION in socket
    if drag:
        with (RUN / "watcher-process.log").open("wb") as watcher_log:
            parking_watcher = subprocess.Popen([shutil.which("node"), str(ROOT / "watcher.mjs")],
                env=dict(ENV, HERDR_ENV="1", HERDR_SOCKET_PATH=socket,
                         HERDR_BG_TASKS_DIR=str(RUN / "claude-bg"), HERDR_AGY_BG_DIR=str(RUN / "agy-bg")),
                stdin=subprocess.DEVNULL, stdout=watcher_log, stderr=watcher_log,
                creationflags=subprocess.CREATE_NO_WINDOW)
        wait(lambda: json.loads((RUN / "watcher-state.json").read_text())["connected"])
    title_output = (RUN / "title-sync.log").open("wb")
    title_watcher = subprocess.Popen(
        [shutil.which("node"), str(Path.home() / ".codex/hooks/herdr-codex-title-sync.cjs"), "--watch"],
        env=dict(ENV, HERDR_ENV="1", HERDR_SOCKET_PATH=socket, HERDR_BIN_PATH=EXE,
                 LOCALAPPDATA=str(RUN / "title-runtime")),
        stdin=subprocess.DEVNULL, stdout=title_output, stderr=title_output,
        creationflags=subprocess.CREATE_NO_WINDOW)
    variants = (("plan",) if "--plan-only" in sys.argv else
                ("bare",) if "--model-only" in sys.argv else
                ("bare", "current", "switched", "plan"))
    for variant in variants:
        created = cli("tab", "create", "--cwd", str(RUN), "--label", "omp", "--no-focus")
        pane = created["root_pane"]
        wait(lambda: screen().strip().endswith(">"))
        args = [OMP, "--extension=" + str(ROOT / "test-no-prompts.ts"), "--no-title"]
        if variant in ("current", "switched"):
            args.append("--resume=" + previous_session)
        if variant == "plan":
            args.append("--plan-yolo")
        shell_launch(args)
        wait(lambda: (p := live()).get("agent") == "omp"
             and p.get("tokens", {}).get("omp_current_model")
             and p.get("agent_session", {}).get("value"))
        wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
        if variant == "switched":
            old_session = live()["agent_session"]["value"]
            run_command("/new")
            wait(lambda: live().get("agent_session", {}).get("value") not in (None, old_session))
            wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
        before = live()
        current_path = before["agent_session"]["value"]
        wait(lambda: Path(current_path).is_file())
        if variant == "bare":
            run_command("/switch google-antigravity/gemini-3.8-flash:medium")
            started = time.monotonic()
            changed = wait(lambda: (p := live()) and p.get("tokens", {}).get("short_model") == "gemini" and p)
            seconds = time.monotonic() - started
            assert seconds <= 2, seconds
            def label():
                snap = cli("api", "snapshot")["snapshot"]
                return next(t["label"] for t in snap["tabs"] if t["tab_id"] == pane["tab_id"])
            wait(lambda: "gemini" in label(), timeout=5)
            title_seconds = time.monotonic() - started
            assert title_seconds <= 5, title_seconds
            stages.append({"mode": "model-switch-no-message", "seconds": seconds,
                           "title_seconds": title_seconds, "tokens": changed["tokens"]})
            wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
            run_command("/reload-plugins")
            wait(lambda: "Plugins reloaded." in screen())
            wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
            cli("tab", "rename", pane["tab_id"], "TEST manual title")
            run_command("/switch sub2api/deepseek-v4-flash:low")
            wait(lambda: live().get("tokens", {}).get("short_model") == "deepseek")
            time.sleep(2)
            assert label() == "TEST manual title"
            stages.append({"mode": "manual-tab-name", "preserved": True})
            wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
        before = live()
        info = cli("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
        process = psutil.Process(info["foreground_processes"][0]["pid"])
        for child in [process, *process.children(recursive=True)]:
            owned[child.pid] = child.create_time()
        import parking
        parking.herdr = lambda *args, **kwargs: cli(*args)
        parking.hidden_run = lambda argv, **kwargs: cli(*argv[1:])
        parking.os.environ["HERDR_ENV"] = "1"
        parking.os.environ["HERDR_PARKING_RUNTIME"] = str(RUN)
        if drag:
            def snap():
                return cli("api", "snapshot")["snapshot"]

            marker = wait(lambda: next((p for p in snap()["panes"] if
                p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"), None))
            moved = pane
            family = "--child" in sys.argv
            if family:
                moved = cli("tab", "create", "--workspace", pane["workspace_id"], "--cwd", str(RUN),
                            "--label", "TEST-OMP-PARENT", "--no-focus")["root_pane"]
                cli("pane", "run", moved["pane_id"], "Start-Sleep -Seconds 180")
                cli("pane", "report-agent", moved["pane_id"], "--source", "custom:test-parent",
                    "--agent", "codex", "--state", "idle")
                cli("pane", "report-metadata", pane["pane_id"], "--source", "custom:spawn-link",
                    "--token", "spawned_by=" + moved["terminal_id"])
            def move(above):
                from parking_rpc import call
                assert os.environ.get("HERDR_SOCKET_PATH") == socket
                tabs = [t["tab_id"] for t in snap()["tabs"] if t["workspace_id"] == marker["workspace_id"]]
                index = tabs.index(marker["tab_id"]) + (0 if above else 1)
                call("tab.move", {"tab_id": moved["tab_id"], "insert_index": index})

            original_settings = __import__("agent_adapters").omp_settings(screen())
            os.environ["HERDR_SOCKET_PATH"] = socket
            wait(lambda: any(p["pane_id"] == moved["pane_id"] and not p["above"] for p in
                             json.loads((RUN / "watcher-state.json").read_text())["positions"]))
            move(True)
            wait(lambda: live().get("agent") == "parked-omp", timeout=90)
            parked_id = live()["tokens"]["parked_session_id"]
            journal = RUN / "parked" / (parked_id + ".json")
            record = wait(lambda: json.loads(journal.read_text(encoding="utf-8")))
            prepared = record["pane"]
            assert prepared["session_ref"] == current_path
            assert prepared["effective"] == original_settings
            if family:
                assert '"event":"child-follows-park"' in (RUN / "watcher.log").read_text(encoding="utf-8")
                stages.append({"mode": variant, "follows_parent": True, "settings": original_settings})
                continue
        else:
            prepared = parking.prepare_auto(pane["pane_id"], before, current_path)
            journal = RUN / "parked" / (prepared["session_id"] + ".json")
            prepared["parking_path"] = str(journal)
            parking.park_one(prepared)
        assert live()["tokens"]["session_parked"] == "true"
        assert "\u6309 Enter" in screen()
        if "--cold-restart" in sys.argv:
            old_waiter = json.loads(journal.read_text())["waiter"]
            children = psutil.Process(server.pid).children(recursive=True)
            identities = [(child.pid, child.create_time()) for child in children]
            cli("server", "stop")
            server.wait(15)
            stopped = []
            for pid, created_at in identities:
                try:
                    child = psutil.Process(pid)
                    if child.create_time() == created_at:
                        child.terminate()
                        stopped.append(child)
                except psutil.NoSuchProcess:
                    pass
            psutil.wait_procs(stopped, timeout=10)
            server = subprocess.Popen([EXE, "--session", SESSION, "server"], env=ENV,
                stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                creationflags=subprocess.CREATE_NO_WINDOW)
            wait(lambda: cli("workspace", "list"))
            def restored_waiter():
                record = json.loads(journal.read_text())
                waiter = record.get("waiter", {})
                return (record.get("status") == "parked"
                        and waiter.get("pid") != old_waiter["pid"]
                        and psutil.pid_exists(waiter.get("pid", 0))
                        and "\u6309 Enter" in screen())
            wait(restored_waiter, timeout=30)
        if drag:
            move(False)
        else:
            cli("pane", "send-keys", pane["pane_id"], "enter")
        restored = wait(lambda: (p := live()) and p.get("agent") == "omp"
            and p.get("agent_session", {}).get("value") == current_path
            and p.get("tokens", {}).get("omp_pid")
            and p.get("tokens", {}).get("omp_pid") != before.get("tokens", {}).get("omp_pid") and p)
        wait(lambda: __import__("agent_adapters").empty_omp_composer(screen()))
        assert __import__("agent_adapters").omp_settings(screen()) == prepared["effective"]
        if variant == "plan":
            assert restored["tokens"].get("harness_ompplan") == "ompplan"
        history = list(__import__("agent_adapters").entries(current_path))
        assert not any(row.get("type") == "message" for row in history)
        stages.append({"mode": variant, "same_session": current_path, "settings": prepared["effective"],
                       "enter_wake": not drag, "drag_wake": drag, "no_message": True,
                       "cold_restart": "--cold-restart" in sys.argv})
        previous_session = current_path
        cli("tab", "close", pane["tab_id"])
    save_json(RUN / "result.json", {"passed": True, "stages": stages})
    print(json.dumps({"passed": True, "directory": str(RUN), "stages": stages}), flush=True)
except Exception as error:
    failure = {"passed": False, "error": str(error), "stages": stages}
    try:
        failure.update(pane=live(), screen=screen())
    except Exception:
        pass
    save_json(RUN / "failure.json", failure)
    raise
finally:
    if parking_watcher and parking_watcher.poll() is None:
        parking_watcher.terminate()
        parking_watcher.wait(10)
    if title_watcher and title_watcher.poll() is None:
        title_watcher.terminate()
        title_watcher.wait(10)
    if title_watcher:
        title_output.close()
    if server and server.poll() is None:
        for child in psutil.Process(server.pid).children(recursive=True):
            try:
                owned[child.pid] = child.create_time()
            except psutil.NoSuchProcess:
                pass
        cli("server", "stop")
        server.wait(15)
    for pid, created in owned.items():
        try:
            proc = psutil.Process(pid)
            if proc.create_time() == created:
                proc.terminate()
        except psutil.NoSuchProcess:
            pass
    output.close()
