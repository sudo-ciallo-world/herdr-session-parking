import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import parking
import process_freeze


class AutoParkingTests(unittest.TestCase):
    def setUp(self):
        self.live = {"terminal_id": "term_TEST", "agent": "codex",
                     "agent_session": {"value": "test-session"}}
        self.herdr = patch.object(parking, "herdr", return_value={"pane": self.live})
        self.herdr.start()
        self.addCleanup(self.herdr.stop)

    def test_final_position_guard_refuses_below_and_unknown_workspace(self):
        pane = {"terminal_id": "term_TEST", "require_above_retention": True}
        live = {"terminal_id": "term_TEST", "workspace_id": "w", "tab_id": "agent"}
        marker = {"terminal_id": "marker", "workspace_id": "w", "tab_id": "marker",
                  "tokens": {"sidebar_separator": "workspace-retention"}}
        snap = {"panes": [live, marker], "tabs": [
            {"workspace_id": "w", "tab_id": t} for t in ("marker", "agent")]}
        with patch.object(parking, "herdr", return_value={"snapshot": snap}):
            with self.assertRaisesRegex(RuntimeError, "not above"):
                parking.verify_retained(pane)
            snap["tabs"].reverse()
            parking.verify_retained(pane)
            snap["panes"].remove(marker)
            with self.assertRaisesRegex(RuntimeError, "not above"):
                parking.verify_retained(pane)

    def test_manual_parking_keeps_its_original_contract(self):
        with patch.object(parking, "herdr") as api:
            parking.verify_retained({"terminal_id": "term_TEST"})
            api.assert_not_called()

    def call(self, mode="auto"):
        with contextlib.redirect_stdout(io.StringIO()):
            parking.auto_park("test:p1", "term_TEST", "test-session", mode)

    def test_blocked_mode_does_not_prepare_or_stop_a_restartable_agent(self):
        with patch.object(parking, "prepare_auto") as prepare, \
                patch.object(process_freeze, "freeze_pane", return_value={"mode": "frozen"}) as freeze:
            self.call("freeze")
        prepare.assert_not_called()
        freeze.assert_called_once()

    def test_failed_preflight_leaves_the_agent_interactive(self):
        for error in (RuntimeError("unsupported OMP launch"), AttributeError("missing setting"),
                      RuntimeError("composer draft must be preserved before parking")):
            with self.subTest(error=type(error).__name__), \
                    patch.object(parking, "prepare_auto", side_effect=error), \
                    patch.object(parking, "park_one") as park, \
                    patch.object(process_freeze, "freeze_pane", return_value={"mode": "frozen"}) as freeze:
                with self.assertRaises(type(error)):
                    self.call()
                park.assert_not_called()
                freeze.assert_not_called()

    def test_existing_saved_session_path_still_stops_and_saves_normally(self):
        pane = {"session_id": "test-session"}
        with patch.object(parking, "prepare_auto", return_value=pane), \
                patch.object(parking, "park_one") as park, \
                patch.object(process_freeze, "freeze_pane") as freeze:
            self.call()
        park.assert_called_once_with(pane)
        freeze.assert_not_called()

    def test_failure_after_process_stop_remains_a_recovery_error(self):
        with patch.object(parking, "prepare_auto", return_value={"session_id": "test-session"}), \
                patch.object(parking, "park_one", side_effect=RuntimeError("waiter startup failed")), \
                patch.object(process_freeze, "freeze_pane") as freeze:
            with self.assertRaisesRegex(RuntimeError, "waiter startup"):
                self.call()
        freeze.assert_not_called()

    def test_changed_target_is_refused_before_any_parking_action(self):
        self.live["terminal_id"] = "term_CHANGED"
        with patch.object(parking, "prepare_auto") as prepare, \
                patch.object(process_freeze, "freeze_pane") as freeze:
            with self.assertRaisesRegex(RuntimeError, "identity changed"):
                self.call()
        prepare.assert_not_called()
        freeze.assert_not_called()

    def test_generic_agents_without_session_metadata_can_freeze(self):
        for missing in (False, True):
            with self.subTest(missing=missing):
                self.live["agent"] = "claude"
                if missing:
                    self.live.pop("agent_session", None)
                else:
                    self.live["agent_session"] = None
                with patch.object(parking, "prepare_auto") as prepare, \
                        patch.object(process_freeze, "freeze_pane",
                                     return_value={"mode": "frozen"}) as freeze, \
                        contextlib.redirect_stdout(io.StringIO()):
                    parking.auto_park("test:p1", "term_TEST", None, "freeze")
                prepare.assert_not_called()
                freeze.assert_called_once_with(
                    "test:p1", "term_TEST", None, "preserve-live-Agent-state")

    def test_stale_stopping_journal_does_not_skip_the_live_agent(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            path.write_text(json.dumps({"status": "stopping", "family": []}))
            pane = {"pane_id": "test:p1", "terminal_id": "term_TEST",
                    "session_id": "test-session", "native": {"pid": 123},
                    "parking_path": str(path)}
            with patch.object(parking, "same_process", return_value=True), \
                    patch.object(parking, "verify_idle"), \
                    patch.object(parking, "safe_family",
                                 side_effect=RuntimeError("fresh family selected")) as family:
                with self.assertRaisesRegex(RuntimeError, "fresh family selected"):
                    parking.park_one(pane)
            family.assert_called_once_with(pane["native"])

    def test_other_agents_preserve_an_absent_second_row_title(self):
        for agent in ("claude", "omp"):
            with self.subTest(agent=agent), patch.object(parking, "herdr") as report:
                parking.restore_agent_metadata({
                    "agent": agent, "pane_id": "test:p1",
                    "terminal_title_stripped": "generic harness",
                })
                self.assertIn("--clear-title", report.call_args.args)
                self.assertNotIn("--title", report.call_args.args)


if __name__ == "__main__":
    unittest.main()


class HungShell20261130(unittest.TestCase):
    def fake(self, age, workers):
        import parking
        worker = [Mock(**{"name.return_value": "curl.exe"})] if workers else []
        shell = Mock(**{"name.return_value": "bash.exe",
                        "cmdline.return_value": ["bash.exe", "-c", "source shell-snapshots/x.sh"],
                        "create_time.return_value": 1000.0,
                        "children.return_value": worker + [Mock(**{"name.return_value": "conhost.exe"})]})
        claude = Mock(**{"children.return_value": [shell]})
        with patch.object(parking.psutil, "Process", return_value=claude):
            return parking.hung_claude_shells(1, samples=2, gap=0, now=1000.0 + age)

    def test_old_empty_shell_is_hung(self):
        self.assertTrue(self.fake(age=3600, workers=False))

    def test_shell_with_worker_is_not_hung(self):
        self.assertFalse(self.fake(age=3600, workers=True))

    def test_young_shell_is_not_hung(self):
        self.assertFalse(self.fake(age=60, workers=False))
