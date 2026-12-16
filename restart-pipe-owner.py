"""Identify the Windows process serving this exact Herdr named pipe."""
import ctypes
import os

import psutil
import win32file


endpoint = os.environ["HERDR_SOCKET_PATH"]
if not endpoint.startswith("\\\\.\\pipe\\"):
    endpoint = "\\\\.\\pipe\\" + endpoint
handle = win32file.CreateFile(endpoint, 0xC0000000, 0, None, 3, 0, None)
try:
    owner = ctypes.c_ulong()
    identify = ctypes.WinDLL("kernel32", use_last_error=True).GetNamedPipeServerProcessId
    identify.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    if not identify(int(handle), ctypes.byref(owner)):
        raise ctypes.WinError(ctypes.get_last_error())
    process = psutil.Process(owner.value)
    print(f"{process.pid}:{process.create_time():.7f}")
finally:
    handle.Close()
