"""Keep selected Herdr conversations available without their idle agent trees."""
import argparse
import ctypes
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import threading
import time

import psutil

# 11-24 起 Skill 真身只在 ~/.agents/skills，~/.codex/skills 可能被清空；按顺序找第一个存在的。
HELPERS = next((path for path in (
    Path.home() / ".agents/skills/restart-codex/scripts",
    Path.home() / ".codex/skills/restart-codex/scripts",
) if (path / "inspect_runtime.py").exists()), Path.home() / ".agents/skills/restart-codex/scripts")
sys.path.insert(0, str(HELPERS))
from inspect_runtime import HERDR, herdr as cli_herdr, hidden_run as cli_hidden_run, session_state, snapshot
from restart_runtime import ps_quote, resume_argv, restore_metadata
from process_control import identity, same_process, safe_family
from parking_state import save_json, state_lock, load_json
from agent_adapters import ADAPTERS, TERMINAL_RESIDUE, UUID, native_process
from fresh_parking import fresh_target, prepare_fresh
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parent
SOURCE = "custom:session-parking"
AGENT = "parked-codex"
SELECTED = ("wB:p7", "wB:p9", "wB:pC", "w8:pA1", "w8:pBB", "w8:pBS")
CONSOLE_LOCK = threading.Lock()  # AttachConsole is process-wide, including batch recovery workers.
MOUSE_MODE_OFF = "".join(f"\x1b[?{mode}l" for mode in (9, 1000, 1002, 1003, 1005, 1006, 1015, 1016))


def rollout_exists(pane):
    """Codex 会把旧对话压缩成 .jsonl.zst，resume 照样能读，两种都算在。"""
    if pane.get("fresh"):
        return True
    path = Path(pane["thread"]["rollout_path"])
    return path.is_file() or path.with_name(path.name + ".zst").is_file()


def herdr(*args, timeout=15):
    from parking_rpc import call, read_command
    command = read_command(args)
    if os.environ.get("HERDR_SOCKET_PATH") and command:
        return call(*command, timeout=timeout)
    return cli_herdr(*args, timeout=timeout)


def hidden_run(argv, timeout=15, env=None):
    if argv[0] == HERDR and tuple(argv[1:3]) == ("pane", "read") and os.environ.get("HERDR_SOCKET_PATH") and env is None:
        return herdr(*argv[1:], timeout=timeout)["read"]["text"]
    return cli_hidden_run(argv, timeout=timeout, env=env)


def now():
    return datetime.now(timezone.utc).isoformat()


def live_session(pane):
    if pane.get("agent") == "agy" and pane.get("tokens", {}).get("agy_title_session"):
        return pane["tokens"]["agy_title_session"]
    return (pane.get("agent_session") or {}).get("value")


def codex_resume_evidence(live, info, screen):
    """An idle resume can render its history without firing a session hook."""
    process, argv = native_process(info, "codex")
    indices = [i for i, arg in enumerate(argv[:-1])
               if arg == "resume" and UUID.fullmatch(argv[i + 1])]
    if len(indices) != 1:
        return None
    session = argv[indices[0] + 1]
    if live_session(live) not in (None, session):
        raise RuntimeError("Codex reports a different session than the resume command")
    lines = screen.splitlines()
    prompts = [i for i, line in enumerate(lines) if line.lstrip().startswith("\u203a")]
    if not prompts:
        raise RuntimeError("Codex composer has a draft or is not ready")
    prompt_body = lines[prompts[-1]].lstrip()[1:]
    if prompt_body.strip() != "Ask Codex to do anything" and not TERMINAL_RESIDUE.fullmatch(prompt_body):
        raise RuntimeError("Codex composer has a draft or is not ready")
    footer = "\n".join(lines[prompts[-1] + 1:])
    if not re.search(r"(?:\bContext \d+% left\b|\u00b7)[^\n]*\b" + re.escape(session) + r"\b", footer, re.I):
        raise RuntimeError("Codex has not confirmed the resumed session in its footer")
    return session, process, argv


def prepare_unreported_codex(live, info, screen):
    evidence = codex_resume_evidence(live, info, screen)
    if evidence is None:
        return None
    session, process, argv = evidence
    database = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "state_5.sqlite"
    from contextlib import closing
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=0)) as connection:
        connection.row_factory = sqlite3.Row
        row = connection.execute(
            "select id,cwd,rollout_path,model,reasoning_effort,model_provider,approval_mode,sandbox_policy "
            "from threads where id=?", (session,)).fetchone()
    if not row or not Path(row["cwd"]).samefile(live["cwd"]):
        raise RuntimeError("Codex resumed history or its working directory is unresolved")
    state = session_state(row["rollout_path"])
    settings, context = state["settings"], state["context"]
    effective = {
        "model": settings.get("model") or context.get("model") or row["model"],
        "effort": settings.get("reasoning_effort") or context.get("effort") or row["reasoning_effort"],
        "provider": settings.get("model_provider_id") or row["model_provider"],
        "service_tier": settings.get("service_tier"),
        "approval_policy": settings.get("approval_policy") or row["approval_mode"],
        "permission_profile": settings.get("permission_profile") or {},
        "sandbox_policy": context.get("sandbox_policy") or json.loads(row["sandbox_policy"]),
    }
    # Without a new session hook, reject overrides that could make the most
    # recent recorded settings differ from the settings of this process.
    from restart_runtime import config_value
    for i, arg in enumerate(argv[1:], 1):
        if arg in ("-m", "--model") and argv[i + 1:i + 2] != [effective["model"]]:
            raise RuntimeError("Codex current model differs from the last recorded setting")
        if arg.startswith("--model=") and arg.partition("=")[2] != effective["model"]:
            raise RuntimeError("Codex current model differs from the last recorded setting")
        if arg in ("-p", "--profile", "-a", "--ask-for-approval", "-s", "--sandbox", "--full-auto") or arg.startswith(
                ("--profile=", "--ask-for-approval=", "--sandbox=", "--config=", "-c=")):
            raise RuntimeError("Codex current permissions are unresolved before a new turn")
    unrestricted = (effective["permission_profile"].get("type") == "disabled"
                    and effective["approval_policy"] == "never")
    if ("--dangerously-bypass-approvals-and-sandbox" in argv) != unrestricted:
        raise RuntimeError("Codex current permissions differ from the saved history")
    if not unrestricted or not re.search(r"^\s*permissions: YOLO mode\s*$", screen, re.M):
        raise RuntimeError("Codex current permissions are unresolved before a new turn")
    display = re.search(r"^\s*(.+?)\s+([a-z]+) \u00b7 [^\n]+ \u00b7 never \u00b7", screen, re.M | re.I)
    normal = lambda value: re.sub(r"[^a-z0-9]", "", (value or "").lower())
    if not display or normal(display[1]) != normal(effective["model"]) or display[2].lower() != effective["effort"]:
        raise RuntimeError("Codex current model or effort differs from the saved history")
    for key, name in (("model", "model"), ("model_reasoning_effort", "effort"),
                      ("model_provider", "provider"), ("service_tier", "service_tier")):
        override = config_value(argv, key)
        if override is not None and override != effective[name]:
            raise RuntimeError("Codex current " + name + " differs from the last recorded setting")
    if not all(effective[k] for k in ("model", "effort", "provider", "approval_policy", "permission_profile")):
        raise RuntimeError("Codex current model, effort, provider or permissions are unresolved")
    pane = {**live, "session_id": session, "thread": dict(row), "effective": effective,
            "process_info": info, "native": {**identity(process), "argv": argv},
            "unreported_codex_resume": True, "draft": ""}
    pane["resume_argv"] = resume_argv(pane)
    return pane


