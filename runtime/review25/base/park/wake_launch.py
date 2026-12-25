"""Pass the shared release gate at wake time, not at park time."""
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent
UPDATER = ROOT.parent / "herdr-codex-updater/updater.py"


def current_codex_executable():
    result = subprocess.run(
        [r"C:\Python314\python.exe", str(UPDATER), "ensure"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
        timeout=12 * 60 * 60 + 100, creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode:
        raise RuntimeError("Codex upgrade preflight failed; the conversation remains parked")
    release = json.loads(result.stdout)
    executable = release.get("executable", "")
    if not release.get("behavior_verified") or not Path(executable).is_file():
        raise RuntimeError("Codex upgrade preflight did not return a verified executable")
    return executable


def wake_argv(pane):
    argv = list(pane["resume_argv"])
    if pane.get("agent", "codex") == "codex" and not pane.get("fresh"):
        argv[0] = current_codex_executable()
        argv[1:1] = ["-c", "check_for_update_on_startup=false"]
    return argv
