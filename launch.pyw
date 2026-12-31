"""Windowless Scheduled Task entry point for the Herdr parking event listener."""
import json
import ctypes
from ctypes import wintypes
import msvcrt
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "runtime"
RUNTIME.mkdir(exist_ok=True)


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
        ("flags", wintypes.DWORD), ("min_working_set", ctypes.c_size_t),
        ("max_working_set", ctypes.c_size_t), ("active_processes", wintypes.DWORD),
        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
        ("scheduling", wintypes.DWORD),
    ]


class IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("basic", BasicLimits), ("io", IoCounters),
        ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
        ("peak_process_memory", ctypes.c_size_t), ("peak_job_memory", ctypes.c_size_t),
    ]


def child_lifetime_job():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # Kill only this listener's descendants when the task exits.
    if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        kernel.CloseHandle(job)
        raise ctypes.WinError(ctypes.get_last_error())
    return kernel, job


with (RUNTIME / "watcher.lock").open("a+b") as lock:
    lock.seek(0)
    if not lock.read(1):
        lock.write(b"\0")
        lock.flush()
    lock.seek(0)
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        sys.exit(0)
    config = json.loads((RUNTIME / "service.json").read_text(encoding="utf-8"))
    env = dict(os.environ)
    env.update(config["herdr_env"])
    env.pop("HERDR_STATUS_PIPE_KEY", None)
    key_map = None
    try:
        from status_capability import publish
        key_map, key = publish()
        env["HERDR_STATUS_PIPE_KEY"] = "stdin"
    except (OSError, ImportError):
        pass  # Keep parking, v1 and ordinary Termote direct subscriptions.
    kernel, job = child_lifetime_job()
    with (RUNTIME / "service.log").open("a", encoding="utf-8") as output:
        child = subprocess.Popen(
            [config["node"], str(ROOT / "watcher.mjs")],
            cwd=ROOT, env=env, stdin=subprocess.PIPE if key_map else subprocess.DEVNULL,
            # Keep the 2s status heartbeat schedulable when Task Scheduler
            # starts this launcher below normal and all CPU cores are busy.
            stdout=output, stderr=output,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.NORMAL_PRIORITY_CLASS,
        )
        if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(int(child._handle))):
            child.terminate()
            child.wait()
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if key_map:
                try:
                    child.stdin.write(key)
                    child.stdin.close()
                except BrokenPipeError:
                    pass
                del key
            code = child.wait()
        finally:
            if key_map:
                kernel.CloseHandle(key_map)
            kernel.CloseHandle(job)
        sys.exit(code)
