import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentTask,
  BenchmarkCalibrationCampaign,
  BenchmarkObservation,
  CapacitySource,
  ModelDescriptor
} from "@orchize/contracts";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { BenchmarkEconomicsEstimator } from "./benchmark-economics.js";

describe("benchmark economics", () => {
  it("prices local execution from measured wall time without inventing API spend", async () => {
    const store = await openStore();
    const providers = new ProviderRegistry();
    providers.seedModels([descriptor("local", "qwen", 0, 0, { local: true })]);
    await store.saveTask(run("local-run"));
    await store.recordModelCharge(charge("local-run", "local", "qwen", 0, "unknown"));
    const estimator = new BenchmarkEconomicsEstimator(
      providers,
      store,
      undefined,
      0.1
    );

    const result = estimator.estimate({
      runId: "local-run",
      latencyMs: 3_600,
      incrementalCostUsd: 0
    });

    assert.equal(result.incrementalCostUsd, 0);
    assert.equal(result.economicCostBasis, "local_compute_estimate");
    assert.equal(result.economicCostUsd, 0.0001);
    assert.equal(result.apiEquivalentCostUsd, undefined);
    assert.match(result.costAssumptions?.[0] ?? "", /\$0\.1000 per hour/);
    store.close();
  });

  it("keeps subscription spend, opportunity cost, and API displacement separate", async () => {
    const store = await openStore();
    const providers = new ProviderRegistry();
    providers.seedModels([
      descriptor("codex", "subscription-auto", 8, 8, {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost"
      })
    ]);
    await store.saveTask(run("codex-run"));
    await store.recordModelCharge({
      ...charge(
        "codex-run",
        "codex",
        "subscription-auto",
        1e-12,
        "subscription_included"
      ),
      inputTokens: 1_000,
      cachedInputTokens: 200,
      uncachedInputTokens: 800,
      outputTokens: 100
    });
    const source: CapacitySource = {
      id: "capacity:codex",
      name: "Codex subscription",
      kind: "subscription_seat",
      integrationMode: "extension_bridge",
      provider: "openai",
      paidBy: "user",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: ["test_repair"],
      domains: ["software"],
      privacyClass: "workspace",
      supportsAutomation: true,
      canExecuteProgrammatically: true,
      humanInLoopRequired: false,
      enabled: true,
      metadata: {
        executionProvider: "codex",
        apiEquivalentPricing: {
          inputPerMillionUsd: 1.75,
          cachedInputPerMillionUsd: 0.175,
          outputPerMillionUsd: 14
        }
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const estimator = new BenchmarkEconomicsEstimator(
      providers,
      store,
      { listSources: () => [source] } as never
    );

    const result = estimator.estimate({
      runId: "codex-run",
      latencyMs: 5_000,
      incrementalCostUsd: 1e-12
    });

    assert.equal(result.incrementalCostUsd, 1e-12);
    assert.equal(result.economicCostBasis, "subscription_capacity_estimate");
    assert.equal(result.economicCostUsd, 0.0088);
    assert.equal(result.apiEquivalentCostUsd, 0.002835);
    store.close();
  });

  it("recovers local compute economics from a legacy aggregate fusion charge", async () => {
    const store = await openStore();
    const providers = new ProviderRegistry();
    providers.seedModels([
      descriptor("local", "qwen-a", 0, 0, { local: true }),
      descriptor("local", "qwen-b", 0, 0, { local: true })
    ]);
    const task = run("legacy-local-panel");
    task.routePlan = {
      models: [
        { provider: "local", id: "qwen-a", role: "advisor" },
        { provider: "local", id: "qwen-b", role: "advisor" },
        { provider: "local", id: "qwen-a", role: "judge" }
      ]
    } as AgentTask["routePlan"];
    await store.saveTask(task);
    await store.recordModelCharge(
      charge(
        task.id,
        "registry",
        "qwen-a + qwen-b",
        0,
        "catalog_estimate"
      )
    );
    const estimator = new BenchmarkEconomicsEstimator(
      providers,
      store,
      undefined,
      0.1
    );

    const result = estimator.estimate({
      runId: task.id,
      latencyMs: 129_600,
      incrementalCostUsd: 0
    });

    assert.equal(result.economicCostBasis, "local_compute_estimate");
    assert.equal(result.economicCostUsd, 0.0036);
    assert.match(
      result.costAssumptions?.join(" ") ?? "",
      /legacy aggregate fusion charge.*all-local route plan/i
    );
    store.close();
  });

  it("backfills stored panel observations and campaign coverage idempotently", async () => {
    const store = await openStore();
    const providers = new ProviderRegistry();
    providers.seedModels([descriptor("local", "qwen", 0, 0, { local: true })]);
    const task = run("stored-panel-run");
    task.routePlan = {
      models: [{ provider: "local", id: "qwen", role: "advisor" }]
    } as AgentTask["routePlan"];
    await store.saveTask(task);
    await store.recordModelCharge(
      charge(task.id, "registry", "legacy-panel", 0, "catalog_estimate")
    );
    const observation: BenchmarkObservation = {
      id: "stored-panel-observation",
      campaignId: "stored-panel-campaign",
      suiteId: "suite",
      caseId: "case",
      runId: task.id,
      taskType: "test_repair",
      capabilityDomains: ["software_engineering", "test_repair", "tool_use"],
      modelOrPanel: "legacy-panel",
      strategy: "fusion_panel",
      contextStrategies: [],
      providerSequence: ["local"],
      agentRoles: ["controller"],
      inputTokens: 1_000,
      outputTokens: 100,
      incrementalCostUsd: 0,
      totalCostUsd: 0,
      economicCostBasis: "unknown",
      latencyMs: 129_600,
      turns: 1,
      toolCalls: 1,
      approvals: 0,
      retries: 0,
      passFail: true,
      score: 1,
      verificationFailures: 0,
      evidenceEligible: true,
      environmentHash: "environment",
      promptHash: "prompt",
      modelHash: "model",
      harnessVersion: "2.3.0",
      timestamp: new Date().toISOString()
    };
    await store.saveBenchmarkObservation(observation);
    const campaign: BenchmarkCalibrationCampaign = {
      id: "stored-panel-campaign",
      status: "completed",
      plan: {
        suiteId: "suite",
        suiteName: "Suite",
        taskType: "test_repair",
        caseCount: 1,
        targets: [],
        totalRuns: 1,
        maxBudgetUsd: 1,
        perRunBudgetUsd: 1,
        ready: true,
        blockers: [],
        warnings: []
      },
      completedRuns: 1,
      passedRuns: 1,
      costUsd: 0,
      economicCostUsd: 0,
      apiEquivalentCostUsd: 0,
      observationIds: [observation.id],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    };
    await store.saveBenchmarkCampaign(campaign);
    const estimator = new BenchmarkEconomicsEstimator(
      providers,
      store,
      undefined,
      0.1
    );

    assert.deepEqual(await estimator.reconcileStoredObservations(), {
      observationsUpdated: 1,
      campaignsUpdated: 1
    });
    const storedObservation = store.listBenchmarkObservations().find(
      (candidate) => candidate.id === observation.id
    );
    assert.equal(storedObservation?.economicCostUsd, 0.0036);
    assert.equal(storedObservation?.economicCostBasis, "local_compute_estimate");
    const storedCampaign = store.listBenchmarkCampaigns().find(
      (candidate) => candidate.id === campaign.id
    );
    assert.equal(storedCampaign?.economicCostUsd, 0.0036);
    assert.equal(storedCampaign?.economicRuns, 1);
    assert.equal(storedCampaign?.apiEquivalentRuns, 0);
    assert.deepEqual(await estimator.reconcileStoredObservations(), {
      observationsUpdated: 0,
      campaignsUpdated: 0
    });
    store.close();
  });
});

async function openStore(): Promise<TelemetryStore> {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-benchmark-economics-"));
  return TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
}

function descriptor(
  provider: string,
  id: string,
  inputPerMillionUsd: number,
  outputPerMillionUsd: number,
  metadata: Record<string, unknown>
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
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      consecutiveFailures: 0,
      checkedAt: new Date().toISOString()
    },
    enabled: true,
    metadata
  };
}

function charge(
  runId: string,
  provider: string,
  model: string,
  totalCostUsd: number,
  costSource: "provider_reported" | "catalog_estimate" | "subscription_included" | "unknown"
) {
  return {
    id: `${runId}:${model}`,
    runId,
    idempotencyKey: `${runId}:charge`,
    provider,
    model,
    inputTokens: 1_000,
    outputTokens: 100,
    totalCostUsd,
    costSource,
    createdAt: new Date().toISOString()
  };
}

function run(id: string): AgentTask {
  const now = new Date().toISOString();
  return {
    id,
    prompt: "benchmark",
    originalPrompt: "benchmark",
    status: "running",
    trustPreset: "workspace_write",
    environmentKind: "snapshot",
    integrationMode: "none",
    budget: {
      maxCostUsd: 1,
      maxInputTokens: 100_000,
      maxOutputTokens: 10_000,
      maxTurns: 10,
      maxToolCalls: 20,
      maxWallTimeMs: 60_000
    },
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    turns: 0,
    toolCalls: 0,
    retryCount: 0,
    controllerRole: "controller",
    activeRoles: ["controller"],
    createdAt: now,
    updatedAt: now
  };
}
