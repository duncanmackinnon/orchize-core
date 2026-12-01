import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type {
  AgentTask,
  ModelCharge,
  ProviderUsage,
  RunArtifact,
  RunDetailsResponse,
  RunEvent,
  RunStep,
  RunStatus
} from "@orchize/contracts";
import { reconcileContextUsage } from "./context-usage-evidence.js";

const RUN_ID = "context-run";
const CREATED_AT = "2026-09-26T12:00:00.000Z";
const COMPLETED_AT = "2026-09-26T12:00:05.000Z";
const PROMPT = `\`\`\`orchize-context-v1\n${JSON.stringify({
  version: 1,
  instructions: "Find the approved total.",
  sources: [{ id: "dossier", content: "Approved total: 42." }]
})}\n\`\`\``;

interface CallFixture {
  key: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  failed?: boolean;
}

test("a terminal timeout before dispatch has complete zero accounting without a quality claim", () => {
  const details = fixture([], "failed");
  const report = reconcileContextUsage(details)!;

  assert.equal(report.accounting, "complete");
  assert.equal(report.dispatchedCalls, 0);
  assert.equal(report.receiptedCalls, 0);
  assert.deepEqual(report.totals, {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0
  });
  assert.equal(report.quality, "not_assessed");
  assert.equal(report.tokenSavings, "requires_matched_quality_checked_baseline");
  assert.match(report.semantics, /excludes calling-host chat, setup, tool, and human review tokens/);
  assert.deepEqual(report.issues, []);
});

test("all parent and child model calls are summed from matching immutable receipts and charges", () => {
  const details = fixture([
    {
      key: "context-v1:root:0",
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 30
    },
    {
      key: "context-v1:root:0:0:0",
      inputTokens: 50,
      outputTokens: 10,
      cachedInputTokens: 5
    },
    {
      key: "context-v1:root:1",
      inputTokens: 70,
      outputTokens: 15,
      cachedInputTokens: 0
    }
  ]);
  const report = reconcileContextUsage(details)!;

  assert.equal(report.accounting, "complete");
  assert.equal(report.dispatchedCalls, 3);
  assert.equal(report.receiptedCalls, 3);
  assert.deepEqual(report.totals, {
    inputTokens: 220,
    outputTokens: 45,
    cachedInputTokens: 35,
    uncachedInputTokens: 185
  });
  assert.deepEqual(
    report.requestedControls.map((item) => item.invocationId),
    ["context-v1:root:0", "context-v1:root:0:0:0", "context-v1:root:1"]
  );
});

test("omitted cache usage remains unknown while normalized charge rows still reconcile", () => {
  const details = fixture([
    { key: "context-v1:direct", inputTokens: 80, outputTokens: 12 }
  ]);
  assert.equal(details.modelCharges[0]!.cachedInputTokens, 0);
  assert.equal(details.modelCharges[0]!.uncachedInputTokens, 80);

  const report = reconcileContextUsage(details)!;
  assert.equal(report.accounting, "complete");
  assert.deepEqual(report.totals, {
    inputTokens: 80,
    outputTokens: 12,
    cachedInputTokens: null,
    uncachedInputTokens: null
  });
  assert.deepEqual(report.observedChargeTotals, report.totals);
  assert.deepEqual(report.issues, []);
});

