import sys
import unittest
from unittest.mock import MagicMock, patch

import parking
import inspect_runtime


class NativeSnapshotTests(unittest.TestCase):
    def test_new_session_matches_the_foreground_process_itself(self):
        pane = {"pane_id": "test:p1", "agent": "codex",
                "agent_session": {"value": "new-session"}}
        native = {"pid": 123, "name": "codex.exe", "exe": sys.executable,
                  "argv": [sys.executable, "resume", "old-session"]}
        helper = {"pid": 124, "name": "codex.exe", "exe": sys.executable,
                  "argv": [sys.executable, "app-server", "--listen", "stdio://"]}
        info = {"shell_pid": 100, "foreground_processes": [{"pid": 123}]}
        row = {"id": "new-session", "rollout_path": "fixture.jsonl",
               "model": "model", "reasoning_effort": "high", "model_provider": "provider",
               "approval_mode": "never", "sandbox_policy": "{}"}
        connection = MagicMock()
        connection.execute.return_value.fetchone.return_value = row
        process = MagicMock(pid=123)
        process.parents.return_value = [MagicMock(pid=100)]
        state = {"settings": {}, "context": {}, "lifecycle": {"type": "task_complete"},
                 "pending_questions": []}

        def herdr(*args):
            return {"panes": [pane]} if args[:2] == ("pane", "list") else {"process_info": info}

        with patch.object(inspect_runtime, "herdr", side_effect=herdr), \
                patch.object(inspect_runtime, "native_processes", return_value=[native, helper]), \
                patch.object(inspect_runtime, "hidden_run", return_value="\u203a Ask Codex to do anything"), \
                patch.object(inspect_runtime, "session_state", return_value=state), \
                patch.object(inspect_runtime, "configured_submit_key", return_value="enter"), \
                patch.object(inspect_runtime.sqlite3, "connect", return_value=connection), \
                patch.object(inspect_runtime.psutil, "Process", return_value=process):
            result = inspect_runtime.snapshot("control", target_panes=["test:p1"])
        self.assertEqual(result["panes"][0]["native"]["pid"], 123)
        self.assertEqual(result["panes"][0]["session_id"], "new-session")


if __name__ == "__main__":
    unittest.main()
