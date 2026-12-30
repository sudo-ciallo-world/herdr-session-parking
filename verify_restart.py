"""Real named-server cold-start checks without touching the user's server."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone

import psutil

from parking_state import save_json

ROOT = Path(__file__).resolve().parent
EXE = r"X:\tools\Herdr\bin\herdr.exe"
SESSION = "parking-test-" + uuid.uuid4().hex[:10]
RUN = ROOT / "runtime" / SESSION
RUN.mkdir()
ENV = {key: value for key, value in os.environ.items()
       if not key.startswith("HERDR_") and key != "CODEX_THREAD_ID"}
ENV.update(HERDR_SESSION=SESSION, HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_PARKING_RUNTIME=str(RUN))
server = None
watcher = None
logs = []
stages = []
owned = {}
listening_at = None
extra_journals = []


def cli(*args):
    result = subprocess.run([EXE, "--session", SESSION, *args], env=ENV,
                            capture_output=True, stdin=subprocess.DEVNULL,
                            timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    text = result.stdout.decode("utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace") or text)
    if text.startswith(("{", "[")):
        parsed = json.loads(text)
        return parsed.get("result", parsed) if isinstance(parsed, dict) else parsed
    return text


def wait(predicate, timeout=30):
    deadline = time.monotonic() + timeout
    error = None
    while time.monotonic() < deadline:
        try:
            result = predicate()
            if result:
                return result
        except (RuntimeError, FileNotFoundError, json.JSONDecodeError) as caught:
            error = caught
        time.sleep(0.2)
    raise TimeoutError(f"condition failed: {error}")


def snapshot():
    return cli("api", "snapshot")["snapshot"]


def remember_children():
    if server and server.poll() is None:
        for process in psutil.Process(server.pid).children(recursive=True):
            try:
                owned[process.pid] = process.create_time()
            except psutil.NoSuchProcess:
                pass


def terminate_owned_children():
    targets = []
    for pid, created in owned.items():
        try:
            process = psutil.Process(pid)
            if process.create_time() == created:
                process.terminate()
                targets.append(process)
        except psutil.NoSuchProcess:
            pass
    psutil.wait_procs(targets, timeout=10)


def start_server():
    global server, listening_at
    output = (RUN / f"server-{len(logs)}.log").open("wb")
    logs.append(output)
    server = subprocess.Popen([EXE, "--session", SESSION, "server"], env=ENV,
                              stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                              creationflags=subprocess.CREATE_NO_WINDOW)
    wait(lambda: server.poll() is None and cli("workspace", "list"))
    server_log = RUN / "config/herdr/sessions" / SESSION / "herdr-server.log"
    listening = [line.split(" ", 1)[0] for line in server_log.read_text(encoding="utf-8").splitlines()
                 if "api server listening" in line]
    listening_at = datetime.fromisoformat(listening[-1].replace("Z", "+00:00"))


def start_watcher(pane_id="", socket_path=None):
    global watcher
    if socket_path is None:
        sessions = cli("session", "list", "--json")
        if isinstance(sessions, dict):
            sessions = sessions["sessions"]
        socket_path = next(item["socket_path"] for item in sessions if item["name"] == SESSION)
    env = dict(ENV, HERDR_SOCKET_PATH=socket_path,
               HERDR_PANE_ID=pane_id, HERDR_ENV="1", HERDR_PARKING_RUNTIME=str(RUN))
    output = (RUN / f"watcher-{len(logs)}.log").open("wb")
    logs.append(output)
    watcher = subprocess.Popen([r"C:\Program Files\nodejs\node.exe", str(ROOT / "watcher.mjs")],
                               env=env, cwd=ROOT, stdin=subprocess.DEVNULL,
                               stdout=output, stderr=output,
                               creationflags=subprocess.CREATE_NO_WINDOW)


def read_record():
    return json.loads(journal.read_text(encoding="utf-8"))


def parked():
    record = read_record()
    if record.get("status") == "failed":
        raise AssertionError(record.get("error"))
    if record.get("status") != "parked":
        return False
    live = cli("pane", "get", pane["pane_id"])["pane"]
    return live.get("tokens", {}).get("parked_session_id") == session_id and record


def watcher_ready():
    state = json.loads((RUN / "watcher-state.json").read_text(encoding="utf-8"))
    return state if state.get("connected") and state.get("sidebar_layout") and state.get("layout_ready_at") and not state.get("last_error") else False


def timing():
    state = wait(watcher_ready)
    connected = datetime.fromisoformat(state["connected_at"].replace("Z", "+00:00"))
    layout = datetime.fromisoformat(state["layout_ready_at"].replace("Z", "+00:00"))
    measured = {"listen_to_connected_seconds": max(0, (connected - listening_at).total_seconds()),
                "connected_to_layout_seconds": (layout - connected).total_seconds()}
    assert measured["listen_to_connected_seconds"] <= 2, measured
    assert measured["connected_to_layout_seconds"] <= 3, measured
    return measured


def all_parked():
    records = [json.loads(path.read_text(encoding="utf-8")) for path in [journal, *extra_journals]]
    return all(record.get("status") == "parked" and record.get("waiter")
               and psutil.pid_exists(record["waiter"]["pid"]) for record in records)


def structure(snap):
    return {
        "workspaces": [(item["workspace_id"], item.get("label")) for item in snap["workspaces"]],
        "tabs": [(item["tab_id"], item["workspace_id"], item.get("label")) for item in snap["tabs"]],
        "panes": [(item["pane_id"], item["tab_id"], item.get("label"), item["cwd"])
                  for item in snap["panes"]],
    }


def move_below():
    sessions = cli("session", "list", "--json")
    if isinstance(sessions, dict):
        sessions = sessions["sessions"]
    socket = next(item["socket_path"] for item in sessions if item["name"] == SESSION)
    script = """
