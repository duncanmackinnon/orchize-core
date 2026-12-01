import {
  TASK_TYPES,
  type BenchmarkObservation,
  type BenchmarkProfile,
  type ModelDescriptor,
  type ModelStratagemRoute,
  type ModelStratagemSnapshot,
  type ModelStratagemTaskCoverage,
  type OptimizationProof,
  type OptimizationProofRoute,
  type TaskDomain,
  type TaskType
} from "@orchize/contracts";

const MIN_QUALIFIED_SAMPLES = 5;
const MIN_QUALIFIED_LOWER_BOUND = 0.6;

/**
 * Produces an evidence ledger for model selection. It intentionally keeps
 * measured benchmark evidence separate from catalog estimates so the product
 * cannot present a guessed route as a proven capability-per-dollar winner.
 */
export function buildModelStratagem(
  profiles: BenchmarkProfile[],
  models: ModelDescriptor[],
  equalBudgetUsd: number,
  metering: ModelStratagemSnapshot["metering"] = emptyMetering(),
  observations: BenchmarkObservation[] = []
): ModelStratagemSnapshot {
  const budget = Math.max(0.01, equalBudgetUsd);
  const routes = profiles.map((profile) => toRoute(profile, budget));
  const taskCoverage = TASK_TYPES.map((taskType) =>
    coverageFor(taskType, routes)
  );
  const measuredTaskTypes = taskCoverage.filter(
    (coverage) => coverage.status !== "unmeasured"
  ).length;
  const qualifiedTaskTypes = taskCoverage.filter(
    (coverage) => coverage.status === "qualified"
  ).length;
  const pricedModelCount = models.filter(hasKnownPrice).length;
  const unpricedModelCount = models.length - pricedModelCount;
  const zeroCostProfiles = profiles.filter(
    (profile) => profile.medianCostUsd <= 0 && profile.averageCostUsd <= 0
  ).length;
  const qualifiedFusion = routes.filter(
    (route) =>
      route.strategy === "fusion_panel" && route.evidenceStatus === "qualified"
  ).length;
  const optimizationProofs = buildOptimizationProofs(observations);
  const provenSavings = optimizationProofs.filter(
    (proof) => proof.status === "qualified"
  ).length;

  return {
    objective: "verified_outcomes_per_dollar",
    selectionRule: "lowest_expected_cost_per_verified_outcome",
    equalBudgetUsd: budget,
    totalTaskTypes: TASK_TYPES.length,
    measuredTaskTypes,
    qualifiedTaskTypes,
    qualifiedCoveragePercent: round(
      (qualifiedTaskTypes / Math.max(1, TASK_TYPES.length)) * 100,
      1
    ),
    pricedModelCount,
    unpricedModelCount,
    metering,
    routes: routes.sort(routeSort),
    taskCoverage,
    optimizationProofs,
    findings: [
      qualifiedTaskTypes
        ? `${qualifiedTaskTypes}/${TASK_TYPES.length} task types have at least one router-qualified route.`
        : "No task type has a router-qualified route yet; automatic choices still rely on estimates.",
      measuredTaskTypes < TASK_TYPES.length
        ? `${TASK_TYPES.length - measuredTaskTypes} task types have no local benchmark evidence.`
        : "Every task type has at least one local benchmark observation.",
      unpricedModelCount
        ? `${unpricedModelCount} discovered models have zero or unknown catalog pricing; local routes need measured compute economics before qualification.`
        : "Every discovered model has non-zero catalog pricing.",
      zeroCostProfiles
        ? `${zeroCostProfiles} benchmark profiles contain zero-cost or unknown observations that still lack known comparable task economics.`
        : "All benchmark profiles with observations have known comparable task economics.",
      qualifiedFusion
        ? `${qualifiedFusion} fusion route(s) are qualified from measured outcomes.`
        : "No fusion panel is qualified yet; panels remain experiments rather than assumed upgrades.",
      provenSavings
        ? `${provenSavings} task type(s) have paired evidence that a cheaper route preserves conservative quality within five percentage points.`
        : "No cost-saving claim has passed the paired-case quality guardrail yet."
    ],
    benchmarkExpansion: benchmarkExpansion(),
    updatedAt: new Date().toISOString()
  };
}

