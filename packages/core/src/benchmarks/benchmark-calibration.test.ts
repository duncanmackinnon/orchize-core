import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BenchmarkCalibrationCampaign,
  BenchmarkSuiteV2,
  FusionPanel,
  ModelCapabilityAssessment,
  ModelDescriptor
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import {
  BenchmarkCalibrationService,
  buildCalibrationPlan
} from "./benchmark-calibration.js";

describe("benchmark calibration planning", () => {
  it("marks startup campaigns interrupted and closes their owned runs", async () => {
    const campaign = {
      id: "interrupted-campaign",
      status: "running",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    } as BenchmarkCalibrationCampaign;
    let cancelledCampaignIds: string[] = [];
    let changed = 0;
    new BenchmarkCalibrationService(
      config(),
      {
        cancelInterruptedCampaignRuns: async (campaignIds: Iterable<string>) => {
          cancelledCampaignIds = [...campaignIds];
          return cancelledCampaignIds.length;
        }
      } as never,
      {
        listBenchmarkCampaigns: () => [campaign],
        listBenchmarkProfiles: () => [],
        saveBenchmarkCampaign: async () => undefined,
        saveGeneratedFusionPanel: () => undefined,
        logEvent: async () => undefined
      } as never,
      [],
      {} as never,
      [],
      {} as never,
      () => {
        changed += 1;
      }
    );

    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(campaign.status, "interrupted");
    assert.deepEqual(cancelledCampaignIds, [campaign.id]);
    assert.equal(changed, 1);
  });

  it("enables a generated panel only after its functional profile qualifies", async () => {
    const generatedPanel: FusionPanel = {
      ...panel(),
      id: "measured-generated-panel",
      enabled: false,
      origin: "generated_benchmark",
      allowedTaskTypes: ["test_repair"]
    };
    const saved: FusionPanel[] = [];
    let changed = 0;
    new BenchmarkCalibrationService(
      config(),
      {} as never,
      {
        listBenchmarkCampaigns: () => [],
        listBenchmarkProfiles: () => [{
          modelOrPanel: generatedPanel.id,
          strategy: "fusion_panel",
          taskType: "test_repair",
          qualificationStatus: "qualified",
          usableByRouter: true
        }],
        saveGeneratedFusionPanel: (candidate: FusionPanel) => {
          saved.push(structuredClone(candidate));
        },
        logEvent: async () => undefined
      } as never,
      [],
      {} as never,
      [generatedPanel],
      {} as never,
      () => {
        changed += 1;
      }
    );

    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(generatedPanel.enabled, true);
    assert.equal(saved[0]?.enabled, true);
    assert.equal(changed, 1);
  });

  it("chooses cheap, strong, and fusion targets without asking the user to rank models", () => {
    const plan = buildCalibrationPlan({
      config: config(),
      suites: [suite()],
      models: [model("cheap", 0.2, 1, false), model("strong", 2, 10, true)],
      panels: [panel()],
      executableProviders: ["openai"],
      maxBudgetUsd: 1.8
    });

    assert.equal(plan.ready, true);
    assert.equal(plan.caseCount, 6);
    assert.equal(plan.totalRuns, 18);
    assert.deepEqual(
      plan.targets.map((target) => target.role),
      ["cheap_candidate", "strong_reference", "fusion_candidate"]
    );
    assert.ok(plan.perRunBudgetUsd > 0);
  });

  it("refuses to imply calibration readiness without a smoke-tested provider", () => {
    const plan = buildCalibrationPlan({
      config: config(),
      suites: [suite()],
      models: [model("cheap", 0.2, 1, false), model("strong", 2, 10, true)],
      panels: [panel()],
      executableProviders: [],
      maxBudgetUsd: 1
    });

    assert.equal(plan.ready, false);
    assert.ok(plan.blockers.some((blocker) => /smoke-test/i.test(blocker)));
  });

  it("uses realm capability bounds instead of price and catalog flags to seed calibration", () => {
    const evidenceConfig = config();
    evidenceConfig.models.cheap = "catalog-cheap";
    evidenceConfig.models.frontier = "catalog-cheap";
    const assessments = new Map<string, ModelCapabilityAssessment>([
      [
        "measured-value",
        assessment("measured-value", 0.76, 0.65, 0.9, [
          "multi-lcb-language-results"
        ])
      ],
      [
        "measured-best",
        assessment("measured-best", 0.93, 0.9, 1, [
          "swe-bench-verified",
          "multi-lcb-language-results"
        ])
      ]
    ]);
    const plan = buildCalibrationPlan({
      config: evidenceConfig,
      suites: [suite()],
      models: [
        model("catalog-cheap", 0.01, 0.02, false),
        model("measured-value", 0.2, 0.5, false),
        model("measured-best", 3, 15, true)
      ],
      panels: [],
      executableProviders: ["openai"],
      maxBudgetUsd: 1.8,
      capabilityEvidence: {
        assessModel(modelDescriptor, _requirements) {
          return assessments.get(modelDescriptor.id);
        }
      }
    });

    assert.equal(plan.ready, true);
    assert.deepEqual(
      plan.targets
        .filter((target) => target.kind === "model")
        .map((target) => target.id),
      ["openai:measured-value", "openai:measured-best"]
    );
    assert.deepEqual(
      plan.targets
        .filter((target) => target.kind === "model")
        .map((target) => target.selectionEvidence),
      ["third_party_capability", "third_party_capability"]
    );
    assert.equal(plan.targets[0]?.capabilityLowerBound, 0.65);
    assert.deepEqual(plan.targets[1]?.capabilitySourceIds, [
      "swe-bench-verified",
      "multi-lcb-language-results"
    ]);
  });

  it("turns complementary realm evidence into an experimental panel target", () => {
    const scores: Record<string, Record<string, number>> = {
      "repair-specialist": {
        software_engineering: 0.45,
        test_repair: 0.84,
        tool_use: 0.55
      },
      "tool-specialist": {
        software_engineering: 0.78,
        test_repair: 0.42,
        tool_use: 0.82
      }
    };
    const plan = buildCalibrationPlan({
      config: config(),
      suites: [suite()],
      models: [
        model("repair-specialist", 0.2, 0.8, true),
        model("tool-specialist", 0.25, 0.9, true)
      ],
      panels: [panel()],
      executableProviders: ["openai"],
      maxBudgetUsd: 1.8,
      capabilityEvidence: {
        assessModel(descriptor, requested) {
          const values = requested
            .map((requirement) => ({
              requirement,
              value: scores[descriptor.id]?.[requirement.domain]
            }))
            .filter(
              (
                item
              ): item is {
                requirement: (typeof requested)[number];
                value: number;
              } => item.value !== undefined
            );
          if (!values.length) return undefined;
          const totalWeight = requested.reduce(
            (sum, requirement) => sum + requirement.weight,
            0
          );
          const coveredWeight = values.reduce(
            (sum, item) => sum + item.requirement.weight,
            0
          );
          const lowerBound =
            values.reduce(
              (sum, item) =>
                sum + item.value * item.requirement.weight,
              0
            ) / Math.max(totalWeight, 0.001);
          return {
            modelId: descriptor.id,
            provider: descriptor.provider,
            score: Math.min(1, lowerBound + 0.05),
            lowerBound,
            confidence: 0.9,
            coverage: coveredWeight / Math.max(totalWeight, 0.001),
            evidenceCount: values.length,
            coveredDomains: values.map(
              (item) => item.requirement.domain
            ),
            missingDomains: requested
              .filter(
                (requirement) =>
                  !values.some(
                    (item) =>
                      item.requirement.domain === requirement.domain
                  )
              )
              .map((requirement) => requirement.domain),
            sourceIds: ["synthetic-independent"],
            benchmarkIds: values.map(
              (item) => `synthetic-${item.requirement.domain}`
            ),
            evidence: [],
            rationale: "Synthetic complementary realm evidence."
          };
        }
      }
    });

    const target = plan.targets.find(
      (candidate) => candidate.role === "fusion_candidate"
    );
    assert.equal(
      target?.selectionEvidence,
      "generated_complementary_panel"
    );
    assert.equal(target?.panelProposal?.panel.enabled, false);
    assert.deepEqual(
      target?.panelProposal?.panel.models.sort(),
      [
        "openai:repair-specialist",
        "openai:tool-specialist"
      ]
    );
  });

  it("calibrates local and subscription capacity without pretending unknown remote pricing is free", () => {
    const local = model("qwen-local", 0, 0, false);
    local.provider = "local";
    local.metadata = { local: true };
    const subscription = model("subscription-auto", 0.000001, 0.000001, true);
    subscription.provider = "codex";
    subscription.metadata = {
      billingMode: "subscription",
      pricingSemantics: "capacity_opportunity_cost"
    };
    const unknown = model("unknown-remote", 0, 0, true);
    const plan = buildCalibrationPlan({
      config: config(),
      suites: [suite()],
      models: [local, subscription, unknown],
      panels: [],
      executableProviders: ["local", "codex", "openai"],
      maxBudgetUsd: 1
    });

    assert.equal(plan.ready, true);
    assert.deepEqual(
      plan.targets.filter((target) => target.kind === "model").map((target) => target.id),
      ["local:qwen-local", "codex:subscription-auto"]
    );
    assert.equal(
      plan.targets.at(-1)?.selectionEvidence,
      "generated_exploratory_panel"
    );
    assert.equal(plan.totalRuns, 18);
  });

  it("rejects duplicate-member configured panels as fake fusion", () => {
    const plan = buildCalibrationPlan({
      config: config(),
      suites: [suite()],
      models: [model("cheap", 0.2, 1, false), model("strong", 2, 10, true)],
      panels: [{ ...panel(), models: ["cheap", "cheap"] }],
      executableProviders: ["openai"],
      maxBudgetUsd: 1.8
    });

    assert.equal(
      plan.targets.at(-1)?.selectionEvidence,
      "generated_exploratory_panel"
    );
    assert.deepEqual(
      plan.targets.at(-1)?.panelProposal?.panel.models.sort(),
      ["openai:cheap", "openai:strong"]
    );
  });
});

