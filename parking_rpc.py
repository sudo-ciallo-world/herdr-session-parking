"""Bounded local named-pipe calls for the parking protocol."""
import json
import os
import time


def call(method, params=None, timeout=15):
    import pywintypes
    import win32event
    import win32file
    import win32pipe
    endpoint = os.environ.get("HERDR_SOCKET_PATH")
    if not endpoint:
        raise RuntimeError("Herdr socket is not configured")
    if not endpoint.startswith("\\\\.\\pipe\\"):
        endpoint = "\\\\.\\pipe\\" + endpoint
    deadline = time.monotonic() + timeout
    while True:
        try:
            handle = win32file.CreateFile(endpoint, 0xC0000000, 0, None, 3, 0x40000000, None)
            break
        except pywintypes.error as error:
            if error.winerror != 231 or time.monotonic() >= deadline:
                raise RuntimeError("Herdr pipe unavailable") from error
            win32pipe.WaitNamedPipe(endpoint, max(1, int((deadline - time.monotonic()) * 1000)))
    def transfer(write=None):
        overlap = pywintypes.OVERLAPPED()
        overlap.hEvent = win32event.CreateEvent(None, True, False, None)
        try:
            if write is None:
                _, buffer = win32file.ReadFile(handle, 65536, overlap)
            else:
                win32file.WriteFile(handle, write, overlap)
                buffer = None
            remaining = max(0, int((deadline - time.monotonic()) * 1000))
            if win32event.WaitForSingleObject(overlap.hEvent, remaining) != 0:
                win32file.CancelIoEx(handle, overlap)
                raise RuntimeError("Herdr pipe request timed out")
            size = win32file.GetOverlappedResult(handle, overlap, False)
            return bytes(buffer[:size]) if buffer is not None else None
        finally:
            overlap.hEvent.Close()
    try:
        transfer((json.dumps({"id": "parking", "method": method, "params": params or {}}) + "\n").encode())
        data = b""
        while b"\n" not in data:
            chunk = transfer()
            if not chunk:
                raise RuntimeError("Herdr pipe closed before reply")
            data += chunk
            if len(data) > 8 * 1024 * 1024:
                raise RuntimeError("Herdr pipe response exceeds limit")
        response = json.loads(data.split(b"\n", 1)[0])
        if response.get("error"):
            raise RuntimeError(response["error"].get("message", "Herdr request failed"))
        return response.get("result", {})
    finally:
        handle.Close()


def read_command(args):
    if args[:2] == ("pane", "list"):
        return "pane.list", {}
    if args[:2] == ("pane", "get"):
        return "pane.get", {"pane_id": args[2]}
    if args[:2] == ("pane", "process-info"):
        return "pane.process_info", {"pane_id": args[args.index("--pane") + 1]}
    if args[:2] == ("api", "snapshot"):
        return "session.snapshot", {}
    if args[:2] == ("pane", "read"):
        params = {"pane_id": args[2], "format": "text"}
        for key in ("source", "lines"):
            if "--" + key in args:
                value = args[args.index("--" + key) + 1]
                params[key] = int(value) if key == "lines" else value.replace("-", "_")
        return "pane.read", params
    if args[:2] in (("pane", "report-agent"), ("pane", "report-agent-session"),
                    ("pane", "report-metadata"), ("pane", "release-agent")):
        params = {"pane_id": args[2]}
        index = 3
        values = {"--source", "--agent", "--state", "--seq", "--title", "--display-agent",
                  "--agent-session-id", "--agent-session-path", "--session-start-source",
                  "--applies-to-source"}
        switches = {"--clear-title", "--clear-display-agent", "--clear-state-labels"}
        while index < len(args):
            flag = args[index]
            if flag == "--":
                params["resume_argv"] = list(args[index + 1:])
                break
            key = flag.removeprefix("--").replace("-", "_")
            if flag in switches:
                params[key] = True
            elif flag in values:
                index += 1
                params[key] = int(args[index]) if flag == "--seq" else args[index]
            elif flag in ("--token", "--state-label", "--clear-token"):
                index += 1
                name, _, value = args[index].partition("=")
                bucket = "state_labels" if flag == "--state-label" else "tokens"
                params.setdefault(bucket, {})[name] = None if flag == "--clear-token" else value
            else:
                return None
            index += 1
        return "pane." + args[1].replace("-", "_"), params
    return None
