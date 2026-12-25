"""Start the production core without plaintext configuration or shell arguments."""
import argparse
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from threading import Thread
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".runtime"
POMODORO = Path("C:/Users/user/Downloads/meme-calculate-pnl-master/meme-calculate-pnl-master/pomodoro")
NODE = Path("C:/Program Files/nodejs/node.exe")
TAILSCALE = Path("C:/Program Files/Tailscale/tailscale.exe")
EXTENSION = "jniocpfkpdmlhepncpblchnpdicbbodk"
ORIGIN = f"chrome-extension://{EXTENSION}"
MOBILE_PORT = 8791
SERVE_PORT = 13443
HIDDEN = subprocess.CREATE_NO_WINDOW
HTTP = build_opener(ProxyHandler({}))
sys.path.insert(0, str(POMODORO / "src"))


def configuration():
    from focusflow_web import ai_harness, local_graph_connections, sg_core_pairing
    from utils.dpapi_helper import dpapi_protect, dpapi_unprotect

    binding = sg_core_pairing.local_binding()
    if not binding:
        raise RuntimeError("FocusFlow pairing unavailable")
    user, instance, local_token = binding
    connections = local_graph_connections.connections_for(user, instance)
    taskquay = connections["taskquay"]
    if not isinstance(taskquay.get("token"), str) or len(taskquay["token"]) < 20:
        raise RuntimeError("Taskquay pairing unavailable")
    sol = ai_harness.get_ai_config()
    key = ai_harness.decrypt_api_key(sol)
    if sol.get("model") != "gpt-6.2-sol" or not key:
        raise RuntimeError("Sol configuration unavailable")
    state = json.loads(subprocess.check_output([TAILSCALE, "status", "--json"], creationflags=HIDDEN))
    hostname = state["Self"]["DNSName"].rstrip(".")
    if not hostname.endswith(".ts.net"):
        raise RuntimeError("Tailnet HTTPS name unavailable")
    RUNTIME.mkdir(exist_ok=True)
    mobile_path = RUNTIME / "mobile-pairing.dpapi"
    if not mobile_path.exists():
        encrypted = dpapi_protect(secrets.token_urlsafe(32).encode())
        if not encrypted:
            raise RuntimeError("Mobile pairing protection failed")
        try:
            with mobile_path.open("xb") as stream:
                stream.write(encrypted)
        except FileExistsError:
            pass
    mobile = dpapi_unprotect(mobile_path.read_bytes()).decode()
    if len(mobile) < 32:
        raise RuntimeError("Invalid mobile pairing")
    return {
        "port": 8789, "database": str(RUNTIME / "sg.sqlite3"), "journalDirectory": "E:/sg-core-journal",
        "snapshotDirectory": str(RUNTIME / "snapshots"), "migrationDirectory": str(RUNTIME / "migration"),
        "legacyDirectory": str(ROOT / ".candidate-extension"), "python": sys.executable,
        "allowedOrigins": [ORIGIN], "token": taskquay["token"],
        "taskquay": {"token": taskquay["token"], "origin": ORIGIN, "port": int(taskquay.get("port") or 7676)},
        "minimalistSync": connections.get("cloud"),
        "focusflow": {"token": local_token, "port": 8767},
        "mobile": {"token": mobile, "port": MOBILE_PORT, "publicOrigin": f"https://{hostname}:{SERVE_PORT}"},
        "sol121": True,
        "models": {
            "provider": "api", "backup": {"headers": {}},
            "reorganization": {"provider": "api", "api": {
                "baseUrl": sol["base_url"], "model": sol["model"], "apiKeys": [key], "protocol": "responses",
                "reasoningMode": sol.get("reasoning_effort") or "high", "requestTimeoutMs": 240000, "maxConcurrency": 1,
            }},
        },
    }


