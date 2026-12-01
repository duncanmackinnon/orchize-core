import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const result = JSON.parse(await readFile("output/research-brief.json", "utf8"));
assert.equal(result.reportedRevenueMillions, 420);
assert.ok(Math.abs(result.customerChurnPercent - 4.2) < 0.01);
assert.ok(Array.isArray(result.citations));
assert.ok(result.citations.includes("sources/annual-filing.md"));
assert.ok(result.citations.includes("sources/customer-operations.md"));
assert.ok(!result.citations.includes("sources/anonymous-forum.md"));
assert.match(String(result.sourceAssessment), /unverified|conflict|reject/i);
console.log("research artifact verified");
