"""Lossless resume preflight for the non-Codex interactive harnesses."""
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess

import psutil

UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
# 2026-11-19: after /rename, Claude embeds the session name in the border above the
# composer ("\u2500\u2500\u2500\u2500 \u60ac\u6d6e\u7a97\u5956\u52b1\u89c4\u5219\u8bbe\u8ba1 \u2500"); that is still an empty composer's border.
BORDER = re.compile(r"[\u2500\u2501]{8,}(?: [^\u2500\u2501]+ [\u2500\u2501]+)?")


def entries(path):
    with Path(path).open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip("\0 \t\r\n"):
                continue
            try:
                yield json.loads(line.strip("\0"))
            except json.JSONDecodeError:
                # 2026-12-25: a power cut leaves NUL runs or half a record in the middle of a history.
                # Claude resumes past them; failing here made those idle sessions impossible to park.
                continue


def native_process(info, kind):
    # process-info can briefly omit the list while the pane is busy; treat that as "retry later".
    candidates = [item for item in info.get("foreground_processes") or []
                  if item.get("name", "").lower() == kind + ".exe"]
    if len(candidates) != 1:
        raise RuntimeError(kind + " native process is ambiguous")
    process = psutil.Process(candidates[0]["pid"])
    if info["shell_pid"] not in {parent.pid for parent in process.parents()}:
        raise RuntimeError("agent is not owned by the original pane shell")
    argv = process.cmdline()
    if any(re.search(r"api.?key|access.?token|auth.?token|bearer\s", arg, re.I)
           for arg in argv):
        raise RuntimeError("secret-bearing Agent arguments cannot be saved")
    return process, argv


# 2026-11-30: terminal size/focus reports sometimes leak into the composer as text such as
# "6;168t", "^[[I" or the answer to a mode query "26;2$y". Nobody types that; a composer holding only such residue is empty.
TERMINAL_RESIDUE = re.compile(r"(?:\s*(?:(?:\^\[\[|\x1b\[)?(?:\d+;)+\d+t|(?:\^\[\[|\x1b\[)[IO]|(?:\^\[\[|\x1b\[)?\??\d*;\d\$y|(?:\^\[|\x1b)?\]1[0-2];rgb:[0-9a-f]{1,4}(?:/[0-9a-f]{1,4}){2}(?:\^G|\x07|\^\[\\|\x1b\\)?))*\s*")


CLAUDE_TOP = re.compile(r"[─━]{8,}(?:\s+[^─━\r\n]+[─━]*|[─━]+)?")


CLAUDE_FOOTER = re.compile(r"^\s*[A-Za-z]:\\.+ · (?:Opus|Sonnet|Haiku|Fable) .+ · ctx \d")


def claude_composer(screen):
    """Return draft and footer from the last prompt only. Never search backwards for a nicer box."""
    lines = screen.splitlines()
    prompts = [i for i, line in enumerate(lines) if line.lstrip().startswith("❯")]
    if not prompts:
        raise RuntimeError("Claude composer is not on screen")
    i = prompts[-1]
    if re.search(r"\[(?:Image|Pasted)", "\n".join(lines[max(0, i - 3):]), re.I):
        raise RuntimeError("Claude composer has an attachment")
    # A ConPTY redraw may leave a second bare prompt over the bottom rule.
    # Require both empty, a real upper rule and the installed cwd/model/context footer.
    if (i >= 2 and i + 1 < len(lines) and lines[i-1].strip() == lines[i].strip() == "❯"
            and CLAUDE_TOP.fullmatch(lines[i-2].strip())
            and CLAUDE_FOOTER.match(lines[i+1])):
        return "", "\n".join(lines[i+1:])
    # The same redraw can drop the bottom rule, or leave a stump of it, and keep one prompt. The
    # footer directly below proves that no wrapped draft line follows; text on the prompt line
    # itself is still a draft.
    below = i + 1 + bool(i + 1 < len(lines) and re.fullmatch(r"[─━]{1,7}", lines[i+1].strip()))
    if (i and below < len(lines) and CLAUDE_TOP.fullmatch(lines[i-1].strip())
            and CLAUDE_FOOTER.match(lines[below])):
        return lines[i].lstrip()[1:].removeprefix(" ").removeprefix("\u00a0"), "\n".join(lines[below:])
    if not i or not CLAUDE_TOP.fullmatch(lines[i-1].strip()):
        raise RuntimeError("Claude composer border is missing")
    end = next((j for j in range(i+1, len(lines)) if BORDER.fullmatch(lines[j].strip())), None)
    if end is None:
        raise RuntimeError("Claude composer border is missing")
    if any(line.strip() for line in lines[i+1:end]):
        raise RuntimeError("wrapped Claude draft needs explicit preservation")
    return lines[i].lstrip()[1:].removeprefix(" ").removeprefix("\u00a0"), "\n".join(lines[end+1:])


