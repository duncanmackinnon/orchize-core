import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  CapabilityBenchmarkObservation,
  CapabilityEvidenceBundle,
  CapabilityEvidenceSource,
  CapabilityRequirement,
  ModelDescriptor
} from "@orchize/contracts";
import {
  CapabilityEvidenceService,
  type CapabilityEvidenceStore,
  evaluateVariantCompatibility,
  freshnessWeight
} from "./capability-evidence-service.js";

describe("CapabilityEvidenceService", () => {
  it("does not rewrite an unchanged bundled snapshot on every startup", async () => {
    const benchmark = source(
      "startup-snapshot",
      "independent_reproducible",
      true
    );
    const row = observation(
      benchmark,
      "vendor/startup-model",
      "software_engineering",
      0.8
    );
    const store = new CountingStore([benchmark], [row]);
    const service = new CapabilityEvidenceService(store);
    const bundle: CapabilityEvidenceBundle = {
      schemaVersion: 1,
      generatedAt: "2026-08-05T00:00:00.000Z",
      sources: [benchmark],
      observations: [row]
    };

    await service.importBundle(bundle);

    assert.equal(store.writeCount, 0);
  });

  it("weights independent evidence and reports uncovered realms", () => {
    const model = descriptor("vendor/realm-model");
    const independent = source(
      "independent",
      "independent_reproducible",
      true
    );
    const selfReported = source("self", "self_reported", false);
    const service = new CapabilityEvidenceService(
      new StaticStore(
        [independent, selfReported],
        [
          observation(independent, model.id, "physics", 0.82),
          observation(selfReported, model.id, "physics", 0.99),
          observation(independent, model.id, "medicine", 0.74)
        ]
      )
    );
    const requirements: CapabilityRequirement[] = [
      requirement("physics", 1),
      requirement("medicine", 1),
      requirement("programming_language:perl", 1)
    ];

    const assessment = service.assessModel(model, requirements);

    assert.ok(assessment);
    assert.equal(assessment.coverage, 2 / 3);
    assert.equal(assessment.directCoverage, 2 / 3);
    assert.equal(assessment.functionalCoverage, 2 / 3);
    assert.ok(assessment.missingDomains.includes("programming_language:perl"));
    assert.ok(assessment.score < 0.9);
    assert.ok(assessment.lowerBound < assessment.score);
    assert.equal(
      assessment.evidence[0]?.sourceId,
      "independent",
      "independently reproduced evidence should carry the greatest weight"
    );
  });

  it("never treats system-harness results as a model prior", () => {
    const systemSource = source("system", "system_harness", true, false);
    const row = {
      ...observation(systemSource, "vendor/model", "software_engineering", 0.9),
      subjectKind: "system" as const,
      routingEligible: false
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([systemSource], [row])
    );

    const assessment = service.assessModel(descriptor("vendor/model"), [
      requirement("software_engineering", 1)
    ]);
    assert.ok(assessment);
    assert.equal(assessment.evidenceCount, 0);
    assert.equal(assessment.coverage, 0);
    assert.equal(assessment.lowerBound, 0);
    assert.ok(
      !assessment.sourceIds.includes(systemSource.id),
      "system-level results must not leak into a base-model prior"
    );
  });

  it("matches dated snapshots to a stable model alias conservatively", () => {
    const benchmark = source(
      "independent",
      "independent_reproducible",
      true
    );
    const service = new CapabilityEvidenceService(
      new StaticStore(
        [benchmark],
        [
          observation(
            benchmark,
            "openai/gpt-5.1-2025-11-13",
            "general_reasoning",
            0.8
          )
        ]
      )
    );

    const assessment = service.assessModel(
      descriptor("gpt-5.1", "openai"),
      [requirement("general_reasoning", 1)]
    );

    assert.ok(assessment);
    assert.equal(assessment.evidence[0]?.modelMatch, "family");
    assert.ok(assessment.confidence < 0.96);
  });

  it("materializes only supported, benchmarked reasoning variants", () => {
    const benchmark = source(
      "independent",
      "independent_reproducible",
      true
    );
    const high = {
      ...observation(
        benchmark,
        "openai/gpt-measured:reasoning-high",
        "software_engineering",
        0.88
      ),
      subjectKind: "model_variant" as const,
      modelAliases: ["openai/gpt-measured:reasoning-high", "gpt-measured"]
    };
    const unsupportedMax = {
      ...observation(
        benchmark,
        "openai/gpt-measured:reasoning-max",
        "software_engineering",
        0.92
      ),
      subjectKind: "model_variant" as const
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [high, unsupportedMax])
    );
    const base = {
      ...descriptor("gpt-measured", "openai"),
      supportedReasoningEfforts: ["high" as const]
    };

    const expanded = service.expandExecutableVariants([base]);
    const variant = expanded.find(
      (model) => model.id === "gpt-measured:reasoning-high"
    );

    assert.equal(expanded.length, 2);
    assert.ok(variant);
    assert.equal(variant.baseModelId, "gpt-measured");
    assert.deepEqual(variant.executionSettings, { reasoningEffort: "high" });
    assert.equal(
      service.assessModel(base, [requirement("software_engineering", 1)])
        ?.evidenceCount,
      0,
      "the accidental base alias must not credit the default route"
    );
    assert.ok(
      (service.assessModel(variant, [
        requirement("software_engineering", 1)
      ])?.evidenceCount ?? 0) > 0
    );
  });

  it("represents missing realm evidence as unknown instead of a catalog prior", () => {
    const benchmark = source(
      "independent",
      "independent_reproducible",
      true
    );
    const service = new CapabilityEvidenceService(
      new StaticStore(
        [benchmark],
        [
          observation(
            benchmark,
            "vendor/other-model",
            "programming_language:perl",
            0.8
          )
        ]
      )
    );

    const assessment = service.assessModel(
      descriptor("vendor/unmeasured-model"),
      [requirement("programming_language:perl", 1)]
    );

    assert.ok(assessment);
    assert.equal(assessment.coverage, 0);
    assert.equal(assessment.lowerBound, 0);
    assert.equal(assessment.evidenceCount, 0);
    assert.deepEqual(assessment.missingDomains, [
      "programming_language:perl"
    ]);
    assert.match(assessment.rationale, /unknown, not assumed/i);
  });

  it("weights direct executable evidence above a composite model judge", () => {
    const benchmark = source(
      "independent",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/measured-model");
    const direct = {
      ...observation(benchmark, model.id, "ui_implementation", 0.7),
      id: "direct",
      benchmarkId: "functional-ui",
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const,
        contaminationControl: "held_out" as const
      }
    };
    const proxy = {
      ...observation(benchmark, model.id, "ui_implementation", 0.99),
      id: "proxy",
      benchmarkId: "composite-judge",
      methodology: {
        maturity: "emerging" as const,
        realmSpecificity: "proxy" as const,
        evaluationMethod: "model_judge" as const,
        contaminationControl: "unknown" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [proxy, direct])
    );

    const assessment = service.assessModel(model, [
      requirement("ui_implementation", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.evidenceCount, 1);
    assert.equal(assessment.evidence[0]?.observationId, "direct");
    assert.equal(
      assessment.evidence[0]?.evidenceQuality,
      "top_direct_functional"
    );
    assert.ok(
      assessment.score < 0.87,
      "the high proxy score must not overwhelm direct functional evidence"
    );
  });

  it("prefers exact model evidence before a stronger family-name transfer", () => {
    const benchmark = source(
      "identity-first",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/measured-model");
    const exactComposite = {
      ...observation(benchmark, model.id, "software_engineering", 0.68),
      id: "exact-composite",
      benchmarkId: "exact-composite",
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "composite" as const,
        evaluationMethod: "mixed" as const,
        contaminationControl: "live" as const
      }
    };
    const familyDirect = {
      ...observation(
        benchmark,
        "vendor/measured-model-2026-07-01",
        "software_engineering",
        0.95
      ),
      id: "family-direct",
      benchmarkId: "family-direct",
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const,
        contaminationControl: "live" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [familyDirect, exactComposite])
    );

    const assessment = service.assessModel(model, [
      requirement("software_engineering", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.evidenceCount, 1);
    assert.equal(assessment.evidence[0]?.observationId, "exact-composite");
    assert.equal(assessment.evidence[0]?.modelMatch, "exact");
  });

  it("surfaces comparable benchmark task economics from selected evidence", () => {
    const benchmark = source(
      "economics",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/economic-model");
    const rows = [
      ["economics-a", 0.74, 0.2, 12_000, 40],
      ["economics-b", 0.76, 0.5, 20_000, 60],
      ["economics-c", 0.75, 0.9, 30_000, 80]
    ].map(([id, score, cost, tokens, cached]) => ({
      ...observation(
        benchmark,
        model.id,
        "software_engineering",
        Number(score)
      ),
      id: String(id),
      benchmarkId: String(id),
      evaluationConfig: {
        costPerTaskUsd: Number(cost),
        tokensPerTask: Number(tokens),
        cachedTokenPercent: Number(cached)
      },
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const,
        contaminationControl: "live" as const
      }
    }));
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], rows)
    );

    const assessment = service.assessModel(model, [
      requirement("software_engineering", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.benchmarkCostPerTaskUsd, 0.5);
    assert.equal(assessment.benchmarkCostEvidenceCount, 3);
    assert.equal(assessment.benchmarkTokensPerTask, 20_000);
    assert.equal(assessment.benchmarkCachedTokenPercent, 60);
    assert.match(assessment.rationale, /median \$0\.50 per comparable task/i);
  });

  it("keeps objective subject knowledge distinct from functional workflow evidence", () => {
    const benchmark = source(
      "knowledge",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/knowledge-model");
    const knowledge = {
      ...observation(benchmark, model.id, "physics", 0.91),
      methodology: {
        maturity: "established" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "knowledge_qa" as const,
        contaminationControl: "static" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [knowledge])
    );

    const assessment = service.assessModel(model, [
      requirement("physics", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.directCoverage, 1);
    assert.equal(assessment.functionalCoverage, 0);
    assert.equal(assessment.evidence[0]?.evidenceQuality, "direct_knowledge");
  });

  it("does not treat an objectively scored static response as executed work", () => {
    const benchmark = source(
      "static-task",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/static-task-model");
    const staticTask = {
      ...observation(benchmark, model.id, "instruction_following", 0.94),
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "objective_ground_truth" as const,
        taskShape: "static_response" as const,
        contaminationControl: "held_out" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [staticTask])
    );

    const assessment = service.assessModel(model, [
      requirement("instruction_following", 1)
    ]);
    const atlas = service.modelAtlas([model], ["instruction_following"]);

    assert.ok(assessment);
    assert.equal(assessment.directCoverage, 1);
    assert.equal(assessment.functionalCoverage, 0);
    assert.equal(assessment.functionalStateOfArtCoverage, 0);
    assert.equal(assessment.evidence[0]?.evidenceQuality, "direct_task");
    assert.equal(atlas.models[0]?.realms[0]?.status, "measured_task");
  });

  it("does not combine direct knowledge with composite execution into direct-functional evidence", () => {
    const benchmark = source(
      "non-laundering",
      "independent_reproducible",
      true
    );
    const model = descriptor("vendor/non-laundering-model");
    const directKnowledge = {
      ...observation(benchmark, model.id, "medicine", 0.9),
      id: "direct-medical-knowledge",
      benchmarkId: "direct-medical-knowledge",
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "knowledge_qa" as const,
        taskShape: "knowledge_response" as const,
        contaminationControl: "held_out" as const
      }
    };
    const compositeWorkflow = {
      ...observation(benchmark, model.id, "enterprise_workflows", 0.82),
      id: "composite-medical-workflow",
      benchmarkId: "composite-medical-workflow",
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "composite" as const,
        evaluationMethod: "executable_tests" as const,
        taskShape: "environment_interaction" as const,
        contaminationControl: "held_out" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [directKnowledge, compositeWorkflow])
    );

    const assessment = service.assessModel(model, [
      requirement("medicine", 1),
      requirement("enterprise_workflows", 1)
    ]);
    const atlas = service.modelAtlas([model], ["medicine"]);

    assert.ok(assessment);
    assert.equal(assessment.directCoverage, 0.5);
    assert.equal(assessment.functionalCoverage, 0.5);
    assert.equal(assessment.directFunctionalCoverage, 0);
    assert.equal(assessment.directFunctionalStateOfArtCoverage, 0);
    assert.equal(atlas.models[0]?.realms[0]?.status, "measured_knowledge");
  });

  it("builds a compact model-by-realm atlas that exposes evidence gaps", () => {
    const benchmark = source(
      "atlas",
      "independent_reproducible",
      true
    );
    const measured = descriptor("vendor/measured");
    const unmeasured = descriptor("vendor/unmeasured");
    const functional = {
      ...observation(
        benchmark,
        measured.id,
        "software_engineering",
        0.8
      ),
      evaluationConfig: { costPerTaskUsd: 0.12 },
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const,
        contaminationControl: "live" as const
      }
    };
    const knowledge = {
      ...observation(benchmark, measured.id, "physics", 0.9),
      methodology: {
        maturity: "established" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "knowledge_qa" as const,
        contaminationControl: "static" as const
      }
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [functional, knowledge])
    );

    const atlas = service.modelAtlas(
      [unmeasured, measured],
      ["software_engineering", "physics", "spreadsheet_work"]
    );
    const measuredAtlas = atlas.models.find(
      (model) => model.modelId === measured.id
    );

    assert.equal(atlas.modelCount, 2);
    assert.ok(measuredAtlas);
    assert.equal(measuredAtlas.pricingKnown, true);
    assert.equal(measuredAtlas.functionalRealmCount, 1);
    assert.equal(measuredAtlas.measuredRealmCount, 2);
    assert.equal(
      measuredAtlas.realms.find(
        (realm) => realm.domain === "software_engineering"
      )?.status,
      "measured_functional"
    );
    assert.equal(
      measuredAtlas.realms.find((realm) => realm.domain === "physics")
        ?.status,
      "measured_knowledge"
    );
    assert.equal(
      measuredAtlas.realms.find(
        (realm) => realm.domain === "spreadsheet_work"
      )?.status,
      "unmeasured"
    );
    assert.ok(
      atlas.warnings.some((warning) => warning.includes("spreadsheet_work"))
    );
    const softwareSummary = atlas.realmSummaries.find(
      (summary) => summary.domain === "software_engineering"
    );
    assert.ok(softwareSummary);
    assert.equal(softwareSummary.measuredModelCount, 1);
    assert.equal(softwareSummary.directFunctionalModelCount, 1);
    assert.equal(softwareSummary.pricedMeasuredModelCount, 1);
    assert.equal(softwareSummary.evidenceState, "direct_current");
  });

  it("recognizes frontier standing on a hard benchmark without replacing absolute performance", () => {
    const benchmark = source(
      "hard-frontier",
      "independent_reproducible",
      true
    );
    const rows = [
      observation(benchmark, "vendor/leader", "physics", 0.2),
      observation(benchmark, "vendor/runner-up", "physics", 0.18),
      observation(benchmark, "vendor/baseline", "physics", 0.1)
    ];
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], rows)
    );

    const assessment = service.assessModel(
      descriptor("vendor/leader"),
      [requirement("physics", 1)]
    );

    assert.ok(assessment);
    assert.equal(assessment.scoringMethod, "benchmark_relative_v1");
    assert.equal(assessment.evidence[0]?.benchmarkRank, 1);
    assert.equal(assessment.evidence[0]?.benchmarkCohortSize, 3);
    assert.equal(assessment.evidence[0]?.benchmarkPercentile, 1);
    assert.equal(assessment.evidence[0]?.benchmarkLeaderScore, 0.2);
    assert.ok(
      (assessment.evidence[0]?.capabilityScore ?? 0) > 0.2,
      "leading a difficult peer cohort should add bounded capability evidence"
    );
    assert.ok(
      assessment.score > (assessment.rawScore ?? 0),
      "the aggregate should expose rather than hide the relative adjustment"
    );
    assert.ok(
      assessment.score < 0.4,
      "relative standing must not turn a 20% functional score into frontier-level absolute capability"
    );
  });

  it("does not infer benchmark-relative standing from a two-route cohort", () => {
    const benchmark = source(
      "small-cohort",
      "independent_reproducible",
      true
    );
    const service = new CapabilityEvidenceService(
      new StaticStore(
        [benchmark],
        [
          observation(benchmark, "vendor/one", "business", 0.8),
          observation(benchmark, "vendor/two", "business", 0.7)
        ]
      )
    );

    const assessment = service.assessModel(descriptor("vendor/one"), [
      requirement("business", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.evidence[0]?.capabilityScore, 0.8);
    assert.equal(assessment.evidence[0]?.benchmarkCohortSize, undefined);
    assert.equal(assessment.score, assessment.rawScore);
  });

  it("normalizes lower-is-better metrics before capability scoring", () => {
    const benchmark = source(
      "lower-is-better",
      "independent_reproducible",
      true
    );
    const row = {
      ...observation(benchmark, "vendor/fast", "tool_use", 0.2),
      higherIsBetter: false
    };
    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [row])
    );

    const assessment = service.assessModel(descriptor("vendor/fast"), [
      requirement("tool_use", 1)
    ]);

    assert.ok(assessment);
    assert.equal(assessment.rawScore, 0.8);
    assert.equal(assessment.evidence[0]?.normalizedScore, 0.2);
    assert.equal(assessment.evidence[0]?.capabilityScore, 0.8);
  });

  it("enforces quantization, reasoningEffort, and agentHarness variant compatibility", () => {
    const benchmark = source(
      "variant-bench",
      "independent_reproducible",
      true
    );
    const bf16Row = {
      ...observation(benchmark, "meta-llama/llama-3.1-8b-bf16", "coding", 0.85),
      evaluationConfig: { quantization: "bf16" }
    };
    const q4Row = {
      ...observation(benchmark, "meta-llama/llama-3.1-8b-q4_k_m", "coding", 0.58),
      id: "variant-bench:q4",
      evaluationConfig: { quantization: "q4_k_m" }
    };
    const q4LocalModel = {
      ...descriptor("meta-llama/llama-3.1-8b-q4_k_m", "local"),
      metadata: { quantization: "q4_k_m" }
    };
    const bf16Compat = evaluateVariantCompatibility(q4LocalModel, bf16Row);
    assert.equal(bf16Compat.compatible, false);
    assert.equal(bf16Compat.quantizationMatch, "mismatch");
    const q4Compat = evaluateVariantCompatibility(q4LocalModel, q4Row);
    assert.equal(q4Compat.compatible, true);
    assert.equal(q4Compat.quantizationMatch, "exact");

    const effortHighRow = {
      ...observation(benchmark, "openai/gpt-5", "coding", 0.9),
      id: "variant-bench:high",
      evaluationConfig: {
        reasoningEffort: "high",
        agentHarness: "mini-swe-agent-v1"
      }
    };
    const lowModel = {
      ...descriptor("openai/gpt-5", "openai"),
      executionSettings: { reasoningEffort: "low" as const }
    };
    const lowCompat = evaluateVariantCompatibility(lowModel, effortHighRow);
    assert.equal(lowCompat.compatible, false);
    assert.equal(lowCompat.reasoningMatch, "mismatch");

    const exactHarnessModel = {
      ...descriptor("openai/gpt-5", "openai"),
      executionSettings: { reasoningEffort: "high" as const },
      metadata: { agentHarness: "mini-swe-agent-v1" }
    };
    const mismatchHarnessModel = {
      ...descriptor("openai/gpt-5", "openai"),
      executionSettings: { reasoningEffort: "high" as const },
      metadata: { agentHarness: "other-agent" }
    };
    const exactHarnessCompat = evaluateVariantCompatibility(
      exactHarnessModel,
      effortHighRow
    );
    const mismatchHarnessCompat = evaluateVariantCompatibility(
      mismatchHarnessModel,
      effortHighRow
    );
    assert.equal(exactHarnessCompat.harnessMatch, "exact");
    assert.equal(mismatchHarnessCompat.harnessMatch, "mismatch");
    assert.ok(exactHarnessCompat.variantWeight > mismatchHarnessCompat.variantWeight);

    const service = new CapabilityEvidenceService(
      new StaticStore([benchmark], [bf16Row])
    );
    const blockedAssessment = service.assessModel(q4LocalModel, [
      requirement("coding", 1)
    ]);
    assert.equal(blockedAssessment?.evidenceCount, 0);
  });

  it("separates evaluationDate, publishedAt, and undated retrievedAt-only snapshots", () => {
    const benchmarkNoPublishedAt = source(
      "undated-openrouter",
      "independent_reported",
      true
    );
    const benchmarkWithPublishedAt = {
      ...source("published-only", "independent_reported", true),
      publishedAt: "2026-10-01"
    };
    assert.ok(freshnessWeight("2026-10-01") > freshnessWeight(undefined, "2026-10-01"));
    assert.ok(
      freshnessWeight(undefined, "2026-10-01") > freshnessWeight(undefined, undefined)
    );
    assert.equal(freshnessWeight(undefined, undefined), 0.55);

    const datedRow = {
      ...observation(
        benchmarkWithPublishedAt,
        "vendor/model-dated",
        "code_generation",
        0.8
      ),
      evaluationDate: "2026-10-01"
    };
    const publishedProxyRow = {
      ...observation(
        benchmarkWithPublishedAt,
        "vendor/model-published",
        "code_generation",
        0.8
      ),
      evaluationDate: undefined
    };
    const retrievedOnlyRow = {
      ...observation(
        benchmarkNoPublishedAt,
        "vendor/model-undated",
        "code_generation",
        0.8
      ),
      evaluationDate: undefined,
      retrievedAt: "2026-11-01T00:00:00.000Z"
    };
    const service = new CapabilityEvidenceService(
      new StaticStore(
        [benchmarkWithPublishedAt, benchmarkNoPublishedAt],
        [datedRow, publishedProxyRow, retrievedOnlyRow]
      )
    );
    const dated = service.assessModel(descriptor("vendor/model-dated"), [
      requirement("code_generation", 1)
    ]);
    const publishedProxy = service.assessModel(
      descriptor("vendor/model-published"),
      [requirement("code_generation", 1)]
    );
    const retrievedOnly = service.assessModel(
      descriptor("vendor/model-undated"),
      [requirement("code_generation", 1)]
    );
    assert.ok((dated?.confidence ?? 0) > (publishedProxy?.confidence ?? 0));
    assert.ok(
      (publishedProxy?.confidence ?? 0) > (retrievedOnly?.confidence ?? 0)
    );
  });
});

