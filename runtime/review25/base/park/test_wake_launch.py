import unittest
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import wake_launch


class WakeLaunchTests(unittest.TestCase):
    def test_codex_uses_current_program_and_preserves_every_resume_argument(self):
        original = ["old.exe", "resume", "original-session", "-m", "original-model",
                    "-c", "service_tier=\"priority\"", "--sandbox", "workspace-write"]
        pane = {"resume_argv": original}
        with patch.object(wake_launch, "current_codex_executable", return_value="current.exe"):
            self.assertEqual(wake_launch.wake_argv(pane),
                             ["current.exe", "-c", "check_for_update_on_startup=false", *original[1:]])
        self.assertEqual(pane["resume_argv"], original)

    def test_omp_does_not_resolve_or_change_its_saved_program(self):
        pane = {"agent": "omp", "resume_argv": ["omp.exe", "--resume=original.jsonl"]}
        with patch.object(wake_launch, "current_codex_executable") as resolve:
            self.assertEqual(wake_launch.wake_argv(pane), pane["resume_argv"])
        resolve.assert_not_called()

    def test_resolution_failure_does_not_silently_launch_old_codex(self):
        with patch.object(wake_launch, "current_codex_executable", side_effect=RuntimeError("missing")):
            with self.assertRaisesRegex(RuntimeError, "missing"):
                wake_launch.wake_argv({"resume_argv": ["old.exe", "resume", "session"]})

    def test_upgrade_preflight_is_hidden_and_waits_for_shared_preparation(self):
        executable = str(Path(__file__).resolve())
        output = json.dumps({"executable": executable, "behavior_verified": True})
        with patch.object(wake_launch.subprocess, "run",
                          return_value=SimpleNamespace(returncode=0, stdout=output)) as run:
            self.assertEqual(wake_launch.current_codex_executable(), executable)
        self.assertEqual(run.call_args.args[0][-1], "ensure")
        self.assertEqual(run.call_args.args[0][1], str(wake_launch.UPDATER))
        self.assertEqual(run.call_args.kwargs["creationflags"],
                         wake_launch.subprocess.CREATE_NO_WINDOW)
        self.assertEqual(run.call_args.kwargs["timeout"], 12 * 60 * 60 + 100)

    def test_failed_preflight_leaves_the_original_arguments_unchanged(self):
        pane = {"resume_argv": ["old.exe", "resume", "session"]}
        with patch.object(wake_launch.subprocess, "run",
                          return_value=SimpleNamespace(returncode=1, stdout="")):
            with self.assertRaisesRegex(RuntimeError, "remains parked"):
                wake_launch.wake_argv(pane)
        self.assertEqual(pane["resume_argv"], ["old.exe", "resume", "session"])


if __name__ == "__main__":
    unittest.main()
