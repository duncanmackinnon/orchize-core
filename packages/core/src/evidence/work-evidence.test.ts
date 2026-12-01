import test from "node:test";
import assert from "node:assert/strict";
import type { AgentTask, RunDetailsResponse } from "@orchize/contracts";
import { createWorkAdmission, projectRunEvidence } from "./work-evidence.js";

function details(): RunDetailsResponse {
  const run: AgentTask = { id: "run-1", originalPrompt: " Preserve  this.\n", prompt: "Preserve  this.",
    status: "completed", trustPreset: "read_only", environmentKind: "local_checkout",
    budget: { maxCostUsd: 0, maxInputTokens: 1000, maxOutputTokens: 1000, maxWallTimeMs: 1000, maxTurns: 1, maxToolCalls: 0 },
    costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0, toolCalls: 0, retryCount: 0,
    controllerRole: "controller", activeRoles: ["controller"], createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z" };
  return { runId: run.id, run, events: [], steps: [], artifacts: [], messages: [], modelCharges: [], toolInvocations: [], checkpoints: [] };
}

test("admission hashes exact inputs and canonical scope without leaking their contents", () => {
  const base = { subjectId: "run-1", subjectKind: "run" as const, adapter: "runtime.submitTask.v1" as const,
    originalInput: "PRIVATE-source\n", scope: { permission: "read", budget: 0 }, admittedAt: "2026-10-28T00:00:00Z" };
  const first = createWorkAdmission(base);
  const reordered = createWorkAdmission({ ...base, scope: { budget: 0, permission: "read" } });
  assert.equal(first.scopeSha256, reordered.scopeSha256);
  assert.notEqual(first.originalInputSha256, createWorkAdmission({ ...base, originalInput: "PRIVATE-source" }).originalInputSha256);
  assert.notEqual(first.scopeSha256, createWorkAdmission({ ...base, scope: { permission: "write", budget: 0 } }).scopeSha256);
  assert.ok(first.receiptConstructionMs >= 0 && Number.isFinite(first.receiptConstructionMs));
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE-source|permission/);
  assert.equal(first.policyModelCalls, 0);
});

test("historical projections keep admission unknown and never fabricate route or acceptance evidence", () => {
  const source = details(), before = structuredClone(source);
  const record = projectRunEvidence(source);
  assert.equal(record.admission, null);
  assert.equal(record.assessment, null);
  assert.deepEqual(record.decisionEventIds, []);
  assert.match(record.gaps[0]!, /Historical admission/);
  assert.deepEqual(source, before);
});

test("run evidence rejects foreign subject receipts and changed original input", () => {
  const source = details();
  source.run.admission = createWorkAdmission({ subjectId: source.run.id, subjectKind: "run", adapter: "runtime.submitTask.v1",
    originalInput: source.run.originalPrompt, scope: {}, admittedAt: source.run.createdAt });
  assert.equal(projectRunEvidence(source).admission?.id, source.run.admission.id);
  source.run.originalPrompt += "changed";
  assert.equal(projectRunEvidence(source).admission, null);
  source.run.admission.subjectId = "other-run";
  assert.equal(projectRunEvidence(source).admission, null);
});