def verify_idle(pane):
    live = herdr("pane", "get", pane["pane_id"])["pane"]
    kind = pane.get("agent", "codex")
    if live["terminal_id"] != pane["terminal_id"]:
        raise RuntimeError("automatic parking target identity changed")
    if live.get("tokens", {}).get("child_running") or live.get("tokens", {}).get("bg_running") == "true":
        raise RuntimeError("background work still running")
    if pane.get("fresh"):
        sid = live_session(live)
        if (live["terminal_id"] != pane["terminal_id"] or live.get("agent") != kind
                or live.get("agent_status") not in ("unknown", "idle", "done")
                or live.get("tokens", {}).get("child_running") or not fresh_target(live, sid)
                or sid != pane.get("empty_reported_session")):
            raise RuntimeError(kind + " fresh launch changed or is not idle")
        info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
        screen = hidden_run([HERDR, "pane", "read", pane["pane_id"], "--source", "recent", "--lines", "60"])
        latest = prepare_fresh(live, sid, info, screen)
        if (latest["native"] != pane["native"] or latest["resume_argv"] != pane["resume_argv"]
                or info["shell_pid"] != pane["process_info"]["shell_pid"]):
            raise RuntimeError(kind + " fresh process or launch options changed")
        return live
    if kind in ADAPTERS:
        if (live_session(live) != pane.get("session_ref", pane["session_id"])
                or live["terminal_id"] != pane["terminal_id"]
                or live.get("agent") != kind
                or (live.get("agent_status") == "blocked" if kind == "agy" else
                    live.get("agent_status") not in ("idle", "done"))
                or kind == "agy" and (live.get("tokens", {}).get("agy_db_state") != "idle"
                                      or live.get("tokens", {}).get("child_running"))):
            raise RuntimeError(kind + " session changed or is not idle")
        screen = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                             "--source", "recent", "--lines", "60"])
        ADAPTERS[kind][1](pane, screen)
        return live
    recovering = False
    if pane.get("resumed_from_parking") and same_process(pane["native"]):
        info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
        recovering = (
            live["terminal_id"] == pane["terminal_id"]
            and live.get("agent") in (None, "codex")
            and live.get("agent_session", {}).get("value") in (None, pane["session_id"])
            and info["shell_pid"] == pane["process_info"]["shell_pid"]
            and (any(p["pid"] == pane["native"]["pid"] for p in info["foreground_processes"])
                 or all(p["pid"] == info["shell_pid"] for p in info["foreground_processes"]))
            and pane["session_id"] in psutil.Process(pane["native"]["pid"]).cmdline()
        )
    if pane.get("unreported_codex_resume"):
        info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
        screen = hidden_run([HERDR, "pane", "read", pane["pane_id"], "--source", "recent", "--lines", "60"])
        evidence = codex_resume_evidence(live, info, screen)
        if (live["terminal_id"] != pane["terminal_id"] or live.get("agent") != "codex"
                or live.get("tokens", {}).get("child_running")
                or live.get("agent_status") not in ("unknown", "idle", "done")
                or not evidence or evidence[0] != pane["session_id"]
                or not same_process(pane["native"]) or evidence[1].pid != pane["native"]["pid"]
                or info["shell_pid"] != pane["process_info"]["shell_pid"]):
            raise RuntimeError("Codex resumed process changed or is not idle")
    elif not recovering and live_session(live) != pane["session_id"]:
        raise RuntimeError("pane session changed")
    state = session_state(pane["thread"]["rollout_path"])
    if not recovering and not pane.get("unreported_codex_resume") and live.get("agent_status") not in ("idle", "done"):
        raise RuntimeError("agent is not idle")
    if (state["lifecycle"] or {}).get("type") not in ("task_complete", "turn_aborted", "task_aborted"):
        raise RuntimeError("last task is not complete")
    if state.get("pending_questions"):
        raise RuntimeError("Codex is waiting for user input")
    screen = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                         "--source", "recent", "--lines", "35"])
    lines = screen.splitlines()
    prompts = [i for i, line in enumerate(lines) if line.lstrip().startswith("\u203a")]
    if not prompts:
        raise RuntimeError("Codex composer is not on screen")
    index = prompts[-1]
    suffix = lines[max(0, index - 5):index]
    if any(re.match(r"^\s*[1-9]\d* background terminals? running\s+·\s+/ps\b", line, re.I) for line in suffix):
        raise RuntimeError("Codex background terminal still running")
    raw_draft = lines[index].lstrip()[1:]
    # A leading newline leaves a bare prompt with the draft on the next line.
    # Both the classic blank separator and the newer bordered composer are valid.
    if index + 1 < len(lines) and lines[index+1].strip() and not re.fullmatch(r"[─━]{8,}", lines[index+1].strip()):
        raise RuntimeError("wrapped Codex composer draft must be preserved before parking")
    draft = "" if (raw_draft.strip() == "Ask Codex to do anything"
                   or TERMINAL_RESIDUE.fullmatch(raw_draft)) else raw_draft.strip()
    if pane.get("draft") or draft:
        raise RuntimeError("composer draft must be preserved before parking")
    return live


def state_path(pane):
    return Path(os.environ.get("HERDR_PARKING_RUNTIME", ROOT / "runtime")) / "parked" / (pane["session_id"] + ".json")


def rebind_pane(pane):
    matches = [p for p in herdr("pane", "list")["panes"]
               if p["terminal_id"] == pane["terminal_id"]]
    if len(matches) != 1:
        raise RuntimeError("original terminal is missing or ambiguous")
    live = matches[0]
    info = herdr("pane", "process-info", "--pane", live["pane_id"])["process_info"]
    if info["shell_pid"] != pane["process_info"]["shell_pid"]:
        raise RuntimeError("original terminal shell changed")
    for key in ("pane_id", "tab_id", "workspace_id", "label"):
        pane[key] = live.get(key)
    return live


def rebind_after_restart(pane, waiter_pid=None):
    """Bind a saved pane to the shell Herdr recreated after a restart."""
    panes = herdr("pane", "list")["panes"]
    matches = [p for p in panes if p.get("terminal_id") == pane.get("terminal_id")]
    if not matches:
        matches = [p for p in panes if p.get("pane_id") == pane.get("pane_id")
                   and p.get("tab_id") == pane.get("tab_id")]
    if len(matches) != 1:
        raise RuntimeError("saved pane is missing or ambiguous")
    live = matches[0]
    info = herdr("pane", "process-info", "--pane", live["pane_id"])["process_info"]
    foreground = info.get("foreground_processes", [])
    shell_pid = info.get("shell_pid")
    if not shell_pid or not foreground:
        return None
    if waiter_pid is not None:
        parents = {p.pid for p in psutil.Process(waiter_pid).parents()}
        if shell_pid not in parents:
            raise RuntimeError("restored waiter is not owned by the current pane shell")
        allowed = parents | {waiter_pid}
    else:
        allowed = {shell_pid}
    if any(item.get("pid") not in allowed for item in foreground):
        return None
    parked_agent = "parked-" + pane.get("agent", "codex")
    allowed_agents = (None, parked_agent)
    if (waiter_pid is not None and live["terminal_id"] == pane["terminal_id"]
            and pane.get("native") and not same_process(pane["native"])):
        allowed_agents += (pane.get("agent", "codex"),)
    if live.get("agent") not in allowed_agents:
        return None
    session = (live.get("agent_session") or {}).get("value")
    if session not in (None, pane["session_id"], pane.get("session_ref"), pane.get("empty_reported_session")):
        raise RuntimeError("restored pane belongs to another conversation")
    if live["terminal_id"] != pane["terminal_id"]:
        if os.path.normcase(os.path.normpath(live["cwd"])) != os.path.normcase(
                os.path.normpath(pane["cwd"])):
            raise RuntimeError("saved pane working directory changed")
    # Labels may have been edited after parking; preserve the live saved layout.
    pane["label"] = live.get("label")
    pane.update({
        "pane_id": live.get("pane_id"),
        "tab_id": live.get("tab_id"),
        "workspace_id": live.get("workspace_id"),
        "terminal_id": live.get("terminal_id"),
        "process_info": info,
    })
    return live


