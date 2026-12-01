import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  ModelDescriptor,
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import { meterProviderUsage, ProviderRegistry } from "./provider-registry.js";
import type { RetentionCanaryDiagnostic } from "../context/retention-canary.js";

describe("ProviderRegistry economics", () => {
  it("preserves explicit zero subscription cash while still pricing API-equivalent usage", () => {
    const priced = model({ inputPerMillionUsd: 5, outputPerMillionUsd: 30 });
    const subscription: ModelDescriptor = { ...priced, provider: "codex",
      metadata: { billingMode: "subscription", modelSelection: "explicit" } };
    const usage = { inputTokens: 1_000, outputTokens: 200, cachedInputTokens: 600,
      totalCostUsd: 0, costSource: "subscription_included" as const };

    for (const provider of ["codex", "antigravity"]) {
      const included = meterProviderUsage(usage, { ...subscription, provider });
      assert.equal(included.totalCostUsd, 0, provider);
      assert.equal(included.costSource, "subscription_included", provider);
      assert.equal(included.uncachedInputTokens, 400, provider);
    }

    const apiEquivalent = meterProviderUsage(usage, priced);
    assert.equal(apiEquivalent.totalCostUsd, 0.011);
    assert.equal(apiEquivalent.costSource, "catalog_estimate");

    assert.equal(meterProviderUsage(usage, { ...subscription, provider: "openai" }).totalCostUsd, 0.011,
      "subscription metadata cannot make a metered API route free");

    const positive = meterProviderUsage({ ...usage, totalCostUsd: 0.25 }, subscription);
    assert.equal(positive.totalCostUsd, 0.25);
    assert.equal(positive.costSource, "subscription_included");
  });

  it("prices cache reads, writes, uncached input, and output separately", () => {
    const usage = meterProviderUsage(
      {
        inputTokens: 1_000,
        outputTokens: 200,
        cachedInputTokens: 600,
        cacheWriteInputTokens: 100,
        totalCostUsd: 0
      },
      model({
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 30,
        cacheReadPerMillionUsd: 0.5,
        cacheWritePerMillionUsd: 6.25
      })
    );

    assert.equal(usage.uncachedInputTokens, 300);
    assert.equal(usage.totalCostUsd, 0.008425);
    assert.equal(usage.costSource, "catalog_estimate");
  });

  it("preserves trusted prices when provider discovery reports zero", async () => {
    const provider = fakeProvider();
    const registry = new ProviderRegistry([provider]);
    registry.seedModels([
      model({
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 6,
        cacheReadPerMillionUsd: 0.1
      })
    ]);

    await registry.refreshModels();
    const discovered = registry.descriptor("gpt-5.6-luna", "openai");
    assert.equal(discovered?.contextWindow, 1_050_000);
    assert.equal(discovered?.pricing.inputPerMillionUsd, 1);
    assert.equal(discovered?.pricing.outputPerMillionUsd, 6);

    const response = await registry.complete("openai", {
      model: "gpt-5.6-luna",
      messages: [{ role: "user", content: "hello" }]
    });
    assert.equal(response.usage.costSource, "catalog_estimate");
    assert.ok(Math.abs(response.usage.totalCostUsd - 0.00013) < 1e-12);
  });

  it("uses live endpoint limits instead of a larger stale catalog estimate", async () => {
    const live = {
      ...model({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 }),
      id: "orchize-qwen3.5-4b:q4_k_m",
      provider: "local",
      contextWindow: 8_192,
      maxOutputTokens: 2_048
    };
    const registry = new ProviderRegistry([
      {
        id: "local",
        isAvailable: () => true,
        listModels: async () => [live],
        complete: async () => {
          throw new Error("not used");
        }
      }
    ]);
    registry.seedModels([
      {
        ...live,
        contextWindow: 32_000,
        maxOutputTokens: 16_000
      },
      {
        ...live,
        id: "local-code",
        displayName: "Stale local alias"
      }
    ]);

    await registry.refreshProviderModels("local");

    const descriptor = registry.descriptor(live.id, "local");
    assert.equal(descriptor?.contextWindow, 8_192);
    assert.equal(descriptor?.maxOutputTokens, 2_048);
    assert.equal(registry.descriptor("local-code", "local"), undefined);
  });

  it("never requests more output than the live model advertises", async () => {
    let receivedMaxTokens: number | undefined;
    const live = {
      ...model({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 }),
      id: "orchize-qwen3.5-4b:q4_k_m",
      provider: "local",
      contextWindow: 8_192,
      maxOutputTokens: 2_048
    };
    const registry = new ProviderRegistry([
      {
        id: "local",
        isAvailable: () => true,
        listModels: async () => [live],
        complete: async (request) => {
          receivedMaxTokens = request.maxTokens;
          return {
            model: request.model,
            content: "ok",
            usage: { inputTokens: 1, outputTokens: 1, totalCostUsd: 0 },
            latencyMs: 1
          };
        }
      }
    ]);
    await registry.refreshProviderModels("local");

    await registry.complete("local", {
      model: live.id,
      messages: [{ role: "user", content: "Build a small project." }],
      maxTokens: 8_000
    });

    assert.equal(receivedMaxTokens, 2_048);
  });

  it("meters FIM candidates with catalog pricing", async () => {
    const priced = {
      ...model({ inputPerMillionUsd: 1, outputPerMillionUsd: 2 }),
      capabilities: {
        ...model({ inputPerMillionUsd: 1, outputPerMillionUsd: 2 }).capabilities,
        fim: true
      }
    };
    const registry = new ProviderRegistry([
      {
        id: "openai",
        isAvailable: () => true,
        listModels: async () => [priced],
        complete: async () => {
          throw new Error("not used");
        },
        completeFim: async () => [
          {
            text: "return value;",
            model: priced.id,
            provider: "openai",
            score: 1,
            latencyMs: 10,
            totalCostUsd: 0,
            cacheHit: false,
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              totalCostUsd: 0
            }
          }
        ]
      }
    ]);
    registry.seedModels([priced]);

    const [candidate] = await registry.completeFim(
      "openai",
      {
        id: "fim-price-test",
        languageId: "javascript",
        filePath: "src/app.js",
        prefix: "const value = ",
        suffix: ";",
        cursorOffset: 14,
        maxTokens: 32,
        privacyClass: "workspace"
      },
      priced.id
    );

    assert.ok(Math.abs((candidate?.totalCostUsd ?? 0) - 0.00014) < 1e-12);
    assert.equal(candidate?.usage?.costSource, "catalog_estimate");
  });

  it("passes exact model and effort variants across consecutive subscription steps", async () => {
    const requests: ProviderRequest[] = [];
    const base: ModelDescriptor = {
      ...model({ inputPerMillionUsd: 0.000001, outputPerMillionUsd: 0.000001 }),
      provider: "codex",
      id: "live-model",
      metadata: { billingMode: "subscription", modelSelection: "explicit" },
      supportedReasoningEfforts: ["low", "high"]
    };
    const registry = new ProviderRegistry([{
      id: "codex",
      isAvailable: () => true,
      listModels: async () => [base, ...(["low", "high"] as const).map(effort => ({
        ...base,
        id: `live-model-${effort}`,
        baseModelId: base.id,
        executionSettings: { reasoningEffort: effort }
      }))],
      complete: async request => {
        requests.push(request);
        return {
          model: request.model,
          content: "ok",
          usage: { inputTokens: 1, outputTokens: 1, totalCostUsd: 0, costSource: "subscription_included" },
          latencyMs: 1
        };
      }
    }]);
    await registry.refreshProviderModels("codex");
    const messages = [{ role: "user" as const, content: "Preserve the complete task context." }];
    for (const effort of ["high", "low"] as const) {
      const response = await registry.complete("codex", { model: `live-model-${effort}`, messages });
      assert.equal(response.usage.costSource, "subscription_included");
      assert.equal(response.usage.totalCostUsd, 0);
    }
    assert.deepEqual(requests.map(request => [request.model, request.executionSettings?.reasoningEffort]), [
      ["live-model", "high"], ["live-model", "low"]
    ]);
    assert.equal(requests[0]?.messages, messages);
    assert.equal(requests[1]?.messages, messages);
    await assert.rejects(() => registry.complete("codex", {
      model: "live-model", messages, executionSettings: { reasoningEffort: "max" }
    }), /does not support/);
    await assert.rejects(() => registry.complete("codex", {
      model: "live-model-high", messages, executionSettings: { reasoningEffort: "low" }
    }), /conflicts/);
    assert.equal(requests.length, 2);
  });

  it("removes subscription models and effort routes missing from the refreshed catalog", async () => {
    const base: ModelDescriptor = { ...model({ inputPerMillionUsd: 1, outputPerMillionUsd: 1 }), provider: "codex" };
    let catalog = [base, { ...base, id: "retired-model" }];
    const registry = new ProviderRegistry([{
      id: "codex", isAvailable: () => true, listModels: async () => catalog,
      complete: async () => { throw new Error("not used"); }
    }]);
    await registry.refreshProviderModels("codex");
    assert.ok(registry.descriptor("retired-model", "codex"));
    catalog = [base];
    await registry.refreshProviderModels("codex");
    assert.equal(registry.descriptor("retired-model", "codex"), undefined);
    assert.ok(registry.descriptor(base.id, "codex"));
  });
});

