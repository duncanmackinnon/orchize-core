import assert from "node:assert/strict";
import test from "node:test";
import type { OutcomeDetailsResponse } from "@orchize/contracts";
import { OutcomeCompiler } from "../outcomes/outcome-compiler.js";
import { createWorkAdmission } from "./work-evidence.js";
import { projectOutcomeLearningEvidence } from "./outcome-learning-evidence.js";

function details(): OutcomeDetailsResponse {
  const outcome = new OutcomeCompiler().compile({ prompt: "Debug the supplied program. PRIVATE ORIGINAL SOURCE" });
  outcome.status = "completed";
  outcome.admission = createWorkAdmission({ subjectId: outcome.id, subjectKind: "outcome", adapter: "outcome.create.v1", originalInput: "Debug the supplied program. PRIVATE ORIGINAL SOURCE", originalInputSha256: outcome.originalInputSha256, scope: {}, admittedAt: outcome.createdAt });
  return { outcome, attempts: [], artifacts: [], verifications: [], economics: [], events: [], externalActions: [] };
}

test("completion alone supplies no accepted learning signal and no private content", () => {
  const source = details();
  const projected = projectOutcomeLearningEvidence(source);
  assert.equal(projected.assessment, null);
  assert.equal(projected.policyStatus, "learning_disabled");
  assert.equal(projected.consent.enabled, false);
  assert.equal(projected.originalInputSha256, source.outcome.originalInputSha256);
  assert.equal(JSON.stringify(projected).includes("PRIVATE"), false);
  assert.equal(projected.snapshotSha256, projectOutcomeLearningEvidence(source).snapshotSha256);
});

test("correction replaces one effective signal, invalidates its fingerprint, and excludes notes/history", () => {
  const source = details();
  source.outcome.assessment = { id: "first", revision: 1, outcomeId: source.outcome.id, graphRevision: 1, idempotencyKey: "initial-key", status: "accepted", activeReviewMinutes: 1, reworkMinutes: 0, notes: "PRIVATE NOTES", assessor: "local_user", assessedAt: source.outcome.createdAt };
  const original = projectOutcomeLearningEvidence(source);
  source.assessmentHistory = [structuredClone(source.outcome.assessment)];
  source.outcome.assessment = { ...source.outcome.assessment, id: "correction", revision: 2, supersedesAssessmentId: "first", status: "rejected", reworkMinutes: 4 };
  const current = projectOutcomeLearningEvidence(source);
  assert.equal(current.assessment?.status, "rejected");
  assert.equal(current.assessment?.revision, 2);
  assert.notEqual(current.snapshotSha256, original.snapshotSha256);
  assert.equal(current.attribution, "whole_outcome");
  assert.equal(current.policyStatus, "learning_disabled");
  assert.equal(JSON.stringify(current).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(current).includes("initial-key"), false);
  source.outcome.graph.revision = 2;
  const replanned = projectOutcomeLearningEvidence(source);
  assert.equal(replanned.assessment, null);
  assert.equal(replanned.policyStatus, "learning_disabled");
  assert.match(replanned.gaps.join(" "), /earlier graph revision/);
});

test("exact requested model and effort stay separate; historical base names never gain guessed controls", () => {
  const source = details();
  source.attempts = [{ id: "attempt", outcomeId: source.outcome.id, workNodeId: source.outcome.graph.nodes[0]!.id, sequence: 1, executor: "routed_model", executorId: "router", modelRoute: { provider: "codex", model: "model", strategyVersion: "v1" }, inputArtifactIds: [], inputHashes: [], status: "succeeded", cashUsd: 0, humanMinutes: 0, startedAt: source.outcome.createdAt, resultArtifactIds: [], verificationIds: [] }];
  const historical = projectOutcomeLearningEvidence(source);
  assert.equal(historical.configurations[0]?.requestedModelId, null);
  assert.equal(historical.configurations[0]?.requestedReasoningEffort, null);
  assert.match(historical.gaps.join(" "), /historical base models/);
  Object.assign(source.attempts[0]!.modelRoute!, { requestedModelId: "model", selectionId: "model:reasoning-low", requestedReasoningEffort: "low", routePlanId: "route-id" });
  const exact = projectOutcomeLearningEvidence(source);
  assert.equal(exact.configurations[0]?.selectionId, "model:reasoning-low");
  assert.equal(exact.configurations[0]?.requestedReasoningEffort, "low");
  assert.notEqual(exact.snapshotSha256, historical.snapshotSha256);
  delete source.outcome.admission;
  assert.equal(projectOutcomeLearningEvidence(source).originalInputSha256, null);
});