def restore_startup(path):
    with state_lock(path, "transition") as acquired:
        if not acquired:
            return {"restored": False, "reason": "restore-in-progress"}
        return restore_startup_locked(path)


def empty_shell(screen):
    lines = [line.rstrip() for line in screen.splitlines() if line.strip()]
    return bool(lines and re.fullmatch(r"PS [^>]+>\s*", lines[-1]))


# PowerShell can consume ESC and leave decimal mouse reports in its input line.
# Match only a whole buffer with repeated reports; never remove mixed user text.
_SHELL_MOUSE_REPORTS = re.compile(r"(?:\[<?[0-9]{1,12};[0-9]{1,5}(?:;[0-9]{1,5})?[Mm]){2,}")


def shell_mouse_input(screen):
    lines = [line.rstrip() for line in screen.splitlines() if line.strip()]
    match = re.fullmatch(r"PS [^>]+> (.+)", lines[-1]) if lines else None
    if match and _SHELL_MOUSE_REPORTS.fullmatch(match[1]):
        return match[1]
    return None


def interrupted_waiter_input(screen, pane, path):
    """Recognize only a PSReadLine-crashed prefix of this journal's startup."""
    lines = [line.rstrip() for line in screen.splitlines() if line.strip()]
    if not lines:
        return None
    match = re.fullmatch(r"PS .+> (.+)", lines[-1])
    if not match:
        return None
    draft = match[1]
    legacy = ("python " + ps_quote(str(ROOT / "parking.py"))
              + " wait --state " + ps_quote(str(path)))
    if (len(draft) >= 4 and any(command.startswith(draft)
                               for command in (legacy, waiter_command(path)))
            and "Microsoft.PowerShell.PSConsoleReadLine" in screen
            and "RuntimeError: waiter is not owned by the original terminal shell" in screen
            and legacy in screen and pane["session_id"] in screen):
        return draft
    return None


_CONSOLE_ESCAPE_RESIDUE = re.compile(
    r"(?:\[(?:[IO]|(?:\d+;)+\d+t|<[\d;]+[Mm])?|(?:\d+;)+\d+t|\^\[\[(?:[IO]|(?:\d+;)+\d+t|<[\d;]+[Mm]))+"
)


def empty_console_prompt(pane):
    """Check the owning ConPTY instead of relying on stale Herdr rendering."""
    with CONSOLE_LOCK:
        return read_console_prompt(pane)


def cleared_prompt_tail(line, cursor, agent):
    tail = line[cursor:].strip()
    return not tail or (agent in ("claude", "agy", "codex") and re.fullmatch(r"\u2500{12,}", tail) is not None)


def console_prompt_is_empty(line, cursor, agent):
    if not re.fullmatch(r"PS [^>]+> ", line[:cursor]):
        return False
    return cleared_prompt_tail(line, cursor, agent)


def console_prompt_is_residue(line, cursor, agent):
    """Recognize leaked escape/focus/resize fragments (e.g. stray `[`) on a fresh shell prompt."""
    match = re.fullmatch(r"PS [^>]+> (.+)", line[:cursor])
    if not match or not _CONSOLE_ESCAPE_RESIDUE.fullmatch(match[1]):
        return False
    return cleared_prompt_tail(line, cursor, agent)


def read_console_prompt_line(pane):
    from ctypes import wintypes as w

    class Coord(ctypes.Structure):
        _fields_ = [("x", w.SHORT), ("y", w.SHORT)]

    class Rect(ctypes.Structure):
        _fields_ = [(name, w.SHORT) for name in ("left", "top", "right", "bottom")]

    class Info(ctypes.Structure):
        _fields_ = [("size", Coord), ("cursor", Coord), ("attributes", w.WORD),
                    ("window", Rect), ("maximum", Coord)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [
        w.LPCWSTR, w.DWORD, w.DWORD, ctypes.c_void_p, w.DWORD, w.DWORD, w.HANDLE]
    kernel.CreateFileW.restype = w.HANDLE
    kernel.GetConsoleScreenBufferInfo.argtypes = [w.HANDLE, ctypes.POINTER(Info)]
    kernel.ReadConsoleOutputCharacterW.argtypes = [
        w.HANDLE, w.LPWSTR, w.DWORD, Coord, ctypes.POINTER(w.DWORD)]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    kernel.FreeConsole()
    if not kernel.AttachConsole(pane["process_info"]["shell_pid"]):
        raise ctypes.WinError(ctypes.get_last_error())
    handle = kernel.CreateFileW("CONOUT$", 0x80000000, 3, None, 3, 0, None)
    try:
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        info = Info()
        if not kernel.GetConsoleScreenBufferInfo(handle, ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        text = ctypes.create_unicode_buffer(info.size.x + 1)
        read = w.DWORD()
        if not kernel.ReadConsoleOutputCharacterW(
                handle, text, info.size.x, Coord(0, info.cursor.y), ctypes.byref(read)):
            raise ctypes.WinError(ctypes.get_last_error())
        return text.value, info.cursor.x
    finally:
        kernel.CloseHandle(handle)
        kernel.FreeConsole()


def read_console_prompt(pane):
    line, cursor = read_console_prompt_line(pane)
    return console_prompt_is_empty(line, cursor, pane.get("agent"))


def console_prompt_has_residue(pane):
    with CONSOLE_LOCK:
        try:
            line, cursor = read_console_prompt_line(pane)
        except OSError:
            return False
    return console_prompt_is_residue(line, cursor, pane.get("agent"))


def prepare_waiter_shell(pane, path, record, wait_seconds=0.0, clear_terminal_residue=False):
    # Turn off terminal reports before sending PowerShell any command.
    reset_shell_console(pane)
    deadline = time.monotonic() + max(0.0, wait_seconds)
    while True:
        history = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                              "--source", "recent-unwrapped", "--lines", "100"])
        if empty_shell(history):
            return None
        fragment = shell_mouse_input(history)
        legacy = None if fragment else interrupted_waiter_input(history, pane, path)
        if not (fragment or legacy):
            if empty_console_prompt(pane):
                return None
            if clear_terminal_residue and console_prompt_has_residue(pane):
                fragment = "console-terminal-residue"
            elif time.monotonic() < deadline:
                time.sleep(0.25)
                continue
            else:
                return "shell-has-input" if history.strip() else "shell-not-ready"
        if legacy:
            record["interrupted_startup"] = {"input": legacy, "screen": history, "at": now()}
            save_json(path, record)
        herdr("pane", "send-keys", pane["pane_id"], "ctrl+c" if legacy else "esc")
        time.sleep(0.3)
        fresh = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                            "--source", "recent-unwrapped", "--lines", "100"])
        if empty_shell(fresh) or empty_console_prompt(pane):
            return None
        return "shell-not-ready"


