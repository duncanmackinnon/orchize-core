import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type {
  AgentTask,
  ContextTrial,
  ModelCharge,
  ProviderUsage,
  RunArtifact,
  RunDetailsResponse,
  RunEvent,
  RunStatus,
  RunStep
} from "@orchize/contracts";
import { CONTEXT_EXECUTION_LIMITS } from "../context/context-decomposition.js";
import {
  CONTEXT_TRIAL_ALGORITHM_SHA256,
  CONTEXT_TRIAL_BUDGET
} from "../context/context-trial.js";
import { parseContextSubmission } from "../context/context-corpus.js";
import { reconcileContextTrial } from "./context-trial-evidence.js";

const RUN_ID = "trial-run";
const CREATED_AT = "2026-09-26T12:00:00.000Z";
const COMPLETED_AT = "2026-09-26T12:00:05.000Z";
const BASE_MODEL = "gpt-6-sol";
const EFFORT = "high";
const CAPABILITY = Object.freeze({ contract: "context_comparison_v1" });
const PROMPT = `\`\`\`orchize-context-v1\n${JSON.stringify({
  version: 1,
  instructions: "Find the approved total.",
  sources: [{ id: "dossier", content: "Approved total: 42." }]
})}\n\`\`\``;
const CORPUS_SHA256 = parseContextSubmission(PROMPT)!.sha256;
const TRIAL: ContextTrial = Object.freeze({
  version: 1,
  registrationId: "harbor-ledger-v1",
  registrationSha256: "a".repeat(64),
  algorithmSha256: CONTEXT_TRIAL_ALGORITHM_SHA256,
  arm: "direct-full-context",
  trialId: "trial-01",
  modelId: `${BASE_MODEL}:reasoning-${EFFORT}`
});

interface CallFixture {
  key: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  unmetered?: boolean;
}

test("reconciles a complete controlled trial without making quality or provider-internal claims", () => {
  const report = reconcileContextTrial(fixture([{
    key: "context-v1:comparison:direct-full-context:final",
    inputTokens: 1_200,
    outputTokens: 80,
    cachedInputTokens: 200
  }]))!;

  assert.equal(report.evidence, "verified");
  assert.equal(report.accounting, "complete");
  assert.equal(report.calls.dispatched, 1);
  assert.deepEqual(report.usage.totals, {
    inputTokens: 1_200,
    outputTokens: 80,
    cachedInputTokens: 200,
    uncachedInputTokens: 1_000
  });
  assert.equal(report.requestedRoute.modelId, TRIAL.modelId);
  assert.equal(report.requestedRoute.requestedEffort, EFFORT);
  assert.equal(report.requestedRoute.requestedEffortEvidence, "provider_adapter_request_only");
  assert.equal(report.requestedRoute.providerInternalExecution, "not_observed");
  assert.equal(report.chargeProvenance.observedProviderCashUsd, 0);
  assert.equal(report.timing.elapsedMsIncludingApproval, 5_000);
  assert.equal(report.timing.executionElapsedMs, 2_000);
  assert.equal(report.timing.executionTimingPurpose, "diagnostic_only");
  assert.equal(report.quality, "not_assessed");
  assert.equal(report.capabilityPerDollar, "not_established");
  assert.deepEqual(report.issues, []);
});

