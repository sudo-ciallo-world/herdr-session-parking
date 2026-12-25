"""Inspect the deployed graph without printing data or credentials."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

ROOT = Path(__file__).resolve().parents[1]
FF = Path("C:/Users/user/Downloads/meme-calculate-pnl-master/meme-calculate-pnl-master/pomodoro")
sys.path.insert(0, str(FF / "src"))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


http = build_opener(ProxyHandler({}), NoRedirect)


def get(url, headers=None):
    with http.open(Request(url, headers=headers or {}), timeout=10) as response:
        return json.load(response)


def user_input():
    class LastInput(ctypes.Structure):
        _fields_ = [("size", wintypes.UINT), ("at", wintypes.DWORD)]

    stamp = LastInput(ctypes.sizeof(LastInput))
    return stamp.at if ctypes.windll.user32.GetLastInputInfo(ctypes.byref(stamp)) else None


if __name__ == "__main__":
    mode = sys.argv[1]
    local = "http://127.0.0.1:8789"
    if mode == "cpu":
        import psutil

        pid = get(local + "/health")["pid"]
        process = psutil.Process(pid)
        first = process.cpu_times()
        input_before, begin = user_input(), time.monotonic()
        time.sleep(60)
        second = process.cpu_times()
        elapsed = time.monotonic() - begin
        print(json.dumps({"pid": pid, "elapsed": elapsed, "unchangedInput": user_input() == input_before,
                          "samePid": pid == get(local + "/health")["pid"],
                          "oneCorePercent": ((second.user + second.system) - (first.user + first.system)) / elapsed * 100}))
    else:
        from focusflow_web import local_graph_connections, sg_core_pairing

        user, instance, token = sg_core_pairing.local_binding()
        if mode == "cloud":
            cloud = local_graph_connections.connections_for(user, instance).get("cloud") or {}
            queue = get(cloud["endpoint"].rstrip("/") + "/api/v1/sync/pull",
                        {"Authorization": "Bearer " + cloud["token"]})["commands"]
            counts = {}
            for item in queue:
                k = item.get("type")
                counts[k] = counts.get(k, 0) + 1
            print(json.dumps({"reachable": True, "pending": counts}))
        elif mode in ("apply", "cycles"):
            node = r"C:\Program Files\nodejs\node.exe"
            subprocess.run([node, str(ROOT / "tools" / "fu4-backfill.mjs"), "--apply",
                            *(["--cycles"] if mode == "cycles" else [])], check=True,
                           creationflags=subprocess.CREATE_NO_WINDOW,
                           env=dict(os.environ, SG_FU4_LOCAL_TOKEN=token))
        else:
            begin = time.perf_counter()
            snapshot = get(local + "/graph-ui", {"X-Session-Graph-Token": token})
            graph = snapshot["graph"]
            nodes = graph["nodes"]
            orphan = sum(bool(n.get("parentId")) and n.get("parentId") not in nodes for n in nodes.values())
            print(json.dumps({"pid": get(local + "/health")["pid"], "seq": snapshot["seq"], "nodes": len(nodes),
                              "roots": sum(not node.get("parentId") for node in nodes.values()),
                              "orphans": orphan, "inbox": len(snapshot["inbox"]["items"]),
                              "getMs": round((time.perf_counter() - begin) * 1000, 2)}))