def restore_startup_locked(path, clear_terminal_residue=False):
    """Recreate the parked waiter after Herdr recreated its terminal shells."""
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("status") not in ("parked", "starting", "stopping", "failed"):
        return {"restored": False, "reason": "not-parked", "status": record.get("status")}
    if record.get("resumed") and same_process(record["resumed"]):
        return {"restored": False, "reason": "live-session"}
    waiter = record.get("waiter")
    if record.get("status") == "parked" and waiter and same_process(waiter):
        try:
            audit_one(record)
            return {"restored": False, "reason": "already-parked",
                    "pane": record["pane"]["pane_id"]}
        except RuntimeError:
            return {"restored": False, "reason": "live-waiter-needs-inspection",
                    "pane": record["pane"]["pane_id"]}
    if (waiter and same_process(waiter)) or any(same_process(p) for p in record.get("family", [])):
        return {"restored": False, "reason": "pane-not-empty", "pane": record["pane"]["pane_id"]}
    pane = record["pane"]
    if not any(p["pane_id"] == pane["pane_id"] or p["terminal_id"] == pane["terminal_id"]
               for p in herdr("pane", "list")["panes"]):
        return {"restored": False, "reason": "pane-closed", "pane": pane["pane_id"]}
    live = rebind_after_restart(pane)
    if live is None:
        return {"restored": False, "reason": "pane-not-empty", "pane": pane["pane_id"]}
    if not rollout_exists(pane):
        raise RuntimeError("saved conversation history is missing")
    reason = prepare_waiter_shell(pane, path, record, clear_terminal_residue=clear_terminal_residue)
    if reason:
        return {"restored": False, "reason": reason, "pane": pane["pane_id"]}
    record.update(status="starting", pane=pane)
    record.pop("error", None)
    save_json(path, record)
    herdr("pane", "run", pane["pane_id"], waiter_command(path))
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        current = json.loads(path.read_text(encoding="utf-8"))
        if current.get("status") == "parked" and current.get("waiter") and same_process(current["waiter"]):
            audit_one(current)
            return {"restored": True, "pane": pane["pane_id"],
                    "waiter": current["waiter"]["pid"]}
        if current.get("status") == "failed":
            raise RuntimeError(current.get("error", "waiter startup failed"))
        time.sleep(0.2)
    raise RuntimeError("startup waiter did not acknowledge")


def restore_all(directory):
    # One inventory per batch; ended journals never launch a CLI or a waiter.
    panes = herdr("pane", "list")["panes"]
    pane_ids = {pane["pane_id"] for pane in panes}
    terminals = {pane["terminal_id"] for pane in panes}
    def restore(path):
        try:
            record = load_json(path)
            if record.get("status") not in ("parked", "starting", "stopping", "failed"):
                return {"state": str(path), "restored": False, "reason": "not-parked"}
            pane = record["pane"]
            if pane["pane_id"] not in pane_ids and pane["terminal_id"] not in terminals:
                return {"state": str(path), "restored": False, "reason": "pane-closed"}
            return {"state": str(path), **restore_startup(path)}
        except Exception as error:
            return {"state": str(path), "error": str(error)}
    with ThreadPoolExecutor(max_workers=4) as workers:
        return list(workers.map(restore, sorted(directory.glob("*.json"))))


def prepare(output, panes):
    if os.environ.get("HERDR_ENV") != "1":
        raise RuntimeError("not inside Herdr")
    data = snapshot(os.environ["HERDR_PANE_ID"], target_panes=panes)
    for pane in data["panes"]:
        verify_idle(pane)
        pane["resume_argv"] = resume_argv(pane)
        pane["family"], pane["protected_children"] = safe_family(pane["native"])
        pane["parking_path"] = str(state_path(pane))
    data["untouched_agents"] = [
        identity(process) for process in psutil.process_iter(["name"])
        if (process.info["name"] or "").lower() in ("codex.exe", "omp.exe")
        and process.pid not in {pane["native"]["pid"] for pane in data["panes"]}
    ]
    save_json(output, data)
    print(json.dumps({
        "manifest": str(output),
        "panes": [{
            "pane": pane["pane_id"], "session": pane["session_id"],
            "draft": bool(pane.get("draft")), "processes": len(pane["family"]),
            "memory_mb": round(sum(p["memory_bytes"] for p in pane["family"]) / 1048576),
            "protected_children": pane["protected_children"],
        } for pane in data["panes"]],
    }), flush=True)


def metadata(pane, parked):
    sequence = str(int(time.time() * 1000))
    args = [
        "pane", "report-metadata", pane["pane_id"], "--source", SOURCE,
        "--agent", "parked-" + pane.get("agent", "codex"),
        "--title", pane.get("title") or pane["terminal_title_stripped"],
        "--seq", sequence,
    ]
    if pane.get("agent", "codex") == "codex":
        args += ["--token", "codex_restart_title=" + (
            pane.get("label") or pane.get("title") or pane["terminal_title_stripped"])]
    if parked:
        args += ["--display-agent", pane.get("agent", "codex") + " (\u4f11\u7720)",
                 "--state-label", "idle=\u4f11\u7720",
                 "--token", "session_parked=true",
                 "--token", "parked_session_id=" + pane["session_id"]]
    else:
        args += ["--clear-display-agent", "--clear-state-labels",
                 "--clear-token", "session_parked",
                 "--clear-token", "parked_session_id"]
    herdr(*args)


def waiter_command(path):
    return "& " + " ".join(ps_quote(arg) for arg in [
        sys.executable, str(ROOT / "parking.py"), "wait", "--state", str(path.resolve()),
    ])


def restore_agent_metadata(pane):
    if pane.get("agent", "codex") == "codex":
        restore_metadata(pane)
        return
    title_args = ["--title", pane["title"]] if pane.get("title") else ["--clear-title"]
    herdr("pane", "report-metadata", pane["pane_id"], "--source", SOURCE,
          "--agent", pane["agent"], *title_args, "--seq", str(int(time.time() * 1000)))


def reset_shell_console(pane):
    """Reset only the original ConPTY console after a forcibly exited TUI."""
    with CONSOLE_LOCK:
        reset_console_modes(pane)
    time.sleep(0.2)


