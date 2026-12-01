import test from "node:test";
import assert from "node:assert/strict";
import type { RouteCostBreakdown, RouteMeasurementDecision, RoutePlan, CapacityRouteAdvice } from "@orchize/contracts";
import { applyCapacityRoutePreference, applyPaceBalancedPreview, selectCapacityPreferredCandidate, selectPaceBalancedCandidate } from "./pace-route-choice.js";

test("routine previews and execution share a pressure-aware choice without spending or lowering quality", () => {
  const codex = { id: "codex", provider: "codex", role: "primary" };
  const alternative = { id: "flash", provider: "antigravity", role: "primary" };
  const route = { models: [codex], candidates: [{ id: "flash", models: [alternative], strategy: "single_model",
    expectedCostUsd: 0, expectedLatencyMs: 100, expectedSuccess: .9, eligible: true, rejectionReasons: [] }],
    requiredPowerFloor: .85, maxBudgetUsd: 0, requiresApproval: true } as unknown as RoutePlan;
  const advice = { meaningfulTask: false, sourceDetails: [
    { provider: "openai", canExecuteProgrammatically: true, pace: { status: "overusing" } },
    { provider: "google", canExecuteProgrammatically: true, pace: { status: "on_pace" } }
  ] } as CapacityRouteAdvice;
  const candidate = selectPaceBalancedCandidate(route, advice, ["codex", "antigravity"]);
  assert.equal(candidate?.id, "flash");
  assert.equal(selectPaceBalancedCandidate(route, advice, ["codex"]), undefined);
  assert.equal(selectPaceBalancedCandidate({ ...route, requiredPowerFloor: .95 }, advice, ["codex", "antigravity"]), undefined);
  assert.equal(applyPaceBalancedPreview(route, advice, ["codex", "antigravity"]), true);
  assert.equal(route.models[0]?.provider, "antigravity");
  assert.equal(route.requiresApproval, true);
  assert.match(route.rationale, /preserve/);
});


function measuredDecision(automaticEligible: boolean): RouteMeasurementDecision {
  return {
    required: true,
    status: automaticEligible ? "locally_qualified" : "unmeasured",
    automaticEligible,
    minimumCoverage: 0.7,
    observedCoverage: automaticEligible ? 1 : 0,
    minimumDirectCoverage: 0.5,
    observedDirectCoverage: automaticEligible ? 1 : 0,
    minimumFunctionalCoverage: 0.5,
    observedFunctionalCoverage: automaticEligible ? 1 : 0,
    minimumDirectFunctionalCoverage: 0.5,
    observedDirectFunctionalCoverage: automaticEligible ? 1 : 0,
    minimumStateOfArtCoverage: 0.5,
    observedStateOfArtCoverage: automaticEligible ? 1 : 0,
    minimumFunctionalStateOfArtCoverage: 0.5,
    observedFunctionalStateOfArtCoverage: automaticEligible ? 1 : 0,
    minimumDirectFunctionalStateOfArtCoverage: 0.5,
    observedDirectFunctionalStateOfArtCoverage: automaticEligible ? 1 : 0,
    minimumConfidence: 0.7,
    observedConfidence: automaticEligible ? 0.9 : 0.2,
    minimumSourceCount: 2,
    evidenceCount: automaticEligible ? 3 : 0,
    sourceCount: automaticEligible ? 2 : 0,
    rationale: automaticEligible ? "Qualified benchmark evidence" : "Unmeasured model"
  };
}

