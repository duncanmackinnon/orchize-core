import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentTask,
  BenchmarkObservation,
  CapacityProviderMeasurement,
  CapacitySource,
  CapacityUsageObservation,
  FusionPanel,
  GatewayUsageObservation,
  RunEvent,
  ToolInvocation
} from "@orchize/contracts";
import { TelemetryStore } from "./telemetry-store.js";
import { OutcomeCompiler } from "../outcomes/outcome-compiler.js";

describe("TelemetryStore durability", () => {
  it("persists the outcome graph, ledger lineage, assessment, and linked observations", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-outcome-store-"));
    const file = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(file);
    const outcome = new OutcomeCompiler().compile({
      prompt: "Produce a launch decision memo",
      workspaceId: "workspace-1",
      permittedProviderIds: []
    });
    outcome.status = "running";
    await first.saveOutcome(outcome);
    const node = outcome.graph.nodes[0]!;
    const attempt = {
      id: "attempt-1",
      outcomeId: outcome.id,
      workNodeId: node.id,
      sequence: 1,
      executor: "deterministic" as const,
      executorId: "fixture",
      inputArtifactIds: [],
      inputHashes: [],
      status: "succeeded" as const,
      cashUsd: 0,
      humanMinutes: 0.25,
      startedAt: outcome.createdAt,
      completedAt: outcome.updatedAt,
      resultArtifactIds: ["artifact-1"],
      verificationIds: ["verification-1"]
    };
    await first.saveExecutionAttempt(attempt);
    await first.saveOutcomeArtifact({
      id: "artifact-1",
      outcomeId: outcome.id,
      producingNodeId: node.id,
      producingAttemptId: attempt.id,
      kind: "document",
      mimeType: "text/markdown",
      contentHash: "a".repeat(64),
      cacheKey: "cache-1",
      dataPolicyFingerprint: "policy-1",
      sizeBytes: 42,
      localTreasuryId: "artifact-1",
      provenance: "deterministic",
      sourceReferences: [],
      verificationState: "verified",
      verificationIds: ["verification-1"],
      createdAt: outcome.createdAt
    });
    await first.saveVerification({
      id: "verification-1",
      outcomeId: outcome.id,
      workNodeId: node.id,
      attemptId: attempt.id,
      verifierId: node.verifierChain[0]!.id,
      kind: node.verifierChain[0]!.kind,
      status: "passed",
      summary: "hash verified",
      evidenceArtifactIds: ["artifact-1"],
      observedAt: outcome.updatedAt
    });
    await first.saveEconomicObservation({
      id: "economic-1",
      outcomeId: outcome.id,
      workNodeId: node.id,
      attemptId: attempt.id,
      metric: "human_minutes",
      basis: "observed",
      value: 0.25,
      unit: "minutes",
      source: "fixture",
      observedAt: outcome.updatedAt
    });
    const assessment = {
      id: "assessment-1",
      outcomeId: outcome.id,
      graphRevision: outcome.graph.revision,
      idempotencyKey: "assessment-fixture-1",
      status: "accepted" as const,
      activeReviewMinutes: 1,
      reworkMinutes: 0,
      assessor: "tester",
      assessedAt: outcome.updatedAt
    };
    await first.saveOutcomeAssessment(assessment);
    await first.appendOutcomeEvent({
      id: "outcome-event-1",
      outcomeId: outcome.id,
      sequence: 1,
      graphRevision: 1,
      type: "fixture.completed",
      payload: { artifactId: "artifact-1" },
      timestamp: outcome.updatedAt
    });
    first.close();

    const second = await TelemetryStore.open(file);
    assert.equal(second.getOutcome(outcome.id)?.status, "running");
    assert.equal(second.getOutcomeGraph(outcome.id, 1)?.nodes.length, outcome.graph.nodes.length);
    assert.equal(second.listExecutionAttempts(outcome.id)[0]?.id, attempt.id);
    assert.equal(second.listOutcomeArtifacts(outcome.id)[0]?.localTreasuryId, "artifact-1");
    assert.equal(second.listVerifications(outcome.id)[0]?.status, "passed");
    assert.equal(second.listEconomicObservations(outcome.id)[0]?.attemptId, attempt.id);
    assert.equal(second.listOutcomeEvents(outcome.id)[0]?.graphRevision, 1);
    second.close();
  });

  it("replays a partially marked outcome migration idempotently", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-migration-replay-"));
    const file = path.join(directory, "telemetry.sqlite");
    const initialized = await TelemetryStore.open(file);
    initialized.close();
    const raw = new DatabaseSync(file);
    raw.exec("DELETE FROM schema_migrations WHERE version = 14");
    raw.close();
    const recovered = await TelemetryStore.open(file);
    const outcome = new OutcomeCompiler().compile({ prompt: "Produce a result" });
    await recovered.saveOutcome(outcome);
    assert.equal(recovered.getOutcome(outcome.id)?.graph.revision, 1);
    recovered.close();
  });

  it("recovers runs, events, checkpoints, and completed idempotent actions", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-store-"));
    const file = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(file);
    const run = sampleRun();
    await first.saveTask(run);
    const event: RunEvent = {
      id: "event-1",
      runId: run.id,
      sequence: 1,
      type: "run.submitted",
      payload: { status: run.status },
      timestamp: run.createdAt
    };
    await first.appendRunEvent(event);
    await first.saveCheckpoint({
      id: "checkpoint-1",
      runId: run.id,
      eventSequence: 1,
      state: run,
      createdAt: run.createdAt
    });
    const invocation: ToolInvocation = {
      id: "tool-1",
      runId: run.id,
      stepId: "step-1",
      tool: "read_file",
      args: { path: "a.ts" },
      idempotencyKey: `${run.id}:read`,
      definitionVersion: 1,
      requestedBy: "controller",
      status: "completed",
      createdAt: run.createdAt,
      completedAt: run.createdAt,
      result: {
        requestId: "tool-1",
        taskId: run.id,
        ok: true,
        output: "content"
      }
    };
    await first.saveToolInvocation(invocation);
    first.close();

    const second = await TelemetryStore.open(file);
    assert.equal(second.getRun(run.id)?.originalPrompt, run.originalPrompt);
    assert.equal(second.listRunEvents(run.id).length, 1);
    assert.equal(second.latestCheckpoint(run.id)?.eventSequence, 1);
    assert.equal(
      second.getToolInvocationByIdempotencyKey(`${run.id}:read`)?.result
        ?.output,
      "content"
    );
    second.close();
  });

  it("does not qualify undersampled routes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    await store.saveBenchmarkResult({
      id: "result-1",
      benchmarkName: "suite",
      taskId: "case",
      taskType: "test_repair",
      modelOrPanel: "cheap",
      strategy: "single_model",
      inputTokens: 1,
      outputTokens: 1,
      totalCostUsd: 0.01,
      latencyMs: 10,
      passFail: true,
      score: 1,
      timestamp: new Date().toISOString()
    });
    const profile = store.listBenchmarkProfiles()[0]!;
    await assert.rejects(
      store.setProfileUsable(profile.id, true),
      /at least five/
    );
    store.close();
  });

  it("never promotes exact-output smoke diagnostics as functional evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 10; index += 1) {
      await store.saveBenchmarkResult({
        id: `smoke-${index}`,
        benchmarkName: "provider smoke",
        taskId: `reply-exactly-${index}`,
        taskType: "test_repair",
        modelOrPanel: "cheap",
        strategy: "single_model",
        inputTokens: 1,
        outputTokens: 1,
        totalCostUsd: 0.01,
        latencyMs: 10,
        passFail: true,
        score: 1,
        timestamp: new Date(Date.now() + index).toISOString()
      });
    }
    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.evidenceSource, "smoke_legacy");
    assert.equal(profile.qualificationStatus, "smoke_only");
    assert.equal(profile.usableByRouter, false);
    await assert.rejects(
      store.setProfileUsable(profile.id, true),
      /functional benchmark samples/
    );
    store.close();
  });

  it("does not qualify successful routes with unknown or zero cost", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 10; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `zero-cost-${index}`,
          caseId: `case-${index}`,
          taskType: "business_analysis",
          modelOrPanel: "unknown-price-model",
          totalCostUsd: 0,
          timestamp: new Date(Date.now() + index).toISOString()
        })
      );
    }
    const profile = store.listBenchmarkProfiles()[0]!;
    assert.ok(profile.successLowerBound >= 0.6);
    await assert.rejects(
      store.setProfileUsable(profile.id, true),
      /known comparable task economics/
    );
    store.close();
  });

  it("qualifies zero-API local outcomes only with explicit compute economics", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-local-economics-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `local-economic-${index}`,
          caseId: `case-${index}`,
          taskType: "test_repair",
          modelOrPanel: "local:qwen",
          totalCostUsd: 0,
          economicCostUsd: 0.0005,
          economicCostBasis: "local_compute_estimate",
          timestamp: new Date(Date.now() + index).toISOString()
        })
      );
    }

    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.economicSampleSize, 6);
    assert.equal(profile.pricedSampleSize, 6);
    assert.equal(profile.medianIncrementalCostUsd, 0);
    assert.equal(profile.medianCostUsd, 0.0005);
    assert.deepEqual(profile.economicCostBases, ["local_compute_estimate"]);
    assert.equal(profile.qualificationStatus, "qualified");
    assert.equal(profile.usableByRouter, true);
    store.close();
  });

  it("keeps infrastructure failures auditable but excludes them from route evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-evidence-boundary-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: "valid-" + index,
          caseId: "case-" + index,
          taskType: "test_repair",
          modelOrPanel: "local:qwen",
          totalCostUsd: 0,
          economicCostUsd: 0.0005,
          economicCostBasis: "local_compute_estimate",
          timestamp: new Date(Date.now() + index).toISOString()
        })
      );
    }
    await store.saveBenchmarkObservation(
      benchmarkObservation({
        id: "invalid-approval-pause",
        caseId: "case-infrastructure",
        taskType: "test_repair",
        modelOrPanel: "local:qwen",
        totalCostUsd: 0,
        economicCostUsd: 0.0005,
        economicCostBasis: "local_compute_estimate",
        evidenceEligible: false,
        timestamp: new Date(Date.now() + 10).toISOString()
      })
    );

    const observations = store.listBenchmarkObservations();
    assert.equal(
      observations.find((item) => item.id === "invalid-approval-pause")
        ?.evidenceEligible,
      false
    );
    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.sampleSize, 6);
    assert.equal(profile.distinctCases, 6);
    assert.equal(profile.usableByRouter, true);
    store.close();
  });

  it("calculates routing profiles from the newest harness cohort only", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-harness-cohort-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const base = Date.now();
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: "old-harness-" + index,
          caseId: "case-" + index,
          taskType: "test_repair",
          modelOrPanel: "local:qwen",
          totalCostUsd: 0,
          economicCostUsd: 0.001,
          economicCostBasis: "local_compute_estimate",
          harnessVersion: "2.1.0",
          passFail: false,
          timestamp: new Date(base + index).toISOString()
        })
      );
    }
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: "new-harness-" + index,
          caseId: "case-" + index,
          taskType: "test_repair",
          modelOrPanel: "local:qwen",
          totalCostUsd: 0,
          economicCostUsd: 0.0005,
          economicCostBasis: "local_compute_estimate",
          harnessVersion: "2.2.0",
          passFail: true,
          timestamp: new Date(base + 100 + index).toISOString()
        })
      );
    }

    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.harnessVersion, "2.2.0");
    assert.equal(profile.sampleSize, 6);
    assert.equal(profile.successRate, 1);
    assert.equal(profile.medianCostUsd, 0.0005);
    store.close();
  });

  it("invalidates fusion harness 2.2 evidence and requires a corrected cohort", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-invalid-fusion-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const base = Date.now();
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `invalid-fusion-${index}`,
          caseId: `case-${index}`,
          taskType: "test_repair",
          modelOrPanel: "generated-panel",
          strategy: "fusion_panel",
          totalCostUsd: 0,
          economicCostUsd: 0.001,
          economicCostBasis: "local_compute_estimate",
          harnessVersion: "2.2.0",
          timestamp: new Date(base + index).toISOString()
        })
      );
    }

    const invalid = store
      .listBenchmarkObservations()
      .filter((item) => item.modelOrPanel === "generated-panel");
    assert.equal(invalid.length, 6);
    assert.ok(invalid.every((item) => item.evidenceEligible === false));
    assert.ok(
      invalid.every((item) => /did not guarantee/i.test(item.evidenceExclusionReason ?? ""))
    );
    assert.equal(
      store
        .listBenchmarkProfiles()
        .some((profile) => profile.modelOrPanel === "generated-panel"),
      false
    );

    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `corrected-fusion-${index}`,
          caseId: `case-${index}`,
          taskType: "test_repair",
          modelOrPanel: "generated-panel",
          strategy: "fusion_panel",
          totalCostUsd: 0,
          economicCostUsd: 0.001,
          economicCostBasis: "local_compute_estimate",
          harnessVersion: "2.3.0",
          timestamp: new Date(base + 100 + index).toISOString()
        })
      );
    }

    const corrected = store
      .listBenchmarkProfiles()
      .find((profile) => profile.modelOrPanel === "generated-panel");
    assert.equal(corrected?.harnessVersion, "2.3.0");
    assert.equal(corrected?.usableByRouter, true);
    store.close();
  });

  it("automatically qualifies only distinct priced functional cases", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 6; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `priced-${index}`,
          caseId: `case-${index}`,
          taskType: "test_repair",
          modelOrPanel: "paid-cheap",
          totalCostUsd: 0.01,
          timestamp: new Date(Date.now() + index).toISOString()
        })
      );
    }

    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.evidenceSource, "functional_v2");
    assert.equal(profile.distinctCases, 6);
    assert.equal(profile.pricedSampleSize, 6);
    assert.equal(profile.qualificationStatus, "qualified");
    assert.equal(profile.usableByRouter, true);
    store.close();
  });

  it("keeps functional qualification isolated by capability realm", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (const [realm, prefix] of [
      ["programming_language:javascript", "js"],
      ["programming_language:perl", "perl"]
    ] as const) {
      for (let index = 0; index < 6; index += 1) {
        await store.saveBenchmarkObservation(
          benchmarkObservation({
            id: `${prefix}-${index}`,
            caseId: `${prefix}-case-${index}`,
            taskType: "test_repair",
            capabilityDomains: [
              "software_engineering",
              "test_repair",
              "tool_use",
              realm
            ],
            modelOrPanel: "polyglot-model",
            totalCostUsd: 0.01,
            timestamp: new Date(Date.now() + index).toISOString()
          })
        );
      }
    }

    const profiles = store.listBenchmarkProfiles();
    assert.equal(profiles.length, 2);
    assert.equal(new Set(profiles.map((profile) => profile.id)).size, 2);
    assert.ok(profiles.every((profile) => profile.sampleSize === 6));
    assert.ok(profiles.every((profile) => profile.usableByRouter));
    assert.deepEqual(
      profiles
        .map((profile) =>
          profile.capabilityDomains?.find((domain) =>
            domain.startsWith("programming_language:")
          )
        )
        .sort(),
      ["programming_language:javascript", "programming_language:perl"]
    );
    store.close();
  });

  it("persists generated panel definitions needed by qualified profiles", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-panels-"));
    const file = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(file);
    const panel = {
      id: "auto-test-repair-123",
      name: "Measured complement",
      models: ["openai:code-specialist", "anthropic:tool-specialist"],
      judgeModel: "openai:code-specialist",
      synthesisModel: "anthropic:tool-specialist",
      maxBudgetUsd: 0.08,
      confidenceTarget: 0.88,
      allowedTaskTypes: ["test_repair"],
      enabled: false,
      origin: "generated_benchmark",
      capabilityDomains: [
        "software_engineering",
        "test_repair",
        "tool_use"
      ],
      generatedAt: "2026-07-30T00:00:00.000Z"
    } satisfies FusionPanel;
    first.saveGeneratedFusionPanel(panel);
    first.close();

    const second = await TelemetryStore.open(file);
    assert.deepEqual(second.listGeneratedFusionPanels(), [panel]);
    second.close();
  });

  it("does not let repeated runs of one easy case satisfy diversity", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-profile-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    for (let index = 0; index < 10; index += 1) {
      await store.saveBenchmarkObservation(
        benchmarkObservation({
          id: `repeat-${index}`,
          caseId: "same-case",
          taskType: "test_repair",
          modelOrPanel: "memorizer",
          totalCostUsd: 0.01,
          timestamp: new Date(Date.now() + index).toISOString()
        })
      );
    }
    const profile = store.listBenchmarkProfiles()[0]!;
    assert.equal(profile.distinctCases, 1);
    assert.equal(profile.usableByRouter, false);
    await assert.rejects(
      store.setProfileUsable(profile.id, true),
      /five distinct/
    );
    store.close();
  });

  it("persists tool conversations and deduplicates model charges", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-ledger-"));
    const store = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const run = sampleRun();
    await store.saveTask(run);
    await store.saveConversationMessage({
      id: "message-1",
      runId: run.id,
      channel: "controller",
      sequence: 1,
      idempotencyKey: `${run.id}:assistant:1`,
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call-1",
          name: "read_file",
          arguments: { path: "src/index.ts" }
        }
      ],
      createdAt: run.createdAt
    });
    const charge = {
      id: "charge-1",
      runId: run.id,
      idempotencyKey: `${run.id}:model:1`,
      provider: "mock",
      model: "cheap",
      role: "judge" as const,
      inputTokens: 100,
      cachedInputTokens: 80,
      uncachedInputTokens: 20,
      outputTokens: 20,
      totalCostUsd: 0.05,
      createdAt: run.createdAt
    };
    assert.equal(await store.recordModelCharge(charge), true);
    assert.equal(
      await store.recordModelCharge({ ...charge, id: "charge-duplicate" }),
      false
    );
    await store.reserveBudget(run.id, 0.5);

    assert.equal(store.listConversationMessages(run.id).length, 1);
    assert.equal(store.listRunModelCharges(run.id)[0]?.role, "judge");
    assert.deepEqual(store.getRunChargeTotals(run.id), {
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 0,
      uncachedInputTokens: 20,
      budgetedInputTokens: 28,
      outputTokens: 20,
      totalCostUsd: 0.05
    });
    const spend = store.getSpendSummary(
      { dailyUsd: 1, monthlyUsd: 10 },
      0.5
    );
    assert.equal(spend.daily.spentUsd, 0.05);
    assert.equal(spend.daily.reservedUsd, 0.5);
    await store.releaseBudget(run.id);
    assert.equal(
      store.getSpendSummary({ dailyUsd: 1, monthlyUsd: 10 }, 0.5).daily
        .reservedUsd,
      0
    );
    store.close();
  });

  it("persists gateway usage observations for spend audits", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-gateway-"));
    const file = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(file);
    const observation: GatewayUsageObservation = {
      id: "gateway-1",
      source: "gateway",
      mode: "route",
      endpoint: "/v1/chat/completions",
      requestedModel: "frontier",
      executedModel: "cheap",
      provider: "mock",
      routePlanId: "route-1",
      taskType: "extraction_classification",
      domain: "general",
      riskLevel: "low",
      inputTokens: 100,
      outputTokens: 10,
      totalCostUsd: 0.04,
      latencyMs: 25,
      status: "completed",
      timestamp: new Date().toISOString(),
      metadata: { sample: true }
    };
    await first.saveGatewayObservation(observation);
    first.close();

    const second = await TelemetryStore.open(file);
    const [stored] = second.listGatewayObservations();
    assert.equal(stored?.id, "gateway-1");
    assert.equal(stored?.requestedModel, "frontier");
    assert.deepEqual(stored?.metadata, { sample: true });
    second.close();
  });

  it("persists capacity sources and usage observations", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-capacity-"));
    const file = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(file);
    const source: CapacitySource = {
      id: "source-1",
      name: "ChatGPT team seat",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "openai",
      planName: "Team",
      paidBy: "employer",
      monthlyCostUsd: 30,
      monthlyQuota: 100,
      quotaUnit: "tasks",
      allowedTaskTypes: ["planning", "document_work"],
      domains: ["business", "general"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const observation: CapacityUsageObservation = {
      id: "capacity-usage-1",
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      taskType: "planning",
      domain: "business",
      unitsUsed: 2,
      quotaUnit: "tasks",
      equivalentCostUsd: 0.6,
      directApiCostUsd: 1.2,
      outcome: "accepted",
      timestamp: new Date().toISOString()
    };
    const measurement: CapacityProviderMeasurement = {
      id: "codex-window-1",
      sourceId: source.id,
      provider: "openai",
      integrationId: "codex_app_server_status",
      status: "connected",
      planType: "plus",
      windows: [
        {
          id: "codex:primary",
          kind: "weekly",
          usedPercent: 0.49,
          remainingPercent: 0.51,
          windowDurationMinutes: 10_080,
          resetsAt: "2026-07-23T16:14:26.000Z",
          observedAt: "2026-07-16T19:05:47.000Z"
        }
      ],
      selectedWindow: {
        id: "codex:primary",
        kind: "weekly",
        usedPercent: 0.49,
        remainingPercent: 0.51,
        windowDurationMinutes: 10_080,
        resetsAt: "2026-07-23T16:14:26.000Z",
        observedAt: "2026-07-16T19:05:47.000Z"
      },
      observedAt: "2026-07-16T19:05:47.000Z"
    };
    await first.saveCapacitySource(source);
    await first.saveCapacityUsageObservation(observation);
    await first.saveCapacityProviderMeasurement(measurement);
    first.close();

    const second = await TelemetryStore.open(file);
    assert.equal(second.listCapacitySources()[0]?.name, "ChatGPT team seat");
    assert.equal(second.getCapacitySource(source.id)?.provider, "openai");
    assert.equal(
      second.listCapacityUsageObservations()[0]?.directApiCostUsd,
      1.2
    );
    assert.equal(
      second.listCapacityProviderMeasurements()[0]?.selectedWindow
        ?.remainingPercent,
      0.51
    );
    await second.deleteCapacitySource(source.id);
    assert.equal(second.listCapacitySources().length, 0);
    second.close();
  });
});