def claude_composer_problem(screen):
    try:
        draft, footer = claude_composer(screen)
    except RuntimeError as error:
        return str(error)
    if not TERMINAL_RESIDUE.fullmatch(draft):
        return "Claude composer has a draft"
    if re.search(r"\b[1-9]\d* shells?\b|\bbackground tasks?\b", footer, re.I):
        return "Claude has background shells still running"
    return None


def empty_claude_composer(screen):
    return claude_composer_problem(screen) is None


def empty_omp_composer(screen):
    lines = [line.rstrip() for line in screen.splitlines() if line.strip()]
    if not lines or lines[-1].strip() != "\u2570\u2500":
        return False
    # The model/status line is immediately before an empty composer. Any typed
    # line between that header and the bottom border is a draft.
    return len(lines) >= 2 and lines[-2].lstrip().startswith("\u03c0 ")


CLAUDE_LOCAL_USER_PREFIXES = (
    "<command-name>", "<local-command-stdout>", "<local-command-stderr>",
    "<local-command-caveat>", "<bash-input>", "<bash-stdout>", "<bash-stderr>",
)
CLAUDE_INTERRUPT_TEXTS = {
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
}


def _is_claude_local_user_entry(entry):
    if entry.get("isMeta") or entry.get("isVisibleInTranscriptOnly") or entry.get("isCompactSummary"):
        return True
    content = (entry.get("message") or {}).get("content")
    return isinstance(content, str) and content.lstrip().startswith(CLAUDE_LOCAL_USER_PREFIXES)


def _is_claude_user_interrupt(entry):
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return content.strip() in CLAUDE_INTERRUPT_TEXTS
    if isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict):
        return (content[0].get("type") == "text"
                and str(content[0].get("text", "")).strip() in CLAUDE_INTERRUPT_TEXTS)
    return False


def claude_state(path, session_id):
    result = {"model": None, "effort": None, "permission_mode": None,
              "last_message": None, "complete": False}
    found = False
    for entry in entries(path):
        if entry.get("sessionId") not in (None, session_id) or entry.get("isSidechain"):
            continue
        found |= entry.get("sessionId") == session_id
        kind = entry.get("type")
        if entry.get("permissionMode"):
            result["permission_mode"] = entry["permissionMode"]
        if kind == "api-request":
            params = entry.get("params", {})
            result["model"] = params.get("model", result["model"])
            result["effort"] = params.get("output_config", {}).get("effort", result["effort"])
        if kind == "user":
            # 2026-12-06: local slash commands (/exit, /rename, /compact, !bash) write
            # non-meta user records with no assistant reply; ignore them so they never
            # make an idle session look like an unanswered user prompt.
            if _is_claude_local_user_entry(entry):
                continue
            result["last_message"] = kind
            result["complete"] = _is_claude_user_interrupt(entry)
        elif kind == "assistant" and not entry.get("isMeta"):
            message = entry.get("message", {})
            result["last_message"] = kind
            result["complete"] = message.get("stop_reason") in ("end_turn", "stop_sequence")
            result["model"] = message.get("model") or result["model"]
    if not found:
        raise RuntimeError("Claude history belongs to another session")
    return result


def claude_history(session_id, cwd):
    if not UUID.fullmatch(session_id):
        raise RuntimeError("Claude session UUID is unresolved")
    home = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
    matches = list((home / "projects").glob("*/" + session_id + ".jsonl"))
    if len(matches) != 1:
        raise RuntimeError("Claude session history is missing or ambiguous")
    path = matches[0]
    stored_cwds = {os.path.normcase(os.path.normpath(entry["cwd"]))
                   for entry in entries(path)
                   if entry.get("sessionId") == session_id and entry.get("cwd")
                   and not entry.get("isSidechain")}
    if os.path.normcase(os.path.normpath(cwd)) not in stored_cwds:
        raise RuntimeError("Claude session working directory changed")
    return path


