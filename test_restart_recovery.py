import copy
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
import threading
import time
from unittest.mock import Mock, patch

import parking
from parking_state import save_json, state_lock


class RestartRecoveryTests(unittest.TestCase):
    def test_batch_skips_closed_and_ended_records_and_bounds_parallelism(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for index in range(25):
                pane = {**self.pane, "pane_id": f"test:p{index}", "terminal_id": f"term{index}"}
                save_json(root / f"{index:02d}.json", {"status": "exited" if index < 10 else "parked", "pane": pane})
            inventory = [{"pane_id": f"test:p{i}", "terminal_id": f"term{i}"} for i in range(20)]
            active = 0
            peak = 0
            lock = threading.Lock()
            def restore(path):
                nonlocal active, peak
                with lock:
                    active += 1
                    peak = max(peak, active)
                time.sleep(.02 if path.stem != "10" else .1)
                with lock:
                    active -= 1
                return {"restored": True}
            with patch.object(parking, "herdr", return_value={"panes": inventory}) as api, \
                    patch.object(parking, "restore_startup", side_effect=restore) as called:
                results = parking.restore_all(root)
            self.assertEqual(api.call_count, 1)
            self.assertEqual(called.call_count, 10)
            self.assertGreater(peak, 1)
            self.assertLessEqual(peak, 4)
            self.assertEqual(sum(row.get("reason") == "not-parked" for row in results), 10)
            self.assertEqual(sum(row.get("reason") == "pane-closed" for row in results), 5)

    def setUp(self):
        self.pane = {
            "pane_id": "test:p1", "tab_id": "test:t1", "workspace_id": "test",
            "terminal_id": "old-terminal", "cwd": "X:\\projects\\debug+dev",
            "session_id": "TEST-session", "agent": "codex", "label": "old label",
            "process_info": {"shell_pid": 10},
        }
        self.live = {**self.pane, "terminal_id": "new-terminal",
                     "agent": None, "label": "user label"}
        self.info = {"shell_pid": 20, "foreground_processes": [{"pid": 20}]}
        self.api = patch.object(parking, "herdr", side_effect=self.herdr).start()
        self.addCleanup(patch.stopall)

    def herdr(self, *args):
        if args == ("pane", "list"):
            return {"panes": [self.live]}
        if args[:2] == ("pane", "process-info"):
            return {"process_info": self.info}
        raise AssertionError(args)

    def test_new_shell_rebinds_stable_pane_and_preserves_user_label(self):
        parking.rebind_after_restart(self.pane)
        self.assertEqual(self.pane["terminal_id"], "new-terminal")
        self.assertEqual(self.pane["process_info"]["shell_pid"], 20)
        self.assertEqual(self.pane["label"], "user label")

    def test_busy_foreground_never_receives_a_command(self):
        self.info["foreground_processes"] = [{"pid": 30}]
        original = copy.deepcopy(self.pane)
        self.assertIsNone(parking.rebind_after_restart(self.pane))
        self.assertEqual(self.pane, original)

    def test_live_agent_even_without_session_metadata_is_not_replaced(self):
        self.live["agent"] = "codex"
        self.assertIsNone(parking.rebind_after_restart(self.pane))

    def test_changed_session_is_not_replaced(self):
        self.live["agent_session"] = {"value": "unrelated-session"}
        with self.assertRaisesRegex(RuntimeError, "another conversation"):
            parking.rebind_after_restart(self.pane)

    def test_changed_tab_or_cwd_is_refused(self):
        self.live["tab_id"] = "test:t2"
        with self.assertRaisesRegex(RuntimeError, "missing or ambiguous"):
            parking.rebind_after_restart(self.pane)
        self.live["tab_id"] = "test:t1"
        self.live["cwd"] = "F:\\other"
        with self.assertRaisesRegex(RuntimeError, "working directory"):
            parking.rebind_after_restart(self.pane)

    def test_native_waiter_checks_current_shell_ancestry_not_old_pid(self):
        self.info["foreground_processes"] = [{"pid": 30}]
        with patch.object(parking.psutil, "Process") as process:
            process.return_value.parents.return_value = [Mock(pid=20)]
            parking.rebind_after_restart(self.pane, waiter_pid=30)
            self.assertEqual(self.pane["process_info"]["shell_pid"], 20)

    def test_wrong_pane_waiter_is_refused(self):
        with patch.object(parking.psutil, "Process") as process:
            process.return_value.parents.return_value = [Mock(pid=99)]
            with self.assertRaisesRegex(RuntimeError, "current pane shell"):
                parking.rebind_after_restart(self.pane, waiter_pid=30)

    def test_normal_parking_accepts_stopped_original_agent_metadata(self):
        self.pane["native"] = {"pid": 15}
        self.live.update(terminal_id="old-terminal", agent="codex",
                         agent_session={"value": "TEST-session"})
        self.info["foreground_processes"] = [{"pid": 30}]
        with patch.object(parking, "same_process", return_value=False), \
                patch.object(parking.psutil, "Process") as process:
            process.return_value.parents.return_value = [Mock(pid=20)]
            self.assertIsNotNone(parking.rebind_after_restart(self.pane, waiter_pid=30))

    def test_normal_omp_parking_preserves_path_session_identity(self):
        self.pane.update(agent="omp", session_ref="F:\\sessions\\TEST.jsonl", native={"pid": 15})
        self.live.update(terminal_id="old-terminal", agent="omp",
                         agent_session={"value": self.pane["session_ref"]})
        self.info["foreground_processes"] = [{"pid": 30}]
        with patch.object(parking, "same_process", return_value=False), \
                patch.object(parking.psutil, "Process") as process:
            process.return_value.parents.return_value = [Mock(pid=20)]
            self.assertIsNotNone(parking.rebind_after_restart(self.pane, waiter_pid=30))
            self.live["agent_session"]["value"] = "F:\\sessions\\OTHER.jsonl"
            with self.assertRaisesRegex(RuntimeError, "another conversation"):
                parking.rebind_after_restart(self.pane, waiter_pid=30)

    def test_only_exact_crashed_startup_prefix_is_recoverable(self):
        path = Path("F:/test/TEST-session.json")
        command = ("python " + parking.ps_quote(str(parking.ROOT / "parking.py"))
                   + " wait --state " + parking.ps_quote(str(path)))
        trace = (command + "\nMicrosoft.PowerShell.PSConsoleReadLine\n"
                 "RuntimeError: waiter is not owned by the original terminal shell\n"
                 "PS F:\\work> pyth")
        self.assertEqual(parking.interrupted_waiter_input(trace, self.pane, path), "pyth")
        self.assertIsNone(parking.interrupted_waiter_input(
            trace.replace("> pyth", "> my draft"), self.pane, path))
        self.assertIsNone(parking.interrupted_waiter_input(
            trace.replace("PSConsoleReadLine", "Other"), self.pane, path))
        self.assertIsNone(parking.interrupted_waiter_input(
            trace, self.pane, Path("F:/other.json")))

    def test_closed_and_awake_records_are_not_resurrected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            for status in ("awake", "exited"):
                save_json(path, {"status": status, "pane": self.pane})
                self.assertEqual(parking.restore_startup(path)["reason"], "not-parked")
            save_json(path, {"status": "parked", "pane": self.pane})
            with patch.object(parking, "herdr", return_value={"panes": []}):
                self.assertEqual(parking.restore_startup(path)["reason"], "pane-closed")

    def test_shell_draft_is_not_submitted_or_cleared(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            history = Path(directory) / "history.jsonl"
            save_json(history, {})
            record = {"status": "failed", "pane": {
                **self.pane, "thread": {"rollout_path": str(history)}}}
            save_json(path, record)
            with patch.object(parking, "hidden_run", return_value="PS F:\\work> draft"), \
                    patch.object(parking, "reset_shell_console"), \
                    patch.object(parking, "empty_console_prompt", return_value=False):
                self.assertEqual(parking.restore_startup(path)["reason"], "shell-has-input")
            self.assertFalse(any(call.args[:2] in (("pane", "send-keys"), ("pane", "run"))
                                 for call in self.api.call_args_list))
            self.assertEqual(json.loads(path.read_text()), record)

    def test_crashed_waiter_uses_actual_console_when_vt_view_is_stale(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            history = Path(directory) / "history.jsonl"
            save_json(history, {})
            pane = {**self.pane, "thread": {"rollout_path": str(history)}}
            save_json(path, {"status": "failed", "pane": pane, "family": []})
            command = ("python " + parking.ps_quote(str(parking.ROOT / "parking.py"))
                       + " wait --state " + parking.ps_quote(str(path)))
            trace = (command + "\nTEST-session\nMicrosoft.PowerShell.PSConsoleReadLine\n"
                     "RuntimeError: waiter is not owned by the original terminal shell\n"
                     "PS F:\\work> pyth")

            def api(*args):
                if args[:2] == ("pane", "send-keys"):
                    self.assertEqual(args[3], "ctrl+c")
                    return {}
                if args[:2] == ("pane", "run"):
                    record = json.loads(path.read_text())
                    record.update(status="parked", waiter={"pid": 30})
                    save_json(path, record)
                    return {}
                return self.herdr(*args)

            with patch.object(parking, "herdr", side_effect=api), \
                    patch.object(parking, "hidden_run", return_value=trace), \
                    patch.object(parking, "reset_shell_console"), \
                    patch.object(parking, "empty_console_prompt", return_value=True) as console, \
                    patch.object(parking, "same_process", return_value=True), \
                    patch.object(parking, "audit_one"), patch.object(parking.time, "sleep"):
                self.assertTrue(parking.restore_startup(path)["restored"])
                console.assert_called_once()
            self.assertEqual(json.loads(path.read_text())["interrupted_startup"]["input"], "pyth")

    def test_persisted_resume_uses_plain_command_name(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            history = Path(directory) / "history.jsonl"
            save_json(history, {})
            pane = {**self.pane, "title": "TEST", "resume_argv": ["test", "TEST-session"],
                    "thread": {"rollout_path": str(history)}}
            save_json(path, {"status": "starting", "pane": pane})
            with patch.object(parking, "rebind_after_restart", return_value=self.live), \
                    patch.object(parking, "identity", return_value={"pid": 30}), \
                    patch.object(parking, "herdr") as api, \
                    patch.object(parking, "metadata"), \
                    patch.object(parking, "console_line_mode"), \
                    patch("builtins.input", side_effect=EOFError), redirect_stdout(io.StringIO()):
                parking.run_owned_waiter(path)
            args = next(call.args for call in api.call_args_list
                        if call.args[:2] == ("pane", "report-agent-session"))
            command = args[args.index("--") + 1]
            self.assertEqual(command, Path(parking.sys.executable).name)

    def test_waiter_lock_prevents_duplicate_and_releases_on_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            with state_lock(path, "waiter") as first:
                self.assertTrue(first)
                with state_lock(path, "waiter") as second:
                    self.assertFalse(second)
            with state_lock(path, "waiter") as third:
                self.assertTrue(third)

    def test_failed_atomic_replace_keeps_previous_journal(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "saved.json"
            save_json(path, {"status": "parked"})
            with patch.object(Path, "replace", side_effect=OSError("disk error")):
                with self.assertRaises(OSError):
                    save_json(path, {"status": "awake"})
            self.assertEqual(json.loads(path.read_text()), {"status": "parked"})
            self.assertEqual(list(Path(directory).glob("*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