function coverageFor(
  taskType: TaskType,
  routes: ModelStratagemRoute[]
): ModelStratagemTaskCoverage {
  const taskRoutes = markPareto(
    routes.filter((route) => route.taskType === taskType)
  );
  const qualified = taskRoutes.filter((route) => route.usableByRouter);
  const priced = taskRoutes.filter(
    (route) => route.expectedCostPerVerifiedOutcomeUsd !== undefined
  );
  const leader = qualified
    .filter((route) => route.expectedCostPerVerifiedOutcomeUsd !== undefined)
    .sort(routeSort)[0];
  const status = leader
    ? "qualified"
    : taskRoutes.length
      ? "learning"
      : "unmeasured";

  return {
    taskType,
    domain: domainForTaskType(taskType),
    status,
    observedProfiles: taskRoutes.length,
    qualifiedProfiles: qualified.length,
    pricedProfiles: priced.length,
    leader,
    paretoRoutes: taskRoutes.filter((route) => route.paretoOptimal),
    nextEvidence:
      status === "qualified"
        ? "Keep the route qualified with fresh paired runs and watch p95 cost, latency, regressions, and human corrections."
        : status === "learning"
          ? `Collect at least ${MIN_QUALIFIED_SAMPLES} paired samples, a Wilson lower bound of ${MIN_QUALIFIED_LOWER_BOUND}, and known task economics before enabling a winner.`
          : "Add a verifiable suite and run the same cases across a cheap model, a stronger model, and any candidate fusion panel."
  };
}

function toRoute(
  profile: BenchmarkProfile,
  budget: number
): ModelStratagemRoute {
  const cost =
    profile.medianCostUsd > 0
      ? profile.medianCostUsd
      : profile.averageCostUsd > 0
        ? profile.averageCostUsd
        : undefined;
  const lowerBound = Math.max(0, Math.min(1, profile.successLowerBound));
  const costPerOutcome =
    cost !== undefined && lowerBound > 0 ? cost / lowerBound : undefined;
  const meetsEvidenceFloor =
    profile.sampleSize >= MIN_QUALIFIED_SAMPLES &&
    lowerBound >= MIN_QUALIFIED_LOWER_BOUND &&
    cost !== undefined;

  return {
    profileId: profile.id,
    taskType: profile.taskType,
    modelOrPanel: profile.modelOrPanel,
    strategy: profile.strategy,
    evidenceStatus:
      profile.usableByRouter && meetsEvidenceFloor ? "qualified" : "learning",
    sampleSize: profile.sampleSize,
    successRate: profile.successRate,
    successLowerBound: lowerBound,
    medianCostUsd: cost ?? 0,
    medianIncrementalCostUsd: profile.medianIncrementalCostUsd,
    medianApiEquivalentCostUsd: profile.medianApiEquivalentCostUsd,
    economicCostBases: profile.economicCostBases,
    expectedCostPerVerifiedOutcomeUsd:
      costPerOutcome === undefined ? undefined : round(costPerOutcome, 6),
    conservativeVerifiedOutcomesAtBudget:
      costPerOutcome === undefined
        ? undefined
        : round(budget / costPerOutcome, 2),
    p50LatencyMs: profile.p50LatencyMs,
    p95LatencyMs: profile.p95LatencyMs,
    capabilityPerDollar: profile.capabilityPerDollar,
    paretoOptimal: false,
    usableByRouter: profile.usableByRouter && meetsEvidenceFloor
  };
}

function markPareto(routes: ModelStratagemRoute[]): ModelStratagemRoute[] {
  return routes.map((candidate) => ({
    ...candidate,
    paretoOptimal:
      candidate.medianCostUsd > 0 &&
      !routes.some(
        (other) =>
          other.profileId !== candidate.profileId &&
          other.medianCostUsd > 0 &&
          other.medianCostUsd <= candidate.medianCostUsd &&
          other.successLowerBound >= candidate.successLowerBound &&
          (other.medianCostUsd < candidate.medianCostUsd ||
            other.successLowerBound > candidate.successLowerBound)
      )
  }));
}

function routeSort(
  left: ModelStratagemRoute,
  right: ModelStratagemRoute
): number {
  return (
    Number(right.usableByRouter) - Number(left.usableByRouter) ||
    (left.expectedCostPerVerifiedOutcomeUsd ?? Number.POSITIVE_INFINITY) -
      (right.expectedCostPerVerifiedOutcomeUsd ?? Number.POSITIVE_INFINITY) ||
    right.successLowerBound - left.successLowerBound ||
    left.p50LatencyMs - right.p50LatencyMs
  );
}