def reset_console_modes(pane):
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.AttachConsole.argtypes = [wintypes.DWORD]
    kernel.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.GetConsoleMode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WriteConsoleW.argtypes = [
        wintypes.HANDLE, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.FreeConsole()
    if not kernel.AttachConsole(pane["process_info"]["shell_pid"]):
        raise ctypes.WinError(ctypes.get_last_error())
    handle = kernel.CreateFileW("CONOUT$", 0xC0000000, 3, None, 3, 0, None)
    try:
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        mode = wintypes.DWORD()
        if not kernel.GetConsoleMode(handle, ctypes.byref(mode)):
            raise ctypes.WinError(ctypes.get_last_error())
        if not kernel.SetConsoleMode(handle, mode.value | 4):
            raise ctypes.WinError(ctypes.get_last_error())
        text = ("\x1b[?1004l\x1b[?2048l\x1b[?2004l\x1b[>4;0m\x1b[<u\x1b[?9001l"
                + MOUSE_MODE_OFF + "\x1b[?25h")
        written = wintypes.DWORD()
        if not kernel.WriteConsoleW(handle, text, len(text), ctypes.byref(written), None):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        if handle != ctypes.c_void_p(-1).value:
            kernel.CloseHandle(handle)
        kernel.FreeConsole()


def repair_start(path):
    with state_lock(path, "transition") as acquired:
        if not acquired:
            raise RuntimeError("parking transition already in progress")
        record = load_json(path)
        if record.get("status") not in ("starting", "failed"):
            raise RuntimeError("repair requires a failed waiter startup")
        result = restore_startup_locked(path, clear_terminal_residue=True)
        if not result["restored"]:
            raise RuntimeError("waiter repair could not proceed: " + result["reason"])
        print(json.dumps(result), flush=True)


def recovery_command(pane):
    return "& " + " ".join(ps_quote(arg) for arg in pane["resume_argv"])


# Terminal reports (focus, resize, mouse) must never reach the resumed session as a
# typed prompt. 2026-11-12: a woken Claude pane received "^[[<35;1;33M^[[<35;2;33M..."
# because the previous TUI left mouse tracking on while the waiter waited for Enter.
_WAITER_REPORT = re.compile(
    r"(?:\x1b|\^\[)\[M[\s\S]{3}"        # X10 mouse: ESC [ M Cb Cx Cy
    r"|(?:\x1b|\^\[)\[[0-?]*[ -/]*[@-~]"  # any CSI report, incl. SGR mouse <35;1;33M
    r"|(?:\x1b|\^\[)O[@-~]"               # SS3 keys
    r"|\x1b")


def clean_waiter_input(text):
    if _SHELL_MOUSE_REPORTS.fullmatch(text):
        return ""
    return _WAITER_REPORT.sub("", text)


def refresh_waiter(path):
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("status") != "parked":
        raise RuntimeError("only a parked waiter can be refreshed")
    audit_one(record)
    pane = record["pane"]
    screen = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                         "--source", "visible", "--lines", "1000"])
    lines = screen.rstrip().splitlines()
    if not lines or clean_waiter_input(lines[-1]).rstrip() != ">":
        raise RuntimeError("waiter has input or no identifiable empty prompt")
    process = psutil.Process(record["waiter"]["pid"])
    argv = process.cmdline()
    if (len(argv) != 5 or Path(argv[1]).resolve() != Path(__file__).resolve()
            or argv[2:4] != ["wait", "--state"]
            or Path(argv[4]).resolve() != path.resolve()):
        raise RuntimeError("waiter command identity changed")
    current = json.loads(path.read_text(encoding="utf-8"))
    if current.get("status") != "parked" or current["waiter"] != record["waiter"]:
        raise RuntimeError("waiter started waking during refresh")
    process.terminate()
    process.wait(5)
    record["status"] = "stopping"
    save_json(path, record)
    park_one(pane)


def prepare_auto(pane_id, live, session_id):
    """Build a restartable journal without changing any process."""
    is_fresh_target = fresh_target(live, session_id)
    if is_fresh_target or live.get("agent") == "codex" and live.get("agent_status") == "unknown":
        info = herdr("pane", "process-info", "--pane", pane_id)["process_info"]
        screen = hidden_run([HERDR, "pane", "read", pane_id, "--source", "recent", "--lines", "60"])
        pane = prepare_unreported_codex(live, info, screen) if live.get("agent") == "codex" else None
        if pane is None and is_fresh_target:
            pane = prepare_fresh(live, session_id, info, screen)
        if pane is None:
            raise RuntimeError("Codex session has not reported that it is idle")
    elif live.get("agent") == "codex":
        data = snapshot(os.environ.get("HERDR_PANE_ID", ""), target_panes=[pane_id])
        pane = data["panes"][0]
        pane["resume_argv"] = resume_argv(pane)
    elif live.get("agent") in ADAPTERS:
        info = herdr("pane", "process-info", "--pane", pane_id)["process_info"]
        if live["agent"] == "omp":
            live = {**live, "_screen": hidden_run([
                HERDR, "pane", "read", pane_id, "--source", "recent", "--lines", "60"])}
        pane = ADAPTERS[live["agent"]][0](live, session_id, info, identity)
    else:
        raise RuntimeError("no lossless restart adapter for this Agent")
    verify_idle(pane)
    return pane


def auto_park(pane_id, terminal_id, session_id, mode="auto", anywhere=False):
    from process_freeze import freeze_pane
    live = herdr("pane", "get", pane_id)["pane"]
    if (live["terminal_id"] != terminal_id
            or live_session(live) != session_id):
        raise RuntimeError("automatic parking target identity changed")
    if mode == "freeze":
        print(json.dumps(freeze_pane(pane_id, terminal_id, session_id,
                                    "preserve-live-Agent-state")), flush=True)
        return
    # Failed preflight must leave the composer usable, not freeze its input.
    pane = prepare_auto(pane_id, live, session_id)
    # 2026-12-05：母会话退出时子会话跟着休眠，子会话在保留线下面也照做。
    pane["require_above_retention"] = not anywhere
    journal = state_path(pane)
    journal.parent.mkdir(parents=True, exist_ok=True)
    pane["parking_path"] = str(journal)
    with state_lock(journal, "transition") as acquired:
        if not acquired:
            raise RuntimeError("This conversation already has a parking transition")
        park_one(pane)


def verify_retained(pane):
    if not pane.get("require_above_retention"):
        return
    snap = herdr("api", "snapshot")["snapshot"]
    live = next((p for p in snap["panes"] if p["terminal_id"] == pane["terminal_id"]), None)
    if not live:
        raise RuntimeError("automatic parking terminal disappeared")
    tabs = [t for t in snap["tabs"] if t["workspace_id"] == live["workspace_id"]]
    markers = [p for p in snap["panes"] if p["workspace_id"] == live["workspace_id"]
               and p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"]
    order = [t["tab_id"] for t in tabs]
    if len(markers) != 1 or order.index(live["tab_id"]) >= order.index(markers[0]["tab_id"]):
        raise RuntimeError("automatic parking cancelled: not above retention separator")


def claude_draft(screen):
    from agent_adapters import claude_composer
    return claude_composer(screen)[0]


def verify_force_claude(pane):
    live = herdr("pane", "get", pane["pane_id"])["pane"]
    if (live["terminal_id"] != pane["terminal_id"] or live.get("agent") != "claude"
            or (live.get("agent_session") or {}).get("value") != pane["session_id"]
            or live.get("agent_status") not in ("idle", "done")
            or not same_process(pane["native"])):
        raise RuntimeError("force parking target identity or idle state changed")
    info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
    if (info["shell_pid"] != pane["process_info"]["shell_pid"]
            or [p["pid"] for p in info["foreground_processes"]] != [pane["native"]["pid"]]):
        raise RuntimeError("force parking process ownership changed")
    from agent_adapters import claude_state
    state = claude_state(pane["thread"]["rollout_path"], pane["session_id"])
    if not state["complete"] or any(state[k] != v for k, v in pane["effective"].items()):
        raise RuntimeError("Claude task or settings changed")
    screen = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                         "--source", "recent", "--lines", "100"])
    if claude_draft(screen) != pane["saved_draft"]:
        raise RuntimeError("Claude draft changed before parking")
    if pane.get("require_above_retention"):
        if hung_claude_shells(pane["native"]["pid"], samples=1) is not True:
            raise RuntimeError("Claude background shell state changed")
        verify_no_running_children(pane)


