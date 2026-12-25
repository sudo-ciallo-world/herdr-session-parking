"""Run the FU5E arrival acceptance against a temporary database."""
from datetime import datetime
import ctypes
import json
from pathlib import Path
import subprocess
import sys
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path("C:/Users/user/Downloads/meme-calculate-pnl-master/meme-calculate-pnl-master/pomodoro/src")))
from focusflow_web import companion_auth, sg_core_pairing
import psutil

SG = "http://127.0.0.1:8789"
FF = "http://127.0.0.1:8767"


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = build_opener(ProxyHandler({}), LocalOnly)


def output(event, **fields):
    print(json.dumps({"event": event, "at": datetime.now().astimezone().isoformat(timespec="milliseconds"), **fields},
                     ensure_ascii=True), flush=True)


def open_local(base, path, headers=None, body=None, timeout=8):
    data = json.dumps(body).encode() if body is not None else None
    return HTTP.open(Request(base + path, data=data, headers={
        "Content-Type": "application/json", **(headers or {}),
    }), timeout=timeout)


def read(*args, **kwargs):
    with open_local(*args, **kwargs) as response:
        return json.load(response)


def ff_surface(command="surface-state"):
    credential = companion_auth.load_credential()
    return read(FF, "/api/native-desktop", {companion_auth.TOKEN_HEADER: credential["token"]}, {"command": command})


def graph_state():
    state = ff_surface("health")
    tracks = {}
    for row in state.get("tracks", []):
        task, ex = row.get("task") or {}, row.get("execution") or {}
        tracks[row["key"]] = tuple(ex.get(field) for field in ("step_id", "attempt_id", "phase", "started_at")) + (
            task.get("id"), ex.get("active_seconds") or 0)
    return state, tracks


def reload_ff():
    before, tracks = graph_state()
    assert not before["editor_open"] and not before["busy"]
    result = subprocess.run([sys.executable, str(Path(__file__).with_name("reload-focusflow.py")),
                             "--apply", "--launcher-tree"], capture_output=True, check=False, timeout=85,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        print(result.stderr.decode(errors="replace").strip(), flush=True)
        raise RuntimeError("FocusFlow reload helper failed")
    output("ff_restarted", **json.loads(result.stdout))
    for _ in range(25):
        after, new_tracks = graph_state()
        if tracks.keys() == new_tracks.keys() and all(
            value[:-1] == new_tracks[key][:-1] and value[-1] <= new_tracks[key][-1] for key, value in tracks.items()
        ) and all(before[k] == after[k] for k in ("display_task_id", "waiting_task_id", "editor_open")):
            output("ff_state_preserved", tracks=list(tracks), editing=after["editor_open"])
            return
        time.sleep(0.4)
    raise RuntimeError("FocusFlow track identities or timer did not match pre-reload state")


def arrival():
    subprocess.run(["C:/Program Files/nodejs/node.exe", "--test",
                    str(Path(__file__).resolve().parents[1] / "test/phase2-followup5e.test.mjs")],
                   check=True, creationflags=subprocess.CREATE_NO_WINDOW)


def cpu():
    from ctypes import wintypes

    class Input(ctypes.Structure):
        _fields_ = [("size", wintypes.UINT), ("at", wintypes.DWORD)]

    def last_input():
        value = Input(ctypes.sizeof(Input))
        return value.at if ctypes.windll.user32.GetLastInputInfo(ctypes.byref(value)) else None

    refs = [(base, path, psutil.Process(read(base, path)["pid"]))
            for base, path in ((SG, "/health"), (FF, "/healthz"))]
    before = [proc.cpu_times() for _, _, proc in refs]
    stamp, start = last_input(), time.monotonic()
    time.sleep(60)
    elapsed = time.monotonic() - start
    new_stamp = last_input()
    for (base, path, proc), first in zip(refs, before):
        last = proc.cpu_times()
        output("idle_cpu", pid=proc.pid, seconds=round(elapsed, 2), samePid=read(base, path)["pid"] == proc.pid,
               unchangedInput=stamp is not None and stamp == new_stamp,
               oneCorePercent=round((last.user + last.system - first.user - first.system) * 100 / elapsed, 3))


if __name__ == "__main__":
    {"reload-ff": reload_ff, "arrival": arrival, "cpu": cpu}[sys.argv[1]]()
