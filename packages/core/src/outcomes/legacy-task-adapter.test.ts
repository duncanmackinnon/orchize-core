import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRun } from "@orchize/contracts";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { ContextTreasury, InMemoryTreasuryKeyBroker } from "./context-treasury.js";
import { OutcomeService } from "./outcome-service.js";

test("legacy task API is wrapped by a one-node outcome and independent acceptance gate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orchize-legacy-outcome-"));
  const database = path.join(root, "telemetry.sqlite");
  const telemetry = await TelemetryStore.open(database);
  const broker = new InMemoryTreasuryKeyBroker();
  broker.setBase64(randomBytes(32).toString("base64"));
  const treasury = new ContextTreasury(path.join(root, "treasury"), () => broker.key());
  const service = new OutcomeService(telemetry, treasury);
  try {
    const { outcome, node } = await service.prepareLegacyTask({
      prompt: "Prepare a concise launch recommendation with explicit assumptions",
      workspaceId: "workspace-1",
      permittedProviderIds: ["openai"],
      limits: { cashUsd: 2, wallTimeMs: 30 * 60_000 }
    });
    assert.equal(outcome.graph.nodes.length, 1);
    assert.deepEqual(outcome.graph.deliverableNodeIds, [node.id]);
    assert.equal(outcome.status, "awaiting_confirmation");
    assert.ok(node.verifierChain.some((verifier) => verifier.kind === "human_review"));

    const run = legacyRun(outcome.id, node.id);
    await service.attachLegacyRun(outcome.id, node.id, run);
    await service.syncLegacyRuns([{
      ...run,
      status: "completed",
      costUsd: 0.14,
      result: "Launch only if the stated retention and margin assumptions hold.",
      startedAt: "2026-08-17T12:00:00.000Z",
      completedAt: "2026-08-17T12:00:01.000Z",
      updatedAt: "2026-08-17T12:00:01.000Z"
    }]);

    const pending = telemetry.getOutcome(outcome.id);
    assert.equal(pending?.status, "awaiting_approval");
    assert.equal(pending?.graph.nodes[0]?.status, "awaiting_approval");
    const artifacts = telemetry.listOutcomeArtifacts(outcome.id);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]?.verificationState, "human_review");
    assert.equal(telemetry.listVerifications(outcome.id, node.id).some(
      (verification) => verification.status === "requires_human"
    ), true);

    const sqlite = await readFile(database);
    assert.equal(
      sqlite.includes(Buffer.from("Launch only if the stated retention")),
      false,
      "material result must not be stored as plaintext in SQLite"
    );
    const restored = await treasury.get(artifacts[0]!.localTreasuryId!);
    assert.match(restored.content.toString("utf8"), /retention and margin assumptions/);
    restored.content.fill(0);

    await service.reviewNode(outcome.id, node.id, {
      decision: "accepted",
      expectedGraphRevision: 1,
      activeReviewMinutes: 2,
      note: "Reviewed and accepted."
    });
    await waitFor(() => telemetry.getOutcome(outcome.id)?.status === "completed");
    assert.equal(telemetry.getOutcome(outcome.id)?.status, "completed");
  } finally {
    telemetry.close();
    await rm(root, { recursive: true, force: true });
  }
});

function legacyRun(outcomeId: string, workNodeId: string): AgentRun {
  return {
    id: "run-legacy-1",
    outcomeId,
    workNodeId,
    originalPrompt: "Prepare a concise launch recommendation with explicit assumptions",
    status: "running",
    trustPreset: "supervised",
    environmentKind: "local_checkout",
    integrationMode: "manual",
    budget: {
      maxCostUsd: 2,
      maxInputTokens: 20_000,
      maxOutputTokens: 4_000,
      maxTurns: 8,
      maxToolCalls: 10,
      maxWallTimeMs: 30 * 60_000
    },
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    turns: 0,
    toolCalls: 0,
    retryCount: 0,
    controllerRole: "controller",
    activeRoles: ["controller"],
    createdAt: "2026-08-17T12:00:00.000Z",
    updatedAt: "2026-08-17T12:00:00.000Z"
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for outcome completion.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