function fakeProvider(): ProviderAdapter {
  return {
    id: "openai",
    isAvailable: () => true,
    listModels: async () => [
      {
        ...model({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 }),
        contextWindow: 1_050_000,
        metadata: { source: "provider_models_api" }
      }
    ],
    complete: async (_request: ProviderRequest): Promise<ProviderResponse> => ({
      model: "gpt-5.6-luna",
      content: "ok",
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 0
      },
      latencyMs: 5
    })
  };
}

function model(pricing: ModelDescriptor["pricing"]): ModelDescriptor {
  return {
    id: "gpt-5.6-luna",
    provider: "openai",
    displayName: "GPT-5.6 Luna",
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
    pricing,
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

describe("ProviderRegistry instruction-retention diagnostic", () => {
  it("injects only for an explicit prose experiment and strips the assembled final prefix", async () => {
    const calls: ProviderRequest[] = [];
    const raw = { executionControls: { reasoningEffort: "low" } };
    const registry = new ProviderRegistry([{
      id: "test", isAvailable: () => true, listModels: async () => [],
      complete: async request => {
        calls.push(request);
        // ProviderAdapter returns assembled content, not a streaming iterator.
        const content = ["Jaco", "bi speak", "ing,", "\nA complete answer."].join("");
        return { model: request.model, content, raw, usage: { inputTokens: 20, outputTokens: 10, totalCostUsd: 0 }, latencyMs: 1 };
      }
    }]);
    const request: ProviderRequest = {
      model: "test-model", responseFormat: "text",
      executionSettings: { reasoningEffort: "low" },
      messages: [{ role: "system", content: "Original rules." }, { role: "user", content: "Explain in prose." }]
    };
    const normal = await registry.complete("test", request);
    assert.equal(normal.content, "Jacobi speaking,\nA complete answer.");
    assert.equal(normal.raw, raw);
    assert.equal(calls[0]?.messages, request.messages);

    const result = await registry.complete("test", request, { retentionCanary: { mode: "apply", output: "prose" } });
    assert.equal(result.content, "\nA complete answer.");
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.messages.length, request.messages.length + 1);
    assert.equal(calls[1]?.messages[0], request.messages[0]);
    assert.equal(calls[1]?.messages[1], request.messages[1]);
    assert.equal(calls[1]?.executionSettings?.reasoningEffort, "low");
    assert.equal((result.raw as { providerResponse: unknown }).providerResponse, raw);
    const diagnostic = (result.raw as { retentionCanary: RetentionCanaryDiagnostic }).retentionCanary;
    assert.equal(diagnostic.status, "leading_marker");
    assert.equal(diagnostic.qualityInference, "none");
  });

  it("does not retry, escalate effort or open the circuit when an instructed marker is absent", async () => {
    const calls: ProviderRequest[] = [];
    const registry = new ProviderRegistry([{
      id: "test", isAvailable: () => true, listModels: async () => [],
      complete: async request => {
        calls.push(request);
        return { model: request.model, content: "Plain answer without marker.", usage: { inputTokens: 1, outputTokens: 1, totalCostUsd: 0 }, latencyMs: 1 };
      }
    }]);
    for (let turn = 0; turn < 5; turn++) {
      const result = await registry.complete("test", {
        model: "economical", responseFormat: "text", executionSettings: { reasoningEffort: "low" },
        messages: [{ role: "user", content: "Explain in prose." }]
      }, { retentionCanary: { mode: "apply", output: "prose" } });
      const diagnostic = (result.raw as { retentionCanary: RetentionCanaryDiagnostic }).retentionCanary;
      assert.equal(diagnostic.status, "absent");
      assert.equal(diagnostic.instructed, true);
      assert.equal(result.content, "Plain answer without marker.");
    }
    assert.equal(calls.length, 5);
    assert.ok(calls.every(call => call.model === "economical" && call.executionSettings?.reasoningEffort === "low"));
  });

  it("keeps structured requests and tool results untouched under an opt-in", async () => {
    let received: ProviderRequest | undefined;
    const toolCalls = [{ id: "call", name: "test", arguments: { value: "Jacobi speaking," } }];
    const registry = new ProviderRegistry([{
      id: "test", isAvailable: () => true, listModels: async () => [],
      complete: async request => {
        received = request;
        return { model: request.model, content: '{"message":"Jacobi speaking,"}', toolCalls, usage: { inputTokens: 1, outputTokens: 1, totalCostUsd: 0 }, latencyMs: 1 };
      }
    }]);
    const request: ProviderRequest = { model: "test", responseFormat: "json", messages: [{ role: "user", content: "Return JSON." }] };
    const result = await registry.complete("test", request, { retentionCanary: { mode: "apply", output: "prose" } });
    assert.equal(received?.messages, request.messages);
    assert.equal(result.content, '{"message":"Jacobi speaking,"}');
    assert.equal(result.toolCalls, toolCalls);
    assert.equal((result.raw as { retentionCanary: RetentionCanaryDiagnostic }).retentionCanary.status, "skipped");
  });
});
