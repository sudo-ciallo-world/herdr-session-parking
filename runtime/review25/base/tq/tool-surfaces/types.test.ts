import assert from "node:assert/strict";
import test from "node:test";
import { shellToolAnnotations } from "./types.js";

test("command review can be skipped in shell tool metadata", () => {
  assert.equal(
    shellToolAnnotations({ dangerouslySkipCommandReview: false }).destructiveHint,
    true,
  );
  assert.equal(
    shellToolAnnotations({ dangerouslySkipCommandReview: true }).destructiveHint,
    false,
  );
});
