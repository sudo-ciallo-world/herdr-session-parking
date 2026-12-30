"""Run drag/wake checks in a disposable Herdr server, without a client window."""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import time
import uuid

import parking
from agent_adapters import empty_agy_composer, empty_claude_composer, empty_omp_composer
from parking_rpc import call
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
SESSION = "park-matrix-" + uuid.uuid4().hex[:8]
RUN = ROOT / "runtime" / SESSION
EXE = r"X:\tools\Herdr\bin\herdr.exe"
FLAGS = sp.CREATE_NO_WINDOW
KINDS = ("claude", "codex", "agy", "omp")
ENV = {k: v for k, v in os.environ.items() if not k.startswith("HERDR_")}
ENV.update(HERDR_SESSION=SESSION, HERDR_CONFIG_PATH=str(ROOT / "restart-test.toml"),
           XDG_CONFIG_HOME=str(RUN / "config"), XDG_STATE_HOME=str(RUN / "state"),
           HERDR_PARKING_RUNTIME=str(RUN), HERDR_BG_TASKS_DIR=str(RUN / "claude-bg"),
           HERDR_AGY_BG_DIR=str(RUN / "agy-bg"))


def wait(check, seconds=30):
    deadline = time.monotonic() + seconds
    error = None
    while time.monotonic() < deadline:
        try:
            if value := check():
                return value
        except (OSError, RuntimeError, KeyError, ValueError) as exc:
            error = exc
        time.sleep(.35)
    raise TimeoutError(str(error or check.__name__))


def cli(*args):
    result = sp.run([EXE, "--session", SESSION, *args], env=ENV, stdin=sp.DEVNULL,
                    capture_output=True, timeout=90, creationflags=FLAGS)
    text = result.stdout.decode("utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace") or text)
    if text.strip().startswith(("{", "[")):
        data = json.loads(text)
        return data.get("result", data) if isinstance(data, dict) else data
    return text


def launch(label, args):
    with (RUN / (label + ".log")).open("wb") as log:
        return sp.Popen(args, env=ENV, cwd=ROOT, stdin=sp.DEVNULL, stdout=log,
                        stderr=log, creationflags=FLAGS)


def rpc(method, params=None):
    assert SESSION in os.environ["HERDR_SOCKET_PATH"]
    return call(method, params)


def get(pane):
    return rpc("pane.get", {"pane_id": pane["pane_id"]})["pane"]


def read(pane):
    return rpc("pane.read", {"pane_id": pane["pane_id"], "source": "visible",
                             "lines": 60, "format": "text", "strip_ansi": True})["read"]["text"]


def snap():
    return rpc("session.snapshot")["snapshot"]


def side(pane):
    current = snap()
    divider = next(p for p in current["panes"] if p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"
                   and p["workspace_id"] == pane["workspace_id"])
    tabs = [t["tab_id"] for t in current["tabs"] if t["workspace_id"] == pane["workspace_id"]]
    return tabs, divider["tab_id"]


def move(pane, above):
    tabs, divider = side(pane)
    actual = tabs.index(pane["tab_id"]) < tabs.index(divider)
    if actual == above:
        return
    rpc("tab.move", {"tab_id": pane["tab_id"], "insert_index":
                    tabs.index(divider) + (not above)})
    def arrived():
        order, marker = side(pane)
        return (order.index(pane["tab_id"]) < order.index(marker)) == above
    wait(arrived, 4)


def send(pane, text, key="enter"):
    cli("pane", "send-text", pane["pane_id"], text)
    wait(lambda: text in read(pane), 10)
    if key == "codex-submit":
        info = rpc("pane.process_info", {"pane_id": pane["pane_id"]})["process_info"]
        live = get(pane)
        assert live["terminal_id"] == pane["terminal_id"] and live["agent"] == "codex"
        sp.run([str(ROOT.parent / "herdr-phone-panel/runtime/submit-key.exe"), str(info["shell_pid"])],
               creationflags=FLAGS, capture_output=True, timeout=8, check=True)
    elif key:
        cli("pane", "send-keys", pane["pane_id"], key)


def empty(kind, screen):
    if kind == "codex":
        return any(line.strip().startswith("\u203a") for line in screen.splitlines())
    return {"agy": empty_agy_composer, "claude": empty_claude_composer,
            "omp": empty_omp_composer}[kind](screen)


