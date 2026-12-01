import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FusionPanel, ModelDescriptor, ProviderRequest, ProviderResponse, ProviderUsage } from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";
import { FusionExecutionError, FusionStrategy, type FusionCostEstimator } from "./fusion-strategy.js";

const panel: FusionPanel = {
  id: "panel", name: "Test panel", models: ["advisor-a", "advisor-b"],
  judgeModel: "judge", synthesisModel: "synthesis", maxBudgetUsd: 2,
  confidenceTarget: 0.9, allowedTaskTypes: ["repo_qa"], enabled: true
};
const request: Omit<ProviderRequest, "model"> = {
  messages: [
    { role: "system", content: "Never omit a source reference. Preserve literal tabs." },
    { role: "user", content: "  Explain the pending approval flow.\n\tKeep this indentation.  " }
  ], maxTokens: 100, idempotencyKey: "run:step", cacheKey: "run"
};

function response(model: string, cost = 0.1, content = `Answer from ${model}`, latencyMs = 10): ProviderResponse {
  return {
    model, content, latencyMs,
    usage: { inputTokens: 10, outputTokens: 4, totalCostUsd: cost, costSource: "provider_reported", cachedInputTokens: 2, reasoningTokens: 1 }
  };
}
function descriptor(id: string, provider: ModelDescriptor["provider"] = "openai", pricing = 1): ModelDescriptor {
  return {
    id, provider, displayName: id,
    capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    contextWindow: 128_000, maxOutputTokens: 1_000, privacyClass: "workspace",
    pricing: { inputPerMillionUsd: pricing, outputPerMillionUsd: pricing }, enabled: true,
    health: { available: true, successRate: 1, p50LatencyMs: 10, p95LatencyMs: 20, consecutiveFailures: 0, checkedAt: "2026-09-23T00:00:00Z" }
  };
}
class FakeProvider implements ModelProvider {
  readonly id = "registry";
  readonly calls: ProviderRequest[] = [];
  constructor(
    private readonly handler: (request: ProviderRequest) => ProviderResponse | Promise<ProviderResponse> = (call) => response(call.model),
    private readonly models = ["advisor-a", "advisor-b", "judge", "synthesis"].map((id) => descriptor(id))
  ) {}
  isAvailable() { return true; }
  async listModels() { return this.models; }
  async complete(call: ProviderRequest) { this.calls.push(call); return this.handler(call); }
}
async function executionError(operation: Promise<unknown>): Promise<FusionExecutionError> {
  try { await operation; } catch (error) {
    assert.ok(error instanceof FusionExecutionError);
    return error;
  }
  assert.fail("Expected a metered fusion error");
}