function hasKnownPrice(model: ModelDescriptor): boolean {
  if (model.provider === "mock" || model.provider === "local") return true;
  return (
    model.pricing.inputPerMillionUsd > 0 ||
    model.pricing.outputPerMillionUsd > 0
  );
}

function domainForTaskType(taskType: TaskType): TaskDomain {
  if (
    [
      "code_editing",
      "bug_fixing",
      "test_repair",
      "repo_qa",
      "refactoring",
      "completion"
    ].includes(taskType)
  ) {
    return "software";
  }
  if (taskType === "financial_analysis") return "finance";
  if (taskType === "research_synthesis" || taskType === "long_context_synthesis") {
    return "research";
  }
  if (taskType === "spreadsheet_analysis") return "operations";
  if (taskType === "business_analysis" || taskType === "document_work") {
    return "business";
  }
  return "general";
}

function benchmarkExpansion(): ModelStratagemSnapshot["benchmarkExpansion"] {
  return [
    {
      domain: "software",
      name: "Internal repository fixtures",
      purpose: "Code changes, test repair, review, and repository questions with executable oracles.",
      status: "internal_available"
    },
    {
      domain: "general",
      name: "Professional work artifacts v2",
      purpose: "Isolated finance, spreadsheet, business, research, and document artifacts with file-scope and executable functional oracles.",
      status: "internal_available"
    },
    {
      domain: "business",
      name: "Agents' Last Exam / WorkArena adapters",
      purpose: "Long-horizon professional and browser-based knowledge work with artifact verification.",
      status: "adapter_planned"
    },
    {
      domain: "operations",
      name: "SpreadsheetBench 2 adapter",
      purpose: "Formula, debugging, modeling, and visualization workflows over real workbooks.",
      status: "adapter_planned"
    },
    {
      domain: "finance",
      name: "FinanceBench adapter",
      purpose: "Financial retrieval and numerical reasoning grounded in filed reports.",
      status: "adapter_planned"
    },
    {
      domain: "research",
      name: "Evidence-grounded research suite",
      purpose: "Source selection, synthesis, uncertainty, and long-context retrieval.",
      status: "adapter_planned"
    }
  ];
}

interface RouteEvidence {
  id: string;
  modelOrPanel: string;
  strategy: BenchmarkObservation["strategy"];
  byCase: Map<string, BenchmarkObservation>;
}

interface PairedRouteSummary {
  route: RouteEvidence;
  summary: OptimizationProofRoute;
  caseKeys: string[];
}

export function buildOptimizationProofs(
  observations: BenchmarkObservation[]
): OptimizationProof[] {
  const eligibleObservations = observations.filter(
    (observation) => observation.evidenceEligible !== false
  );
  return TASK_TYPES.map((taskType) =>
    optimizationProofFor(
      taskType,
      eligibleObservations.filter(
        (observation) => observation.taskType === taskType
      )
    )
  );
}