test("missing receipt, missing call inventory, missing charge, and token mismatch fail closed", async (t) => {
  const base = fixture([
    {
      key: "context-v1:direct",
      inputTokens: 80,
      outputTokens: 12,
      cachedInputTokens: 10
    }
  ]);
  const cases: Array<{
    name: string;
    mutate: (details: RunDetailsResponse) => void;
  }> = [
    {
      name: "missing response receipt",
      mutate: (details) => {
        details.artifacts = [];
      }
    },
    {
      name: "missing model inventory despite a completion event",
      mutate: (details) => {
        details.steps = [];
        details.artifacts = [];
        details.modelCharges = [];
        details.run.inputTokens = 0;
        details.run.outputTokens = 0;
      }
    },
    {
      name: "missing charge",
      mutate: (details) => {
        details.modelCharges = [];
        details.run.inputTokens = 0;
        details.run.outputTokens = 0;
      }
    },
    {
      name: "receipt and charge disagree",
      mutate: (details) => {
        details.modelCharges[0]!.inputTokens = 81;
        details.run.inputTokens = 81;
      }
    }
  ];

  for (const item of cases) {
    await t.test(item.name, () => {
      const details = structuredClone(base);
      item.mutate(details);
      const report = reconcileContextUsage(details)!;
      assert.equal(report.accounting, "unresolved");
      assert.deepEqual(report.totals, {
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        uncachedInputTokens: null
      });
      assert.ok(report.issues.length > 0);
    });
  }
});

test("duplicate and foreign records make terminal accounting unresolved", async (t) => {
  const base = fixture([
    {
      key: "context-v1:direct",
      inputTokens: 40,
      outputTokens: 8,
      cachedInputTokens: 0
    }
  ]);

  await t.test("duplicate model step", () => {
    const details = structuredClone(base);
    details.steps.push({ ...details.steps[0]! });
    const report = reconcileContextUsage(details)!;
    assert.equal(report.accounting, "unresolved");
    assert.ok(report.issues.some((issue) => /Duplicate step|duplicate context/.test(issue)));
  });

  await t.test("foreign non-model artifact", () => {
    const details = structuredClone(base);
    details.artifacts.push({
      id: "foreign-prompt",
      runId: "another-run",
      kind: "prompt",
      label: "Foreign",
      content: "foreign",
      mimeType: "text/plain",
      sha256: sha256("foreign"),
      createdAt: CREATED_AT
    });
    const report = reconcileContextUsage(details)!;
    assert.equal(report.accounting, "unresolved");
    assert.ok(report.issues.some((issue) => /another run/.test(issue)));
  });
});

test("a failed run remains fully accounted when every dispatched call was metered", () => {
  const details = fixture(
    [
      {
        key: "context-v1:direct",
        inputTokens: 60,
        outputTokens: 9,
        cachedInputTokens: 15,
        failed: true
      }
    ],
    "failed"
  );
  const report = reconcileContextUsage(details)!;

  assert.equal(report.accounting, "complete");
  assert.equal(report.failedDispatches, 1);
  assert.deepEqual(report.totals, {
    inputTokens: 60,
    outputTokens: 9,
    cachedInputTokens: 15,
    uncachedInputTokens: 45
  });
  assert.equal(report.quality, "not_assessed");
});

test("hidden retry, fallback, and unresolved failed usage evidence is unsupported", async (t) => {
  for (const eventType of [
    "model.response_repair_retry",
    "route.provider_fallback",
    "model.failed_usage_unresolved"
  ]) {
    await t.test(eventType, () => {
      const details = fixture([
        {
          key: "context-v1:direct",
          inputTokens: 40,
          outputTokens: 8,
          cachedInputTokens: 0
        }
      ]);
      details.events.push(
        event(details.events.length + 1, eventType, { test: true })
      );
      const report = reconcileContextUsage(details)!;
      assert.equal(report.accounting, "unresolved");
      assert.ok(report.issues.some((issue) => /retry, fallback/.test(issue)));
    });
  }
});

