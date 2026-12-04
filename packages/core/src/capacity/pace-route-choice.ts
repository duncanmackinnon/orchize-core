import type { CapacityRouteAdvice, RoutePlan } from "@orchize/contracts";

const canonical = (provider?: string) => provider === "openai" ? "codex" : provider === "google" ? "antigravity" : provider;
const quality = (candidate: RoutePlan["candidates"][number]) => candidate.qualityLowerBound ?? candidate.expectedSuccess;
const effort = (candidate: RoutePlan["candidates"][number]) => Math.max(...candidate.models.map(model =>
  ({ none: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, ultra: 5, max: 6 }[model.executionSettings?.reasoningEffort ?? "medium"] ?? 2)));
const cost = (candidate: RoutePlan["candidates"][number]) => {
  const value = candidate.routingCostBasisUsd ?? candidate.expectedCostUsd;
  return Number.isFinite(value) && value >= 0 ? value / Math.max(quality(candidate), .01) : Infinity;
};

/** Rebalance a stressed selection only when an executable alternative clears
 * the same quality floor. No monetary value for quota is fabricated. */
export interface PaceRouteChoiceOptions {
  penalizeModelIds?: string[];
}

export function selectPaceBalancedCandidate(route: RoutePlan, advice: CapacityRouteAdvice, providers: string[] | undefined, options?: PaceRouteChoiceOptions) {
  const isScarceOrPressured = (source: CapacityRouteAdvice["sourceDetails"][number]) =>
    ["overusing", "exhausted"].includes(source.pace?.status ?? "") ||
    (typeof source.usageLeftPercent === "number" && source.usageLeftPercent <= 0.2);
  const pressured = new Set(advice.sourceDetails.filter(isScarceOrPressured).map(source => canonical(source.provider)));
  if (!route.models.some(model => pressured.has(model.provider))) return undefined;
  const ready = new Set(providers ?? []);
  const floor = route.requiredPowerFloor ?? route.confidenceTarget;
  if (!Number.isFinite(floor)) return undefined;
  const candidates = route.candidates.filter(candidate => candidate.strategy === "single_model" && candidate.models.length &&
    candidate.expectedCostUsd <= route.maxBudgetUsd && (candidate.qualityLowerBound ?? candidate.expectedSuccess) >= floor &&
    candidate.rejectionReasons.every(reason => ["quality_unproven", "measurement_unproven"].includes(reason)) &&
    candidate.models.every(model => ready.has(model.provider) && !pressured.has(model.provider) &&
      (!["codex", "antigravity"].includes(model.provider) ||
        advice.sourceDetails.some(source => canonical(source.provider) === model.provider && source.canExecuteProgrammatically))));
  return candidates.sort((a, b) => {
    const penalized = isCandidatePenalized(a, options?.penalizeModelIds) - isCandidatePenalized(b, options?.penalizeModelIds);
    if (penalized !== 0) return penalized;
    const auto = isAutomaticEligible(b) - isAutomaticEligible(a);
    if (auto !== 0) return auto;
    const objective = route.selectionObjective === "quality" || route.selectionObjective === "risk" ? quality(b) - quality(a)
      : route.selectionObjective === "latency" ? a.expectedLatencyMs - b.expectedLatencyMs
      : route.selectionObjective === "human_minutes" ? a.approvalBurden - b.approvalBurden || a.expectedLatencyMs - b.expectedLatencyMs : 0;
    return objective || cost(a) - cost(b) || effort(a) - effort(b) || quality(b) - quality(a);
  })[0];
}

export function applyPaceBalancedPreview(
  route: RoutePlan,
  advice: CapacityRouteAdvice,
  providers: string[] | undefined,
  options?: PaceRouteChoiceOptions
): boolean {
  const candidate = selectPaceBalancedCandidate(route, advice, providers, options);
  if (!candidate) return false;
  const review = !candidate.eligible || candidate.measurement?.required && !candidate.measurement.automaticEligible;
  Object.assign(route, { models: structuredClone(candidate.models), modelStrategy: candidate.strategy,
    strategy: review ? "human_review" : route.strategy === "tool_agent" ? "tool_agent" : candidate.strategy, requiresApproval: route.requiresApproval || Boolean(review),
    expectedQuality: candidate.expectedSuccess, expectedQualityLowerBound: candidate.qualityLowerBound ?? candidate.expectedSuccess,
    expectedCostUsd: candidate.expectedCostUsd, cashCostBasis: candidate.cashCostBasis, costBreakdown: candidate.costBreakdown,
    expectedLatencyMs: candidate.expectedLatencyMs,
    selectionEvidence: candidate.evidenceLevel, benchmarkProfileUsed: candidate.benchmarkProfileId,
    measurement: candidate.measurement,
    routingCostBasis: candidate.routingCostBasis, routingCostBasisUsd: candidate.routingCostBasisUsd,
    rationale: `Selected ${candidate.models.map(model => `${model.provider} / ${model.id}`).join(", ")} to preserve a subscription window that is ahead of pace. The alternative clears the same task quality floor and spending/access constraints. Capacity is rechecked at dispatch.` });
  return true;
}

