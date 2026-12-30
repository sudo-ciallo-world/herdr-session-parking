import io
import unittest
from unittest.mock import patch

import parking


class WaiterKeyboardTests(unittest.TestCase):
    def test_line_prompt_resets_extended_keyboard_protocols(self):
        output = io.StringIO()
        with patch.object(parking.sys, "stdout", output):
            parking.console_line_mode()
        self.assertEqual(output.getvalue(),
                         "\x1b[?1004l\x1b[?2048l\x1b[?2004l\x1b[=0u\x1b[>4;0m\x1b[?9001l"
                         "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l"
                         "\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?25h")

    def test_focus_and_resize_reports_never_become_a_submitted_prompt(self):
        for value in ("\x1b[I\x1b[O\x1b[48;59;177;944;1416t",
                      "^[[I^[[48;57;177;912;1416t"):
            self.assertEqual(parking.clean_waiter_input(value), "")
            self.assertEqual(parking.clean_waiter_input("draft" + value), "draft")

    def test_mouse_reports_never_become_a_submitted_prompt(self):
        # Exact shape from the 2026-11-12 screenshot (caret form) plus raw ESC forms.
        garbage = "^[[<35;1;33M^[[<35;2;33M^[[<35;3;32M^[[<51;42;34M^[[<0;5;6m"
        self.assertEqual(parking.clean_waiter_input(garbage), "")
        self.assertEqual(parking.clean_waiter_input("\x1b[<35;10;20M\x1b[<0;1;1m"), "")
        self.assertEqual(parking.clean_waiter_input("\x1b[35;10;20M"), "")
        self.assertEqual(parking.clean_waiter_input("\x1b[M #!"), "")
        self.assertEqual(parking.clean_waiter_input("\x1bOA"), "")
        self.assertEqual(parking.clean_waiter_input("继续" + garbage + " 下一步"), "继续 下一步")
        self.assertEqual(parking.clean_waiter_input("/wake"), "/wake")

    def test_shell_only_clears_complete_mouse_noise(self):
        prefix = "PS X:\\projects\\debug+dev> "
        garbage = "[444444;65;38M[555;65;38M[116;36M[116;36m[11111;7;40M"
        self.assertEqual(parking.shell_mouse_input(prefix + garbage), garbage)
        self.assertEqual(parking.clean_waiter_input(garbage), "")
        for draft in (garbage + "draft", "draft " + garbage, "echo >",
                      "[444444;65;38M", garbage + "[555;6;"):
            self.assertIsNone(parking.shell_mouse_input(prefix + draft))
            self.assertFalse(parking.empty_shell(prefix + draft))

    def test_native_prompt_distinguishes_claude_border_from_draft(self):
        prefix = "PS X:\\projects\\debug+dev> "
        border = "\u2500" * 30
        self.assertTrue(parking.console_prompt_is_empty(prefix + border, len(prefix), "claude"))
        self.assertTrue(parking.console_prompt_is_empty(prefix + "  " + border, len(prefix), "claude"))
        self.assertFalse(parking.console_prompt_is_empty(prefix + border, len(prefix), "omp"))
        self.assertFalse(parking.console_prompt_is_empty(prefix + "draft", len(prefix), "claude"))

    def test_console_prompt_residue_matches_leaked_escape_only(self):
        prefix = "PS X:\\projects\\debug+dev> "
        border = "\u2500" * 30
        for residue in ("[", "[I", "[O", "6;168t", "^[[I", "[<35;1;2M"):
            line = prefix + residue + border
            self.assertTrue(parking.console_prompt_is_residue(line, len(prefix) + len(residue), "claude"))
        for draft in ("git status", "[1,2]", "a", "[abc]"):
            line = prefix + draft + border
            self.assertFalse(parking.console_prompt_is_residue(line, len(prefix) + len(draft), "claude"))

    def test_codex_resume_evidence_accepts_new_footer_and_residue(self):
        sid = "01a21afc-15c4-7052-b03b-41d1dd5dc92c"
        screen = "\n".join([
            "  Worked for 1m",
            "\u203a 6;168t",
            f"  GPT-6.2-Sol high \u00b7 Standard \u00b7 X:\\projects\\debug+dev \u00b7 never \u00b7 0.173.0 \u00b7 {sid}",
            "  \u2190 for agents \u00b7 ? for shortcuts",
        ])
        with patch.object(parking, "native_process", return_value=(object(), ["codex.exe", "resume", sid])):
            session, _, _ = parking.codex_resume_evidence({"agent_session": None}, {}, screen)
        self.assertEqual(session, sid)


if __name__ == "__main__":
    unittest.main()
