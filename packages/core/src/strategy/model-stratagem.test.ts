import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  BenchmarkObservation,
  BenchmarkProfile,
  ModelDescriptor
} from "@orchize/contracts";
import { buildModelStratagem } from "./model-stratagem.js";

describe("model stratagem", () => {
  it("chooses the lowest conservative cost per verified outcome", () => {
    const snapshot = buildModelStratagem(
      [
        profile("cheap", 0.8, 0.65, 0.02, true),
        profile("frontier", 0.96, 0.88, 0.12, true),
        profile("weak-cheap", 0.6, 0.3, 0.005, false)
      ],
      [model("cheap", 0.2, 1)],
      20
    );

    const coverage = snapshot.taskCoverage.find(
      (item) => item.taskType === "business_analysis"
    );
    assert.equal(coverage?.status, "qualified");
    assert.equal(coverage?.leader?.modelOrPanel, "cheap");
    assert.equal(
      coverage?.leader?.expectedCostPerVerifiedOutcomeUsd,
      0.030769
    );
    assert.equal(snapshot.qualifiedTaskTypes, 1);
    assert.ok(snapshot.qualifiedCoveragePercent > 0);
  });

  it("does not claim zero-cost or undersampled observations are qualified", () => {
    const zeroCost = profile("unknown-price", 1, 0.9, 0, true);
    zeroCost.sampleSize = 5;
    const snapshot = buildModelStratagem(
      [zeroCost],
      [model("unknown-price", 0, 0)],
      100
    );

    const coverage = snapshot.taskCoverage.find(
      (item) => item.taskType === "business_analysis"
    );
    assert.equal(coverage?.status, "learning");
    assert.equal(coverage?.leader, undefined);
    assert.equal(snapshot.unpricedModelCount, 1);
    assert.ok(snapshot.findings.some((finding) => /zero-cost/i.test(finding)));
  });

  it("marks dominated routes off the task Pareto frontier", () => {
    const snapshot = buildModelStratagem(
      [
        profile("winner", 0.9, 0.75, 0.04, true),
        profile("dominated", 0.85, 0.7, 0.08, true)
      ],
      [],
      10
    );
    const coverage = snapshot.taskCoverage.find(
      (item) => item.taskType === "business_analysis"
    );
    assert.deepEqual(
      coverage?.paretoRoutes.map((route) => route.modelOrPanel),
      ["winner"]
    );
  });

  it("only proves savings from matching distinct functional cases", () => {
    const observations = [
      ...observationsFor("frontier", 0.1),
      ...observationsFor("cheap", 0.02)
    ];
    const snapshot = buildModelStratagem([], [], 20, undefined, observations);
    const proof = snapshot.optimizationProofs.find(
      (item) => item.taskType === "test_repair"
    );

    assert.equal(proof?.status, "qualified");
    assert.equal(proof?.baseline?.modelOrPanel, "frontier");
    assert.equal(proof?.selectedRoute?.modelOrPanel, "cheap");
    assert.equal(proof?.pairedCases, 6);
    assert.equal(proof?.estimatedSavingsPercent, 80);
  });
});

function observationsFor(
  modelOrPanel: string,
  cost: number
): BenchmarkObservation[] {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `${modelOrPanel}-${index}`,
    suiteId: "repair-v2",
    caseId: `case-${index}`,
    taskType: "test_repair",
    modelOrPanel,
    strategy: "single_model",
    contextStrategies: ["direct_exploration"],
    providerSequence: ["openai"],
    agentRoles: ["controller"],
    inputTokens: 100,
    outputTokens: 20,
    totalCostUsd: cost,
    latencyMs: 100,
    turns: 1,
    toolCalls: 1,
    approvals: 0,
    retries: 0,
    passFail: true,
    score: 1,
    verificationFailures: 0,
    environmentHash: `environment-${index}`,
    promptHash: `prompt-${index}`,
    modelHash: modelOrPanel,
    harnessVersion: "2.1.0",
    timestamp: new Date(Date.now() + index).toISOString()
  }));
}

function profile(
  modelOrPanel: string,
  successRate: number,
  successLowerBound: number,
  medianCostUsd: number,
  usableByRouter: boolean
): BenchmarkProfile {
  return {
    id: `${modelOrPanel}-profile`,
    name: modelOrPanel,
    taskType: "business_analysis",
    modelOrPanel,
    strategy: "single_model",
    successRate,
    successLowerBound,
    averageScore: successRate,
    averageCostUsd: medianCostUsd,
    medianCostUsd,
    p50LatencyMs: 1000,
    p95LatencyMs: 2000,
    averageLatencyMs: 1000,
    capabilityPerDollar:
      medianCostUsd > 0 ? successLowerBound / medianCostUsd : 0,
    sampleSize: 10,
    usableByRouter,
    updatedAt: new Date().toISOString()
  };
}

function model(
  id: string,
  inputPerMillionUsd: number,
  outputPerMillionUsd: number
): ModelDescriptor {
  return {
    id,
    provider: "openai",
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: true,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    privacyClass: "confidential",
    pricing: { inputPerMillionUsd, outputPerMillionUsd },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      consecutiveFailures: 0,
      checkedAt: new Date().toISOString()
    },
    enabled: true
  };
}
