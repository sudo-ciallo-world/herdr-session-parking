import agent_adapters
import json
from pathlib import Path
import tempfile
import unittest

from agent_adapters import (claude_resume, claude_state, empty_claude_composer,
                            verify_omp, omp_resume, omp_settings, prepare_omp)
from unittest.mock import patch, Mock


SID = "db75eeb3-5f79-4a09-9f8c-488a6b7a3da9"
BORDER = "\u2500" * 30
CLAUDE = "\n".join(["answer", BORDER, "\u276f", BORDER, "Opus 5.5 effort:high",
                    "auto mode on"])


class AdapterTests(unittest.TestCase):
    def test_omp_launch_whitelist_preserves_plan_and_replaces_old_identity(self):
        settings = {"model": "provider/current", "effort": "high"}
        for args in ([], ["--resume=old"], ["--resume=current"], ["--plan-yolo"]):
            result = omp_resume(["omp.exe", *args], "current", settings, "F:/test")
            self.assertIn("--resume=current", result)
            self.assertIn("--model=provider/current", result)
            self.assertIn("--thinking=high", result)
            self.assertEqual("--plan-yolo" in result, "--plan-yolo" in args)
        for args in (["prompt"], ["--restore=old"], ["--unknown"], ["--model"],
                     ["--api-key=secret"], ["--print"], ["--no-session"]):
            with self.subTest(args=args), self.assertRaises(RuntimeError):
                omp_resume(["omp.exe", *args], "current", settings, "F:/test")

    def test_omp_current_row_is_not_next_execution(self):
        screen = "执行 [推理: medium] 当前 | provider/gemini\n下次执行 [推理: high] | provider/deepseek"
        self.assertEqual(omp_settings(screen), {"model": "provider/gemini", "effort": "medium"})
        with self.assertRaises(RuntimeError):
            omp_settings(screen.splitlines()[1])

    def test_omp_current_thinking_accepts_explicit_suffix(self):
        current = "[推理: high（已设定）] 当前 | a/b"
        following = "下次执行 [推理: low（已设定）] | c/d"
        self.assertEqual(omp_settings(current + "\n" + following),
                         {"model": "a/b", "effort": "high"})
        with self.assertRaises(RuntimeError):
            omp_settings(following)

    def test_omp_auto_is_only_the_thinking_segment(self):
        current = "执行 [推理: medium] 当前 | provider/model"
        for footer, level in [
            ("π ▶ ⬢ Gemini · ◑ med ▶ 📁 auto-foo ▶ 🆔 test", "medium"),
            ("π ▶ ⬢ auto model · ◑ med ▶ 📁 test", "medium"),
            ("π ▶ ⬢ Gemini auto · ◑ med ▶ 📁 auto", "medium"),
            ("π ▶ ⬢ Gemini · ◑ auto ▶ 📁 test", "auto"),
            ("π ▶ ⬢ Gemini · ⟳ auto ▶ 📁 test", "auto"),
            ("π ▶ ⬢ Gemini · ◑ med ▶ 📁 x · ⟳ auto ▶ 🆔 test", "medium"),
        ]:
            with self.subTest(footer=footer):
                self.assertEqual(omp_settings(current + "\n" + footer)["effort"], level)

    def test_omp_header_cwd_and_missing_history_fail_before_stopping(self):
        with tempfile.TemporaryDirectory() as directory:
            history = Path(directory) / "session.jsonl"
            live = {"cwd": directory, "_screen": "执行 [推理: low] 当前 | provider/model"}
            with patch("agent_adapters.native_process", return_value=(Mock(), ["omp.exe"])):
                with self.assertRaisesRegex(RuntimeError, "empty session"):
                    prepare_omp(live, str(history), {}, lambda p: {})
                for header in ({"id": "bad", "cwd": directory}, {"id": SID, "cwd": "F:/other"}):
                    history.write_text(json.dumps({"type": "session", **header}))
                    with self.assertRaises(RuntimeError):
                        prepare_omp(live, str(history), {}, lambda p: {})
                history.write_text(json.dumps({"type": "session", "id": SID, "cwd": directory}))
                self.assertEqual(prepare_omp(live, str(history), {}, lambda p: {})["session_id"], SID)

    def test_omp_aborted_turn_is_restartable_but_tools_and_drafts_are_not(self):
        with tempfile.TemporaryDirectory() as directory:
            history = Path(directory) / "session.jsonl"
            pane = {"thread": {"rollout_path": str(history)}}
            screen = "\u03c0 model high\n\u2570\u2500"
            for reason in ("stop", "aborted"):
                history.write_text(json.dumps({"type": "message", "message":
                    {"role": "assistant", "stopReason": reason}}))
                verify_omp(pane, screen)
                with self.assertRaises(RuntimeError):
                    verify_omp(pane, screen.replace("\u2570", "draft\n\u2570"))
                verify_omp(pane, "Explanation: background task, running shell, 2 shells\n" + screen)
            history.write_text(json.dumps({"type": "message", "message":
                {"role": "assistant", "stopReason": "toolUse"}}))
            with self.assertRaises(RuntimeError):
                verify_omp(pane, screen)

    def test_omp_native_background_work_still_blocks(self):
        screen = "\u03c0 model high\n\u2570\u2500"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "session.jsonl"
            path.write_text(json.dumps({"type": "session", "id": SID}))
            pane = {"thread": {"rollout_path": str(path)}, "session_id": SID,
                    "cwd": directory, "native": {"pid": 123, "exe": "omp.exe"}}
            with patch("agent_adapters.psutil.Process", return_value=Mock(pid=123)), \
                    patch("process_control.safe_family") as family, \
                    patch("agent_adapters.subprocess.run") as inventory:
                family.return_value = ([{"pid": 123, "name": "omp.exe"},
                                        {"pid": 124, "name": "bash.exe"}], [])
                with self.assertRaisesRegex(RuntimeError, "background shell"):
                    verify_omp(pane, screen)
                family.return_value = ([{"pid": 123, "name": "omp.exe"}], [])
                for state in ("running", "starting", "restarting"):
                    inventory.return_value = Mock(returncode=0, stdout=json.dumps([
                        {"daemons": [{"owner": SID, "state": state}]}]))
                    with self.subTest(state=state), self.assertRaisesRegex(RuntimeError, "owns background"):
                        verify_omp(pane, screen)
                inventory.return_value = Mock(returncode=0, stdout=json.dumps([
                    {"daemons": [{"owner": "other-session", "state": "running"},
                                 {"owner": SID, "state": "exited"}]}]))
                verify_omp(pane, "background task\nrunning shell\n2 shells\n" + screen)
                inventory.return_value = Mock(returncode=0, stdout=json.dumps(
                    {"daemon": {"pid": 1}, "reports": []}))
                verify_omp(pane, screen)
                inventory.return_value = Mock(returncode=0, stdout=json.dumps(
                    {"reports": [{"daemons": [{"owner": SID, "state": "running"}]}]}))
                with self.assertRaisesRegex(RuntimeError, "owns background"):
                    verify_omp(pane, screen)
                inventory.return_value = Mock(returncode=0, stdout='{"reports":[{}]}')
                with self.assertRaisesRegex(RuntimeError, "inventory is unavailable"):
                    verify_omp(pane, screen)
                inventory.return_value = Mock(returncode=1, stdout="")
                with self.assertRaisesRegex(RuntimeError, "inventory is unavailable"):
                    verify_omp(pane, screen)

    def test_claude_empty_composer_and_wrapped_drafts(self):
        self.assertTrue(empty_claude_composer(CLAUDE))
        for screen in (
            CLAUDE.replace("\u276f", "\u276f draft"),
            CLAUDE.replace("\u276f\n", "\u276f\nwrapped draft\n"),
            CLAUDE.replace("answer", "[Image #1]"),
            CLAUDE + " \u00b7 2 shells",
            "answer only", "\u276f\n" + BORDER,
        ):
            with self.subTest(screen=screen):
                self.assertFalse(empty_claude_composer(screen))

    def test_claude_clear_resumes_current_identity_and_runtime_settings(self):
        settings = {"model": "claude-opus-5-5", "effort": "high", "permission_mode": "auto"}
        argv = claude_resume(["claude.exe", "--resume", "6854e70e-65cc-4a47-9f62-f907a32cb27a",
                              "--model", "old-model", "--dangerously-skip-permissions",
                              "--name", "TEST manual name"], SID, settings)
        self.assertEqual(argv, ["claude.exe", "--resume", SID, "--name", "TEST manual name",
                                "--model", settings["model"], "--effort", "high",
                                "--permission-mode", "auto"])
        self.assertNotIn("--", argv)

    def test_claude_wake_prompt_after_separator_is_dropped(self):
        settings = {"model": "TEST", "effort": "medium", "permission_mode": "bypassPermissions"}
        argv = claude_resume(["claude.exe", "--resume", SID, "--model", "TEST", "--effort", "medium",
                              "--permission-mode", "bypassPermissions", "--", "TEST woken prompt"],
                             SID, settings)
        self.assertEqual(argv, ["claude.exe", "--resume", SID, "--model", "TEST", "--effort", "medium",
                                "--permission-mode", "bypassPermissions"])

    def test_claude_unknown_options_or_old_prompts_never_get_replayed(self):
        settings = {"model": "TEST", "effort": "high", "permission_mode": "auto"}
        for extra in (["old task"], ["--fork-session"], ["--background"], ["--print"],
                      ["--settings", '{"env":{"SECRET":"TEST"}}']):
            with self.subTest(extra=extra), self.assertRaises(RuntimeError):
                claude_resume(["claude.exe", "--resume", SID, *extra], SID, settings)

    def test_claude_transcript_uses_main_session_and_end_turn(self):
        rows = [
            {"type": "user", "sessionId": SID, "permissionMode": "auto", "message": {}},
            {"type": "api-request", "sessionId": SID,
             "params": {"model": "TEST", "output_config": {"effort": "high"}}},
            {"type": "assistant", "sessionId": SID, "message": {"stop_reason": "end_turn"}},
            {"type": "assistant", "sessionId": SID, "isSidechain": True,
             "message": {"stop_reason": "tool_use", "model": "other"}},
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.jsonl"
            path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
            state = claude_state(path, SID)
            self.assertTrue(state["complete"])
            self.assertEqual(state["model"], "TEST")
            self.assertEqual(state["effort"], "high")
            self.assertEqual(state["permission_mode"], "auto")
            rows.append({"type": "user", "sessionId": SID, "message": {}})
            path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
            self.assertFalse(claude_state(path, SID)["complete"])

    def test_omp_empty_new_session_is_restartable_but_drafts_are_not(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.jsonl"
            path.write_text(json.dumps({"type": "session", "id": SID}), encoding="utf-8")
            pane = {"thread": {"rollout_path": str(path)}}
            verify_omp(pane, "\u03c0 model high\n\u2570\u2500")
            with self.assertRaisesRegex(RuntimeError, "composer"):
                verify_omp(pane, "\u03c0 model high\ndraft\n\u2570\u2500")
            path.write_text(json.dumps({"type": "message", "message": {"role": "user"}}),
                            encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "complete"):
                verify_omp(pane, "\u03c0 model high\n\u2570\u2500")

    def test_power_cut_nul_line_does_not_block_an_idle_history(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "history.jsonl"
            good = [{"type": "user", "sessionId": SID, "message": {"content": "q"}},
                    {"type": "assistant", "sessionId": SID, "message": {"stop_reason": "end_turn", "model": "m"}}]
            path.write_bytes(json.dumps(good[0]).encode() + b"\n" + b"\0" * 499 + b"\n"
                             + b'{"type":"user","sess\n' + json.dumps(good[1]).encode() + b"\n")
            self.assertTrue(claude_state(path, SID)["complete"])

    def test_missing_bottom_rule_needs_the_footer_right_below(self):
        footer = "  F:\\work · Opus 5.5 (medium) · ctx 164.0k/1.0M · x"
        self.assertTrue(empty_claude_composer("\n".join(["a", BORDER, "\u276f", footer])))
        self.assertTrue(empty_claude_composer("\n".join(["a", BORDER, "\u276f", "\u2500\u2500", footer])))
        for lines in (["a", BORDER, "\u276f draft", footer], ["a", BORDER, "\u276f", "wrapped", footer],
                      ["a", "\u276f", footer], ["a", BORDER, "\u276f", "  something else"],
                      ["a", BORDER, "\u276f", footer, "1 shell still running"]):
            with self.subTest(lines=lines):
                self.assertFalse(empty_claude_composer("\n".join(lines)))

if __name__ == "__main__":
    unittest.main()


class ComposerResidue20261130(unittest.TestCase):
    BORDER = "─" * 40

    def claude(self, prompt_line, extra=""):
        return "\n".join(["● done", extra, self.BORDER, prompt_line, self.BORDER, "  status"])

    def test_scrolled_viewport_is_reported_specifically(self):
        self.assertEqual(agent_adapters.claude_composer_problem("● old output\nmore"),
                         "Claude composer is not on screen")

    def test_terminal_residue_counts_as_empty(self):
        self.assertIsNone(agent_adapters.claude_composer_problem(self.claude("❯ 6;168t")))
        self.assertTrue(agent_adapters.empty_agy_composer(
            "\n".join(["x", self.BORDER, "> 6;168t", self.BORDER, "status"])))

    def test_real_text_is_still_a_draft(self):
        self.assertEqual(agent_adapters.claude_composer_problem(self.claude("❯ hello")),
                         "Claude composer has a draft")
        self.assertFalse(agent_adapters.empty_agy_composer(
            "\n".join(["x", self.BORDER, "> hello", self.BORDER, "status"])))

    def test_terminal_colour_reply_is_not_a_draft(self):
        reply = "]11;rgb:0c0c/0c0c/0c0c"
        for text, empty in ((reply, True), (reply + " hello", False), ("rgb:0c0c", False), ("26;2$y", True), ("26;2$y hello", False)):
            with self.subTest(text=text):
                self.assertEqual(agent_adapters.empty_agy_composer(
                    "\n".join(["x", self.BORDER, "> " + text, self.BORDER, "status"])), empty)

    def test_background_shell_is_reported_specifically(self):
        screen = self.claude("❯") + "\n  bypass permissions on · 1 shell"
        self.assertEqual(agent_adapters.claude_composer_problem(screen),
                         "Claude has background shells still running")


class AgyResumeTests(unittest.TestCase):
    def test_preserves_skip_permissions_sandbox_and_safe_value_options(self):
        effective = {"model": "Gemini 4 Neon", "effort": "medium", "mode": "auto"}
        argv = agent_adapters.agy_resume(
            "agy.exe",
            ["--settings", "dark-base.json", "--dangerously-skip-permissions",
             "--sandbox=true", "--add-dir", "F:/extra", "--agent", "coder",
             "--project", "proj1", "--effort", "high"],
            SID, effective,
        )
        self.assertEqual(argv, [
            "agy.exe", "--settings", "dark-base.json",
            "--dangerously-skip-permissions", "--sandbox=true",
            "--add-dir", "F:/extra", "--agent", "coder", "--project", "proj1",
            "--conversation", SID, "--model", "gemini-4-neon-medium", "--mode", "auto",
        ])

    def test_drops_continue_and_wake_prompt_on_resumed_session_but_rejects_on_fresh(self):
        effective = {"model": "Gemini 4 Neon", "effort": "high", "mode": "auto"}
        argv = agent_adapters.agy_resume(
            "agy.exe",
            ["--dangerously-skip-permissions", "--continue", "-i", "- check\nline2"],
            SID, effective,
        )
        self.assertEqual(argv, [
            "agy.exe", "--dangerously-skip-permissions",
            "--conversation", SID, "--model", "gemini-4-neon-high", "--mode", "auto",
        ])
        for fresh_bad in (["--continue"], ["-c"], ["--prompt-interactive", "hi"], ["-i", "hi"]):
            with self.subTest(fresh_bad=fresh_bad), self.assertRaises(RuntimeError):
                agent_adapters.agy_resume("agy.exe", fresh_bad, None, effective)

    def test_launch_without_mode_resumes_without_mode(self):
        head = (f'Created conversation {SID}\nmodel_config_manager.go:1] Propagating selected '
                'model override to backend: label="Gemini 4 Neon (Medium)"\n')
        with tempfile.TemporaryDirectory() as root:
            log = Path(root) / "native.log"
            log.write_text(head)
            effective = agent_adapters.agy_current(log, SID)
            self.assertIsNone(effective["mode"])
            self.assertEqual(
                agent_adapters.agy_resume("agy.exe", ["--dangerously-skip-permissions"], SID, effective),
                ["agy.exe", "--dangerously-skip-permissions", "--conversation", SID,
                 "--model", "gemini-4-neon-medium"])
            for given in (["--mode", "plan"], ["--mode=plan"]):
                with self.subTest(given=given), self.assertRaisesRegex(RuntimeError, "mode unresolved"):
                    agent_adapters.agy_resume("agy.exe", given, SID, effective)
            log.write_text(head + "manager.go:2325] SetCycleMode called: plan\n")
            self.assertEqual(agent_adapters.agy_current(log, SID)["mode"], "plan")
            for unclear in ("manager.go:2325] SetCycleMode called: \n",
                            "overrides.go:92] --mode: overriding agent mode to auto\n"):
                log.write_text(head + unclear)
                with self.subTest(unclear=unclear), self.assertRaisesRegex(RuntimeError, "mode unresolved"):
                    agent_adapters.agy_current(log, SID)

    def test_rejects_unsafe_or_malformed_agy_options(self):
        effective = {"model": "Gemini 4 Neon", "effort": "high", "mode": "auto"}
        for bad in (
            ["--print", "hi"], ["--new-project"], ["--log-file", "x.log"],
            ["--dangerously-skip-permissions=maybe"], ["positional"],
            ["--settings", '{"theme":"dark"}'], ["--prompt-interactive"],
        ):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                agent_adapters.agy_resume("agy.exe", bad, SID, effective)

    def test_model_label_parsing_and_tier_encoding(self):
        cases = [
            ("Gemini 4 Neon (XHigh)", "Gemini 4 Neon", "xhigh", "gemini-4-neon-xhigh"),
            ("Gemini 4 Hydrogen (XHigh)", "Gemini 4 Hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"),
            ("Gemini 4 Hydrogen (Medium)", "Gemini 4 Hydrogen", "medium", "gemini-4-hydrogen-medium"),
            ("Gemini 4 Carbon (High)", "Gemini 4 Carbon", "high", "gemini-4-carbon-high"),
            ("Claude Opus 5.5 (High)", "Claude Opus 5.5", "high", "Claude Opus 5.5 (High)"),
            ("Orchestrator (Neon)", "Orchestrator (Neon)", None, "Orchestrator (Neon)"),
        ]
        for label, expected_model, expected_effort, expected_flag in cases:
            with self.subTest(label=label):
                match = agent_adapters.AGY_MODEL_LABEL.fullmatch(label)
                self.assertIsNotNone(match)
                self.assertEqual(match[1], expected_model)
                self.assertEqual(match[2].lower() if match[2] else None, expected_effort)
                resumed = agent_adapters.agy_resume(
                    "agy.exe", ["--dangerously-skip-permissions"], SID,
                    {"model": match[1], "effort": match[2].lower() if match[2] else None, "mode": "auto"},
                )
                self.assertEqual(resumed[-4:], ["--model", expected_flag, "--mode", "auto"])
                self.assertNotIn("--effort", resumed)

    def test_verify_agy_allows_terminal_done_when_summary_step_count_lags(self):
        from contextlib import closing
        import sqlite3
        screen = "\n".join(["done", BORDER, ">", BORDER, "status"])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            steps_db = root / f"{SID}.db"
            summaries_db = root / "summaries.db"
            with closing(sqlite3.connect(steps_db)) as c:
                c.execute("CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, task_details TEXT)")
                c.execute("INSERT INTO steps VALUES (252, 132, 3, NULL), (253, 15, 3, NULL)")
                c.commit()
            with closing(sqlite3.connect(summaries_db)) as c:
                c.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, status TEXT, step_count INTEGER)")
                c.execute("INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE', 221)", (SID,))
                c.commit()
            pane = {"session_id": SID, "thread": {"rollout_path": str(steps_db)}, "summary_path": str(summaries_db)}
            agent_adapters.verify_agy(pane, screen)
            # Non-terminal step beyond summary.step_count still blocks.
            with closing(sqlite3.connect(steps_db)) as c:
                c.execute("INSERT INTO steps VALUES (254, 132, 3, NULL)")
                c.commit()
            with self.assertRaisesRegex(RuntimeError, "running work"):
                agent_adapters.verify_agy(pane, screen)
            # Any open running/pending step (status 2 or 8) still blocks even if last is terminal.
            with closing(sqlite3.connect(steps_db)) as c:
                c.execute("DELETE FROM steps WHERE idx=254")
                c.execute("UPDATE steps SET status=2 WHERE idx=252")
                c.commit()
            with self.assertRaisesRegex(RuntimeError, "running work"):
                agent_adapters.verify_agy(pane, screen)


class ClaudeLocalCommandTests(unittest.TestCase):
    def test_local_slash_commands_compact_and_interrupt_keep_session_complete(self):
        base = [
            {"type": "user", "sessionId": SID, "permissionMode": "bypassPermissions", "message": {"content": "hi"}},
            {"type": "api-request", "sessionId": SID,
             "params": {"model": "claude-opus-5-5", "output_config": {"effort": "high"}}},
            {"type": "assistant", "sessionId": SID, "message": {"stop_reason": "end_turn"}},
        ]
        trailing_ok = [
            [{"type": "user", "sessionId": SID, "message": {"content": "<command-name>/exit</command-name>"}},
             {"type": "user", "sessionId": SID, "message": {"content": "<local-command-stdout>See ya!</local-command-stdout>"}}],
            [{"type": "user", "sessionId": SID, "message": {"content": "<command-name>/rename</command-name>"}},
             {"type": "user", "sessionId": SID, "message": {"content": "<local-command-stdout>Session renamed</local-command-stdout>"}}],
            [{"type": "user", "sessionId": SID, "isCompactSummary": True, "isVisibleInTranscriptOnly": True,
              "message": {"content": "Compacted summary"}}],
            [{"type": "user", "sessionId": SID, "message": {"content": "<bash-input>ls</bash-input>"}},
             {"type": "user", "sessionId": SID, "message": {"content": "<bash-stdout>ok</bash-stdout>"}}],
            [{"type": "user", "sessionId": SID, "message": {"content": [{"type": "text", "text": "[Request interrupted by user]"}]}}],
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.jsonl"
            for extra in trailing_ok:
                with self.subTest(extra=extra):
                    path.write_text("\n".join(map(json.dumps, base + extra)), encoding="utf-8")
                    self.assertTrue(claude_state(path, SID)["complete"])
            # Real unanswered prompt still blocks.
            path.write_text("\n".join(map(json.dumps, base + [
                {"type": "user", "sessionId": SID, "message": {"content": "real question"}}
            ])), encoding="utf-8")
            self.assertFalse(claude_state(path, SID)["complete"])
            # Named --resume and --verbose are accepted.
            argv = claude_resume(["claude.exe", "-r", "搜索skill验证", "--verbose"], SID,
                                 {"model": "claude-opus-5-5", "effort": "high", "permission_mode": "bypassPermissions"})
            self.assertEqual(argv, ["claude.exe", "--resume", SID, "--verbose",
                                    "--model", "claude-opus-5-5", "--effort", "high",
                                    "--permission-mode", "bypassPermissions"])
