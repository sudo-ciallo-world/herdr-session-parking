"""Exercise OMP's native broker lease lifetime with disposable client PIDs."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import uuid

from parking_state import save_json

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime" / ("broker-test-" + uuid.uuid4().hex[:10])
SCOPE = RUN / "broker"
OMP = Path.home() / "AppData/Local/omp/omp.exe"
clients = []
broker = None
result = {"passed": False, "client_kind": "disposable Python PID leases",
          "broker_kind": "installed OMP native __omp_worker_daemon_broker"}


def start(argv, env=None):
    return subprocess.Popen(argv, env=env, cwd=RUN, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW)


try:
    SCOPE.mkdir(parents=True)
    # Private test credential, never read from the user's broker or logged.
    (SCOPE / "broker.token").write_text(secrets.token_hex(32), encoding="ascii")
    for index in range(2):
        client = start([sys.executable, "-c", "import time; time.sleep(45)"])
        clients.append(client)
        save_json(SCOPE / "clients" / f"test-{index}.json",
                  {"pid": client.pid, "id": f"test-{index}", "projectDir": str(RUN)})
    env = {key: value for key, value in os.environ.items() if not key.startswith("HERDR_")}
    env.update(OMP_DAEMON_PROJECT_DIR=str(RUN), OMP_DAEMON_RUNTIME_DIR=str(SCOPE))
    broker = start([str(OMP), "__omp_worker_daemon_broker"], env)
    result["broker_pid"] = broker.pid
    time.sleep(4)
    assert broker.poll() is None, "broker exited despite two live leases"
    clients[0].terminate()
    clients[0].wait(10)
    time.sleep(4)
    assert broker.poll() is None, "broker exited while the second lease was alive"
    result["one_remaining_client_preserved"] = True
    clients[1].terminate()
    clients[1].wait(10)
    stopped_at = time.monotonic()
    broker.wait(12)
    result["last_client_to_broker_exit_seconds"] = time.monotonic() - stopped_at
    result["broker_exit_code"] = broker.returncode
    assert broker.returncode == 0
    result["broker_terminated_by_test"] = False
    result["passed"] = True
except Exception as error:
    result["error"] = str(error)
    raise
finally:
    for process in [*clients, broker]:
        if process is not None and process.poll() is None:
            process.terminate()
            process.wait(10)
    save_json(RUN / "result.json", result)
    print(json.dumps({"directory": str(RUN), **result}))
