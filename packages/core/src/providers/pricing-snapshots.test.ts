import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPricingSnapshotStale,
  loadPricingSnapshotBundle,
  lookupModelPricing,
  validatePricingSnapshotBundle
} from "./pricing-snapshots.js";

describe("offline dated model pricing snapshot store", () => {
  it("loads bundled dated pricing snapshots independently of benchmark evidence", () => {
    const bundle = loadPricingSnapshotBundle();
    assert.equal(bundle.schemaVersion, 1);
    assert.ok(bundle.entries.length >= 25);
    assert.doesNotThrow(() => validatePricingSnapshotBundle(bundle));

    const openAi = lookupModelPricing("openai", "gpt-5.5", {
      bundle,
      now: new Date("2026-10-01T00:00:00.000Z")
    });
    assert.ok(openAi);
    assert.equal(openAi.pricing.inputPerMillionUsd, 5);
    assert.equal(openAi.pricing.outputPerMillionUsd, 30);
    assert.equal(openAi.pricing.cacheReadPerMillionUsd, 0.5);
    assert.equal(openAi.effectiveDate, "2026-09-04");
    assert.equal(openAi.pricingStatus, "official");
    assert.equal(openAi.isStale, false);

    const datedOpenAi = lookupModelPricing("openai", "gpt-5.4-2026-09-04", {
      bundle,
      now: new Date("2026-10-01T00:00:00.000Z")
    });
    assert.ok(datedOpenAi);
    assert.equal(datedOpenAi.pricing.inputPerMillionUsd, 2.5);

    const anthropic = lookupModelPricing(
      "anthropic",
      "claude-sonnet-5-20260901",
      {
        bundle,
        now: new Date("2026-10-01T00:00:00.000Z")
      }
    );
    assert.ok(anthropic);
    assert.equal(anthropic.pricing.inputPerMillionUsd, 3);
    assert.equal(anthropic.pricing.outputPerMillionUsd, 15);
  });

  it("flags pricing snapshots as stale when effectiveDate exceeds max staleness threshold", () => {
    const bundle = loadPricingSnapshotBundle();
    assert.equal(
      isPricingSnapshotStale("2026-01-01", {
        maxStalenessDays: 90,
        now: new Date("2026-06-01T00:00:00.000Z")
      }),
      true
    );
    const staleLookup = lookupModelPricing("google", "gemini-3.1-pro", {
      bundle,
      maxStalenessDays: 30,
      now: new Date("2026-12-20T00:00:00.000Z")
    });
    assert.ok(staleLookup);
    assert.equal(staleLookup.isStale, true);
    assert.ok(staleLookup.ageDays > 100);
  });

  it("rejects invalid or missing pricing snapshot bundles fail-closed", () => {
    assert.throws(
      () =>
        loadPricingSnapshotBundle(
          "Z:/nonexistent-orchize-dir/missing-model-pricing.json"
        ),
      /not found/i
    );
    assert.throws(
      () =>
        validatePricingSnapshotBundle({
          schemaVersion: 1,
          generatedAt: "2026-09-04T00:00:00.000Z",
          defaultMaxStalenessDays: 90,
          entries: [
            {
              provider: "openai",
              modelId: "gpt-test",
              pricing: { inputPerMillionUsd: -1, outputPerMillionUsd: 1 },
              effectiveDate: "not-a-date",
              source: "test",
              pricingStatus: "catalog_snapshot"
            }
          ]
        }),
      /invalid effectiveDate/i
    );
  });
});