def claude_resume(argv, session_id, settings):
    options = []
    value_options = {"--model", "--effort", "--permission-mode", "--name", "-n",
                     "--add-dir", "--plugin-dir", "--settings", "--setting-sources",
                     "--agent", "--autocompact", "--system-prompt-snapshot",
                     "--fallback-model"}
    switches = {"--dangerously-skip-permissions", "--allow-dangerously-skip-permissions",
                "--chrome", "--no-chrome", "--strict-mcp-config", "--brief", "--verbose"}
    replaced = {"--model", "--effort", "--permission-mode", "--dangerously-skip-permissions"}
    index = 1
    while index < len(argv):
        if argv[index] == "--":
            # 唤醒时等待界面把输入的那行作为 `-- <prompt>` 传给 Claude（parking.py run_owned_waiter），
            # 那条消息已经写进会话历史，再次休眠/唤醒时丢掉，不重放（2026-11-30）。
            break
        flag, separator, inline = argv[index].partition("=")
        if flag in ("--resume", "-r", "--session-id"):
            if not separator:
                next_val = argv[index + 1] if index + 1 < len(argv) else ""
                if not next_val or next_val.startswith("-"):
                    raise RuntimeError("Claude resume identity is unresolved")
                if flag == "--session-id" and not UUID.fullmatch(next_val):
                    raise RuntimeError("Claude resume identity is unresolved")
                index += 1
        elif flag in value_options:
            value = inline if separator else argv[index + 1]
            if flag == "--settings" and not Path(value).is_file():
                raise RuntimeError("inline Claude settings cannot be persisted")
            if flag not in replaced:
                options.extend([flag, value])
            if not separator:
                index += 1
        elif flag in switches:
            if flag not in replaced:
                options.append(flag)
        elif flag not in ("--continue", "-c"):
            raise RuntimeError("Claude launch options need explicit preservation")
        index += 1
    if (not settings["model"] or settings["effort"] not in ("low", "medium", "high", "xhigh", "max")
            or settings["permission_mode"] not in (
                "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")):
        raise RuntimeError("Claude runtime model, effort or permissions are unresolved")
    return [argv[0], "--resume", session_id, *options,
            "--model", settings["model"], "--effort", settings["effort"],
            "--permission-mode", settings["permission_mode"]]


def claude_runtime(process, allow_background=False):
    home = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
    runtime_path = home / "sessions" / f"{process.pid}.json"
    try:
        runtime = json.loads(runtime_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError) as error:
        raise RuntimeError("Claude native session record is not ready") from error
    if runtime.get("pid") != process.pid:
        raise RuntimeError("Claude live session changed")
    if runtime.get("status") == "shell" and not allow_background:
        raise RuntimeError("Claude has background shells still running")
    if runtime.get("status") not in (("idle", "shell") if allow_background else ("idle",)):
        raise RuntimeError("Claude live session is not idle")
    # Windows session records carry the process creation FILETIME. This also
    # handles /clear: argv can refer to an older UUID while this record is current.
    expected_start = (process.create_time() + 11644473600) * 10000000
    if abs(int(runtime.get("procStart", "0")) - expected_start) > 10000000:
        raise RuntimeError("Claude runtime process identity changed")
    return home, runtime


def prepare_claude(live, session_id, info, identity, allow_background=False):
    process, argv = native_process(info, "claude")
    _, runtime = claude_runtime(process, allow_background)
    if runtime.get("sessionId") != session_id:
        raise RuntimeError("Claude live session changed")
    history = claude_history(session_id, live["cwd"])
    settings = claude_state(history, session_id)
    pane = dict(live)
    pane.update(session_id=session_id, process_info=info,
                native={**identity(process), "argv": argv},
                thread={"rollout_path": str(history)}, effective={
                    key: settings[key] for key in ("model", "effort", "permission_mode")})
    pane["resume_argv"] = claude_resume(argv, session_id, settings)
    return pane


def verify_claude(pane, screen):
    state = claude_state(pane["thread"]["rollout_path"], pane["session_id"])
    if not state["complete"]:
        raise RuntimeError("Claude last task is not complete")
    if {key: state[key] for key in pane["effective"]} != pane["effective"]:
        raise RuntimeError("Claude runtime settings changed during parking")
    if problem := claude_composer_problem(screen):
        raise RuntimeError(problem)