function config(): RouterConfig {
  return {
    host: "127.0.0.1",
    port: 43110,
    mobileToken: "test",
    defaultProvider: "openai",
    dataDir: ".altcanvas",
    mobileRoot: "mobile",
    runtimeDir: ".",
    maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
    models: {
      cheap: "cheap",
      mid: "cheap",
      frontier: "strong",
      judge: "strong"
    },
    modelProviders: {
      cheap: "openai",
      mid: "openai",
      frontier: "openai",
      judge: "openai"
    }
  };
}

function suite(): BenchmarkSuiteV2 {
  return {
    schemaVersion: 2,
    id: "repair-v2",
    name: "Repair",
    description: "Six distinct cases",
    harnessVersion: "2.1.0",
    createdAt: new Date().toISOString(),
    cases: Array.from({ length: 6 }, (_, index) => ({
      id: `case-${index}`,
      repository: { kind: "fixture", path: "." },
      setupCommands: [],
      allowedScope: ["src/**"],
      oracles: [],
      timeoutMs: 1000,
      taskSpec: {
        id: `task-${index}`,
        originalPrompt: "Repair the test",
        normalizedGoal: "Repair the test",
        deliverables: [],
        acceptanceCriteria: [],
        constraints: [],
        excludedScope: [],
        domain: "software",
        taskType: "test_repair",
        riskLevel: "low",
        ambiguity: 0,
        confidence: 1,
        expectedRepositoryScope: "file",
        requiredCapabilities: ["tools"],
        preferredContext: ["direct_exploration"],
        verification: {
          commands: [],
          requireTests: true,
          requireBuild: false,
          requireLint: false,
          expectedExitCode: 0,
          successCriteria: []
        },
        clarifications: [],
        requiresConfirmation: false,
        createdAt: new Date().toISOString()
      }
    }))
  };
}

