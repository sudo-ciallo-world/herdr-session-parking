import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteHerdrAgents } from "./remote-herdr-agent.js";

test("remote dispatch requires an enabled saved machine and an authorized workspace", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "remote-herdr-"));
  try {
    writeFileSync(join(stateDir, "remote-herdr-agents.json"), JSON.stringify({ agents: [{
      id: "azure-omp-search", machineId: "a".repeat(32), paneId: "w4:p2",
      sessionPath: "/home/agentops/session.jsonl", localRoots: [stateDir],
    }] }));
    const calls: string[][] = [];
    const runner = async (file: string, args: string[], input?: string) => {
      calls.push([file, ...args]);
      if (file === "herdr") return JSON.stringify([{ id: "a".repeat(32), target: "azure-agent-pilot", session: "default", enabled: true }]);
      assert.equal(file, "ssh");
      assert.equal(args.includes("BatchMode=yes"), true);
      assert.equal(args.includes("azure-agent-pilot"), true);
      assert.equal(JSON.parse(input!).action, "submit");
      return JSON.stringify({ taskKey: "same-key", status: "queued" });
    };
    const agents = new RemoteHerdrAgents(stateDir, runner);
    await assert.rejects(agents.call("/outside", { action: "submit", agentId: "azure-omp-search", taskKey: "same-key", prompt: "work" }), /workspace/i);
    assert.equal(calls.length, 0);
    const receipt = await agents.call(stateDir, { action: "submit", agentId: "azure-omp-search", taskKey: "same-key", prompt: "PROMPT_STDIN_SENTINEL" });
    assert.equal(receipt.status, "queued");
    assert.equal(calls[1]!.join(" ").includes("PROMPT_STDIN_SENTINEL"), false, "prompt travels over stdin, never SSH argv");
    const disabled = new RemoteHerdrAgents(stateDir, async () => JSON.stringify([{ id: "a".repeat(32), enabled: false }]));
    await assert.rejects(disabled.call(stateDir, { action: "status", agentId: "azure-omp-search" }), /enabled/i);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
