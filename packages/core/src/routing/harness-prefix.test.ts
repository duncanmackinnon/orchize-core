import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ContextPlan, ModelDescriptor, RouteCandidate, TaskSpec } from "@orchize/contracts";
import { defaultPanels, type RouterConfig } from "../config.js";
import { RouterOptimizer, withHarnessPrefix } from "./router-optimizer.js";

const config: RouterConfig = {
  host: "127.0.0.1", port: 43110, mobileToken: "test", defaultProvider: "openrouter", dataDir: ".test",
  mobileRoot: ".", runtimeDir: ".", maxTaskBudgetUsd: 1, spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
  models: { cheap: "vendor/a", mid: "vendor/b", frontier: "vendor/b", judge: "vendor/b" }
};

describe("subscription CLI harness prefix and prompt-cache warmth", () => {
  it("adds the CLI's fixed prefix to the token estimate, at a tenth when the cache is warm", () => {
    const codex = subscription("codex", "luna", { harnessInputTokens: 16_000, harnessPromptCacheable: true });
    const base = { input: 300, output: 100, source: "task_heuristic" as const };
    assert.equal(withHarnessPrefix(codex, base, {}).input, 16_300);
    assert.equal(withHarnessPrefix(codex, base, { promptCacheWarmModelKeys: ["codex:luna"] }).input, 1_900);
    assert.equal(withHarnessPrefix(codex, base, { promptCacheWarmModelKeys: ["codex:sol"] }).input, 16_300, "another model's cache does not help");
    const uncached = subscription("claude", "haiku", { harnessInputTokens: 900, harnessPromptCacheable: false });
    assert.equal(withHarnessPrefix(uncached, base, { promptCacheWarmModelKeys: ["claude:haiku"] }).input, 1_200);
    assert.deepEqual(withHarnessPrefix(codex, { ...base, source: "local_outcomes", sampleSize: 5 }, {}).input, 300,
      "measured medians already include the prefix");
    assert.equal(withHarnessPrefix(subscription("codex", "plain", {}), base, {}).input, 300);
  });

  it("prices a heavy CLI prefix when comparing equal routes on two subscriptions", () => {
    const heavy = subscription("codex", "heavy", { harnessInputTokens: 16_000, harnessPromptCacheable: true });
    const light = subscription("claude", "light", { harnessInputTokens: 900 });
    const plan = new RouterOptimizer(config, defaultPanels(config), [heavy, light])
      .createRoutePlan(task(), context(), [], { executableProviderIds: ["codex", "claude"], maxBudgetUsd: 0, expectedInputTokens: undefined });
    const cost = (id: string) => candidate(plan.candidates, id).routingCostBasisUsd ?? Infinity;
    assert.ok(cost("light") < cost("heavy"), `${cost("light")} < ${cost("heavy")}`);
  });

  it("a warm model on the same subscription costs less than a cold switch", () => {
    const warm = subscription("codex", "luna", { harnessInputTokens: 16_000, harnessPromptCacheable: true });
    const cold = subscription("codex", "sol", { harnessInputTokens: 16_000, harnessPromptCacheable: true });
    const plan = new RouterOptimizer(config, defaultPanels(config), [warm, cold]).createRoutePlan(task(), context(), [], {
      executableProviderIds: ["codex"], maxBudgetUsd: 0, promptCacheWarmModelKeys: ["codex:luna"]
    });
    const cost = (id: string) => candidate(plan.candidates, id).routingCostBasisUsd ?? Infinity;
    assert.ok(cost("luna") * 2 < cost("sol"), `${cost("luna")} vs ${cost("sol")}`);
  });
});

describe("provider-declared route deprioritization", () => {
  it("ranks a declared model after its alternatives, but keeps it when it is the only route", () => {
    const small = subscription("codex", "luna", { harnessInputTokens: 2_000, poolDrainWeight: 0.25 });
    const large = subscription("codex", "sol", { harnessInputTokens: 2_000 });
    large.pricing = { inputPerMillionUsd: 4, outputPerMillionUsd: 4 };
    const constraints = { executableProviderIds: ["codex"], maxBudgetUsd: 0 };
    const baseline = new RouterOptimizer(config, defaultPanels(config), [small, large]).createRoutePlan(task(), context(), [], constraints);
    assert.equal(baseline.models[0]?.id, "luna", "the cheaper model wins without a declaration");
    const declared = { ...small, metadata: { ...small.metadata, routeDeprioritized: true } };
    const plan = new RouterOptimizer(config, defaultPanels(config), [declared, large]).createRoutePlan(task(), context(), [], constraints);
    assert.equal(plan.models[0]?.id, "sol");
    assert.equal(candidate(plan.candidates, "luna").deprioritized, true);
    const alone = new RouterOptimizer(config, defaultPanels(config), [declared]).createRoutePlan(task(), context(), [], constraints);
    assert.equal(alone.models[0]?.id, "luna");
  });
});

function candidate(candidates: RouteCandidate[], id: string): RouteCandidate {
  const found = candidates.find(c => c.strategy === "single_model" && c.models.length === 1 && c.models[0]!.id === id);
  assert.ok(found, `no candidate ${id}`);
  return found;
}

function subscription(provider: string, id: string, metadata: Record<string, unknown>): ModelDescriptor {
  return {
    id, provider, displayName: id,
    capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    contextWindow: 128_000, maxOutputTokens: 16_000, privacyClass: "confidential",
    pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
    health: { available: true, successRate: 1, p50LatencyMs: 1_000, p95LatencyMs: 2_000, consecutiveFailures: 0, checkedAt: "2026-12-01T00:00:00.000Z" },
    enabled: true,
    metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost", routingOpportunityPricePerMillionUsd: 1, ...metadata }
  };
}

function task(): TaskSpec {
  const prompt = "Sort these five messages into queues and return a JSON array.";
  return {
    id: "task", originalPrompt: prompt, normalizedGoal: prompt, deliverables: [prompt], acceptanceCriteria: [], constraints: [],
    excludedScope: [], domain: "general", taskType: "extraction_classification", riskLevel: "low", ambiguity: 0, confidence: 0.9,
    expectedRepositoryScope: "none", requiredCapabilities: [], preferredContext: ["minimal"],
    verification: { commands: [], requireTests: false, requireBuild: false, requireLint: false, expectedExitCode: 0, successCriteria: [] },
    clarifications: [], requiresConfirmation: false, createdAt: "2026-12-01T00:00:00.000Z"
  };
}

function context(): ContextPlan {
  return { id: "context", taskSpecId: "task", strategies: ["minimal"], sources: [], tokenBudget: 8_000, rationale: "test", createdAt: "2026-12-01T00:00:00.000Z" };
}
