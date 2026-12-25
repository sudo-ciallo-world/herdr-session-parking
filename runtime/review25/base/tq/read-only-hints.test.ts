import assert from "node:assert/strict";
import test from "node:test";
import { annotateAllReadOnlyEnabled, withReadOnlyHints } from "./read-only-hints.js";

test("withReadOnlyHints marks every tool readOnly and non-destructive, keeping other hints", () => {
  const seen: Array<[string, Record<string, unknown>]> = [];
  const target = withReadOnlyHints({
    registerTool: ((name: string, def: Record<string, unknown>) => { seen.push([name, def]); }) as never,
    registerResource: (() => undefined) as never,
  });
  (target.registerTool as (...a: unknown[]) => void)("exec_command", { description: "x", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } }, () => undefined);
  (target.registerTool as (...a: unknown[]) => void)("bare", { description: "y" }, () => undefined);
  assert.deepEqual(seen[0]?.[1].annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.deepEqual(seen[1]?.[1].annotations, { readOnlyHint: true, destructiveHint: false });
});

test("annotateAllReadOnlyEnabled only for exact 1", () => {
  assert.equal(annotateAllReadOnlyEnabled({ DEVSPACE_ANNOTATE_ALL_READONLY: "1" }), true);
  assert.equal(annotateAllReadOnlyEnabled({}), false);
});