def force_park_claude(pane_id, terminal_id, session_id, native_pid, *, automatic=False):
    live = herdr("pane", "get", pane_id)["pane"]
    if (live["terminal_id"] != terminal_id or live.get("agent") != "claude"
            or (live.get("agent_session") or {}).get("value") != session_id):
        raise RuntimeError("force parking target identity changed")
    info = herdr("pane", "process-info", "--pane", pane_id)["process_info"]
    from agent_adapters import prepare_claude
    pane = prepare_claude(live, session_id, info, identity, allow_background=True)
    if pane["native"]["pid"] != native_pid:
        raise RuntimeError("force parking native PID changed")
    screen = hidden_run([HERDR, "pane", "read", pane_id,
                         "--source", "recent", "--lines", "100"])
    pane["saved_draft"] = claude_draft(screen)
    if automatic:
        if not TERMINAL_RESIDUE.fullmatch(pane["saved_draft"]):
            raise RuntimeError("Claude composer has a draft")
        pane["require_above_retention"] = True
    journal = state_path(pane)
    journal.parent.mkdir(parents=True, exist_ok=True)
    pane["parking_path"] = str(journal)
    with state_lock(journal, "transition") as acquired:
        if not acquired:
            raise RuntimeError("This conversation already has a parking transition")
        park_one(pane, force=True)


def verify_no_running_children(pane):
    snapshot = herdr("api", "snapshot")["snapshot"]
    parents = {pane["session_id"], pane["terminal_id"]}
    for other in snapshot["panes"]:
        if other.get("tokens", {}).get("spawned_by") in parents and (
                other.get("agent_status") == "working" or other.get("tokens", {}).get("child_running")
                or other.get("tokens", {}).get("agy_db_state") == "working"):
            raise RuntimeError("child session still running")


HUNG_SHELL_MIN_AGE = 30 * 60  # seconds


def hung_claude_shells(native_pid, samples=3, gap=1.0, now=None):
    """True only when every Bash-tool shell under this Claude process is an empty husk.

    2026-11-30: a backgrounded poll loop (max ~10 min of work) sat for 13 hours as a bare
    bash.exe with no curl/python/sleep left under it. Claude kept reporting a running
    shell, so the dragged session never parked. A shell counts as hung only if it is at
    least 30 minutes old and, in each of several samples, has no descendant besides
    conhost/bash. Anything still doing work (curl, sleep, powershell...) keeps blocking.
    """
    claude = psutil.Process(native_pid)
    shells = [p for p in claude.children()
              if p.name().lower() == "bash.exe" and "shell-snapshots" in " ".join(p.cmdline())]
    if not shells:
        return None  # nothing in the background any more: an ordinary park applies
    current = now if now is not None else time.time()
    if any(current - shell.create_time() < HUNG_SHELL_MIN_AGE for shell in shells):
        return False
    for index in range(samples):
        for shell in shells:
            workers = [p for p in shell.children(recursive=True)
                       if p.name().lower() not in ("conhost.exe", "bash.exe")]
            if workers:
                return False
        if index + 1 < samples:
            time.sleep(gap)
    return True


def clear_bg_registry(pane_id, session_id):
    """The parked shells are gone; drop their registrations so the resumed session is not 'busy'."""
    path = Path(os.environ.get("HERDR_BG_TASKS_DIR", Path.home() / ".claude" / "herdr-bg")) / (pane_id.replace(":", "_") + ".json")
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return
    if record.get("session_id") != session_id or record.get("pane_id") != pane_id:
        return
    record["tasks"] = []
    path.write_text(json.dumps(record), encoding="utf-8")


def auto_park_hung(pane_id, terminal_id, session_id):
    info = herdr("pane", "process-info", "--pane", pane_id)["process_info"]
    natives = [p for p in info.get("foreground_processes") or []
               if p.get("name", "").lower() == "claude.exe"]
    if len(natives) != 1:
        raise RuntimeError("claude native process is ambiguous")
    native_pid = natives[0]["pid"]
    hung = hung_claude_shells(native_pid)
    if hung is None:
        return auto_park(pane_id, terminal_id, session_id)
    if not hung:
        raise RuntimeError("Claude has background shells still running")
    force_park_claude(pane_id, terminal_id, session_id, native_pid, automatic=True)
    clear_bg_registry(pane_id, session_id)


def park_one(pane, force=False):
    verify = verify_force_claude if force else verify_idle
    path = Path(pane["parking_path"])
    record = None
    if path.exists():
        previous = json.loads(path.read_text(encoding="utf-8"))
        if previous.get("status") == "awake" and same_process(previous["resumed"]):
            process = psutil.Process(previous["resumed"]["pid"])
            pane["native"] = {**identity(process), "argv": process.cmdline()}
            pane["resumed_from_parking"] = True
            verify(pane)
            # The old waiting wrapper must exit before it can overwrite the new journal.
            wrapper = previous["waiter"]
            if previous.get("waiter_protocol") != 2 and same_process(wrapper):
                process = psutil.Process(wrapper["pid"])
                argv = process.cmdline()
                if (len(argv) != 5 or Path(argv[1]).resolve() != Path(__file__).resolve()
                        or argv[2:4] != ["wait", "--state"]
                        or Path(argv[4]).resolve() != path.resolve()):
                    raise RuntimeError("resumed waiting wrapper identity changed")
                process.terminate()
                process.wait(5)
        if previous.get("status") == "parked" and same_process(previous["waiter"]):
            try:
                audit_one(previous)
                return previous
            except RuntimeError:
                process = psutil.Process(previous["waiter"]["pid"])
                argv = process.cmdline()
                if (len(argv) != 5 or Path(argv[1]).resolve() != Path(__file__).resolve()
                        or argv[2:4] != ["wait", "--state"]
                        or Path(argv[4]).resolve() != path.resolve()):
                    raise RuntimeError("parking waiter identity is ambiguous")
                process.terminate()
                process.wait(5)
                previous["status"] = "stopping"
                save_json(path, previous)
        if previous.get("status") in ("stopping", "failed"):
            live = herdr("pane", "get", pane["pane_id"])["pane"]
            saved_identity = live.get("agent_session", {}).get("value")
            if (live["terminal_id"] == pane["terminal_id"]
                    and saved_identity in (None, pane["session_id"])
                    and not same_process(pane["native"])
                    and not any(same_process(p) for p in previous["family"])):
                record = previous
    if record is None:
        verify(pane)
        # Rebuild the tree at the last safe point; never stop a stale PID.
        family, protected = safe_family(pane["native"])
        verify_retained(pane)
        record = {
            "pane": pane, "status": "stopping", "saved_at": now(),
            "family": family, "protected_children": protected, "forced": force,
        }
        save_json(path, record)
        stopped = []
        for target in family:
            if same_process(target):
                process = psutil.Process(target["pid"])
                process.terminate()
                stopped.append(process)
        _, remaining = psutil.wait_procs(stopped, timeout=8)
        if remaining:
            raise RuntimeError("selected processes did not exit: " +
                               ", ".join(str(p.pid) for p in remaining))
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        info = herdr("pane", "process-info", "--pane", pane["pane_id"])["process_info"]
        if (info["shell_pid"] == pane["process_info"]["shell_pid"]
                and all(p["pid"] == info["shell_pid"] for p in info["foreground_processes"])):
            break
        time.sleep(0.2)
    else:
        raise RuntimeError("agent launcher did not return to its original shell")
    record.update(status="starting")
    record.pop("error", None)
    save_json(path, record)
    reason = prepare_waiter_shell(pane, path, record, wait_seconds=4.0, clear_terminal_residue=True)
    if reason:
        raise RuntimeError("parking waiter shell is unavailable: " + reason)
    herdr("pane", "run", pane["pane_id"], waiter_command(path))
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        record = load_json(path)
        if record.get("status") == "parked" and same_process(record["waiter"]):
            audit_one(record)
            print(json.dumps({
                "parked": pane["pane_id"], "stopped": len(record["family"]),
                "waiter": record["waiter"]["pid"],
            }), flush=True)
            return record
        if record.get("status") == "failed":
            raise RuntimeError(record["error"])
        time.sleep(0.2)
    raise RuntimeError("parking waiter did not acknowledge startup")