describe("FusionStrategy", () => {
  it("uses catalog estimates without a callback and rejects unaffordable work before calls", async () => {
    const provider = new FakeProvider();
    await assert.rejects(new FusionStrategy(provider).complete({ ...panel, maxBudgetUsd: 0.00001 }, request), /preflight estimate/);
    assert.equal(provider.calls.length, 0);
  });

  it("rejects missing, ambiguous, zero remote, and invalid estimates before calls", async () => {
    for (const models of [[], [descriptor("advisor-a", "openai", 0)],
      [descriptor("advisor-a"), descriptor("advisor-a", "anthropic")]]) {
      const provider = new FakeProvider(undefined, models);
      await assert.rejects(new FusionStrategy(provider).complete(panel, request), /known, finite cost/);
      assert.equal(provider.calls.length, 0);
    }
    for (const value of [undefined, Number.NaN, Infinity, -1]) {
      const provider = new FakeProvider();
      await assert.rejects(new FusionStrategy(provider, () => value).complete(panel, request), /known, finite cost/);
      assert.equal(provider.calls.length, 0);
    }
  });

  it("preserves original task roles, constraints, whitespace, and component identity in synthesis", async () => {
    const original = structuredClone(request);
    const provider = new FakeProvider();
    const result = await new FusionStrategy(provider, () => 0.1).complete(panel, request);
    const judge = provider.calls.find((call) => call.model === "judge")!;
    const synthesis = provider.calls.find((call) => call.model === "synthesis")!;
    assert.deepEqual(judge.messages.slice(0, 2), original.messages);
    assert.deepEqual(synthesis.messages.slice(0, 2), original.messages);
    assert.match(synthesis.messages.at(-1)!.content, /CANDIDATE 1:[\s\S]*Answer from advisor-a/);
    assert.deepEqual(request, original);
    assert.equal(new Set(provider.calls.map((call) => call.idempotencyKey)).size, 4);
    assert.equal(new Set(provider.calls.map((call) => call.cacheKey)).size, 4);
    assert.deepEqual(result.components?.map((item) => item.role), ["advisor", "advisor", "judge", "synthesis"]);
    assert.equal(result.usage.inputTokens, 40);
    assert.equal(result.usage.outputTokens, 16);
    assert.equal(result.usage.cachedInputTokens, 8);
    assert.equal(result.usage.uncachedInputTokens, 32);
    assert.equal(result.usage.reasoningTokens, 4);
    assert.equal(result.usage.totalCostUsd, 0.4);
  });

  it("reserves future output context and does not count a nonexistent judge twice", async () => {
    const estimates: Array<{ model: string; reserved: number }> = [];
    const estimate: FusionCostEstimator = (model, _input, context) => {
      estimates.push({ model, reserved: context.reservedInputTokens });
      return 0.25;
    };
    const provider = new FakeProvider((call) => response(call.model, 0.25));
    await new FusionStrategy(provider, estimate).complete({ ...panel, judgeModel: undefined, maxBudgetUsd: 0.75, confidenceTarget: 0 }, request);
    assert.equal(provider.calls.length, 3);
    assert.deepEqual(estimates.slice(0, 3), [
      { model: "advisor-a", reserved: 0 }, { model: "advisor-b", reserved: 0 }, { model: "synthesis", reserved: 200 }
    ]);
  });

  it("rechecks actual generated prompts before starting another stage", async () => {
    const provider = new FakeProvider((call) => response(call.model, 0.1, "expanded output"));
    const estimate: FusionCostEstimator = (_model, input) => input.messages.some((message) => message.content.includes("expanded output")) ? 2 : 0.1;
    const error = await executionError(new FusionStrategy(provider, estimate).complete({ ...panel, maxBudgetUsd: 1 }, request));
    assert.equal(provider.calls.length, 2);
    assert.match(error.message, /remaining-stage estimate/);
    assert.equal(error.partialResponse.usage.totalCostUsd, 0.2);
    assert.deepEqual(error.unmeteredModels, []);
  });

  it("retains every advisor charge after an asynchronous sibling failure", async () => {
    let slowerSettled = false;
    const provider = new FakeProvider(async (call) => {
      if (call.model === "advisor-a") {
        throw Object.assign(new Error("secret transport detail"), { usage: response(call.model, 0.2).usage, latencyMs: 20 });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      slowerSettled = true;
      return response(call.model, 0.3, "completed", 30);
    });
    const error = await executionError(new FusionStrategy(provider, () => 0.1).complete(panel, request));
    assert.equal(slowerSettled, true);
    assert.equal(provider.calls.length, 2);
    assert.equal(error.partialResponse.usage.totalCostUsd, 0.5);
    assert.deepEqual(error.partialResponse.components?.map((item) => item.routeModel), panel.models);
    assert.equal(error.partialResponse.latencyMs, 30);
    assert.deepEqual(error.unmeteredModels, []);
    assert.doesNotMatch(error.message, /secret transport/);
  });

  it("identifies unknown failed-call charges without treating them as free", async () => {
    const provider = new FakeProvider((call) => {
      if (call.model === "advisor-b") throw new Error("transport unavailable");
      return response(call.model, 0.2);
    });
    const error = await executionError(new FusionStrategy(provider, () => 0.1).complete(panel, request));
    assert.equal(error.partialResponse.usage.totalCostUsd, 0.2);
    assert.equal(error.partialResponse.usage.costSource, "unknown");
    assert.deepEqual(error.unmeteredModels, ["advisor-b"]);
    assert.equal(provider.calls.length, 2);
  });

  it("preserves judge and synthesis failure costs together with all previous calls", async () => {
    for (const failureModel of ["judge", "synthesis"]) {
      const provider = new FakeProvider((call) => {
        if (call.model === failureModel) throw Object.assign(new Error("provider failed"), { response: response(call.model, 0.3, "", 20) });
        return response(call.model, 0.1);
      });
      const error = await executionError(new FusionStrategy(provider, () => 0.1).complete(panel, request));
      assert.equal(error.partialResponse.components?.at(-1)?.role, failureModel);
      assert.ok(Math.abs(error.partialResponse.usage.totalCostUsd - (failureModel === "judge" ? 0.5 : 0.6)) < 1e-10);
      assert.equal(error.partialResponse.latencyMs, failureModel === "judge" ? 30 : 40);
      assert.deepEqual(error.unmeteredModels, []);
    }
  });

  it("preserves over-budget reported charges and starts no later stage", async () => {
    const provider = new FakeProvider((call) => response(call.model, 0.8));
    const error = await executionError(new FusionStrategy(provider, () => 0.1).complete({ ...panel, maxBudgetUsd: 1 }, request));
    assert.equal(provider.calls.length, 2);
    assert.equal(error.partialResponse.usage.totalCostUsd, 1.6);
    assert.match(error.message, /reported cost/);
  });

  it("early-stops only on a valid judge and counts the slowest advisor latency", async () => {
    for (const winner of [0, 0.5]) {
      const provider = new FakeProvider((call) => response(call.model, 0.1,
        call.model === "judge" ? JSON.stringify({ winner, confidence: 0.99 }) : call.model,
        call.model === "advisor-b" ? 80 : 10));
      const result = await new FusionStrategy(provider, () => 0.1).complete(panel, request);
      assert.equal(provider.calls.length, winner === 0 ? 3 : 4);
      assert.equal(result.latencyMs, winner === 0 ? 90 : 100);
    }
    const malformed = new FakeProvider();
    await new FusionStrategy(malformed, () => 0.1).complete({ ...panel, confidenceTarget: 0 }, request);
    assert.equal(malformed.calls.length, 4);
  });

  it("permits confirmed subscription panels with a zero cash budget and preserves that cost source", async () => {
    const models = ["advisor-a", "advisor-b", "judge", "synthesis"].map((id) => ({
      ...descriptor(id, "codex", 30), metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" }
    }));
    const provider = new FakeProvider((call) => ({ ...response(call.model, 1e-12), usage: {
      ...response(call.model, 1e-12).usage, costSource: "subscription_included" as ProviderUsage["costSource"]
    } }), models);
    const result = await new FusionStrategy(provider).complete({ ...panel, maxBudgetUsd: 0 }, request);
    assert.equal(provider.calls.length, 4);
    assert.equal(result.usage.costSource, "subscription_included");
    assert.equal(result.usage.totalCostUsd, 4e-12);
  });

  it("recognizes explicit local zero cash usage while retaining unknown remote metering", async () => {
    for (const local of [true, false]) {
      const models = ["advisor-a", "advisor-b", "judge", "synthesis"].map((id) => descriptor(id, local ? "local" : "openai", local ? 0 : 1));
      const provider = new FakeProvider((call) => ({ ...response(call.model, 0), usage: {
        ...response(call.model, 0).usage, costSource: "unknown"
      } }), models);
      if (local) {
        const result = await new FusionStrategy(provider).complete({ ...panel, maxBudgetUsd: 0 }, request);
        assert.equal(result.usage.totalCostUsd, 0);
        assert.equal(result.usage.costSource, "catalog_estimate");
      } else {
        const error = await executionError(new FusionStrategy(provider).complete(panel, request));
        assert.equal(error.partialResponse.usage.costSource, "unknown");
        assert.equal(provider.calls.length, 2);
      }
    }
  });
});
