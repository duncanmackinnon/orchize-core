import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  CapabilityDomainId,
  CapabilityRequirement,
  ModelCapabilityAssessment,
  ModelDescriptor
} from "@orchize/contracts";
import { proposeComplementaryFusionPanel } from "./complementary-panel-planner.js";

const requirements: CapabilityRequirement[] = [
  {
    domain: "business",
    weight: 1,
    rationale: "Business analysis",
    source: "user"
  },
  {
    domain: "code_generation",
    weight: 1,
    rationale: "Implementation",
    source: "user"
  },
  {
    domain: "tool_use",
    weight: 0.5,
    rationale: "Execution",
    source: "user"
  }
];

describe("complementary fusion panel planning", () => {
  it("pairs affordable specialists that lead different measured realms", () => {
    const models = [
      model("code-economy", "openai", 0.2, 0.8),
      model("business-economy", "anthropic", 0.3, 1),
      model("frontier-general", "openai", 10, 40)
    ];
    const scores = new Map<string, Record<string, number>>([
      [
        "code-economy",
        { business: 0.35, code_generation: 0.8, tool_use: 0.65 }
      ],
      [
        "business-economy",
        { business: 0.82, code_generation: 0.3, tool_use: 0.7 }
      ],
      [
        "frontier-general",
        { business: 0.78, code_generation: 0.78, tool_use: 0.78 }
      ]
    ]);

    const proposal = proposeComplementaryFusionPanel({
      taskType: "business_analysis",
      requirements,
      models,
      evidence: evidence(scores),
      maxPanelBudgetUsd: 0.1,
      maxTaskBudgetUsd: 0.25,
      now: "2026-07-30T00:00:00.000Z"
    });

    assert.ok(proposal);
    assert.equal(proposal.panel.origin, "generated_benchmark");
    assert.equal(proposal.panel.enabled, false);
    assert.deepEqual(proposal.panel.models.sort(), [
      "anthropic:business-economy",
      "openai:code-economy"
    ]);
    assert.ok(proposal.complementarityScore > 0.1);
    assert.ok(proposal.estimatedPanelCostUsd < 0.1);
    assert.deepEqual(
      proposal.memberEvidence
        .flatMap((member) => member.strongestDomains)
        .sort(),
      ["business", "code_generation", "tool_use"]
    );
    assert.match(proposal.rationale, /experiment, not a trusted route/i);
  });

  it("does not manufacture complementarity when one model dominates every realm", () => {
    const scores = new Map<string, Record<string, number>>([
      ["dominant", { business: 0.8, code_generation: 0.8, tool_use: 0.8 }],
      ["weaker", { business: 0.6, code_generation: 0.6, tool_use: 0.6 }]
    ]);
    const proposal = proposeComplementaryFusionPanel({
      taskType: "business_analysis",
      requirements,
      models: [
        model("dominant", "openai", 0.2, 0.8),
        model("weaker", "anthropic", 0.1, 0.4)
      ],
      evidence: evidence(scores),
      maxPanelBudgetUsd: 0.1,
      maxTaskBudgetUsd: 0.25
    });
    assert.equal(proposal, undefined);
  });

  it("rejects a complementary pair that cannot fit the hard budget", () => {
    const scores = new Map<string, Record<string, number>>([
      ["code", { business: 0.3, code_generation: 0.82, tool_use: 0.65 }],
      ["business", { business: 0.84, code_generation: 0.3, tool_use: 0.7 }]
    ]);
    const proposal = proposeComplementaryFusionPanel({
      taskType: "business_analysis",
      requirements,
      models: [
        model("code", "openai", 2, 8),
        model("business", "anthropic", 3, 12)
      ],
      evidence: evidence(scores),
      maxPanelBudgetUsd: 0.01,
      maxTaskBudgetUsd: 0.25
    });
    assert.equal(proposal, undefined);
  });
});

function evidence(scores: Map<string, Record<string, number>>) {
  return {
    assessModel(
      descriptor: ModelDescriptor,
      requested: CapabilityRequirement[]
    ): ModelCapabilityAssessment | undefined {
      const requirement = requested[0];
      if (!requirement) return undefined;
      const score = scores.get(descriptor.id)?.[requirement.domain];
      if (score === undefined) return undefined;
      return assessment(descriptor, requirement.domain, score);
    }
  };
}

function assessment(
  descriptor: ModelDescriptor,
  domain: CapabilityDomainId,
  lowerBound: number
): ModelCapabilityAssessment {
  return {
    modelId: descriptor.id,
    provider: descriptor.provider,
    score: Math.min(1, lowerBound + 0.05),
    lowerBound,
    confidence: 0.9,
    coverage: 1,
    evidenceCount: 1,
    coveredDomains: [domain],
    missingDomains: [],
    sourceIds: [`source-${domain}`],
    benchmarkIds: [`benchmark-${domain}`],
    evidence: [],
    rationale: "Synthetic independent realm evidence."
  };
}

function model(
  id: string,
  provider: string,
  inputPerMillionUsd: number,
  outputPerMillionUsd: number
): ModelDescriptor {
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
    pricing: { inputPerMillionUsd, outputPerMillionUsd },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 500,
      p95LatencyMs: 1_000,
      consecutiveFailures: 0,
      checkedAt: "2026-07-30T00:00:00.000Z"
    },
    enabled: true
  };
}
