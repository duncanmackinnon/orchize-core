import test from "node:test";
import assert from "node:assert/strict";
import { localArithmetic } from "./local-arithmetic.js";

test("exact medians cover even and odd lists, negatives, duplicates and singular lists", () => {
  for (const [list, value] of [["6, 2, 4", 4], ["-4, -7", -5.5], ["0, 0, 5, 7", 2.5], ["999999999999", 999999999999]] as const) {
    const result = localArithmetic("What is the median of " + list + "?");
    assert.equal(result?.executor, "median_v1");
    assert.equal(result.evidence.median, value);
  }
});

test("unresolved formats and additional requests stay with the normal router", () => {
  for (const text of ["Median of 1,000, 7", "Median of 1.5, 2.5", "Median of 2, 5 and plot it",
    "Median of 2, 4 assuming missing values are zero", "Median of the attached file", "Median of 1000000000000",
    "Median of " + Array(129).fill("1").join(", ")]) assert.equal(localArithmetic(text), undefined);
});
