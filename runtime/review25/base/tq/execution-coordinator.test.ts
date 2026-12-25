import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { ExecutionCoordinator, ExecutionConflictError, canonicalExecutionRoot } from "./execution-coordinator.js";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "devspace-coordination-"));
  const a = join(root, "a"); const b = join(root, "b");
  mkdirSync(join(a, ".git"), { recursive: true }); mkdirSync(join(b, ".git"), { recursive: true });
  const first = new ExecutionCoordinator(join(root, "state"));
  const second = new ExecutionCoordinator(join(root, "state"));
  t.after(() => { first.close(); second.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, a, b, first, second };
}

test("independent connections can run a command beside a held checkout claim", (t) => {
  const { a, first, second } = fixture(t);
  const claim = first.acquire({ workspaceRoot: a, kind: "agent", agentId: "agent-a" });
  const command = second.acquire({ workspaceRoot: a, kind: "command" });
  assert.equal(second.inspect(a).some((entry) => entry.kind === "command"), true);
  command.release();
  claim.release();
});

test("commands do not occupy the checkout lock, while explicit resources still coordinate", (t) => {
  const { a, first, second } = fixture(t);
  const mutation = first.acquire({ workspaceRoot: a, kind: "mutation" });
  const command = second.acquire({ workspaceRoot: a, kind: "command" });
  const anotherCommand = second.acquire({ workspaceRoot: a, kind: "command" });
  mutation.release(); command.release(); anotherCommand.release();

  const resourceCommand = first.acquire({ workspaceRoot: a, kind: "command", resources: ["herdr:control"] });
  assert.throws(
    () => second.acquire({ workspaceRoot: a, kind: "command", resources: ["herdr:control"] }),
    ExecutionConflictError,
  );
  resourceCommand.release();
});

test("independent writes in the same checkout run concurrently", (t) => {
  const { a, first, second } = fixture(t);
  const mutation = first.acquire({ workspaceRoot: a, kind: "mutation" });
  const writer = second.acquire({ workspaceRoot: a, kind: "agent", agentId: "writer" });
  writer.release();
  mutation.release();
});

test("canonical checkout covers nested directories and aliases", (t) => {
  const { root, a, first, second } = fixture(t);
  const nested = join(a, "src"); mkdirSync(nested);
  const alias = join(root, "alias"); symlinkSync(a, alias, process.platform === "win32" ? "junction" : "dir");
  assert.equal(canonicalExecutionRoot(nested), canonicalExecutionRoot(alias));
  const claim = first.acquire({ workspaceRoot: a, kind: "agent", resources: ["file:src/shared.ts"] });
  assert.throws(() => second.acquire({ workspaceRoot: nested, kind: "agent", resources: ["file:src/shared.ts"] }), ExecutionConflictError);
  const independent = second.acquire({ workspaceRoot: alias, kind: "mutation", resources: ["file:src/other.ts"] });
  independent.release(); claim.release();
});

test("there is no fixed global agent limit", (t) => {
  const { root, a, b, first, second } = fixture(t);
  const claims = [first.acquire({ workspaceRoot: a, kind: "agent", agentId: "a" }),
    second.acquire({ workspaceRoot: b, kind: "agent", agentId: "b" })];
  const c = join(root, "c"); mkdirSync(join(c, ".git"), { recursive: true });
  for (let index = 0; index < 18; index++) claims.push(second.acquire({ workspaceRoot: c, kind: "agent", agentId: `c-${index}` }));
  for (const claim of claims) claim.release();
});

test("read claims still enforce provider thread ownership and explicit resource exclusion", (t) => {
  const { a, b, first, second } = fixture(t);
  const claim = first.acquire({ workspaceRoot: a, kind: "agent", access: "read", agentId: "a", threadKey: "codex:shared" });
  assert.throws(() => second.acquire({ workspaceRoot: a, kind: "agent", access: "read", agentId: "b", threadKey: "codex:shared" }), ExecutionConflictError);
  const other = second.acquire({ workspaceRoot: b, kind: "agent", access: "read", agentId: "b" });
  assert.throws(() => other.bindThread("codex:shared"), ExecutionConflictError);
  other.release(); claim.release();
});

test("explicit shared build resources exclude independent worktrees", (t) => {
  const { a, b, first, second } = fixture(t);
  const claim = first.acquire({ workspaceRoot: a, kind: "command", resources: ["gradle:shared-output"] });
  assert.throws(() => second.acquire({ workspaceRoot: b, kind: "command", resources: ["gradle:shared-output"] }), ExecutionConflictError);
  second.acquire({ workspaceRoot: b, kind: "command", resources: ["gradle:other-output"] }).release();
  claim.release();
});

test("failed mutation releases its claim, not another owner's claim", async (t) => {
  const { a, b, first, second } = fixture(t);
  const other = second.acquire({ workspaceRoot: b, kind: "command" });
  await assert.rejects(first.run({ workspaceRoot: a, kind: "mutation" }, async () => { throw new Error("fixture"); }));
  assert.equal(first.inspect(a).length, 0);
  assert.equal(first.inspect(b).length, 1);
  other.release();
});

test("closing connection does not steal an uncertain same-agent operation or replay it", (t) => {
  const { a, first, second } = fixture(t);
  first.acquire({ workspaceRoot: a, kind: "agent", agentId: "unfinished" });
  first.close();
  assert.throws(() => second.acquire({ workspaceRoot: a, kind: "agent", agentId: "unfinished" }), ExecutionConflictError);
  assert.equal(second.inspect(a)[0]?.agentId, "unfinished");
});

test("a separate Node process cannot enter a held explicit resource", (t) => {
  const { root, a, first } = fixture(t);
  const claim = first.acquire({ workspaceRoot: a, kind: "agent", agentId: "parent", resources: ["file:shared.ts"] });
  const moduleUrl = new URL("./execution-coordinator.ts", import.meta.url).href;
  const script = `import {ExecutionCoordinator} from ${JSON.stringify(moduleUrl)};
    const c = new ExecutionCoordinator(${JSON.stringify(join(root, "state"))});
    try { c.acquire({workspaceRoot:${JSON.stringify(a)},kind:'agent',resources:['file:shared.ts']}); process.exitCode=99; }
    catch(e) { process.exitCode=e.code==='EXECUTION_CONFLICT'?0:98; }
    finally { c.close(); }`;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { timeout: 10_000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  claim.release();
});
