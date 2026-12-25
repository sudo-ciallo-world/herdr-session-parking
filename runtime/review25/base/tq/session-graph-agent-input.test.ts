import assert from "node:assert/strict";
import { test } from "node:test";
import { agentInputState, sendAgentInput } from "./session-graph-agent-input.js";

const session = { paneId: "TEST:p1", terminalId: "TEST-terminal", agent: "codex", state: "idle" };
const frame = (draft = "") => `TEST ONLY answer\n\n\u001b[1m›\u001b[0m ${draft}\n\nGPT-6.1-Sol high · F:\\TEST_ONLY · Context 90% left`;
test("background replies reject desktop drafts and require a target submission receipt", async () => {
  let draft = "TEST ONLY unsent desktop text", sent = 0;
  const call = async (method: string) => {
    if (method === "agent.read") return { read: { text: frame(draft), truncated: false } };
    if (method === "agent.prompt") { sent++; return { type: "agent_prompted", agent: { terminal_id: session.terminalId } }; }
    throw Error("unexpected " + method);
  };
  assert.equal((await agentInputState(call, session)).state, "dirty");
  await assert.rejects(sendAgentInput(call, session, { text: "TEST ONLY" }, async () => {}), /草稿/);
  assert.equal(sent, 0);
  draft = ""; await sendAgentInput(call, session, { text: "TEST ONLY" }, async () => {});
  assert.equal(sent, 1);
  await assert.rejects(sendAgentInput(async method => method === "agent.read"
    ? { read: { text: frame(), truncated: false } } : {}, session, { text: "TEST ONLY" }, async () => {}), /未确认/);
});
test("structured answers cannot target a changed question or overwrite a question draft", async () => {
  const menu = "TEST ONLY question\n\n› 1. Recommended\n  2. Type here\n\nenter submit · esc skip · tab main prompt";
  let writes = 0;
  const call = async () => { writes++; return { read: { text: menu, truncated: false } }; };
  const state = await agentInputState(call, { ...session, state: "blocked" });
  assert.equal(state.state, "question");
  const before = writes;
  await assert.rejects(sendAgentInput(call, session, { text: "TEST ONLY", questionIdentity: "stale question" },
    async () => {}), /变化/);
  assert.equal(writes, before + 1);
});
