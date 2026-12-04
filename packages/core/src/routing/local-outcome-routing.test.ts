import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  ContextPlan,
  ModelDescriptor,
  RouteCandidate,
  TaskSpec,
  TaskType
} from "@orchize/contracts";
import { defaultPanels, type RouterConfig } from "../config.js";
import {
  computeEmpiricalBucketPriors,
  wilsonInterval,
  type EmpiricalOutcomeRecord
} from "./contextual-router-signals.js";
import { localOutcomeVerdict, RouterOptimizer } from "./router-optimizer.js";

const config: RouterConfig = {
  host: "127.0.0.1",
  port: 43110,
  mobileToken: "test",
  defaultProvider: "openrouter",
  dataDir: ".test",
  mobileRoot: ".",
  runtimeDir: ".",
  maxTaskBudgetUsd: 1,
  spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
  models: {
    cheap: "vendor/a",
    mid: "vendor/b",
    frontier: "vendor/b",
    judge: "vendor/b"
  }
};

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

describe("routing on locally measured outcomes", () => {
  it("lets verified local passes qualify a route that has no benchmark evidence", () => {
    const a = model("vendor/a", 0.4);
    const optimizer = new RouterOptimizer(config, defaultPanels(config), [a]);
    const medium = task("Summarize the incident notes", "planning", "medium");

    const before = optimizer.createRoutePlan(medium, context(), [], {
      executableProviderIds: ["openrouter"]
    });
    const beforeCandidate = candidateFor(before.candidates, a.id);
    assert.ok(beforeCandidate.rejectionReasons.includes("measurement_unproven"));
    assert.equal(before.requiresApproval, true);

    const after = optimizer.createRoutePlan(medium, context(), [], {
      executableProviderIds: ["openrouter"],
      empiricalPriors: priors(outcomes(a, "planning", { passes: 12, fails: 0 }))
    });
    const afterCandidate = candidateFor(after.candidates, a.id);
    assert.equal(afterCandidate.eligible, true, afterCandidate.rejectionReasons.join(","));
    assert.equal(afterCandidate.evidenceLevel, "local_outcomes");
    assert.equal(afterCandidate.measurement?.status, "locally_qualified");
    assert.equal(after.models[0]?.id, a.id);
    assert.notEqual(after.strategy, "human_review");
    assert.match(after.rationale, /locally verified outcomes/);
  });

  it("never treats unverified completions as quality evidence", () => {
    const a = model("vendor/a", 0.4);
    const optimizer = new RouterOptimizer(config, defaultPanels(config), [a]);
    const plan = optimizer.createRoutePlan(
      task("Summarize the incident notes", "planning", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        empiricalPriors: priors(
          outcomes(a, "planning", { passes: 40, fails: 0, verified: false })
        )
      }
    );
    const candidate = candidateFor(plan.candidates, a.id);
    assert.notEqual(candidate.evidenceLevel, "local_outcomes");
    assert.ok(candidate.rejectionReasons.includes("measurement_unproven"));
  });

  it("rejects a route whose verified local results fall below the task target", () => {
    const a = model("vendor/a", 0.4);
    const b = model("vendor/b", 0.6);
    const optimizer = new RouterOptimizer(config, defaultPanels(config), [a, b]);
    const plan = optimizer.createRoutePlan(
      task("Summarize the incident notes", "planning", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        empiricalPriors: priors([
          ...outcomes(a, "planning", { passes: 3, fails: 12 }),
          ...outcomes(b, "planning", { passes: 14, fails: 1 })
        ])
      }
    );
    const rejected = candidateFor(plan.candidates, a.id);
    assert.ok(rejected.rejectionReasons.includes("local_outcomes_below_target"));
    assert.equal(plan.models[0]?.id, b.id);
  });

  it("keeps critical work behind its benchmark or human-review gate", () => {
    const verdict = localOutcomeVerdict(
      {
        modelKey: "openrouter:vendor/a",
        bucket: "simple_text",
        sampleSize: 200,
        smoothedPassRate: 0.99,
        verifiedSampleSize: 200,
        verifiedPassRateLowerBound: 0.98,
        verifiedPassRateUpperBound: 1
      },
      { riskLevel: "critical" },
      0.9
    );
    assert.equal(verdict.status, "insufficient");
  });

  it("prices routes by locally measured token use instead of a fixed task guess", () => {
    // `a` is cheaper per token but measured to use ~8x the tokens of `b` on this workload.
    const a = model("vendor/a", 0.4);
    const b = model("vendor/b", 1);
    const optimizer = new RouterOptimizer(config, defaultPanels(config), [a, b]);
    const medium = task("Summarize the incident notes", "planning", "medium");
    const quality = [
      ...outcomes(a, "planning", { passes: 12, fails: 0 }),
      ...outcomes(b, "planning", { passes: 12, fails: 0 })
    ];

    const heuristic = optimizer.createRoutePlan(medium, context(), [], {
      executableProviderIds: ["openrouter"],
      empiricalPriors: priors(quality)
    });
    assert.equal(heuristic.models[0]?.id, a.id);
    assert.equal(candidateFor(heuristic.candidates, a.id).expectedTokens?.source, "task_heuristic");

    const measured = optimizer.createRoutePlan(medium, context(), [], {
      executableProviderIds: ["openrouter"],
      empiricalPriors: priors([
        ...withTokens(quality.filter((r) => r.modelKey.endsWith(a.id)), 40_000, 8_000),
        ...withTokens(quality.filter((r) => r.modelKey.endsWith(b.id)), 5_000, 1_000)
      ])
    });
    const measuredA = candidateFor(measured.candidates, a.id);
    assert.deepEqual(measuredA.expectedTokens, {
      input: 40_000,
      output: 8_000,
      source: "local_outcomes",
      sampleSize: 12
    });
    assert.equal(measuredA.routingCostBasis, "local_outcome_tokens");
    assert.equal(measured.models[0]?.id, b.id);
  });

  it("charges subscription routes for measured allowance burn even at $0 cash", () => {
    const sub = subscriptionModel("gpt-sub");
    const optimizer = new RouterOptimizer(config, defaultPanels(config), [sub]);
    const medium = task("Summarize the incident notes", "planning", "medium");
    const constraints = { executableProviderIds: ["codex"] };
    const light = optimizer.createRoutePlan(medium, context(), [], {
      ...constraints,
      empiricalPriors: priors(
        withTokens(outcomes(sub, "planning", { passes: 12, fails: 0 }), 2_000, 500)
      )
    });
    const heavy = optimizer.createRoutePlan(medium, context(), [], {
      ...constraints,
      empiricalPriors: priors(
        withTokens(outcomes(sub, "planning", { passes: 12, fails: 0 }), 60_000, 12_000)
      )
    });
    const lightCandidate = candidateFor(light.candidates, sub.id);
    const heavyCandidate = candidateFor(heavy.candidates, sub.id);
    assert.equal(lightCandidate.expectedCostUsd, 0);
    assert.equal(heavyCandidate.expectedCostUsd, 0);
    assert.equal(heavyCandidate.expectedTokens?.source, "local_outcomes");
    assert.ok(
      (heavyCandidate.routingCostBasisUsd ?? 0) > (lightCandidate.routingCostBasisUsd ?? 0) * 10,
      `${heavyCandidate.routingCostBasisUsd} vs ${lightCandidate.routingCostBasisUsd}`
    );
  });

  it("computes verified bounds and token medians from outcome records", () => {
    const m = model("vendor/a", 0.4);
    const prior = priors(
      withTokens(outcomes(m, "planning", { passes: 9, fails: 1 }), 1_000, 200)
    ).get("simple_text|openrouter:vendor/a");
    assert.ok(prior);
    assert.equal(prior.verifiedSampleSize, 10);
    assert.equal(prior.medianInputTokens, 1_000);
    assert.equal(prior.tokenSampleSize, 10);
    const interval = wilsonInterval(9, 10);
    assert.equal(prior.verifiedPassRateLowerBound, Math.round(interval.lower * 10_000) / 10_000);
    assert.ok(interval.lower > 0.7 && interval.lower < 0.9);
    assert.ok(interval.upper > 0.95);
  });
});

