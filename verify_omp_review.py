"""No-model-call OMP format, empty-history and interrupted-turn probes."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid

import psutil
from agent_adapters import empty_omp_composer, entries, omp_settings
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime" / ("review-test-" + uuid.uuid4().hex[:10])
CWD = RUN / "auto-foo"
CWD.mkdir(parents=True)
SESSION = RUN.name
EXE = r"X:\tools\Herdr\bin\herdr.exe"
ENV = {k: v for k, v in os.environ.items() if not k.startswith("HERDR_")}
ENV.update(HERDR_SESSION=SESSION, XDG_CONFIG_HOME=str(RUN / "config"),
           XDG_STATE_HOME=str(RUN / "state"), HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           HERDR_PARKING_RUNTIME=str(RUN))
server = None
owned = {}
result = {"passed": False, "baseline": "--baseline" in sys.argv}


def cli(*args):
    proc = subprocess.run([EXE, "--session", SESSION, *args], env=ENV, capture_output=True,
                          timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    text = proc.stdout.decode("utf-8", errors="replace")
    if proc.returncode:
        raise RuntimeError(proc.stderr.decode("utf-8", errors="replace") or text)
    if text.startswith(("{", "[")):
        data = json.loads(text)
        return data.get("result", data) if isinstance(data, dict) else data
    return text


def wait(check, timeout=35):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            value = check()
            if value:
                return value
        except (FileNotFoundError, json.JSONDecodeError, RuntimeError):
            pass
        time.sleep(.2)
    raise TimeoutError("Review probe condition did not become ready")


def live():
    return cli("pane", "get", pane["pane_id"])["pane"]


def screen():
    return cli("pane", "read", pane["pane_id"], "--source", "visible", "--lines", "45")


def command(text):
    assert empty_omp_composer(screen())
    cli("pane", "send-text", pane["pane_id"], text)
    wait(lambda: text in screen())
    time.sleep(.5)
    cli("pane", "send-keys", pane["pane_id"], "enter")


def record():
    target = CWD / "review-state.json"
    if target.exists():
        target.unlink()
    command("/review-record")
    return wait(lambda: json.loads(target.read_text(encoding="utf-8")))


def launch(*extra):
    args = [shutil.which("omp"), "--no-title",
            "--extension=" + str(ROOT / "test-review-probe.ts"),
            "--model=sub2api/deepseek-v4-flash", "--thinking=high", *extra]
    if "--default-history" not in sys.argv:
        args.append("--session-dir=" + str(RUN / "histories"))
    cli("pane", "run", pane["pane_id"], "& " + " ".join("'" + a.replace("'", "''") + "'" for a in args))
    wait(lambda: (p := live()).get("agent") == "omp" and p.get("agent_session", {}).get("value")
         and p.get("tokens", {}).get("omp_pid"))
    wait(lambda: empty_omp_composer(screen()))


def exit_omp():
    pid = int(live()["tokens"]["omp_pid"])
    command("/exit")
    wait(lambda: not psutil.pid_exists(pid))
    wait(lambda: screen().strip().endswith(">"))


try:
    output = (RUN / "server.log").open("wb")
    server = subprocess.Popen([EXE, "--session", SESSION, "server"], env=ENV,
                              stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                              creationflags=subprocess.CREATE_NO_WINDOW)
    wait(lambda: cli("workspace", "list"))
    cli("workspace", "create", "--cwd", str(CWD), "--label", "TEST review", "--focus")
    pane = cli("tab", "create", "--cwd", str(CWD), "--label", "TEST review", "--no-focus")["root_pane"]
    wait(lambda: screen().strip().endswith(">"))
    launch()
    result["initial_screen"] = screen()
    result["initial_settings"] = omp_settings(screen())
    assert result["initial_settings"]["effort"] == "high"
    first = record()
    result["first_session"] = first
    exit_omp()
    result["empty_file_after_exit"] = Path(first["file"]).exists()
    launch("--continue")
    continued = record()
    result["continue_resumed_empty"] = continued["id"] == first["id"]
    exit_omp()
    launch()
    fresh = record()
    result["inactive_empty_in_picker"] = any(item["id"] == first["id"] for item in fresh["picker"])
    command("/switch sub2api/deepseek-v4-flash:high")
    wait(lambda: empty_omp_composer(screen()))
    result["explicit_screen"] = screen()
    if not result["baseline"]:
        assert result["empty_file_after_exit"]
        assert not result["continue_resumed_empty"]
        assert not result["inactive_empty_in_picker"]
        command("/review-aborted")
        fixture = wait(lambda: (r := json.loads((CWD / "review-state.json").read_text()))
                       and any(e.get("type") == "message" for e in r["entries"]) and r)
        before = live()
        import parking
        parking.herdr = lambda *args, **kwargs: cli(*args)
        parking.hidden_run = lambda argv, **kwargs: cli(*argv[1:])
        parking.os.environ["HERDR_ENV"] = "1"
        parking.os.environ["HERDR_PARKING_RUNTIME"] = str(RUN)
        wait(lambda: empty_omp_composer(screen()))
        prepared = parking.prepare_auto(pane["pane_id"], before, fixture["file"])
        journal = RUN / "parked" / (prepared["session_id"] + ".json")
        prepared["parking_path"] = str(journal)
        parking.park_one(prepared)
        assert "\u6309 Enter" in screen()
        cli("pane", "send-keys", pane["pane_id"], "enter")
        wait(lambda: (p := live()).get("agent") == "omp"
             and p.get("tokens", {}).get("omp_pid")
             and p["tokens"]["omp_pid"] != before["tokens"]["omp_pid"]
             and p.get("agent_session", {}).get("value") == fixture["file"])
        wait(lambda: empty_omp_composer(screen()))
        assert omp_settings(screen()) == prepared["effective"]
        messages = [e["message"] for e in entries(fixture["file"]) if e.get("type") == "message"]
        assert len(messages) == 2 and messages[-1]["stopReason"] == "aborted"
        result["aborted_fixture"] = {"same_session": True, "message_count": len(messages),
                                     "new_messages": 0, "settings": prepared["effective"]}
        result["resumed_screen"] = screen()
    result["passed"] = True
except Exception as error:
    result["error"] = str(error)
    try:
        result["failure_screen"] = screen()
    except Exception:
        pass
    raise
finally:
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
            process = psutil.Process(pid)
            if process.create_time() == created:
                process.terminate()
        except psutil.NoSuchProcess:
            pass
    if server:
        output.close()
    save_json(RUN / "result.json", result)
    print(json.dumps({"directory": str(RUN), "passed": result["passed"],
                      "empty_file_after_exit": result.get("empty_file_after_exit"),
                      "continue_resumed_empty": result.get("continue_resumed_empty"),
                      "inactive_empty_in_picker": result.get("inactive_empty_in_picker")}))
