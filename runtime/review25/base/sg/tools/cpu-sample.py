"""Measure only explicitly identified Brave threads and the loopback 8767 owner."""
import argparse
import ctypes as c
from ctypes import wintypes as w
import json
import statistics
import time
from urllib.request import urlopen

import psutil


kernel = c.WinDLL("kernel32", use_last_error=True)
user = c.WinDLL("user32", use_last_error=True)


def bind(dll, name, result, *args):
    fn = getattr(dll, name)
    fn.argtypes, fn.restype = args, result
    return fn


class Thread(c.Structure):
    _fields_ = [
        ("size", w.DWORD), ("usage", w.DWORD), ("tid", w.DWORD), ("pid", w.DWORD),
        ("base", w.LONG), ("delta", w.LONG), ("flags", w.DWORD),
    ]


class Input(c.Structure):
    _fields_ = [("size", w.UINT), ("at", w.DWORD)]


snapshot = bind(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)
first = bind(kernel, "Thread32First", w.BOOL, w.HANDLE, c.POINTER(Thread))
following = bind(kernel, "Thread32Next", w.BOOL, w.HANDLE, c.POINTER(Thread))
open_thread = bind(kernel, "OpenThread", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
close = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
local_free = bind(kernel, "LocalFree", w.HANDLE, w.HANDLE)
description = bind(kernel, "GetThreadDescription", w.LONG, w.HANDLE, c.POINTER(w.LPWSTR))
input_info = bind(user, "GetLastInputInfo", w.BOOL, c.POINTER(Input))
thread_times = bind(kernel, "GetThreadTimes", w.BOOL, w.HANDLE, *([c.POINTER(w.FILETIME)] * 4))


def filetime(value):
    return (value.dwHighDateTime << 32) | value.dwLowDateTime


def threads(pids):
    results = {}
    handle = snapshot(4, 0)
    if handle == c.c_void_p(-1).value:
        raise c.WinError(c.get_last_error())
    try:
        item = Thread(c.sizeof(Thread))
        found = first(handle, c.byref(item))
        while found:
            if item.pid in pids:
                thread = open_thread(0x0800, False, item.tid)
                if thread:
                    try:
                        name = w.LPWSTR()
                        status = description(thread, c.byref(name))
                        if status >= 0:
                            label = name.value or ""
                            if name:
                                local_free(c.cast(name, w.HANDLE))
                            if label in ("ServiceWorker thread", "CrRendererMain"):
                                fields = [w.FILETIME() for _ in range(4)]
                                if thread_times(thread, *(c.byref(f) for f in fields)):
                                    key = (item.pid, item.tid, label, filetime(fields[0]))
                                    results[key] = (filetime(fields[2]) + filetime(fields[3])) / 1e7
                    finally:
                        close(thread)
            item.size = c.sizeof(Thread)
            found = following(handle, c.byref(item))
    finally:
        close(handle)
    return results


def input_stamp():
    info = Input(c.sizeof(Input))
    return info.at if input_info(c.byref(info)) else None


def focusflow():
    with urlopen("http://127.0.0.1:8767/healthz", timeout=3) as response:
        value = json.load(response)
    proc = psutil.Process(value["pid"])
    times = proc.cpu_times()
    busy = value.get("focus_loop", {}).get("live", {}).get("busy")
    return proc.pid, proc.create_time(), times.user + times.system, busy


def inventory():
    brave = {}
    processes = {}
    for proc in psutil.process_iter(["name", "ppid", "cmdline"]):
        name, args = proc.info.get("name"), proc.info.get("cmdline")
        if name and name.lower() == "brave.exe" and args:
            processes[proc.pid] = (proc.info["ppid"], args)
    for pid, (parent, args) in processes.items():
        if "--type=renderer" not in args:
            continue
        ancestry = list(args)
        seen = {pid}
        while parent in processes and parent not in seen:
            seen.add(parent)
            parent, parent_args = processes[parent]
            ancestry.extend(parent_args)
        if any(arg.lower().startswith(("--user-data-dir", "--remote-debugging-")) for arg in ancestry):
            continue
        brave[pid] = {"extensionProcess": "--extension-process" in args}
    return brave, threads(brave)


def candidates():
    brave, tracked = inventory()
    pids = {key[0] for key in tracked if key[2] == "ServiceWorker thread"}
    return {key: value for key, value in tracked.items()
            if key[0] in pids or brave[key[0]]["extensionProcess"]}


def watch_rows(seconds):
    start = time.monotonic()
    for i in range(seconds + 1):
        time.sleep(max(0, start + i - time.monotonic()))
        current = candidates()
        memory = {}
        for pid in {key[0] for key in current}:
            try:
                memory[pid] = getattr(psutil.Process(pid).memory_info(), "private", None)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                memory[pid] = None
        yield {"at": time.time(), "threads": [
            {"pid": pid, "tid": tid, "name": label, "created": created, "cpuSeconds": value,
             "privateBytes": memory[pid]}
            for (pid, tid, label, created), value in sorted(current.items())]}


def reply_keys():
    try:
        from urllib.request import Request
        request = Request("http://127.0.0.1:8767/api/session-graph/console",
                          headers={"Sec-Fetch-Site": "same-origin"})
        with urlopen(request, timeout=3) as response:
            rows = json.load(response)["rows"]
        return {(row["id"], row["revision"]) for row in rows
                if row.get("kind") == "reply" and row.get("state") in ("pending", "reviewed")}
    except (OSError, ValueError, KeyError):
        return None


def capture(seconds, runs):
    first_ff = focusflow()
    start = time.monotonic()
    first_threads = candidates()
    old_ff, old_threads = first_ff, first_threads
    old_input = input_stamp()
    seen = reply_keys()
    previous = seen.copy() if seen is not None else set()
    elapsed_reply_count = 0
    interval_count = 0
    dropped = seen is None
    for tick in range(1, 1 + seconds * runs):
        time.sleep(max(0, start + tick - time.monotonic()))
        if tick % min(15, seconds) == 0 or tick % seconds == 0:
            current_replies = reply_keys()
            if current_replies is None:
                dropped = True
            else:
                baseline = previous if seen is not None else set(current_replies)
                interval_count += len(current_replies - baseline)
                previous |= current_replies
                seen = current_replies
        if tick % seconds != 0:
            continue
        current_ff, current_threads, current_input = focusflow(), candidates(), input_stamp()
        elapsed_reply_count += interval_count
        def summarize(before, after):
            rows = {}
            for key, cpu_seconds in after.items():
                if key not in before:
                    continue
                pid, _, label, _ = key
                labels = rows.setdefault(pid, {})
                labels[label] = labels.get(label, 0) + cpu_seconds - before[key]
            return rows
        print(json.dumps({
            "at": time.time(), "wallSeconds": round(time.monotonic() - start, 3),
            "focusflowPid": current_ff[0],
            "focusflowCpuSeconds": round(current_ff[2] - old_ff[2], 4) if current_ff[:2] == old_ff[:2] else None,
            "focusflowTotalCpuSeconds": round(current_ff[2] - first_ff[2], 4) if current_ff[:2] == first_ff[:2] else None,
            "workingAgentsSamples": [old_ff[3], current_ff[3]],
            "input": current_input != old_input if None not in (current_input, old_input) else None,
            "observedReplyRevisions": interval_count if not dropped else None,
            "totalObservedReplyRevisions": elapsed_reply_count if not dropped else None,
            "candidateCpuSeconds": summarize(old_threads, current_threads),
            "candidateTotalCpuSeconds": summarize(first_threads, current_threads),
        }), flush=True)
        old_ff, old_threads, old_input = current_ff, current_threads, current_input
        interval_count = 0


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--inventory", action="store_true")
    cli.add_argument("--watch", action="store_true")
    cli.add_argument("--capture", action="store_true")
    cli.add_argument("--worker-pid", type=int, action="append", default=[])
    cli.add_argument("--sidebar-pid", type=int, action="append", default=[])
    cli.add_argument("--seconds", type=int, default=60)
    cli.add_argument("--runs", type=int, default=3)
    args = cli.parse_args()
    if args.watch:
        for row in watch_rows(args.seconds):
            print(json.dumps(row), flush=True)
        return
    if args.capture:
        capture(args.seconds, args.runs)
        return
    if args.inventory:
        brave, tracked = inventory()
        print(json.dumps([
            {"pid": pid, **brave[pid], "threads": sorted({key[2] for key in tracked if key[0] == pid})}
            for pid in sorted(brave) if brave[pid]["extensionProcess"] or
            any(key[0] == pid and key[2] == "ServiceWorker thread" for key in tracked)
        ]))
        return

    requested = {"worker": (args.worker_pid, "ServiceWorker thread"),
                 "sidebar": (args.sidebar_pid, "CrRendererMain")}
    scope = set(args.worker_pid) | set(args.sidebar_pid)
    rows = []
    for _ in range(args.runs):
        before = (focusflow(), threads(scope), input_stamp(), time.monotonic())
        time.sleep(args.seconds)
        after = (focusflow(), threads(scope), input_stamp(), time.monotonic())
        old, current = before[0], after[0]
        row = {"wallSeconds": round(after[3] - before[3], 3),
               "focusflowCpuSeconds": round(current[2] - old[2], 3) if old[:2] == current[:2] else None,
               "input": before[2] != after[2] if None not in (before[2], after[2]) else None,
               "workingAgentsSamples": [old[3], current[3]]}
        for key, (pids, label) in requested.items():
            start = {k for k in before[1] if k[0] in pids and k[2] == label}
            end = {k for k in after[1] if k[0] in pids and k[2] == label}
            row[key + "CpuSeconds"] = round(sum(after[1][k] - before[1][k] for k in start), 3) if start and start == end else None
        print(json.dumps(row), flush=True)
        rows.append(row)
    print(json.dumps({"median": {
        key: statistics.median(values) if all(v is not None for v in values) else None
        for key in ("focusflowCpuSeconds", "workerCpuSeconds", "sidebarCpuSeconds")
        if (values := [row[key] for row in rows])
    }}), flush=True)


if __name__ == "__main__":
    main()
