"""Harmless local Agent fixture for the real Herdr drag/freeze/resume check."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument("--state", type=Path, required=True)
parser.add_argument("--child", action="store_true")
args = parser.parse_args()
child = None
if not args.child:
    child = subprocess.Popen(
        [sys.executable, __file__, "--state", str(args.state) + ".child", "--child"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
try:
    while not Path(str(args.state).removesuffix(".child") + ".stop").exists():
        temporary = Path(str(args.state) + ".tmp")
        temporary.write_text(json.dumps({"pid": os.getpid(), "tick": time.time_ns()}), encoding="utf-8")
        temporary.replace(args.state)
        time.sleep(0.2)
finally:
    if child:
        child.wait(timeout=10)
        Path(str(args.state) + ".done").write_text("done", encoding="utf-8")