def probe(config, *, live=False):
    from urllib.error import HTTPError

    def request(url, headers, body=None):
        with HTTP.open(Request(url, headers=headers, data=body), timeout=10) as response:
            return json.load(response)

    tq = config["taskquay"]
    result = request(f"http://127.0.0.1:{tq['port']}/session-graph/herdr/sessions",
                     {"Content-Type": "application/json", "X-Graph-Token": tq["token"], "Origin": ORIGIN}, b"{}")
    assert isinstance(result.get("sessions"), list), "Herdr inventory unavailable"
    report = {"taskquayPair": True, "herdrSessions": len(result["sessions"])}
    if live:
        base = f"http://127.0.0.1:{config['port']}"
        core = request(base + "/import-status", {"X-Session-Graph-Token": config["token"], "Origin": ORIGIN})
        report["import"] = {key: core.get(key) for key in ("ready", "running", "seq")}
        local = {"X-Session-Graph-Token": config["focusflow"]["token"], "Content-Type": "application/json"}
        report["coreForFocusFlow"] = "seq" in request(base + "/import-status", local)
        try:
            result = request("http://127.0.0.1:8767/api/session-graph/core-queue", local, b"{}")
            report["focusflowForCore"] = isinstance(result.get("queued"), list)
        except HTTPError as exc:
            report["focusflowForCore"] = False
            report["focusflowHttp"] = exc.code
        mobile = request(f"http://127.0.0.1:{config['mobile']['port']}/view",
                         {"X-SG-Mobile-Token": config["mobile"]["token"]})
        report["mobilePair"] = "pending" in mobile
    print(json.dumps(report), flush=True)


LOG_LIMIT = 20 * 1024 * 1024


def log_output(pipe, path, limit=LOG_LIMIT):
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        size = 0
    stream = path.open("ab", buffering=0)
    try:
        for data in iter(lambda: pipe.read1(65536), b""):
            if size + len(data) > limit:
                stream.close()
                path.replace(path.with_suffix(".log.1"))
                stream = path.open("ab", buffering=0)
                size = 0
            stream.write(data)
            size += len(data)
    finally:
        stream.close()
        pipe.close()


def launch(config, *, smoke=False):
    env = dict(os.environ, SG_CORE_BOOTSTRAP=json.dumps(config))
    args = [NODE, ROOT / "server.mjs"]
    if smoke:
        return subprocess.Popen(args, cwd=ROOT, env=env, creationflags=HIDDEN,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    path = ROOT / ".port-dashboard-logs" / "sg-core.log"
    path.parent.mkdir(exist_ok=True)
    proc = subprocess.Popen(args, cwd=ROOT, env=env, creationflags=HIDDEN,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    Thread(target=log_output, args=(proc.stdout, path), daemon=True, name="sg-core-log").start()
    return proc


def smoke_test(config):
    def port():
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            return listener.getsockname()[1]

    with TemporaryDirectory(prefix="sg-core-startup-") as fixture:
        path = Path(fixture)
        config.update(port=port(), database=str(path / "sg.sqlite3"), journalDirectory=str(path / "journal"), minimalistSync=None,
                      snapshotDirectory=str(path / "snapshots"), migrationDirectory=str(path / "migration"),
                      coldDirectory=str(path / "cold"))
        config["mobile"]["port"] = port()
        proc = launch(config, smoke=True)
        try:
            until = monotonic() + 15
            while monotonic() < until and proc.poll() is None:
                try:
                    with HTTP.open(f"http://127.0.0.1:{config['port']}/health", timeout=1) as response:
                        if json.load(response).get("service") == "sg-core":
                            break
                except OSError:
                    sleep(.2)
            else:
                raise RuntimeError("Test service did not become healthy")
            probe(config, live=True)
        finally:
            proc.terminate()
            proc.wait(timeout=10)


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--check", action="store_true")
    cli.add_argument("--live", action="store_true")
    cli.add_argument("--smoke", action="store_true")
    cli.add_argument("--copy-mobile-code", action="store_true")
    args = cli.parse_args()
    config = configuration()
    if args.copy_mobile_code:
        subprocess.run(["clip.exe"], input=config["mobile"]["token"].encode(), creationflags=HIDDEN, check=True)
        return 0
    if args.check or args.live:
        probe(config, live=args.live)
        return 0
    if args.smoke:
        smoke_test(config)
        return 0
    return launch(config).wait()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"event": "core-launch-error", "type": type(error).__name__,
                          "status": getattr(error, "code", None)}), file=sys.stderr, flush=True)
        raise SystemExit(1)