test("Gate C: penalizeModelIds and automaticEligible guide capacity preference without sub-floor demotion", () => {
  const codex = { id: "codex-main", provider: "codex", role: "primary" };
  const altBad = { id: "alt-bad", provider: "antigravity", role: "primary" };
  const altGood = { id: "alt-good", provider: "antigravity", role: "primary" };
  const unmeasured = { id: "unmeasured-alt", provider: "antigravity", role: "primary" };
  const breakdown: RouteCostBreakdown = {
    cashUsd: 0,
    capacityOpportunityUnits: 0.04,
    expectedTurns: 2,
    expectedRetryFactor: 1.05,
    verificationOverheadUsd: 0,
    switchingCostUsd: 0,
    effectiveRoutingCostUsd: 0.04
  };
  const route = {
    strategy: "single_model",
    models: [codex],
    candidates: [
      {
        id: "cand-bad",
        models: [altBad],
        strategy: "single_model",
        expectedCostUsd: 0,
        expectedLatencyMs: 120,
        expectedSuccess: 0.92,
        qualityLowerBound: 0.90,
        measurement: measuredDecision(true),
        costBreakdown: breakdown,
        eligible: true,
        rejectionReasons: []
      },
      {
        id: "cand-good",
        models: [altGood],
        strategy: "single_model",
        expectedCostUsd: 0,
        expectedLatencyMs: 120,
        expectedSuccess: 0.90,
        qualityLowerBound: 0.89,
        measurement: measuredDecision(true),
        costBreakdown: { ...breakdown, effectiveRoutingCostUsd: 0.02, capacityOpportunityUnits: 0.02 },
        eligible: true,
        rejectionReasons: []
      }
    ],
    requiredPowerFloor: 0.85,
    expectedQuality: 0.91,
    expectedQualityLowerBound: 0.89,
    maxBudgetUsd: 0,
    requiresApproval: false
  } as unknown as RoutePlan;
  const advice = {
    decision: "existing_capacity_first",
    meaningfulTask: false,
    routeCanExecuteProgrammatically: true,
    autopilot: {
      stage: "pre_prompt_task_gate",
      mode: "subscription_first",
      action: "run_official_integration",
      userEffort: "none",
      requiresManualUsageInput: false,
      confidence: 0.9,
      summary: "test",
      rationale: "test",
      nextAction: "test",
      evidence: [],
      safeguards: []
    },
    sourceDetails: [
      { provider: "openai", canExecuteProgrammatically: true, pace: { status: "overusing" } },
      { provider: "google", canExecuteProgrammatically: true, pace: { status: "on_pace" } }
    ]
  } as unknown as CapacityRouteAdvice;
  const meaningfulAdvice = { ...advice, meaningfulTask: true } as CapacityRouteAdvice;

  assert.equal(
    selectPaceBalancedCandidate(route, advice, ["codex", "antigravity"], { penalizeModelIds: ["alt-bad"] })?.id,
    "cand-good"
  );
  assert.equal(
    selectCapacityPreferredCandidate(route, meaningfulAdvice, ["codex", "antigravity"], { penalizeModelIds: ["alt-bad"] })?.id,
    "cand-good"
  );

  // Unmeasured automaticEligible:false must yield to automaticEligible:true
  const evidenceGateRoute = {
    ...route,
    candidates: [
      {
        id: "cand-unmeasured",
        models: [unmeasured],
        strategy: "single_model",
        expectedCostUsd: 0,
        expectedLatencyMs: 80,
        expectedSuccess: 0.97,
        qualityLowerBound: 0.95,
        measurement: measuredDecision(false),
        eligible: true,
        rejectionReasons: []
      },
      route.candidates[1]
    ]
  } as unknown as RoutePlan;
  assert.equal(selectPaceBalancedCandidate(evidenceGateRoute, advice, ["codex", "antigravity"])?.id, "cand-good");
  assert.equal(selectCapacityPreferredCandidate(evidenceGateRoute, meaningfulAdvice, ["codex", "antigravity"])?.id, "cand-good");

  // applyCapacityRoutePreference propagates qualityLowerBound & costBreakdown from chosen candidate
  const swapped = structuredClone(route) as RoutePlan;
  assert.equal(
    applyCapacityRoutePreference(swapped, meaningfulAdvice, ["codex", "antigravity"], { penalizeModelIds: ["alt-bad"] }),
    true
  );
  assert.equal(swapped.models[0]?.id, "alt-good");
  assert.equal(swapped.expectedQualityLowerBound, 0.89);
  assert.equal(swapped.costBreakdown?.capacityOpportunityUnits, 0.02);

  // Never demote a floor-clearing / stronger non-human_review selection to a weaker sub-floor alternative
  const subFloorRoute = {
    strategy: "single_model",
    models: [codex],
    candidates: [
      {
        id: "cand-codex",
        models: [codex],
        strategy: "single_model",
        expectedCostUsd: 0,
        expectedLatencyMs: 120,
        expectedSuccess: 0.81,
        qualityLowerBound: 0.80,
        measurement: measuredDecision(true),
        eligible: true,
        rejectionReasons: []
      },
      {
        id: "cand-subfloor",
        models: [{ id: "weak-alt", provider: "antigravity", role: "primary" }],
        strategy: "single_model",
        expectedCostUsd: 0,
        expectedLatencyMs: 100,
        expectedSuccess: 0.75,
        qualityLowerBound: 0.74,
        measurement: measuredDecision(true),
        eligible: true,
        rejectionReasons: []
      }
    ],
    requiredPowerFloor: 0.85,
    expectedQuality: 0.81,
    expectedQualityLowerBound: 0.80,
    maxBudgetUsd: 0,
    requiresApproval: false
  } as unknown as RoutePlan;
  assert.equal(selectCapacityPreferredCandidate(subFloorRoute, meaningfulAdvice, ["codex", "antigravity"]), undefined);
});
