import { randomUUID } from "node:crypto";
import type {
  BenchmarkProfile,
  ContextPlan,
  EffortClass,
  ExecutionStrategy,
  FusionPanel,
  ModelCapabilityAssessment,
  ModelDescriptor,
  ModelSelection,
  MeaningfulnessClass,
  PrivacyClass,
  RiskLevel,
  RouteTokenEstimate,
  RouteCandidate,
  RouteCostBreakdown,
  RouteMeasurementDecision,
  RoutePlan,
  TaskDifficultyTier,
  TaskSpec,
  TaskType
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { parseModelReference, providerForConfiguredModel } from "../config.js";
import type { CapabilityEvidenceService } from "../capabilities/capability-evidence-service.js";
import { capabilityRequirementsForTask } from "../capabilities/capability-taxonomy.js";
import { capacityScarcityMultiplier } from "../capacity/subscription-reserve.js";
import { proposeComplementaryFusionPanel } from "../benchmarks/complementary-panel-planner.js";
import {
  computeOverkillPenalty,
  difficultyTierFromFloor,
  effectiveCostBasis,
  hasKnownMarginalPrice,
  reasoningEffortComputeWeight,
  rightSizedEffectivePower,
  usesSubscriptionAllowance
} from "./benchmark-score-table.js";
import {
  mapTaskTypeToCapabilityBucket,
  type EmpiricalModelPrior,
  type RoutingContextSignals
} from "./contextual-router-signals.js";
import { isSubscriptionCliProvider } from "../providers/subscription-providers.js";

const TOOL_TASKS = new Set<TaskType>([
  "code_editing",
  "bug_fixing",
  "test_repair",
  "refactoring"
]);

export interface RouteConstraints {
  privacyClass?: PrivacyClass;
  /** Caller-supplied per-call requirement, including any validated bounded retrieval plan. */
  requiredContextTokens?: number;
  approvalPenalty?: number;
  maxBudgetUsd?: number;
  executableProviderIds?: string[];
  effortClass?: EffortClass;
  meaningfulness?: MeaningfulnessClass;
  difficultyTier?: TaskDifficultyTier;
  requiredPowerFloor?: number;
  expectedInputTokens?: number;
  expectedOutputTokens?: number;
  allowUnqualifiedFusion?: boolean;
  /** Keep explicitly requested exploration variants visible; eligibility is unchanged. */
  retainModelIds?: string[];
  /** Models flagged by user frustration recovery; deprioritized when alternatives exist. */
  penalizeModelIds?: string[];
  /** Adaptive reasoning effort preference from frustration/latency recovery. */
  preferredReasoningEffort?: "low" | "medium" | "high";
  /** Anticipated multi-turn count across agent loops. */
  expectedTurns?: number;
  /** Whether command or container verification runs after generation. */
  verificationRequired?: boolean;
  /** Currently warm provider:modelId keys to price session-switch overhead. */
  currentModelKeys?: string[];
  /**
   * provider:modelId keys whose provider-side prompt cache is likely still
   * warm (used within the provider's cache lifetime, in any conversation).
   * Only affects routes whose descriptor declares a cacheable harness prefix.
   */
  promptCacheWarmModelKeys?: string[];
  /** Multi-signal contextual routing assessment extracted prior to candidate ranking. */
  routingSignals?: RoutingContextSignals;
  /** Time-decayed Beta-Binomial outcome priors keyed by `${bucket}|${modelKey}`. */
  empiricalPriors?: ReadonlyMap<string, EmpiricalModelPrior>;
}

export class RouterOptimizer {
  private readonly routableModels: ModelDescriptor[];

  constructor(
    private readonly config: RouterConfig,
    private readonly panels: FusionPanel[],
    models: ModelDescriptor[] = [],
    private readonly capabilityEvidence?: CapabilityEvidenceService
  ) {
    this.routableModels =
      capabilityEvidence?.expandExecutableVariants(models) ?? models;
  }

  createRoutePlan(
    task: TaskSpec,
    context: ContextPlan,
    profiles: BenchmarkProfile[],
    constraints: RouteConstraints = {}
  ): RoutePlan {
    constraints = withDeclaredDeprioritization(constraints, this.routableModels);
    const capabilityRequirements = capabilityRequirementsForTask(task);
    const baseTarget = confidenceTarget(task.riskLevel, constraints);
    let target = nudgedConfidenceTarget(baseTarget, task, constraints);
    const initialDifficultyTier = effectiveDifficultyTier(
      target,
      constraints,
      task.riskLevel
    );
    const rawCandidates = deduplicateCandidates([
      ...this.profileCandidates(task, profiles),
      ...this.runtimeModelCandidates(task, constraints),
      ...this.autoComplementaryFusionCandidates(
        task,
        capabilityRequirements,
        constraints,
        target,
        initialDifficultyTier
      ),
      ...this.fallbackCandidates(task.taskType)
    ]).map((candidate) => this.withMarginalCash(candidate));

    let evaluated = rawCandidates.map((candidate) =>
      this.evaluateEligibility(candidate, task, context, constraints, target)
    );
    if (target > baseTarget) {
      const clearsFloor = (c: RouteCandidate, floor: number): boolean =>
        c.rejectionReasons.every(
          (r) =>
            r === "quality" ||
            r === "quality_unproven" ||
            r === "measurement_unproven"
        ) && (c.qualityLowerBound ?? c.expectedSuccess) >= floor;
      const hasAdequateAtTarget = evaluated.some(
        (c) => c.eligible || clearsFloor(c, target)
      );
      if (!hasAdequateAtTarget) {
        const baseClearingBounds = evaluated
          .filter((c) => clearsFloor(c, baseTarget))
          .map((c) => c.qualityLowerBound ?? c.expectedSuccess);
        target =
          baseClearingBounds.length > 0
            ? Math.max(
                baseTarget,
                Math.min(target, Math.max(...baseClearingBounds))
              )
            : baseTarget;
        evaluated = rawCandidates.map((candidate) =>
          this.evaluateEligibility(candidate, task, context, constraints, target)
        );
      }
    }
    const difficultyTier = effectiveDifficultyTier(
      target,
      constraints,
      task.riskLevel
    );
    const candidates = markParetoCandidates(evaluated);
    const eligible = candidates.filter((candidate) => candidate.eligible);
    const penalizedRankSet = constraints.penalizeModelIds?.length
      ? new Set(constraints.penalizeModelIds)
      : undefined;
    const isCandidatePenalized = (c: RouteCandidate): number =>
      penalizedRankSet &&
      c.models.some(
        (sel) =>
          penalizedRankSet.has(sel.id) ||
          (sel.baseModelId && penalizedRankSet.has(sel.baseModelId)) ||
          penalizedRankSet.has(`${sel.provider}:${sel.id}`) ||
          (sel.baseModelId && penalizedRankSet.has(`${sel.provider}:${sel.baseModelId}`))
      )
        ? 1
        : 0;
    const rankedEligible = [...eligible].sort((left, right) =>
      isCandidatePenalized(left) - isCandidatePenalized(right) ||
      objectiveRank(left, right, task.routingObjective) ||
      candidateRank(left, right, this.config, difficultyTier)
    );
    const selected = rankedEligible[0];
    if (task.riskLevel === "critical") {
      const reviewExecutionCandidate = candidates
        .filter(hasOnlyQualityRejections)
        .sort((left, right) => isCandidatePenalized(left) - isCandidatePenalized(right) || criticalReviewCandidateRank(left, right))[0];
      return this.humanReview(
        task,
        context,
        "Critical-risk work requires human review.",
        candidates,
        constraints,
        reviewExecutionCandidate,
        target
      );
    }
    if (!selected) {
      const reviewCandidates = candidates.filter(hasOnlyQualityRejections);
      const hasFloorClearingCandidate = reviewCandidates.some(
        (c) =>
          !c.rejectionReasons.includes("quality") &&
          !c.rejectionReasons.includes("quality_unproven") &&
          (c.qualityLowerBound ?? c.expectedSuccess) >= target
      );
      const avoidOverkill =
        task.riskLevel === "low" &&
        task.routingObjective !== "quality" &&
        task.routingObjective !== "risk" &&
        (difficultyTier === "trivial" ||
          (difficultyTier === "routine" && hasFloorClearingCandidate));
      const hasMeasuredQualityFloor = (c: RouteCandidate): boolean =>
        c.evidenceLevel !== "catalog_estimate" &&
        c.measurement?.status !== "unmeasured" &&
        (c.qualityLowerBound ?? c.expectedSuccess) >= target;
      const validReview = reviewCandidates.filter((c) => reviewUnknownPricePenalty(c) === 0);
      const bestTierRank = validReview.length
        ? Math.min(...validReview.map(reviewMeasurementRank))
        : 3;
      const topTierQuality = validReview
        .filter((c) => reviewMeasurementRank(c) === bestTierRank)
        .reduce((max, c) => Math.max(max, c.qualityLowerBound ?? c.expectedSuccess), 0);
      const topQualityBandFloor =
        !avoidOverkill &&
        task.riskLevel === "low" &&
        constraints.effortClass === "trivial" &&
        task.routingObjective !== "quality" &&
        task.routingObjective !== "risk" &&
        topTierQuality > 0
          ? topTierQuality - 0.02
          : undefined;
      const reviewExecutionCandidate = reviewCandidates
        .sort((left, right) =>
          avoidOverkill
            ? isCandidatePenalized(left) - isCandidatePenalized(right) ||
              reviewUnknownPricePenalty(left) - reviewUnknownPricePenalty(right) ||
              Number(hasMeasuredQualityFloor(right)) -
                Number(hasMeasuredQualityFloor(left)) ||
              objectiveRank(left, right, task.routingObjective) ||
              humanReviewCandidateRank(left, right, { avoidOverkill: true, target })
            : isCandidatePenalized(left) - isCandidatePenalized(right) ||
              reviewMeasurementRank(left) - reviewMeasurementRank(right) ||
              Number(hasMeasuredQualityFloor(right)) -
                Number(hasMeasuredQualityFloor(left)) ||
              objectiveRank(left, right, task.routingObjective) ||
              humanReviewCandidateRank(left, right, { topQualityBandFloor }))[0];
      return this.humanReview(
        task,
        context,
        "No route satisfies privacy, capability, context, quality, and budget constraints.",
        candidates,
        constraints,
        reviewExecutionCandidate,
        target
      );
    }

    const strategy = TOOL_TASKS.has(task.taskType)
      ? "tool_agent"
      : selected.strategy;
    return {
      id: randomUUID(),
      domain: task.domain,
      taskType: task.taskType,
      riskLevel: task.riskLevel,
      strategy,
      modelStrategy: selected.strategy,
      models: selected.models,
      maxBudgetUsd:
        constraints.maxBudgetUsd ?? this.config.maxTaskBudgetUsd,
      confidenceTarget: target,
      requiredPowerFloor: target,
      contextStrategy: context.strategies[0] ?? "minimal",
      requiresApproval: TOOL_TASKS.has(task.taskType) || task.riskLevel !== "low",
      benchmarkProfileUsed: selected.benchmarkProfileId,
      expectedQuality: selected.expectedSuccess,
      expectedQualityLowerBound:
        selected.qualityLowerBound ?? selected.expectedSuccess,
      expectedCostUsd: selected.expectedCostUsd,
      costBreakdown: selected.costBreakdown,
      cashCostBasis: selected.cashCostBasis,
      expectedLatencyMs: selected.expectedLatencyMs,
      rationale: task.routingObjective && task.routingObjective !== "cash"
        ? `Selected ${selected.id} for the ${task.routingObjective} priority among executable, budget-eligible routes. Evidence: ${selected.evidenceLevel ?? "unknown"}; additional review requirements are preserved.`
        : routeSelectionRationale(selected),
      selectionObjective: task.routingObjective ?? "lowest_expected_cost_per_verified_outcome",
      selectionEvidence: selected.evidenceLevel,
      routingCostBasisUsd: selected.routingCostBasisUsd,
      routingCostBasis: selected.routingCostBasis,
      capabilityRequirements,
      capabilityEvidenceUsed: selected.capabilityAssessment?.evidence.map(
        (reference) => reference.observationId
      ),
      measurement: selected.measurement,
      candidates,
      shadowCandidates: rankedEligible
        .slice(1, 4)
        .map((candidate) => candidate.id),
      createdAt: new Date().toISOString()
    };
  }

  /** Backward-compatible entrypoint used by existing tests and callers. */
  createPlan(
    prompt: string,
    taskType: TaskType,
    riskLevel: RiskLevel,
    confidence: number,
    profiles: BenchmarkProfile[]
  ): RoutePlan {
    const now = new Date().toISOString();
    const task: TaskSpec = {
      id: randomUUID(),
      originalPrompt: prompt,
      normalizedGoal: prompt,
      deliverables: [prompt],
      acceptanceCriteria: [],
      constraints: [],
      excludedScope: [],
      domain: domainForTaskType(taskType),
      taskType,
      riskLevel,
      ambiguity: 0,
      confidence,
      expectedRepositoryScope: "module",
      requiredCapabilities: TOOL_TASKS.has(taskType)
        ? ["tools", "structured_output"]
        : [],
      preferredContext: [
        taskType === "long_context_synthesis"
          ? "rlm"
          : taskType === "repo_qa"
            ? "repository_map"
            : TOOL_TASKS.has(taskType)
              ? "workspace_search"
              : "minimal"
      ],
      verification: {
        commands: [],
        requireTests: TOOL_TASKS.has(taskType),
        requireBuild: false,
        requireLint: false,
        expectedExitCode: 0,
        successCriteria: []
      },
      clarifications: [],
      requiresConfirmation: false,
      createdAt: now
    };
    const context: ContextPlan = {
      id: randomUUID(),
      taskSpecId: task.id,
      strategies: task.preferredContext,
      sources: [],
      tokenBudget: 16_000,
      rationale: "Compatibility route",
      createdAt: now
    };
    return this.createRoutePlan(task, context, profiles);
  }

  private profileCandidates(
    task: TaskSpec,
    profiles: BenchmarkProfile[]
  ): RouteCandidate[] {
    return profiles
      .filter(
        (profile) =>
          profile.usableByRouter &&
          profile.taskType === task.taskType &&
          profileMatchesTaskCapabilities(profile, task) &&
          profile.sampleSize >= 5 &&
          profile.successLowerBound >= 0.6 &&
          (profile.medianCostUsd > 0 || profile.averageCostUsd > 0)
      )
      .flatMap((profile) => {
        const panel = this.panels.find(
          (candidate) =>
            candidate.id === profile.modelOrPanel ||
            candidate.name === profile.modelOrPanel
        );
        if (profile.strategy === "fusion_panel" && (!panel || !panel.enabled)) {
          return [];
        }
        const models: ModelSelection[] = panel
          ? [
              ...panel.models.map((id) => this.profileSelection(id, "advisor")),
              ...(panel.judgeModel
                ? [
                    this.profileSelection(panel.judgeModel, "judge")
                  ]
                : []),
              this.profileSelection(panel.synthesisModel, "synthesis")
            ]
          : [
              this.profileSelection(profile.modelOrPanel, "primary")
            ];
        return [
          {
            id: profile.modelOrPanel,
            strategy: profile.strategy,
            models,
            expectedSuccess:
              profile.successLowerBound || profile.successRate * 0.8,
            expectedCostUsd:
              profile.medianCostUsd || profile.averageCostUsd,
            expectedLatencyMs:
              profile.p50LatencyMs || profile.averageLatencyMs,
            approvalBurden: TOOL_TASKS.has(task.taskType) ? 0.2 : 0,
            benchmarkProfileId: profile.id,
            evidenceLevel: "qualified_benchmark",
            benchmarkCostPerTaskUsd:
              profile.medianCostUsd || profile.averageCostUsd,
            routingCostBasisUsd:
              profile.medianCostUsd || profile.averageCostUsd,
            routingCostBasis: "local_benchmark_task",
            expectedCostPerSuccessUsd:
              (profile.medianCostUsd || profile.averageCostUsd) /
              Math.max(
                profile.successLowerBound || profile.successRate * 0.8,
                0.01
              ),
            eligible: true,
            rejectionReasons: [],
            utility: 0
          }
        ];
      });
  }

  private fallbackCandidates(taskType: TaskType): RouteCandidate[] {
    const candidates: RouteCandidate[] = [
      fallback(
        this.config.models.cheap,
        this.providerFor(this.config.models.cheap),
        "single_model",
        cheapFallbackSuccess(taskType),
        this.estimateCandidateCost(this.config.models.cheap, 0.02, 4_000, 1_000),
        2_000
      ),
      fallback(
        this.config.models.mid,
        this.providerFor(this.config.models.mid),
        "single_model",
        0.8,
        this.estimateCandidateCost(this.config.models.mid, 0.12, 12_000, 3_000),
        4_000
      ),
      fallback(
        this.config.models.frontier,
        this.providerFor(this.config.models.frontier),
        "single_model",
        0.92,
        this.estimateCandidateCost(
          this.config.models.frontier,
          0.35,
          20_000,
          5_000
        ),
        7_000
      )
    ];
    for (const panel of this.panels) {
      if (panel.enabled && panel.allowedTaskTypes.includes(taskType)) {
        candidates.push({
          id: panel.id,
          strategy: "fusion_panel",
          models: panel.models.map((id) => ({
            id,
            provider: this.providerFor(id),
            role: "advisor"
          })),
          expectedSuccess: panel.id.includes("frontier") ? 0.95 : 0.78,
          expectedCostUsd: panel.maxBudgetUsd * 0.7,
          expectedLatencyMs: 9_000,
          approvalBurden: 0,
          evidenceLevel: "fallback_estimate",
          eligible: true,
          rejectionReasons: [],
          utility: 0
        });
      }
    }
    return candidates;
  }

  private withMarginalCash(candidate: RouteCandidate): RouteCandidate {
    // Only the known subscription adapters have this cash treatment. A metered
    // API provider cannot opt in by tagging its descriptors.
    if (!candidate.models.length || !candidate.models.every(selection => {
      const descriptor = this.routableModels.find(model => model.provider === selection.provider && model.id === selection.id);
      return descriptor && usesSubscriptionAllowance(descriptor);
    })) return candidate;
    const maxScarcity = Math.max(
      1,
      ...candidate.models.map((selection) => {
        const descriptor = this.routableModels.find(
          (model) => model.provider === selection.provider && model.id === selection.id
        );
        return capacityScarcityMultiplier(descriptor?.metadata);
      })
    );
    const baseOpportunityUsd =
      (candidate.routingCostBasisUsd ?? 0) > 0
        ? candidate.routingCostBasisUsd!
        : candidate.expectedCostUsd > 0
          ? candidate.expectedCostUsd
          : fallbackSubscriptionOpportunityUsd(candidate, this.routableModels);
    const opportunityUsd = roundUsd(
      candidate.expectedCostUsd > 0 && !(candidate.routingCostBasisUsd && candidate.routingCostBasisUsd > candidate.expectedCostUsd)
        ? baseOpportunityUsd * maxScarcity
        : baseOpportunityUsd
    );
    return { ...candidate, expectedCostUsd: 0, cashCostBasis: "subscription_included",
      routingCostBasisUsd: opportunityUsd,
      routingCostBasis: !candidate.routingCostBasis || candidate.routingCostBasis === "request_token_estimate"
        ? "subscription_opportunity_estimate" : candidate.routingCostBasis };
  }

  private runtimeModelCandidates(
    task: TaskSpec,
    constraints: RouteConstraints
  ): RouteCandidate[] {
    const taskType = task.taskType;
    const tokenEstimate = tokenEstimateForTask(taskType, constraints);
    const requirements = capabilityRequirementsForTask(task);
    const requireMeasuredEvidence = measuredRouteRequired(task, constraints);
    const seen = new Set<string>();
    const candidates: RouteCandidate[] = [];
    for (const model of this.routableModels) {
      if (!isUsableRuntimeModel(model)) continue;
      if (!providerExecutable(model.provider, constraints)) continue;
      const key = `${model.provider}:${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const capabilityAssessment = this.capabilityEvidence?.assessModel(
        model,
        requirements
      );
      const externalPrior =
        capabilityAssessment && capabilityAssessment.evidenceCount > 0
        ? externalCapabilityPrior(capabilityAssessment)
        : undefined;
      const isSubscriptionCapacityModel = usesSubscriptionAllowance(model);
      const routeTokens = withHarnessPrefix(
        model,
        routeTokenEstimate(model, task, constraints, tokenEstimate),
        constraints
      );
      const measuredTokens = routeTokens.source === "local_outcomes";
      const rawEstimatedCostUsd = estimateDescriptorCost(
        model,
        routeTokens.input,
        routeTokens.output
      );
      const expectedCostUsd = isSubscriptionCapacityModel ? 0 : rawEstimatedCostUsd;
      const opportunityCostUsd = isSubscriptionCapacityModel
        ? subscriptionOpportunityCostUsd(
            model,
            routeTokens.input,
            routeTokens.output
          )
        : 0;
      // Locally measured token use on this exact route supersedes the
      // third-party per-task cost: it reflects this user's actual workload.
      const benchmarkCostPerTaskUsd = measuredTokens
        ? undefined
        : capabilityAssessment?.benchmarkCostPerTaskUsd;
      const subscriptionScarcity = isSubscriptionCapacityModel
        ? capacityScarcityMultiplier(model.metadata)
        : 1;
      const adjustedBenchmarkCostUsd =
        benchmarkCostPerTaskUsd !== undefined && isSubscriptionCapacityModel
          ? roundUsd(benchmarkCostPerTaskUsd * subscriptionScarcity)
          : benchmarkCostPerTaskUsd;
      const unmeasuredInAtlas =
        capabilityAssessment !== undefined &&
        capabilityAssessment.evidenceCount === 0;
      const baseRuntimeSuccess = runtimeModelSuccess(model, taskType);
      const catalogSuccess = unmeasuredInAtlas
        ? Math.min(baseRuntimeSuccess, 0.5435)
        : baseRuntimeSuccess;
      candidates.push({
        id: key,
        strategy: "single_model",
        models: [
          {
            id: model.id,
            baseModelId: model.baseModelId,
            provider: model.provider,
            role: "primary",
            executionSettings: model.executionSettings
          }
        ],
        expectedSuccess:
          externalPrior?.expectedSuccess ??
          (capabilityAssessment && requireMeasuredEvidence
            ? Math.min(catalogSuccess, capabilityAssessment.score)
            : catalogSuccess),
        qualityLowerBound:
          externalPrior?.qualityLowerBound ??
          (capabilityAssessment && requireMeasuredEvidence ? capabilityAssessment.lowerBound : undefined),
        expectedCostUsd,
        expectedLatencyMs:
          model.health.p50LatencyMs > 0 ? model.health.p50LatencyMs : 4_500,
        approvalBurden: TOOL_TASKS.has(taskType) ? 0.1 : 0,
        evidenceLevel:
          capabilityAssessment && capabilityAssessment.evidenceCount > 0
          ? "external_benchmark_prior"
          : "catalog_estimate",
        capabilityAssessment,
        benchmarkCostPerTaskUsd,
        routingCostBasisUsd: isSubscriptionCapacityModel
          ? Math.max(opportunityCostUsd, adjustedBenchmarkCostUsd ?? 0)
          : benchmarkCostPerTaskUsd === undefined
            ? expectedCostUsd
            : Math.max(expectedCostUsd, benchmarkCostPerTaskUsd),
        routingCostBasis:
          isSubscriptionCapacityModel
            ? "subscription_opportunity_estimate"
            : measuredTokens
              ? "local_outcome_tokens"
              : benchmarkCostPerTaskUsd === undefined
                ? "request_token_estimate"
                : "external_benchmark_task",
        expectedTokens: routeTokens,
        eligible: true,
        rejectionReasons: [],
        utility: 0
      });
    }
    return shortlistRuntimeCandidates(candidates, constraints.retainModelIds);
  }

  private autoComplementaryFusionCandidates(
    task: TaskSpec,
    requirements: ReturnType<typeof capabilityRequirementsForTask>,
    constraints: RouteConstraints,
    target: number,
    difficultyTier: TaskDifficultyTier
  ): RouteCandidate[] {
    if (!this.capabilityEvidence || requirements.length < 2) return [];
    const usableModels = this.routableModels.filter(
      (model) =>
        isUsableRuntimeModel(model) &&
        providerExecutable(model.provider, constraints) &&
        hasKnownMarginalPrice(model)
    );
    if (usableModels.length < 2) return [];
    const maxTaskBudgetUsd =
      constraints.maxBudgetUsd ?? this.config.maxTaskBudgetUsd;
    const rawBenchmarkFloor = target;
    const proposal = proposeComplementaryFusionPanel({
      taskType: task.taskType,
      requirements,
      models: usableModels,
      evidence: this.capabilityEvidence,
      maxPanelBudgetUsd: maxTaskBudgetUsd,
      maxTaskBudgetUsd,
      requiredPowerFloor: rawBenchmarkFloor,
      difficultyTier
    });
    if (!proposal) return [];

    const parseRef = (ref: string, role: ModelSelection["role"]): ModelSelection => {
      const idx = ref.indexOf(":");
      const provider = idx > 0 ? ref.slice(0, idx) : this.providerFor(ref);
      const id = idx > 0 ? ref.slice(idx + 1) : ref;
      const descriptor = usableModels.find(
        (m) => m.provider === provider && m.id === id
      );
      return {
        id,
        baseModelId: descriptor?.baseModelId,
        provider,
        role,
        executionSettings: descriptor?.executionSettings
      };
    };

    const models: ModelSelection[] = [
      ...proposal.panel.models.map((ref) => parseRef(ref, "advisor")),
      ...(proposal.panel.judgeModel
        ? [parseRef(proposal.panel.judgeModel, "judge")]
        : []),
      parseRef(proposal.panel.synthesisModel, "synthesis")
    ];
    const prior = externalCapabilityPrior({
      modelId: proposal.panel.id,
      provider: "fusion",
      score: Math.min(0.99, proposal.expectedCapabilityLowerBound + 0.04),
      lowerBound: proposal.expectedCapabilityLowerBound,
      confidence: 0.85,
      coverage: proposal.expectedCoverage,
      evidenceCount: Math.max(1, proposal.benchmarkIds.length),
      coveredDomains: proposal.capabilityRequirements.map((r) => r.domain),
      missingDomains: [],
      sourceIds: proposal.sourceIds,
      benchmarkIds: proposal.benchmarkIds,
      evidence: [],
      rationale: proposal.rationale
    });
    return [
      {
        id: proposal.panel.id,
        strategy: "fusion_panel",
        models,
        expectedSuccess: prior.expectedSuccess,
        qualityLowerBound: prior.qualityLowerBound,
        expectedCostUsd: proposal.estimatedPanelCostUsd,
        expectedLatencyMs: 7_500,
        approvalBurden: TOOL_TASKS.has(task.taskType) ? 0.15 : 0.05,
        evidenceLevel: "external_benchmark_prior",
        capabilityAssessment: {
          modelId: proposal.panel.id,
          provider: "fusion",
          score: Math.min(0.99, proposal.expectedCapabilityLowerBound + 0.04),
          lowerBound: proposal.expectedCapabilityLowerBound,
          confidence: 0.85,
          coverage: proposal.expectedCoverage,
          directCoverage: proposal.expectedCoverage,
          functionalCoverage: proposal.expectedCoverage,
          directFunctionalCoverage: proposal.expectedCoverage,
          stateOfArtCoverage: proposal.expectedCoverage,
          functionalStateOfArtCoverage: proposal.expectedCoverage,
          directFunctionalStateOfArtCoverage: proposal.expectedCoverage,
          independentSourceCount: Math.max(1, proposal.sourceIds.length),
          evidenceCount: Math.max(1, proposal.benchmarkIds.length),
          coveredDomains: proposal.capabilityRequirements.map((r) => r.domain),
          missingDomains: [],
          sourceIds: proposal.sourceIds,
          benchmarkIds: proposal.benchmarkIds,
          evidence: [],
          rationale: proposal.rationale
        },
        routingCostBasisUsd: proposal.estimatedPanelCostUsd,
        routingCostBasis: "request_token_estimate",
        eligible: true,
        rejectionReasons: [],
        utility: 0
      }
    ];
  }

  private evaluateEligibility(
    candidate: RouteCandidate,
    task: TaskSpec,
    context: ContextPlan,
    constraints: RouteConstraints,
    targetOverride?: number
  ): RouteCandidate {
    const reasons: string[] = [];
    const budgetLimit =
      constraints.maxBudgetUsd ?? this.config.maxTaskBudgetUsd;
    if (candidate.expectedCostUsd > budgetLimit) {
      reasons.push("budget");
    }
    const target =
      targetOverride ?? confidenceTarget(task.riskLevel, constraints);
    const empiricalPrior = lookupCandidateEmpiricalPrior(
      candidate,
      task,
      constraints
    );
    const rawLowerBound =
      candidate.qualityLowerBound ?? conservativeQuality(candidate);
    let effectiveExpectedSuccess = candidate.expectedSuccess;
    let blendedLowerBound = rawLowerBound;
    if (empiricalPrior && empiricalPrior.sampleSize >= 2) {
      const weight = empiricalPrior.sampleSize / (empiricalPrior.sampleSize + 4);
      effectiveExpectedSuccess = clampProbability(
        candidate.expectedSuccess * (1 - weight) +
          empiricalPrior.smoothedPassRate * weight
      );
      // A lower bound must stay a lower bound: when independently checked
      // outcomes exist, blend toward their Wilson lower bound rather than the
      // smoothed mean, which also counts unverified completions as passes.
      const localBound =
        (empiricalPrior.verifiedSampleSize ?? 0) >= 2 &&
        empiricalPrior.verifiedPassRateLowerBound !== undefined
          ? empiricalPrior.verifiedPassRateLowerBound
          : empiricalPrior.smoothedPassRate;
      blendedLowerBound = clampProbability(
        rawLowerBound * (1 - weight) + localBound * weight
      );
    }
    const localVerdict = localOutcomeVerdict(empiricalPrior, task, target);
    if (localVerdict.status === "qualified") {
      blendedLowerBound = Math.max(blendedLowerBound, localVerdict.lowerBound);
    }
    const effectiveCandidate: RouteCandidate =
      localVerdict.status === "qualified"
        ? {
            ...candidate,
            expectedSuccess: Math.max(effectiveExpectedSuccess, localVerdict.lowerBound),
            qualityLowerBound: blendedLowerBound,
            evidenceLevel: "local_outcomes"
          }
        : empiricalPrior && empiricalPrior.sampleSize >= 2
          ? {
              ...candidate,
              expectedSuccess: effectiveExpectedSuccess,
              qualityLowerBound: blendedLowerBound
            }
          : candidate;
    const underReasoning =
      localVerdict.status === "qualified"
        ? { lowerBoundPenalty: 0, costMultiplier: 1 }
        : computeUnderReasoningAdjustment(
            effectiveCandidate,
            constraints,
            empiricalPrior
          );
    const qualityLowerBound =
      underReasoning.lowerBoundPenalty > 0
        ? clampProbability(blendedLowerBound - underReasoning.lowerBoundPenalty)
        : blendedLowerBound;
    const benchmarkMeasurement = routeMeasurementDecision(
      effectiveCandidate,
      task,
      constraints,
      this.hasUsableRealModels(constraints)
    );
    const measurement =
      localVerdict.status === "qualified" && !benchmarkMeasurement.automaticEligible
        ? {
            ...benchmarkMeasurement,
            status: "locally_qualified" as const,
            automaticEligible: true,
            rationale: localVerdict.rationale
          }
        : benchmarkMeasurement;
    const baseExploratory =
      !measurement.required &&
      effectiveCandidate.evidenceLevel === "external_benchmark_prior" &&
      (effectiveCandidate.capabilityAssessment?.coverage ?? 0) >= 0.8
        ? Math.max(blendedLowerBound, conservativeQuality(effectiveCandidate))
        : blendedLowerBound;
    const exploratoryQuality =
      underReasoning.lowerBoundPenalty > 0
        ? clampProbability(baseExploratory - underReasoning.lowerBoundPenalty)
        : baseExploratory;
    if (exploratoryQuality < target) {
      reasons.push(
        candidate.evidenceLevel === "qualified_benchmark"
          ? "quality"
          : "quality_unproven"
      );
    }
    if (
      candidate.strategy === "fusion_panel" &&
      !candidate.benchmarkProfileId &&
      !constraints.allowUnqualifiedFusion
    ) {
      reasons.push("unqualified_fusion");
    }
    if (!measurement.automaticEligible) {
      reasons.push("measurement_unproven");
    }
    if (localVerdict.status === "below_target") {
      reasons.push("local_outcomes_below_target");
    }
    for (const selection of candidate.models) {
      if (!providerExecutable(selection.provider, constraints)) {
        reasons.push(`provider_not_configured:${selection.provider}`);
      }
      if (this.hasUsableRealModels(constraints) && selection.provider === "mock") {
        reasons.push(`mock:${selection.id}`);
      }
      const descriptor = this.routableModels.find(
        (model) =>
          model.id === selection.id && model.provider === selection.provider
      );
      if (!descriptor) continue;
      if (!descriptor.enabled || !descriptor.health.available) {
        reasons.push(`model_unavailable:${selection.id}`);
      }
      if (!hasKnownMarginalPrice(descriptor)) {
        reasons.push(`price_unknown:${selection.id}`);
      }
      if (
        descriptor.contextWindow <
        minimumRequiredContextTokens(task, context, constraints)
      ) {
        reasons.push(`context:${selection.id}`);
      }
      if (
        constraints.privacyClass === "restricted" &&
        descriptor.privacyClass !== "workspace"
      ) {
        reasons.push(`privacy:${selection.id}`);
      }
      if (
        task.requiredCapabilities.includes("tools") &&
        !descriptor.capabilities.tools
      ) {
        reasons.push(`tools:${selection.id}`);
      }
      if (
        task.requiredCapabilities.includes("fim") &&
        !descriptor.capabilities.fim
      ) {
        reasons.push(`fim:${selection.id}`);
      }
    }
    const approvalPenalty = constraints.approvalPenalty ?? 0.05;
    const routingCostBasisUsd = candidateRoutingCost(effectiveCandidate);
    const difficultyTier = effectiveDifficultyTier(
      target,
      constraints,
      task.riskLevel
    );
    const effortWeight = candidateEffortWeight(effectiveCandidate);
    const overkillPenalty = computeOverkillPenalty({
      qualityLowerBound: exploratoryQuality,
      requiredPowerFloor: target,
      difficultyTier,
      reasoningEffort: effectiveCandidate.models[0]?.executionSettings?.reasoningEffort
    });
    const effectivePower =
      difficultyTier === "trivial" ||
      (difficultyTier === "routine" &&
        constraints.effortClass === "small" &&
        task.riskLevel === "low")
        ? rightSizedEffectivePower(exploratoryQuality, target, difficultyTier)
        : qualityLowerBound;
    const costBasis = effectiveCostBasis(routingCostBasisUsd, effortWeight);
    const costToScoreRatio =
      Math.round((costBasis / Math.max(effectivePower, 0.01)) * 1_000_000) /
      1_000_000;
    const scorePerDollar =
      Math.round((qualityLowerBound / Math.max(costBasis, 0.00001)) * 10_000) /
      10_000;
    const latencyPenalty = Math.min(1, effectiveCandidate.expectedLatencyMs / 30_000);
    const antiOverkillFactor =
      difficultyTier === "trivial"
        ? 1 + overkillPenalty * 0.45
        : difficultyTier === "routine" &&
            constraints.effortClass === "small" &&
            task.riskLevel === "low"
          ? 1 + overkillPenalty * 0.25
          : 1;
    const penalizedSet = constraints.penalizeModelIds?.length
      ? new Set(constraints.penalizeModelIds)
      : undefined;
    const isPenalizedModel = Boolean(
      penalizedSet &&
        effectiveCandidate.models.some(
          (sel) =>
            penalizedSet.has(sel.id) ||
            (sel.baseModelId && penalizedSet.has(sel.baseModelId)) ||
            penalizedSet.has(`${sel.provider}:${sel.id}`) ||
            (sel.baseModelId && penalizedSet.has(`${sel.provider}:${sel.baseModelId}`))
        )
    );
    const matchesPreferredEffort = Boolean(
      constraints.preferredReasoningEffort &&
        effectiveCandidate.models.some(
          (sel) => sel.executionSettings?.reasoningEffort === constraints.preferredReasoningEffort
        )
    );
    const frustrationCostFactor = (isPenalizedModel ? 1.85 : 1) * (matchesPreferredEffort ? 0.88 : 1);
    const costBreakdown = buildRouteCostBreakdown(
      effectiveCandidate,
      task,
      constraints,
      effectivePower,
      routingCostBasisUsd,
      this.routableModels
    );
    const costPenalty =
      (routingCostBasisUsd + costBreakdown.switchingCostUsd) /
      Math.max(budgetLimit, 0.01);
    const unmeasuredAtlasFactor =
      effectiveCandidate.evidenceLevel === "catalog_estimate" &&
      effectiveCandidate.capabilityAssessment !== undefined &&
      effectiveCandidate.capabilityAssessment.evidenceCount === 0
        ? 1.25
        : 1;
    const expectedCostPerSuccessUsd =
      (costBreakdown.effectiveRoutingCostUsd / Math.max(effectivePower, 0.01)) *
      antiOverkillFactor *
      frustrationCostFactor *
      unmeasuredAtlasFactor *
      underReasoning.costMultiplier;
    const utility =
      effectivePower * 2 -
      costPenalty * 0.65 -
      latencyPenalty * 0.2 -
      overkillPenalty * 0.25 -
      effectiveCandidate.approvalBurden * approvalPenalty -
      (isPenalizedModel ? 0.55 : 0) +
      (matchesPreferredEffort ? 0.18 : 0) -
      underReasoning.lowerBoundPenalty * 2;
    return {
      ...effectiveCandidate,
      ...(isPenalizedModel ? { deprioritized: true } : {}),
      eligible: reasons.length === 0,
      rejectionReasons: reasons,
      qualityLowerBound,
      measurement,
      routingCostBasisUsd,
      routingCostBasis:
        effectiveCandidate.routingCostBasis ?? "request_token_estimate",
      costBreakdown,
      expectedCostPerSuccessUsd,
      costToScoreRatio,
      scorePerDollar,
      overkillPenalty,
      utility
    };
  }

  private profileSelection(reference: string, role: ModelSelection["role"]): ModelSelection {
    const parsed = parseModelReference(reference), provider = this.providerFor(reference);
    const id = parsed.provider ? parsed.id : reference;
    const descriptor = this.routableModels.find(model => model.provider === provider && model.id === id);
    return { id, provider, role, ...(descriptor?.baseModelId ? { baseModelId: descriptor.baseModelId } : {}),
      ...(descriptor?.executionSettings ? { executionSettings: descriptor.executionSettings } : {}) };
  }

  private providerFor(modelId: string): string {
    return (
      providerForConfiguredModel(this.config, modelId) ??
      this.routableModels.find((model) => model.id === modelId)?.provider ??
      this.config.defaultProvider
    );
  }

  private hasUsableRealModels(constraints: RouteConstraints): boolean {
    return this.routableModels.some(
      (model) =>
        isUsableRuntimeModel(model) &&
        providerExecutable(model.provider, constraints)
    );
  }

  private estimateCandidateCost(
    modelId: string,
    fallbackCostUsd: number,
    inputTokens: number,
    outputTokens: number
  ): number {
    const provider = this.providerFor(modelId);
    const descriptor = this.routableModels.find(
      (model) => model.id === modelId && model.provider === provider
    );
    if (!descriptor) return fallbackCostUsd;
    const input =
      (inputTokens / 1_000_000) * descriptor.pricing.inputPerMillionUsd;
    const output =
      (outputTokens / 1_000_000) * descriptor.pricing.outputPerMillionUsd;
    const estimated = input + output;
    return estimated > 0 ? estimated : fallbackCostUsd;
  }

  private humanReview(
    task: TaskSpec,
    context: ContextPlan,
    rationale: string,
    candidates: RouteCandidate[] = [],
    constraints: RouteConstraints = {},
    selected?: RouteCandidate,
    targetOverride?: number
  ): RoutePlan {
    const executableSelection = selected?.models.length ? selected : undefined;
    const maxBudgetUsd =
      constraints.maxBudgetUsd ?? this.config.maxTaskBudgetUsd;
    return {
      id: randomUUID(),
      domain: task.domain,
      taskType: task.taskType,
      riskLevel: task.riskLevel,
      strategy: "human_review",
      modelStrategy: executableSelection?.strategy ?? "human_review",
      models: executableSelection?.models ?? [],
      maxBudgetUsd,
      confidenceTarget:
        targetOverride ?? confidenceTarget(task.riskLevel, constraints),
      contextStrategy: context.strategies[0] ?? "minimal",
      requiresApproval: true,
      benchmarkProfileUsed: executableSelection?.benchmarkProfileId,
      expectedQuality: executableSelection?.expectedSuccess ?? 1,
      expectedQualityLowerBound:
        executableSelection?.qualityLowerBound ??
        executableSelection?.expectedSuccess ??
        1,
      expectedCostUsd: executableSelection?.expectedCostUsd ?? 0,
      costBreakdown: executableSelection?.costBreakdown,
      cashCostBasis: executableSelection?.cashCostBasis,
      expectedLatencyMs: executableSelection?.expectedLatencyMs ?? 0,
      rationale: executableSelection
        ? `${rationale} After approval, execute ${executableSelection.id} under the human-review policy boundary.`
        : rationale,
      selectionObjective: task.routingObjective ?? "lowest_expected_cost_per_verified_outcome",
      selectionEvidence: executableSelection?.evidenceLevel,
      routingCostBasisUsd: executableSelection?.routingCostBasisUsd,
      routingCostBasis: executableSelection?.routingCostBasis,
      capabilityRequirements: capabilityRequirementsForTask(task),
      capabilityEvidenceUsed:
        executableSelection?.capabilityAssessment?.evidence.map(
          (reference) => reference.observationId
        ),
      measurement: executableSelection?.measurement,
      candidates,
      shadowCandidates: candidates
        .filter(
          (candidate) =>
            candidate.eligible && candidate.id !== executableSelection?.id
        )
        .sort((left, right) => candidateRank(left, right, this.config))
        .slice(0, 3)
        .map((candidate) => candidate.id),
      createdAt: new Date().toISOString()
    };
  }
}

function domainForTaskType(taskType: TaskType): TaskSpec["domain"] {
  if (
    ["code_editing", "bug_fixing", "test_repair", "repo_qa", "refactoring", "completion"].includes(
      taskType
    )
  ) {
    return "software";
  }
  if (taskType === "financial_analysis") return "finance";
  if (taskType === "research_synthesis") return "research";
  if (taskType === "spreadsheet_analysis") return "operations";
  if (taskType === "business_analysis" || taskType === "document_work") {
    return "business";
  }
  return "general";
}

function fallback(
  model: string,
  provider: string,
  strategy: ExecutionStrategy,
  expectedSuccess: number,
  expectedCostUsd: number,
  expectedLatencyMs: number
): RouteCandidate {
  return {
    id: model,
    strategy,
    models: [{ id: model, provider, role: "primary" }],
    expectedSuccess,
    expectedCostUsd,
    expectedLatencyMs,
    approvalBurden: 0,
    evidenceLevel: "fallback_estimate",
    expectedCostPerSuccessUsd:
      expectedCostUsd / Math.max(expectedSuccess * 0.72, 0.01),
    eligible: true,
    rejectionReasons: [],
    utility: 0
  };
}

function isUsableRuntimeModel(model: ModelDescriptor): boolean {
  return Boolean(
    model.provider !== "mock" &&
      model.enabled &&
      model.health.available &&
      model.capabilities.chat
  );
}

function providerExecutable(
  provider: string | undefined,
  constraints: RouteConstraints
): boolean {
  if (!provider) return false;
  if (constraints.executableProviderIds === undefined) return true;
  return constraints.executableProviderIds.includes(provider);
}

function deduplicateCandidates(
  candidates: RouteCandidate[]
): RouteCandidate[] {
  const deduped = new Map<string, RouteCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.strategy}:${candidate.models
      .map((model) => `${model.provider}:${model.id}:${model.role}`)
      .sort()
      .join("|")}`;
    const existing = deduped.get(key);
    if (!existing || (!existing.benchmarkProfileId && candidate.benchmarkProfileId)) {
      deduped.set(key, candidate);
    }
  }
  return [...deduped.values()];
}

function candidateRoutingCost(candidate: RouteCandidate): number {
  const measured = candidate.routingCostBasisUsd;
  return measured !== undefined && Number.isFinite(measured) && measured >= 0
    ? measured
    : candidate.expectedCostUsd;
}

/**
 * Keep model discovery responses bounded without turning "the eight cheapest
 * catalog rows" into the candidate set. That old shortcut could discard every
 * benchmark-proven route before constrained optimization even ran.
 */
function shortlistRuntimeCandidates(
  candidates: RouteCandidate[],
  retainModelIds: string[] = []
): RouteCandidate[] {
  if (candidates.length <= 32) return candidates;
  const selected = new Map<string, RouteCandidate>();
  const add = (items: RouteCandidate[]) => {
    for (const item of items) selected.set(item.id, item);
  };
  add(candidates.filter((candidate) => candidate.models.some((model) =>
    isSubscriptionCliProvider(model.provider) && retainModelIds.includes(model.id))));
  const quality = (candidate: RouteCandidate) =>
    candidate.qualityLowerBound ?? candidate.expectedSuccess;
  const costPerExpectedSuccess = (candidate: RouteCandidate) =>
    candidateRoutingCost(candidate) / Math.max(quality(candidate), 0.01);

  // A large model/effort catalog from one service must not erase another
  // executable service before capability, budget and evidence checks run.
  for (const provider of new Set(candidates.flatMap(candidate => candidate.models.map(model => model.provider)))) {
    const available = candidates.filter(candidate => candidate.models.every(model => model.provider === provider));
    add([...available].sort((left, right) =>
      costPerExpectedSuccess(left) - costPerExpectedSuccess(right) ||
      quality(right) - quality(left) ||
      left.expectedLatencyMs - right.expectedLatencyMs
    ).slice(0, 4));
    add([...available].sort((left, right) =>
      quality(right) - quality(left) ||
      costPerExpectedSuccess(left) - costPerExpectedSuccess(right) ||
      left.expectedLatencyMs - right.expectedLatencyMs
    ).slice(0, 4));
    add([...available].sort((left, right) =>
      left.expectedLatencyMs - right.expectedLatencyMs ||
      costPerExpectedSuccess(left) - costPerExpectedSuccess(right)
    ).slice(0, 2));
    const nonLowEffort = available.filter((candidate) =>
      candidate.models.every((sel) => {
        const eff = sel.executionSettings?.reasoningEffort;
        return (
          eff !== "none" &&
          eff !== "minimal" &&
          eff !== "low" &&
          !/(?:^|[-_/])orchestrator(?:[-_/]|$)/i.test(sel.id)
        );
      })
    );
    add([...nonLowEffort].sort((left, right) =>
      quality(right) - quality(left) ||
      costPerExpectedSuccess(left) - costPerExpectedSuccess(right) ||
      left.expectedLatencyMs - right.expectedLatencyMs
    ).slice(0, 2));
    add([...nonLowEffort].sort((left, right) =>
      costPerExpectedSuccess(left) - costPerExpectedSuccess(right) ||
      quality(right) - quality(left) ||
      left.expectedLatencyMs - right.expectedLatencyMs
    ).slice(0, 2));
  }

  add(
    [...candidates]
      .sort(
        (left, right) =>
          candidateRoutingCost(left) - candidateRoutingCost(right) ||
          quality(right) - quality(left)
      )
      .slice(0, 8)
  );
  add(
    [...candidates]
      .sort(
        (left, right) =>
          quality(right) - quality(left) ||
          candidateRoutingCost(left) - candidateRoutingCost(right)
      )
      .slice(0, 8)
  );
  add(
    [...candidates]
      .sort(
        (left, right) =>
          costPerExpectedSuccess(left) - costPerExpectedSuccess(right) ||
          quality(right) - quality(left)
      )
      .slice(0, 8)
  );
  add(
    candidates
      .filter(
        (candidate) =>
          candidate.evidenceLevel === "external_benchmark_prior"
      )
      .sort(
        (left, right) =>
          quality(right) - quality(left) ||
          candidateRoutingCost(left) - candidateRoutingCost(right)
      )
      .slice(0, 8)
  );
  add(
    [...candidates]
      .sort(
        (left, right) =>
          left.expectedLatencyMs - right.expectedLatencyMs ||
          quality(right) - quality(left)
      )
      .slice(0, 4)
  );
  return [...selected.values()];
}

function markParetoCandidates(
  candidates: RouteCandidate[]
): RouteCandidate[] {
  return candidates.map((candidate) => ({
    ...candidate,
    paretoOptimal:
      candidate.eligible &&
      !candidates.some(
        (other) =>
          other.id !== candidate.id &&
          other.eligible &&
          candidateRoutingCost(other) <= candidateRoutingCost(candidate) &&
          (other.qualityLowerBound ?? other.expectedSuccess) >=
            (candidate.qualityLowerBound ?? candidate.expectedSuccess) &&
          (candidateRoutingCost(other) < candidateRoutingCost(candidate) ||
            (other.qualityLowerBound ?? other.expectedSuccess) >
              (candidate.qualityLowerBound ?? candidate.expectedSuccess))
      )
  }));
}

function objectiveRank(left: RouteCandidate, right: RouteCandidate, objective: TaskSpec["routingObjective"]): number {
  if (objective === "quality" || objective === "risk") {
    return evidenceRank(left.evidenceLevel) - evidenceRank(right.evidenceLevel) ||
      (right.qualityLowerBound ?? right.expectedSuccess) - (left.qualityLowerBound ?? left.expectedSuccess);
  }
  if (objective === "latency") return left.expectedLatencyMs - right.expectedLatencyMs;
  if (objective === "human_minutes") return left.approvalBurden - right.approvalBurden || left.expectedLatencyMs - right.expectedLatencyMs;
  return 0;
}

function candidateRank(
  left: RouteCandidate,
  right: RouteCandidate,
  config: RouterConfig,
  difficultyTier: TaskDifficultyTier = "routine"
): number {
  const qualityDifference = Math.abs(
    (left.qualityLowerBound ?? left.expectedSuccess) -
      (right.qualityLowerBound ?? right.expectedSuccess)
  );
  const avoidOverkill =
    difficultyTier === "trivial" || difficultyTier === "routine";
  return (
    (left.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) -
      (right.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) ||
    (avoidOverkill
      ? candidateEffortWeight(left) - candidateEffortWeight(right) ||
        (left.overkillPenalty ?? 0) - (right.overkillPenalty ?? 0)
      : 0) ||
    evidenceRank(left.evidenceLevel) - evidenceRank(right.evidenceLevel) ||
    left.approvalBurden - right.approvalBurden ||
    (qualityDifference <= 0.05
      ? configuredCandidateRank(left, config) -
        configuredCandidateRank(right, config)
      : 0) ||
    left.expectedLatencyMs - right.expectedLatencyMs ||
    right.expectedSuccess - left.expectedSuccess
  );
}

function candidateEffortWeight(candidate: RouteCandidate): number {
  if (!candidate.models.length) return 1;
  const sum = candidate.models.reduce(
    (acc, selection) => {
      const effort = selection.executionSettings?.reasoningEffort;
      return (
        acc +
        (effort === undefined && /(?:^|[-_/])orchestrator(?:[-_/]|$)/i.test(selection.id)
          ? reasoningEffortComputeWeight("high")
          : reasoningEffortComputeWeight(effort))
      );
    },
    0
  );
  return Math.round((sum / candidate.models.length) * 10_000) / 10_000;
}

function configuredCandidateRank(
  candidate: RouteCandidate,
  config: RouterConfig
): number {
  const configured = [
    config.models.cheap,
    config.models.mid,
    config.models.frontier,
    config.models.judge,
    config.completionModel
  ].filter((model): model is string => Boolean(model));
  return candidate.models.some((selection) =>
    configured.some(
      (model) =>
        model === selection.id &&
        (providerForConfiguredModel(config, model) ??
          config.defaultProvider) === selection.provider
    )
  )
    ? 0
    : 1;
}

function minimumRequiredContextTokens(
  task: TaskSpec,
  context: ContextPlan,
  constraints: RouteConstraints
): number {
  if (constraints.requiredContextTokens !== undefined) {
    return Math.max(1, constraints.requiredContextTokens);
  }
  // A planner's "rlm" label is a proposed strategy, not evidence that an
  // executable decomposition can fit this input. Long-context work needs the
  // full planned budget unless its caller supplies a validated smaller bound.
  // Keep ordinary tool-assisted repository exploration's existing window.
  return task.taskType === "long_context_synthesis"
    ? context.tokenBudget
    : Math.min(context.tokenBudget, 8_000);
}

function criticalReviewCandidateRank(
  left: RouteCandidate,
  right: RouteCandidate
): number {
  return (
    reviewUnknownPricePenalty(left) - reviewUnknownPricePenalty(right) ||
    reviewMeasurementRank(left) - reviewMeasurementRank(right) ||
    evidenceRank(left.evidenceLevel) - evidenceRank(right.evidenceLevel) ||
    (right.capabilityAssessment?.directFunctionalStateOfArtCoverage ?? 0) -
      (left.capabilityAssessment?.directFunctionalStateOfArtCoverage ?? 0) ||
    (right.capabilityAssessment?.directCoverage ?? 0) -
      (left.capabilityAssessment?.directCoverage ?? 0) ||
    (right.qualityLowerBound ?? right.expectedSuccess) -
      (left.qualityLowerBound ?? left.expectedSuccess) ||
    (left.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) -
      (right.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) ||
    left.expectedLatencyMs - right.expectedLatencyMs
  );
}

function humanReviewCandidateRank(
  left: RouteCandidate,
  right: RouteCandidate,
  options?: { avoidOverkill?: boolean; target?: number; topQualityBandFloor?: number }
): number {
  if (options?.avoidOverkill) {
    const floor = options.target;
    const clearsFloor = (candidate: RouteCandidate): number =>
      floor !== undefined &&
      !candidate.rejectionReasons.includes("quality") &&
      !candidate.rejectionReasons.includes("quality_unproven") &&
      (candidate.qualityLowerBound ?? candidate.expectedSuccess) >= floor
        ? 1
        : 0;
    return (
      reviewUnknownPricePenalty(left) - reviewUnknownPricePenalty(right) ||
      clearsFloor(right) - clearsFloor(left) ||
      (reviewMeasurementRank(left) < 3 ? 0 : 1) -
        (reviewMeasurementRank(right) < 3 ? 0 : 1) ||
      (left.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) -
        (right.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) ||
      candidateEffortWeight(left) - candidateEffortWeight(right) ||
      (left.overkillPenalty ?? 0) - (right.overkillPenalty ?? 0) ||
      left.expectedLatencyMs - right.expectedLatencyMs ||
      (right.qualityLowerBound ?? right.expectedSuccess) -
        (left.qualityLowerBound ?? left.expectedSuccess)
    );
  }
  const bandFloor = options?.topQualityBandFloor;
  const inBand = (candidate: RouteCandidate): number =>
    bandFloor !== undefined &&
    (candidate.qualityLowerBound ?? candidate.expectedSuccess) >= bandFloor
      ? 1
      : 0;
  const bandTie =
    bandFloor !== undefined && inBand(left) === 1 && inBand(right) === 1
      ? (left.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) -
          (right.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) ||
        candidateEffortWeight(left) - candidateEffortWeight(right) ||
        left.expectedLatencyMs - right.expectedLatencyMs ||
        (right.qualityLowerBound ?? right.expectedSuccess) -
          (left.qualityLowerBound ?? left.expectedSuccess)
      : (right.qualityLowerBound ?? right.expectedSuccess) -
          (left.qualityLowerBound ?? left.expectedSuccess) ||
        (left.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) -
          (right.expectedCostPerSuccessUsd ?? Number.POSITIVE_INFINITY) ||
        candidateEffortWeight(left) - candidateEffortWeight(right) ||
        left.expectedLatencyMs - right.expectedLatencyMs;
  return (
    reviewUnknownPricePenalty(left) - reviewUnknownPricePenalty(right) ||
    reviewMeasurementRank(left) - reviewMeasurementRank(right) ||
    evidenceRank(left.evidenceLevel) - evidenceRank(right.evidenceLevel) ||
    (right.capabilityAssessment?.directFunctionalStateOfArtCoverage ?? 0) -
      (left.capabilityAssessment?.directFunctionalStateOfArtCoverage ?? 0) ||
    (right.capabilityAssessment?.directCoverage ?? 0) -
      (left.capabilityAssessment?.directCoverage ?? 0) ||
    (bandFloor !== undefined ? inBand(right) - inBand(left) : 0) ||
    bandTie
  );
}

function reviewMeasurementRank(candidate: RouteCandidate): number {
  switch (candidate.measurement?.status) {
    case "locally_qualified":
      return 0;
    case "externally_supported":
      return 1;
    case "partially_measured":
      return 2;
    case "unmeasured":
    case undefined:
      return 3;
  }
}

function reviewUnknownPricePenalty(candidate: RouteCandidate): number {
  return candidate.rejectionReasons.some((reason) =>
    reason.startsWith("price_unknown:")
  )
    ? 1
    : 0;
}

function evidenceRank(level: RouteCandidate["evidenceLevel"]): number {
  if (level === "qualified_benchmark") return 0;
  if (level === "local_outcomes") return 0;
  if (level === "observed_benchmark") return 1;
  if (level === "external_benchmark_prior") return 2;
  if (level === "catalog_estimate") return 3;
  return 4;
}

function externalCapabilityPrior(
  assessment: ModelCapabilityAssessment
): {
  expectedSuccess: number;
  qualityLowerBound: number;
} {
  if (assessment.coverage <= 0 || assessment.evidenceCount <= 0) {
    return {
      expectedSuccess: assessment.score,
      qualityLowerBound: 0
    };
  }
  // Keep external benchmark scores and conservative lower bounds on the unified
  // [0, 1] scale used by BenchmarkScoreTable and EffortEstimator.
  return {
    expectedSuccess: clampProbability(assessment.score),
    qualityLowerBound: clampProbability(assessment.lowerBound)
  };
}

function routeSelectionRationale(selected: RouteCandidate): string {
  const lowerBound = formatPercent(
    selected.qualityLowerBound ?? selected.expectedSuccess
  );
  if (selected.evidenceLevel === "local_outcomes") {
    const tokens = selected.expectedTokens;
    const tokenNote =
      tokens?.source === "local_outcomes"
        ? ` Expected use is ${tokens.input} input and ${tokens.output} output tokens, the median of ${tokens.sampleSize ?? 0} recorded runs.`
        : "";
    return `Selected ${selected.id} because locally verified outcomes on this route give a ${lowerBound} pass-rate lower bound, with the lowest expected cost per verified outcome among eligible routes.${tokenNote}`;
  }
  if (selected.benchmarkProfileId) {
    return `Selected ${selected.id} using a measured ${lowerBound} Orchize quality lower bound and the lowest expected cost per verified outcome among eligible routes.`;
  }
  if (
    selected.capabilityAssessment &&
    selected.capabilityAssessment.evidenceCount > 0
  ) {
    const assessment = selected.capabilityAssessment;
    const economics =
      selected.routingCostBasis === "external_benchmark_task"
        ? ` The capability-per-dollar comparison used the benchmark-reported median of $${Number(
            selected.routingCostBasisUsd ?? 0
          ).toFixed(2)} per comparable task; the separate $${selected.expectedCostUsd.toFixed(
            4
          )} request estimate remains the hard budget preflight.`
        : "";
    return `Selected ${selected.id} using a provenance-weighted, benchmark-relative third-party capability prior (${formatPercent(
      assessment.score
    )} capability, ${formatPercent(
      assessment.coverage
    )} task-realm coverage) and the lowest expected cost per outcome among eligible routes.${economics} This external evidence is a prior, not local route qualification; verification outcomes will supersede it.`;
  }
  if (selected.measurement?.required === false) {
    return `Selected ${selected.id} as a low-risk exploratory route using a conservative ${lowerBound} catalog quality bound. Measurement was not required for this trivial task; the outcome still feeds route calibration.`;
  }
  return `Selected ${selected.id} using a conservative ${lowerBound} catalog quality lower bound and the lowest expected cost per verified outcome; benchmark qualification is still required.`;
}

export function routeMeasurementDecision(
  candidate: RouteCandidate,
  task: TaskSpec,
  constraints: RouteConstraints,
  hasRealModels = true
): RouteMeasurementDecision {
  const required = measuredRouteRequired(task, constraints);
  const minimumCoverage = required
    ? task.riskLevel === "critical"
      ? 0.85
      : task.riskLevel === "high"
        ? 0.75
        : task.riskLevel === "medium"
          ? 0.65
          : 0.55
    : 0;
  const minimumDirectCoverage = required
    ? task.riskLevel === "critical" || task.riskLevel === "high"
      ? 0.5
      : 0.35
    : 0;
  const minimumFunctionalCoverage =
    required && requiresFunctionalMeasurement(task)
      ? task.riskLevel === "critical" || task.riskLevel === "high"
        ? 0.55
        : 0.4
      : 0;
  const minimumDirectFunctionalCoverage = minimumFunctionalCoverage;
  const minimumStateOfArtCoverage = required
    ? task.riskLevel === "critical" || task.riskLevel === "high"
      ? 0.5
      : task.riskLevel === "medium"
        ? 0.35
        : 0.25
    : 0;
  const minimumFunctionalStateOfArtCoverage =
    required && requiresFunctionalMeasurement(task)
      ? task.riskLevel === "critical" || task.riskLevel === "high"
        ? 0.4
        : 0.25
      : 0;
  const minimumDirectFunctionalStateOfArtCoverage =
    minimumFunctionalStateOfArtCoverage;
  const minimumConfidence = required
    ? task.riskLevel === "critical"
      ? 0.65
      : task.riskLevel === "high"
        ? 0.58
        : task.riskLevel === "medium"
          ? 0.48
        : 0.4
    : 0;
  const minimumSourceCount = required
    ? task.riskLevel === "critical" || task.riskLevel === "high"
      ? 2
      : 1
    : 0;

  if (candidate.benchmarkProfileId) {
    return {
      required,
      status: "locally_qualified",
      automaticEligible: true,
      minimumCoverage,
      observedCoverage: 1,
      minimumDirectCoverage,
      observedDirectCoverage: 1,
      minimumFunctionalCoverage,
      observedFunctionalCoverage: 1,
      minimumDirectFunctionalCoverage,
      observedDirectFunctionalCoverage: 1,
      minimumStateOfArtCoverage: 0,
      observedStateOfArtCoverage: 0,
      minimumFunctionalStateOfArtCoverage: 0,
      observedFunctionalStateOfArtCoverage: 0,
      minimumDirectFunctionalStateOfArtCoverage: 0,
      observedDirectFunctionalStateOfArtCoverage: 0,
      minimumConfidence,
      observedConfidence: 1,
      minimumSourceCount: 1,
      evidenceCount: 1,
      sourceCount: 1,
      rationale:
        "An exact task-and-capability profile passed Orchize's priced functional qualification gate."
    };
  }

  const assessment = candidate.capabilityAssessment;
  const observedCoverage = assessment?.coverage ?? 0;
  const observedDirectCoverage = assessment?.directCoverage ?? 0;
  const observedFunctionalCoverage = assessment?.functionalCoverage ?? 0;
  const observedDirectFunctionalCoverage =
    assessment?.directFunctionalCoverage ?? 0;
  const observedStateOfArtCoverage = assessment?.stateOfArtCoverage ?? 0;
  const observedFunctionalStateOfArtCoverage =
    assessment?.functionalStateOfArtCoverage ?? 0;
  const observedDirectFunctionalStateOfArtCoverage =
    assessment?.directFunctionalStateOfArtCoverage ?? 0;
  const observedConfidence = assessment?.confidence ?? 0;
  const evidenceCount = assessment?.evidenceCount ?? 0;
  const sourceCount =
    assessment?.independentSourceCount ?? assessment?.sourceIds.length ?? 0;
  const hasEvidence = evidenceCount > 0 && observedCoverage > 0;
  const externallySupported =
    hasEvidence &&
    observedCoverage >= minimumCoverage &&
    observedDirectCoverage >= minimumDirectCoverage &&
    observedFunctionalCoverage >= minimumFunctionalCoverage &&
    observedDirectFunctionalCoverage >= minimumDirectFunctionalCoverage &&
    observedStateOfArtCoverage >= minimumStateOfArtCoverage &&
    observedFunctionalStateOfArtCoverage >=
      minimumFunctionalStateOfArtCoverage &&
    observedDirectFunctionalStateOfArtCoverage >=
      minimumDirectFunctionalStateOfArtCoverage &&
    observedConfidence >= minimumConfidence &&
    sourceCount >= minimumSourceCount;
  const status: RouteMeasurementDecision["status"] = externallySupported
    ? "externally_supported"
    : hasEvidence
      ? "partially_measured"
      : "unmeasured";
  const isSyntheticMockFallback =
    candidate.evidenceLevel === "fallback_estimate" &&
    !hasRealModels &&
    candidate.models.length > 0 &&
    candidate.models.every((selection) => selection.provider === "mock");
  const automaticEligible =
    (candidate.evidenceLevel !== "fallback_estimate" || isSyntheticMockFallback) &&
    (!required || externallySupported);
  const rationale = externallySupported
    ? `Applicable third-party benchmarks satisfy the automatic routing gate (${formatPercent(
        observedCoverage
      )} broad coverage, ${formatPercent(
        observedDirectCoverage
      )} direct coverage, ${formatPercent(
        observedFunctionalCoverage
      )} functional coverage, ${formatPercent(
        observedDirectFunctionalCoverage
      )} direct-functional coverage, ${formatPercent(
        observedStateOfArtCoverage
      )} state-of-the-art coverage, ${formatPercent(
        observedFunctionalStateOfArtCoverage
      )} both functional and state-of-the-art, ${sourceCount} independent source${sourceCount === 1 ? "" : "s"}).`
    : !required
      ? "This is a low-risk, trivial task, so an unqualified route may run as a measured exploration."
      : hasEvidence
        ? `Benchmark evidence is only partial: ${formatPercent(
            observedCoverage
          )} broad, ${formatPercent(
            observedDirectCoverage
          )} direct, ${formatPercent(
            observedFunctionalCoverage
          )} functional, ${formatPercent(
            observedDirectFunctionalCoverage
          )} direct-functional, ${formatPercent(
            observedStateOfArtCoverage
          )} state-of-the-art, ${formatPercent(
            observedFunctionalStateOfArtCoverage
          )} both functional and state-of-the-art, ${sourceCount}/${minimumSourceCount} sources, and ${formatPercent(
            observedConfidence
          )} confidence. Human review or local calibration is required.`
        : "No applicable benchmark result matches this route. It may only run as an explicit human-reviewed exploration until measured.";
  return {
    required,
    status,
    automaticEligible,
    minimumCoverage,
    observedCoverage,
    minimumDirectCoverage,
    observedDirectCoverage,
    minimumFunctionalCoverage,
    observedFunctionalCoverage,
    minimumDirectFunctionalCoverage,
    observedDirectFunctionalCoverage,
    minimumStateOfArtCoverage,
    observedStateOfArtCoverage,
    minimumFunctionalStateOfArtCoverage,
    observedFunctionalStateOfArtCoverage,
    minimumDirectFunctionalStateOfArtCoverage,
    observedDirectFunctionalStateOfArtCoverage,
    minimumConfidence,
    observedConfidence,
    minimumSourceCount,
    evidenceCount,
    sourceCount,
    rationale
  };
}

function measuredRouteRequired(
  task: TaskSpec,
  constraints: RouteConstraints
): boolean {
  if (
    task.riskLevel === "low" &&
    constraints.effortClass === "trivial" &&
    constraints.meaningfulness === "low" &&
    !requiresFunctionalMeasurement(task) &&
    task.domain !== "finance"
  ) {
    return false;
  }
  if (task.riskLevel !== "low") return true;
  if (
    constraints.meaningfulness === "high" ||
    constraints.meaningfulness === "critical"
  ) {
    return true;
  }
  if (task.domain === "finance") {
    return true;
  }
  if (
    constraints.effortClass === "medium" ||
    constraints.effortClass === "large" ||
    constraints.effortClass === "saga"
  ) {
    return true;
  }
  return ![
    "completion",
    "extraction_classification"
  ].includes(task.taskType);
}

function requiresFunctionalMeasurement(task: TaskSpec): boolean {
  if (
    [
      "code_editing",
      "bug_fixing",
      "test_repair",
      "refactoring",
      "spreadsheet_analysis"
    ].includes(task.taskType)
  ) {
    return true;
  }
  return capabilityRequirementsForTask(task).some((requirement) =>
    [
      "tool_use",
      "enterprise_workflows",
      "data_agent",
      "database_work",
      "customer_service",
      "computer_use",
      "spreadsheet_work",
      "ui_implementation",
      "scientific_coding",
      "scientific_reproduction",
      "finance:financial_modeling"
    ].includes(requirement.domain)
  );
}

function runtimeModelSuccess(
  model: ModelDescriptor,
  taskType: TaskType
): number {
  const declaredPrior = declaredTaskSuccessPrior(model, taskType);
  if (declaredPrior !== undefined) return declaredPrior;

  let score = taskTypePrior(taskType);
  if (model.capabilities.structuredOutput) score += 0.025;
  if (model.capabilities.tools && TOOL_TASKS.has(taskType)) score += 0.035;
  if (model.capabilities.reasoning) score += 0.04;
  if (model.contextWindow >= 128_000) score += 0.015;
  if (model.contextWindow >= 400_000) score += 0.01;

  const parameterCount = modelParameterCountBillions(model);
  if (parameterCount !== undefined) {
    score += parameterCountAdjustment(parameterCount, taskType);
  }
  if (model.provider === "local") {
    score -= 0.04;
  }
  // Unmeasured catalog descriptors never receive model-name regex boosts and
  // stay below medium/high quality floors until external or local evidence accrues.
  return Math.max(0.35, Math.min(0.66, score));
}

function tokenEstimateForTask(
  taskType: TaskType,
  constraints: RouteConstraints = {}
): {
  input: number;
  output: number;
} {
  let estimate = TOOL_TASKS.has(taskType)
    ? { input: 12_000, output: 3_000 }
    : taskType === "long_context_synthesis" || taskType === "repo_qa"
      ? { input: 32_000, output: 4_000 }
      : taskType === "completion"
        ? { input: 2_000, output: 300 }
        : { input: 8_000, output: 2_000 };
  const effortScale: Record<EffortClass, number> = {
    trivial: 0.35,
    small: 0.65,
    medium: 1,
    large: 1.6,
    saga: 2.5
  };
  const scale = constraints.effortClass
    ? effortScale[constraints.effortClass]
    : 1;
  estimate = {
    input: Math.round(estimate.input * scale),
    output: Math.round(estimate.output * scale)
  };
  return {
    input: Math.max(1, constraints.expectedInputTokens ?? estimate.input),
    output: Math.max(1, constraints.expectedOutputTokens ?? estimate.output)
  };
}

function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 1_000_000) / 1_000_000;
}

