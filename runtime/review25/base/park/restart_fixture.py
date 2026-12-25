"""Harmless local wake target; never invokes an agent or a model."""
import json
from pathlib import Path
import sys
import time

Path(sys.argv[2]).write_text(json.dumps(sys.argv[1:]), encoding="utf-8")
print("TEST ONLY resumed " + sys.argv[1], flush=True)
time.sleep(2)
