import type {
  CapabilityBenchmarkObservation,
  CapabilityAtlasEvidenceStatus,
  CapabilityAtlasModel,
  CapabilityAtlasSnapshot,
  CapabilityDomainCoverage,
  CapabilityDomainId,
  CapabilityEvidenceBundle,
  CapabilityEvidenceReference,
  CapabilityEvidenceSnapshot,
  CapabilityEvidenceSource,
  CapabilityRequirement,
  CoreCapabilityDomain,
  ModelCapabilityAssessment,
  ModelDescriptor,
  ModelIdentityMatch,
  ReasoningEffort
} from "@orchize/contracts";
import { CORE_CAPABILITY_DOMAINS } from "@orchize/contracts";
import { evaluateCapabilityRoutingAdmission } from "./capability-bundle.js";
import { isSubscriptionCliProvider } from "../providers/subscription-providers.js";

export interface CapabilityEvidenceStore {
  saveCapabilityEvidenceSnapshot(
    source: CapabilityEvidenceSource,
    observations: CapabilityBenchmarkObservation[]
  ): Promise<void>;
  listCapabilityEvidenceSources(): CapabilityEvidenceSource[];
  listCapabilityBenchmarkObservations(
    options?: { activeOnly?: boolean; limit?: number }
  ): CapabilityBenchmarkObservation[];
}

export interface CapabilitySourceAdapter {
  readonly id: string;
  refresh(signal?: AbortSignal): Promise<{
    source: CapabilityEvidenceSource;
    observations: CapabilityBenchmarkObservation[];
  }>;
}

interface WeightedEvidence {
  observation: CapabilityBenchmarkObservation;
  domain: CapabilityDomainId;
  capabilityScore: number;
  benchmarkStanding?: BenchmarkRelativeStanding;
  confidence: number;
  match: ModelIdentityMatch;
  evidenceQuality: NonNullable<
    CapabilityEvidenceReference["evidenceQuality"]
  >;
  weight: number;
  source: CapabilityEvidenceSource;
}

interface BenchmarkRelativeStanding {
  capabilityScore: number;
  percentile: number;
  leaderRelativeScore: number;
  leaderScore: number;
  cohortSize: number;
  rank: number;
}

const STRATEGIC_REALMS: CapabilityDomainId[] = [
  "ui_implementation",
  "ui:mobile",
  "mobile_development",
  "software_engineering",
  "medicine",
  "medicine:clinical_tool_use",
  "medicine:multimodal",
  "biology",
  "biology:single_cell_analysis",
  "physics",
  "finance",
  "business",
  "business:workflow_automation",
  "finance:workflow_automation",
  "data_agent",
  "database_work",
  "enterprise_workflows",
  "customer_service",
  "computer_use",
  "spreadsheet_work",
  "long_context",
  "tool_use",
  "scientific_coding",
  "scientific_reproduction"
];

export const DEFAULT_CAPABILITY_ATLAS_DOMAINS: CapabilityDomainId[] = [
  "software_engineering",
  "code_editing",
  "debugging",
  "test_repair",
  "tool_use",
  "terminal_agent",
  "mcp_tool_use",
  "computer_use",
  "ui_implementation",
  "ui:mobile",
  "mobile_development",
  "enterprise_workflows",
  "data_agent",
  "database_work",
  "spreadsheet_work",
  "business",
  "business:workflow_automation",
  "business:finance",
  "business:hr",
  "business:marketing",
  "business:operations",
  "business:sales",
  "business:support",
  "finance",
  "finance:workflow_automation",
  "policy_adherence",
  "saas:gmail",
  "saas:google-sheets",
  "saas:slack",
  "saas:salesforce",
  "saas:quickbooks",
  "medicine",
  "medicine:clinical_reasoning",
  "medicine:clinical_tool_use",
  "medicine:clinical_tool_selection",
  "medicine:clinical_tool_protocol",
  "medicine:clinical_faithfulness",
  "medicine:multimodal",
  "biology",
  "biology:bioinformatics",
  "biology:single_cell_analysis",
  "biology:cell_typing",
  "biology:differential_expression",
  "physics",
  "long_context",
  "research",
  "scientific_coding",
  "scientific_reproduction"
];

export class CapabilityEvidenceService {
  private sources = new Map<string, CapabilityEvidenceSource>();
  private observations: CapabilityBenchmarkObservation[] = [];
  private observationsByIdentity = new Map<
    string,
    CapabilityBenchmarkObservation[]
  >();
  private reasoningVariantsByIdentity = new Map<
    string,
    Array<{ effort: ReasoningEffort; ids: string[] }>
  >();
  private matchingEvidenceCache = new Map<string, WeightedEvidence[]>();
  private assessmentCache = new Map<
    string,
    ModelCapabilityAssessment | null
  >();
  private benchmarkStandings = new Map<
    string,
    BenchmarkRelativeStanding
  >();

  constructor(private readonly store: CapabilityEvidenceStore) {
    this.reload();
  }

  async importBundle(bundle: CapabilityEvidenceBundle): Promise<void> {
    if (bundle.schemaVersion !== 1) {
      throw new Error(
        `Unsupported capability evidence bundle version: ${String(
          (bundle as { schemaVersion?: unknown }).schemaVersion
        )}`
      );
    }
    for (const source of bundle.sources) {
      const current = this.sources.get(source.id);
      if (
        current?.snapshotId === source.snapshotId &&
        current.contentSha256 === source.contentSha256
      ) {
        continue;
      }
      const observations = bundle.observations.filter(
        (observation) =>
          observation.sourceId === source.id &&
          observation.snapshotId === source.snapshotId
      );
      await this.store.saveCapabilityEvidenceSnapshot(source, observations);
    }
    this.reload();
  }

