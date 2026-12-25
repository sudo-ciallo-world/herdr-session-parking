"""Exercise the real phone import HTTP handler and core consumer with isolated state."""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CLOUD = ROOT.parent / "game-friendly-agent-ops" / "session-graph-cloud"
sys.path.insert(0, str(CLOUD))

from test_server import SessionGraphCloudTest


def main():
    cloud = SessionGraphCloudTest()
    cloud.setUpClass()
    try:
        node = r"C:\Program Files\nodejs\node.exe"
        proc = subprocess.run(
            [node, str(ROOT / "tools" / "fu4-phone-fixture.mjs"), str(cloud.port)],
            cwd=ROOT, creationflags=subprocess.CREATE_NO_WINDOW, capture_output=True, text=True, timeout=25
        )
        if proc.returncode:
            raise RuntimeError(f"Phone fixture failed: {proc.stderr[-2000:]}")
        print(json.dumps(json.loads(proc.stdout)))
    finally:
        cloud.tearDownClass()


if __name__ == "__main__":
    main()