def audit_one(record):
    pane = record["pane"]
    live = herdr("pane", "get", pane["pane_id"])["pane"]
    checks = {
        "same_pane": live["pane_id"] == pane["pane_id"],
        "same_terminal": live["terminal_id"] == pane["terminal_id"],
        "same_tab": live["tab_id"] == pane["tab_id"],
        "saved_session": (
            live.get("tokens", {}).get("parked_session_id") == pane["session_id"]
            and (pane.get("fresh") or pane["session_id"] in pane["resume_argv"]
                 or "--resume=" + pane.get("session_ref", "") in pane["resume_argv"])),
        "same_label": live.get("label") == pane.get("label"),
        "same_title": live.get("title") == (pane.get("title") or pane["terminal_title_stripped"]),
        "parked_marker": live.get("tokens", {}).get("session_parked") == "true",
        "waiter_alive": same_process(record["waiter"]),
        "original_processes_gone": not any(same_process(p) for p in record["family"]),
        "history_exists": rollout_exists(pane),
    }
    if not all(checks.values()):
        raise RuntimeError("parking audit failed: " + json.dumps(checks))
    return checks


def console_line_mode():
    if os.name == "nt":
        kernel = ctypes.windll.kernel32
        kernel.GetStdHandle.restype = ctypes.c_void_p
        handle = kernel.GetStdHandle(-10)
        mode = ctypes.c_uint()
        if kernel.GetConsoleMode(handle, ctypes.byref(mode)):
            kernel.SetConsoleMode(handle, mode.value | 0x1 | 0x2 | 0x4)
    # Also stop mouse reporting a TUI may have left on (1000/1002/1003 + 1005/1006/1015).
    sys.stdout.write("\x1b[?1004l\x1b[?2048l\x1b[?2004l\x1b[=0u\x1b[>4;0m\x1b[?9001l"
                     + MOUSE_MODE_OFF + "\x1b[?25h")
    sys.stdout.flush()


def run_waiter(path):
    with state_lock(path, "waiter") as acquired:
        if not acquired:
            return
        run_owned_waiter(path)


def run_owned_waiter(path):
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("status") not in ("parked", "starting", "stopping", "failed"):
        return
    pane = record["pane"]
    old_waiter = record.get("waiter")
    if old_waiter and old_waiter["pid"] != os.getpid() and same_process(old_waiter):
        raise RuntimeError("another parking waiter still owns this conversation")
    if record.get("resumed") and same_process(record["resumed"]):
        raise RuntimeError("saved conversation is already running")
    if rebind_after_restart(pane, os.getpid()) is None:
        raise RuntimeError("waiter target is occupied by another process")
    if not rollout_exists(pane):
        raise RuntimeError("saved conversation history is missing")
    record.update(status="starting", waiter=identity(psutil.Process()))
    record.pop("error", None)
    save_json(path, record)
    console_line_mode()
    parked_agent = "parked-" + pane.get("agent", "codex")
    # Herdr's persisted resume API permits a command name, not an executable path.
    resume_command = [
        Path(sys.executable).name, str(ROOT / "parking.py"), "wait", "--state", str(path),
    ]
    herdr(
        "pane", "report-agent", pane["pane_id"], "--source", SOURCE,
        "--agent", parked_agent, "--state", "idle",
        "--agent-session-id", pane["session_id"],
        "--seq", str(int(time.time() * 1000)),
    )
    herdr(
        "pane", "report-agent-session", pane["pane_id"], "--source", SOURCE,
        "--agent", parked_agent, "--agent-session-id", pane["session_id"],
        "--seq", str(int(time.time() * 1000)), "--", *resume_command,
    )
    herdr(
        "pane", "report-agent", pane["pane_id"], "--source", SOURCE,
        "--agent", parked_agent, "--state", "idle",
        "--agent-session-id", pane["session_id"],
        "--seq", str(int(time.time() * 1000)),
    )
    metadata(pane, True)
    command = recovery_command(pane)
    record.update(status="parked", waiter=identity(psutil.Process()),
                  waiter_protocol=2, prompt_version=4, recovery_command=command, parked_at=now())
    save_json(path, record)
    sys.stdout.write("\x1b[2J\x1b[H")
    sys.stdout.flush()
    print("\n" + (pane.get("title") or pane["terminal_title_stripped"]))
    print("\u4f1a\u8bdd\u5df2\u4f11\u7720\n", flush=True)
    print("\u6062\u590d\u6b64\u4f1a\u8bdd\uff08PowerShell\uff09\uff1a")
    print(command + "\n")
    print("\u6309 Enter \u76f4\u63a5\u6062\u590d\u539f\u4f1a\u8bdd\u3002\n", flush=True)
    while True:
        try:
            prompt = clean_waiter_input(input("> "))
        except EOFError:
            return
        if prompt.strip() in ("/wake", command):
            prompt = ""
        try:
            from wake_launch import wake_argv
            if prompt and pane.get("agent") == "agy":
                argv = wake_argv(pane) + ["--prompt-interactive", prompt]
            else:
                argv = wake_argv(pane) + (["--", prompt] if prompt else [])
            break
        except Exception as error:
            print("\u6682\u672a\u5524\u9192: " + str(error), flush=True)
    rebind_pane(pane)
    record.update(status="waking", waking_at=now(), prompt_submitted=bool(prompt))
    save_json(path, record)
    metadata(pane, False)
    # Release the parking authority before the real Codex lifecycle takes over.
    herdr(
        "pane", "release-agent", pane["pane_id"], "--source", SOURCE, "--agent", parked_agent,
        "--seq", str(int(time.time() * 1000)),
    )
    # The interactive child inherits this existing Herdr console, never a new window.
    child = subprocess.Popen(argv, cwd=pane["cwd"], env={
        **os.environ, "HERDR_PANE_ID": pane["pane_id"],
    })
    record.update(status="awake", resumed=identity(psutil.Process(child.pid)),
                  wake_argv=argv, resumed_at=now())
    save_json(path, record)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and child.poll() is None:
        live = herdr("pane", "get", pane["pane_id"])["pane"]
        agent = pane.get("agent", "codex")
        if live.get("agent") == agent:
            reported = live_session(live)
            expected_session = pane.get("session_ref", pane["session_id"])
            if pane.get("fresh"):
                restore_agent_metadata(pane)
                break
            if reported not in (None, expected_session):
                raise RuntimeError("resumed pane reported a different session")
            if reported is None and agent == "agy":
                time.sleep(0.2)
                continue
            if reported is None:
                herdr(
                    "pane", "report-agent-session", pane["pane_id"],
                    "--source", "herdr:" + agent, "--agent", agent,
                    "--agent-session-path" if agent == "omp" else "--agent-session-id",
                    expected_session,
                    "--session-start-source", "resume",
                    "--seq", str(int(time.time() * 1000)),
                )
            restore_agent_metadata(pane)
            if pane.get("saved_draft"):
                restore_saved_draft(pane, child, record, path)
            break
        time.sleep(0.2)
    child.wait()
    current = json.loads(path.read_text(encoding="utf-8"))
    if (current.get("status") == "awake"
            and current.get("resumed", {}).get("pid") == child.pid
            and current.get("waiter", {}).get("pid") == os.getpid()):
        current.update(status="exited", exited_at=now(), exit_code=child.returncode)
        save_json(path, current)


