"""Read live TaskQuay transcripts without printing conversation contents."""
import json
import sys
from urllib.request import Request

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

path = Path(__file__).with_name("run-local-core.py")
spec = spec_from_file_location("launcher", path)
launcher = module_from_spec(spec)
spec.loader.exec_module(launcher)
config = launcher.configuration()["taskquay"]


def post(route, body):
    request = Request(
        f"http://127.0.0.1:{config['port']}/session-graph/herdr/{route}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "X-Graph-Token": config["token"], "Origin": config["origin"]},
    )
    return json.load(launcher.HTTP.open(request, timeout=10))


def main():
    sessions = post("sessions", {})["sessions"]
    for agent in ("agy", "omp"):
        matched = [s for s in sessions if s["agent"] == agent and not s.get("parentSessionId")
                   and s.get("sessionKind") != "unreported"]
        readable = sampled = 0
        for session in matched:
            cursor, revision = 0, None
            answers = []
            while sampled < 100:
                sampled += 1
                body = {"conversationId": session["id"], "cursor": cursor}
                if revision:
                    body["revision"] = revision
                result = post("session", body)
                if result.get("sourceError"):
                    break
                if result.get("scanning"):
                    continue
                answers.extend(m for m in result["messages"] if m["role"] == "assistant" and not m.get("streaming"))
                cursor, revision = result["cursor"], result.get("revision")
                if result["complete"]:
                    break
            if answers:
                readable += 1
                last = answers[-1]
                print(json.dumps({"agent": agent, "visible_replies": len(answers), "last_chars": len(last["text"]),
                                  "final_record": last["id"].startswith("agy-final:") if agent == "agy" else None}))
                break
        if not readable:
            print(json.dumps({"agent": agent, "matching_live_panes": len(matched), "readable": 0}))


if __name__ == "__main__":
    sys.exit(main())
