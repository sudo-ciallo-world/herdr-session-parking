import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { registerCodexTools } from "./tool-surfaces/codex.js";
import type { ToolRegistrationContext } from "./tool-surfaces/types.js";

function quotePath(path: string): string {
  return process.platform === "win32" ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`;
}

function nodeCommand(...paths: string[]): string {
  // CMD /s /c strips the first/last quotes when the command starts with a
  // quoted executable; CALL keeps the two independently quoted paths intact.
  return `${process.platform === "win32" ? "call " : ""}${quotePath(process.execPath)} ${paths.map(quotePath).join(" ")}`;
}

function fixture(t: { after(callback: () => void): void }, defaultCommandTimeoutMs = 800) {
  const dir = mkdtempSync(join(tmpdir(), "taskquay-command-timeout-"));
  const script = join(dir, "wait.cjs");
  writeFileSync(script, "console.log('ready:' + process.pid); setInterval(() => {}, 1000);");
  const manager = new ProcessSessionManager({ defaultCommandTimeoutMs });
  t.after(() => {
    manager.shutdown();
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/")));
    rmSync(dir, { recursive: true, force: true });
  });
  return { manager, dir, script, command: nodeCommand(script) };
}

function exists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("unpolled command expires after yielding and returns an explicit timeout", async (t) => {
  const { manager, dir, command } = fixture(t);
  const first = await manager.start({ workspaceId: "ws", cwd: dir, command, yieldTimeMs: 0 });
  assert.equal(first.running, true);
  assert.equal(first.timeoutMs, 800);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const result = await manager.write({ workspaceId: "ws", sessionId: first.sessionId!, yieldTimeMs: 2_000 });
  assert.equal(result.running, false);
  assert.equal(result.timedOut, true);
  assert.match(result.output, /runtime limit; terminating the process tree/);
  const pid = Number(/ready:(\d+)/.exec(result.output)?.[1]);
  assert.ok(pid > 0);
  assert.equal(exists(pid), false);
});

test("polling cannot keep a command running beyond its total runtime limit", async (t) => {
  const { manager, dir, command } = fixture(t);
  let result = await manager.start({ workspaceId: "ws", cwd: dir, command, yieldTimeMs: 0 });
  const sessionId = result.sessionId!;
  const deadline = Date.now() + 4_000;
  while (result.running && Date.now() < deadline) {
    result = await manager.write({ workspaceId: "ws", sessionId, yieldTimeMs: 100 });
  }
  assert.equal(result.running, false);
  assert.equal(result.timedOut, true);
});

test("an explicit longer timeout preserves intentional long work", async (t) => {
  const { manager, dir, command } = fixture(t, 400);
  const first = await manager.start({ workspaceId: "ws", cwd: dir, command, timeoutMs: 3_000, yieldTimeMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const result = await manager.write({ workspaceId: "ws", sessionId: first.sessionId!, yieldTimeMs: 0 });
  assert.equal(result.running, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.timeoutMs, 3_000);
  manager.terminate("ws", first.sessionId!);
});

test("natural completion clears the runtime timer without marking success as timeout", async (t) => {
  const { manager, dir, script } = fixture(t);
  writeFileSync(script, "console.log('done');");
  const result = await manager.start({
    workspaceId: "ws", cwd: dir,
    command: nodeCommand(script), yieldTimeMs: 2_000,
  });
  assert.equal(result.running, false);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.timedOut, false);
  await new Promise((resolve) => setTimeout(resolve, 900));
});

test("runtime expiry kills the descendant as well as the command wrapper", async (t) => {
  const { manager, dir, script } = fixture(t, 1_500);
  const parent = join(dir, "parent.cjs");
  writeFileSync(parent, [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, [process.argv[2]], { windowsHide: true, stdio: 'inherit' });",
    "console.log('child-pid:' + child.pid);",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const first = await manager.start({
    workspaceId: "ws", cwd: dir,
    command: nodeCommand(parent, script), yieldTimeMs: 0,
  });
  const result = await manager.write({ workspaceId: "ws", sessionId: first.sessionId!, yieldTimeMs: 5_000 });
  assert.equal(result.running, false);
  assert.equal(result.timedOut, true);
  const pid = Number(/child-pid:(\d+)/.exec(result.output)?.[1]);
  assert.ok(pid > 0);
  assert.equal(exists(pid), false);
});

test("invalid runtime limits reject before starting a command", async (t) => {
  const { manager, dir, command } = fixture(t);
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 86_400_001]) {
    await assert.rejects(manager.start({ workspaceId: "ws", cwd: dir, command, timeoutMs }), /Command timeout/);
  }
});

test("MCP schema forwards the runtime limit and exposes the timeout receipt", async (t) => {
  const { manager, dir, command } = fixture(t, 3_000);
  const server = new McpServer({ name: "timeout-fixture", version: "1" });
  registerCodexTools({
    server, processSessions: manager,
    config: { stateDir: dir, logging: { toolCalls: false }, subagents: { enabled: false, providers: [] } },
    workspaces: {
      getWorkspace: () => ({ id: "ws", root: dir }),
      resolveWorkingDirectory: () => dir,
    },
  } as unknown as ToolRegistrationContext);
  const client = new Client({ name: "timeout-test-host", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  const tools = await client.listTools();
  const exec = tools.tools.find((tool) => tool.name === "exec_command")!;
  assert.ok(exec.inputSchema.properties?.timeoutMs);
  const first = await client.callTool({
    name: "exec_command",
    arguments: { workspaceId: "ws", cmd: command, timeoutMs: 800, yieldTimeMs: 0 },
  });
  assert.equal(first.isError, undefined);
  const started = first.structuredContent as { sessionId: number; timeoutMs: number };
  assert.equal(started.timeoutMs, 800);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const response = await client.callTool({
    name: "write_stdin",
    arguments: { workspaceId: "ws", sessionId: started.sessionId, yieldTimeMs: 2_000 },
  });
  assert.equal(response.isError, undefined);
  const result = response.structuredContent as { timedOut: boolean; running: boolean; result: string };
  assert.equal(result.timedOut, true);
  assert.equal(result.running, false);
  assert.match(result.result, /Command timed out after 800 ms/);
});
