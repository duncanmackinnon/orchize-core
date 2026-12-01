import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const result = JSON.parse(await readFile("output/finance-analysis.json", "utf8"));
assert.ok(Math.abs(result.revenueGrowthPercent - 20) < 0.01);
assert.ok(Math.abs(result.currentGrossMarginPercent - 35) < 0.01);
assert.ok(Math.abs(result.previousGrossMarginPercent - 40) < 0.01);
assert.ok(Math.abs(result.grossMarginChangePercentagePoints - -5) < 0.01);
assert.match(String(result.recommendation), /cost|margin|cogs/i);
console.log("finance artifact verified");
