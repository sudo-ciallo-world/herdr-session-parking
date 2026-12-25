import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionGraphAgents } from "./session-graph-agents.js";

test("inventory coalesces callers, expires, owns its copies and retries after Herdr failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST_ONLY_inventory_"));
  let calls = 0, fail = false, release: () => void = () => {};
  let barrier = new Promise<void>(resolve => { release = resolve; });
  const service = new SessionGraphAgents({ stateDir: dir } as any, { call: async () => {
    calls++; await barrier;
    if (fail) throw Error("TEST ONLY offline");
    return { panes: [{ pane_id: "TEST:p", terminal_id: "TEST:term", agent: "codex",
      agent_session: { kind: "id", value: "TEST_ONLY" } }] };
  } });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const first = service.list(), second = service.list();
    assert.equal(calls, 1); release();
    const [a, b] = await Promise.all([first, second]);
    a.sessions.length = 0;
    assert.equal(b.sessions.length, 1);
    assert.equal((await service.list()).sessions.length, 1);
    assert.equal(calls, 1);
    now += 1501; fail = true;
    await assert.rejects(service.list(), /offline/);
    fail = false;
    await service.list();
    assert.equal(calls, 3);
  } finally { Date.now = originalNow; release(); await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("successful and ambiguous replies invalidate a warm inventory without replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST_ONLY_inventory_reply_"));
  let state = "blocked", calls = 0, fail = false;
  const pane = () => ({ pane_id: "TEST:p", terminal_id: "TEST:term", agent: "codex",
    agent_status: state, agent_session: { kind: "id", value: "TEST_ONLY_reply" } });
  const service = new SessionGraphAgents({ stateDir: dir } as any, {
    call: async method => {
      if (method === "pane.list") { calls++; return { panes: [pane()] }; }
      if (method === "pane.get") return { pane: pane() };
      throw Error(method);
    },
    input: async (_call, _session, _input, _verify, attempted) => {
      attempted(); state = "working";
      if (fail) throw Error("TEST ONLY lost receipt");
    },
  });
  try {
    const [session] = (await service.list()).sessions;
    const input = { conversationId: session.id, paneId: session.paneId,
      terminalId: session.terminalId, sessionId: session.sessionId, text: "TEST ONLY",
      opId: "TEST_ONLY_op1" };
    await service.reply("TEST_ONLY", input);
    assert.equal((await service.list()).sessions[0].state, "working");
    assert.equal(calls, 2);
    state = "blocked"; (service as any).invalidateInventory(); await service.list();
    fail = true;
    await assert.rejects(service.reply("TEST_ONLY", { ...input, opId: "TEST_ONLY_op2" }), /不会自动重发/);
    assert.equal((await service.list()).sessions[0].state, "working");
    assert.equal(calls, 4);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});
