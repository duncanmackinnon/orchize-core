import { createHash } from "node:crypto";
import type {
  BenchmarkScoreTableEntry,
  BenchmarkScoreTableSnapshot,
  CapabilityDomainId,
  CapabilityRequirement,
  EffortClass,
  ModelCapabilityAssessment,
  ModelDescriptor,
  ReasoningEffort,
  RiskLevel,
  TaskDifficultyTier
} from "@orchize/contracts";
import {
  DEFAULT_CAPABILITY_ATLAS_DOMAINS,
  type CapabilityEvidenceService
} from "../capabilities/capability-evidence-service.js";
import { capacityScarcityMultiplier } from "../capacity/subscription-reserve.js";
import { isSubscriptionCliProvider } from "../providers/subscription-providers.js";

export interface CapabilityAssessor {
  assessModel(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment | undefined;
  expandExecutableVariants?(models: ModelDescriptor[]): ModelDescriptor[];
}

export interface FirstModelSelectionInput {
  requirements: CapabilityRequirement[];
  requiredPowerFloor: number;
  difficultyTier?: TaskDifficultyTier;
  effortClass?: EffortClass;
  riskLevel?: RiskLevel;
  executableProviderIds?: string[];
  maxBudgetUsd?: number;
}

export interface FirstModelSelectionCandidate {
  modelKey: string;
  provider: string;
  modelId: string;
  baseModelId?: string;
  displayName: string;
  reasoningEffort?: ReasoningEffort;
  weightedScore: number;
  weightedLowerBound: number;
  coverage: number;
  overallPower: number;
  effectiveCostUsd: number;
  effortComputeWeight: number;
  costToScoreRatio: number;
  scorePerDollar: number;
  overkillPenalty: number;
  selectionRankScore: number;
  adequate: boolean;
}

export interface FirstModelSelectionResult {
  requiredPowerFloor: number;
  difficultyTier: TaskDifficultyTier;
  selected?: FirstModelSelectionCandidate;
  adequateCandidates: FirstModelSelectionCandidate[];
  allCandidates: FirstModelSelectionCandidate[];
}

interface ModelTableRecord {
  model: ModelDescriptor;
  modelKey: string;
  overallPower: number;
  effortWeight: number;
  representativeCostUsd: number;
  byCategory: Map<CapabilityDomainId, BenchmarkScoreTableEntry>;
}

const TABLE_CACHE_LIMIT = 8;
const tableCache = new Map<string, BenchmarkScoreTable>();

/**
 * Fast-access O(1) lookup table indexing models' benchmark scores, confidence
 * lower bounds, overall power, and cost-to-score ratios across task categories.
 */
export class BenchmarkScoreTable {
  private readonly byCategory = new Map<
    CapabilityDomainId,
    ReadonlyArray<BenchmarkScoreTableEntry>
  >();
  private readonly byModelKey = new Map<string, ModelTableRecord>();
  readonly categories: ReadonlyArray<CapabilityDomainId>;
  readonly generatedAt: string;

