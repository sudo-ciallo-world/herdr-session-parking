"""Prepare a fresh launch only after proving there is no conversation to restore."""
import os
from pathlib import Path
import re
from uuid import NAMESPACE_URL, uuid5

from agent_adapters import (
    TERMINAL_RESIDUE, UUID, agy_processes, claude_resume, claude_runtime,
    empty_agy_composer, empty_claude_composer, empty_omp_composer, fresh_agy,
    native_process, omp_resume, omp_settings, verify_omp,
)
from process_control import identity


def fresh_target(live, session):
    kind = live.get("agent")
    if kind not in ("agy", "claude", "codex", "omp"):
        return False
    if not session:
        return True
    if kind == "claude" and UUID.fullmatch(session):
        home = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
        return not any((home / "projects").glob(f"*/{session}.jsonl"))
    return False


def fresh_codex(argv, screen):
    lines = [line.strip() for line in screen.splitlines() if line.strip()]
    prompt = next((i for i in range(len(lines) - 1, -1, -1)
                   if lines[i].startswith("\u203a")), None)
    tail = lines[prompt + 1:] if prompt is not None else []
    clean_footer = (
        tail == ["? for shortcuts"]
        or (len(tail) == 3 and " \u00b7 " in tail[0] and tail[1].startswith("Context 100% left")
            and "? for shortcuts" in tail[2])
        or (len(tail) == 2 and " \u00b7 " in tail[0] and "? for shortcuts" in tail[1])
    )
    prompt_body = lines[prompt][1:] if prompt is not None else ""
    empty_prompt = prompt is not None and (
        prompt_body.strip() == "Ask Codex to do anything" or TERMINAL_RESIDUE.fullmatch(prompt_body)
    )
    if (not empty_prompt
            or not clean_footer or not any(re.search(r"OpenAI Codex \(v[\d.]+\)", line) for line in lines)
            or any(line.startswith("\u203a") for line in lines[:prompt])):
        raise RuntimeError("Codex empty composer is not confirmed or has a draft")
    switches = {"--no-daemon", "--dangerously-bypass-approvals-and-sandbox",
                "--dangerously-bypass-hook-trust", "--full-auto", "--no-alt-screen"}
    values = {"-m", "--model", "-c", "--config", "-p", "--profile", "--add-dir",
              "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd",
              "--enable", "--disable"}
    args = iter(argv[1:])
    for arg in args:
        flag, eq, value = arg.partition("=")
        if flag in switches and not eq:
            continue
        value = value if eq else next(args, "") if flag in values else ""
        if flag in values and value and not value.startswith("-"):
            continue
        raise RuntimeError("Codex fresh launch contains a resume, prompt, or unknown option")


def prepare_fresh(live, reported_session, info, screen):
    kind = live["agent"]
    process, argv = native_process(info, kind)
    argv = [process.exe(), *argv[1:]]
    effective = None
    if kind == "codex":
        fresh_codex(argv, screen)
    elif kind == "claude":
        if not empty_claude_composer(screen):
            raise RuntimeError("Claude composer has a draft or is not ready")
        home, runtime = claude_runtime(process)
        sid = runtime.get("sessionId", "")
        if (not UUID.fullmatch(sid) or reported_session not in (None, sid)
                or any((home / "projects").glob(f"*/{sid}.jsonl"))):
            raise RuntimeError("Claude empty launch has a conversation; waiting for the session")
        if any(arg.split("=", 1)[0] in ("-c", "--continue", "-r", "--resume", "--session-id")
               for arg in argv[1:]):
            raise RuntimeError("Claude launch is waiting for its original conversation")
        claude_resume(argv, sid, {"model": "validation", "effort": "medium", "permission_mode": "manual"})
    elif kind == "omp":
        if not empty_omp_composer(screen) or not re.search(r"\u25b6\s*\U0001f194\s*new\s*\u25b6", screen):
            raise RuntimeError("OMP empty composer is unresolved, has a draft, or already has history")
        if any(a.split("=", 1)[0] in ("--resume", "-r", "--continue") for a in argv[1:]):
            raise RuntimeError("OMP launch is waiting for its original conversation")
        try:
            effective = omp_settings(screen)
        except RuntimeError:
            pass  # Startup footer explicitly shows a new session; original options are retained.
        omp_resume(argv, "validation", {"model": "validation/model", "effort": "medium"}, live["cwd"])
        verify_omp({"native": identity(process), "cwd": live["cwd"], "session_id": ""}, screen)
    elif kind == "agy":
        if not empty_agy_composer(screen):
            raise RuntimeError("agy composer has a draft or is not ready")
        process, _, real, real_argv = agy_processes(info)
        if any(a.split("=", 1)[0] in ("--conversation", "--resume", "-r", "--continue", "-c") for a in real_argv[1:]):
            raise RuntimeError("agy launch is waiting for its original conversation")
        argv, effective = fresh_agy(process, real, real_argv,
                                    Path.home() / ".gemini" / "antigravity-cli")
    else:
        raise RuntimeError("no fresh parking adapter")
    record = identity(process)
    journal_id = str(uuid5(NAMESPACE_URL, f"herdr:empty:{live['terminal_id']}:{record['create_time']}"))
    return {**live, "fresh": True, "empty_reported_session": reported_session,
            "session_id": journal_id, "process_info": info, "native": record,
            "effective": effective, "resume_argv": argv}
