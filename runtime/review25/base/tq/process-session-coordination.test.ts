import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ExecutionConflictError } from "./execution-coordinator.js";
import { ProcessSessionManager } from "./process-sessions.js";

test("unscoped control commands do not create checkout claims", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devspace-process-coordination-"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  const manager = new ProcessSessionManager({ stateDir: join(root, "state") });
  t.after(async () => {
    manager.shutdown();
    await delay(200);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const node = process.platform === "win32" ? `"${process.execPath}"` : JSON.stringify(process.execPath);
  const command = `${node} -e "setTimeout(() => {}, 30000)"`;

  const first = await manager.start({
    workspaceId: "workspace",
    workspaceRoot: workspace,
    cwd: workspace,
    command,
    yieldTimeMs: 0,
  });
  const second = await manager.start({
    workspaceId: "workspace",
    workspaceRoot: workspace,
    cwd: workspace,
    command,
    yieldTimeMs: 0,
  });
  assert.equal(first.running, true);
  assert.equal(second.running, true);
  assert.deepEqual(manager.executionCoordinator?.inspect(workspace), []);

  await manager.mutate(workspace, async () => undefined);
});

test("explicit command resources remain exclusive", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devspace-process-resource-"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  const manager = new ProcessSessionManager({ stateDir: join(root, "state") });
  t.after(async () => {
    manager.shutdown();
    await delay(200);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const node = process.platform === "win32" ? `"${process.execPath}"` : JSON.stringify(process.execPath);
  const command = `${node} -e "setTimeout(() => {}, 30000)"`;

  const first = await manager.start({
    workspaceId: "workspace",
    workspaceRoot: workspace,
    cwd: workspace,
    command,
    resources: ["herdr:control"],
    yieldTimeMs: 0,
  });
  assert.equal(first.running, true);
  await assert.rejects(
    manager.start({
      workspaceId: "workspace",
      workspaceRoot: workspace,
      cwd: workspace,
      command,
      resources: ["herdr:control"],
      yieldTimeMs: 0,
    }),
    ExecutionConflictError,
  );
});
