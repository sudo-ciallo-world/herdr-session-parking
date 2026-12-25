import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, Mock

import agent_adapters as adapters
import parking
import wake_launch
import json
import os


class Transitions(unittest.TestCase):
    def test_official_codex_receipt_and_executable_must_agree(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, LOCALAPPDATA=root):
            folder = Path(root) / 'CodexCLI/versions/0.180.0/official'
            binary = folder / 'runtime/bin/codex.exe'
            binary.parent.mkdir(parents=True)
            binary.touch()
            release = dict(version='0.180.0', official=True, executable=str(binary))
            receipt = folder / 'ready.json'
            receipt.write_text(json.dumps(release))
            manifest = folder / 'runtime/codex-package.json'
            package = dict(version='0.180.0', variant='codex', entrypoint='bin/codex.exe')
            manifest.write_text(json.dumps(package))
            with patch.object(wake_launch.subprocess, 'run', return_value=Mock(
                    returncode=0, stdout=json.dumps(release))) as run:
                self.assertEqual(wake_launch.current_codex_executable(), str(binary))
                manifest.write_text(json.dumps({**package, 'version': '0.173.0'}))
                self.assertFalse(wake_launch.verified_official_release(release))
                manifest.write_text(json.dumps(package))
                receipt.write_text(json.dumps({**release, 'official': False}))
                self.assertFalse(wake_launch.verified_official_release(release))
                self.assertEqual(run.call_count, 1)

    def test_codex_0180_waiter_handoff_checks_cursor_not_just_vt(self):
        prefix = "PS F:\\lab> "
        line = prefix + "─" * 42
        self.assertTrue(parking.console_prompt_is_empty(line, len(prefix), "codex"))
        self.assertFalse(parking.console_prompt_is_empty(line, len(prefix)+1, "codex"))
        self.assertFalse(parking.console_prompt_is_empty(line+"x", len(prefix), "codex"))
        self.assertFalse(parking.console_prompt_is_empty(prefix+"draft", len(prefix), "codex"))

    def test_decorated_border_and_partial_redraw(self):
        top = "─" * 15 + " " * 18 + "new task? /clear to save 193k tokens · ✔ Update installed──"
        bottom = "─" * 80
        footer = r"  F:\lab · Opus 5.6 (high) · ctx 106.3k/1.0M"
        for header in [top, "─" * 20 + "    Auto-update failed", bottom]:
            screen = "\n".join([header, "❯", bottom, footer])
            self.assertTrue(adapters.empty_claude_composer(screen))
            self.assertEqual(parking.claude_draft(screen), "")
            self.assertFalse(adapters.empty_claude_composer(screen.replace("❯", "❯ drafted")))
        redraw = "\n".join([top, "❯", "❯", footer])
        self.assertTrue(adapters.empty_claude_composer(redraw))
        for bad in [redraw.replace("❯", "❯ draft", 1), redraw.replace(footer, "wrapped text"),
                    redraw.replace("❯", "❯ [Image #1]"), redraw.replace("❯\n❯", "❯\n❯ draft")]:
            self.assertFalse(adapters.empty_claude_composer(bad))
            with self.assertRaises(RuntimeError):
                parking.claude_draft(bad)

    def test_latest_agy_prompt_wins(self):
        line = "─" * 35
        self.assertFalse(adapters.empty_agy_composer(f"{line}\n>\n{line}\n{line}\n> draft\n{line}"))

    def test_agy_override_is_not_a_global_default(self):
        with tempfile.TemporaryDirectory() as root:
            log = Path(root) / "native.log"
            body = ('Created conversation abc\nmodel_config_manager.go:1] '
                    'Propagating selected model override to backend: label="Gemini Neon (High)"\n'
                    'overrides.go:92] --mode: overriding agent mode to auto\n'
                    'manager.go:2325] SetCycleMode called: \n')
            log.write_text(body)
            settings = adapters.agy_current(log, 'abc')
            self.assertEqual(adapters.agy_resume('agy', [], 'abc', settings)[-4:],
                             ['--model', 'gemini-4-neon-high', '--mode', 'auto'])
            log.write_text(body + 'manager.go:2325] SetCycleMode called: \n')
            with self.assertRaisesRegex(RuntimeError, 'mode unresolved'):
                adapters.agy_current(log, 'abc')

    def test_hung_path_cannot_bypass_draft_or_retention(self):
        pane = dict(pane_id='p', terminal_id='t', session_id='s', agent='claude',
                    native={'pid': 5}, agent_session={'value': 's'})
        api = {'pane': pane, 'process_info': {}}
        with tempfile.TemporaryDirectory() as root, patch.object(parking, 'herdr', return_value=api), \
                patch.object(adapters, 'prepare_claude', return_value=pane), \
                patch.object(parking, 'hidden_run', return_value='──────────\n❯ draft\n──────────') as read, \
                patch.object(parking, 'state_path', return_value=Path(root) / 's.json'), \
                patch.object(parking, 'park_one') as park:
            with self.assertRaisesRegex(RuntimeError, 'draft'):
                parking.force_park_claude('p', 't', 's', 5, automatic=True)
            park.assert_not_called()
            read.return_value = '──────────\n❯\n──────────'
            parking.force_park_claude('p', 't', 's', 5, automatic=True)
            self.assertTrue(park.call_args.args[0]['require_above_retention'])

    def test_still_running_or_unreadable_codex_is_not_empty(self):
        pane = {'agent': 'codex', 'pane_id': 'p', 'terminal_id': 't', 'agent_status': 'done',
                'session_id': 's', 'thread': {'rollout_path': 'test'}, 'agent_session': {'value': 's'}}
        with patch.object(parking, 'herdr', return_value={'pane': pane}), \
                patch.object(parking, 'session_state', return_value={'lifecycle': {'type': 'task_complete'}}), \
                patch.object(parking, 'hidden_run') as read:
            for value in ['', '1 background terminal running · /ps to view · /stop to close\n\n›',
                          '›\n  second line\n────────────', '› unsent\n\n  footer']:
                read.return_value = value
                with self.assertRaises(RuntimeError):
                    parking.verify_idle(pane)
            for separator in ['', '─' * 40]:
                read.return_value = '› Ask Codex to do anything\n' + separator + '\n  footer'
                self.assertEqual(parking.verify_idle(pane), pane)