function subscriptionOpportunityCostUsd(
  model: ModelDescriptor,
  inputTokens: number,
  outputTokens: number
): number {
  const scarcity =
    model.metadata?.routingOpportunityPricePerMillionUsd === undefined
      ? capacityScarcityMultiplier(model.metadata)
      : 1;
  const explicit = model.metadata?.subscriptionOpportunityCostUsd;
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return Math.max(0.000001, roundUsd(explicit * scarcity));
  }
  const priced =
    (inputTokens / 1_000_000) * model.pricing.inputPerMillionUsd +
    (outputTokens / 1_000_000) * model.pricing.outputPerMillionUsd;
  if (priced > 0) {
    return Math.max(0.000001, roundUsd(priced * scarcity));
  }
  const effortWeight = reasoningEffortComputeWeight(
    model.executionSettings?.reasoningEffort
  );
  const paramCount = modelParameterCountBillions(model);
  const sizeFactor =
    paramCount === undefined
      ? 1
      : paramCount >= 70
        ? 1.5
        : paramCount >= 30
          ? 1.1
          : paramCount <= 7
            ? 0.5
            : 0.8;
  const reasoningFactor = model.capabilities.reasoning ? 1.4 : 0.9;
  return Math.max(
    0.0005,
    roundUsd(
      ((inputTokens + outputTokens * 3) / 1_000_000) *
        1.5 *
        effortWeight *
        sizeFactor *
        reasoningFactor *
        scarcity
    )
  );
}

