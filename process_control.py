"""Process identity and protected-subtree rules shared by both parking modes."""
import os
import re
import subprocess

import psutil

PROTECTED = re.compile(
    r"nightinputlock|nightlock|sleephook|runtime-host|"
    r"title-sync\.cjs.*--watch|(?:server|watchdog|supervisor)\.(?:py|mjs|ps1)|"
    r"router\.(?:supervisor|cli)|__omp_worker_daemon_broker|\sserve(?:\s|$)", re.I
)
CONSOLE_HOSTS = {"conhost.exe", "openconsole.exe", "windowsterminal.exe", "herdr.exe"}


def identity(process):
    return {
        "pid": process.pid, "create_time": process.create_time(),
        "exe": process.exe(), "name": process.name(),
    }


def same_process(record):
    try:
        process = psutil.Process(record["pid"])
        return (process.is_running()
                and abs(process.create_time() - record["create_time"]) < 0.001
                and os.path.normcase(process.exe()) == os.path.normcase(record["exe"]))
    except psutil.NoSuchProcess:
        return False


def safe_family(native):
    if not same_process(native):
        raise RuntimeError("agent process identity changed")
    root = psutil.Process(native["pid"])
    children = root.children(recursive=True)
    protected_ids = set()
    records = []
    for process in children:
        try:
            argv = process.cmdline()
            command = subprocess.list2cmdline(argv)
            if (process.name().lower() in CONSOLE_HOSTS
                    or not argv or PROTECTED.search(command)):
                protected_ids.add(process.pid)
                protected_ids.update(child.pid for child in process.children(recursive=True))
        except psutil.NoSuchProcess:
            pass
        except psutil.AccessDenied:
            protected_ids.add(process.pid)
    for process in reversed(children):
        try:
            if process.pid not in protected_ids:
                record = identity(process)
                record["memory_bytes"] = process.memory_info().rss
                records.append(record)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    record = identity(root)
    record["memory_bytes"] = root.memory_info().rss
    records.append(record)
    return records, sorted(protected_ids)
