import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ModelDescriptor, RouteCandidate, RoutePlan, RunEvent, ToolInvocation } from "@orchize/contracts";
import { createAdaptiveRoutingEnvelope, explorationCandidateAllowed, observeReplan, observeRepeatedToolFailure, selectStepRoute, unreviewedFileReads } from "./step-routing-policy.js";

function event(sequence: number, type: string, payload: RunEvent["payload"] = {}): RunEvent {
  return { sequence, id: `event-${sequence}`, type, payload, runId: "run", timestamp: "2026-11-19T00:00:00Z" };
}

function readReceipt(key: string, args: ToolInvocation["args"], ok: boolean): ToolInvocation {
  return { id: key, runId: "run", stepId: key, tool: "read_file", requestedBy: "controller",
    idempotencyKey: key, definitionVersion: 1, args, createdAt: "2026-11-19T00:00:00Z",
    status: ok ? "completed" : "failed", result: { taskId: "run", requestId: key, ok, output: ok ? "contents" : "missing file" } };
}

describe("mid-run evidence observer", () => {
  it("retains the route after one replan and pauses a streak until new progress or an explicit resume", () => {
    const replan = (seq: number) => event(seq, "agent.action", { action: "replan" });
    assert.equal(observeReplan([replan(1)]).action, "retain");
    const decision = observeReplan([replan(1), event(2, "execution.replan_observed"), replan(3)]);
    assert.equal(decision.action, "pause");
    assert.deepEqual(decision.evidenceIds, ["event-1", "event-3"]);
    for (const boundary of ["tool.completed", "run.resume", "run.retry", "run.replan"]) {
      assert.equal(observeReplan([replan(1), event(2, boundary), replan(3)]).action, "retain");
    }
  });

  it("counts distinct completed file reads since the last cross-file review", () => {
    const receipts = ["old", "first", "reread", "second", "failed", "unfinished"].map((key, i) =>
      readReceipt(key, { path: ["old.ts", "one.ts", "one.ts", "two.ts", "bad.ts", "waiting.ts"][i] }, key !== "failed"));
    const completion = (seq: number, key: string) => event(seq, "tool.completed", { tool: "read_file", idempotencyKey: key });
    const boundary = (seq: number) => event(seq, "execution.step_route_selected", { decision: { trigger: "cross_file_evidence_review" } });
    const history = [completion(1, "old"), boundary(2), completion(3, "first"), completion(4, "reread"), completion(5, "second"),
      event(6, "tool.failed", { tool: "read_file", idempotencyKey: "failed" })];
    assert.deepEqual(unreviewedFileReads(history, receipts), ["reread", "second"]);
    assert.deepEqual(unreviewedFileReads([...history, boundary(7)], receipts), []);
  });

  it("requires two distinct typed failure receipts with identical canonical arguments and recorded error", () => {
    const failed = (seq: number, key: string) => event(seq, "tool.failed", { idempotencyKey: key, tool: "read_file" });
    const history = [failed(1, "first"), failed(2, "second")];
    const first = readReceipt("first", { path: "missing", options: { start: 1, end: 2 } }, false);
    const second = readReceipt("second", { options: { end: 2, start: 1 }, path: "missing" }, false);
    const get = (key: string) => [first, second].find(receipt => receipt.idempotencyKey === key);
    assert.deepEqual(observeRepeatedToolFailure(history, get)?.evidenceIds, ["first", "second"]);
    assert.equal(observeRepeatedToolFailure([failed(1, "first"), failed(2, "first")], get), undefined);
    for (const boundary of ["tool.completed", "tool.cancelled", "tool.approval_rejected", "run.resume", "run.retry", "run.replan",
      "execution.tool_failure_observed", "patch.repeat_blocked"]) {
      assert.equal(observeRepeatedToolFailure([history[0]!, event(2, boundary), failed(3, "second")], get), undefined);
    }
    assert.equal(observeRepeatedToolFailure([...history, event(3, "execution.tool_failure_observed")], get), undefined);
    assert.equal(observeRepeatedToolFailure(history, () => undefined), undefined);
    first.status = "running";
    assert.equal(observeRepeatedToolFailure(history, get), undefined);
    first.status = "failed";
    first.result!.output = "file locked";
    assert.equal(observeRepeatedToolFailure(history, get), undefined);
    first.result!.output = "missing file";
    second.args.path = "different";
    assert.equal(observeRepeatedToolFailure(history, get), undefined);
  });
});