/** The same capacity decision is applied before preview and before execution. */
export function applyCapacityRoutePreference(
  route: RoutePlan,
  advice: CapacityRouteAdvice,
  providers: string[] | undefined,
  options?: PaceRouteChoiceOptions
): boolean {
  if (applyPaceBalancedPreview(route, advice, providers, options)) return true;
  // User-selected quality, latency and supervision priorities retain their
  // optimizer selection unless conserving a pressured pool above required a change.
  if (Boolean(route.selectionObjective && ["quality", "risk", "latency", "human_minutes"].includes(route.selectionObjective))) return false;
  const candidate = selectCapacityPreferredCandidate(route, advice, providers, options);
  if (!candidate) return false;
  const requiresReview = !candidate.eligible || Boolean(candidate.measurement?.required && !candidate.measurement.automaticEligible);
  Object.assign(route, {
    models: structuredClone(candidate.models), modelStrategy: candidate.strategy,
    strategy: requiresReview ? "human_review" : route.strategy === "tool_agent" ? "tool_agent" : candidate.strategy,
    requiresApproval: route.requiresApproval || requiresReview || advice.humanInLoopRequired,
    expectedQuality: candidate.expectedSuccess, expectedQualityLowerBound: candidate.qualityLowerBound ?? candidate.expectedSuccess,
    expectedCostUsd: candidate.expectedCostUsd, cashCostBasis: candidate.cashCostBasis, costBreakdown: candidate.costBreakdown,
    expectedLatencyMs: candidate.expectedLatencyMs,
    selectionEvidence: candidate.evidenceLevel, benchmarkProfileUsed: candidate.benchmarkProfileId,
    measurement: candidate.measurement,
    routingCostBasis: candidate.routingCostBasis, routingCostBasisUsd: candidate.routingCostBasisUsd,
    rationale: `Capacity routing selected ${candidate.models.map(model => `${model.provider} / ${model.id}`).join(", ")}. ${advice.rationale} ${requiresReview ? "Explicit review remains required; estimates do not qualify this route for automatic execution." : "The route satisfies the current quality and measurement policy."}`
  });
  return true;
}