  constructor(
    models: ModelDescriptor[],
    evidence?: CapabilityAssessor,
    categories: ReadonlyArray<CapabilityDomainId> = DEFAULT_CAPABILITY_ATLAS_DOMAINS,
    generatedAt: string = new Date().toISOString()
  ) {
    this.generatedAt = generatedAt;
    const expanded = evidence?.expandExecutableVariants
      ? evidence.expandExecutableVariants(models)
      : models;
    const uniqueCategories = [...new Set(categories)];
    this.categories = uniqueCategories;

    const categoryBuckets = new Map<
      CapabilityDomainId,
      BenchmarkScoreTableEntry[]
    >();
    for (const category of uniqueCategories) {
      categoryBuckets.set(category, []);
    }

    const basesWithPinnedVariants = new Set<string>();
    for (const model of expanded) {
      if (model.baseModelId && model.executionSettings?.reasoningEffort) {
        basesWithPinnedVariants.add(`${model.provider}:${model.baseModelId}`);
      }
    }

    const seenModels = new Set<string>();
    for (const model of expanded) {
      if (
        model.provider === "mock" ||
        !model.enabled ||
        !model.health.available ||
        !model.capabilities.chat ||
        !hasKnownMarginalPrice(model)
      ) {
        continue;
      }
      const modelKey = `${model.provider}:${model.id}`;
      // When explicit benchmarked reasoning-effort variants exist for a base
      // model, index those reproducible wire variants rather than an unpinned
      // base alias that pools scores across disparate effort levels.
      if (
        !model.executionSettings?.reasoningEffort &&
        basesWithPinnedVariants.has(modelKey)
      ) {
        continue;
      }
      if (seenModels.has(modelKey)) continue;
      seenModels.add(modelKey);

      const effort = model.executionSettings?.reasoningEffort;
      const effortWeight = reasoningEffortComputeWeight(
        effort,
        Boolean(model.supportedReasoningEfforts?.length)
      );
      const repCost = representativeModelCostUsd(model, effortWeight);
      const modelCategoryMap = new Map<
        CapabilityDomainId,
        BenchmarkScoreTableEntry
      >();
      let scoreSum = 0;
      let scoreCount = 0;
      const pendingEntries: Array<{
        category: CapabilityDomainId;
        benchmarkScore: number;
        confidenceLowerBound: number;
        coverage: number;
        effectiveCostUsd: number;
        costToScoreRatio: number;
        scorePerDollar: number;
        sourceIds: string[];
        benchmarkIds: string[];
      }> = [];

      for (const category of uniqueCategories) {
        const assessment = evidence?.assessModel(model, [
          {
            domain: category,
            weight: 1,
            rationale: "Benchmark score table index",
            source: "task_type"
          }
        ]);
        if (
          !assessment ||
          assessment.evidenceCount <= 0 ||
          assessment.coverage <= 0
        ) {
          continue;
        }
        const benchmarkScore = clamp01(assessment.score);
        const confidenceLowerBound = clamp01(assessment.lowerBound);
        const isSubscription = usesSubscriptionAllowance(model);
        const scarcity = isSubscription
          ? capacityScarcityMultiplier(model.metadata)
          : 1;
        const rawBenchmarkCost =
          assessment.benchmarkCostPerTaskUsd !== undefined &&
          Number.isFinite(assessment.benchmarkCostPerTaskUsd) &&
          assessment.benchmarkCostPerTaskUsd > 0
            ? assessment.benchmarkCostPerTaskUsd
            : undefined;
        const taskCost = isSubscription
          ? repCost > 0
            ? repCost
            : rawBenchmarkCost !== undefined
              ? rawBenchmarkCost * scarcity
              : repCost
          : (rawBenchmarkCost ?? repCost);
        const costBasis = effectiveCostBasis(
          taskCost,
          effortWeight,
          isSubscription ? scarcity : 1
        );
        const costToScoreRatio = round6(
          costBasis / Math.max(confidenceLowerBound, 0.01)
        );
        const scorePerDollar = round4(
          confidenceLowerBound / Math.max(costBasis, 0.00001)
        );
        scoreSum += confidenceLowerBound;
        scoreCount += 1;
        pendingEntries.push({
          category,
          benchmarkScore: round4(benchmarkScore),
          confidenceLowerBound: round4(confidenceLowerBound),
          coverage: round4(clamp01(assessment.coverage)),
          effectiveCostUsd: round6(taskCost),
          costToScoreRatio,
          scorePerDollar,
          sourceIds: [...assessment.sourceIds],
          benchmarkIds: [...assessment.benchmarkIds]
        });
      }

      const overallPower = round4(
        scoreCount > 0 ? scoreSum / scoreCount : 0
      );

      for (const item of pendingEntries) {
        const entry: BenchmarkScoreTableEntry = {
          modelKey,
          provider: model.provider,
          modelId: model.id,
          baseModelId: model.baseModelId,
          displayName: model.displayName,
          reasoningEffort: effort,
          category: item.category,
          benchmarkScore: item.benchmarkScore,
          confidenceLowerBound: item.confidenceLowerBound,
          coverage: item.coverage,
          effectiveCostUsd: item.effectiveCostUsd,
          effortComputeWeight: effortWeight,
          costToScoreRatio: item.costToScoreRatio,
          scorePerDollar: item.scorePerDollar,
          overallPower,
          sourceIds: item.sourceIds,
          benchmarkIds: item.benchmarkIds
        };
        modelCategoryMap.set(item.category, entry);
        categoryBuckets.get(item.category)?.push(entry);
      }

      this.byModelKey.set(modelKey, {
        model,
        modelKey,
        overallPower,
        effortWeight,
        representativeCostUsd: repCost,
        byCategory: modelCategoryMap
      });
    }

    for (const [category, entries] of categoryBuckets.entries()) {
      entries.sort(
        (left, right) =>
          left.costToScoreRatio - right.costToScoreRatio ||
          left.effortComputeWeight - right.effortComputeWeight ||
          right.confidenceLowerBound - left.confidenceLowerBound ||
          left.modelKey.localeCompare(right.modelKey)
      );
      this.byCategory.set(category, Object.freeze(entries));
    }
  }