function priors(records: EmpiricalOutcomeRecord[]) {
  return computeEmpiricalBucketPriors(records, NOW);
}

function outcomes(
  m: ModelDescriptor,
  taskType: TaskType,
  counts: { passes: number; fails: number; verified?: boolean }
): EmpiricalOutcomeRecord[] {
  const timestamp = new Date(NOW).toISOString();
  const make = (passed: boolean): EmpiricalOutcomeRecord => ({
    taskType,
    modelKey: `${m.provider}:${m.id}`,
    passed,
    verified: counts.verified ?? true,
    timestamp
  });
  return [
    ...Array.from({ length: counts.passes }, () => make(true)),
    ...Array.from({ length: counts.fails }, () => make(false))
  ];
}

function withTokens(
  records: EmpiricalOutcomeRecord[],
  inputTokens: number,
  outputTokens: number
): EmpiricalOutcomeRecord[] {
  return records.map((r) => ({ ...r, inputTokens, outputTokens }));
}

function candidateFor(candidates: RouteCandidate[], modelId: string): RouteCandidate {
  const found = candidates.find(
    (c) => c.strategy === "single_model" && c.models.length === 1 && c.models[0]!.id === modelId
  );
  assert.ok(found, `no single-model candidate for ${modelId}`);
  return found;
}

function model(id: string, inputPrice: number): ModelDescriptor {
  return {
    id,
    provider: "openrouter",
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
    pricing: { inputPerMillionUsd: inputPrice, outputPerMillionUsd: inputPrice * 2 },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 1_000,
      p95LatencyMs: 2_000,
      consecutiveFailures: 0,
      checkedAt: "2026-11-29T00:00:00.000Z"
    },
    enabled: true
  };
}

function subscriptionModel(id: string): ModelDescriptor {
  return {
    ...model(id, 1.25),
    provider: "codex",
    metadata: {
      billingMode: "subscription",
      pricingSemantics: "capacity_opportunity_cost"
    }
  };
}

function task(prompt: string, taskType: TaskType, riskLevel: TaskSpec["riskLevel"]): TaskSpec {
  return {
    id: `task:${taskType}`,
    originalPrompt: prompt,
    normalizedGoal: prompt,
    deliverables: [prompt],
    acceptanceCriteria: [],
    constraints: [],
    excludedScope: [],
    domain: "general",
    taskType,
    riskLevel,
    ambiguity: 0,
    confidence: 0.9,
    expectedRepositoryScope: "none",
    requiredCapabilities: [],
    preferredContext: ["minimal"],
    verification: {
      commands: [],
      requireTests: false,
      requireBuild: false,
      requireLint: false,
      expectedExitCode: 0,
      successCriteria: []
    },
    clarifications: [],
    requiresConfirmation: false,
    createdAt: "2026-11-29T00:00:00.000Z"
  };
}

function context(): ContextPlan {
  return {
    id: "context",
    taskSpecId: "task",
    strategies: ["minimal"],
    sources: [],
    tokenBudget: 8_000,
    rationale: "test",
    createdAt: "2026-11-29T00:00:00.000Z"
  };
}