import { HerdrPipe } from '../herdr-phone-panel/src/herdr-pipe.mjs';
const pipe = new HerdrPipe({pipePath: '\\\\\\\\.\\\\pipe\\\\' + process.env.TEST_SOCKET,
  extraMethods: ['tab.move']});
await pipe.call('tab.move', {tab_id: process.env.TEST_TAB, insert_index: 2});
"""
    subprocess.run([r"C:\Program Files\nodejs\node.exe", "--input-type=module", "-e", script],
                   cwd=ROOT, env=dict(ENV, TEST_SOCKET=socket, TEST_TAB=pane["tab_id"]),
                   capture_output=True, check=True, timeout=20,
                   creationflags=subprocess.CREATE_NO_WINDOW)


try:
    if "--listener-first" in sys.argv:
        start_watcher(socket_path=str(RUN / "config/herdr/sessions" / SESSION / "herdr.sock"))
        time.sleep(2)
    start_server()
    if "--listener-first" in sys.argv:
        stages.append({"mode": "listener-before-server", **timing()})
        watcher.terminate()
        watcher.wait(10)
        watcher = None
    cli("workspace", "create", "--cwd", str(RUN), "--label", "debug+dev", "--focus")
    snap = snapshot()
    pane = next(p for p in snap["panes"] if p["pane_id"] == snap["focused_pane_id"])
    cli("tab", "rename", pane["tab_id"], "TEST retained tab")
    cli("pane", "rename", pane["pane_id"], "TEST manual label")
    pane = cli("pane", "get", pane["pane_id"])["pane"]
    wait(lambda: cli("pane", "read", pane["pane_id"], "--source", "visible", "--lines", "2").strip().endswith(">"))
    session_id = "TEST-" + uuid.uuid4().hex
    history = RUN / "history.jsonl"
    save_json(history, {"test": session_id})
    journal = RUN / "parked" / f"{session_id}.json"
    receipt = RUN / "wake-receipt.json"
    argv = [sys.executable, str(ROOT / "restart_fixture.py"), session_id, str(receipt),
            "--model=TEST", "--effort=high", "--fast=true", "--permissions=TEST"]
    pane.update(agent=os.environ.get("HERDR_PARKING_TEST_AGENT", "omp"),
                session_id=session_id, title="TEST sleeping title",
                terminal_title_stripped="TEST sleeping title", resume_argv=argv,
                thread={"rollout_path": str(history)},
                process_info=cli("pane", "process-info", "--pane", pane["pane_id"])["process_info"])
    save_json(journal, {"pane": pane, "status": "starting", "family": []})
    for index in range(20):
        stale = {**pane, "pane_id": f"closed:p{index}", "tab_id": f"closed:t{index}",
                 "terminal_id": f"closed-term-{index}"}
        save_json(RUN / "parked" / f"TEST-old-{index}.json",
                  {"pane": stale, "status": "exited" if index % 2 else "parked", "family": []})
    command = "& " + " ".join("'" + value.replace("'", "''") + "'" for value in
                             [sys.executable, str(ROOT / "parking.py"), "wait", "--state", str(journal)])
    cli("pane", "run", pane["pane_id"], command)
    first = wait(parked)
    for index in range(19 if "--many" in sys.argv else 3):
        created = cli("tab", "create", "--workspace", pane["workspace_id"],
                      "--cwd", str(RUN), "--label", f"TEST parked {index}", "--no-focus")
        extra = created["root_pane"]
        extra_id = "TEST-extra-" + str(index)
        extra.update(agent="omp", session_id=extra_id, title="TEST sleeping",
                     terminal_title_stripped="TEST sleeping",
                     resume_argv=[sys.executable, str(ROOT / "restart_fixture.py"), extra_id,
                                  str(RUN / f"unexpected-wake-{index}.json")],
                     thread={"rollout_path": str(history)}, process_info={"shell_pid": 0})
        extra_path = RUN / "parked" / (extra_id + ".json")
        save_json(extra_path, {"pane": extra, "status": "starting", "family": []})
        extra_journals.append(extra_path)
    cli("tab", "create", "--workspace", pane["workspace_id"], "--label", "\u4fdd\u7559\u7ebf", "--no-focus")
    cli("tab", "create", "--workspace", pane["workspace_id"], "--label", "\u672c\u5730 / \u4e91\u7aef", "--no-focus")
    cli("workspace", "create", "--cwd", str(RUN), "--label", "Vikunja Task Queue")
    if watcher is None:
        start_watcher(pane["pane_id"])
    wait(watcher_ready)
    wait(all_parked)
    baseline = structure(snapshot())
    save_json(RUN / "baseline.json", snapshot())
    for mode in (() if "--drag-wake" in sys.argv else ("graceful", "abrupt")):
        before = read_record()
        remember_children()
        time.sleep(2)
        if mode == "graceful":
            cli("server", "stop")
        else:
            server.terminate()
        server.wait(15)
        # Emulate reboot: the stopped test server's child shells also exit.
        terminate_owned_children()
        if mode == "graceful" and "--long-outage" in sys.argv:
            print(json.dumps({"stage": "server-down-600-seconds", "directory": str(RUN)}), flush=True)
            time.sleep(600)
        start_server()
        measured = timing()
        recovery_start = time.monotonic()
        after = wait(lambda: (r := parked()) and r["waiter"]["pid"] != before["waiter"]["pid"] and r)
        wait(all_parked)
        parked_times = [datetime.fromisoformat(json.loads(path.read_text(encoding="utf-8"))["parked_at"])
                        for path in [journal, *extra_journals]]
        measured["all_waiters_seconds"] = (max(parked_times) - listening_at).total_seconds()
        assert measured["all_waiters_seconds"] <= 30
        wait(watcher_ready)
        snap = snapshot()
        assert structure(snap) == baseline, (mode, structure(snap), baseline)
        assert after["pane"]["terminal_id"] != before["pane"]["terminal_id"]
        assert after["pane"]["process_info"]["shell_pid"] != before["pane"]["process_info"]["shell_pid"]
        assert after["pane"]["resume_argv"] == argv
        assert not receipt.exists()
        assert not list(RUN.glob("unexpected-wake-*.json"))
        assert sum(p.get("tokens", {}).get("parked_session_id") == session_id for p in snap["panes"]) == 1
        assert sum(p.get("tokens", {}).get("sidebar_separator") == "workspace-retention" for p in snap["panes"]) == 2
        assert sum(p.get("tokens", {}).get("sidebar_separator") == "local-cloud" for p in snap["panes"]) == 1
        stages.append({"mode": mode, "waiter": after["waiter"]["pid"],
                       "terminal": after["pane"]["terminal_id"], "layout_equal": True,
                       "settings_equal": True, "no_message_or_wake": True,
                       "live_journals": 1 + len(extra_journals), "ended_journals": 20, **measured})
        save_json(RUN / f"{mode}-snapshot.json", snap)
    watcher.terminate()
    watcher.wait(10)
    if "--startup-below" in sys.argv:
        move_below()
    start_watcher(pane["pane_id"])
    wait(watcher_ready)
    if "--startup-below" not in sys.argv:
        assert structure(snapshot()) == baseline
    before = read_record()["waiter"]
    wait(lambda: json.loads((RUN / "watcher-state.json").read_text())["startup_recovery"])
    assert read_record()["waiter"] == before
    if "--startup-below" in sys.argv:
        pass
    elif "--drag-wake" in sys.argv:
        assert not receipt.exists(), "above-separator fixture woke unexpectedly"
        move_below()
    else:
        cli("pane", "send-keys", pane["pane_id"], "enter")
    wake = wait(lambda: json.loads(receipt.read_text()))
    assert wake == argv[2:], wake
    wait(lambda: read_record()["status"] == "exited")
    assert read_record()["prompt_submitted"] is False
    stages.append({"mode": "startup-below" if "--startup-below" in sys.argv else
                   "drag-below" if "--drag-wake" in sys.argv else "listener-restart-and-enter", "same_waiter": True,
                   "exact_wake_argv": True, "message_submitted": False})
    save_json(RUN / "result.json", {"passed": True, "session": SESSION, "stages": stages})
    print(json.dumps({"passed": True, "directory": str(RUN), "stages": stages}), flush=True)
except Exception as error:
    diagnostics = {"passed": False, "error": str(error), "stages": stages}
    try:
        diagnostics["snapshot"] = snapshot()
        diagnostics["screens"] = {
            item["pane_id"]: cli("pane", "read", item["pane_id"],
                                 "--source", "recent-unwrapped", "--lines", "50")
            for item in diagnostics["snapshot"]["panes"]}
    except Exception as capture_error:
        diagnostics["capture_error"] = str(capture_error)
    save_json(RUN / "failure.json", diagnostics)
    raise
finally:
    if watcher and watcher.poll() is None:
        watcher.terminate()
        watcher.wait(10)
    if server and server.poll() is None:
        remember_children()
        try:
            cli("server", "stop")
            server.wait(15)
        except Exception:
            server.terminate()
            server.wait(10)
    terminate_owned_children()
    for output in logs:
        output.close()
