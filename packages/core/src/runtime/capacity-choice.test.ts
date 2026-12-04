import test from "node:test";
import assert from "node:assert/strict";
import type { CapacityRouteAdvice, RoutePlan } from "@orchize/contracts";
import { selectCapacityPreferredCandidate } from "./router-runtime.js";

const advice = { meaningfulTask: true, routeCanExecuteProgrammatically: true,
  sourceDetails: [{ provider: "google" }, { provider: "openai" }],
  autopilot: { action: "run_official_integration", provider: "google" } } as CapacityRouteAdvice;
function candidate(id: string, provider: string, quality: number, cost: number, effort: "low" | "high" = "low") {
  return { id, strategy: "single_model", models: [{ id, provider, role: "primary", executionSettings: { reasoningEffort: effort } }],
    expectedSuccess: quality, qualityLowerBound: quality, expectedCostUsd: 0, routingCostBasisUsd: cost,
    eligible: false, rejectionReasons: ["measurement_unproven"] } as RoutePlan["candidates"][number];
}
function select(candidates: RoutePlan["candidates"], floor = .7, providers = ["codex", "antigravity"]) {
  return selectCapacityPreferredCandidate({ candidates, maxBudgetUsd: 0, requiredPowerFloor: floor } as RoutePlan, advice, providers);
}
test("capacity selection chooses the least opportunity cost per adequate outcome across services", () => {
  const cheap = candidate("flash", "antigravity", .8, .01);
  const strong = candidate("frontier", "codex", .99, 1, "high");
  const inadequate = candidate("tiny", "codex", .5, .00001);
  assert.equal(select([strong, inadequate, cheap]), cheap);
  assert.equal(select([cheap, strong], .9), strong);
  assert.equal(select([cheap, strong], .7, ["codex"]), strong);
  assert.deepEqual(cheap.rejectionReasons, ["measurement_unproven"], "selection never removes the review boundary");
});
test("equal economics prefer lower effort and hard rejections remain binding", () => {
  const high = candidate("high", "codex", .8, .01, "high");
  const low = candidate("low", "antigravity", .8, .01);
  assert.equal(select([high, low]), low);
  low.rejectionReasons.push("capability");
  assert.equal(select([high, low]), high);
  high.expectedCostUsd = 1;
  assert.equal(select([high, low]), undefined);
});
test("unqualified estimates below the floor retain the existing strongest reviewed proposal", () => {
  const weak = candidate("weak", "codex", .4, .001);
  const stronger = candidate("stronger", "antigravity", .6, .1);
  assert.equal(select([weak, stronger], .9), stronger);
});


test("pace-constrained subscriptions are not reintroduced through the full source catalogue", () => {
  const cheap = candidate("cheap-but-constrained", "codex", .9, .001);
  const available = candidate("available", "antigravity", .9, .01);
  const constrainedAdvice = { ...advice, sourceIds: ["google-source"], sourceDetails: [
    { sourceId: "google-source", provider: "google" },
    { sourceId: "codex-source", provider: "openai", pace: { status: "overusing" } }
  ] } as CapacityRouteAdvice;
  assert.equal(selectCapacityPreferredCandidate({ candidates: [cheap, available], maxBudgetUsd: 0, requiredPowerFloor: .8 } as RoutePlan,
    constrainedAdvice, ["codex", "antigravity"]), available);
});


test("preserves a pressured frontier pool when another provider is adequate, without lowering the quality floor", () => {
  const frontier = candidate("frontier", "codex", .99, .001);
  const alternate = candidate("alternate", "antigravity", .9, .01);
  const pressure = { ...advice, sourceIds: ["google-source", "codex-source"], sourceDetails: [
    { sourceId: "google-source", provider: "google", pace: { status: "on_pace" } },
    { sourceId: "codex-source", provider: "openai", pace: { status: "overusing" } }
  ] } as CapacityRouteAdvice;
  const route = { candidates: [frontier, alternate], maxBudgetUsd: 0, requiredPowerFloor: .8 } as RoutePlan;
  assert.equal(selectCapacityPreferredCandidate(route, pressure, ["codex", "antigravity"]), alternate);
  assert.equal(selectCapacityPreferredCandidate({ ...route, requiredPowerFloor: .95 }, pressure, ["codex", "antigravity"]), frontier);
});

test("nothing clears the floor: an optimizer route on an advised subscription is kept, not escalated", () => {
  // Receipts (Codex-only smoke run): Luna low proposed for a trivial task was
  // replaced by Sol at arbitrary effort because Sol's unproven prior was higher.
  const luna = candidate("gpt-6-luna:reasoning-low", "codex", .414, .000009);
  const solMax = candidate("gpt-6.2-sol:reasoning-max", "codex", .498, .000092, "high");
  const route = { candidates: [luna, solMax], models: luna.models, strategy: "human_review", maxBudgetUsd: 0,
    requiredPowerFloor: .55, expectedQualityLowerBound: .414 } as unknown as RoutePlan;
  assert.equal(selectCapacityPreferredCandidate(route, advice, ["codex"]), undefined);
  // A route off the advised providers may still move to the strongest advised estimate.
  const offAdvice = { ...route, models: [{ id: "api-model", provider: "openrouter", role: "primary" }] } as unknown as RoutePlan;
  assert.equal(selectCapacityPreferredCandidate(offAdvice, advice, ["codex", "openrouter"]), solMax);
});

test("equal sub-floor priors resolve to the least opportunity cost and lowest effort, not list order", () => {
  const variant = (id: string, effort: string, cost: number) => ({ ...candidate(id, "codex", .498, cost),
    models: [{ id, provider: "codex", role: "primary", executionSettings: { reasoningEffort: effort } }] }) as RoutePlan["candidates"][number];
  const max = variant("sol:max", "max", .000092);
  const xhigh = variant("sol:xhigh", "xhigh", .000076);
  const low = variant("sol:low", "low", .000035);
  assert.equal(select([max, xhigh, low], .55), low);
});
