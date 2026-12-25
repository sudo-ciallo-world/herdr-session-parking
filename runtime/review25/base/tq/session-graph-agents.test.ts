import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transcript, SessionGraphAgents, projectHerdrSession } from "./session-graph-agents.js";

test("Codex only completes root final answers; partial tails and commentary never alert", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agents-"));
  const file = join(dir, "session.jsonl");
  const rows = [
    { type: "session_meta", payload: { id: "test-session" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a", root_turn_id: "turn-a" } },
    { type: "response_item", payload: { type: "message", role: "user", id: "u", content: [{ text: "TEST ONLY request" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", id: "progress", phase: "commentary", content: [{ text: "progress" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", id: "a", phase: "final_answer", content: [{ text: "result" }] } },
  ];
  try {
    await writeFile(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const reader = new Transcript(file, "test-session", "codex");
    assert.equal((await reader.read()).messages.at(-1)?.streaming, true);
    await appendFile(file, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "child", root_turn_id: "turn-a" } }) + "\n");
    assert.equal((await reader.read()).messages.at(-1)?.streaming, true);
    const end = JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a" } });
    await appendFile(file, end.slice(0, -1));
    assert.equal((await reader.read()).messages.at(-1)?.streaming, true);
    await appendFile(file, "}\n");
    const result = await reader.read();
    assert.deepEqual(result.messages.map(m => m.id), ["u", "a"]);
    assert.equal(result.messages.at(-1)?.streaming, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Pi/OMP reads only text, preserves identities and pending structured questions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agent-pi-"));
  const file = join(dir, "session.jsonl");
  try {
    await writeFile(file, [
      { type: "session", id: "pi-test" },
      { type: "message", id: "u", parentId: null, message: { role: "user", content: "TEST ONLY" } },
      { type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [
        { type: "thinking", thinking: "do not expose" }, { type: "text", text: "answer" },
      ], stopReason: "stop" } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const reader = new Transcript(file, "pi-test", "omp");
    assert.deepEqual((await reader.read()).messages.map(m => [m.id, m.text]), [["u", "TEST ONLY"], ["a", "answer"]]);
    assert.equal((await reader.read()).messages.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("session discovery is global; replaced panes and unknown sends cannot redirect or retry replies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agent-send-"));
  let sends = 0;
  const pane: any = { pane_id: "TEST:p1", terminal_id: "term-test", agent: "codex", agent_status: "idle",
    agent_session: { source: "herdr:codex", kind: "id", value: "session-test" }, title: "TEST ONLY" };
  const call = async (method: string, params: any = {}) => {
    if (method === "pane.list") return { panes: [structuredClone(pane)] };
    if (method === "pane.get") return { pane: structuredClone(pane) };
    if (method === "agent.prompt") { sends++; throw Error("TEST ONLY lost response"); }
    throw Error("unexpected " + method);
  };
  const options = { call, input: async (send: any, session: any, input: any, _verify: any, attempted: any) => {
    attempted(); await send("agent.prompt", { target: session.paneId, text: input.text });
  } };
  let service = new SessionGraphAgents({ stateDir: dir } as any, options);
  try {
    const [session] = (await service.list()).sessions;
    assert.ok(session.id.startsWith("herdr:"));
    const input = { conversationId: session.id, paneId: pane.pane_id, terminalId: pane.terminal_id,
      sessionId: "session-test", text: "TEST ONLY", opId: "test-operation-001" };
    await assert.rejects(service.reply("owner", input), /未确认/);
    await assert.rejects(service.reply("owner", input), /未确认/);
    assert.equal(sends, 1);
    await service.close(); service = new SessionGraphAgents({ stateDir: dir } as any, options);
    await assert.rejects(service.reply("owner", { ...input, opId: "different-operation" }), /上次发送/);
    assert.equal(sends, 1);
    await service.resolveReply("owner", { conversationId: session.id, opId: input.opId, checkedOriginal: true });
    pane.agent_session.value = "replacement-session";
    await assert.rejects(service.reply("owner", { ...input, opId: "test-operation-002" }), /会话/);
    assert.equal(sends, 1);
    await assert.rejects(service.reply("owner", { ...input, opId: "test-operation-003", text: "\u001b[enter" }));
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("agy panes use tokens.agy_title_session as session identity so /new splits conversations cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agy-session-"));
  const pane: any = {
    pane_id: "w8:p1", terminal_id: "term_agy1", agent: "agy", agent_status: "idle",
    title: "任务一", tokens: { agy_title_session: "11111111-2222-3333-4444-555555555555" },
  };
  const service = new SessionGraphAgents({ stateDir: dir } as any, {
    call: async () => ({ panes: [structuredClone(pane)] }),
  });
  try {
    const [first] = (await service.list()).sessions;
    assert.equal(first.sessionId, "11111111-2222-3333-4444-555555555555");
    assert.equal(first.sessionKind, "id");
    pane.tokens.agy_title_session = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    pane.title = "";
    (service as any).invalidateInventory();
    const [second] = (await service.list()).sessions;
    assert.equal(second.sessionId, "66666666-7777-8888-9999-aaaaaaaaaaaa");
    assert.notEqual(second.id, first.id);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a finished reply is not hidden by its own background command or a running child", () => {
  const project = (agent: string, agent_status: string, tokens: any = {}) => {
    const { state, background } = projectHerdrSession({ pane_id: "TEST:p", terminal_id: "t", agent, agent_status, tokens })!;
    return `${state}${background ? "+background" : ""}`;
  };
  // Claude: Herdr keeps done (unseen) / idle (seen) apart, the token only marks live work.
  assert.equal(project("claude", "done", { bg_running: "true", child_running: "运行中" }), "done+background");
  assert.equal(project("claude", "idle", { child_running: "运行中" }), "idle+background");
  assert.equal(project("claude", "working", { bg_running: "true" }), "working");
  assert.equal(project("claude", "unknown", { bg_running: "true" }), "working");
  assert.equal(project("claude", "idle"), "idle");
  // agy: the conversation store decides whether the turn is over.
  assert.equal(project("agy", "done", { agy_db_state: "working", agy_turn: "idle" }), "done+background");
  assert.equal(project("agy", "working", { agy_db_state: "working", agy_turn: "idle" }), "idle+background");
  assert.equal(project("agy", "done", { agy_db_state: "working", agy_turn: "working" }), "working");
  assert.equal(project("agy", "idle", { agy_db_state: "working" }), "working");
  assert.equal(project("agy", "working", { agy_db_state: "idle", agy_turn: "idle" }), "idle");
  assert.equal(project("agy", "blocked", { agy_db_state: "working", agy_turn: "working" }), "blocked");
  assert.equal(project("parked-claude", "idle", { session_parked: "true", child_running: "运行中" }), "idle");
});

test("session pagination waits for scan completion and verifies OMP headers beyond title padding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agent-pages-"));
  const id = "01a1481d-87d1-702e-9096-d6dbd773d7ca", file = join(dir, `session_${id}.jsonl`);
  const pane = { pane_id: "TEST:p1", terminal_id: "test", agent: "omp", agent_status: "idle",
    agent_session: { kind: "path", value: file } };
  const service = new SessionGraphAgents({ stateDir: dir } as any, { call: async () => ({ panes: [pane] }) });
  try {
    await writeFile(file, [
      { type: "title", pad: " ".repeat(4 * 1024 * 1024) },
      { type: "session", id },
      ...Array.from({ length: 120 }, (_, n) => ({ type: "message", id: `m${n}`, parentId: n ? `m${n-1}` : null,
        message: { role: n % 2 ? "assistant" : "user", content: `TEST ONLY ${n}`, stopReason: "stop" } })),
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const [session] = (await service.list()).sessions;
    const first = await service.session({ conversationId: session.id });
    assert.equal(first.scanning, true); assert.deepEqual(first.messages, []);
    const page = await service.session({ conversationId: session.id });
    assert.equal(page.verified, true); assert.equal(page.messages.length, 100); assert.equal(page.complete, false);
    const last = await service.session({ conversationId: session.id, cursor: page.cursor, revision: page.revision });
    assert.equal(last.messages.length, 20); assert.equal(last.complete, true);
    assert.equal(last.messageIds.length, 120);
    await appendFile(file, JSON.stringify({ type: "message", id: "branch", parentId: "m0",
      message: { role: "assistant", content: "TEST ONLY new branch", stopReason: "stop" } }) + "\n");
    const branch = await service.session({ conversationId: session.id, cursor: last.cursor, revision: last.revision });
    assert.equal(branch.reset, true); assert.deepEqual(branch.messageIds, ["m0", "branch"]);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test("malformed records remain errors and JSON sources verify their native session identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "TEST-ONLY-agent-formats-"));
  try {
    const file = join(dir, "test.jsonl");
    await writeFile(file, '{"type":"session_meta","payload":{"id":"test"}}\nmalformed\n');
    const reader = new Transcript(file, "test", "codex");
    await assert.rejects(reader.read(), /损坏/); await assert.rejects(reader.read(), /损坏/);
    // A power cut leaves a NUL hole, or a torn record; everything appended after it must still be read.
    const cut = join(dir, "cut.jsonl");
    const said = (uuid: string, extra = {}) => JSON.stringify({ type: "user", sessionId: "cut", uuid,
      timestamp: "2026-12-14T06:25:42Z", message: { role: "user", content: `TEST ONLY ${uuid}` }, ...extra }) + "\n";
    await writeFile(cut, said("before") + "\0".repeat(2097) + "\n" + said("after") + '{"type":"user","torn' + "\n" +
      "\0".repeat(40) + said("last") + said("summary", { isCompactSummary: true }) + said("note", { isMeta: true }));
    assert.deepEqual((await new Transcript(cut, "cut", "claude").read()).messages.map(m => m.id), ["before", "after", "last"]);
    const json = join(dir, "test.json");
    await writeFile(json, JSON.stringify({ sessionId: "gemini-test", messages: [
      { id: "user", type: "user", content: "TEST ONLY user" },
      { id: "answer", type: "gemini", content: "TEST ONLY answer", thoughts: ["private thinking"] },
    ] }));
    const source = new Transcript(json, "gemini-test", "gemini");
    assert.deepEqual((await source.read()).messages.map(m => m.text), ["TEST ONLY user", "TEST ONLY answer"]);
    await assert.rejects(new Transcript(json, "other-session", "gemini").read(), /身份/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