function fallbackSubscriptionOpportunityUsd(
  candidate: RouteCandidate,
  routableModels: ModelDescriptor[]
): number {
  let total = 0;
  for (const selection of candidate.models) {
    const descriptor = routableModels.find(
      (model) => model.provider === selection.provider && model.id === selection.id
    );
    if (descriptor) {
      total += subscriptionOpportunityCostUsd(descriptor, 8_000, 2_000);
    } else {
      total += 0.004 * reasoningEffortComputeWeight(selection.executionSettings?.reasoningEffort);
    }
  }
  return Math.max(0.0005, roundUsd(total));
}

function buildRouteCostBreakdown(
  candidate: RouteCandidate,
  task: TaskSpec,
  constraints: RouteConstraints,
  effectivePower: number,
  routingCostBasisUsd: number,
  routableModels: ModelDescriptor[]
): RouteCostBreakdown {
  const cashUsd =
    candidate.cashCostBasis === "subscription_included"
      ? 0
      : roundUsd(candidate.expectedCostUsd);
  const capacityOpportunityUnits =
    candidate.cashCostBasis === "subscription_included"
      ? roundUsd(
          Math.max(
            routingCostBasisUsd,
            fallbackSubscriptionOpportunityUsd(candidate, routableModels)
          )
        )
      : 0;
  const expectedTurns =
    constraints.expectedTurns !== undefined && constraints.expectedTurns >= 1
      ? Math.round(constraints.expectedTurns)
      : TOOL_TASKS.has(task.taskType)
        ? constraints.effortClass === "trivial"
          ? 1
          : constraints.effortClass === "small"
            ? 2
            : constraints.effortClass === "medium"
              ? 3
              : constraints.effortClass === "large"
                ? 4
                : 6
        : constraints.effortClass === "saga"
          ? 3
          : constraints.effortClass === "large"
            ? 2
            : 1;
  const expectedRetryFactor =
    Math.round((1 / Math.max(0.1, effectivePower)) * 1000) / 1000;
  const requiresVerification = Boolean(
    constraints.verificationRequired ||
      task.verification.requireTests ||
      task.verification.requireBuild ||
      task.verification.commands.length > 0
  );
  const verificationOverheadUsd = requiresVerification ? 0.001 : 0;
  const warmKeys = constraints.currentModelKeys;
  const isWarmMatch = Boolean(
    warmKeys &&
      warmKeys.length > 0 &&
      candidate.models.some(
        (selection) =>
          warmKeys.includes(`${selection.provider}:${selection.id}`) ||
          (selection.baseModelId !== undefined &&
            warmKeys.includes(`${selection.provider}:${selection.baseModelId}`)) ||
          warmKeys.includes(selection.id)
      )
  );
  const cacheSwitchPenaltyUsd =
    warmKeys && warmKeys.length > 0 && !isWarmMatch
      ? Math.max(0, constraints.routingSignals?.cacheSwitchPenaltyUsd ?? 0)
      : 0;
  const switchingCostUsd =
    warmKeys && warmKeys.length > 0
      ? isWarmMatch
        ? 0
        : roundUsd(0.003 + cacheSwitchPenaltyUsd)
      : 0;
  const wholeTaskMeasured =
    Boolean(candidate.benchmarkProfileId) ||
    candidate.routingCostBasis === "external_benchmark_task" ||
    candidate.strategy === "fusion_panel";
  const turnAdjustedBase = wholeTaskMeasured
    ? routingCostBasisUsd
    : routingCostBasisUsd * (1 + Math.max(0, expectedTurns - 1) * 0.35);
  const effectiveRoutingCostUsd = roundUsd(
    turnAdjustedBase + verificationOverheadUsd + switchingCostUsd
  );
  return {
    cashUsd,
    capacityOpportunityUnits,
    expectedTurns,
    expectedRetryFactor,
    verificationOverheadUsd,
    switchingCostUsd,
    effectiveRoutingCostUsd
  };
}

