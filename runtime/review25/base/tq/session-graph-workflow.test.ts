import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import express from "express";
import type { ServerConfig } from "./config.js";
import type { LocalAgentRecord } from "./local-agent-store.js";
import {
  SessionGraphWorkflow, parseGraphReply, graphPolicySchema,
  type GraphAgents, type GraphContext, type GraphJob,
} from "./session-graph-workflow.js";
import { createSessionGraphRouter } from "./session-graph-router.js";
import { openDatabase } from "./db/client.js";

const policy = graphPolicySchema.parse({
  version: 1, manualPlanOnly: true, manualAcceptance: true, autoNextTask: false, autoEscalate: false,
  taskTimeLimitMinutes: null, planning: { provider: "pi" },
  routes: { ordinary: { provider: "pi" }, complex: { provider: "codex", model: "gpt-6-astra", effort: "low" },
    decisions: { provider: "claude" }, web_research: { provider: "chatgpt_web" } },
  instructions: ["测试规则，不调用真实模型"],
});
class FakeAgents implements GraphAgents {
  calls: any[] = [];
  records = new Map<string, LocalAgentRecord>();
  async start(input: any) {
    this.calls.push(input);
    const record: LocalAgentRecord = { id: randomUUID(), provider: input.target, profileName: input.target,
      workspaceRoot: input.workspaceRoot, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    this.records.set(record.id, record); return record;
  }
  async get(id: string) { return this.records.get(id)!; }
  async continue(id: string, root: string, prompt: string, requestKey: string, writeMode: string) {
    this.calls.push({ id, root, prompt, requestKey, writeMode });
    const record = this.records.get(id)!; record.status = "running"; return record;
  }
  finish(id: string, reply: unknown) {
    Object.assign(this.records.get(id)!, { status: "idle", latestResponse: JSON.stringify(reply), updatedAt: randomUUID() });
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "taskquay-graph-test-"));
  const path = join(root, "policy.json"); await writeFile(path, JSON.stringify(policy));
  const config = { stateDir: join(root, "state"), allowedRoots: [root], oauth: { ownerToken: "TEST-ONLY-OWNER" },
    subagents: { enabled: true, providers: ["pi", "codex", "claude"].map(id => ({ id, enabled: true })) } } as ServerConfig;
  const agents = new FakeAgents(), workflow = new SessionGraphWorkflow(config, agents, path);
  const input: GraphContext = { nodeId: "TEST-ONLY-task", title: "TEST ONLY", workspaceRoot: root, context: "完整原文",
    sourcesComplete: true, excluded: false, valueReason: "keep" };
  return { root, config, agents, workflow, input };
}
const owner = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const act = (job: GraphJob, action: string, text = "") => ({ action, text, revision: job.revision, opId: randomUUID() });

test("manual completion fences queued and running work, clears gates, and rejects later resume", async () => {
  const { workflow: w, agents, input } = await fixture();
  try {
    const job = await w.create(owner, input, randomUUID());
    const before = agents.calls.length;
    assert.deepEqual(await w.completeNodes("other-owner", [input.nodeId]), []);
    const [completed] = await w.completeNodes(owner, [input.nodeId]);
    assert.equal(completed.phase, "manual_completed");
    assert.equal(completed.dispatchPending, false);
    assert.equal(completed.gate, undefined);
    assert.equal(agents.records.get(job.agentId!)!.status, "running");
    await w.refresh();
    await assert.rejects(w.action(owner, job.id, act(completed, "resume", "TEST ONLY")), /手动完成/);
    assert.equal(agents.calls.length, before);
    assert.equal((await w.completeNodes(owner, [input.nodeId]))[0].manualCompletedAt, completed.manualCompletedAt);
  } finally { await w.close(); }
});

