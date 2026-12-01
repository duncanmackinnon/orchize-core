import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const content = await readFile("output/executive-brief.md", "utf8");
for (const heading of [
  "Executive Summary",
  "Evidence",
  "Recommendation",
  "Risks",
  "Next Steps"
]) {
  assert.match(content, new RegExp(`^##? ${heading}$`, "im"));
}
assert.match(content, /\$?420\s*million/i);
assert.match(content, /4\.2%/i);
assert.match(content, /filed|filing/i);
assert.ok(content.trim().split(/\s+/).length >= 120);
console.log("document artifact verified");