function estimateDescriptorCost(
  model: ModelDescriptor,
  inputTokens: number,
  outputTokens: number
): number {
  if (model.provider === "mock" || model.metadata?.freeVariant === true) {
    return 0;
  }
  if (!hasKnownMarginalPrice(model)) {
    return 0;
  }
  const input =
    (inputTokens / 1_000_000) * model.pricing.inputPerMillionUsd;
  const output =
    (outputTokens / 1_000_000) * model.pricing.outputPerMillionUsd;
  const priced = input + output;
  if (priced > 0) {
    return roundUsd(priced);
  }
  if (model.provider === "local" || model.metadata?.local === true) {
    return 0;
  }
  return 0;
}

function confidenceTarget(
  risk: RiskLevel,
  constraints: RouteConstraints = {}
): number {
  if (constraints.requiredPowerFloor !== undefined) {
    return Math.max(0.50, Math.min(0.96, constraints.requiredPowerFloor));
  }
  let target = risk === "critical"
    ? 0.90
    : risk === "high"
      ? 0.78
      : risk === "medium"
        ? 0.64
        : 0.55;
  if (constraints.meaningfulness === "high") target += 0.03;
  if (constraints.meaningfulness === "critical") target += 0.05;
  if (constraints.effortClass === "large") target += 0.03;
  if (constraints.effortClass === "saga") target += 0.05;
  if (
    risk === "low" &&
    constraints.meaningfulness === "low" &&
    constraints.effortClass === "trivial"
  ) {
    target -= 0.05;
  }
  return Math.max(0.50, Math.min(0.96, target));
}

