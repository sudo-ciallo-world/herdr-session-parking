"""Exercise production watcher drag/wake with an existing disposable agy conversation."""
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import time
import uuid

from agent_adapters import empty_agy_composer, prepare_agy
from parking_rpc import call
from process_control import identity

ROOT = Path(__file__).resolve().parent
SESSION = "agy-drag-" + uuid.uuid4().hex[:8]
RUN = ROOT / "runtime" / SESSION
RUN.mkdir()
EXE = r"X:\tools\Herdr\bin\herdr.exe"
AGY = r"X:\projects\research-build\agy-codex-colors\bin\agy.exe"
CWD = r"X:\projects\debug+dev"
ID = "cb23a578-6cfa-4aee-8e28-1ea8151b9b69"
MODEL = "gemini-4-neon-high"
EXTRAS = "--extras" in sys.argv
MANUAL = "--manual" in sys.argv or "--switched" in sys.argv or EXTRAS
SWITCHED = "--switched" in sys.argv
FLAGS = sp.CREATE_NO_WINDOW
ENV = {k: v for k, v in os.environ.items() if not k.startswith("HERDR_")}
ENV.update(HERDR_SESSION=SESSION, HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_PARKING_RUNTIME=str(RUN), HERDR_BG_TASKS_DIR=str(RUN / "claude-bg"),
           HERDR_AGY_BG_DIR=str(RUN / "agy-bg"))
ENV["PATH"] = str(Path(AGY).parent) + os.pathsep + ENV["PATH"]


def rpc(*args, **kwargs):
    assert SESSION in os.environ["HERDR_SOCKET_PATH"]
    return call(*args, **kwargs)


def cli(*args):
    result = sp.run([EXE, "--session", SESSION, *args], env=ENV, stdin=sp.DEVNULL,
                    capture_output=True, timeout=15, creationflags=FLAGS)
    text = result.stdout.decode("utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace") or text)
    if text.startswith(("{", "[")):
        data = json.loads(text)
        return data.get("result", data) if isinstance(data, dict) else data
    return text


def wait(check, seconds=50):
    error = None
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if value := check():
                return value
        except (FileNotFoundError, KeyError, RuntimeError, json.JSONDecodeError) as exc:
            error = exc
        time.sleep(.3)
    raise TimeoutError(f"{check.__name__}: {error or 'condition not met'}")


def launch(label, cmd):
    with (RUN / (label + ".log")).open("wb") as log:
        return sp.Popen(cmd, env=ENV, cwd=ROOT, stdin=sp.DEVNULL,
                        stdout=log, stderr=log, creationflags=FLAGS)