function benchmarkObservation(input: {
  id: string;
  caseId: string;
  taskType: BenchmarkObservation["taskType"];
  capabilityDomains?: BenchmarkObservation["capabilityDomains"];
  modelOrPanel: string;
  strategy?: BenchmarkObservation["strategy"];
  totalCostUsd: number;
  economicCostUsd?: BenchmarkObservation["economicCostUsd"];
  economicCostBasis?: BenchmarkObservation["economicCostBasis"];
  evidenceEligible?: BenchmarkObservation["evidenceEligible"];
  harnessVersion?: string;
  passFail?: boolean;
  timestamp: string;
}): BenchmarkObservation {
  return {
    ...input,
    suiteId: "functional-v2",
    strategy: input.strategy ?? "single_model",
    contextStrategies: ["direct_exploration"],
    providerSequence: ["openai"],
    agentRoles: ["controller"],
    inputTokens: 100,
    outputTokens: 20,
    latencyMs: 10,
    turns: 1,
    toolCalls: 1,
    approvals: 0,
    retries: 0,
    passFail: input.passFail ?? true,
    score: input.passFail === false ? 0 : 1,
    verificationFailures: 0,
    environmentHash: `environment-${input.caseId}`,
    promptHash: `prompt-${input.caseId}`,
    modelHash: input.modelOrPanel,
    harnessVersion: input.harnessVersion ?? "2.1.0"
  };
}

function sampleRun(): AgentTask {
  const now = new Date().toISOString();
  return {
    id: "run-1",
    prompt: "inspect the repository",
    originalPrompt: "inspect the repository",
    status: "running",
    trustPreset: "read_only",
    environmentKind: "local_checkout",
    integrationMode: "manual",
    budget: {
      maxCostUsd: 1,
      maxInputTokens: 100,
      maxOutputTokens: 100,
      maxTurns: 5,
      maxToolCalls: 5,
      maxWallTimeMs: 1000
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