test("manual Plan never executes; one approval, gate resume, and manual acceptance", async () => {
  const { workflow: w, agents, input } = await fixture();
  try {
    await w.refresh(); assert.equal(agents.calls.length, 0);
    const opId = randomUUID();
    let job = await w.create(owner, input, opId);
    assert.equal(agents.calls.length, 1); assert.equal(agents.calls[0].writeMode, "read_only");
    const activity = { phase: "preparing", startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() } as const;
    agents.records.get(job.agentId!)!.progress = activity;
    await w.refresh(); job = w.get(owner, job.id);
    assert.equal(job.progress?.phase, "preparing");
    assert.equal(job.dispatched, false);
    assert.equal((await w.create(owner, input, opId)).id, job.id);
    assert.equal(agents.calls.length, 1);
    await assert.rejects(w.action(owner, job.id, act(job, "approve")), /必须先生成/);
    agents.finish(job.agentId!, { status: "plan_ready", route: "complex", plan: "只写测试报告", reason: "复杂实现" });
    await w.refresh(); job = w.get(owner, job.id);
    assert.equal(job.phase, "plan_ready"); assert.equal(agents.calls.length, 1);
    const approval = act(job, "approve");
    job = await w.action(owner, job.id, approval);
    assert.equal(job.phase, "running"); assert.equal(job.dispatched, true);
    assert.equal(agents.calls[1].target, "codex");
    assert.equal(agents.calls[1].model, "gpt-6-astra"); assert.equal(agents.calls[1].effort, "low");
    await w.action(owner, job.id, approval); assert.equal(agents.calls.length, 2);
    agents.finish(job.agentId!, { status: "needs_human", gate: { kind: "manual", action: "完成登录", reason: "需要本人", minutes: 1 } });
    await w.refresh(); job = w.get(owner, job.id);
    assert.equal(job.phase, "needs_human"); assert.equal(agents.calls.length, 2);
    const resume = act(job, "resume", "已完成");
    job = await w.action(owner, job.id, resume);
    await w.action(owner, job.id, resume); assert.equal(agents.calls.length, 3);
    agents.finish(job.agentId!, { status: "submitted", result: "测试结果和证据" });
    await w.refresh(); job = w.get(owner, job.id);
    assert.equal(job.phase, "submitted"); assert.equal(job.acceptedAt, undefined);
    await w.refresh(); assert.equal(agents.calls.length, 3);
    job = await w.action(owner, job.id, act(job, "accept"));
    assert.equal(job.phase, "accepted");
    assert.match(await readFile(join(job.artifactDir, "TASK_STATE.md"), "utf8"), /测试结果和证据/);
    assert.equal(agents.calls.length, 3);
  } finally { await w.close(); }
});

test("excluded/missing sources/foreign owner/stale approval are denied; provider errors do not escalate", async () => {
  const { workflow: w, agents, input } = await fixture();
  try {
    await assert.rejects(w.create(owner, { ...input, excluded: true }, randomUUID()), /已被 Graph 排除/);
    await assert.rejects(w.create(owner, { ...input, sourcesComplete: false }, randomUUID()));
    let job = await w.create(owner, input, randomUUID());
    assert.throws(() => w.get("another-owner", job.id), /找不到/);
    agents.finish(job.agentId!, { status: "plan_ready", route: "ordinary", plan: "可验收计划", reason: "普通工作" });
    await w.refresh();
    await assert.rejects(w.action(owner, job.id, act(job, "approve")), /已变化/);
    job = w.get(owner, job.id);
    job = await w.action(owner, job.id, act(job, "approve"));
    Object.assign(agents.records.get(job.agentId!)!, { status: "error", error: "TEST provider failed", updatedAt: randomUUID() });
    await w.refresh(); await w.refresh();
    assert.equal(w.get(owner, job.id).phase, "blocked"); assert.equal(agents.calls.length, 2);
    assert.equal(agents.calls[1].target, "pi"); assert.equal(agents.calls[1].model, undefined);
  } finally { await w.close(); }
});

test("Plan Gate continuation stays read-only; rule changes require explicit replan", async () => {
  const { workflow: w, agents, input } = await fixture();
  try {
    let job = await w.create(owner, input, randomUUID());
    agents.finish(job.agentId!, { status: "needs_human", gate: { kind: "decision", action: "确定交付范围", reason: "缺少目标" } });
    await w.refresh(); job = w.get(owner, job.id);
    job = await w.action(owner, job.id, act(job, "resume", "只检查"));
    assert.equal(agents.calls.at(-1).writeMode, "read_only");
    agents.finish(job.agentId!, { status: "plan_ready", route: "ordinary", plan: "只检查", reason: "普通" });
    await w.refresh(); job = w.get(owner, job.id);
    const before = await w.policy(); await w.savePolicy(before.value, before.hash);
    await assert.rejects(w.action(owner, job.id, act(job, "approve")), /规则已变化/);
    job = await w.action(owner, job.id, act(job, "replan"));
    assert.equal(job.policy.version, 2); assert.equal(job.phase, "planning");
  } finally { await w.close(); }
});

