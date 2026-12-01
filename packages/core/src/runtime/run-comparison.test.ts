import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  AgentTask,
  RunArtifact,
  RunEvent
} from "@orchize/contracts";
import { compareRuns } from "./run-comparison.js";

describe("run comparison", () => {
  it("prefers a cheaper verified counterfactual and reports optimizer savings", () => {
    const baseline = run("baseline", {
      costUsd: 0.12,
      budgetedInputTokens: 20_000
    });
    const candidate = run("candidate", {
      sourceRunId: baseline.id,
      costUsd: 0.04,
      inputTokens: 14_000,
      budgetedInputTokens: 9_000,
      contextOptimization: {
        calls: 2,
        messagesChanged: 3,
        charactersBefore: 60_000,
        charactersAfter: 28_000,
        estimatedTokensBefore: 15_000,
        estimatedTokensAfter: 7_000,
        estimatedTokensSaved: 8_000,
        retrievalTickets: 2,
        lastMode: "apply",
        lastStrategies: ["deduplicate_lines"],
        updatedAt: new Date(0).toISOString()
      },
      toolSelection: {
        eligibleCount: 18,
        selectedCount: 9,
        selectedTools: ["read_file"],
        omittedTools: ["web_fetch"],
        schemaCharactersBefore: 8_000,
        schemaCharactersAfter: 4_500,
        schemaCharactersSaved: 3_500,
        rationale: "task-aware",
        updatedAt: new Date(0).toISOString()
      }
    });

    const comparison = compareRuns(
      {
        run: baseline,
        events: [verificationEvent(baseline.id, true)],
        artifacts: []
      },
      {
        run: candidate,
        events: [verificationEvent(candidate.id, true)],
        artifacts: [artifact(candidate.id)]
      }
    );

    assert.equal(comparison.lineageRelated, true);
    assert.equal(comparison.winner, "candidate");
    assert.equal(comparison.deltas.costUsd, -0.07999999999999999);
    assert.equal(comparison.candidate.contextEstimatedTokensSaved, 8_000);
    assert.ok(
      comparison.rationale.some((item) => /lower measured cost/.test(item))
    );
  });

  it("does not crown an unverified cheaper run", () => {
    const baseline = run("baseline", { costUsd: 0.2 });
    const candidate = run("candidate", {
      sourceRunId: baseline.id,
      costUsd: 0.01
    });
    const comparison = compareRuns(
      {
        run: baseline,
        events: [verificationEvent(baseline.id, true)],
        artifacts: []
      },
      { run: candidate, events: [], artifacts: [] }
    );

    assert.equal(comparison.winner, "baseline");
    assert.match(comparison.rationale[0] ?? "", /only run.*verification/i);
  });
});

function run(
  id: string,
  overrides: Partial<AgentTask> = {}
): AgentTask {
  return {
    id,
    prompt: "Fix the test",
    originalPrompt: "Fix the test",
    status: "completed",
    trustPreset: "supervised",
    environmentKind: "local_checkout",
    budget: {
      maxCostUsd: 1,
      maxInputTokens: 100_000,
      maxOutputTokens: 10_000,
      maxTurns: 10,
      maxToolCalls: 20,
      maxWallTimeMs: 60_000
    },
    costUsd: 0.1,
    inputTokens: 20_000,
    budgetedInputTokens: 20_000,
    outputTokens: 2_000,
    turns: 3,
    toolCalls: 4,
    retryCount: 0,
    controllerRole: "controller",
    activeRoles: ["controller"],
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:10.000Z",
    startedAt: "2026-07-27T00:00:00.000Z",
    completedAt: "2026-07-27T00:00:10.000Z",
    result: "Verified repair",
    ...overrides
  };
}

function verificationEvent(runId: string, passed: boolean): RunEvent {
  return {
    id: `${runId}:verification`,
    runId,
    sequence: 1,
    type: "verification.completed",
    payload: { passed },
    timestamp: "2026-07-27T00:00:09.000Z"
  };
}

function artifact(runId: string): RunArtifact {
  return {
    id: `${runId}:patch`,
    runId,
    kind: "patch",
    label: "Patch",
    content: "diff",
    mimeType: "text/x-diff",
    sha256: "abc",
    createdAt: "2026-07-27T00:00:08.000Z"
  };
}