function optimizationProofFor(
  taskType: TaskType,
  observations: BenchmarkObservation[]
): OptimizationProof {
  if (!observations.length) {
    return {
      taskType,
      status: "unmeasured",
      pairedCases: 0,
      routeCount: 0,
      claim: "No functional benchmark evidence has been collected.",
      blockers: [
        "Run the same distinct functional cases through at least two routes with known task economics."
      ]
    };
  }
  const routes = groupRouteEvidence(observations);
  const blockers: string[] = [];
  const unpriced = observations.filter(
    (observation) => observationEconomicCost(observation) === undefined
  ).length;
  if (routes.length < 2) {
    blockers.push("At least two routes must run the same cases.");
  }
  if (unpriced) {
    blockers.push(
      `${unpriced} observation(s) have unknown task economics.`
    );
  }
  const pricedRoutes = routes
    .map((route) => summarizeRoute(route))
    .filter(
      (item) =>
        item.summary.distinctCases >= 5 &&
        item.summary.medianCostUsd > 0 &&
        item.summary.economicSampleSize === item.summary.sampleSize
    );
  const baseline = pricedRoutes
    .filter((item) => item.summary.strategy === "single_model")
    .sort(
      (left, right) =>
        right.summary.successLowerBound - left.summary.successLowerBound ||
        right.summary.successRate - left.summary.successRate ||
        right.summary.medianCostUsd - left.summary.medianCostUsd
    )[0];
  if (!baseline) {
    blockers.push(
      "A single-model reference with known economics needs at least five distinct functional cases."
    );
    return {
      taskType,
      status: "collecting",
      pairedCases: 0,
      routeCount: routes.length,
      claim: "Evidence exists, but there is no qualified strong reference yet.",
      blockers
    };
  }

  const comparisons = pricedRoutes
    .map((candidate) => pairedComparison(baseline.route, candidate.route))
    .filter(
      (comparison): comparison is {
        baseline: PairedRouteSummary;
        candidate: PairedRouteSummary;
      } => Boolean(comparison && comparison.candidate.summary.sampleSize >= 5)
    );
  if (comparisons.length < 2) {
    blockers.push(
      "The reference and an alternative route need five matching case/version pairs."
    );
    return {
      taskType,
      status: "collecting",
      pairedCases: comparisons[0]?.candidate.summary.sampleSize ?? 0,
      routeCount: routes.length,
      baseline: comparisons[0]?.baseline.summary ?? baseline.summary,
      claim: "Routes have observations, but they are not yet paired strongly enough for a savings claim.",
      blockers
    };
  }

  const eligible = comparisons
    .filter(({ baseline: pairedBaseline, candidate }) => {
      const qualityFloor = Math.max(
        0.6,
        pairedBaseline.summary.successLowerBound - 0.05
      );
      return candidate.summary.successLowerBound >= qualityFloor;
    })
    .sort(
      (left, right) =>
        costPerOutcome(left.candidate.summary) -
          costPerOutcome(right.candidate.summary) ||
        right.candidate.summary.successLowerBound -
          left.candidate.summary.successLowerBound
    );
  const selected = eligible[0];
  if (!selected) {
    blockers.push(
      "No cheaper route stays within five percentage points of the reference's conservative success bound."
    );
    return {
      taskType,
      status: "inconclusive",
      pairedCases: Math.max(
        ...comparisons.map((item) => item.candidate.summary.sampleSize)
      ),
      routeCount: routes.length,
      baseline: baseline.summary,
      claim: "The current alternatives do not preserve enough verified capability to justify a cheaper default.",
      blockers
    };
  }

  const baselineCost = costPerOutcome(selected.baseline.summary);
  const selectedCost = costPerOutcome(selected.candidate.summary);
  const savingsPercent = round(
    Math.max(0, 1 - selectedCost / Math.max(baselineCost, 0.000001)) * 100,
    1
  );
  const qualityDelta = round(
    (selected.candidate.summary.successLowerBound -
      selected.baseline.summary.successLowerBound) *
      100,
    1
  );
  const selectedIsReference =
    selected.candidate.route.id === selected.baseline.route.id;
  if (selectedIsReference || savingsPercent <= 0) {
    blockers.push(
      "The strongest measured single model is still the best capability-per-dollar route for these cases."
    );
    return {
      taskType,
      status: "inconclusive",
      pairedCases: selected.candidate.summary.sampleSize,
      routeCount: routes.length,
      baseline: selected.baseline.summary,
      selectedRoute: selected.candidate.summary,
      estimatedSavingsPercent: 0,
      qualityDeltaPercentagePoints: qualityDelta,
      claim: "No cheaper equivalent route is proven for this task type yet.",
      blockers
    };
  }
  return {
    taskType,
    status: "qualified",
    pairedCases: selected.candidate.summary.sampleSize,
    routeCount: routes.length,
    baseline: selected.baseline.summary,
    selectedRoute: selected.candidate.summary,
    estimatedSavingsPercent: savingsPercent,
    qualityDeltaPercentagePoints: qualityDelta,
    claim: `${selected.candidate.summary.modelOrPanel} delivered an estimated ${savingsPercent}% lower conservative cost per verified outcome while staying within five percentage points of the strongest measured single-model reference.`,
    blockers: []
  };
}

function groupRouteEvidence(
  observations: BenchmarkObservation[]
): RouteEvidence[] {
  const groups = new Map<string, RouteEvidence>();
  for (const observation of observations) {
    const routeId = `${observation.strategy}:${observation.modelOrPanel}`;
    const route = groups.get(routeId) ?? {
      id: routeId,
      modelOrPanel: observation.modelOrPanel,
      strategy: observation.strategy,
      byCase: new Map<string, BenchmarkObservation>()
    };
    const caseKey = observationCaseKey(observation);
    const previous = route.byCase.get(caseKey);
    if (!previous || previous.timestamp < observation.timestamp) {
      route.byCase.set(caseKey, observation);
    }
    groups.set(routeId, route);
  }
  return [...groups.values()];
}