  /** Memoized factory keyed by catalog + active benchmark snapshot identity. */
  static forCatalog(
    models: ModelDescriptor[],
    evidence?: CapabilityEvidenceService,
    extraCategories: CapabilityDomainId[] = []
  ): BenchmarkScoreTable {
    const categories = [
      ...new Set([...DEFAULT_CAPABILITY_ATLAS_DOMAINS, ...extraCategories])
    ].sort();
    const evidenceStamp = evidence
      ? evidence
          .snapshot()
          .sources.map((src) => `${src.id}:${src.snapshotId}:${src.contentSha256}`)
          .sort()
          .join("|")
      : "no-evidence";
    const modelStamp = models
      .map(
        (m) => JSON.stringify([m.provider, m.id, m.baseModelId, m.displayName, m.enabled, m.health.available,
          m.capabilities, m.pricing, m.executionSettings, m.supportedReasoningEfforts,
          usesSubscriptionAllowance(m), m.metadata?.freeVariant, m.metadata?.pricingStatus,
          m.metadata?.quotaPool, m.metadata?.capacityPaceStatus, m.metadata?.capacityRemainingPercent,
          m.metadata?.capacityMinRemainingPercent, m.metadata?.fiveHourRemainingPercent,
          m.metadata?.weeklyRemainingPercent])
      )
      .sort()
      .join("|");
    const key = createHash("sha256")
      .update(`${evidenceStamp}||${modelStamp}||${categories.join(",")}`)
      .digest("hex");
    const cached = tableCache.get(key);
    if (cached) return cached;
    const built = new BenchmarkScoreTable(models, evidence, categories);
    if (tableCache.size >= TABLE_CACHE_LIMIT) {
      const oldest = tableCache.keys().next().value;
      if (oldest) tableCache.delete(oldest);
    }
    tableCache.set(key, built);
    return built;
  }

  /** O(1) lookup of models ranked by cost-to-score ratio for a single category. */
  lookupCategory(
    category: CapabilityDomainId
  ): ReadonlyArray<BenchmarkScoreTableEntry> {
    return this.byCategory.get(category) ?? [];
  }

  /** O(1) lookup of a specific model's entry in a category. */
  lookupModelCategory(
    modelKey: string,
    category: CapabilityDomainId
  ): BenchmarkScoreTableEntry | undefined {
    return this.byModelKey.get(modelKey)?.byCategory.get(category);
  }

  modelOverallPower(modelKey: string): number | undefined {
    return this.byModelKey.get(modelKey)?.overallPower;
  }