function fixture(
  calls: CallFixture[],
  status: RunStatus = "completed"
): RunDetailsResponse {
  const steps: RunStep[] = [];
  const artifacts: RunArtifact[] = [];
  const modelCharges: ModelCharge[] = [];
  const events: RunEvent[] = [];

  for (const [index, call] of calls.entries()) {
    const content = JSON.stringify({ answer: `call-${index}` });
    const usage: ProviderUsage = {
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      totalCostUsd: 0,
      ...(call.cachedInputTokens === undefined
        ? {}
        : {
            cachedInputTokens: call.cachedInputTokens,
            uncachedInputTokens: call.inputTokens - call.cachedInputTokens
          })
    };
    steps.push({
      id: `step-${index}`,
      runId: RUN_ID,
      sequence: index + 1,
      kind: "model",
      status: call.failed ? "failed" : "completed",
      title: `Model ${index}`,
      idempotencyKey: `${RUN_ID}:model:${call.key}`,
      startedAt: CREATED_AT,
      completedAt: COMPLETED_AT,
      metadata: {
        invocationPhase: "response_received",
        dispatchedAt: CREATED_AT,
        responseReceiptStored: true,
        usageStatus: "provider_reported"
      }
    });
    artifacts.push({
      id: `receipt-${index}`,
      runId: RUN_ID,
      kind: "model_response",
      label: `Response ${index}`,
      content,
      mimeType: "text/plain",
      sha256: sha256(content),
      createdAt: COMPLETED_AT,
      metadata: {
        idempotencyKey: call.key,
        response: { model: "test-model", usage, latencyMs: 10 },
        executionControls: { reasoningEffort: "high" }
      }
    });
    modelCharges.push({
      id: `charge-${index}`,
      runId: RUN_ID,
      idempotencyKey: `${RUN_ID}:${call.key}`,
      provider: "test-provider",
      model: "test-model",
      role: "primary",
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      totalCostUsd: 0,
      cachedInputTokens: call.cachedInputTokens ?? 0,
      cacheWriteInputTokens: 0,
      uncachedInputTokens:
        call.cachedInputTokens === undefined
          ? call.inputTokens
          : call.inputTokens - call.cachedInputTokens,
      reasoningTokens: 0,
      costSource: "unknown",
      createdAt: COMPLETED_AT
    });
    if (status === "completed") {
      events.push(
        event(events.length + 1, "context.model_completed", {
          key: call.key,
          callIndex: index + 1
        })
      );
    }
  }

  if (status === "completed") {
    events.push(
      event(events.length + 1, "context.execution_completed", {
        modelCalls: calls.length,
        stages: 0
      })
    );
  } else {
    events.push(
      event(events.length + 1, "context.execution_stopped", {
        reason: "bounded timeout"
      })
    );
  }

  const inputTokens = calls.reduce((sum, call) => sum + call.inputTokens, 0);
  const outputTokens = calls.reduce((sum, call) => sum + call.outputTokens, 0);
  const knownCache = calls.every(
    (call) => call.cachedInputTokens !== undefined
  );
  const cachedInputTokens = calls.reduce(
    (sum, call) => sum + (call.cachedInputTokens ?? 0),
    0
  );
  const run = {
    id: RUN_ID,
    prompt: PROMPT,
    originalPrompt: PROMPT,
    status,
    trustPreset: "read_only",
    environmentKind: "local_checkout",
    budget: {
      maxCostUsd: 1,
      maxInputTokens: 10_000,
      maxOutputTokens: 10_000,
      maxTurns: 6,
      maxToolCalls: 0,
      maxWallTimeMs: 60_000
    },
    costUsd: 0,
    inputTokens,
    ...(knownCache ? { cachedInputTokens } : { cachedInputTokens: 0 }),
    uncachedInputTokens: inputTokens - cachedInputTokens,
    outputTokens,
    turns: calls.length,
    toolCalls: 0,
    retryCount: 0,
    controllerRole: "controller",
    activeRoles: ["controller"],
    createdAt: CREATED_AT,
    updatedAt: COMPLETED_AT,
    completedAt: COMPLETED_AT
  } as AgentTask;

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

function event(
  sequence: number,
  type: string,
  payload: Record<string, unknown>
): RunEvent {
  return {
    id: `event-${sequence}`,
    runId: RUN_ID,
    sequence,
    type,
    payload,
    timestamp: COMPLETED_AT
  };
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