def inspect(pane):
    live = get(pane)
    info = rpc("pane.process_info", {"pane_id": pane["pane_id"]})["process_info"]
    return {"pane_id": pane["pane_id"], "session": parking.live_session(live),
            "agent": live.get("agent"), "status": live.get("agent_status"),
            "process_info": info}


def label_wait(pane, reason):
    return wait(lambda: (p := get(pane)).get("tokens", {}).get("parking_hold") and
                (tag := p.get("state_labels", {}).get(p.get("agent_status"))) and reason in tag and tag)


def run_case(workspace, kind, label, command, *, turn=False, draft=False, probe=False,
             switch=False, restart=False, working=False, child_running=False, background=False):
    if command == "phone":
        args = [shutil.which("node"), str(ROOT / "verify_matrix_phone.mjs"),
                EXE, SESSION, str(RUN), workspace, kind, label]
        proc = sp.run(args, env=ENV, capture_output=True, timeout=110, creationflags=FLAGS)
        if proc.returncode:
            raise RuntimeError(proc.stderr.decode("utf-8", "replace"))
        phone = json.loads(proc.stdout)
        pane = get({"pane_id": phone["paneId"]})
    else:
        pane = cli("tab", "create", "--workspace", workspace, "--cwd", str(RUN),
                   "--label", "TEST-PARK-" + label, "--no-focus")["root_pane"]
    result = {"case": label, "kind": kind}
    child = worker = None
    try:
        if command != "phone":
            wait(lambda: read(pane).strip().endswith(">"))
        if isinstance(command, list):
            cli("agent", "start", "test-park-" + label, "--kind", kind,
                "--pane", pane["pane_id"], "--timeout", "35000", *command)
        elif command != "phone":
            cli("pane", "run", pane["pane_id"], command)
        if kind in ("agy", "claude"):
            def initial_view():
                view = read(pane)
                if empty(kind, view) or "Yes, I trust this folder" in view:
                    return view
            view = wait(initial_view, 45)
            if "Yes, I trust this folder" in view:
                assert str(RUN).lower() in view.lower(), "refuse to approve another directory"
                if kind == "claude" and "❯ No, exit" in view:
                    cli("pane", "send-keys", pane["pane_id"], "down")
                cli("pane", "send-keys", pane["pane_id"], "enter")
        wait(lambda: get(pane).get("agent") == kind and empty(kind, read(pane)), 60)
        if kind == "claude":
            wait(lambda: get(pane).get("agent_status") == "idle" and parking.live_session(get(pane)), 25)
        result["initial"] = inspect(pane)
        if probe:
            (RUN / (label + "-screen.txt")).write_text(read(pane), encoding="utf-8")
            return result
        if turn:
            send(pane, "TEST parking matrix. Reply only OK.", "codex-submit" if kind == "codex" else "enter")
            wait(lambda: parking.live_session(get(pane)), 80)
            def ready():
                current = get(pane)
                sid = parking.live_session(current)
                if sid and current.get("agent_status") not in ("working", "blocked"):
                    return parking.prepare_auto(pane["pane_id"], current, sid)
            before = wait(ready, 55)
            result["seed_session"] = before.get("session_ref", before["session_id"])
            if restart:
                import restart_runtime
                assert SESSION in os.environ["HERDR_SOCKET_PATH"] and before["control"] is False
                restart_result = {"entries": []}
                restart_runtime.restart(before, restart_result, RUN / "restart-codex.json")
                result["restart_checks"] = restart_result["entries"][0]["checks"]
        if switch:
            send(pane, "/model")
            wait(lambda: not empty(kind, read(pane)), 15)
            cli("pane", "send-keys", pane["pane_id"], "down")
            cli("pane", "send-keys", pane["pane_id"], "enter")
            wait(lambda: (latest := ready()) and latest["effective"] != before["effective"], 30)
        if draft:
            send(pane, "TEST DRAFT do not submit", None)
        if child_running:
            child = cli("tab", "create", "--workspace", workspace, "--cwd", str(RUN),
                        "--label", "TEST-PARK-child", "--no-focus")["root_pane"]
            wait(lambda: read(child).strip().endswith(">"))
            cli("pane", "run", child["pane_id"], "Start-Sleep -Seconds 12")
            cli("pane", "report-agent", child["pane_id"], "--source", "custom:matrix-child",
                "--agent", "codex", "--state", "working")
            cli("pane", "report-metadata", child["pane_id"], "--source", "custom:spawn-link",
                "--token", "spawned_by=" + pane["terminal_id"])
            wait(lambda: get(pane).get("tokens", {}).get("child_running"))
        if background:
            (RUN / "claude-bg").mkdir(exist_ok=True)
            task_out = RUN / "matrix-background.output"
            task_out.write_text("TEST task running\n", encoding="utf-8")
            worker = launch("matrix-background", ["powershell.exe", "-NoProfile", "-NonInteractive",
                           "-Command", "Start-Sleep -Seconds 12"])
            save_json(RUN / "claude-bg" / "matrix.json", {
                "pane_id": pane["pane_id"], "session_id": parking.live_session(get(pane)),
                "tasks": [{"id": "matrix", "kind": "shell", "output": str(task_out),
                           "started_at": int(time.time() * 1000)}]})
        def observed_below():
            state = json.loads((RUN / "watcher-state.json").read_text(encoding="utf-8"))
            return any(p["pane_id"] == pane["pane_id"] and not p["above"] for p in state["positions"])
        wait(observed_below)
        move(pane, False)
        wait(observed_below)
        if working:
            send(pane, "TEST parking matrix. Use the shell to run Start-Sleep -Seconds 10, then reply only OK.",
                 "codex-submit" if kind == "codex" else "enter")
            wait(lambda: get(pane).get("agent_status") == "working", 10)
        start = time.monotonic()
        move(pane, True)
        if working:
            result["hold_label"] = label_wait(pane, "等任务跑完")
        if child_running:
            result["hold_label"] = label_wait(pane, "子会话")
            wait(lambda: read(child).strip().endswith(">"), 30)
            cli("pane", "release-agent", child["pane_id"], "--source", "custom:matrix-child",
                "--agent", "codex")
        if background:
            result["hold_label"] = label_wait(pane, "后台任务")
            worker.wait(22)
            task_out.write_text("[exited with code 0]\n", encoding="utf-8")
        if draft:
            result["hold_label"] = label_wait(pane, "草稿")
            cli("pane", "send-keys", pane["pane_id"], "ctrl+u")
            wait(lambda: "TEST DRAFT" not in read(pane), 10)

        def parked():
            live = get(pane)
            if live.get("agent") == "parked-" + kind:
                sid = live.get("tokens", {}).get("parked_session_id")
                if sid:
                    path = RUN / "parked" / (sid + ".json")
                    record = json.loads(path.read_text(encoding="utf-8"))
                    if record.get("status") == "parked":
                        return path, record
        path, journal = wait(parked, 50)
        result["park_seconds"] = round(time.monotonic() - start, 3)
        result["saved_session"] = journal["pane"]["session_id"]
        result["fresh"] = journal["pane"].get("fresh", False)
        result["effective"] = journal["pane"].get("effective")
        result["resume_argv"] = journal["pane"]["resume_argv"]
        move(pane, False)
        def awake():
            row = json.loads(path.read_text(encoding="utf-8"))
            live = get(pane)
            if row["status"] == "awake" and live["agent"] == kind and not live.get("tokens", {}).get("parking_hold") and (
                row["pane"].get("fresh") or parking.live_session(live) == row["pane"].get("session_ref", row["pane"]["session_id"])
            ):
                return row
        after = wait(awake, 100)
        result["after"] = inspect(pane)
        result["wake_argv"] = after["wake_argv"]
        if kind != "codex" or result["fresh"]:
            def check_effective():
                live = get(pane)
                now = parking.prepare_auto(pane["pane_id"], live, parking.live_session(live))
                return now if now["effective"] == result["effective"] else None
            wait(check_effective, 30)
            result["effective_verified"] = result["effective"] is not None
        elif result["effective"] is not None:
            from restart_runtime import config_value
            effective = result["effective"]
            argv = result["after"]["process_info"]["foreground_processes"][0]["argv"]
            assert argv[argv.index("-m") + 1] == effective["model"]
            assert config_value(argv, "model_reasoning_effort") == effective["effort"]
            assert config_value(argv, "service_tier") == effective["service_tier"]
            assert ("--dangerously-bypass-approvals-and-sandbox" in argv) == (
                effective.get("permission_profile", {}).get("type") == "disabled"
                and effective["approval_policy"] == "never")
            result["effective_launch_verified"] = True
        result["passed"] = True
    except Exception as exc:
        result.update(passed=False, error=repr(exc))
        try:
            result["last"] = inspect(pane)
            (RUN / (label + "-failure-screen.txt")).write_text(read(pane), encoding="utf-8")
        except Exception:
            pass
    finally:
        if child:
            rpc("tab.close", {"tab_id": child["tab_id"]})
        if worker and worker.poll() is None:
            worker.wait(20)
        try:
            rpc("tab.close", {"tab_id": pane["tab_id"]})
            result["closed"] = True
        except Exception as exc:
            result["cleanup_error"] = repr(exc)
        save_json(RUN / (label + ".json"), result)
        print(json.dumps({"directory": str(RUN), **{k: result[k] for k in (
            "case", "passed", "park_seconds", "fresh", "effective", "error", "closed"
        ) if k in result}}, ensure_ascii=True), flush=True)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--kind", choices=KINDS, action="append")
    parser.add_argument("--turn", action="store_true")
    parser.add_argument("--full", action="store_true")
    parser.add_argument("--only", action="append")
    args = parser.parse_args()
    RUN.mkdir()
    server = launch("server", [EXE, "--session", SESSION, "server"])
    watcher = None
    try:
        wait(lambda: cli("workspace", "list"))
        pane = cli("workspace", "create", "--cwd", str(RUN), "--label", "debug+dev")["root_pane"]
        sessions = cli("session", "list", "--json")
        socket = next(x["socket_path"] for x in (sessions["sessions"] if isinstance(sessions, dict) else sessions)
                      if x["name"] == SESSION)
        assert SESSION in socket
        os.environ["HERDR_SOCKET_PATH"] = socket
        os.environ["HERDR_PARKING_RUNTIME"] = str(RUN)
        ENV.update(HERDR_SOCKET_PATH=socket, HERDR_ENV="1")
        watcher = launch("watcher", [shutil.which("node"), str(ROOT / "watcher.mjs")])
        wait(lambda: any(p.get("tokens", {}).get("sidebar_separator") == "workspace-retention"
                         for p in snap()["panes"]))
        if args.full:
            assert args.kind and len(args.kind) == 1
            kind = args.kind[0]
            results = []
            def case(name, command, **options):
                if args.only and name not in args.only:
                    return {}
                result = run_case(pane["workspace_id"], kind, kind + "-" + name, command, **options)
                results.append(result)
                save_json(RUN / "results.json", results)
                return result
            case("empty", kind)
            seed = case("direct", kind, turn=True)
            prior_sid = None
            if not seed and args.only and any(v in args.only for v in ("resume", "continue")):
                seed = case("direct", kind, turn=True) if "direct" in args.only else run_case(
                    pane["workspace_id"], kind, kind + "-direct", kind, turn=True)
            if sid := seed.get("seed_session", prior_sid):
                resumed = {"claude": f"claude --resume {sid}", "codex": f"codex resume {sid}",
                           "agy": f"agy --conversation {sid}", "omp": f"omp --resume '{sid}'"}[kind]
                case("resume", resumed)
                if kind == "claude":
                    case("continue", "claude -c")
            if kind == "claude":
                case("flags", "claude --model sonnet --permission-mode bypassPermissions --dangerously-skip-permissions", turn=True)
            if kind == "codex":
                case("flags", "codex -m gpt-6.2-sol -c 'model_reasoning_effort=\"high\"'", turn=True)
            case("herdr", ["--", "--model", "gemini-4-neon-high", "--mode", "auto",
                           "--add-dir", str(RUN)] if kind == "agy" else
                           ["--", "--permission-mode", "bypassPermissions"] if kind == "claude" else [],
                 turn=kind != "omp")
            if kind in ("claude", "codex"):
                case("phone", "phone", turn=True)
            if kind == "agy":
                case("switch", "agy", turn=True, switch=True)
            if kind == "codex":
                case("draft", "codex", draft=True)
                case("restart", "codex", turn=True, restart=True)
            if kind == "claude":
                case("working", "phone", turn=True, working=True)
                case("child", "phone", child_running=True)
                case("background", "phone", background=True)
            return
        with concurrent.futures.ThreadPoolExecutor(max_workers=4 if args.probe else 1) as pool:
            jobs = [pool.submit(run_case, pane["workspace_id"], kind, kind + ("-turn" if args.turn else "-empty"),
                                kind, turn=args.turn, probe=args.probe) for kind in (args.kind or KINDS)]
            save_json(RUN / "results.json", [job.result() for job in jobs])
    finally:
        if watcher and watcher.poll() is None:
            watcher.terminate()
            watcher.wait(10)
        if server.poll() is None:
            cli("server", "stop")
            server.wait(15)


if __name__ == "__main__":
    main()