function nudgedConfidenceTarget(
  baseTarget: number,
  task: TaskSpec,
  constraints: RouteConstraints
): number {
  if (constraints.requiredPowerFloor !== undefined || !constraints.routingSignals) {
    return baseTarget;
  }
  const signals = constraints.routingSignals;
  const delta = Math.min(
    0.08,
    (signals.priorTurnFailed ? 0.05 : 0) +
      (signals.capabilityBucket === "reasoning_math_sql" ? 0.05 : 0)
  );
  if (delta > 0) {
    return Math.max(0.50, Math.min(0.96, Math.round((baseTarget + delta) * 10_000) / 10_000));
  }
  if (
    task.riskLevel === "low" &&
    !measuredRouteRequired(task, constraints) &&
    constraints.effortClass === "trivial" &&
    constraints.meaningfulness !== "high" &&
    constraints.meaningfulness !== "critical" &&
    task.domain !== "finance" &&
    task.routingObjective !== "quality" &&
    task.routingObjective !== "risk" &&
    (signals.capabilityBucket === "structured_extraction" ||
      signals.capabilityBucket === "simple_text") &&
    (signals.reasoningNeed === "none" || signals.reasoningNeed === "low") &&
    !signals.priorTurnFailed &&
    signals.authorityRisk === "read_only"
  ) {
    return Math.max(0.50, Math.round((baseTarget - 0.05) * 10_000) / 10_000);
  }
  return baseTarget;
}