function model(
  id: string,
  inputPrice: number,
  outputPrice: number,
  reasoning: boolean
): ModelDescriptor {
  return {
    id,
    provider: "openai",
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning,
      vision: false,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: reasoning ? 200_000 : 64_000,
    maxOutputTokens: 16_000,
    privacyClass: "confidential",
    pricing: {
      inputPerMillionUsd: inputPrice,
      outputPerMillionUsd: outputPrice
    },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 100,
      p95LatencyMs: 200,
      consecutiveFailures: 0,
      checkedAt: new Date().toISOString()
    },
    enabled: true
  };
}

function panel(): FusionPanel {
  return {
    id: "cheap-fusion",
    name: "Cheap fusion",
    models: ["cheap", "strong"],
    judgeModel: "strong",
    synthesisModel: "cheap",
    maxBudgetUsd: 0.25,
    allowedTaskTypes: ["test_repair"],
    enabled: true
  };
}

function assessment(
  modelId: string,
  score: number,
  lowerBound: number,
  coverage: number,
  sourceIds: string[]
): ModelCapabilityAssessment {
  return {
    modelId,
    provider: "openai",
    score,
    lowerBound,
    confidence: 0.9,
    coverage,
    evidenceCount: sourceIds.length,
    coveredDomains: ["test_repair"],
    missingDomains: [],
    sourceIds,
    benchmarkIds: sourceIds.map((sourceId) => `${sourceId}-benchmark`),
    evidence: [],
    rationale: "Test capability evidence."
  };
}