function fixtures() {
  const descriptors = ["routine", "review"].map((base, index): ModelDescriptor => ({
    id: `${base}:reasoning-${index ? "high" : "low"}`, baseModelId: base, provider: "codex", displayName: base,
    executionSettings: { reasoningEffort: index ? "high" : "low" }, supportedReasoningEfforts: ["low", "high"],
    capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    contextWindow: 128_000, maxOutputTokens: 16_000, privacyClass: "confidential",
    pricing: { inputPerMillionUsd: 0.000001, outputPerMillionUsd: 0.000001 },
    enabled: true, health: { available: true, successRate: 1, p50LatencyMs: 0, p95LatencyMs: 0, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
    metadata: { billingMode: "subscription", modelSelection: "explicit" }
  }));
  const candidates = descriptors.map((model): RouteCandidate => ({
    id: `codex:${model.id}`, strategy: "single_model",
    models: [{ id: model.id, baseModelId: model.baseModelId, provider: model.provider, role: "primary", executionSettings: model.executionSettings }],
    expectedSuccess: 0.7, expectedCostUsd: 0.000001, expectedLatencyMs: 4_500, approvalBurden: 0,
    eligible: false, rejectionReasons: ["quality_unproven", "measurement_unproven"], evidenceLevel: "catalog_estimate", utility: 0
  }));
  const route = { models: candidates[0]!.models, candidates } as RoutePlan;
  const envelope = createAdaptiveRoutingEnvelope(route, descriptors, {
    routineModelId: descriptors[0]!.id, reviewModelId: descriptors[1]!.id
  });
  return { descriptors, candidates, route, envelope };
}

describe("subscription step routing policy", () => {
  it("keeps an exact two-route scope and refuses execution before approval", () => {
    const f = fixtures();
    assert.equal(f.envelope.candidates.length, 2);
    assert.equal(f.envelope.paidApiBudgetUsd, 0);
    assert.throws(() => selectStepRoute({ ...f, invocationId: "one", intent: "routine", trigger: "evidence", evidenceIds: [], verified: false, estimatedInputTokens: 100 }), /not been approved/);
  });
  it("switches on review demand without converting catalogue priors into qualification", () => {
    const f = fixtures();
    f.envelope.approvedAt = new Date().toISOString();
    const routine = selectStepRoute({ ...f, invocationId: "one", intent: "routine", trigger: "evidence", evidenceIds: [], verified: false, estimatedInputTokens: 100 });
    const review = selectStepRoute({ ...f, previous: routine, invocationId: "two", intent: "review", trigger: "cross_file_evidence_review", evidenceIds: ["read-a", "read-b"], verified: false, estimatedInputTokens: 700 });
    assert.equal(review.selection.baseModelId, "review");
    assert.equal(review.selection.executionSettings?.reasoningEffort, "high");
    assert.equal(review.switchedBaseModel, true);
    assert.equal(review.qualification, "approved_exploration");
    assert.equal(review.evidenceLevel, "catalog_estimate");
    assert.equal(review.switchCost.estimatedReplayInputTokens, 700);
    assert.equal(review.switchCost.cacheReuse, "unknown");
    assert.equal(f.candidates[1]!.eligible, false);
    assert.deepEqual(f.candidates[1]!.rejectionReasons, ["quality_unproven", "measurement_unproven"]);
  });
  it("does not downshift an unverified synthesis or oscillate immediately after review", () => {
    const f = fixtures(); f.envelope.approvedAt = new Date().toISOString();
    const base = { ...f, evidenceIds: [], estimatedInputTokens: 500, trigger: "test" };
    const review = selectStepRoute({ ...base, invocationId: "one", intent: "review", verified: false });
    const held = selectStepRoute({ ...base, previous: review, invocationId: "two", intent: "synthesis", verified: true });
    assert.equal(held.candidateId, review.candidateId);
    const stillHeld = selectStepRoute({ ...base, previous: held, invocationId: "three", intent: "routine", verified: false });
    assert.equal(stillHeld.candidateId, review.candidateId);
    const downshift = selectStepRoute({ ...base, previous: stillHeld, invocationId: "four", intent: "routine", verified: true });
    assert.equal(downshift.selection.baseModelId, "routine");
  });
  it("never admits budget, privacy, measured quality failure, wrong providers or unsupported effort", () => {
    const f = fixtures();
    for (const reason of ["budget", "quality", "privacy:review", "model_unavailable:review", "tools:review"]) {
      assert.equal(explorationCandidateAllowed({ ...f.candidates[0]!, rejectionReasons: [reason] }, f.descriptors), false, reason);
    }
    const api = structuredClone(f.candidates[0]!); api.models[0]!.provider = "openai";
    assert.equal(explorationCandidateAllowed(api, f.descriptors), false);
    f.descriptors[0]!.supportedReasoningEfforts = ["high"];
    assert.equal(explorationCandidateAllowed(f.candidates[0]!, f.descriptors), false);
  });
  it("rechecks availability and exact controls within the approved envelope", () => {
    const f = fixtures(); f.envelope.approvedAt = new Date().toISOString();
    const input = { ...f, invocationId: "one", intent: "routine" as const, trigger: "evidence", evidenceIds: [], verified: false, estimatedInputTokens: 100 };
    f.descriptors[0]!.enabled = false;
    assert.throws(() => selectStepRoute(input), /unavailable or outside/);
    f.descriptors[0]!.enabled = true;
    f.envelope.candidates[0]!.selection.executionSettings = { reasoningEffort: "high" };
    assert.throws(() => selectStepRoute(input), /unavailable or outside/);
  });
  it("rejects unknown requested preferences instead of silently choosing another route", () => {
    const f = fixtures();
    assert.throws(() => createAdaptiveRoutingEnvelope(f.route, f.descriptors, { routineModelId: "missing", reviewModelId: f.descriptors[1]!.id }), /requires available/);
  });
});