function effectiveDifficultyTier(
  target: number,
  constraints: RouteConstraints,
  riskLevel: RiskLevel
): TaskDifficultyTier {
  const base =
    constraints.difficultyTier ??
    difficultyTierFromFloor(target, constraints.effortClass, riskLevel);
  const need = constraints.routingSignals?.reasoningNeed;
  if (need === "high" && (base === "trivial" || base === "routine")) {
    return "demanding";
  }
  if (need === "medium" && base === "trivial") {
    return "routine";
  }
  return base;
}

function lookupCandidateEmpiricalPrior(
  candidate: RouteCandidate,
  task: TaskSpec,
  constraints: RouteConstraints
): EmpiricalModelPrior | undefined {
  const priors = constraints.empiricalPriors;
  if (!priors || priors.size === 0 || candidate.models.length !== 1) return undefined;
  const sel = candidate.models[0]!;
  const bucket =
    constraints.routingSignals?.capabilityBucket ??
    mapTaskTypeToCapabilityBucket(task.taskType);
  const exact = priors.get(`${bucket}|${sel.provider}:${sel.id}`);
  if (exact && exact.sampleSize >= 2) return exact;
  if (sel.baseModelId) {
    const base = priors.get(`${bucket}|${sel.provider}:${sel.baseModelId}`);
    if (base && base.sampleSize >= 2) return base;
  }
  return undefined;
}

