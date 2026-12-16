"""Read-only production health and supplemental review evidence summary."""
import json
import os
from pathlib import Path

import parking
from parking_state import save_json

ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime"
os.environ.update(json.loads((RUN / "service.json").read_text())["herdr_env"])
state = json.loads((RUN / "watcher-state.json").read_text())
assert state["connected"] and not state["last_error"] and not state["recovery_running"]
receipt = {"checked_at": parking.now(), "listener_pid": state["pid"],
           "connected": state["connected"], "last_error": state["last_error"]}
receipt["panes"] = {}
for pane_id in ("w8:pHB",):
    pane = parking.herdr("pane", "get", pane_id)["pane"]
    screen = parking.hidden_run([parking.HERDR, "pane", "read", pane_id,
                                 "--source", "visible", "--lines", "30"])
    receipt["panes"][pane_id] = {"pane": pane, "screen": screen}
assert receipt["panes"]["w8:pHB"]["pane"]["agent"] == "parked-omp"
receipt["pJN"] = "Closed by user instruction; no readback, reload or restart."

failure = json.loads((RUN / "omp-test-5bb33cda94/failure.json").read_text(encoding="utf-8"))
session = Path(failure["pane"]["agent_session"]["value"])
if session.exists():
    messages = [row["message"] for row in
                (json.loads(line) for line in session.read_text(encoding="utf-8").splitlines())
                if row.get("type") == "message"]
    receipt["test_incident"] = {
        "run": "omp-test-5bb33cda94", "session": str(session),
        "cause": "TUI /model with inline arguments was submitted as an ordinary prompt",
        "assistant_entries": sum(message["role"] == "assistant" for message in messages),
        "tools": [part for message in messages for part in message.get("content", [])
                  if isinstance(part, dict) and part.get("type") == "toolCall"],
        "reported_costs": [message.get("usage", {}).get("cost", {}).get("total")
                           for message in messages if message["role"] == "assistant"],
        "quota_consumption": "UNKNOWN; reported zero cost does not prove no quota use",
        "production_panes_affected": False,
        "mitigation": "test-no-prompts.ts consumes ordinary input; use native /switch with arguments",
    }
else:
    receipt["test_incident"] = json.loads(
        (RUN / "acceptance-20261030.json").read_text(encoding="utf-8"))["test_incident"]
cold_sources = ["omp-test-95cbf92190/failure.json", "omp-test-31e55d7df3/result.json"]
cold_stages = [stage for source in cold_sources
               for stage in json.loads((RUN / source).read_text(encoding="utf-8"))["stages"]
               if stage.get("cold_restart")]
assert {stage["mode"] for stage in cold_stages} == {"bare", "current", "switched", "plan"}
assert all(stage["enter_wake"] and stage["no_message"] for stage in cold_stages)
save_json(RUN / "cold-omp-verification-20261030.json", {
    "passed": True, "sources": cold_sources, "stages": cold_stages,
    "test_harness_repair": "The first run passed three modes before reading plan metadata too early. "
    "The waiter now requires a nonempty new omp_pid; only the remaining plan case was rerun.",
})
receipt["evidence"] = {
    "four_omp_launches": "omp-test-ced8d3de6d/result.json",
    "final_model_extension": "omp-test-af05245f5f/result.json",
    "long_outage_20_live_20_old": "restart-timing-corrected-20261030.json",
    "listener_first": "parking-test-4c5882a728/result.json",
    "deployment": "listener-deployment-20261030.json",
    "four_omp_launches_after_cold_restart": "cold-omp-verification-20261030.json",
    "native_broker_pid_leases": "broker-test-74c8ba4b9d/result.json",
    "long_outage_raw_source": "parking-test-9e27a684ee/result.json",
    "cold_restart_bare_current_switched_source": cold_sources[0],
    "cold_restart_plan_source": cold_sources[1],
    "incident_source": "omp-test-5bb33cda94/failure.json",
    "review_custom_history": "review-test-a8205e4fa6/result.json",
    "review_default_history_and_aborted": "review-test-fb92b6e4ad/result.json",
    "review_restart": "parking-test-b334addc56/result.json",
}
assert all((RUN / source).is_file() for source in receipt["evidence"].values())
assert json.loads((RUN / receipt["evidence"]["native_broker_pid_leases"]).read_text())["passed"]
for key in ("review_custom_history", "review_default_history_and_aborted"):
    evidence = json.loads((RUN / receipt["evidence"][key]).read_text(encoding="utf-8"))
    assert evidence["passed"] and evidence["empty_file_after_exit"]
    assert not evidence["continue_resumed_empty"] and not evidence["inactive_empty_in_picker"]
aborted = evidence["aborted_fixture"]
assert aborted["same_session"] and aborted["new_messages"] == 0
restart = json.loads((RUN / receipt["evidence"]["review_restart"]).read_text(encoding="utf-8"))
assert restart["passed"]
for stage in restart["stages"][:2]:
    assert stage["listen_to_connected_seconds"] <= 2
    assert stage["connected_to_layout_seconds"] <= 3
    assert stage["all_waiters_seconds"] <= 30
receipt["acceptance"] = "SUPPLEMENT_PASSED"
receipt["unit_tests"] = {"node": 53, "python": 54}
receipt["listener_restarted_this_review"] = False
receipt["limitations"] = [
    "The current row had no explicit-setting suffix in the isolated OMP probes; "
    "the suffix is supported by a unit test.",
    "Aborted recovery used a marked native-session fixture, not a paid model interruption.",
    "Windowless subprocess creation was checked statically; no physical screen recording.",
]
directories = sorted({Path(source).parts[0] for source in receipt["evidence"].values()
                      if len(Path(source).parts) > 1})
save_json(RUN / "evidence-index-20261030.json", {
    "date": "2026-10-30", "source": "verify_final.py",
    "directories": directories, "evidence": receipt["evidence"],
})
save_json(RUN / "acceptance-review-20261030.json", receipt)
print(json.dumps({"acceptance": receipt["acceptance"], "listener_pid": state["pid"],
                  "connected": True, "last_error": None,
                  "pHB": receipt["panes"]["w8:pHB"]["pane"]["agent"],
                  "pJN": receipt["pJN"],
                  "test_assistant_entries": receipt["test_incident"]["assistant_entries"]}))
