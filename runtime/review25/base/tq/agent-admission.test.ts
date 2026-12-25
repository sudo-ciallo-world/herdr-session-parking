import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Result } from "better-result";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import type { LocalAgentDriver, LocalAgentRuntime, LocalAgentRunInput } from "./local-agent-runtime.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { ExecutionCoordinator, ExecutionConflictError } from "./execution-coordinator.js";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "devspace-admission-"));
  const checkout = join(root, "checkout"); mkdirSync(join(checkout, ".git"), { recursive: true });
  const stateDir = join(root, "state");
  const scope = { workspaceId: "ws_fixture", workspaceRoot: checkout };
  const calls: LocalAgentRunInput[] = [];
  const finishers: Array<() => void> = [];
  let blocked = true;
  const runtime: LocalAgentRuntime = {
    provider: "codex",
    run: async (input, callbacks) => {
      calls.push(input);
      const thread = `fixture-thread-${calls.length}`;
      await callbacks?.onSessionId?.(thread);
      if (blocked) await new Promise<void>((resolve) => { finishers.push(resolve); });
      return Result.ok({ provider: "codex", providerSessionId: thread, finalResponse: "verified fixture", items: [] });
    },
    releaseSession: async () => {}, isAlive: () => true,
    close: async () => { blocked = false; for (const finish of finishers.splice(0)) finish(); },
  };
  const driver: LocalAgentDriver = { provider: "codex", runtimeKey: () => "fixture", createRuntime: async () => Result.ok(runtime) };
  const manager = new LocalAgentManager({ store: new LocalAgentStore(stateDir), drivers: [driver],
    pool: new LocalAgentRuntimePool(), loadProfiles: async () => [], allowedRoots: [root],
    subagents: { enabled: true, queueWaitMs: 0, providers: [{ id: "codex", enabled: true }] } });
  const processes = new ProcessSessionManager({ stateDir });
  t.after(async () => { await manager.close(); processes.shutdown(); await delay(20); rmSync(root, { recursive: true, force: true }); });
  const release = async () => {
    blocked = false; for (const finish of finishers.splice(0)) finish();
    for (let i = 0; manager.activeTurnCount && i < 100; i++) await delay(5);
    assert.equal(manager.activeTurnCount, 0);
  };
  return { root, checkout, stateDir, scope, calls, manager, processes, release };
}

async function settleCalls(calls: unknown[], count: number) {
  for (let i = 0; calls.length < count && i < 100; i++) await delay(5);
  assert.equal(calls.length, count);
}

test("at least four independent provider turns enter concurrently without a fixed limit", async (t) => {
  const f = fixture(t);
  const results = await Promise.all(Array.from({ length: 4 }, (_, i) => f.manager.start({ ...f.scope,
    target: "codex", prompt: `task ${i}`, writeMode: "read_only" })));
  assert.equal(results.filter((r) => r.isOk()).length, 4);
  await settleCalls(f.calls, 4);
  await f.release();
});

test("same task key is durable idempotency; follow-up resumes the original thread", async (t) => {
  const f = fixture(t);
  const input = { ...f.scope, target: "codex", prompt: "one coherent task", taskKey: "issue-42" };
  const results = await Promise.all([f.manager.start(input), f.manager.start(input)]);
  assert(results[0]!.isOk() && results[1]!.isOk());
  const first = results[0]!; const second = results[1]!;
  if (first.isErr() || second.isErr()) throw new Error("fixture admission failed");
  assert.equal(first.value.id, second.value.id);
  await settleCalls(f.calls, 1);
  const different = await f.manager.start({ ...input, prompt: "different instructions" });
  assert(different.isErr());
  await f.release();
  const replay = await f.manager.start(input);
  assert(replay.isOk()); assert.equal(f.calls.length, 1);
  const continued = await f.manager.continue(first.value.id, "next acceptance phase", {}, f.scope);
  assert(continued.isOk());
  await settleCalls(f.calls, 2);
  assert.equal(f.calls[1]?.providerSessionId, "fixture-thread-1");
  await f.release();
});

test("host mutation and command may run beside an unrelated managed agent", async (t) => {
  const f = fixture(t);
  assert((await f.manager.start({ ...f.scope, target: "codex", prompt: "hold checkout" })).isOk());
  await settleCalls(f.calls, 1);
  let mutated = false;
  await f.processes.mutate(f.checkout, async () => { mutated = true; });
  assert.equal(mutated, true);
  const command = await f.processes.start({ workspaceId: f.scope.workspaceId, workspaceRoot: f.checkout,
    cwd: f.checkout, command: `node -p 1`, yieldTimeMs: 5000 });
  assert.equal(command.exitCode, 0);
  await f.release();
});

test("explicit shared resource prevents provider startup and close releases completed claims", async (t) => {
  const f = fixture(t);
  const owner = new ExecutionCoordinator(f.stateDir);
  const claim = owner.acquire({ workspaceRoot: f.checkout, kind: "command", resources: ["build:shared"] });
  const denied = await f.manager.start({ ...f.scope, target: "codex", prompt: "no competing build", resources: ["build:shared"] });
  assert(denied.isErr()); assert.equal(f.calls.length, 0);
  claim.release(); owner.close();
  assert((await f.manager.start({ ...f.scope, target: "codex", prompt: "held" })).isOk());
  await settleCalls(f.calls, 1);
  await f.manager.close();
  const verifier = new ExecutionCoordinator(f.stateDir);
  assert.equal(verifier.inspect(f.checkout).length, 0);
  verifier.close();
});