export function selectCapacityPreferredCandidate(
  route: RoutePlan,
  advice: CapacityRouteAdvice,
  executableProviderIds: string[] | undefined,
  options?: PaceRouteChoiceOptions
): RoutePlan["candidates"][number] | undefined {
  if (
    advice.autopilot.action !== "run_official_integration" ||
    !advice.meaningfulTask ||
    !advice.routeCanExecuteProgrammatically
  ) {
    return undefined;
  }
  const executable = new Set(executableProviderIds ?? []);
  const advisedProviders = new Set(
    [
      advice.autopilot.provider,
      ...advice.sourceDetails.filter(source => !advice.sourceIds || advice.sourceIds.includes(source.sourceId)).map((source) => source.provider)
    ].filter((provider): provider is string => Boolean(provider))
  );
  if (advisedProviders.has("openai") && executable.has("codex")) {
    advisedProviders.add("codex");
  }
  if (advisedProviders.has("google") && executable.has("antigravity")) {
    advisedProviders.add("antigravity");
  }
  const permittedUnprovenReasons = new Set([
    "quality_unproven",
    "measurement_unproven"
  ]);
  const candidates = route.candidates
    .filter(
      (candidate) =>
        candidate.strategy === "single_model" &&
        candidate.expectedCostUsd <= route.maxBudgetUsd &&
        candidate.models.length > 0 &&
        candidate.models.every(
          (model) =>
            executable.has(model.provider) &&
            advisedProviders.has(model.provider)
        ) &&
        candidate.rejectionReasons.every((reason) =>
          permittedUnprovenReasons.has(reason)
        )
    );
  const quality = (candidate: RoutePlan["candidates"][number]) => candidate.qualityLowerBound ?? candidate.expectedSuccess;
  const floor = route.requiredPowerFloor ?? route.confidenceTarget;
  const adequate = Number.isFinite(floor) ? candidates.filter(candidate => quality(candidate) >= floor) : [];
  if (adequate.length) {
    const pressuredProviders = new Set(advice.sourceDetails.filter(source =>
      source.pace?.status === "overusing" || source.pace?.status === "exhausted"
    ).map(source => source.provider === "openai" ? "codex" : source.provider === "google" ? "antigravity" : source.provider));
    const unpressured = adequate.filter(candidate => candidate.models.every(model => !pressuredProviders.has(model.provider)));
    const pool = unpressured.length ? unpressured : adequate;
    const cost = (candidate: RoutePlan["candidates"][number]) => {
      const value = candidate.routingCostBasisUsd ?? candidate.expectedCostUsd;
      return Number.isFinite(value) && value >= 0 ? value / Math.max(quality(candidate), 0.01) : Infinity;
    };
    const effort = (candidate: RoutePlan["candidates"][number]) =>
      Math.max(...candidate.models.map(model =>
        ({ none: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, ultra: 5, max: 6 }[model.executionSettings?.reasoningEffort ?? "medium"] ?? 2)));
    return pool.sort(
      (left, right) =>
        isCandidatePenalized(left, options?.penalizeModelIds) -
          isCandidatePenalized(right, options?.penalizeModelIds) ||
        isAutomaticEligible(right) - isAutomaticEligible(left) ||
        cost(left) - cost(right) ||
        effort(left) - effort(right) ||
        quality(right) - quality(left)
    )[0];
  }
  // Nothing clears the floor. When the optimizer already proposed a route on
  // an advised subscription, keep it: switching to a higher unproven prior is
  // an escalation the evidence does not justify, and the optimizer has already
  // weighed that prior against its cost.
  if (
    (route.models?.length ?? 0) > 0 &&
    route.models.every((model) => executable.has(model.provider) && advisedProviders.has(model.provider))
  ) {
    return undefined;
  }
  // Never promote a sub-floor candidate over an existing non-human-review route
  // or a route that already clears the floor / matches sub-floor quality.
  // Equal priors (for example reasoning-effort variants of one model, which
  // share one benchmark prior) resolve to the least opportunity cost and the
  // lowest effort, never to whichever variant happens to be listed first.
  const bestSubFloor = [...candidates].sort(
    (left, right) =>
      isCandidatePenalized(left, options?.penalizeModelIds) -
        isCandidatePenalized(right, options?.penalizeModelIds) ||
      isAutomaticEligible(right) - isAutomaticEligible(left) ||
      quality(right) - quality(left) ||
      left.expectedCostUsd - right.expectedCostUsd ||
      cost(left) - cost(right) ||
      effort(left) - effort(right)
  )[0];
  if (!bestSubFloor) return undefined;
  if ((route.models?.length ?? 0) > 0) {
    const existingQuality =
      route.expectedQualityLowerBound ?? route.expectedQuality ?? 0;
    if (
      route.strategy !== "human_review" ||
      (Number.isFinite(floor) && existingQuality >= floor) ||
      existingQuality >= quality(bestSubFloor)
    ) {
      return undefined;
    }
  }
  return bestSubFloor;
}

function isCandidatePenalized(
  candidate: RoutePlan["candidates"][number],
  penalizeModelIds?: string[]
): number {
  if (!penalizeModelIds?.length) return 0;
  const set = new Set(penalizeModelIds);
  return candidate.models.some(
    (sel) =>
      set.has(sel.id) ||
      (sel.baseModelId && set.has(sel.baseModelId)) ||
      set.has(`${sel.provider}:${sel.id}`) ||
      (sel.baseModelId && set.has(`${sel.provider}:${sel.baseModelId}`))
  )
    ? 1
    : 0;
}

function isAutomaticEligible(
  candidate: RoutePlan["candidates"][number]
): number {
  return candidate.measurement
    ? candidate.measurement.automaticEligible
      ? 1
      : 0
    : 1;
}
