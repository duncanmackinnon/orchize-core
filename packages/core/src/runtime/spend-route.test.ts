import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTask, ModelDescriptor, ProviderAdapter, ProviderRequest, ProviderResponse } from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { MockProvider } from "../providers/mock-provider.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { RegistryProvider } from "../providers/registry-provider.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { RouterRuntime } from "./router-runtime.js";

test("zero-cash dispatch requires enforced subscription billing and rechecks fallback routes", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-spend-route-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "test.sqlite"));
  t.after(async () => {
    telemetry.close();
    assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir(), "orchize-spend-route-")));
    await rm(directory, { recursive: true, force: true });
  });
  const template = (await new MockProvider().listModels())[0]!;
  const config = { dataDir: directory, runtimeDir: directory, maxTaskBudgetUsd: 0,
    spendLimits: { dailyUsd: 0, monthlyUsd: 0 }, models: { cheap: "test", mid: "test", frontier: "test", judge: "test" } } as RouterConfig;
  for (const scenario of [
    { provider: "codex", allowed: true },
    { provider: "antigravity", allowed: true },
    { provider: "local", allowed: true },
    { provider: "openai", allowed: false },
    { provider: "codex", enforced: false, allowed: false },
    { provider: "antigravity", available: false, allowed: false },
    { provider: "codex", metadata: {}, allowed: false },
    { provider: "codex", metadata: { billingMode: "subscription" }, allowed: false }
  ]) {
    let calls = 0;
    const descriptor: ModelDescriptor = { ...template, id: "test", provider: scenario.provider,
      pricing: { inputPerMillionUsd: 0.000001, outputPerMillionUsd: 0.000001 },
      metadata: scenario.metadata ?? { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" } };
    const adapter: ProviderAdapter = { id: scenario.provider, isAvailable: () => scenario.available !== false,
      supportsSubscriptionOnlyExecution: () => scenario.enforced !== false, listModels: async () => [descriptor],
      complete: async request => { calls++; return { model: request.model, content: "test output", latencyMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, totalCostUsd: 0, costSource: "subscription_included" } }; } };
    const registry = new ProviderRegistry([adapter]);
    registry.seedModels([descriptor]);
    const runtime = new RouterRuntime(config, new RegistryProvider(registry, scenario.provider), [], telemetry, registry);
    const dispatch = runtime as unknown as { executeCurrentRoute(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> };
    const task = { id: "zero-cash", costUsd: 0, budget: { maxCostUsd: 0 },
      originalPrompt: "Draft a welcome note", routePlan: { modelStrategy: "single_model",
        models: [{ id: "test", provider: scenario.provider, role: "primary" }] } } as AgentTask;
    const invoke = () => dispatch.executeCurrentRoute(task, { messages: [{ role: "user", content: "Welcome" }] }, "test");
    if (scenario.allowed) {
      const response = await invoke();
      assert.equal(response.content, "test output");
      if (scenario.provider === "codex" || scenario.provider === "antigravity") {
        assert.equal(response.usage.totalCostUsd, 0, "subscription opportunity prices must never become cash charges");
        assert.equal(response.usage.costSource, "subscription_included");
      }
      assert.equal(calls, 1);
      task.routePlan!.models[0]!.provider = "openai";
      await assert.rejects(async () => invoke(), /spend envelope is exhausted/);
      assert.equal(calls, 1, "a fallback cannot bypass the zero-cash boundary");
    } else {
      await assert.rejects(async () => invoke(), /spend envelope is exhausted/);
      assert.equal(calls, 0, JSON.stringify(scenario));
    }
  }
});