  /**
   * Selects the right-sized first model from the pre-indexed score table based
   * on task capability requirements, estimated task difficulty floor, and
   * anti-overkill cost-to-score ranking.
   */
  selectFirstModel(
    input: FirstModelSelectionInput
  ): FirstModelSelectionResult {
    const difficultyTier: TaskDifficultyTier =
      input.difficultyTier ??
      difficultyTierFromFloor(
        input.requiredPowerFloor,
        input.effortClass,
        input.riskLevel
      );
    const requirements = input.requirements.filter((req) => req.weight > 0);
    const totalWeight = requirements.reduce((sum, req) => sum + req.weight, 0);
    const candidates: FirstModelSelectionCandidate[] = [];

    for (const record of this.byModelKey.values()) {
      if (
        input.executableProviderIds &&
        !input.executableProviderIds.includes(record.model.provider)
      ) {
        continue;
      }
      let weightedScore = 0;
      let weightedLower = 0;
      let coveredWeight = 0;
      let maxTaskCost = record.representativeCostUsd;

      for (const req of requirements) {
        const entry =
          record.byCategory.get(req.domain) ??
          this.assessAdHocCategory(record, req.domain);
        if (!entry) continue;
        coveredWeight += req.weight;
        weightedScore += entry.benchmarkScore * req.weight;
        weightedLower += entry.confidenceLowerBound * req.weight;
        if (entry.effectiveCostUsd > maxTaskCost) {
          maxTaskCost = entry.effectiveCostUsd;
        }
      }

      if (totalWeight <= 0 || coveredWeight <= 0) continue;
      const estimatedCash =
        usesSubscriptionAllowance(record.model) ||
        record.model.provider === "local" ||
        record.model.metadata?.local === true ||
        record.model.metadata?.freeVariant === true
          ? 0
          : record.representativeCostUsd;
      if (input.maxBudgetUsd !== undefined && estimatedCash > input.maxBudgetUsd) {
        continue;
      }

      const normalizedScore = round4(weightedScore / totalWeight);
      const normalizedLower = round4(weightedLower / totalWeight);
      const coverage = round4(coveredWeight / totalWeight);
      const adequate =
        normalizedLower >= input.requiredPowerFloor && coverage >= 0.5;
      const isSubscription = usesSubscriptionAllowance(record.model);
      const scarcity = isSubscription
        ? capacityScarcityMultiplier(record.model.metadata)
        : 1;
      const costBasis = effectiveCostBasis(
        maxTaskCost,
        record.effortWeight,
        isSubscription ? scarcity : 1
      );
      // Use right-sized effective power so excess frontier score on trivial/routine
      // tasks does not artificially deflate cost-to-score ratio.
      const effectivePowerForRatio = rightSizedEffectivePower(
        normalizedLower,
        input.requiredPowerFloor,
        difficultyTier
      );
      const costToScoreRatio = round6(
        costBasis / Math.max(effectivePowerForRatio, 0.01)
      );
      const scorePerDollar = round4(
        normalizedLower / Math.max(costBasis, 0.00001)
      );
      const overkillPenalty = computeOverkillPenalty({
        qualityLowerBound: normalizedLower,
        requiredPowerFloor: input.requiredPowerFloor,
        difficultyTier,
        reasoningEffort: record.model.executionSettings?.reasoningEffort,
        overallPower: record.overallPower
      });
      const selectionRankScore = round6(
        costToScoreRatio * (1 + overkillPenalty)
      );

      candidates.push({
        modelKey: record.modelKey,
        provider: record.model.provider,
        modelId: record.model.id,
        baseModelId: record.model.baseModelId,
        displayName: record.model.displayName,
        reasoningEffort: record.model.executionSettings?.reasoningEffort,
        weightedScore: normalizedScore,
        weightedLowerBound: normalizedLower,
        coverage,
        overallPower: record.overallPower,
        effectiveCostUsd: round6(maxTaskCost),
        effortComputeWeight: record.effortWeight,
        costToScoreRatio,
        scorePerDollar,
        overkillPenalty,
        selectionRankScore,
        adequate
      });
    }

    candidates.sort(
      (left, right) =>
        Number(right.adequate) - Number(left.adequate) ||
        left.selectionRankScore - right.selectionRankScore ||
        left.effortComputeWeight - right.effortComputeWeight ||
        left.effectiveCostUsd - right.effectiveCostUsd ||
        right.weightedLowerBound - left.weightedLowerBound
    );
    const adequateCandidates = candidates.filter((item) => item.adequate);
    return {
      requiredPowerFloor: input.requiredPowerFloor,
      difficultyTier,
      selected: adequateCandidates[0],
      adequateCandidates,
      allCandidates: candidates
    };
  }