function observationCaseKey(observation: BenchmarkObservation): string {
  return [
    observation.suiteId,
    observation.caseId,
    observation.environmentHash,
    observation.promptHash,
    observation.harnessVersion
  ].join(":");
}

function summarizeRoute(
  route: RouteEvidence,
  caseKeys = [...route.byCase.keys()]
): PairedRouteSummary {
  const rows = caseKeys
    .map((key) => route.byCase.get(key))
    .filter((row): row is BenchmarkObservation => Boolean(row));
  const successes = rows.filter((row) => row.passFail).length;
  const lowerBound = wilson(successes, rows.length);
  const costs = rows
    .map(observationEconomicCost)
    .filter((value): value is number => value !== undefined)
    .sort((a, b) => a - b);
  const incrementalCosts = rows
    .map((row) => row.incrementalCostUsd ?? row.totalCostUsd)
    .sort((a, b) => a - b);
  const apiEquivalentCosts = rows
    .map((row) => row.apiEquivalentCostUsd)
    .filter((value): value is number => value !== undefined)
    .sort((a, b) => a - b);
  const economicCostBases = [
    ...new Set(
      rows
        .map((row) => row.economicCostBasis)
        .filter(
          (basis): basis is NonNullable<BenchmarkObservation["economicCostBasis"]> =>
            Boolean(basis && basis !== "unknown")
        )
    )
  ];
  const medianCostUsd = percentileValue(costs, 0.5);
  return {
    route,
    caseKeys,
    summary: {
      modelOrPanel: route.modelOrPanel,
      strategy: route.strategy,
      sampleSize: rows.length,
      economicSampleSize: costs.length,
      distinctCases: rows.length,
      successRate: rows.length ? successes / rows.length : 0,
      successLowerBound: lowerBound,
      medianCostUsd,
      medianIncrementalCostUsd: percentileValue(incrementalCosts, 0.5),
      medianApiEquivalentCostUsd: apiEquivalentCosts.length
        ? percentileValue(apiEquivalentCosts, 0.5)
        : undefined,
      economicCostBases,
      expectedCostPerVerifiedOutcomeUsd:
        medianCostUsd > 0 && lowerBound > 0
          ? medianCostUsd / lowerBound
          : undefined
    }
  };
}

function observationEconomicCost(
  observation: BenchmarkObservation
): number | undefined {
  if (
    observation.economicCostUsd !== undefined &&
    observation.economicCostUsd > 0 &&
    observation.economicCostBasis !== "unknown"
  ) {
    return observation.economicCostUsd;
  }
  return observation.economicCostUsd === undefined && observation.totalCostUsd > 0
    ? observation.totalCostUsd
    : undefined;
}

function pairedComparison(
  baseline: RouteEvidence,
  candidate: RouteEvidence
):
  | { baseline: PairedRouteSummary; candidate: PairedRouteSummary }
  | undefined {
  const common = [...baseline.byCase.keys()].filter((key) =>
    candidate.byCase.has(key)
  );
  if (!common.length) return undefined;
  return {
    baseline: summarizeRoute(baseline, common),
    candidate: summarizeRoute(candidate, common)
  };
}

function costPerOutcome(route: OptimizationProofRoute): number {
  return (
    route.expectedCostPerVerifiedOutcomeUsd ?? Number.POSITIVE_INFINITY
  );
}

function wilson(successes: number, total: number, z = 1.96): number {
  if (!total) return 0;
  const proportion = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = proportion + (z * z) / (2 * total);
  const margin =
    z *
    Math.sqrt(
      (proportion * (1 - proportion)) / total +
        (z * z) / (4 * total * total)
    );
  return Math.max(0, (centre - margin) / denominator);
}

function percentileValue(values: number[], quantile: number): number {
  if (!values.length) return 0;
  const index = Math.min(
    values.length - 1,
    Math.max(0, Math.ceil(quantile * values.length) - 1)
  );
  return values[index] ?? 0;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function emptyMetering(): ModelStratagemSnapshot["metering"] {
  return {
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheHitRate: 0,
    measuredCostUsd: 0,
    providerReportedCalls: 0,
    catalogEstimatedCalls: 0,
    unknownCostCalls: 0
  };
}
