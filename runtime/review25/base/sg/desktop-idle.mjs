import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
// Same read-only Windows API as FocusFlow desktop_presence.py.
const readIdle = `import ctypes as c
from ctypes import wintypes as w
class LastInput(c.Structure):
    _fields_=[("size",w.UINT),("tick",w.DWORD)]
last=LastInput(c.sizeof(LastInput),0)
c.windll.kernel32.GetTickCount64.restype=c.c_ulonglong
if c.windll.user32.GetLastInputInfo(c.byref(last)):
    print((c.windll.kernel32.GetTickCount64()-last.tick)&0xffffffff)
`;

export function makeIdleReader(executable, onError = () => {}) {
  let checked = 0, reading = Promise.resolve(0);
  return () => {
    if (process.platform !== 'win32' || !executable) return Promise.resolve(0);
    if (Date.now() - checked < 60_000) return reading;
    checked = Date.now();
    // Only for a due daily job; share the answer for 60s, 2s process timeout.
    reading = run(executable, ['-I', '-S', '-c', readIdle], { windowsHide: true, timeout: 2000, maxBuffer: 1024 })
      .then(({ stdout }) => /^\d+\s*$/.test(stdout) ? Number(stdout) : 0)
      .catch(error => { onError(error); return 0; });
    return reading;
  };
}
