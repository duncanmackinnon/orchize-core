import test from "node:test";
import assert from "node:assert/strict";
import { unique } from "../src/unique.js";

test("removes duplicates while preserving first-seen order", () => {
  assert.deepEqual(unique(["mid", "cheap", "mid", "frontier", "cheap"]), [
    "mid",
    "cheap",
    "frontier"
  ]);
});