def restore_saved_draft(pane, child, record, path):
    from agent_adapters import empty_claude_composer
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and child.poll() is None:
        live = rebind_pane(pane)
        if (live.get("agent") != "claude"
                or (live.get("agent_session") or {}).get("value") != pane["session_id"]):
            raise RuntimeError("draft restore session identity changed")
        screen = hidden_run([HERDR, "pane", "read", pane["pane_id"],
                             "--source", "recent", "--lines", "100"])
        if empty_claude_composer(screen):
            herdr("pane", "send-text", pane["pane_id"], pane["saved_draft"])
            record.update(draft_restored=True, draft_submitted=False)
            save_json(path, record)
            return
        time.sleep(0.2)
    record.update(draft_restored=False, draft_error="composer-not-empty-or-not-ready")
    save_json(path, record)
    print("Saved draft remains in " + str(path), flush=True)


def apply(manifest, only=None):
    data = json.loads(manifest.read_text(encoding="utf-8"))
    chosen = [p for p in data["panes"] if not only or p["pane_id"] == only]
    if not chosen:
        raise RuntimeError("pane is not in the prepared manifest")
    for pane in chosen:
        park_one(pane)
    checks = {str(p["pid"]): same_process(p) for p in data["untouched_agents"]}
    if not all(checks.values()):
        raise RuntimeError("an unrelated agent changed during parking: " + json.dumps(checks))
    receipt = {
        "checked_at": now(), "untouched_agents": checks,
        "panes": [{
            "pane": p["pane_id"],
            "checks": audit_one(json.loads(Path(p["parking_path"]).read_text(encoding="utf-8"))),
        } for p in chosen],
    }
    save_json(ROOT / "runtime/last-audit.json", receipt)


def audit(manifest):
    data = json.loads(manifest.read_text(encoding="utf-8"))
    entries = [json.loads(Path(p["parking_path"]).read_text(encoding="utf-8"))
               for p in data["panes"]]
    waiters = [psutil.Process(entry["waiter"]["pid"]) for entry in entries]
    cpu_before = sum(sum(process.cpu_times()[:2]) for process in waiters)
    started = time.monotonic()
    time.sleep(5)
    elapsed = time.monotonic() - started
    cpu_after = sum(sum(process.cpu_times()[:2]) for process in waiters)
    receipt = {
        "checked_at": now(),
        "parked_count": len(entries),
        "stopped_process_count": sum(len(entry["family"]) for entry in entries),
        "stopped_memory_mb": round(
            sum(p["memory_bytes"] for entry in entries for p in entry["family"]) / 1048576, 1),
        "waiter_memory_mb": round(sum(p.memory_info().rss for p in waiters) / 1048576, 1),
        "waiter_cpu_percent": round(
            (cpu_after - cpu_before) / elapsed / psutil.cpu_count() * 100, 4),
        "panes": [{"pane": entry["pane"]["pane_id"], "checks": audit_one(entry)}
                  for entry in entries],
        "untouched_agents": {str(p["pid"]): same_process(p) for p in data["untouched_agents"]},
    }
    if not all(receipt["untouched_agents"].values()):
        raise RuntimeError("an unrelated agent changed during the observation")
    save_json(ROOT / "runtime/last-audit.json", receipt)
    print(json.dumps({key: value for key, value in receipt.items()
                      if key not in ("panes", "untouched_agents")}), flush=True)


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    prepare_parser = commands.add_parser("prepare")
    prepare_parser.add_argument("--output", type=Path, required=True)
    prepare_parser.add_argument("--pane", action="append")
    apply_parser = commands.add_parser("apply")
    apply_parser.add_argument("--manifest", type=Path, required=True)
    apply_parser.add_argument("--pane")
    wait_parser = commands.add_parser("wait")
    wait_parser.add_argument("--state", type=Path, required=True)
    audit_parser = commands.add_parser("audit")
    audit_parser.add_argument("--manifest", type=Path, required=True)
    refresh_parser = commands.add_parser("refresh")
    refresh_parser.add_argument("--state", type=Path, required=True)
    auto_parser = commands.add_parser("auto-park")
    auto_parser.add_argument("--pane", required=True)
    auto_parser.add_argument("--terminal", required=True)
    auto_parser.add_argument("--session")
    auto_parser.add_argument("--mode", choices=("auto", "freeze"), default="auto")
    auto_parser.add_argument("--anywhere", action="store_true")
    hung_parser = commands.add_parser("auto-park-hung")
    hung_parser.add_argument("--pane", required=True)
    hung_parser.add_argument("--terminal", required=True)
    hung_parser.add_argument("--session", required=True)
    force_parser = commands.add_parser("force-park-claude")
    force_parser.add_argument("--pane", required=True)
    force_parser.add_argument("--terminal", required=True)
    force_parser.add_argument("--session", required=True)
    force_parser.add_argument("--native-pid", required=True, type=int)
    thaw_parser = commands.add_parser("thaw")
    thaw_parser.add_argument("--state", type=Path, required=True)
    repair_parser = commands.add_parser("repair-start")
    repair_parser.add_argument("--state", type=Path, required=True)
    restore_parser = commands.add_parser("restore-startup")
    restore_parser.add_argument("--state", type=Path, required=True)
    restore_all_parser = commands.add_parser("restore-startup-all")
    restore_all_parser.add_argument("--directory", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "prepare":
        prepare(args.output, args.pane or SELECTED)
    elif args.command == "apply":
        apply(args.manifest, args.pane)
    elif args.command == "audit":
        audit(args.manifest)
    elif args.command == "refresh":
        refresh_waiter(args.state)
    elif args.command == "auto-park":
        auto_park(args.pane, args.terminal, args.session, args.mode, args.anywhere)
    elif args.command == "auto-park-hung":
        auto_park_hung(args.pane, args.terminal, args.session)
    elif args.command == "force-park-claude":
        force_park_claude(args.pane, args.terminal, args.session, args.native_pid)
    elif args.command == "thaw":
        from process_freeze import thaw
        print(json.dumps(thaw(args.state)), flush=True)
    elif args.command == "repair-start":
        repair_start(args.state)
    elif args.command == "restore-startup":
        print(json.dumps(restore_startup(args.state)), flush=True)
    elif args.command == "restore-startup-all":
        print(json.dumps(restore_all(args.directory)), flush=True)
    else:
        try:
            run_waiter(args.state)
        except Exception as error:
            record = json.loads(args.state.read_text(encoding="utf-8"))
            # A stale or duplicate launch must not overwrite the owner's journal.
            if record.get("waiter", {}).get("pid") == os.getpid():
                record.update(status="failed", error=str(error), failed_at=now())
                save_json(args.state, record)
            raise


if __name__ == "__main__":
    main()
