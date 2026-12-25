import tempfile
from pathlib import Path
from unittest import TestCase
from unittest.mock import Mock, patch

import parking
import parking_state


class ForceParkingTests(TestCase):
    def test_only_simple_identifiable_draft_is_saved(self):
        border = "\u2500" * 30
        screen = "\n".join(["answer", border, "\u276f\u00a0draft", border, "1 shell"])
        self.assertEqual(parking.claude_draft(screen), "draft")
        for invalid in (screen.replace("draft", "[Image #1]"),
                        screen.replace("draft", "draft\nwrapped"), "unidentified"):
            with self.assertRaises(RuntimeError):
                parking.claude_draft(invalid)

    def test_force_requires_exact_terminal_session_and_native_pid(self):
        live = {"terminal_id": "TEST", "agent": "claude",
                "agent_session": {"value": "session"}}
        with patch.object(parking, "herdr", return_value={"pane": live}), \
                patch.object(parking, "park_one") as park:
            for terminal, session in (("other", "session"), ("TEST", "other")):
                with self.assertRaisesRegex(RuntimeError, "identity changed"):
                    parking.force_park_claude("p", terminal, session, 123)
            park.assert_not_called()

    def test_restore_draft_sends_literal_text_without_enter(self):
        border = "\u2500" * 30
        screen = "\n".join([border, "\u276f", border, "auto mode on"])
        pane = {"pane_id": "TEST", "session_id": "session", "saved_draft": "draft"}
        child = Mock()
        child.poll.return_value = None
        live = {"agent": "claude", "agent_session": {"value": "session"}}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(parking, "rebind_pane", return_value=live), \
                patch.object(parking, "hidden_run", return_value=screen), \
                patch.object(parking, "herdr") as api:
            record = {}
            parking.restore_saved_draft(pane, child, record, Path(directory) / "state.json")
            api.assert_called_once_with("pane", "send-text", "TEST", "draft")
            self.assertTrue(record["draft_restored"])
            self.assertFalse(record["draft_submitted"])

    def test_restore_draft_rejects_changed_session(self):
        pane = {"pane_id": "TEST", "session_id": "session", "saved_draft": "draft"}
        child = Mock()
        child.poll.return_value = None
        with patch.object(parking, "rebind_pane", return_value={
                "agent": "claude", "agent_session": {"value": "other"}}), \
                patch.object(parking, "herdr") as api:
            with self.assertRaisesRegex(RuntimeError, "identity changed"):
                parking.restore_saved_draft(pane, child, {}, Path("unused"))
            api.assert_not_called()

    def test_acknowledgement_read_retries_windows_replace_contention(self):
        with patch.object(Path, "read_text", side_effect=[PermissionError(), '{"status":"parked"}']), \
                patch.object(parking_state.time, "sleep"):
            self.assertEqual(parking_state.load_json(Path("TEST")), {"status": "parked"})