class StaticStore implements CapabilityEvidenceStore {
  constructor(
    private readonly sources: CapabilityEvidenceSource[],
    private readonly observations: CapabilityBenchmarkObservation[]
  ) {}

  async saveCapabilityEvidenceSnapshot(): Promise<void> {}

  listCapabilityEvidenceSources(): CapabilityEvidenceSource[] {
    return this.sources;
  }

  listCapabilityBenchmarkObservations(): CapabilityBenchmarkObservation[] {
    return this.observations;
  }
}

class CountingStore extends StaticStore {
  writeCount = 0;

  override async saveCapabilityEvidenceSnapshot(): Promise<void> {
    this.writeCount += 1;
  }
}

function source(
  id: string,
  evidenceTier: CapabilityEvidenceSource["evidenceTier"],
  independentlyEvaluated: boolean,
  routeEligible = true
): CapabilityEvidenceSource {
  return {
    id,
    name: id,
    publisher: "test",
    description: "test source",
    homepageUrl: "https://example.test",
    dataUrl: "https://example.test/data",
    adapter: "static_json",
    evidenceTier,
    independentlyEvaluated,
    reproducible: independentlyEvaluated,
    routeEligible,
    license: {
      id: "test",
      attribution: "test",
      redistribution: "facts_with_attribution"
    },
    domains: [],
    snapshotId: `${id}:snapshot`,
    benchmarkVersion: "1",
    retrievedAt: "2026-07-29T00:00:00.000Z",
    contentSha256: id.padEnd(64, "0")
  };
}

