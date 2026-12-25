import assert from "node:assert/strict";
import { test } from "node:test";
import { guardReadOnlyCall, withReadOnlyTools } from "./read-only-tools.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";

test("read-only guard permits reads and blocks mutation paths", () => {
  for (const tool of ["apply_patch", "write", "edit", "exec_command", "bash", "write_stdin", "download_artifact", "unknown"]) {
    assert.ok(guardReadOnlyCall(tool, {}));
  }
  assert.equal(guardReadOnlyCall("read", {}), undefined);
  assert.equal(guardReadOnlyCall("open_workspace", {mode: "checkout"}), undefined);
  assert.ok(guardReadOnlyCall("open_workspace", {mode: "worktree"}));
  assert.ok(guardReadOnlyCall("open_workspace", {createDirectory: true}));
  assert.ok(guardReadOnlyCall("agent_task", {action: "continue"}));
});

test("runtime wrapper blocks cached write calls and forces worker readOnly", async () => {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const fake = {
    registerTool: (name: string, _definition: unknown, handler: (input: unknown) => Promise<unknown>) => { handlers.set(name, handler); },
    registerResource: () => {},
  } as unknown as McpRegistrationTarget;
  const guarded = withReadOnlyTools(fake);
  let called = false;
  (guarded.registerTool as Function)("exec_command", {}, () => { called = true; });
  const denied = await handlers.get("exec_command")!({cmd: "echo test"}) as {isError: boolean};
  assert.equal(denied.isError, true);
  assert.equal(called, false);
  (guarded.registerTool as Function)("agent_task", {}, (input: unknown) => input);
  const input = await handlers.get("agent_task")!({action: "start", readOnly: false}) as {readOnly: boolean};
  assert.equal(input.readOnly, true);
});