test("route, effort, provider, approval, and event-hash mismatches fail independently", async (t) => {
  const controlled = fixture([{
    key: "context-v1:comparison:direct-full-context:final",
    inputTokens: 100,
    outputTokens: 20,
    cachedInputTokens: 0
  }]);
  const cases: Array<{ name: string; mutate: (details: RunDetailsResponse) => void; pattern: RegExp }> = [
    {
      name: "route variant",
      mutate: details => {
        (details.steps[0]!.metadata!.route as Array<Record<string, unknown>>)[0]!.id = "gpt-6-sol:reasoning-low";
      },
      pattern: /model step .* exact fixed Codex variant/i
    },
    {
      name: "adapter effort",
      mutate: details => {
        const controls = details.artifacts.find(item => item.kind === "model_response")!.metadata!.executionControls as Record<string, unknown>;
        controls.reasoningEffortOverride = "low";
      },
      pattern: /provider-adapter model and effort/i
    },
    {
      name: "charge provider",
      mutate: details => {
        details.modelCharges[0]!.provider = "openai";
      },
      pattern: /not attributed to Codex/i
    },
    {
      name: "approval key",
      mutate: details => {
        const approved = details.events.find(item => item.type === "execution.context_scope_approved")!;
        (approved.payload.approvalReceipt as Record<string, unknown>).idempotencyKey = `${RUN_ID}:context:sealed:v1`;
      },
      pattern: /combined approval/i
    },
    {
      name: "event scope hash",
      mutate: details => {
        details.events.find(item => item.type === "context.execution_completed")!.payload.scopeHash = "b".repeat(64);
      },
      pattern: /event context\.execution_completed disagrees/i
    },
    {
      name: "immutable prompt digest",
      mutate: details => {
        details.artifacts.find(item => item.kind === "prompt")!.sha256 = "c".repeat(64);
      },
      pattern: /immutable original-prompt artifact differs/i
    }
  ];

  for (const item of cases) {
    await t.test(item.name, () => {
      const details = structuredClone(controlled);
      item.mutate(details);
      const report = reconcileContextTrial(details)!;
      assert.equal(report.evidence, "unresolved");
      assert.ok(report.issues.some(issue => item.pattern.test(issue)), report.issues.join("\n"));
    });
  }
});

test("missing cache usage stays unknown while complete measured usage remains retained", () => {
  const details = fixture([{
    key: "context-v1:comparison:direct-full-context:final",
    inputTokens: 90,
    outputTokens: 15
  }]);
  const report = reconcileContextTrial(details)!;

  assert.equal(report.evidence, "verified");
  assert.equal(report.accounting, "complete");
  assert.deepEqual(report.usage.totals, {
    inputTokens: 90,
    outputTokens: 15,
    cachedInputTokens: null,
    uncachedInputTokens: null
  });
});

test("a response with missing required usage is unresolved rather than inferred", () => {
  const details = fixture([{
    key: "context-v1:comparison:direct-full-context:final",
    inputTokens: 90,
    outputTokens: 15,
    cachedInputTokens: 0
  }]);
  const receipt = details.artifacts.find(item => item.kind === "model_response")!;
  const response = receipt.metadata!.response as Record<string, unknown>;
  delete (response.usage as Record<string, unknown>).inputTokens;

  const report = reconcileContextTrial(details)!;
  assert.equal(report.evidence, "unresolved");
  assert.equal(report.accounting, "unresolved");
  assert.equal(report.usage.totals.inputTokens, null);
});

test("distinguishes a failed undispatched zero-call trial from an unmetered dispatch", () => {
  const beforeDispatch = reconcileContextTrial(fixture([], "failed"))!;
  assert.equal(beforeDispatch.evidence, "verified");
  assert.equal(beforeDispatch.accounting, "complete");
  assert.equal(beforeDispatch.calls.dispatched, 0);
  assert.equal(beforeDispatch.requestedRoute.requestedEffortEvidence, "not_observed");
  assert.deepEqual(beforeDispatch.usage.totals, {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0
  });

  const unmetered = reconcileContextTrial(fixture([{
    key: "context-v1:comparison:direct-full-context:final",
    inputTokens: 0,
    outputTokens: 0,
    unmetered: true
  }], "failed"))!;
  assert.equal(unmetered.evidence, "unresolved");
  assert.equal(unmetered.accounting, "unresolved");
  assert.equal(unmetered.calls.dispatched, 1);
  assert.equal(unmetered.calls.receipted, 0);
  assert.equal(unmetered.calls.failedDispatches, 1);
  assert.equal(unmetered.usage.totals.inputTokens, null);
});