function observation(
  evidenceSource: CapabilityEvidenceSource,
  modelId: string,
  domain: string,
  normalizedScore: number
): CapabilityBenchmarkObservation {
  return {
    id: `${evidenceSource.id}:${modelId}:${domain}`,
    sourceId: evidenceSource.id,
    snapshotId: evidenceSource.snapshotId,
    benchmarkId: `${evidenceSource.id}-benchmark`,
    benchmarkName: `${evidenceSource.id} benchmark`,
    benchmarkVersion: "1",
    subjectId: modelId,
    subjectDisplayName: modelId,
    subjectKind: "model",
    modelId,
    modelAliases: [modelId],
    domains: [domain],
    metric: "score",
    score: normalizedScore,
    normalizedScore,
    higherIsBetter: true,
    sampleSize: 500,
    evaluationDate: "2026-07-01",
    retrievedAt: evidenceSource.retrievedAt,
    resultUrl: evidenceSource.homepageUrl,
    evidenceTier: evidenceSource.evidenceTier,
    independentlyVerified: evidenceSource.independentlyEvaluated,
    routingEligible: evidenceSource.routeEligible,
    methodology: {
      maturity: "established",
      realmSpecificity: "direct",
      evaluationMethod: "objective_ground_truth",
      taskShape: "artifact_generation",
      contaminationControl: "held_out"
    }
  };
}

function requirement(domain: string, weight: number): CapabilityRequirement {
  return {
    domain,
    weight,
    rationale: "test",
    source: "user"
  };
}

function descriptor(id: string, provider = "openrouter"): ModelDescriptor {
  return {
    id,
    provider,
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: false,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    privacyClass: "confidential",
    pricing: {
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 2
    },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 1_000,
      p95LatencyMs: 2_000,
      consecutiveFailures: 0,
      checkedAt: "2026-07-29T00:00:00.000Z"
    },
    enabled: true
  };
}