/**
 * Minimum decayed count of independently verified outcomes before local
 * results alone may qualify or disqualify a route. Critical work always keeps
 * its benchmark or human-review gate.
 */
export function minimumLocalVerifiedSamples(risk: RiskLevel): number {
  return risk === "critical"
    ? Number.POSITIVE_INFINITY
    : risk === "high"
      ? 12
      : risk === "medium"
        ? 6
        : 4;
}

export type LocalOutcomeVerdict =
  | { status: "insufficient" }
  | { status: "qualified"; lowerBound: number; sampleSize: number; rationale: string }
  | { status: "below_target"; upperBound: number; sampleSize: number };

/**
 * Decide whether this route's own verified outcomes settle its quality. A route
 * qualifies when the Wilson lower bound of its verified pass rate clears the
 * task's target, and is rejected when even the upper bound falls short.
 */
export function localOutcomeVerdict(
  prior: EmpiricalModelPrior | undefined,
  task: Pick<TaskSpec, "riskLevel">,
  target: number
): LocalOutcomeVerdict {
  const sampleSize = prior?.verifiedSampleSize ?? 0;
  if (
    !prior ||
    sampleSize < minimumLocalVerifiedSamples(task.riskLevel) ||
    prior.verifiedPassRateLowerBound === undefined ||
    prior.verifiedPassRateUpperBound === undefined
  ) {
    return { status: "insufficient" };
  }
  if (prior.verifiedPassRateLowerBound >= target) {
    return {
      status: "qualified",
      lowerBound: prior.verifiedPassRateLowerBound,
      sampleSize,
      rationale: `Locally verified outcomes qualify this route: ${formatPercent(
        prior.verifiedPassRateLowerBound
      )} pass-rate lower bound over ${sampleSize} decay-weighted checked runs in the ${prior.bucket} bucket, against a ${formatPercent(target)} target.`
    };
  }
  if (prior.verifiedPassRateUpperBound < target) {
    return {
      status: "below_target",
      upperBound: prior.verifiedPassRateUpperBound,
      sampleSize
    };
  }
  return { status: "insufficient" };
}

/** Minimum recorded runs before measured token medians replace the task heuristic. */
const MIN_TOKEN_SAMPLES = 3;

function routeTokenEstimate(
  model: ModelDescriptor,
  task: TaskSpec,
  constraints: RouteConstraints,
  heuristic: { input: number; output: number }
): RouteTokenEstimate {
  if (
    constraints.expectedInputTokens !== undefined ||
    constraints.expectedOutputTokens !== undefined
  ) {
    return { ...heuristic, source: "caller" };
  }
  const priors = constraints.empiricalPriors;
  if (priors && priors.size > 0) {
    const bucket =
      constraints.routingSignals?.capabilityBucket ??
      mapTaskTypeToCapabilityBucket(task.taskType);
    const keys = [`${bucket}|${model.provider}:${model.id}`];
    if (model.baseModelId) keys.push(`${bucket}|${model.provider}:${model.baseModelId}`);
    for (const key of keys) {
      const prior = priors.get(key);
      if (
        prior?.medianInputTokens !== undefined &&
        prior.medianOutputTokens !== undefined &&
        (prior.tokenSampleSize ?? 0) >= MIN_TOKEN_SAMPLES
      ) {
        return {
          input: Math.max(1, prior.medianInputTokens),
          output: Math.max(1, prior.medianOutputTokens),
          source: "local_outcomes",
          sampleSize: prior.tokenSampleSize
        };
      }
    }
  }
  return { ...heuristic, source: "task_heuristic" };
}

/**
 * A provider can declare a model `routeDeprioritized` (for example a small
 * model whose wrong answers no check catches, when a stronger one costs the
 * same tokens). Such models rank after every alternative, like models the
 * user's frustration flagged, but stay available when nothing else is.
 */