  async refresh(
    adapters: CapabilitySourceAdapter[],
    signal?: AbortSignal
  ): Promise<CapabilityEvidenceSnapshot> {
    const failures: string[] = [];
    for (const adapter of adapters) {
      if (signal?.aborted) throw signal.reason;
      try {
        const refreshed = await adapter.refresh(signal);
        await this.store.saveCapabilityEvidenceSnapshot(
          refreshed.source,
          refreshed.observations
        );
      } catch (error) {
        failures.push(
          `${adapter.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    this.reload();
    const snapshot = this.snapshot();
    return failures.length
      ? {
          ...snapshot,
          warnings: [...snapshot.warnings, ...failures]
        }
      : snapshot;
  }

  assessModel(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment | undefined {
    const cacheKey = `${model.provider}:${model.id}:${model.displayName}|${requirements
      .map(
        (requirement) =>
          `${requirement.domain}:${positiveWeight(requirement.weight)}:${
            requirement.minimumScore ?? ""
          }`
      )
      .sort()
      .join("|")}`;
    if (this.assessmentCache.has(cacheKey)) {
      return this.assessmentCache.get(cacheKey) ?? undefined;
    }
    const assessment = this.assessModelUncached(model, requirements);
    this.assessmentCache.set(cacheKey, assessment ?? null);
    return assessment;
  }

  private assessModelUncached(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment | undefined {
    if (!requirements.length) return undefined;
    const totalRequirementWeight = requirements.reduce(
      (sum, requirement) => sum + positiveWeight(requirement.weight),
      0
    );
    if (totalRequirementWeight <= 0) return undefined;

    const evidence = this.matchingEvidence(model, requirements);
    if (!evidence.length) {
      return this.sources.size > 0 && requiresRealmEvidence(requirements)
        ? uncoveredAssessment(model, requirements)
        : undefined;
    }

    const byDomain = new Map<CapabilityDomainId, WeightedEvidence[]>();
    for (const item of evidence) {
      const rows = byDomain.get(item.domain) ?? [];
      rows.push(item);
      byDomain.set(item.domain, rows);
    }

    let coveredWeight = 0;
    let weightedCapabilityScore = 0;
    let weightedRawScore = 0;
    let weightedConfidence = 0;
    let directCoveredWeight = 0;
    let functionalCoveredWeight = 0;
    let directFunctionalCoveredWeight = 0;
    let stateOfArtCoveredWeight = 0;
    let functionalStateOfArtCoveredWeight = 0;
    let directFunctionalStateOfArtCoveredWeight = 0;
    const coveredDomains: CapabilityDomainId[] = [];
    const missingDomains: CapabilityDomainId[] = [];
    const selectedEvidence: WeightedEvidence[] = [];

    for (const requirement of requirements) {
      const domainRows = deduplicateBenchmarkEvidence(
        byDomain.get(requirement.domain) ?? []
      );
      if (!domainRows.length) {
        missingDomains.push(requirement.domain);
        continue;
      }
      const requirementWeight = positiveWeight(requirement.weight);
      const rowWeight = domainRows.reduce((sum, row) => sum + row.weight, 0);
      const domainScore =
        domainRows.reduce(
          (sum, row) => sum + row.capabilityScore * row.weight,
          0
        ) / Math.max(rowWeight, 0.0001);
      const domainRawScore =
        domainRows.reduce(
          (sum, row) =>
            sum + observationCapabilityScore(row.observation) * row.weight,
          0
        ) / Math.max(rowWeight, 0.0001);
      const domainConfidence =
        domainRows.reduce(
          (sum, row) => sum + row.confidence * row.weight,
          0
        ) / Math.max(rowWeight, 0.0001);
      coveredWeight += requirementWeight;
      weightedCapabilityScore += domainScore * requirementWeight;
      weightedRawScore += domainRawScore * requirementWeight;
      weightedConfidence += domainConfidence * requirementWeight;
      if (domainRows.some((row) => isDirectEvidence(row.observation))) {
        directCoveredWeight += requirementWeight;
      }
      if (domainRows.some((row) => isFunctionalEvidence(row.observation))) {
        functionalCoveredWeight += requirementWeight;
      }
      if (
        domainRows.some(
          (row) =>
            isDirectEvidence(row.observation) &&
            isFunctionalEvidence(row.observation)
        )
      ) {
        directFunctionalCoveredWeight += requirementWeight;
      }
      if (domainRows.some((row) => isStateOfArtEvidence(row.observation))) {
        stateOfArtCoveredWeight += requirementWeight;
      }
      if (
        domainRows.some(
          (row) =>
            isFunctionalEvidence(row.observation) &&
            isStateOfArtEvidence(row.observation)
        )
      ) {
        functionalStateOfArtCoveredWeight += requirementWeight;
      }
      if (
        domainRows.some(
          (row) =>
            isDirectEvidence(row.observation) &&
            isFunctionalEvidence(row.observation) &&
            isStateOfArtEvidence(row.observation)
        )
      ) {
        directFunctionalStateOfArtCoveredWeight += requirementWeight;
      }
      coveredDomains.push(requirement.domain);
      selectedEvidence.push(...domainRows);
    }

    if (coveredWeight <= 0) {
      return requiresRealmEvidence(requirements)
        ? uncoveredAssessment(model, requirements)
        : undefined;
    }
    const coverage = clamp01(coveredWeight / totalRequirementWeight);
    const directCoverage = clamp01(
      directCoveredWeight / totalRequirementWeight
    );
    const functionalCoverage = clamp01(
      functionalCoveredWeight / totalRequirementWeight
    );
    const directFunctionalCoverage = clamp01(
      directFunctionalCoveredWeight / totalRequirementWeight
    );
    const stateOfArtCoverage = clamp01(
      stateOfArtCoveredWeight / totalRequirementWeight
    );
    const functionalStateOfArtCoverage = clamp01(
      functionalStateOfArtCoveredWeight / totalRequirementWeight
    );
    const directFunctionalStateOfArtCoverage = clamp01(
      directFunctionalStateOfArtCoveredWeight / totalRequirementWeight
    );
    const rawBenchmarkScore = clamp01(weightedRawScore / coveredWeight);
    const benchmarkRelativeScore = clamp01(
      weightedCapabilityScore / coveredWeight
    );
    const sourceDiversity = new Set(
      selectedEvidence.map((item) => item.source.id)
    ).size;
    const benchmarkDiversity = new Set(
      selectedEvidence.map((item) => item.observation.benchmarkId)
    ).size;
    const benchmarksBySource = new Map<string, Set<string>>();
    for (const item of selectedEvidence) {
      const sourceBenchmarks =
        benchmarksBySource.get(item.source.id) ?? new Set<string>();
      sourceBenchmarks.add(item.observation.benchmarkId);
      benchmarksBySource.set(item.source.id, sourceBenchmarks);
    }
    const effectiveBenchmarkDiversity = [...benchmarksBySource.values()].reduce(
      (sum, benchmarks) => sum + Math.min(2, benchmarks.size),
      0
    );
    const diversityBoost = Math.min(
      0.08,
      Math.max(0, sourceDiversity - 1) * 0.03 +
        Math.max(0, effectiveBenchmarkDiversity - sourceDiversity) * 0.005
    );
    const confidence = clamp01(
      (weightedConfidence / coveredWeight) * (0.65 + coverage * 0.35) +
        diversityBoost
    );
    // Missing evidence is a real uncertainty, not a neutral score. This
    // shrinkage prevents a high score in one realm from masquerading as broad
    // competence on a composite task.
    const coverageShrinkage = 0.72 + 0.28 * coverage;
    const rawScore = clamp01(rawBenchmarkScore * coverageShrinkage);
    const score = clamp01(benchmarkRelativeScore * coverageShrinkage);
    const uncertainty =
      0.05 +
      (1 - confidence) * 0.2 +
      (1 - coverage) * 0.18;
    const lowerBound = clamp01(score - uncertainty);
    const references = selectedEvidence
      .sort(
        (left, right) =>
          right.weight - left.weight ||
          right.confidence - left.confidence ||
          right.capabilityScore - left.capabilityScore
      )
      .slice(0, 12)
      .map(toReference);
    // The compact evidence array is only a display sample. Provenance
    // summaries must cover every observation that contributed to the score,
    // otherwise one prolific source can hide independent corroboration.
    const sourceIds = [
      ...new Set(selectedEvidence.map((item) => item.source.id))
    ];
    const benchmarkIds = [
      ...new Set(
        selectedEvidence.map((item) => item.observation.benchmarkId)
      )
    ];
    const economicsObservations = [
      ...new Map(
        selectedEvidence.map((item) => [
          item.observation.id,
          item.observation
        ])
      ).values()
    ];
    const benchmarkCosts = economicsObservations
      .map(observationCostPerTaskUsd)
      .filter((value): value is number => value !== undefined);
    const benchmarkTokens = economicsObservations
      .map((observation) =>
        finiteConfigNumber(observation, "tokensPerTask")
      )
      .filter((value): value is number => value !== undefined);
    const benchmarkCacheRates = economicsObservations
      .map((observation) =>
        finiteConfigNumber(observation, "cachedTokenPercent")
      )
      .filter((value): value is number => value !== undefined);
    const benchmarkCostPerTaskUsd = median(benchmarkCosts);
    const benchmarkTokensPerTask = median(benchmarkTokens);
    const benchmarkCachedTokenPercent = median(benchmarkCacheRates);

    return {
      modelId: model.id,
      provider: model.provider,
      score,
      rawScore,
      lowerBound,
      confidence,
      coverage,
      directCoverage,
      functionalCoverage,
      directFunctionalCoverage,
      stateOfArtCoverage,
      functionalStateOfArtCoverage,
      directFunctionalStateOfArtCoverage,
      independentSourceCount: sourceDiversity,
      benchmarkCostPerTaskUsd,
      benchmarkCostEvidenceCount: benchmarkCosts.length,
      benchmarkTokensPerTask,
      benchmarkCachedTokenPercent,
      evidenceCount: selectedEvidence.length,
      coveredDomains,
      missingDomains,
      sourceIds,
      benchmarkIds,
      evidence: references,
      scoringMethod: "benchmark_relative_v1",
      rationale: assessmentRationale({
        score,
        rawScore,
        lowerBound,
        confidence,
        coverage,
        directCoverage,
        functionalCoverage,
        directFunctionalCoverage,
        stateOfArtCoverage,
        functionalStateOfArtCoverage,
        directFunctionalStateOfArtCoverage,
        coveredDomains,
        missingDomains,
        sourceDiversity,
        benchmarkDiversity,
        benchmarkCostPerTaskUsd
      })
    };
  }

  compareModels(
    models: ModelDescriptor[],
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment[] {
    return models
      .map((model) => this.assessModel(model, requirements))
      .filter(
        (assessment): assessment is ModelCapabilityAssessment =>
          assessment !== undefined
      )
      .sort(
        (left, right) =>
          right.lowerBound - left.lowerBound ||
          right.score - left.score ||
          right.confidence - left.confidence
      );
  }

  /**
   * Materialize only benchmarked route variants that the concrete
   * provider/model descriptor says it can reproduce. Unknown settings remain
   * evidence-only and can never become executable through name similarity.
   */
  expandExecutableVariants(models: ModelDescriptor[]): ModelDescriptor[] {
    const expanded = new Map(
      models.map((model) => [`${model.provider}:${model.id}`, model])
    );
    if (this.reasoningVariantsByIdentity.size === 0) {
      return [...expanded.values()];
    }
    const evidenceByVariant = new Map<
      string,
      { model: ModelDescriptor; effort: ReasoningEffort; ids: Set<string> }
    >();
    for (const model of models) {
      if (
        model.baseModelId ||
        model.executionSettings ||
        !model.supportedReasoningEfforts?.length
      ) {
        continue;
      }
      const allowedEfforts = new Set(model.supportedReasoningEfforts);
      for (const identityKey of identityIndexKeysForModel(model)) {
        const variants = this.reasoningVariantsByIdentity.get(identityKey);
        if (!variants) continue;
        for (const variant of variants) {
          if (!allowedEfforts.has(variant.effort)) continue;
          const variantId = `${model.id}:reasoning-${variant.effort}`;
          const key = `${model.provider}:${variantId}`;
          let current = evidenceByVariant.get(key);
          if (!current) {
            current = {
              model,
              effort: variant.effort,
              ids: new Set<string>()
            };
            evidenceByVariant.set(key, current);
          }
          for (const id of variant.ids) current.ids.add(id);
        }
      }
    }
    for (const [key, variant] of evidenceByVariant) {
      const id = `${variant.model.id}:reasoning-${variant.effort}`;
      expanded.set(key, {
        ...variant.model,
        id,
        baseModelId: variant.model.id,
        displayName: `${variant.model.displayName} · ${variant.effort} effort`,
        executionSettings: { reasoningEffort: variant.effort },
        metadata: {
          ...(variant.model.metadata ?? {}),
          benchmarkVariant: true,
          benchmarkVariantObservationIds: [...variant.ids]
        }
      });
    }
    return [...expanded.values()];
  }

  modelAtlas(
    models: ModelDescriptor[],
    domains: CapabilityDomainId[] = DEFAULT_CAPABILITY_ATLAS_DOMAINS
  ): CapabilityAtlasSnapshot {
    const uniqueDomains = [...new Set(domains)].slice(0, 40);
    const uniqueModels = [
      ...new Map(
        this.expandExecutableVariants(models).map((model) => [
          `${model.provider}:${model.id}`,
          model
        ])
      ).values()
    ];
    const atlasModels: CapabilityAtlasModel[] = uniqueModels.map((model) => {
      const realms = uniqueDomains.map((domain) => {
        const assessment = this.assessModel(model, [
          {
            domain,
            weight: 1,
            rationale: "Capability atlas comparison",
            source: "user"
          }
        ])!;
        return {
          domain,
          status: atlasEvidenceStatus(assessment),
          score: assessment.score,
          lowerBound: assessment.lowerBound,
          confidence: assessment.confidence,
          coverage: assessment.coverage,
          directCoverage: assessment.directCoverage ?? 0,
          functionalCoverage: assessment.functionalCoverage ?? 0,
          directFunctionalCoverage:
            assessment.directFunctionalCoverage ?? 0,
          stateOfArtCoverage: assessment.stateOfArtCoverage ?? 0,
          functionalStateOfArtCoverage:
            assessment.functionalStateOfArtCoverage ?? 0,
          directFunctionalStateOfArtCoverage:
            assessment.directFunctionalStateOfArtCoverage ?? 0,
          evidenceCount: assessment.evidenceCount,
          sourceCount:
            assessment.independentSourceCount ?? assessment.sourceIds.length,
          sourceIds: assessment.sourceIds,
          benchmarkIds: assessment.benchmarkIds,
          strongestEvidenceQuality: strongestEvidenceQuality(
            assessment.evidence
          ),
          benchmarkCostPerTaskUsd: assessment.benchmarkCostPerTaskUsd,
          benchmarkTokensPerTask: assessment.benchmarkTokensPerTask,
          benchmarkCachedTokenPercent:
            assessment.benchmarkCachedTokenPercent,
          latestEvaluationDate: latestEvaluationDate(assessment.evidence),
          qualificationNotes: atlasQualificationNotes(assessment),
          evidence: assessment.evidence.slice(0, 4)
        };
      });
      const measured = realms.filter((realm) => realm.evidenceCount > 0);
      const functional = realms.filter(
        (realm) => realm.status === "measured_functional"
      );
      const stateOfArt = realms.filter(
        (realm) => realm.stateOfArtCoverage > 0
      );
      return {
        modelId: model.id,
        baseModelId: model.baseModelId,
        provider: model.provider,
        displayName: model.displayName,
        executionSettings: model.executionSettings,
        supportedReasoningEfforts: model.supportedReasoningEfforts,
        benchmarkVariant: model.metadata?.benchmarkVariant === true,
        enabled: model.enabled,
        available: model.health.available,
        inputPerMillionUsd: model.pricing.inputPerMillionUsd,
        outputPerMillionUsd: model.pricing.outputPerMillionUsd,
        pricingKnown: atlasPricingKnown(model),
        measuredRealmCount: measured.length,
        functionalRealmCount: functional.length,
        stateOfArtRealmCount: stateOfArt.length,
        averageLowerBound: measured.length
          ? measured.reduce((sum, realm) => sum + realm.lowerBound, 0) /
            measured.length
          : 0,
        realms
      };
    });
    atlasModels.sort(
      (left, right) =>
        right.functionalRealmCount - left.functionalRealmCount ||
        right.stateOfArtRealmCount - left.stateOfArtRealmCount ||
        right.measuredRealmCount - left.measuredRealmCount ||
        right.averageLowerBound - left.averageLowerBound ||
        left.displayName.localeCompare(right.displayName)
    );
    const realmSummaries = uniqueDomains.map((domain) => {
      const rows = atlasModels.map((model) => ({
        model,
        realm: model.realms.find((realm) => realm.domain === domain)!
      }));
      const measured = rows.filter(({ realm }) => realm.evidenceCount > 0);
      const directFunctional = measured.filter(
        ({ realm }) => realm.directFunctionalCoverage > 0
      );
      const directFunctionalStateOfArt = measured.filter(
        ({ realm }) => realm.directFunctionalStateOfArtCoverage > 0
      );
      return {
        domain,
        selectableModelCount: rows.length,
        measuredModelCount: measured.length,
        directFunctionalModelCount: directFunctional.length,
        stateOfArtModelCount: measured.filter(
          ({ realm }) => realm.stateOfArtCoverage > 0
        ).length,
        directFunctionalStateOfArtModelCount:
          directFunctionalStateOfArt.length,
        independentlyCorroboratedModelCount: measured.filter(
          ({ realm }) => realm.sourceCount >= 2
        ).length,
        pricedMeasuredModelCount: measured.filter(
          ({ model }) => model.pricingKnown
        ).length,
        exactConfigurationModelCount: measured.filter(
          ({ model }) => model.benchmarkVariant === true
        ).length,
        benchmarkTaskCostModelCount: measured.filter(
          ({ realm }) => realm.benchmarkCostPerTaskUsd !== undefined
        ).length,
        bestLowerBound: measured.length
          ? Math.max(...measured.map(({ realm }) => realm.lowerBound))
          : 0,
        evidenceState:
          measured.length === 0
            ? ("missing" as const)
            : directFunctionalStateOfArt.length > 0
              ? ("direct_current" as const)
              : ("partial" as const)
      };
    });
    const warnings: string[] = [];
    for (const summary of realmSummaries) {
      if (summary.measuredModelCount === 0) {
        warnings.push(
          `No compared selectable model has route-eligible evidence for ${summary.domain}.`
        );
      } else if (summary.directFunctionalModelCount === 0) {
        warnings.push(
          `${summary.domain} has measured models, but none has a single realm-direct functional observation in this comparison set.`
        );
      } else if (summary.directFunctionalStateOfArtModelCount === 0) {
        warnings.push(
          `${summary.domain} has direct functional evidence, but none is from a current state-of-the-art cohort.`
        );
      }
    }
    return {
      generatedAt: new Date().toISOString(),
      domains: uniqueDomains,
      modelCount: atlasModels.length,
      models: atlasModels,
      realmSummaries,
      warnings
    };
  }

  modelsWithRouteEligibleEvidence(
    models: ModelDescriptor[]
  ): ModelDescriptor[] {
    return models.filter((model) =>
      identityIndexKeysForModel(model).some((key) =>
        this.observationsByIdentity.has(key)
      )
    );
  }

  listSources(): CapabilityEvidenceSource[] {
    return [...this.sources.values()].sort((left, right) =>
      left.name.localeCompare(right.name)
    );
  }

  listObservations(options?: {
    model?: string;
    domain?: CapabilityDomainId;
    sourceId?: string;
    routingEligibleOnly?: boolean;
    limit?: number;
  }): CapabilityBenchmarkObservation[] {
    const modelQuery = options?.model
      ? normalizedAlias(options.model)
      : undefined;
    return this.observations
      .filter(
        (observation) =>
          (!options?.sourceId || observation.sourceId === options.sourceId) &&
          (!options?.domain || observation.domains.includes(options.domain)) &&
          (!options?.routingEligibleOnly || observation.routingEligible) &&
          (!modelQuery ||
            observation.modelAliases.some(
              (alias) => normalizedAlias(alias) === modelQuery
            ) ||
            normalizedAlias(observation.modelId ?? "") === modelQuery)
      )
      .slice(0, Math.max(1, Math.min(options?.limit ?? 500, 5_000)));
  }

  snapshot(): CapabilityEvidenceSnapshot {
    const sources = this.listSources();
    const domains = new Map<
      CapabilityDomainId,
      {
        models: Set<string>;
        routeEligibleModels: Set<string>;
        sources: Set<string>;
        routeEligibleSources: Set<string>;
        benchmarks: Set<string>;
        routeEligibleBenchmarks: Set<string>;
        count: number;
        routeEligible: number;
        direct: number;
        latest?: string;
      }
    >();
    for (const observation of this.observations) {
      for (const domain of observation.domains) {
        const current = domains.get(domain) ?? {
          models: new Set<string>(),
          routeEligibleModels: new Set<string>(),
          sources: new Set<string>(),
          routeEligibleSources: new Set<string>(),
          benchmarks: new Set<string>(),
          routeEligibleBenchmarks: new Set<string>(),
          count: 0,
          routeEligible: 0,
          direct: 0
        };
        if (observation.modelId) current.models.add(observation.modelId);
        current.sources.add(observation.sourceId);
        current.benchmarks.add(observation.benchmarkId);
        current.count += 1;
        if (observation.routingEligible) {
          current.routeEligible += 1;
          current.routeEligibleSources.add(observation.sourceId);
          current.routeEligibleBenchmarks.add(observation.benchmarkId);
          if (observation.modelId) {
            current.routeEligibleModels.add(observation.modelId);
          }
          if (observation.methodology?.realmSpecificity === "direct") {
            current.direct += 1;
          }
        }
        if (
          observation.evaluationDate &&
          (!current.latest ||
            observation.evaluationDate.localeCompare(current.latest) > 0)
        ) {
          current.latest = observation.evaluationDate;
        }
        domains.set(domain, current);
      }
    }
    const domainCoverage: CapabilityDomainCoverage[] = [...domains.entries()]
      .map(([domain, value]) => ({
        domain,
        modelCount: value.models.size,
        routeEligibleModelCount: value.routeEligibleModels.size,
        observationCount: value.count,
        routeEligibleObservationCount: value.routeEligible,
        sourceCount: value.sources.size,
        benchmarkCount: value.benchmarks.size,
        routeEligibleSourceCount: value.routeEligibleSources.size,
        routeEligibleBenchmarkCount: value.routeEligibleBenchmarks.size,
        directObservationCount: value.direct,
        evidenceStrength: evidenceStrength(value),
        latestEvaluationDate: value.latest
      }))
      .sort(
        (left, right) =>
          right.routeEligibleObservationCount -
            left.routeEligibleObservationCount ||
          left.domain.localeCompare(right.domain)
      );
    const covered = new Set(
      domainCoverage
        .filter((item) => item.routeEligibleObservationCount > 0)
        .map((item) => item.domain)
    );
    const uncoveredCoreDomains = CORE_CAPABILITY_DOMAINS.filter(
      (domain: CoreCapabilityDomain) => !covered.has(domain)
    );
    const warnings: string[] = [];
    if (!sources.length) {
      warnings.push(
        "No third-party capability evidence is installed; routing is using local outcomes and catalog heuristics."
      );
    }
    if (uncoveredCoreDomains.length) {
      warnings.push(
        `No route-eligible third-party evidence covers: ${uncoveredCoreDomains.join(
          ", "
        )}.`
      );
    }
    const coverageByDomain = new Map(
      domainCoverage.map((coverage) => [coverage.domain, coverage])
    );
    for (const domain of STRATEGIC_REALMS) {
      const coverage = coverageByDomain.get(domain);
      if (!coverage || coverage.evidenceStrength === "missing") {
        warnings.push(
          `No third-party benchmark evidence covers the strategic realm ${domain}.`
        );
      } else if (coverage.evidenceStrength === "historical_only") {
        warnings.push(
          `Only historical or otherwise non-route-eligible evidence covers ${domain}; automatic routing must treat it as unknown until a current model is measured.`
        );
      } else if (coverage.evidenceStrength === "weak") {
        warnings.push(
          `${domain} evidence is weak (${coverage.routeEligibleSourceCount ?? 0} route-eligible source(s), ${coverage.routeEligibleBenchmarkCount ?? 0} benchmark(s)); do not treat raw observation volume as independent corroboration.`
        );
      }
    }
    const modelIds = new Set(
      this.observations
        .map((observation) => observation.modelId)
        .filter((modelId): modelId is string => Boolean(modelId))
    );
    return {
      generatedAt: new Date().toISOString(),
      sourceCount: sources.length,
      activeSnapshotCount: new Set(
        sources.map((source) => source.snapshotId)
      ).size,
      observationCount: this.observations.length,
      routeEligibleObservationCount: this.observations.filter(
        (observation) => observation.routingEligible
      ).length,
      modelCount: modelIds.size,
      sources,
      domainCoverage,
      uncoveredCoreDomains,
      warnings
    };
  }

  private reload(): void {
    this.sources = new Map(
      this.store
        .listCapabilityEvidenceSources()
        .map((source) => [source.id, source])
    );
    this.observations =
      this.store.listCapabilityBenchmarkObservations({
        activeOnly: true,
        limit: 100_000
      });
    this.assessmentCache.clear();
    this.matchingEvidenceCache.clear();
    this.observationsByIdentity = new Map();
    const groupedReasoningVariants = new Map<
      string,
      { baseModelId: string; effort: ReasoningEffort; ids: Set<string> }
    >();
    for (const observation of this.observations) {
      const source = this.sources.get(observation.sourceId);
      if (
        !source ||
        !evaluateCapabilityRoutingAdmission(source, observation).admitted
      ) {
        continue;
      }
      for (const key of identityIndexKeysForObservation(observation)) {
        const rows = this.observationsByIdentity.get(key) ?? [];
        rows.push(observation);
        this.observationsByIdentity.set(key, rows);
      }
      if (observation.routingEligible && observation.subjectKind === "model_variant" && observation.modelId) {
        const variant = parseReasoningVariant(observation.modelId);
        if (variant) {
          const groupKey = `${variant.effort}\0${variant.baseModelId}`;
          let group = groupedReasoningVariants.get(groupKey);
          if (!group) {
            group = {
              baseModelId: variant.baseModelId,
              effort: variant.effort,
              ids: new Set<string>()
            };
            groupedReasoningVariants.set(groupKey, group);
          }
          group.ids.add(observation.id);
        }
      }
    }
    this.reasoningVariantsByIdentity = new Map();
    for (const group of groupedReasoningVariants.values()) {
      const ids = [...group.ids];
      for (const key of identityIndexKeys([group.baseModelId])) {
        const entries = this.reasoningVariantsByIdentity.get(key) ?? [];
        entries.push({ effort: group.effort, ids });
        this.reasoningVariantsByIdentity.set(key, entries);
      }
    }
    this.benchmarkStandings = buildBenchmarkRelativeStandings(
      this.observations,
      this.sources
    );
  }

  private matchingEvidence(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): WeightedEvidence[] {
    const requestedDomains = new Set(
      requirements.map((requirement) => requirement.domain)
    );
    const modelKey = capabilityModelCacheKey(model);
    let matched = this.matchingEvidenceCache.get(modelKey);
    if (!matched) {
      const candidateObservations = new Map<
        string,
        CapabilityBenchmarkObservation
      >();
      for (const key of identityIndexKeysForModel(model)) {
        for (const observation of this.observationsByIdentity.get(key) ?? []) {
          candidateObservations.set(observation.id, observation);
        }
      }
      matched = [];
      for (const observation of candidateObservations.values()) {
        const source = this.sources.get(observation.sourceId);
        if (!source) continue;
        const compatibility = evaluateVariantCompatibility(model, observation);
        if (!compatibility.compatible || !compatibility.match) continue;
        const confidence = observationConfidence(
          observation,
          source,
          compatibility
        );
        if (confidence < 0.2) continue;
        const benchmarkStanding = this.benchmarkStandings.get(observation.id);
        for (const domain of observation.domains) {
          matched.push({
            observation,
            domain,
            capabilityScore:
              benchmarkStanding?.capabilityScore ??
              observationCapabilityScore(observation),
            benchmarkStanding,
            confidence,
            match: compatibility.match,
            evidenceQuality: evidenceQuality(observation),
            weight: confidence * sampleWeight(observation.sampleSize),
            source
          });
        }
      }
      this.matchingEvidenceCache.set(modelKey, matched);
    }
    return matched.filter((item) => requestedDomains.has(item.domain));
  }
}

function configuredModelAliases(
  model: Pick<ModelDescriptor, "metadata">
): string[] {
  const result: string[] = [];
  for (const key of ["benchmarkAliases", "benchmarkLineageAliases"] as const) {
    const raw = model.metadata?.[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        result.push(item.trim());
      }
    }
  }
  return result;
}

function capabilityModelCacheKey(
  model: Pick<
    ModelDescriptor,
    "id" | "provider" | "displayName" | "metadata" | "executionSettings"
  >
): string {
  const extra = configuredModelAliases(model).join("|");
  const variant = [
    modelReasoningEffort(model) ?? "",
    modelQuantization(model) ?? "",
    modelAgentHarness(model) ?? ""
  ].join(",");
  return `${model.provider}:${model.id}:${model.displayName}:${variant}:${extra}`;
}

function identityIndexKeysForModel(
  model: Pick<ModelDescriptor, "id" | "provider" | "displayName" | "metadata">
): string[] {
  return identityIndexKeys([
    model.id,
    `${model.provider}/${model.id}`,
    `${model.provider}:${model.id}`,
    model.displayName,
    ...configuredModelAliases(model)
  ]);
}

function identityIndexKeysForObservation(
  observation: Pick<
    CapabilityBenchmarkObservation,
    "modelId" | "modelAliases" | "subjectDisplayName"
  >
): string[] {
  return identityIndexKeys([
    observation.modelId ?? "",
    observation.subjectDisplayName,
    ...observation.modelAliases
  ]);
}

function identityIndexKeys(aliases: string[]): string[] {
  const keys = new Set<string>();
  for (const alias of aliases.filter(Boolean)) {
    const strict = strictIdentity(alias);
    const normalized = normalizedAlias(alias);
    const family = modelFamilySignature(alias);
    if (strict) keys.add(`strict:${strict}`);
    if (normalized) keys.add(`normalized:${normalized}`);
    if (family) keys.add(`family:${family}`);
  }
  return [...keys];
}

export interface VariantCompatibilityResult {
  compatible: boolean;
  match?: ModelIdentityMatch;
  variantWeight: number;
  quantizationMatch: "exact" | "unspecified" | "transfer" | "mismatch";
  reasoningMatch: "exact" | "unspecified" | "transfer" | "mismatch";
  harnessMatch: "exact" | "unspecified" | "mismatch";
  rejectionReason?: string;
}

export function evaluateVariantCompatibility(
  model: Pick<ModelDescriptor, "id" | "provider" | "displayName"> & {
    metadata?: Record<string, unknown>;
    executionSettings?: ModelDescriptor["executionSettings"];
  },
  observation: Pick<
    CapabilityBenchmarkObservation,
    | "modelId"
    | "modelAliases"
    | "subjectDisplayName"
    | "subjectKind"
    | "evaluationConfig"
    | "methodology"
  >
): VariantCompatibilityResult {
  const baseMatch = matchBaseModelIdentity(model, observation);
  if (!baseMatch) {
    return {
      compatible: false,
      variantWeight: 0,
      quantizationMatch: "unspecified",
      reasoningMatch: "unspecified",
      harnessMatch: "unspecified",
      rejectionReason: "model_identity_mismatch"
    };
  }

  const mQuant = modelQuantization(model);
  const oQuant = observationQuantization(observation);
  let quantizationMatch: VariantCompatibilityResult["quantizationMatch"] =
    "unspecified";
  let quantWeight = 1;
  if (mQuant && oQuant) {
    if (mQuant !== oQuant) {
      return {
        compatible: false,
        variantWeight: 0,
        quantizationMatch: "mismatch",
        reasoningMatch: "unspecified",
        harnessMatch: "unspecified",
        rejectionReason: `quantization_mismatch:${mQuant}!=${oQuant}`
      };
    }
    quantizationMatch = "exact";
  } else if (mQuant || oQuant) {
    quantizationMatch = "transfer";
    quantWeight = lowPrecisionQuantization(mQuant ?? oQuant ?? "") ? 0.72 : 0.88;
  }

  const mEffort = modelReasoningEffort(model);
  const oEffort = observationReasoningEffort(observation);
  let reasoningMatch: VariantCompatibilityResult["reasoningMatch"] =
    "unspecified";
  let effortWeight = 1;
  if (mEffort && oEffort) {
    if (mEffort !== oEffort) {
      return {
        compatible: false,
        variantWeight: 0,
        quantizationMatch,
        reasoningMatch: "mismatch",
        harnessMatch: "unspecified",
        rejectionReason: `reasoning_effort_mismatch:${mEffort}!=${oEffort}`
      };
    }
    reasoningMatch = "exact";
  } else if (mEffort || oEffort) {
    reasoningMatch = "transfer";
    effortWeight = 0.9;
  }

  const mHarness = modelAgentHarness(model);
  const oHarness = observationAgentHarness(observation);
  let harnessMatch: VariantCompatibilityResult["harnessMatch"] =
    "unspecified";
  let harnessWeight = 1;
  if (mHarness && oHarness) {
    if (mHarness === oHarness) {
      harnessMatch = "exact";
      harnessWeight = 1.05;
    } else {
      harnessMatch = "mismatch";
      harnessWeight = 0.58;
    }
  }

  return {
    compatible: true,
    match: baseMatch,
    variantWeight: quantWeight * effortWeight * harnessWeight,
    quantizationMatch,
    reasoningMatch,
    harnessMatch
  };
}

export function matchModelIdentity(
  model: Pick<ModelDescriptor, "id" | "provider" | "displayName"> & {
    metadata?: Record<string, unknown>;
    executionSettings?: ModelDescriptor["executionSettings"];
  },
  observation: Pick<
    CapabilityBenchmarkObservation,
    | "modelId"
    | "modelAliases"
    | "subjectDisplayName"
    | "subjectKind"
    | "evaluationConfig"
    | "methodology"
  >
): ModelIdentityMatch | undefined {
  const compatibility = evaluateVariantCompatibility(model, observation);
  return compatibility.compatible ? compatibility.match : undefined;
}

function matchBaseModelIdentity(
  model: Pick<ModelDescriptor, "id" | "provider" | "displayName"> & {
    metadata?: Record<string, unknown>;
  },
  observation: Pick<
    CapabilityBenchmarkObservation,
    "modelId" | "modelAliases" | "subjectDisplayName" | "subjectKind"
  >
): ModelIdentityMatch | undefined {
  if (observation.subjectKind === "system" || !observation.modelId) {
    return undefined;
  }
  const primaryModelAliases = [
    model.id,
    `${model.provider}/${model.id}`,
    `${model.provider}:${model.id}`,
    model.displayName
  ];
  const configuredAliases = configuredModelAliases(model);
  const allModelAliases = [...primaryModelAliases, ...configuredAliases];
  const evidenceAliases = [
    observation.modelId,
    observation.subjectDisplayName,
    ...observation.modelAliases
  ].filter(Boolean);

  // A configured benchmark route is a different executable subject from its
  // provider default. Match its canonical modelId only; never let a broad
  // alias or family-name fallback launder reasoning/tool/harness results into
  // an unconfigured base model.
  if (
    observation.subjectKind === "model_variant" &&
    hasExplicitRouteConfiguration(observation.modelId)
  ) {
    const canonicalStrict = strictIdentity(observation.modelId);
    if (
      primaryModelAliases.some(
        (alias) => strictIdentity(alias) === canonicalStrict
      )
    ) {
      return "exact";
    }
    const canonicalNormalized = normalizedAlias(observation.modelId);
    if (
      primaryModelAliases.some(
        (alias) => normalizedAlias(alias) === canonicalNormalized
      ) ||
      configuredAliases.some(
        (alias) =>
          strictIdentity(alias) === canonicalStrict ||
          normalizedAlias(alias) === canonicalNormalized
      )
    ) {
      return "alias";
    }
    return undefined;
  }
  const exact = new Set(primaryModelAliases.map(strictIdentity));
  if (evidenceAliases.some((alias) => exact.has(strictIdentity(alias)))) {
    return "exact";
  }
  const configuredStrict = new Set(configuredAliases.map(strictIdentity));
  const normalized = new Set(allModelAliases.map(normalizedAlias));
  if (
    evidenceAliases.some(
      (alias) =>
        configuredStrict.has(strictIdentity(alias)) ||
        normalized.has(normalizedAlias(alias))
    )
  ) {
    return "alias";
  }
  const families = new Set(allModelAliases.map(modelFamilySignature));
  if (
    evidenceAliases.some((alias) =>
      families.has(modelFamilySignature(alias))
    )
  ) {
    return "family";
  }
  return undefined;
}

function parseReasoningVariant(
  modelId: string
): { baseModelId: string; effort: ReasoningEffort } | undefined {
  const match = modelId.match(
    /^(.*):reasoning-(none|minimal|low|med|medium|high|xhigh|max)$/i
  );
  if (!match) return undefined;
  const value = match[2]!.toLowerCase();
  return {
    baseModelId: match[1]!,
    effort: value === "med" ? "medium" : (value as ReasoningEffort)
  };
}

function modelMatchesEvidenceBase(
  model: Pick<ModelDescriptor, "id" | "provider" | "displayName"> & {
    metadata?: Record<string, unknown>;
  },
  evidenceBaseModelId: string
): boolean {
  const evidenceStrict = strictIdentity(evidenceBaseModelId);
  const evidenceNormalized = normalizedAlias(evidenceBaseModelId);
  const evidenceFamily = modelFamilySignature(evidenceBaseModelId);
  return [
    model.id,
    `${model.provider}/${model.id}`,
    `${model.provider}:${model.id}`,
    model.displayName,
    ...configuredModelAliases(model)
  ].some(
    (alias) =>
      strictIdentity(alias) === evidenceStrict ||
      normalizedAlias(alias) === evidenceNormalized ||
      modelFamilySignature(alias) === evidenceFamily
  );
}

function hasExplicitRouteConfiguration(modelId: string): boolean {
  return /:(?:reasoning|settings|tools|steps|scaffold|agent|mode|budget)-/i.test(
    strictIdentity(modelId)
  );
}

function observationConfidence(
  observation: CapabilityBenchmarkObservation,
  source: CapabilityEvidenceSource,
  compatibility: VariantCompatibilityResult | ModelIdentityMatch
): number {
  const match =
    typeof compatibility === "string"
      ? compatibility
      : compatibility.match ?? "family";
  const variantWeight =
    typeof compatibility === "string" ? 1 : compatibility.variantWeight;
  const tier = {
    independent_reproducible: 0.96,
    independent_reported: 0.8,
    verified_registry: 0.78,
    self_reported: 0.42,
    system_harness: 0.25
  }[observation.evidenceTier];
  const matchWeight = { exact: 1, alias: 0.9, family: 0.64 }[match];
  const verification = observation.independentlyVerified ? 1 : 0.78;
  const reproducibility = source.reproducible ? 1 : 0.88;
  return clamp01(
    tier *
      matchWeight *
      variantWeight *
      verification *
      reproducibility *
      methodologyWeight(observation) *
      freshnessWeight(observation.evaluationDate, source.publishedAt)
  );
}

function methodologyWeight(
  observation: CapabilityBenchmarkObservation
): number {
  const methodology = observation.methodology;
  if (!methodology) return 0.9;
  const maturity = {
    state_of_art: 1,
    established: 0.96,
    emerging: 0.86
  }[methodology.maturity];
  const specificity = {
    direct: 1,
    composite: 0.84,
    proxy: 0.68
  }[methodology.realmSpecificity];
  const evaluation = {
    executable_tests: 1,
    objective_ground_truth: 0.98,
    knowledge_qa: 0.92,
    human_preference: 0.9,
    mixed: 0.88,
    model_judge: 0.78
  }[methodology.evaluationMethod];
  const contamination = {
    live: 1,
    held_out: 0.96,
    static: 0.84,
    unknown: 0.72
  }[methodology.contaminationControl];
  const attribution = {
    model_direct: 1,
    controlled_harness_transfer: 0.78,
    system_only: 0
  }[methodology.attributionScope ?? "model_direct"];
  return clamp01(
    maturity * 0.15 +
      specificity * 0.35 +
      evaluation * 0.3 +
      contamination * 0.2
  ) * attribution;
}

export function freshnessWeight(
  evaluationDate?: string,
  publishedAt?: string
): number {
  const dateDecay = (rawDate: string): number | undefined => {
    const timestamp = Date.parse(rawDate);
    if (!Number.isFinite(timestamp)) return undefined;
    const ageDays = Math.max(0, (Date.now() - timestamp) / 86_400_000);
    if (ageDays <= 180) return 1;
    if (ageDays <= 365) return 0.9;
    if (ageDays <= 540) return 0.78;
    if (ageDays <= 730) return 0.68;
    return 0.5;
  };
  if (evaluationDate) {
    const measured = dateDecay(evaluationDate);
    if (measured !== undefined) return measured;
  }
  if (publishedAt) {
    const published = dateDecay(publishedAt);
    if (published !== undefined) return Number((published * 0.85).toFixed(4));
  }
  // Never treat retrievedAt as evaluationDate: undated snapshots carry explicit uncertainty.
  return 0.55;
}

const QUANTIZATION_PATTERN =
  /(?:^|[-_:/\s(])(q[2-8](?:[_-]k(?:[_-][msl])?)?|fp8|fp16|bf16|int4|int8|nf4|awq|gptq|mxfp4|fp4)(?:$|[-_:/\s)])/i;

function normalizeQuantization(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const match = value.match(QUANTIZATION_PATTERN);
  const token = (match ? match[1] : value.trim())?.toLowerCase();
  return token ? token.replace(/[^a-z0-9]/g, "") : undefined;
}

function lowPrecisionQuantization(normalized: string): boolean {
  return /^(?:q[2-6]|int4|nf4|awq|gptq|fp4|mxfp4)/.test(normalized);
}

function modelQuantization(
  model: Pick<ModelDescriptor, "id" | "displayName"> & {
    metadata?: Record<string, unknown>;
  }
): string | undefined {
  const fromMeta = normalizeQuantization(
    model.metadata?.quantization ?? model.metadata?.precision
  );
  if (fromMeta) return fromMeta;
  return (
    normalizeQuantization(model.id) ??
    normalizeQuantization(model.displayName)
  );
}

function observationQuantization(
  observation: Pick<
    CapabilityBenchmarkObservation,
    "modelId" | "modelAliases" | "subjectDisplayName" | "evaluationConfig"
  >
): string | undefined {
  const fromConfig = normalizeQuantization(
    observation.evaluationConfig?.quantization ??
      observation.evaluationConfig?.precision
  );
  if (fromConfig) return fromConfig;
  for (const candidate of [
    observation.modelId,
    observation.subjectDisplayName,
    ...observation.modelAliases
  ]) {
    if (!candidate) continue;
    const match = candidate.match(QUANTIZATION_PATTERN);
    if (match?.[1]) return normalizeQuantization(match[1]);
  }
  return undefined;
}

function normalizeEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "med") return "medium";
  if (
    normalized === "none" ||
    normalized === "minimal" ||
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high" ||
    normalized === "xhigh" ||
    normalized === "max"
  ) {
    return normalized;
  }
  return undefined;
}

function modelReasoningEffort(
  model: Pick<ModelDescriptor, "id"> & {
    executionSettings?: ModelDescriptor["executionSettings"];
  }
): ReasoningEffort | undefined {
  return (
    normalizeEffort(model.executionSettings?.reasoningEffort) ??
    parseReasoningVariant(model.id)?.effort
  );
}

function observationReasoningEffort(
  observation: Pick<
    CapabilityBenchmarkObservation,
    "modelId" | "evaluationConfig"
  >
): ReasoningEffort | undefined {
  return (
    normalizeEffort(observation.evaluationConfig?.reasoningEffort) ??
    (observation.modelId
      ? parseReasoningVariant(observation.modelId)?.effort
      : undefined)
  );
}

function normalizeHarness(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

function modelAgentHarness(
  model: { metadata?: Record<string, unknown> }
): string | undefined {
  return normalizeHarness(
    model.metadata?.agentHarness ?? model.metadata?.scaffold
  );
}

function observationAgentHarness(
  observation: Pick<CapabilityBenchmarkObservation, "evaluationConfig">
): string | undefined {
  return normalizeHarness(
    observation.evaluationConfig?.agentHarness ??
      observation.evaluationConfig?.scaffold
  );
}

function sampleWeight(sampleSize?: number): number {
  if (!sampleSize || sampleSize <= 0) return 0.72;
  return Math.min(1, 0.62 + Math.log10(sampleSize + 1) * 0.13);
}

function requiresRealmEvidence(
  requirements: CapabilityRequirement[]
): boolean {
  // Every model-backed task has a measurable capability surface. Narrow
  // language or subject tags are refinements, not the only domains deserving
  // evidence. Returning an explicit unknown assessment for broad software,
  // tool, business, research, and reasoning work lets the router enforce a
  // measurement policy instead of silently falling back to catalog folklore.
  return requirements.some(
    (requirement) => positiveWeight(requirement.weight) > 0
  );
}

function uncoveredAssessment(
  model: Pick<ModelDescriptor, "id" | "provider">,
  requirements: CapabilityRequirement[]
): ModelCapabilityAssessment {
  const missingDomains = [
    ...new Set(requirements.map((requirement) => requirement.domain))
  ];
  return {
    modelId: model.id,
    provider: model.provider,
    // Unknown is deliberately not represented as zero capability. Its lower
    // bound is zero so routing cannot silently convert absence of evidence
    // into confidence.
    score: 0.35,
    lowerBound: 0,
    confidence: 0,
    coverage: 0,
    directCoverage: 0,
    functionalCoverage: 0,
    directFunctionalCoverage: 0,
    stateOfArtCoverage: 0,
    functionalStateOfArtCoverage: 0,
    directFunctionalStateOfArtCoverage: 0,
    independentSourceCount: 0,
    evidenceCount: 0,
    coveredDomains: [],
    missingDomains,
    sourceIds: [],
    benchmarkIds: [],
    evidence: [],
    scoringMethod: "benchmark_relative_v1",
    rationale: `No route-eligible third-party result matches ${model.id} for the required realm(s): ${missingDomains.join(
      ", "
    )}. Capability is unknown, not assumed weak or strong; run a current local benchmark or require human review.`
  };
}

function evidenceStrength(value: {
  models: Set<string>;
  routeEligibleModels: Set<string>;
  sources: Set<string>;
  routeEligibleSources: Set<string>;
  benchmarks: Set<string>;
  routeEligibleBenchmarks: Set<string>;
  count: number;
  routeEligible: number;
  direct: number;
  latest?: string;
}): CapabilityDomainCoverage["evidenceStrength"] {
  if (value.routeEligible <= 0) {
    return value.count > 0 ? "historical_only" : "missing";
  }
  const recentEnough =
    !value.latest ||
    Date.now() - Date.parse(value.latest) <= 730 * 86_400_000;
  if (
    value.routeEligibleSources.size >= 3 &&
    value.routeEligibleBenchmarks.size >= 3 &&
    value.routeEligibleModels.size >= 10 &&
    value.direct >= 10 &&
    recentEnough
  ) {
    return "strong";
  }
  if (
    value.routeEligibleSources.size >= 2 &&
    value.routeEligibleBenchmarks.size >= 2 &&
    value.routeEligibleModels.size >= 5 &&
    value.direct > 0 &&
    recentEnough
  ) {
    return "moderate";
  }
  return "weak";
}

function deduplicateBenchmarkEvidence(
  rows: WeightedEvidence[]
): WeightedEvidence[] {
  const identitySpecificRows = rows.some((row) => row.match !== "family")
    ? rows.filter((row) => row.match !== "family")
    : rows;
  const strongestQuality = Math.max(
    ...identitySpecificRows.map((row) => evidenceQualityRank(row.evidenceQuality))
  );
  const dominantRows = identitySpecificRows.filter(
    (row) => evidenceQualityRank(row.evidenceQuality) === strongestQuality
  );
  const best = new Map<string, WeightedEvidence>();
  for (const row of dominantRows) {
    const key = `${row.source.id}:${row.observation.benchmarkId}:${row.domain}`;
    const current = best.get(key);
    if (
      !current ||
      row.confidence > current.confidence ||
      (row.confidence === current.confidence &&
        (row.observation.evaluationDate ?? "").localeCompare(
          current.observation.evaluationDate ?? ""
        ) > 0) ||
      (row.confidence === current.confidence &&
        (row.observation.evaluationDate ?? "") ===
          (current.observation.evaluationDate ?? "") &&
        row.capabilityScore < current.capabilityScore)
    ) {
      best.set(key, row);
    }
  }
  // Benchmark categories from one publisher are often correlated. Give every
  // source at most the weight of its strongest row so a source with nine
  // category columns cannot outvote several independent benchmarks merely by
  // publishing a wider table.
  const bySource = new Map<string, WeightedEvidence[]>();
  for (const row of best.values()) {
    const sourceRows = bySource.get(row.source.id) ?? [];
    sourceRows.push(row);
    bySource.set(row.source.id, sourceRows);
  }
  return [...bySource.values()].flatMap((sourceRows) => {
    const totalWeight = sourceRows.reduce(
      (sum, row) => sum + row.weight,
      0
    );
    const sourceWeightCap = Math.max(
      ...sourceRows.map((row) => row.weight)
    );
    const scale =
      totalWeight > sourceWeightCap && totalWeight > 0
        ? sourceWeightCap / totalWeight
        : 1;
    return sourceRows.map((row) => ({
      ...row,
      weight: row.weight * scale
    }));
  });
}

function toReference(item: WeightedEvidence): CapabilityEvidenceReference {
  return {
    observationId: item.observation.id,
    sourceId: item.source.id,
    sourceName: item.source.name,
    sourcePublisher: item.source.publisher,
    methodologyUrl: item.source.methodologyUrl,
    benchmarkId: item.observation.benchmarkId,
    benchmarkName: item.observation.benchmarkName,
    benchmarkVersion: item.observation.benchmarkVersion,
    subjectDisplayName: item.observation.subjectDisplayName,
    subjectKind: item.observation.subjectKind,
    domain: item.domain,
    score: item.observation.score,
    normalizedScore: item.observation.normalizedScore,
    capabilityScore: item.capabilityScore,
    benchmarkPercentile: item.benchmarkStanding?.percentile,
    leaderRelativeScore:
      item.benchmarkStanding?.leaderRelativeScore,
    benchmarkLeaderScore: item.benchmarkStanding?.leaderScore,
    benchmarkCohortSize: item.benchmarkStanding?.cohortSize,
    benchmarkRank: item.benchmarkStanding?.rank,
    methodology: item.observation.methodology,
    evidenceTier: item.observation.evidenceTier,
    evidenceQuality: item.evidenceQuality,
    benchmarkCostUsd: item.observation.benchmarkCostUsd,
    benchmarkCostPerTaskUsd: observationCostPerTaskUsd(item.observation),
    benchmarkTokensPerTask: finiteConfigNumber(
      item.observation,
      "tokensPerTask"
    ),
    benchmarkCachedTokenPercent: finiteConfigNumber(
      item.observation,
      "cachedTokenPercent"
    ),
    evaluationDate: item.observation.evaluationDate,
    retrievedAt: item.observation.retrievedAt,
    evaluationConfig: item.observation.evaluationConfig,
    weight: item.weight,
    confidence: item.confidence,
    modelMatch: item.match,
    resultUrl: item.observation.resultUrl
  };
}

function latestEvaluationDate(
  evidence: CapabilityEvidenceReference[]
): string | undefined {
  return evidence
    .map((item) => item.evaluationDate)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
}

function atlasQualificationNotes(
  assessment: ModelCapabilityAssessment
): string[] {
  if (assessment.evidenceCount <= 0) {
    return ["No matching result is eligible for this exact route."];
  }
  const notes: string[] = [];
  if ((assessment.independentSourceCount ?? 0) < 2) {
    notes.push("Single-source prior; local outcomes should calibrate it before high-risk autonomy.");
  }
  if ((assessment.directFunctionalCoverage ?? 0) <= 0) {
    notes.push(
      "No single observation directly measures artifact, tool, or environment execution in this realm."
    );
  }
  if ((assessment.directCoverage ?? 0) < assessment.coverage) {
    notes.push("Part of the score transfers from a composite or proxy realm.");
  }
  return notes;
}

function assessmentRationale(input: {
  score: number;
  rawScore: number;
  lowerBound: number;
  confidence: number;
  coverage: number;
  directCoverage: number;
  functionalCoverage: number;
  directFunctionalCoverage: number;
  stateOfArtCoverage: number;
  functionalStateOfArtCoverage: number;
  directFunctionalStateOfArtCoverage: number;
  coveredDomains: CapabilityDomainId[];
  missingDomains: CapabilityDomainId[];
  sourceDiversity: number;
  benchmarkDiversity: number;
  benchmarkCostPerTaskUsd?: number;
}): string {
  const missing = input.missingDomains.length
    ? ` Missing evidence: ${input.missingDomains.join(", ")}.`
    : "";
  const relative =
    Math.abs(input.score - input.rawScore) >= 0.005
      ? ` (raw absolute aggregate ${percent(input.rawScore)})`
      : "";
  const economics = input.benchmarkCostPerTaskUsd === undefined
    ? ""
    : ` Selected benchmark evidence reports a median $${input.benchmarkCostPerTaskUsd.toFixed(2)} per comparable task.`;
  return `Benchmark-relative third-party capability prior ${percent(
    input.score
  )}${relative} with conservative bound ${percent(input.lowerBound)}, ${percent(
    input.coverage
  )} requirement coverage (${percent(input.directCoverage)} direct, ${percent(
    input.functionalCoverage
  )} functional, ${percent(
    input.directFunctionalCoverage
  )} direct-functional, ${percent(input.stateOfArtCoverage)} state-of-the-art, ${percent(
    input.functionalStateOfArtCoverage
  )} functional state-of-the-art, ${percent(
    input.directFunctionalStateOfArtCoverage
  )} direct-functional state-of-the-art), and ${percent(input.confidence)} confidence across ${
    input.sourceDiversity
  } source(s) and ${input.benchmarkDiversity} benchmark(s). Covered: ${
    input.coveredDomains.join(", ") || "none"
  }.${missing}${economics}`;
}

function isDirectEvidence(
  observation: CapabilityBenchmarkObservation
): boolean {
  return observation.methodology?.realmSpecificity === "direct";
}

function isFunctionalEvidence(
  observation: CapabilityBenchmarkObservation
): boolean {
  const taskShape = inferredTaskShape(observation);
  return [
    "artifact_generation",
    "tool_interaction",
    "environment_interaction",
    "mixed_workflow"
  ].includes(taskShape);
}

function inferredTaskShape(
  observation: CapabilityBenchmarkObservation
): NonNullable<
  NonNullable<CapabilityBenchmarkObservation["methodology"]>["taskShape"]
> {
  const declared = observation.methodology?.taskShape;
  if (declared) return declared;
  if (observation.methodology?.evaluationMethod === "knowledge_qa") {
    return "knowledge_response";
  }
  // Executable tests imply a generated artifact or action even for legacy
  // snapshots. Objective exact-match, mixed, and judge scores do not: those
  // remain static response evidence until an adapter declares task shape.
  if (observation.methodology?.evaluationMethod === "executable_tests") {
    return "artifact_generation";
  }
  return "static_response";
}

function isDirectStaticTaskEvidence(
  observation: CapabilityBenchmarkObservation
): boolean {
  return (
    isDirectEvidence(observation) &&
    inferredTaskShape(observation) === "static_response"
  );
}

function isStateOfArtEvidence(
  observation: CapabilityBenchmarkObservation
): boolean {
  return observation.methodology?.maturity === "state_of_art";
}

function evidenceQuality(
  observation: CapabilityBenchmarkObservation
): NonNullable<CapabilityEvidenceReference["evidenceQuality"]> {
  const direct = isDirectEvidence(observation);
  const functional = isFunctionalEvidence(observation);
  const stateOfArt = isStateOfArtEvidence(observation);
  const objectivelyVerified = [
    "executable_tests",
    "objective_ground_truth"
  ].includes(observation.methodology?.evaluationMethod ?? "");

  if (direct && functional && stateOfArt && objectivelyVerified) {
    return "top_direct_functional";
  }
  if (direct && functional) {
    return "direct_functional";
  }
  if (
    direct &&
    observation.methodology?.evaluationMethod === "knowledge_qa"
  ) {
    return "direct_knowledge";
  }
  if (isDirectStaticTaskEvidence(observation)) {
    return "direct_task";
  }
  if (direct && stateOfArt) {
    return "direct_nonfunctional";
  }
  if (
    observation.methodology?.realmSpecificity === "composite" ||
    observation.methodology?.realmSpecificity === "proxy"
  ) {
    return "composite";
  }
  return "supporting";
}

function atlasEvidenceStatus(
  assessment: ModelCapabilityAssessment
): CapabilityAtlasEvidenceStatus {
  if (assessment.evidenceCount <= 0) return "unmeasured";
  if (
    (assessment.directFunctionalCoverage ?? 0) > 0
  ) {
    return "measured_functional";
  }
  const qualities = new Set(
    assessment.evidence.map((evidence) => evidence.evidenceQuality)
  );
  if (qualities.has("direct_knowledge")) return "measured_knowledge";
  if (qualities.has("direct_task")) return "measured_task";
  if (qualities.has("direct_nonfunctional")) {
    return "measured_preference";
  }
  if (qualities.has("composite")) return "measured_composite";
  return "measured_supporting";
}

function atlasPricingKnown(model: ModelDescriptor): boolean {
  if (model.provider === "local" || model.provider === "mock" || isSubscriptionCliProvider(model.provider)) return true;
  if (model.metadata?.freeVariant === true) return true;
  return (
    model.pricing.inputPerMillionUsd > 0 ||
    model.pricing.outputPerMillionUsd > 0 ||
    (model.pricing.cacheReadPerMillionUsd ?? 0) > 0 ||
    (model.pricing.cacheWritePerMillionUsd ?? 0) > 0
  );
}

function strongestEvidenceQuality(
  evidence: CapabilityEvidenceReference[]
): CapabilityEvidenceReference["evidenceQuality"] | undefined {
  return evidence
    .map((item) => item.evidenceQuality)
    .filter(
      (
        quality
      ): quality is NonNullable<
        CapabilityEvidenceReference["evidenceQuality"]
      > => quality !== undefined
    )
    .sort((left, right) => evidenceQualityRank(right) - evidenceQualityRank(left))[0];
}

function evidenceQualityRank(
  quality: NonNullable<CapabilityEvidenceReference["evidenceQuality"]>
): number {
  switch (quality) {
    case "top_direct_functional":
      return 4;
    case "direct_functional":
      return 3;
    case "direct_task":
      return 2.5;
    case "direct_knowledge":
      return 2;
    case "direct_nonfunctional":
      return 2;
    case "composite":
      return 1;
    case "supporting":
      return 0;
  }
}

function observationCostPerTaskUsd(
  observation: CapabilityBenchmarkObservation
): number | undefined {
  return finiteConfigNumber(observation, "costPerTaskUsd");
}

function finiteConfigNumber(
  observation: CapabilityBenchmarkObservation,
  key: string
): number | undefined {
  const value = observation.evaluationConfig?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function buildBenchmarkRelativeStandings(
  observations: CapabilityBenchmarkObservation[],
  sources: Map<string, CapabilityEvidenceSource>
): Map<string, BenchmarkRelativeStanding> {
  const cohorts = new Map<string, CapabilityBenchmarkObservation[]>();
  for (const observation of observations) {
    const source = sources.get(observation.sourceId);
    if (
      !source ||
      !evaluateCapabilityRoutingAdmission(source, observation).admitted
    ) {
      continue;
    }
    const key = benchmarkComparisonCohort(observation);
    const rows = cohorts.get(key) ?? [];
    rows.push(observation);
    cohorts.set(key, rows);
  }

  const standings = new Map<string, BenchmarkRelativeStanding>();
  for (const rows of cohorts.values()) {
    const latestBySubject = new Map<
      string,
      CapabilityBenchmarkObservation
    >();
    for (const row of rows) {
      const key = row.subjectId || row.modelId || row.id;
      const current = latestBySubject.get(key);
      if (
        !current ||
        (row.evaluationDate ?? "").localeCompare(
          current.evaluationDate ?? ""
        ) > 0
      ) {
        latestBySubject.set(key, row);
      }
    }
    const cohort = [...latestBySubject.values()];
    if (cohort.length < 3) continue;
    const scores = cohort.map(observationCapabilityScore);
    const leaderScore = Math.max(...scores);
    if (!Number.isFinite(leaderScore) || leaderScore <= 0) continue;
    const cohortConfidence = clamp01(
      Math.log10(cohort.length) / Math.log10(20)
    );

    for (let index = 0; index < cohort.length; index += 1) {
      const observation = cohort[index]!;
      const rawScore = scores[index]!;
      const lowerCount = scores.filter(
        (score) => score < rawScore - 1e-9
      ).length;
      const equalCount = scores.filter(
        (score) => Math.abs(score - rawScore) <= 1e-9
      ).length;
      const higherCount = scores.filter(
        (score) => score > rawScore + 1e-9
      ).length;
      const percentile = clamp01(
        (lowerCount + Math.max(0, equalCount - 1) / 2) /
          Math.max(1, cohort.length - 1)
      );
      const leaderRelativeScore = clamp01(rawScore / leaderScore);
      // Absolute success remains the majority signal. Relative standing adds
      // bounded information about benchmark difficulty: leading a hard
      // frontier benchmark should count for more than the same raw percentage
      // on an easy benchmark, while a weak cohort position can temper an
      // otherwise high score. Small cohorts receive only a partial adjustment.
      const fullyAdjusted = clamp01(
        rawScore * 0.65 +
          Math.sqrt(rawScore * leaderRelativeScore) * 0.25 +
          percentile * 0.1
      );
      standings.set(observation.id, {
        capabilityScore: clamp01(
          rawScore +
            (fullyAdjusted - rawScore) * cohortConfidence
        ),
        percentile,
        leaderRelativeScore,
        leaderScore,
        cohortSize: cohort.length,
        rank: higherCount + 1
      });
    }
  }
  return standings;
}

function benchmarkComparisonCohort(
  observation: CapabilityBenchmarkObservation
): string {
  const config = observation.evaluationConfig ?? {};
  const explicit = config.comparisonCohort;
  if (typeof explicit === "string" && explicit.trim()) {
    return `${observation.sourceId}:${explicit.trim()}`;
  }
  const controlledConfiguration = [
    "track",
    "scaffold",
    "invocationMode",
    "deliveryMode",
    "evaluationMode",
    "taskSplit",
    "userSimulator",
    "judgeModel",
    "agentHarness",
    "arena",
    "adaptation"
  ]
    .flatMap((key) => {
      const value = config[key];
      return typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
        ? [`${key}=${String(value)}`]
        : [];
    })
    .sort()
    .join("|");
  return [
    observation.sourceId,
    observation.benchmarkId,
    observation.benchmarkVersion,
    observation.metric,
    observation.higherIsBetter ? "higher" : "lower",
    controlledConfiguration
  ].join(":");
}

function observationCapabilityScore(
  observation: CapabilityBenchmarkObservation
): number {
  const normalized = clamp01(observation.normalizedScore);
  return observation.higherIsBetter ? normalized : 1 - normalized;
}

function strictIdentity(value: string): string {
  return value.trim().toLowerCase().replace(/^openrouter[/:]/, "");
}

function normalizedAlias(value: string): string {
  return strictIdentity(value)
    // Parenthetical suffixes can encode reasoning effort, tool mode, scaffold,
    // or another route-defining configuration. Removing them caused
    // "GPT-5.2 (reasoning: xhigh)" to qualify plain GPT-5.2. Adapters should
    // publish an explicit base alias when a parenthetical is merely cosmetic.
    .replace(/^(?:openrouter[/:])/, "")
    .replace(/[_:]+/g, "/")
    .replace(/[^a-z0-9./-]+/g, "")
    .replace(/\/+/g, "/");
}

function modelFamilySignature(value: string): string {
  return normalizedAlias(value)
    .replace(
      /^(?:openai|anthropic|google|qwen|moonshotai|deepseek-ai|deepseek|zai-org|z-ai|meta-llama|meta|mistralai|mistral|x-ai|xai|amazon|cohere|ibm|allenai|orchize)[/:_-]/,
      ""
    )
    .replace(
      /(?:^|[-_:/])(?:fp8|bf16|fp16|fp4|mxfp4|int4|int8|nf4|q[2-8](?:[-_:/](?:k[-_:/][msl]|[01]))?|awq|gptq)(?:$|[-_:/])/g,
      "-"
    )
    .replace(/(?:^|[-_:/])20\d{2}-\d{2}-\d{2}(?:$|[-_:/])/g, "-")
    .replace(/(?:^|[-_:/])20\d{6}(?:$|[-_:/])/g, "-")
    .replace(/[^a-z0-9]+/g, "");
}

function positiveWeight(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function percent(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