test("returns undefined for ordinary runs without trial metadata", () => {
  const details = fixture([]);
  delete details.run.contextTrial;
  assert.equal(reconcileContextTrial(details), undefined);
});

function fixture(calls: CallFixture[], status: RunStatus = "completed"): RunDetailsResponse {
  const route = {
    id: TRIAL.modelId,
    baseModelId: BASE_MODEL,
    provider: "codex",
    role: "primary",
    executionSettings: { reasoningEffort: EFFORT }
  };
  const run = {
    id: RUN_ID,
    prompt: PROMPT,
    originalPrompt: PROMPT,
    status,
    trustPreset: "read_only",
    environmentKind: "local_checkout",
    hostExecutionPolicy: "sealed_only",
    integrationMode: "none",
    forcedRoute: { kind: "model", provider: "codex", id: TRIAL.modelId },
    contextTrial: structuredClone(TRIAL),
    routePlan: { models: [route], modelStrategy: "single" },
    budget: { ...CONTEXT_TRIAL_BUDGET },
    costUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    budgetedInputTokens: 0,
    outputTokens: 0,
    turns: calls.length,
    toolCalls: 0,
    retryCount: 0,
    controllerRole: "controller",
    activeRoles: ["controller"],
    createdAt: CREATED_AT,
    updatedAt: COMPLETED_AT,
    completedAt: COMPLETED_AT,
    ...(status === "failed" ? { error: "bounded trial failure" } : {})
  } as unknown as AgentTask;
  const scopeHash = sha256(JSON.stringify({
    version: 1,
    corpusSha256: CORPUS_SHA256,
    trustPreset: run.trustPreset,
    budget: run.budget,
    limits: CONTEXT_EXECUTION_LIMITS,
    trial: run.contextTrial,
    remoteNetworkApproved: "bound_to_context_capability_review",
    capability: CAPABILITY,
    route: run.routePlan!.models,
    forcedRoute: run.forcedRoute,
    hostExecutionPolicy: run.hostExecutionPolicy
  }));

  const steps: RunStep[] = [];
  const artifacts: RunArtifact[] = [{
    id: "original-prompt",
    runId: RUN_ID,
    kind: "prompt",
    label: "Original prompt",
    content: PROMPT,
    mimeType: "text/plain",
    sha256: sha256(PROMPT),
    createdAt: CREATED_AT,
    metadata: { immutable: true }
  }];
  const modelCharges: ModelCharge[] = [];
  const events: RunEvent[] = [
    event(1, "run.submitted", { contextTrial: structuredClone(TRIAL) }, CREATED_AT),
    event(2, "execution.context_scope_approved", {
      scopeHash,
      corpusSha256: CORPUS_SHA256,
      trial: structuredClone(TRIAL),
      approvalReceipt: {
        idempotencyKey: `${RUN_ID}:context:comparison:v1`,
        args: {
          reviewOnly: true,
          contextScopeHash: scopeHash,
          corpusSha256: CORPUS_SHA256,
          trial: structuredClone(TRIAL),
          capability: CAPABILITY
        },
        decision: "approved"
      }
    }, "2026-09-26T12:00:01.000Z"),
    event(3, "context.execution_started", {
      scopeHash,
      corpusSha256: CORPUS_SHA256,
      trial: structuredClone(TRIAL),
      strategy: TRIAL.arm
    }, "2026-09-26T12:00:02.000Z")
  ];

  for (const [index, call] of calls.entries()) {
    const key = call.key;
    steps.push({
      id: `model-step-${index}`,
      runId: RUN_ID,
      sequence: index + 1,
      kind: "model",
      status: call.unmetered ? "failed" : "completed",
      title: `Model ${index + 1}`,
      idempotencyKey: `${RUN_ID}:model:${key}`,
      startedAt: "2026-09-26T12:00:02.100Z",
      completedAt: "2026-09-26T12:00:03.000Z",
      ...(call.unmetered ? { error: "provider ended before usage receipt" } : {}),
      metadata: {
        invocationPhase: call.unmetered ? "dispatched" : "response_received",
        dispatchedAt: "2026-09-26T12:00:02.100Z",
        route: [structuredClone(route)],
        usageStatus: call.unmetered ? "unknown_until_receipt" : "provider_reported"
      }
    });
    if (call.unmetered) continue;

    const content = JSON.stringify({ type: "final", answer: "42", citations: [] });
    const usage: ProviderUsage = {
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      totalCostUsd: 0,
      costSource: "subscription_included",
      ...(call.cachedInputTokens === undefined ? {} : {
        cachedInputTokens: call.cachedInputTokens,
        uncachedInputTokens: call.inputTokens - call.cachedInputTokens
      })
    };
    artifacts.push({
      id: `response-${index}`,
      runId: RUN_ID,
      kind: "model_response",
      label: `Response ${index + 1}`,
      content,
      mimeType: "text/plain",
      sha256: sha256(content),
      createdAt: "2026-09-26T12:00:03.000Z",
      metadata: {
        idempotencyKey: key,
        response: { model: BASE_MODEL, usage, latencyMs: 900 },
        executionControls: {
          evidence: "provider_adapter_request",
          requestedModel: BASE_MODEL,
          modelOverride: BASE_MODEL,
          reasoningEffortOverride: EFFORT,
          scope: "single_codex_exec",
          outputTokenLimit: "prompt_hint",
          requestedMaxOutputTokens: CONTEXT_TRIAL_BUDGET.maxOutputTokens
        }
      }
    });
    modelCharges.push({
      id: `charge-${index}`,
      runId: RUN_ID,
      idempotencyKey: `${RUN_ID}:${key}`,
      provider: "codex",
      model: BASE_MODEL,
      role: "primary",
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      totalCostUsd: 0,
      cachedInputTokens: call.cachedInputTokens ?? 0,
      cacheWriteInputTokens: 0,
      uncachedInputTokens: call.cachedInputTokens === undefined
        ? call.inputTokens
        : call.inputTokens - call.cachedInputTokens,
      reasoningTokens: 0,
      costSource: "subscription_included",
      createdAt: "2026-09-26T12:00:03.000Z"
    });
    if (status === "completed") {
      events.push(event(events.length + 1, "context.model_completed", { key, callIndex: index + 1 }, "2026-09-26T12:00:03.000Z"));
    }
  }

  const inputTokens = modelCharges.reduce((sum, charge) => sum + charge.inputTokens, 0);
  const outputTokens = modelCharges.reduce((sum, charge) => sum + charge.outputTokens, 0);
  run.inputTokens = inputTokens;
  run.outputTokens = outputTokens;
  run.cachedInputTokens = modelCharges.reduce((sum, charge) => sum + (charge.cachedInputTokens ?? 0), 0);
  run.uncachedInputTokens = inputTokens - run.cachedInputTokens;
  run.budgetedInputTokens = run.uncachedInputTokens;

  events.push(status === "completed"
    ? event(events.length + 1, "context.execution_completed", {
        modelCalls: calls.length,
        stages: 0,
        scopeHash,
        corpusSha256: CORPUS_SHA256,
        trial: structuredClone(TRIAL)
      }, "2026-09-26T12:00:04.000Z")
    : event(events.length + 1, "context.execution_stopped", {
        reason: "bounded trial failure",
        scopeHash,
        corpusSha256: CORPUS_SHA256,
        trial: structuredClone(TRIAL)
      }, "2026-09-26T12:00:04.000Z"));

  return {
    runId: RUN_ID,
    run,
    steps,
    events,
    artifacts,
    messages: [],
    modelCharges,
    toolInvocations: [],
    checkpoints: []
  };
}

function event(sequence: number, type: string, payload: Record<string, unknown>, timestamp: string): RunEvent {
  return { id: `event-${sequence}`, runId: RUN_ID, sequence, type, payload, timestamp };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
