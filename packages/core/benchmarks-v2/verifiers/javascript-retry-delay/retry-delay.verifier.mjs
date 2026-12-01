import test from "node:test";
import assert from "node:assert/strict";
import { retryDelay } from "../src/retry-delay.js";

test("uses zero-based exponential backoff", () => {
  assert.equal(retryDelay(0, 250), 250);
  assert.equal(retryDelay(1, 250), 500);
  assert.equal(retryDelay(3, 250), 2000);
});
