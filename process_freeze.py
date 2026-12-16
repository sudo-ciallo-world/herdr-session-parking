"""Suspend only a dragged Agent's foreground tree, preserving its live session."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import sys
import time

import psutil

sys.path.insert(0, str(next((path for path in (
    Path.home() / ".agents/skills/restart-codex/scripts",
    Path.home() / ".codex/skills/restart-codex/scripts",
) if (path / "inspect_runtime.py").exists()), Path.home() / ".agents/skills/restart-codex/scripts")))
from inspect_runtime import herdr, save_json
from process_control import CONSOLE_HOSTS, PROTECTED, identity, same_process, safe_family

ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "runtime/frozen"
SOURCE = "custom:session-freeze"
CHILD_INDENT = re.compile("^[⠀╰][⠀╰ ]*")
ACTIVE = ("freezing", "frozen", "thawing")


def now():
    return datetime.now(timezone.utc).isoformat()


def state_path(terminal):
    if not re.fullmatch(r"term_[A-Za-z0-9]+", terminal):
        raise RuntimeError("invalid terminal identity")
    return RUNTIME / (terminal + ".json")


def live_pane(record):
    matches = [pane for pane in herdr("pane", "list")["panes"]
               if pane["terminal_id"] == record["pane"]["terminal_id"]]
    if len(matches) != 1:
        raise RuntimeError("original frozen terminal is missing or ambiguous")
    pane = matches[0]
    info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
    if info["shell_pid"] != record["shell"]["pid"] or not same_process(record["shell"]):
        raise RuntimeError("frozen terminal shell changed")
    return pane, info


def report(record, parked):
    pane, _ = live_pane(record)
    original = record["pane"]
    kind = record["kind"]
    session = original.get("agent_session") or {}
    agent = "parked-" + kind if parked else kind
    source = SOURCE if parked else session.get("source", "custom:session-thaw")
    state = "idle" if parked else original["agent_status"]
    args = ["pane", "report-agent", pane["pane_id"], "--source", source,
            "--agent", agent, "--state", state, "--seq", str(time.time_ns() // 1000000)]
    if session.get("value"):
        args += ["--agent-session-path" if session.get("kind") == "path"
                 else "--agent-session-id", session["value"]]
    herdr(*args)
    if parked and session.get("source"):
        native = ["pane", "report-agent", pane["pane_id"], "--source", session["source"],
                  "--agent", kind, "--state", "idle", "--seq", str(time.time_ns() // 1000000)]
        if session.get("value"):
            native += ["--agent-session-path" if session.get("kind") == "path"
                       else "--agent-session-id", session["value"]]
        herdr(*native)
    # Spawned-child indentation belongs to the sidebar listener, never to the saved original.
    original = {**original, **{key: CHILD_INDENT.sub("", original[key]) for key in ("title", "display_agent")
                               if original.get(key)}}
    effective = herdr("pane", "get", pane["pane_id"])["pane"]
    meta = ["pane", "report-metadata", pane["pane_id"], "--source", SOURCE,
            "--agent", effective.get("agent") or agent, "--seq", str(time.time_ns() // 1000000)]
    if parked:
        meta += ["--display-agent", (original.get("display_agent") or kind) + " (\u4f11\u7720)",
                 "--state-label", "idle=\u4f11\u7720",
                 "--state-label", "done=\u4f11\u7720",
                 "--token", "session_parked=true", "--token", "park_mode=frozen",
                 "--token", "parking_wake=\u62d6\u56de\u4fdd\u7559\u7ebf\u4e0b\u6062\u590d"]
        if original.get("title"):
            meta += ["--title", original["title"]]
        if session.get("value"):
            meta += ["--token", "parked_session_id=" + session["value"]]
    else:
        meta += ["--clear-state-labels", "--clear-token", "session_parked",
                 "--clear-token", "parked_session_id", "--clear-token", "park_mode",
                 "--clear-token", "parking_wake"]
        meta += (["--title", original["title"]] if original.get("title") else ["--clear-title"])
        meta += (["--display-agent", original["display_agent"]]
                 if original.get("display_agent") else ["--clear-display-agent"])
        for key, value in original.get("state_labels", {}).items():
            meta += ["--state-label", key + "=" + value]
    herdr(*meta)
    if not parked:
        herdr("pane", "release-agent", pane["pane_id"], "--source", SOURCE,
              "--agent", "parked-" + kind, "--seq", str(time.time_ns() // 1000000))


def resume_owned(record):
    for target in reversed(record["suspended"]):
        if same_process(target):
            psutil.Process(target["pid"]).resume()


def freeze_pane(pane_id, terminal, session_ref, reason):
    path = state_path(terminal)
    if path.exists():
        record = json.loads(path.read_text(encoding="utf-8"))
        if record["status"] in ACTIVE:
            live_pane(record)
            if record["status"] == "frozen":
                return {"mode": "frozen", "pane": pane_id, "already_frozen": True}
            thaw(path)
    pane = herdr("pane", "get", pane_id)["pane"]
    if (pane["terminal_id"] != terminal
            or (pane.get("agent_session") or {}).get("value") != session_ref):
        raise RuntimeError("automatic freeze target identity changed")
    kind = (pane.get("agent_session") or {}).get("agent") or pane.get("agent")
    if not kind or kind == "maki" or pane.get("tokens", {}).get("session_parked") == "true":
        raise RuntimeError("freeze target is not an awake Agent")
    if pane["agent_status"] not in ("idle", "done", "blocked"):
        raise RuntimeError("waiting-for-task-completion")
    info = herdr("pane", "process-info", "--pane", pane_id)["process_info"]
    shell = identity(psutil.Process(info["shell_pid"]))
    roots = []
    for foreground in info["foreground_processes"]:
        process = psutil.Process(foreground["pid"])
        if process.pid == shell["pid"] or process.name().lower() in CONSOLE_HOSTS:
            continue
        if not any(parent.pid == shell["pid"] for parent in process.parents()):
            raise RuntimeError("foreground process is not owned by this terminal")
        argv = process.cmdline()
        if not argv or PROTECTED.search(subprocess.list2cmdline(argv)):
            raise RuntimeError("protected foreground process cannot be frozen")
        roots.append(identity(process))
    if not roots:
        candidates = []
        for process in psutil.Process(shell["pid"]).children():
            if process.name().lower() in CONSOLE_HOSTS:
                continue
            argv = process.cmdline()
            if not argv or PROTECTED.search(subprocess.list2cmdline(argv)):
                continue
            candidates.append(identity(process))
        if len(candidates) != 1:
            raise RuntimeError("dedicated Agent child is missing or ambiguous")
        roots = candidates
    record = {
        "status": "freezing", "pane": pane, "kind": kind, "shell": shell,
        "roots": roots, "suspended": [], "protected_children": [],
        "reason": reason, "saved_at": now(),
    }
    save_json(path, record)
    try:
        owned = set()
        for attempt in range(3):
            added = 0
            for root in roots:
                family, protected = safe_family(root)
                record["protected_children"] = sorted(set(record["protected_children"]) | set(protected))
                for target in reversed(family):
                    if target["pid"] in owned or not same_process(target):
                        continue
                    process = psutil.Process(target["pid"])
                    if process.status() == psutil.STATUS_STOPPED:
                        continue
                    record["suspended"].append(target)
                    save_json(path, record)
                    try:
                        process.suspend()
                    except BaseException:
                        record["suspended"].pop()
                        raise
                    target["suspend_ack"] = "NtSuspendProcess:success"
                    save_json(path, record)
                    owned.add(target["pid"])
                    added += 1
            if attempt and not added:
                break
        else:
            raise RuntimeError("Agent process tree did not settle while freezing")
        # NtSuspendProcess reports success directly. psutil.status() instead
        # inspects thread wait reasons, which can remain I/O waits while suspended.
        if not all(same_process(root) for root in roots):
            raise RuntimeError("Agent launcher exited while freezing")
        report(record, True)
        record.update(status="frozen", frozen_at=now())
        save_json(path, record)
    except BaseException:
        resume_owned(record)
        try:
            report(record, False)
        finally:
            record.update(status="failed", failed_at=now())
            save_json(path, record)
        raise
    return {"mode": "frozen", "pane": pane_id, "processes": len(record["suspended"]), "reason": reason}


def thaw(path):
    record = json.loads(Path(path).read_text(encoding="utf-8"))
    if record["status"] not in ACTIVE:
        return {"mode": record["status"], "already_awake": True}
    live_pane(record)
    record.update(status="thawing")
    save_json(path, record)
    # Restore the saved waiting/idle state before the resumed Agent emits new events.
    report(record, False)
    resume_owned(record)
    record.update(status="awake", resumed_at=now())
    save_json(path, record)
    return {"mode": "awake", "terminal": record["pane"]["terminal_id"]}
