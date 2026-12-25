import assert from "node:assert/strict";
import test from "node:test";
import { ensureDesktopProject } from "./codex-projects.js";
import { ensureSavedDesktopProject } from "./codex-desktop-open.js";

const env = { DEVSPACE_CODEX_DESKTOP_INTEGRATION: "0", CODEX_HOME: "invalid-headless-test-home" };
test("headless registration skips Desktop control and does not require Desktop metadata", async () => {
  const receipt = await ensureDesktopProject(["nonexistent-headless-test-root"], [], env);
  assert.equal(receipt.status, "not_applicable");
  assert.equal(receipt.uiStatus, "unverified");
  assert.deepEqual(receipt.createdDirectories, []);
});
test("direct Desktop registration cannot bypass the headless service switch", async () => {
  await assert.rejects(
    ensureSavedDesktopProject(["nonexistent-headless-test-root"], env.CODEX_HOME, value => value, env),
    /Automatic Codex Desktop integration is disabled/,
  );
});