server = launch("server", [EXE, "--session", SESSION, "server"])
watcher = None
try:
    wait(lambda: cli("workspace", "list"))
    pane = cli("workspace", "create", "--cwd", CWD, "--label", "debug+dev", "--focus")["root_pane"]
    sessions = cli("session", "list", "--json")
    socket = next(x["socket_path"] for x in (sessions["sessions"] if isinstance(sessions, dict) else sessions)
                  if x["name"] == SESSION)
    assert SESSION in socket
    os.environ["HERDR_SOCKET_PATH"] = socket
    ENV.update(HERDR_SOCKET_PATH=socket, HERDR_ENV="1")
    pid = pane["pane_id"]
    snap = lambda: rpc("session.snapshot")["snapshot"]
    live = lambda: rpc("pane.get", {"pane_id": pid})["pane"]
    cli("tab", "rename", pane["tab_id"], "TEST-AGY-AUTO-DRAG")
    wait(lambda: cli("pane", "read", pid, "--lines", "5").strip().endswith(">"))
    screen = lambda: cli("pane", "read", pid, "--source", "visible", "--lines", "60")
    def send(text):
        cli("pane", "send-text", pid, text)
        wait(lambda: text in screen())
        cli("pane", "send-keys", pid, "enter")

    settings_path = Path(AGY).parent.parent / "dark-base.json"
    extras = [f"--settings={settings_path}", "--add-dir", str(RUN),
              f"--add-dir={RUN / 'test extra directory'}"] if EXTRAS else []
    if EXTRAS:
        (RUN / "test extra directory").mkdir()
    launch_line = ("agy" + "".join(" '" + arg.replace("'", "''") + "'" for arg in extras)
                   if MANUAL else f"& '{AGY}' --conversation {ID} --model {MODEL} --mode auto")
    cli("pane", "run", pid, launch_line)
    if MANUAL:
        wait(lambda: empty_agy_composer(screen()), 40)
        send("TEST parking verification. Reply only OK.")
        ID = wait(lambda: live().get("tokens", {}).get("agy_title_session"), 60)
    wait(lambda: live().get("agent") == "agy" and live().get("tokens", {}).get("agy_title_session") == ID)
    watcher = launch("watcher-process", [shutil.which("node"), str(ROOT / "watcher.mjs")])
    wait(lambda: live().get("tokens", {}).get("agy_db_state") == "idle")
    def config():
        info = rpc("pane.process_info", {"pane_id": pid})["process_info"]
        return prepare_agy(live(), ID, info, identity)

    def read_idle_config():
        current = live()
        if current.get("tokens", {}).get("agy_db_state") == "idle" and empty_agy_composer(screen()):
            return config()

    before = wait(read_idle_config)
    if MANUAL:
        assert before["native"]["argv"][1:] == extras
        assert os.path.normcase(before["native"]["exe"]) == os.path.normcase(AGY)
        assert before["resume_argv"][1:1 + len(extras)] == extras
    original = before["effective"]
    if SWITCHED:
        send("/model")
        wait(lambda: not empty_agy_composer(screen()))
        (RUN / "model-picker.txt").write_text(screen(), encoding="utf-8")
        cli("pane", "send-keys", pid, "down")
        cli("pane", "send-keys", pid, "enter")
        def different():
            settings = read_idle_config()
            if settings and settings["effective"]["model"] != original["model"]:
                return settings
        before = wait(different, 15)
    marker = wait(lambda: next((p for p in snap()["panes"]
        if p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"), None))
    moved = pane
    family = "--child" in sys.argv
    if family:
        moved = cli("tab", "create", "--workspace", pane["workspace_id"], "--cwd", CWD,
                    "--label", "TEST-AGY-PARENT", "--no-focus")["root_pane"]
        cli("pane", "run", moved["pane_id"], "Start-Sleep -Seconds 180")
        cli("pane", "report-agent", moved["pane_id"], "--source", "custom:test-parent",
            "--agent", "codex", "--state", "idle")
        cli("pane", "report-metadata", pid, "--source", "custom:spawn-link",
            "--token", "spawned_by=" + moved["terminal_id"])
    wait(lambda: any(p["pane_id"] == moved["pane_id"] and not p["above"] for p in
                     json.loads((RUN / "watcher-state.json").read_text())["positions"]))

    def move(above):
        ids = [t["tab_id"] for t in snap()["tabs"] if t["workspace_id"] == pane["workspace_id"]]
        rpc("tab.move", {"tab_id": moved["tab_id"],
                         "insert_index": ids.index(marker["tab_id"]) + (0 if above else 1)})

    start = time.monotonic()
    move(True)
    journal = RUN / "parked" / (ID + ".json")
    load = lambda: json.loads(journal.read_text(encoding="utf-8"))
    wait(lambda: load()["status"] == "parked" and live()["agent"] == "parked-agy", 90)
    parked_seconds = time.monotonic() - start
    if MANUAL:
        assert parked_seconds <= 12, parked_seconds
    assert load()["pane"]["effective"] == before["effective"]
    if family:
        assert '"event":"child-follows-park"' in (RUN / "watcher.log").read_text(encoding="utf-8")
    else:
        move(False)
        def resumed():
            if live().get("agent") != "agy" or live().get("tokens", {}).get("agy_title_session") != ID:
                return None
            if load()["status"] != "awake":
                return None
            return read_idle_config()

        after = wait(resumed, 60)
        assert after["effective"] == before["effective"], (before["effective"], after["effective"])
        assert after["native"]["argv"] == before["resume_argv"]
        assert after["resume_argv"] == before["resume_argv"]
    result = {"passed": True, "session": ID, "before_switch": original,
              "effective": before["effective"], "launch_argv": before["native"]["argv"],
              "resume_argv": before["resume_argv"], "park_seconds": round(parked_seconds, 3),
              "manual": MANUAL, "model_switched": SWITCHED, "drag_wake": not family,
              "follows_parent": family, "verified_after_wake": None if family else after["effective"]}
    (RUN / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({"directory": str(RUN), **result}), flush=True)
finally:
    if watcher and watcher.poll() is None:
        watcher.terminate()
        watcher.wait(10)
    if server.poll() is None:
        try:
            cli("server", "stop")
            server.wait(12)
        except (RuntimeError, sp.TimeoutExpired):
            server.terminate()
            server.wait(10)