test("restart preserves submitted state and never starts a worker; malformed replies are not completion", async () => {
  assert.throws(() => parseGraphReply("任务全部完成！"));
  const f = await fixture(); let job = await f.workflow.create(owner, f.input, randomUUID());
  f.agents.finish(job.agentId!, { status: "submitted", result: "企图跳过 Plan" });
  await f.workflow.refresh();
  assert.equal(f.workflow.get(owner, job.id).phase, "blocked");
  await f.workflow.close();
  const w = new SessionGraphWorkflow(f.config, f.agents, join(f.root, "policy.json"));
  try { w.start(); await w.refresh(); assert.equal(f.agents.calls.length, 1); assert.equal(w.get(owner, job.id).phase, "blocked"); }
  finally { await w.close(); }
});

test("web execution drops the planning worker and cannot consume its reply", async () => {
  const { workflow: w, agents, input } = await fixture();
  try {
    let job = await w.create(owner, input, randomUUID());
    agents.finish(job.agentId!, { status: "plan_ready", route: "web_research", plan: "网页调研", reason: "纯调研" });
    await w.refresh(); job = w.get(owner, job.id);
    job = await w.action(owner, job.id, act(job, "approve"));
    assert.equal(job.agentId, undefined);
    assert.equal(job.dispatchPending, false);
    await w.refresh();
    assert.equal(w.get(owner, job.id).phase, "running");
    assert.equal(w.pendingWeb().length, 1);
    assert.equal(agents.calls.length, 1);
  } finally { await w.close(); }
});

test("interrupted dispatch becomes blocked without resending on restart", async () => {
  const f = await fixture();
  const job = await f.workflow.create(owner, f.input, randomUUID());
  await f.workflow.close();
  const db = openDatabase(f.config.stateDir);
  job.dispatchPending = true;
  job.agentId = undefined;
  db.sqlite.prepare("UPDATE sg_workflows SET data=? WHERE id=?").run(JSON.stringify(job), job.id);
  db.close();
  const w = new SessionGraphWorkflow(f.config, f.agents, join(f.root, "policy.json"));
  try {
    w.start(); await w.refresh();
    assert.equal(w.get(owner, job.id).phase, "blocked");
    assert.match(w.get(owner, job.id).error!, /不会自动重发/);
    assert.equal(f.agents.calls.length, 1);
  } finally { await w.close(); }
});

test("local origin + paired token required; public tunnel and websites cannot execute", async () => {
  const f = await fixture(), app = express();
  const integration = createSessionGraphRouter(f.config, f.workflow);
  app.use("/session-graph", integration.router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const post = (path: string, body: unknown, headers: Record<string,string> = {}) =>
    fetch(`http://127.0.0.1:${port}/session-graph${path}`, { method: "POST",
      headers: { "Content-Type": "application/json", Origin: owner, ...headers }, body: JSON.stringify(body) });
  try {
    const health = await post("/health", {});
    assert.equal(health.status, 200);
    assert.equal((await health.json()).integration, "session-graph");
    assert.equal((await post("/state", {})).status, 401);
    assert.equal((await post("/pair", { ownerToken: "TEST-ONLY-OWNER" }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await post("/pair", { ownerToken: "TEST-ONLY-OWNER" }, { "x-forwarded-for": "127.0.0.1" })).status, 403);
    const pair = await (await post("/pair", { ownerToken: "TEST-ONLY-OWNER" })).json();
    assert.equal((await post("/state", {}, { "X-Graph-Token": pair.token })).status, 200);
    assert.equal(f.agents.calls.length, 0);
    assert.equal((await post("/complete", { nodeIds: [f.input.nodeId] })).status, 401);
    const job = await f.workflow.create(owner, f.input, randomUUID());
    const complete = await post("/complete", { nodeIds: [f.input.nodeId] }, { "X-Graph-Token": pair.token });
    assert.equal(complete.status, 200);
    const receipt = await complete.json();
    assert.equal(receipt.jobs[0].id, job.id);
    assert.equal(receipt.jobs[0].phase, "manual_completed");
    assert.deepEqual(receipt.submissions, []);
    assert.equal(f.agents.calls.length, 1, "completion neither starts nor resumes an agent");
  } finally { await integration.close(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
