import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const result = JSON.parse(await readFile("output/sales-summary.json", "utf8"));
assert.equal(result.totalRevenue, 420);
assert.equal(result.totalGrossProfit, 160);
assert.ok(Math.abs(result.grossMarginPercent - 38.095238) < 0.01);
assert.equal(result.topRegionByRevenue, "South");
assert.equal(result.regionRevenue?.North, 200);
assert.equal(result.regionRevenue?.South, 220);
console.log("spreadsheet artifact verified");