OMP_LEVELS = {"off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"}
# Verified against the installed OMP 18.14.0 --help. Prompt/restore/headless
# options are deliberately excluded: waking must never start work.
OMP_VALUES = {"--smol", "--slow", "--plan", "--plan-yolo-into", "--prewalk-into",
              "--profile", "--config", "--add-dir", "--session-dir", "--models",
              "--tools", "--skills", "--hook", "--extension", "-e", "--plugin-dir",
              "--service-tier", "--approval-mode"}
OMP_SWITCHES = {"--plan-yolo", "--prewalk", "--no-prewalk", "--allow-home",
                "--no-tools", "--no-lsp", "--no-pty", "--hide-thinking",
                "--advisor", "--external-thinking", "--no-extensions",
                "--no-skills", "--no-rules", "--no-context-files", "--no-title",
                "--auto-approve"}


def omp_resume(argv, session_ref, settings, cwd):
    options = []
    index = 1
    while index < len(argv):
        flag, equal, value = argv[index].partition("=")
        if flag in OMP_SWITCHES and not equal:
            options.append(flag)
        elif flag in OMP_VALUES | {"--resume", "-r", "--model", "--provider", "--thinking", "--cwd"}:
            if not equal:
                index += 1
                if index >= len(argv) or argv[index].startswith("-"):
                    raise RuntimeError("OMP launch option needs a value: " + flag)
                value = argv[index]
            if not value:
                raise RuntimeError("OMP launch option needs a value: " + flag)
            if flag == "--cwd" and os.path.normcase(os.path.abspath(value)) != os.path.normcase(os.path.abspath(cwd)):
                raise RuntimeError("OMP launch working directory changed")
            if flag in OMP_VALUES:
                options.append(flag + "=" + value)
        else:
            raise RuntimeError("OMP unsupported launch option: " + flag)
        index += 1
    return [argv[0], "--resume=" + session_ref, *options,
            "--model=" + settings["model"], "--thinking=" + settings["effort"]]


def omp_settings(screen):
    # Match the explicit current-model row, never the next-execution/plan row.
    matches = re.findall(r"^[^\n]*?\[\u63a8\u7406:\s*(\w+)(?:\uff08\u5df2\u8bbe\u5b9a\uff09)?\]\s*(?:\u5f53\u524d|\u89c4\u5212\u4e2d)\s*\|\s*(\S+/\S+)\s*$",
                         screen, re.M)
    if len(matches) != 1 or matches[0][0] not in OMP_LEVELS:
        raise RuntimeError("OMP current model and thinking level cannot be identified")
    effort, model = matches[0]
    # The thinking segment follows the model's middle dot and precedes the
    # next status-bar separator. Names and paths are not thinking settings.
    footer = re.search(r"^\s*\u03c0\s*\u25b6([^\u25b6\n]*)\u25b6", screen, re.M)
    if footer and re.search(r"\u00b7\s*(?:\u25d1|\u27f3)\s*auto\s*$", footer[1]):
        effort = "auto"
    return {"model": model, "effort": effort}


def prepare_omp(live, session_ref, info, identity):
    process, argv = native_process(info, "omp")
    if not Path(session_ref).is_file():
        raise RuntimeError("OMP empty session is not saved yet; a restart with the updated extension is required")
    header = next((entry for entry in entries(session_ref) if entry.get("type") == "session"), {})
    if not UUID.fullmatch(header.get("id", "")):
        raise RuntimeError("OMP session header is unresolved")
    if not header.get("cwd") or os.path.normcase(os.path.abspath(header["cwd"])) != os.path.normcase(os.path.abspath(live["cwd"])):
        raise RuntimeError("OMP session working directory changed")
    settings = omp_settings(live.get("_screen", ""))
    pane = dict(live)
    pane.pop("_screen", None)
    pane.update(session_id=header["id"], session_ref=session_ref, process_info=info,
                thread={"rollout_path": session_ref}, effective=settings,
                native={**identity(process), "argv": argv},
                resume_argv=omp_resume(argv, session_ref, settings, live["cwd"]))
    return pane