export function withDeclaredDeprioritization(
  constraints: RouteConstraints,
  models: readonly ModelDescriptor[]
): RouteConstraints {
  const declared = models
    .filter((model) => model.metadata?.routeDeprioritized === true)
    .map((model) => `${model.provider}:${model.id}`);
  if (!declared.length) return constraints;
  return { ...constraints, penalizeModelIds: [...new Set([...(constraints.penalizeModelIds ?? []), ...declared])] };
}

/** Share of a cached prefix token that counts against usage, as in quota-burn calibration. */
const CACHED_PREFIX_TOKEN_WEIGHT = 0.1;

/**
 * Subscription CLIs send their own instructions with every request. That
 * fixed prefix (about 16k input tokens for Codex exec, about 12k for
 * Antigravity, under 1k for Orchize's Claude Code call) is part of what a
 * route costs, and it dominates short prompts, so it must be priced before
 * routes on different providers are compared. Where the provider caches the
 * prefix, a model used within the cache lifetime pays a tenth of it and a cold
 * one pays all of it: switching models gives up a warm cache.
 * Locally measured token medians already include the prefix.
 */
export function withHarnessPrefix(
  model: ModelDescriptor,
  estimate: RouteTokenEstimate,
  constraints: Pick<RouteConstraints, "promptCacheWarmModelKeys">
): RouteTokenEstimate {
  if (estimate.source === "local_outcomes") return estimate;
  const prefix = model.metadata?.harnessInputTokens;
  if (typeof prefix !== "number" || !Number.isFinite(prefix) || prefix <= 0) return estimate;
  const warm =
    model.metadata?.harnessPromptCacheable === true &&
    (constraints.promptCacheWarmModelKeys ?? []).includes(`${model.provider}:${model.id}`);
  return {
    ...estimate,
    input: estimate.input + Math.round(prefix * (warm ? CACHED_PREFIX_TOKEN_WEIGHT : 1))
  };
}

function computeUnderReasoningAdjustment(
  candidate: RouteCandidate,
  constraints: RouteConstraints,
  empiricalPrior?: EmpiricalModelPrior
): { lowerBoundPenalty: number; costMultiplier: number } {
  const need = constraints.routingSignals?.reasoningNeed;
  if (need !== "medium" && need !== "high") {
    return { lowerBoundPenalty: 0, costMultiplier: 1 };
  }
  if (
    empiricalPrior !== undefined &&
    empiricalPrior.sampleSize >= 3 &&
    empiricalPrior.smoothedPassRate >= 0.85
  ) {
    return { lowerBoundPenalty: 0, costMultiplier: 1 };
  }
  const hasLowEffort = candidate.models.some(
    (sel) =>
      ["none", "minimal", "low"].includes(
        sel.executionSettings?.reasoningEffort ?? ""
      ) || /:reasoning-(?:none|minimal|low)$/i.test(sel.id)
  );
  const hasUltraLight = candidate.models.some((sel) =>
    /(?:^|[/:_.-])(luna|mini|nano|flash-lite|flash_lite)(?:[/:_.-]|$)/i.test(
      `${sel.id} ${sel.baseModelId ?? ""}`
    )
  );
  if (!hasLowEffort && !hasUltraLight) {
    return { lowerBoundPenalty: 0, costMultiplier: 1 };
  }
  const both = hasLowEffort && hasUltraLight;
  if (need === "high") {
    return {
      lowerBoundPenalty: both ? 0.12 : 0.08,
      costMultiplier: both ? 2.4 : 1.8
    };
  }
  return {
    lowerBoundPenalty: both ? 0.07 : 0.05,
    costMultiplier: both ? 1.65 : 1.35
  };
}

function profileMatchesTaskCapabilities(
  profile: BenchmarkProfile,
  task: TaskSpec
): boolean {
  const requiredDomains = normalizedDomains(
    capabilityRequirementsForTask(task).map(
      (requirement) => requirement.domain
    )
  );
  const profileDomains = normalizedDomains(profile.capabilityDomains ?? []);
  if (profileDomains.length) {
    return sameDomains(profileDomains, requiredDomains);
  }

  // Profiles created before realm-aware qualification are task-type-only.
  // They remain useful for generic work, but cannot qualify a task whose
  // prompt introduces a language, subject, modality, or other extra realm.
  const taskTypeBaseline = normalizedDomains(
    capabilityRequirementsForTask({
      originalPrompt: "",
      taskType: task.taskType
    }).map((requirement) => requirement.domain)
  );
  return sameDomains(requiredDomains, taskTypeBaseline);
}

function normalizedDomains(domains: string[]): string[] {
  return [...new Set(domains)].sort((left, right) =>
    left.localeCompare(right)
  );
}

function sameDomains(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((domain, index) => domain === right[index])
  );
}

function conservativeQuality(candidate: RouteCandidate): number {
  const multiplier =
    candidate.evidenceLevel === "qualified_benchmark"
      ? 1
      : candidate.evidenceLevel === "observed_benchmark"
        ? 0.95
        : candidate.evidenceLevel === "external_benchmark_prior"
          ? 0.94
        : candidate.evidenceLevel === "catalog_estimate"
          ? 0.92
          : 0.82;
  return Math.max(0.01, Math.min(1, candidate.expectedSuccess * multiplier));
}

function clampProbability(value: number): number {
  return Math.max(0.01, Math.min(0.99, value));
}

/** In automatic chat, missing outcome samples are evidence to display, not a new user decision. */
export function applyBoundedChatPolicy(route: RoutePlan, permitted: string[] | undefined): void {
  if (route.riskLevel === "critical" || route.models.length !== 1 || route.modelStrategy !== "single_model" ||
      route.maxBudgetUsd !== 0 || route.expectedCostUsd !== 0 || route.cashCostBasis !== "subscription_included") return;
  if (!isSubscriptionCliProvider(route.models[0]!.provider) || !permitted?.includes(route.models[0]!.provider)) return;
  const equivalent = cheaperEquivalentChatRoute(route, permitted);
  if (equivalent) {
    const replaced = route.models.map((selection) => `${selection.provider} / ${selection.id}`).join(", ");
    Object.assign(route, {
      models: structuredClone(equivalent.models), modelStrategy: equivalent.strategy, strategy: "human_review",
      expectedQuality: equivalent.expectedSuccess, expectedQualityLowerBound: equivalent.qualityLowerBound ?? equivalent.expectedSuccess,
      expectedCostUsd: equivalent.expectedCostUsd, cashCostBasis: equivalent.cashCostBasis, costBreakdown: equivalent.costBreakdown,
      expectedLatencyMs: equivalent.expectedLatencyMs, selectionEvidence: equivalent.evidenceLevel,
      benchmarkProfileUsed: equivalent.benchmarkProfileId, measurement: equivalent.measurement,
      routingCostBasis: equivalent.routingCostBasis, routingCostBasisUsd: equivalent.routingCostBasisUsd,
      shadowCandidates: [...new Set([...(route.shadowCandidates ?? []), replaced])]
    });
  }
  const model = route.models[0]!;
  const candidate = route.candidates.find(c => c.strategy === "single_model" && c.models.length === 1 &&
    c.models[0]!.provider === model.provider && c.models[0]!.id === model.id &&
    c.cashCostBasis === "subscription_included" && c.expectedCostUsd === 0 &&
    c.rejectionReasons.every(r => r === "quality_unproven" || r === "measurement_unproven"));
  if (!candidate) return;
  if (route.strategy === "human_review") {
    route.strategy = candidate.strategy;
    route.rationale = `Automatic chat selected ${model.provider} / ${model.id} within the permitted subscriptions and zero additional cash limit. Local quality evidence is incomplete. Route evidence: ${candidate.evidenceLevel ?? "unknown"}.` +
      (equivalent ? ` Its quality bound is no lower than the externally evidenced route ${route.shadowCandidates.at(-1)}, at under a quarter of the allowance.` : "");
  }
  route.requiresApproval = false;
}

/** How much cheaper an unproven route must be to replace an evidenced one of no higher quality bound. */
const EQUIVALENT_ROUTE_MAX_COST_RATIO = 0.25;

/**
 * Automatic chat already runs unproven subscription routes. So for low-risk
 * work it should not pay for a route only because it carries external
 * evidence when that evidence gives it no higher quality bound than a far
 * cheaper permitted route: benchmark priors for one reasoning effort of a large
 * model made it the only "eligible" route for short classification tasks,
 * at hundreds of times the allowance of a smaller model with the same bound.
 */
function cheaperEquivalentChatRoute(route: RoutePlan, permitted: string[]): RouteCandidate | undefined {
  if (route.riskLevel !== "low" || route.strategy === "human_review") return undefined;
  if (route.selectionObjective && route.selectionObjective !== "lowest_expected_cost_per_verified_outcome") return undefined;
  const selected = route.models[0]!;
  const current = route.candidates.find((c) => c.strategy === "single_model" && c.models.length === 1 &&
    c.models[0]!.provider === selected.provider && c.models[0]!.id === selected.id);
  if (!current) return undefined;
  const bound = (c: RouteCandidate) => c.qualityLowerBound ?? c.expectedSuccess;
  const cost = (c: RouteCandidate) => candidateRoutingCost(c);
  const currentCost = cost(current);
  if (!(currentCost > 0)) return undefined;
  return route.candidates
    .filter((c) => c !== current && c.strategy === "single_model" && c.models.length === 1 &&
      isSubscriptionCliProvider(c.models[0]!.provider) && permitted.includes(c.models[0]!.provider) &&
      c.cashCostBasis === "subscription_included" && c.expectedCostUsd === 0 && !c.deprioritized &&
      c.rejectionReasons.every((r) => r === "quality_unproven" || r === "measurement_unproven") &&
      bound(c) >= bound(current) && cost(c) <= currentCost * EQUIVALENT_ROUTE_MAX_COST_RATIO)
    .sort((a, b) => cost(a) - cost(b) || candidateEffortWeight(a) - candidateEffortWeight(b))[0];
}

function hasOnlyQualityRejections(candidate: RouteCandidate): boolean {
  return (
    candidate.rejectionReasons.length > 0 &&
    candidate.rejectionReasons.every(
      (reason) =>
        reason === "quality" ||
        reason === "quality_unproven" ||
        reason === "measurement_unproven" ||
        reason === "local_outcomes_below_target" ||
        reason.startsWith("price_unknown:")
    )
  );
}

function taskTypePrior(taskType: TaskType): number {
  if (TOOL_TASKS.has(taskType)) return 0.66;
  switch (taskType) {
    case "extraction_classification":
    case "completion":
      return 0.78;
    case "repo_qa":
      return 0.72;
    case "long_context_synthesis":
      return 0.64;
    case "planning":
    case "review_judging":
      return 0.68;
    default:
      return 0.72;
  }
}

function cheapFallbackSuccess(taskType: TaskType): number {
  return taskType === "extraction_classification" || taskType === "completion"
    ? 0.74
    : 0.65;
}

function declaredTaskSuccessPrior(
  model: ModelDescriptor,
  taskType: TaskType
): number | undefined {
  const value = model.metadata?.taskSuccessPrior;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const prior = (value as Record<string, unknown>)[taskType];
  return typeof prior === "number" && Number.isFinite(prior)
    ? Math.max(0.01, Math.min(0.99, prior))
    : undefined;
}

function modelParameterCountBillions(
  model: ModelDescriptor
): number | undefined {
  const metadataValue = model.metadata?.parameterCountBillions;
  if (
    typeof metadataValue === "number" &&
    Number.isFinite(metadataValue) &&
    metadataValue > 0
  ) {
    return metadataValue;
  }
  const match = model.id.match(
    /(?:^|[/:_-])(\d+(?:\.\d+)?)b(?:[/:_-]|$)/i
  );
  const parsed = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parameterCountAdjustment(
  parameterCountBillions: number,
  taskType: TaskType
): number {
  const codeTask = TOOL_TASKS.has(taskType);
  if (parameterCountBillions <= 3) return codeTask ? -0.08 : -0.03;
  if (parameterCountBillions <= 7) return codeTask ? -0.04 : -0.015;
  if (parameterCountBillions <= 14) return codeTask ? -0.015 : 0;
  if (parameterCountBillions >= 70) return 0.05;
  if (parameterCountBillions >= 30) return 0.02;
  return 0;
}

function formatPercent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}