  snapshot(filterCategory?: string): BenchmarkScoreTableSnapshot {
    const categories: Record<string, BenchmarkScoreTableEntry[]> = {};
    let categoryCount = 0;
    for (const [category, entries] of this.byCategory.entries()) {
      if (filterCategory && category !== filterCategory) continue;
      if (!entries.length) continue;
      categories[category] = [...entries];
      categoryCount += 1;
    }
    return {
      version: 1,
      generatedAt: this.generatedAt,
      modelCount: this.byModelKey.size,
      categoryCount,
      categories
    };
  }

  private assessAdHocCategory(
    _record: ModelTableRecord,
    _domain: CapabilityDomainId
  ): BenchmarkScoreTableEntry | undefined {
    return undefined;
  }
}

export function reasoningEffortComputeWeight(
  effort?: ReasoningEffort,
  hasSelectableReasoningEfforts = false
): number {
  switch (effort) {
    case "none":
      return 0.85;
    case "minimal":
      return 0.92;
    case "low":
      return 1.0;
    case undefined:
      // Unpinned multi-effort reasoning models default to provider medium/high
      // reasoning token burn on the wire; non-reasoning models stay near 1.0.
      return hasSelectableReasoningEfforts ? 1.55 : 1.05;
    case "medium":
      return 1.35;
    case "high":
      return 1.85;
    case "xhigh":
      return 2.45;
    case "ultra":
      return 2.8;
    case "max":
      return 3.1;
  }
}

/**
 * Penalizes over-provisioned frontier / high-reasoning-effort routes on trivial
 * and routine tasks once a route already clears the required adequacy floor
 * with comfortable margin. Demanding and frontier tasks incur zero penalty.
 */
export function computeOverkillPenalty(input: {
  qualityLowerBound: number;
  requiredPowerFloor: number;
  difficultyTier: TaskDifficultyTier;
  reasoningEffort?: ReasoningEffort;
  overallPower?: number;
}): number {
  if (
    input.difficultyTier === "demanding" ||
    input.difficultyTier === "frontier"
  ) {
    return 0;
  }
  let penalty = 0;
  const effort = input.reasoningEffort;
  if (input.difficultyTier === "trivial") {
    if (effort === "max") penalty += 1.2;
    else if (effort === "ultra") penalty += 1.05;
    else if (effort === "xhigh") penalty += 0.9;
    else if (effort === "high") penalty += 0.55;
    else if (effort === "medium") penalty += 0.2;
  } else if (input.difficultyTier === "routine") {
    if (effort === "max") penalty += 0.75;
    else if (effort === "ultra") penalty += 0.65;
    else if (effort === "xhigh") penalty += 0.5;
    else if (effort === "high") penalty += 0.22;
  }

  const headroomMargin = input.difficultyTier === "trivial" ? 0.18 : 0.2;
  const excessPower = Math.max(
    0,
    input.qualityLowerBound - (input.requiredPowerFloor + headroomMargin)
  );
  if (excessPower > 0) {
    penalty +=
      excessPower * (input.difficultyTier === "trivial" ? 1.15 : 0.55);
  }
  if (
    input.difficultyTier === "trivial" &&
    (input.overallPower ?? 0) >= 0.88 &&
    input.requiredPowerFloor <= 0.62
  ) {
    penalty += 0.25;
  }
  return round4(penalty);
}

export function rightSizedEffectivePower(
  qualityLowerBound: number,
  requiredPowerFloor: number,
  difficultyTier: TaskDifficultyTier
): number {
  if (
    difficultyTier === "demanding" ||
    difficultyTier === "frontier"
  ) {
    return qualityLowerBound;
  }
  const usefulCeiling = Math.min(
    0.99,
    requiredPowerFloor + (difficultyTier === "trivial" ? 0.16 : 0.2)
  );
  if (qualityLowerBound <= usefulCeiling) return qualityLowerBound;
  // Diminishing returns above the adequacy ceiling prevent expensive frontier
  // models from winning cost/score ties solely via unneeded extra benchmark headroom.
  return usefulCeiling + (qualityLowerBound - usefulCeiling) * 0.15;
}

export function difficultyTierFromFloor(
  requiredPowerFloor: number,
  effortClass?: EffortClass,
  riskLevel?: RiskLevel
): TaskDifficultyTier {
  if (
    effortClass === "saga" ||
    riskLevel === "critical" ||
    requiredPowerFloor >= 0.78
  ) {
    return "frontier";
  }
  if (
    effortClass === "large" ||
    riskLevel === "high" ||
    requiredPowerFloor >= 0.72
  ) {
    return "demanding";
  }
  if (
    effortClass === "trivial" &&
    (!riskLevel || riskLevel === "low") &&
    requiredPowerFloor <= 0.62
  ) {
    return "trivial";
  }
  return "routine";
}

export function effectiveCostBasis(
  costUsd: number,
  effortWeight: number,
  scarcityMultiplier = 1
): number {
  if (Number.isFinite(costUsd) && costUsd > 0) {
    return costUsd;
  }
  // Subscription-included ($0 marginal) and local routes still consume window
  // capacity and latency proportional to reasoning effort and remaining quota.
  const multiplier =
    Number.isFinite(scarcityMultiplier) && scarcityMultiplier > 0
      ? scarcityMultiplier
      : 1;
  return 0.001 * effortWeight * multiplier;
}

export function usesSubscriptionAllowance(model: ModelDescriptor): boolean {
  return isSubscriptionCliProvider(model.provider) &&
    model.metadata?.billingMode === "subscription" &&
    model.metadata.pricingSemantics === "capacity_opportunity_cost";
}

export function hasKnownMarginalPrice(model: ModelDescriptor): boolean {
  if (model.metadata?.pricingStatus === "unknown") return false;
  if (model.provider === "local" || model.provider === "mock" || isSubscriptionCliProvider(model.provider)) return true;
  if (model.metadata?.freeVariant === true) return true;
  return (
    Number.isFinite(model.pricing.inputPerMillionUsd) &&
    Number.isFinite(model.pricing.outputPerMillionUsd) &&
    model.pricing.inputPerMillionUsd > 0 &&
    model.pricing.outputPerMillionUsd > 0
  );
}

function representativeModelCostUsd(
  model: ModelDescriptor,
  effortWeight: number
): number {
  const outputTokens = Math.round(2_000 * Math.max(1, effortWeight * 0.9));
  const priced =
    (8_000 / 1_000_000) * model.pricing.inputPerMillionUsd +
    (outputTokens / 1_000_000) * model.pricing.outputPerMillionUsd;
  if (priced > 0) {
    if (
      usesSubscriptionAllowance(model) &&
      model.metadata?.routingOpportunityPricePerMillionUsd === undefined
    ) {
      return priced * capacityScarcityMultiplier(model.metadata);
    }
    return priced;
  }
  return 0;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
