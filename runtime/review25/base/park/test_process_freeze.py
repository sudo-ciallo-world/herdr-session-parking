import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import psutil

import process_freeze as freeze


class ProcessFreezeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="herdr-freeze-test-")
        self.runtime_patch = patch.object(freeze, "RUNTIME", Path(self.directory.name))
        self.runtime_patch.start()
        self.process = None
        self.calls = []
        self.fail_metadata = False
        self.shell_foreground = False
        self.pane = {
            "pane_id": "test:p1", "terminal_id": "term_TEST123", "tab_id": "test:t1",
            "workspace_id": "test", "agent": "codex", "agent_status": "blocked",
            "title": "TEST waiting question", "display_agent": "phone-codex-test",
            "state_labels": {"blocked": "TEST waiting"}, "tokens": {"user_label": "keep"},
            "agent_session": {"agent": "codex", "source": "custom:test",
                              "kind": "id", "value": "test-session"},
        }
        self.original = copy.deepcopy(self.pane)
        self.herdr_patch = patch.object(freeze, "herdr", self.herdr)
        self.herdr_patch.start()

    def tearDown(self):
        if self.process:
            try:
                processes = [psutil.Process(self.process.pid), *psutil.Process(self.process.pid).children(recursive=True)]
            except psutil.NoSuchProcess:
                processes = []
            for process in reversed(processes):
                try:
                    process.resume()
                    process.terminate()
                except psutil.NoSuchProcess:
                    pass
            psutil.wait_procs(processes, timeout=5)
            self.process.wait(timeout=5)
        self.herdr_patch.stop()
        self.runtime_patch.stop()
        self.directory.cleanup()

    def start(self, protected_child=False):
        code = (
            "import os,subprocess,sys,time;"
            "child=subprocess.Popen([sys.executable,'-c',"
            "'import pathlib,sys,time;pathlib.Path(sys.argv[1]).write_text(chr(49));time.sleep(120)',"
            "os.environ['PARKING_TEST_READY'],"
            "os.environ.get('PARKING_TEST_CHILD_LABEL','')],"
            "creationflags=subprocess.CREATE_NO_WINDOW,"
            "stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);"
            "time.sleep(120)"
        )
        ready = Path(self.directory.name) / "child-ready"
        env = dict(os.environ, PARKING_TEST_CHILD_LABEL="runtime-host" if protected_child else "",
                   PARKING_TEST_READY=str(ready))
        self.process = subprocess.Popen(
            [sys.executable, "-c", code], env=env, creationflags=subprocess.CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        root = psutil.Process(self.process.pid)
        deadline = time.monotonic() + 15
        while not ready.is_file() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(ready.is_file(), "test child finished startup")
        self.child = next(process for process in root.children()
                          if process.name().lower() == Path(sys.executable).name.lower())
        return root

    def herdr(self, *args):
        self.calls.append(args)
        if args[:2] == ("pane", "get"):
            return {"pane": copy.deepcopy(self.pane)}
        if args[:2] == ("pane", "list"):
            return {"panes": [copy.deepcopy(self.pane)]}
        if args[:2] == ("pane", "process-info"):
            return {"process_info": {
                "shell_pid": os.getpid(),
                "foreground_processes": [{"pid": os.getpid() if self.shell_foreground else self.process.pid}],
            }}
        if args[:2] == ("pane", "report-agent"):
            self.pane["agent"] = args[args.index("--agent") + 1]
            self.pane["agent_status"] = args[args.index("--state") + 1]
            return {}
        if args[:2] == ("pane", "report-metadata"):
            if self.fail_metadata and "--token" in args:
                self.fail_metadata = False
                raise RuntimeError("TEST metadata write failed")
            for index, arg in enumerate(args):
                if arg == "--token":
                    key, _, value = args[index + 1].partition("=")
                    self.pane["tokens"][key] = value
                elif arg == "--clear-token":
                    self.pane["tokens"].pop(args[index + 1], None)
                elif arg == "--display-agent":
                    self.pane["display_agent"] = args[index + 1]
                elif arg == "--title":
                    self.pane["title"] = args[index + 1]
            return {}
        if args[:2] == ("pane", "release-agent"):
            return {}
        self.fail("unexpected terminal action: " + repr(args))

    def park(self):
        session = (self.pane.get("agent_session") or {}).get("value")
        return freeze.freeze_pane(self.pane["pane_id"], self.pane["terminal_id"], session, "TEST")

    def test_blocked_phone_codex_freezes_and_resumes_identical_processes(self):
        root = self.start()
        result = self.park()
        self.assertEqual(result["mode"], "frozen")
        self.assertEqual(root.status(), psutil.STATUS_STOPPED)
        self.assertEqual(self.child.status(), psutil.STATUS_STOPPED)
        self.assertEqual(self.pane["tokens"]["park_mode"], "frozen")
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)
        self.assertNotEqual(self.child.status(), psutil.STATUS_STOPPED)
        for key in ("agent", "agent_status", "title", "display_agent", "agent_session", "tokens"):
            self.assertEqual(self.pane[key], self.original[key], key)

    def test_idle_agent_without_session_or_adapter_can_freeze(self):
        self.start()
        self.pane.update(agent="new-agent", agent_status="idle")
        self.pane.pop("agent_session")
        self.assertEqual(self.park()["mode"], "frozen")
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertEqual(self.pane["agent"], "new-agent")

    def test_shell_foreground_group_resolves_its_single_agent_child(self):
        root = self.start()
        self.shell_foreground = True
        self.assertEqual(self.park()["mode"], "frozen")
        self.assertEqual(root.status(), psutil.STATUS_STOPPED)
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)

    def test_working_agent_and_changed_session_are_not_suspended(self):
        root = self.start()
        self.pane["agent_status"] = "working"
        with self.assertRaisesRegex(RuntimeError, "waiting-for-task"):
            self.park()
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)
        self.pane["agent_status"] = "blocked"
        with self.assertRaisesRegex(RuntimeError, "identity changed"):
            freeze.freeze_pane("test:p1", "term_TEST123", "wrong-session", "TEST")
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)

    def test_reporting_failure_rolls_back_every_suspended_process(self):
        root = self.start()
        self.fail_metadata = True
        with self.assertRaisesRegex(RuntimeError, "TEST metadata"):
            self.park()
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)
        self.assertNotEqual(self.child.status(), psutil.STATUS_STOPPED)
        record = json.loads(freeze.state_path(self.pane["terminal_id"]).read_text())
        self.assertEqual(record["status"], "failed")

    def test_already_suspended_child_is_not_resumed_by_us(self):
        self.start()
        self.child.suspend()
        self.park()
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertEqual(self.child.status(), psutil.STATUS_STOPPED)

    def test_io_wait_status_does_not_override_successful_native_suspend(self):
        root = self.start()
        with patch.object(psutil.Process, "status", return_value=psutil.STATUS_RUNNING):
            self.assertEqual(self.park()["mode"], "frozen")
        self.assertEqual(root.status(), psutil.STATUS_STOPPED)
        record = json.loads(freeze.state_path(self.pane["terminal_id"]).read_text())
        self.assertTrue(all(item["suspend_ack"] == "NtSuspendProcess:success"
                            for item in record["suspended"]))
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)

    def test_shared_runtime_subtree_is_never_suspended(self):
        root = self.start(protected_child=True)
        family, protected = freeze.safe_family(freeze.identity(root))
        self.assertIn(self.child.pid, protected, repr(self.child.cmdline()))
        self.assertNotIn(self.child.pid, [item["pid"] for item in family])
        self.park()
        self.assertEqual(root.status(), psutil.STATUS_STOPPED)
        self.assertNotEqual(self.child.status(), psutil.STATUS_STOPPED)
        record = json.loads(freeze.state_path(self.pane["terminal_id"]).read_text())
        self.assertIn(self.child.pid, record["protected_children"])
        freeze.thaw(freeze.state_path(self.pane["terminal_id"]))
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)

    def test_protection_foreground_is_refused_without_touching_it(self):
        root = self.start()
        with patch.object(freeze, "PROTECTED") as protection:
            protection.search.return_value = True
            with self.assertRaisesRegex(RuntimeError, "protected foreground"):
                self.park()
        self.assertNotEqual(root.status(), psutil.STATUS_STOPPED)


if __name__ == "__main__":
    unittest.main()
