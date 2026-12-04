import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RouteCandidate, RoutePlan } from "@orchize/contracts";
import { applyBoundedChatPolicy } from "./router-optimizer.js";

function candidate(id: string, bound: number, cost: number, reasons: string[], effort = "low"): RouteCandidate {
  return {
    id: `codex:${id}`, strategy: "single_model",
    models: [{ id, provider: "codex", role: "primary", executionSettings: { reasoningEffort: effort } }],
    expectedSuccess: bound + 0.05, qualityLowerBound: bound, expectedCostUsd: 0, cashCostBasis: "subscription_included",
    routingCostBasisUsd: cost, expectedLatencyMs: 1_000, approvalBurden: 0,
    evidenceLevel: reasons.length ? "catalog_estimate" : "external_benchmark_prior",
    eligible: reasons.length === 0, rejectionReasons: reasons, utility: 0
  } as RouteCandidate;
}

function route(riskLevel: RoutePlan["riskLevel"], candidates: RouteCandidate[], selected: RouteCandidate): RoutePlan {
  return {
    id: "route", domain: "general", taskType: "extraction_classification", riskLevel, strategy: "single_model",
    modelStrategy: "single_model", models: structuredClone(selected.models), maxBudgetUsd: 0, confidenceTarget: 0.55,
    requiredPowerFloor: 0.55, contextStrategy: "minimal", requiresApproval: false, expectedQuality: 0.69,
    expectedQualityLowerBound: selected.qualityLowerBound, expectedCostUsd: 0, cashCostBasis: "subscription_included",
    expectedLatencyMs: 1_000, rationale: "selected", candidates, shadowCandidates: [], createdAt: "2026-12-04T00:00:00.000Z"
  } as unknown as RoutePlan;
}

describe("automatic chat prefers a far cheaper route with no lower quality bound", () => {
  const evidencedMax = candidate("sol:reasoning-max", 0.489, 0.96, [], "max");
  const luna = candidate("luna:reasoning-low", 0.5, 0.0004, ["quality_unproven"]);
  const lunaHigh = candidate("luna:reasoning-high", 0.5, 0.0007, ["quality_unproven"], "high");
  const weaker = candidate("nano", 0.3, 0.0001, ["quality_unproven"]);

  it("swaps to the cheapest equivalent permitted route and says why", () => {
    const plan = route("low", [evidencedMax, lunaHigh, luna, weaker], evidencedMax);
    applyBoundedChatPolicy(plan, ["codex"]);
    assert.equal(plan.models[0]?.id, "luna:reasoning-low");
    assert.equal(plan.requiresApproval, false);
    assert.notEqual(plan.strategy, "human_review");
    assert.match(plan.rationale, /no lower than the externally evidenced route codex \/ sol:reasoning-max/);
  });

  it("keeps the evidenced route when the alternative is weaker, not much cheaper, or the task is not low risk", () => {
    const weakerOnly = route("low", [evidencedMax, weaker], evidencedMax);
    applyBoundedChatPolicy(weakerOnly, ["codex"]);
    assert.equal(weakerOnly.models[0]?.id, "sol:reasoning-max");
    const close = candidate("sol:reasoning-low", 0.5, 0.5, ["quality_unproven"]);
    const notCheap = route("low", [evidencedMax, close], evidencedMax);
    applyBoundedChatPolicy(notCheap, ["codex"]);
    assert.equal(notCheap.models[0]?.id, "sol:reasoning-max");
    const medium = route("medium", [evidencedMax, luna], evidencedMax);
    applyBoundedChatPolicy(medium, ["codex"]);
    assert.equal(medium.models[0]?.id, "sol:reasoning-max");
    const hardRejection = candidate("luna:ctx", 0.5, 0.0004, ["quality_unproven", "context:luna"]);
    const blocked = route("low", [evidencedMax, hardRejection], evidencedMax);
    applyBoundedChatPolicy(blocked, ["codex"]);
    assert.equal(blocked.models[0]?.id, "sol:reasoning-max");
  });
});
