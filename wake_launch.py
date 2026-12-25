"""Pass the shared release gate at wake time, not at park time."""
import json
import os
import re
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent
UPDATER = ROOT.parent / "herdr-codex-updater/updater.py"


def verified_official_release(release):
    """The updater checked --version before writing ready.json. Do not start a
    probe under this terminal: Herdr would detect that transient PID as Codex."""
    version = release.get("version", "")
    if release.get("official") is not True or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        return False
    directory = Path(os.environ["LOCALAPPDATA"]) / "CodexCLI" / "versions" / version / "official"
    binary = directory / "runtime/bin/codex.exe"
    if Path(release["executable"]) != binary or not binary.is_file():
        return False
    receipt = json.loads((directory / "ready.json").read_text(encoding="utf-8"))
    if any(receipt.get(k) != release[k] for k in ("version", "executable", "official")):
        return False
    manifest = json.loads((directory / 'runtime/codex-package.json').read_text(encoding="utf-8"))
    return (manifest.get("version") == version and manifest.get("variant") == "codex"
            and manifest.get("entrypoint") == "bin/codex.exe")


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
    if not Path(executable).is_file() or not (release.get("behavior_verified") is True
                                             or verified_official_release(release)):
        raise RuntimeError("Codex upgrade preflight did not return a verified executable")
    return executable


def wake_argv(pane):
    argv = list(pane["resume_argv"])
    if pane.get("agent", "codex") == "codex" and not pane.get("fresh"):
        argv[0] = current_codex_executable()
        argv[1:1] = ["-c", "check_for_update_on_startup=false"]
    return argv
