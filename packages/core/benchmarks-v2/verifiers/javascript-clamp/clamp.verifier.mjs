import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/clamp.js";

test("clamps values to the inclusive range", () => {
  assert.equal(clamp(12, 0, 10), 10);
  assert.equal(clamp(-2, 0, 10), 0);
  assert.equal(clamp(6, 0, 10), 6);
});
