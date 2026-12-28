"""Forward only AGY turn boundaries and question open/close events to the listener."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time


def publish(data, event, now, root, env):
    pane = env.get("HERDR_PANE_ID", "")
    socket = env.get("HERDR_SOCKET_PATH", "")
    if env.get("HERDR_ENV") != "1" or not socket or not re.fullmatch(r"w[\w-]+:p[\w-]+", pane):
        return
    sid = data.get("conversationId") or ""
    if not re.fullmatch(r"[a-fA-F0-9-]{36}", sid):
        return
    if event not in ("stop", "ask", "answer"):
        return
    tool = data.get("toolCall") or {}
    if event in ("ask", "answer") and tool.get("name") not in (None, "ask_question"):
        return
    row = {"pane": pane, "id": sid.lower(), "event": event, "at": now // 1_000_000}
    if event in ("ask", "answer"):
        row["call"] = hashlib.sha256(str(tool.get("id") or "").encode()).hexdigest()[:16]
    if event == "stop":
        row["error"] = bool(data.get("error")) or data.get("terminationReason") != "NO_TOOL_CALL"
    key = hashlib.sha256(socket.lower().encode()).hexdigest()[:20]
    directory = root / key
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{now}-{os.getpid()}.json"
    tmp = target.with_suffix(".tmp")
    tmp.write_bytes(json.dumps(row, separators=(",", ":")).encode())
    os.replace(tmp, target)


if __name__ == "__main__":
    try:
        timestamp = time.time_ns()
        payload = json.loads(sys.stdin.buffer.read())
        publish(payload, sys.argv[1], timestamp, Path(__file__).parent / "runtime" / "agy-events", os.environ)
    except Exception:
        # A failed status notification must never reject a prompt or a tool.
        pass
    finally:
        if sys.stdout:
            sys.stdout.write("{}")
