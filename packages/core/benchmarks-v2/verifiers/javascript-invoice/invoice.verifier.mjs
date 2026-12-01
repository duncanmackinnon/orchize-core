import test from "node:test";
import assert from "node:assert/strict";
import { invoiceTotal } from "../src/invoice.js";

test("totals quantity multiplied by unit price", () => {
  assert.equal(
    invoiceTotal([
      { quantity: 2, unitPrice: 12.5 },
      { quantity: 3, unitPrice: 5 }
    ]),
    40
  );
});
