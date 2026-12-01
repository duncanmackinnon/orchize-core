import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("creates stable lowercase slugs", () => {
  assert.equal(slugify("  Capability Per Dollar  "), "capability-per-dollar");
  assert.equal(slugify("AI, routing & proof"), "ai-routing-proof");
});
