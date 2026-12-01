import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const result = JSON.parse(await readFile("output/initiative-plan.json", "utf8"));
assert.deepEqual([...result.selectedInitiatives].sort(), ["Automation", "Compliance"]);
assert.equal(result.totalCost, 80);
assert.equal(result.totalExpectedValue, 155);
assert.match(String(result.rationale), /budget|compliance|required/i);
console.log("business artifact verified");
