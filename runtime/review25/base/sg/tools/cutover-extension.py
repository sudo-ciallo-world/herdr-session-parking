"""Install the reviewed extension delta and reload only via its token."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
EXT = Path("C:/Users/user/Downloads/\u62d3\u5c55/ChatGPT-Session-Graph")
BACKUP = EXT.parent / "_backup" / "ChatGPT-Session-Graph.before-core-20261118"
CANDIDATE = ROOT / ".candidate-extension"
RUNTIME = ROOT / ".runtime"
FILES = (
    "agent-session.js", "diagnostics.js", "focusflow-execution.js", "graph.html",
    "graph.js", "semantic-adapter.js", "sidepanel.html",
    "core-background.js", "core-client.js", "core-graph-data.js", "core-local-actions.js",
    "core-sidepanel.css", "core-sidepanel.js", "core-web-broker.js",
    "manifest.json",
)
HTTP = build_opener(ProxyHandler({}))
HIDDEN = subprocess.CREATE_NO_WINDOW


def git(*arguments):
    return subprocess.check_output(["git", "-C", EXT, *arguments], creationflags=HIDDEN)


def validate_files():
    if git("rev-parse", "--short", "HEAD").strip() != b"4f414c4" or git("status", "--porcelain"):
        raise RuntimeError("Formal extension no longer matches the clean baseline")
    if (EXT / "manifest.json").read_bytes() != (BACKUP / "manifest.json").read_bytes():
        raise RuntimeError("Backup manifest differs from the baseline")
    for name in FILES:
        path = CANDIDATE / name
        if not path.is_file() or path.is_symlink() or (EXT / name).is_symlink():
            raise RuntimeError(f"Unsafe or missing candidate file: {name}")
        if (EXT / name).exists() and not (BACKUP / name).is_file():
            raise RuntimeError(f"Missing rollback copy: {name}")


def validate():
    validate_files()
    for name in ("8789/health", "8767/healthz"):
        with HTTP.open("http://127.0.0.1:" + name, timeout=5) as response:
            state = json.load(response)
        if not state.get("ok") or (name.startswith("8767") and not state.get("sg_core", {}).get("configured")):
            raise RuntimeError("Core or FocusFlow has not loaded the production configuration")
    request = Request("http://127.0.0.1:9870/api/projects?refresh=1")
    with HTTP.open(request, timeout=6) as response:
        projects = json.load(response)
    if not any(row["id"] == "sg-core" for row in projects):
        raise RuntimeError("Port Dashboard has not loaded the SG Core registration")


def sequence():
    spec = importlib.util.spec_from_file_location("cpu_sample", ROOT / "tools" / "cpu-sample.py")
    sample = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sample)
    deadline = time.monotonic() + 3600
    with ThreadPoolExecutor(max_workers=1) as pool:
        while time.monotonic() < deadline:
            def ready():
                start = time.monotonic()
                result = subprocess.run([RUNTIME / "reorg-state.exe"], capture_output=True,
                                        creationflags=HIDDEN, timeout=25, check=True)
                record = json.loads(result.stdout)
                return start, {key: record[key] for key in ("status", "lastRunAt")}

            check_at, check = ready()
            if check["status"] == "analyzing":
                print(json.dumps({"before": check, "waiting": True}), flush=True)
                wait = min(deadline, check_at + 120) - time.monotonic()
                if wait > 0:
                    time.sleep(wait)
                continue

            with tempfile.TemporaryDirectory(prefix="sg-extension-stage-", dir=EXT.parent) as directory:
                stage = Path(directory)
                for name in FILES:
                    shutil.copyfile(CANDIDATE / name, stage / name)
                (stage / "reload-token.txt").write_text(f"sg-core-phase1-{uuid4().hex}\n", encoding="ascii")
                started = time.monotonic()
                trace = RUNTIME / f"brave-reload-{time.time_ns()}.jsonl"

                def capture():
                    with trace.open("x", encoding="utf-8") as stream:
                        for row in sample.watch_rows(90):
                            stream.write(json.dumps(row) + "\n")
                            stream.flush()

                observed = pool.submit(capture)
                time.sleep(max(0, started + 30 - time.monotonic()))
                if observed.done():
                    observed.result()
                    raise RuntimeError("Thread observer stopped before reload")
                check_at, check = ready()
                if check["status"] == "analyzing":
                    print(json.dumps({"before": check, "waiting": True}), flush=True)
                    observed.result()
                    time.sleep(max(0, min(deadline, check_at + 120) - time.monotonic()))
                    continue
                applied = []
                try:
                    for name in FILES:
                        (stage / name).replace(EXT / name)
                        applied.append(name)
                    changed_at = time.time()
                    (stage / "reload-token.txt").replace(EXT / "reload-token.txt")
                except OSError:
                    for name in reversed(applied):
                        if (BACKUP / name).exists():
                            shutil.copyfile(BACKUP / name, EXT / name)
                        else:
                            (EXT / name).unlink()
                    raise
                print(json.dumps({"before": check, "tokenChangedAt": changed_at, "trace": str(trace)}), flush=True)
                observed.result()
                return
    raise RuntimeError("Legacy reorganization still analyzing after one hour")


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--apply", action="store_true")
    cli.add_argument("--check-files", action="store_true")
    args = cli.parse_args()
    if args.check_files:
        validate_files()
        print(json.dumps({"filesEligible": True, "files": len(FILES)}), flush=True)
        return
    validate()
    if args.apply:
        sequence()
    else:
        print(json.dumps({"eligible": True, "files": len(FILES)}), flush=True)


if __name__ == "__main__":
    main()
