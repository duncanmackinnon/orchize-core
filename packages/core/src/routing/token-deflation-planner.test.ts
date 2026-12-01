import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TokenDeflationPlanner,
  type ModelPriceSnapshot
} from "./token-deflation-planner.js";

describe("TokenDeflationPlanner: Forward-Looking Intelligence Cost Curves", () => {
  const fixedBaseDate = new Date("2026-01-01T00:00:00Z");
  const planner = new TokenDeflationPlanner(0.70, fixedBaseDate); // 70% deflation / year

  const mockModels: ModelPriceSnapshot[] = [
    {
      modelId: "gpt-5-codex",
      provider: "codex",
      displayName: "GPT-5 Codex",
      currentInputCostPerMillionUsd: 5.0,
      currentOutputCostPerMillionUsd: 15.0,
      overallPowerScore: 0.94
    },
    {
      modelId: "claude-sonnet-4",
      provider: "anthropic",
      displayName: "Claude Sonnet 4",
      currentInputCostPerMillionUsd: 3.0,
      currentOutputCostPerMillionUsd: 15.0,
      overallPowerScore: 0.92
    },
    {
      modelId: "gemini-2.5-flash",
      provider: "google",
      displayName: "Gemini 2.5 Flash",
      currentInputCostPerMillionUsd: 0.15,
      currentOutputCostPerMillionUsd: 0.60,
      overallPowerScore: 0.81
    }
  ];

  it("calculates deflation multipliers correctly based on annualized decay", () => {
    // At 70% deflation, 12 months should leave (1 - 0.70) = 0.30 (30% of original price)
    const m12 = planner.calculateDeflationMultiplier(12);
    assert.ok(Math.abs(m12 - 0.30) < 0.001);

    // At 0 months, multiplier should be 1.0
    const m0 = planner.calculateDeflationMultiplier(0);
    assert.equal(m0, 1.0);

    // At 24 months, multiplier should be 0.30 * 0.30 = 0.09
    const m24 = planner.calculateDeflationMultiplier(24);
    assert.ok(Math.abs(m24 - 0.09) < 0.001);
  });

  it("projects model price trajectories and identifies commoditization milestones", () => {
    const trajectory = planner.projectModelTrajectory(mockModels[0]!);
    assert.equal(trajectory.modelId, "gpt-5-codex");
    assert.equal(trajectory.currentCostPerMillionUsd, 10.0); // (5 + 15) / 2
    assert.equal(trajectory.forecastPoints.length, 4);

    // At 12 months, cost should drop by ~70% from $10.0 to ~$3.0
    const point12 = trajectory.forecastPoints.find((p) => p.horizonMonths === 12);
    assert.ok(point12 !== undefined);
    assert.ok(Math.abs(point12.inputCostPerMillionUsd - 1.5) < 0.05);
    assert.ok(Math.abs(point12.outputCostPerMillionUsd - 4.5) < 0.05);

    // Commoditization horizon: when does a $10/M model drop to <= $0.50/M?
    // 10 * (0.3)^(m/12) <= 0.50 => (0.3)^(m/12) = 0.05 => m/12 = ln(0.05)/ln(0.3) = ~2.48 years => ~30 months
    assert.ok(trajectory.commoditizationHorizonMonths !== undefined);
    assert.ok(trajectory.commoditizationHorizonMonths >= 25 && trajectory.commoditizationHorizonMonths <= 35);
  });

  it("immediately marks cheap models as commoditized today", () => {
    const flashTrajectory = planner.projectModelTrajectory(mockModels[2]!);
    // (0.15 + 0.60)/2 = 0.375 <= 0.50
    assert.equal(flashTrajectory.commoditizationHorizonMonths, 0);
    assert.equal(flashTrajectory.commoditizationDate, "2026-01-01");
  });

  it("projects budget purchasing power multiplier expansion for a $20/mo envelope", () => {
    const projection = planner.projectBudgetPurchasingPower(20.0);
    assert.equal(projection.monthlyBudgetUsd, 20.0);
    assert.equal(projection.horizons.length, 5);

    // Horizon 0: 1.0x multiplier
    assert.equal(projection.horizons[0]!.effectivePurchasingPowerMultiplier, 1.0);

    // Horizon 12: 1 / 0.30 = 3.33x purchasing power
    const h12 = projection.horizons.find((h) => h.horizonMonths === 12);
    assert.ok(h12 !== undefined);
    assert.ok(Math.abs(h12.effectivePurchasingPowerMultiplier - 3.33) < 0.05);
    assert.ok(h12.equivalentMonthlyTokens > projection.horizons[0]!.equivalentMonthlyTokens * 3);
  });

  it("generates a comprehensive deflation planning report with strategic insight", () => {
    const report = planner.generateReport(mockModels, 20.0);
    assert.equal(report.annualDeflationRate, 0.70);
    assert.equal(report.models.length, 3);
    assert.ok(report.routingAdjustmentInsight.includes("3.33x more compute volume"));
  });
});
