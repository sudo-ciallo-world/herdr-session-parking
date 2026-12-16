import unittest
from parking_rpc import read_command


class ParkingRpcTests(unittest.TestCase):
    def test_report_resume_preserves_identity_and_argv(self):
        method, params = read_command(("pane", "report-agent-session", "TEST:p1",
            "--source", "custom:session-parking", "--agent", "parked-omp",
            "--agent-session-id", "TEST", "--seq", "12", "--", "python.exe", "parking.py", "wait"))
        self.assertEqual(method, "pane.report_agent_session")
        self.assertEqual(params["seq"], 12)
        self.assertEqual(params["agent_session_id"], "TEST")
        self.assertEqual(params["resume_argv"], ["python.exe", "parking.py", "wait"])

    def test_metadata_clears_are_schema_flags_not_null_titles(self):
        method, params = read_command(("pane", "report-metadata", "TEST:p1",
            "--source", "TEST", "--clear-title", "--clear-display-agent", "--clear-state-labels",
            "--clear-token", "session_parked", "--token", "model=provider/model", "--state-label", "idle=sleep"))
        self.assertEqual(method, "pane.report_metadata")
        self.assertEqual(params["tokens"], {"session_parked": None, "model": "provider/model"})
        self.assertTrue(params["clear_title"])
        self.assertEqual(params["state_labels"], {"idle": "sleep"})

    def test_unhandled_commands_keep_the_existing_cli_contract(self):
        self.assertIsNone(read_command(("pane", "run", "TEST:p1", "command")))
        self.assertIsNone(read_command(("pane", "report-agent", "TEST:p1", "--new-flag", "x")))