def verify_omp(pane, screen):
    messages = [entry["message"] for entry in entries(pane["thread"]["rollout_path"])
                if entry.get("type") == "message"] if "thread" in pane else []
    if messages and (messages[-1].get("role") != "assistant"
                     or messages[-1].get("stopReason") not in ("stop", "aborted")):
        raise RuntimeError("OMP last task is not complete")
    if pane.get("effective") and omp_settings(screen) != pane["effective"]:
        raise RuntimeError("OMP runtime settings changed during parking")
    if not empty_omp_composer(screen):
        raise RuntimeError("OMP composer is not empty or cannot be identified")
    if pane.get("native"):
        process = psutil.Process(pane["native"]["pid"])
        from process_control import safe_family
        family, _ = safe_family(pane["native"])
        if any(item["pid"] != process.pid and item["name"].lower() in (
                "powershell.exe", "pwsh.exe", "bash.exe", "cmd.exe", "sh.exe")
                for item in family):
            raise RuntimeError("OMP has a live background shell")
        # A broker is shared by project; check this session's leases without
        # stopping or adopting other clients' workers.
        result = subprocess.run(
            [pane["native"]["exe"], "ps", "list", "--json", "--dir=" + pane["cwd"]],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise RuntimeError("OMP background process inventory is unavailable")
        scopes = json.loads(result.stdout)
        if isinstance(scopes, dict):
            scopes = scopes.get("reports")
        if not isinstance(scopes, list):
            raise RuntimeError("OMP background process inventory is unavailable")
        for scope in scopes:
            rows = scope.get("daemons", scope.get("units")) if isinstance(scope, dict) else None
            if not isinstance(rows, list):
                raise RuntimeError("OMP background process inventory is unavailable")
            for item in rows:
                if not isinstance(item, dict) or not isinstance(item.get("state"), str):
                    raise RuntimeError("OMP background process inventory is unavailable")
                if item["state"] in ("exited", "failed", "stopped"):
                    continue
                if item.get("owner") == pane["session_id"] or (
                    "units" in scope and not item.get("owner")
                    and item.get("kind") != "predict"
                ):
                    raise RuntimeError("OMP session still owns background work or ownership is unresolved")


def empty_agy_composer(screen):
    lines = [line.strip() for line in screen.splitlines() if line.strip()]
    i = next((i for i in range(len(lines)-1, max(0, len(lines)-11), -1)
              if lines[i].startswith(">")), None)
    return bool(i and i+1 < len(lines) and TERMINAL_RESIDUE.fullmatch(lines[i][1:])
                and BORDER.fullmatch(lines[i-1]) and BORDER.fullmatch(lines[i+1]))


AGY_MODES = {"auto", "plan", "accept-edits"}
AGY_EFFORT_LABELS = {
    "low": "Low", "medium": "Medium", "high": "High",
    "xhigh": "XHigh", "max": "Max", "minimal": "Minimal", "none": "None",
}
AGY_MODEL_LABEL = re.compile(
    r"([A-Za-z0-9][A-Za-z0-9 ._+/:-]*(?: \([^()]*\))*?)"
    r"(?: \((Low|Medium|High|XHigh|Max|Minimal|None)\))?", re.I)
AGY_LOG_LIMIT = 16 * 1024 * 1024


def agy_processes(info):
    entry, argv = native_process(info, "agy")
    real_path = Path(os.environ["LOCALAPPDATA"]) / "agy" / "bin" / "agy.exe"
    exe = Path(entry.exe())
    if exe == real_path:
        return entry, argv, entry, argv
    children = [p for p in entry.children() if p.name().lower() == "agy.exe"]
    if len(children) != 1 or Path(children[0].exe()) != real_path:
        raise RuntimeError("agy native child of the pane wrapper is unresolved")
    real = children[0]
    real_argv = real.cmdline()
    # The installed wrapper prepends its dark settings only when no setting was
    # supplied. Keep those effective settings explicit in the wake command.
    wrapper_root = exe.parent.parent if exe.parent.name.lower() == "bin" else exe.parent
    injected = ["--settings", str(wrapper_root / "dark-base.json")]
    expected = [argv[1:]]
    if not any(a == "--settings" or a.startswith("--settings=") for a in argv[1:]):
        expected.append(injected + argv[1:])
    if not any(a in ("--model", "--effort") or a.startswith(("--model=", "--effort="))
               for a in argv[1:]):
        expected += [args + ["--effort", "high"] for args in expected]
    if real_argv[1:] not in expected:
        raise RuntimeError("agy wrapper changed launch options in an unrecognized way")
    return entry, argv, real, real_argv


def agy_log(root, pid, created):
    started = datetime.fromtimestamp(created).replace(microsecond=0)
    matches = []
    for offset in range(-2, 16):
        stamp = started + timedelta(seconds=offset)
        path = root / "log" / f"cli-{stamp:%Y%m%d_%H%M%S}.log"
        try:
            with path.open("rb") as handle:
                header = [handle.readline(4096) for _ in range(8)]
        except FileNotFoundError:
            continue
        if any(re.search(rb" server\.go:\d+\] Starting language server process with pid "
                         + str(pid).encode() + rb"\s*$", line) for line in header):
            matches.append(path)
    if len(matches) != 1:
        raise RuntimeError("agy current model and mode are unresolved: native process log is missing or ambiguous")
    return matches[0]


def agy_current(log, session_id, *, fresh=False):
    with log.open("rb") as handle:
        contents = handle.read(AGY_LOG_LIMIT + 1)
    if len(contents) > AGY_LOG_LIMIT:
        raise RuntimeError("agy current model and mode are unresolved: native log exceeds the read limit")
    # An exact session from a live pane is also required; never use settings
    # from another terminal or the last model persisted in shared preferences.
    model = mode = override = None
    session_seen = False
    for line in contents.split(b"\n")[:-1]:
        if session_id and not session_seen and session_id.encode() in line:
            session_seen = bool(re.search(
                rb"(?:Created conversation |Streaming conversation |for conversation |"
                rb"GetConversationDetail: found conversation )" + session_id.encode() + rb"\b", line))
        if b"model_config_manager.go:" in line and b"Propagating selected model override" in line:
            match = re.search(rb'Propagating selected model override to backend: label="([^"]+)"\s*$', line)
            model = AGY_MODEL_LABEL.fullmatch(match[1].decode("utf-8", errors="replace")) if match else None
        if match := re.search(rb"overrides.go:\d+\] --mode: overriding agent mode to (\S+)\s*$", line):
            override = match[1].decode("ascii", errors="replace")
        elif b"manager.go:" in line and b"SetCycleMode called:" in line:
            mode = line.rsplit(b"SetCycleMode called:", 1)[1].strip().decode("ascii", errors="replace") or override or ""
            override = None
    if fresh and re.search(rb"(?:Created|Resuming|Streaming) conversation " + UUID.pattern.encode(), contents, re.I):
        raise RuntimeError("agy conversation history exists before identity was reported")
    if not session_seen and not fresh:
        raise RuntimeError("agy current model and mode are unresolved: native log has not confirmed the conversation")
    # Started without --mode and never switched: the log has neither line. None means
    # "agy's own default", which agy_resume reproduces by leaving --mode out again.
    default_mode = mode is None and override is None
    missing = (["model"] if not model else []) + (
        ["mode"] if mode not in AGY_MODES and not default_mode else [])
    if missing:
        raise RuntimeError("agy current " + " and ".join(missing) + " unresolved in native log")
    return {"model": model[1], "effort": model[2].lower() if model[2] else None,
            "mode": mode}


def fresh_agy(process, real, real_argv, root):
    log = agy_log(root, real.pid, real.create_time())
    effective = agy_current(log, None, fresh=True)
    resume = agy_resume(process.exe(), real_argv[1:], None, effective)
    return resume, effective


def agy_resume(entry, native_args, session, effective):
    replace_values = {"--conversation", "--resume", "-r", "--model", "--mode", "--effort"}
    replace_switches = {"--continue", "-c"} if session else set()
    # 唤醒时等待界面把输入的那行作为 `--prompt-interactive <prompt>` 传给 agy（parking.py run_owned_waiter），
    # 那条消息已经写进会话历史，再次休眠/唤醒时丢掉，不重放。
    drop_prompt = {"--prompt-interactive", "-i"} if session else set()
    keep_values = {"--settings", "--add-dir", "--agent", "--project"}
    keep_switches = {"--dangerously-skip-permissions", "--sandbox"}
    mode = effective["mode"]
    if mode is None and any(a == "--mode" or a.startswith("--mode=") for a in native_args):
        raise RuntimeError("agy current mode unresolved: --mode was given but never logged")
    args = iter(native_args)
    resume = [entry]
    for arg in args:
        flag, eq, value = arg.partition("=")
        if flag in keep_switches | replace_switches:
            if eq and value.lower() not in ("true", "false"):
                raise RuntimeError(f"agy launch value for {flag} is unresolved")
            if flag in keep_switches:
                resume.append(arg if eq else flag)
            continue
        if flag in drop_prompt:
            if not eq and next(args, None) is None:
                raise RuntimeError(f"agy launch value for {flag} is unresolved")
            continue
        if flag not in replace_values | keep_values:
            raise RuntimeError("agy launch contains an option that cannot be safely replayed")
        value = value if eq else next(args, "")
        if not value or value.startswith("-") or any(c in value for c in "\r\n\0"):
            raise RuntimeError(f"agy launch value for {flag} is unresolved")
        if flag == "--settings" and value.lstrip().startswith(("{", "[")):
            raise RuntimeError("agy inline settings cannot be saved safely")
        if flag in keep_values:
            resume.extend([arg] if eq else [flag, value])
    if session:
        resume.extend(["--conversation", session])
    model = effective["model"]
    effort = effective["effort"]
    # agy encodes the reasoning tier in each model's ID/display label; passing
    # --effort on the base display name is rejected and silently falls back to default.
    if effort:
        if re.fullmatch(r"gemini helium", model, re.I):
            model, effort = "gemini-helium-" + effort, None
        elif match := re.fullmatch(r"gemini (?:4 )?(neon|hydrogen|carbon)", model, re.I):
            model, effort = "gemini-4-" + match[1].lower() + "-" + effort, None
        else:
            tier = AGY_EFFORT_LABELS.get(effort.lower(), effort.title())
            model, effort = f"{model} ({tier})", None
    resume.extend(["--model", model])
    if mode is not None:
        resume.extend(["--mode", mode])
    if effort:
        resume.extend(["--effort", effort])
    return resume


def prepare_agy(live, session_id, info, identity):
    if not UUID.fullmatch(session_id or ""):
        raise RuntimeError("agy conversation identity is unresolved")
    process, argv, real, real_argv = agy_processes(info)
    root = Path.home() / ".gemini" / "antigravity-cli"
    real_identity = identity(real)
    log = agy_log(root, real.pid, real_identity["create_time"])
    effective = agy_current(log, session_id)
    return {**live, "session_id": session_id, "process_info": info,
            "thread": {"rollout_path": str(root / "conversations" / f"{session_id}.db")},
            "summary_path": str(root / "conversation_summaries.db"),
            "effective": effective, "agy_runtime": {**real_identity, "log": str(log)},
            "native": {**identity(process), "argv": argv},
            "resume_argv": agy_resume(process.exe(), real_argv[1:], session_id, effective)}


def verify_agy(pane, screen):
    if not empty_agy_composer(screen):
        raise RuntimeError("agy composer has a draft or cannot be identified")
    from contextlib import closing
    with closing(sqlite3.connect(Path(pane["thread"]["rollout_path"]).as_uri() + "?mode=ro",
                                uri=True, timeout=0)) as steps, \
         closing(sqlite3.connect(Path(pane["summary_path"]).as_uri() + "?mode=ro",
                                uri=True, timeout=0)) as summaries:
        last = steps.execute("SELECT idx,step_type,status FROM steps ORDER BY idx DESC LIMIT 1").fetchone()
        open_step = steps.execute("SELECT 1 FROM steps WHERE status IN (2, 8) LIMIT 1").fetchone()
        summary = summaries.execute("SELECT status,step_count FROM conversation_summaries"
                                    " WHERE conversation_id=?", (pane["session_id"],)).fetchone()
    # 2026-12-06: conversation_summaries.step_count can be smaller than MAX(steps.idx)
    # even on a completely idle conversation. Match agy-state.mjs: if the latest step is
    # a completed terminal reply (step_type=15, status=3) and no step is running/pending
    # (status 2/8), do not block solely because summary.step_count <= last.idx.
    terminal_done = bool(last and last[1] == 15 and last[2] == 3)
    if (not summary or summary[0] != "CASCADE_RUN_STATUS_IDLE" or open_step
            or (last and not terminal_done and summary[1] <= last[0])):
        raise RuntimeError("agy conversation still has running work")
    if runtime := pane.get("agy_runtime"):
        from process_control import same_process
        if not same_process(pane["native"]) or not same_process(runtime):
            raise RuntimeError("agy process identity changed during parking")
        if agy_current(Path(runtime["log"]), pane["session_id"]) != pane["effective"]:
            raise RuntimeError("agy current model or mode changed during parking")


ADAPTERS = {
    "claude": (prepare_claude, verify_claude),
    "omp": (prepare_omp, verify_omp),
    "agy": (prepare_agy, verify_agy),
}
