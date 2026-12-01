import { createHash } from "node:crypto";
import type { OutcomeDetailsResponse, RunDetailsResponse, WorkAdmissionReceipt, WorkEvidenceRecord } from "@orchize/contracts";

/** Canonical objects, preserving array order; no executable or provider operation. */
function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

export function createWorkAdmission(input: {
  subjectId: string; subjectKind: WorkAdmissionReceipt["subjectKind"];
  adapter: WorkAdmissionReceipt["adapter"]; originalInput: string; scope: unknown; admittedAt: string;
  originalInputSha256?: string;
}): WorkAdmissionReceipt {
  const started = performance.now();
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  if (input.originalInputSha256 !== undefined && !/^[a-f0-9]{64}$/.test(input.originalInputSha256)) throw new Error("Invalid original input hash");
  return { version: 1, id: `admission:${input.subjectKind}:${input.subjectId}`, subjectId: input.subjectId,
    subjectKind: input.subjectKind, adapter: input.adapter, policyVersion: "orchize-admission-v1",
    originalInputSha256: input.originalInputSha256 ?? digest(input.originalInput), scopeSha256: digest(canonical(input.scope)),
    admittedAt: input.admittedAt, policyModelCalls: 0, receiptConstructionMs: performance.now() - started };
}

const unique = (values: string[]) => [...new Set(values)];
function validAdmission(receipt: WorkAdmissionReceipt | undefined, kind: "run" | "outcome", id: string, originalInput?: string): WorkAdmissionReceipt | null {
  return receipt?.version === 1 && receipt.subjectKind === kind && receipt.subjectId === id &&
    receipt.id === `admission:${kind}:${id}` && receipt.policyVersion === "orchize-admission-v1" &&
    /^[a-f0-9]{64}$/.test(receipt.originalInputSha256) && /^[a-f0-9]{64}$/.test(receipt.scopeSha256) &&
    (originalInput === undefined || receipt.originalInputSha256 === createHash("sha256").update(originalInput).digest("hex"))
    ? structuredClone(receipt) : null;
}

type OutcomeEvidenceSources = Pick<OutcomeDetailsResponse, "outcome" | "attempts" | "artifacts" | "events">;

export function projectOutcomeEvidence(details: OutcomeEvidenceSources): WorkEvidenceRecord {
  const { outcome } = details;
  const candidate = validAdmission(outcome.admission, "outcome", outcome.id);
  const admission = candidate?.originalInputSha256 === outcome.originalInputSha256 ? candidate : null;
  const assessment = outcome.assessment?.graphRevision === outcome.graph.revision ? outcome.assessment : undefined;
  const feedback = details.events.flatMap(event => {
    const value = event.payload.userFeedback;
    if (!value || typeof value !== "object") return [];
    const signal = value as Record<string, unknown>;
    if (signal.source !== "explicit_user" || typeof signal.reason !== "string" || typeof signal.idempotencyKey !== "string") return [];
    return [{ eventId: event.id, graphRevision: event.graphRevision, reason: signal.reason, idempotencyKey: signal.idempotencyKey }];
  });
  return { version: 1, id: `evidence:outcome:${outcome.id}`, subjectKind: "outcome", subjectId: outcome.id,
    outcomeId: outcome.id, admission, status: outcome.status, taskFamily: outcome.contract.taskFamily,
    decisionEventIds: details.events.filter(event => ["outcome.created", "attempt.started", "outcome.replan", "legacy_task.envelope_created", "legacy_task.run_attached"].includes(event.type)).map(event => event.id),
    executionAttemptIds: unique(details.attempts.map(attempt => attempt.id)),
    linkedRunIds: unique(details.attempts.flatMap(attempt => attempt.agentRunId ? [attempt.agentRunId] : [])),
    artifactIds: unique(details.artifacts.map(artifact => artifact.id)), feedback,
    assessment: assessment ? { id: assessment.id, status: assessment.status, activeReviewMinutes: assessment.activeReviewMinutes,
      reworkMinutes: assessment.reworkMinutes } : null,
    gaps: [...(!admission ? ["Historical admission binding is unavailable; no current policy version is assigned retroactively."] : []),
      ...(!assessment ? ["User acceptance and review/rework time are not yet recorded."] : [])] };
}

export function projectRunEvidence(details: RunDetailsResponse, outcome?: OutcomeEvidenceSources): WorkEvidenceRecord {
  const { run } = details;
  if (outcome && run.outcomeId !== outcome.outcome.id) throw new Error("Run evidence cannot join a foreign outcome.");
  const linked = outcome ? projectOutcomeEvidence(outcome) : undefined;
  const admission = validAdmission(run.admission, "run", run.id, run.originalPrompt);
  return { version: 1, id: `evidence:run:${run.id}`, subjectKind: "run", subjectId: run.id,
    outcomeId: run.outcomeId ?? null, admission, status: run.status, taskFamily: run.taskSpec?.taskType ?? null,
    decisionEventIds: details.events.filter(event => ["route.selected", "execution.deterministic_selected", "execution.step_route_selected"].includes(event.type)).map(event => event.id),
    executionAttemptIds: outcome?.attempts.filter(attempt => attempt.agentRunId === run.id).map(attempt => attempt.id) ?? [],
    linkedRunIds: [run.id], artifactIds: unique(details.artifacts.map(artifact => artifact.id)),
    feedback: linked?.feedback ?? [], assessment: linked?.assessment ?? null,
    gaps: [...(!admission ? ["Historical admission binding is unavailable; no current policy version is assigned retroactively."] : []),
      ...(run.outcomeId && !outcome ? ["Linked outcome feedback and acceptance were not supplied to this projection."] : []),
      "This projection links source records; it does not independently certify accounting, quality, adapter coverage or savings."] };
}

/** A legacy collector is a narrower source than full live run details. */
export function projectCollectedTrialEvidence(receipt: {
  taskId: string; status: string; outcomeId?: string; promptSha256?: string; admission?: WorkAdmissionReceipt;
  events?: Array<{ id: string; type: string }>; artifacts?: Array<{ id: string }>;
}): WorkEvidenceRecord {
  const candidate = validAdmission(receipt.admission, "run", receipt.taskId);
  const admission = candidate?.originalInputSha256 === receipt.promptSha256 ? candidate : null;
  return { version: 1, id: `evidence:run:${receipt.taskId}`, subjectKind: "run", subjectId: receipt.taskId,
    outcomeId: receipt.outcomeId ?? null, admission, status: receipt.status, taskFamily: null,
    decisionEventIds: (receipt.events ?? []).filter(event => ["route.selected", "execution.deterministic_selected", "execution.step_route_selected"].includes(event.type)).map(event => event.id),
    executionAttemptIds: [], linkedRunIds: [receipt.taskId], artifactIds: (receipt.artifacts ?? []).map(artifact => artifact.id),
    feedback: [], assessment: null,
    gaps: [...(!admission ? ["Historical admission binding is unavailable; no current policy version is assigned retroactively."] : []),
      "The context collector did not retain the full linked outcome, acceptance or feedback records.",
      "Quality and usage reconciliation remain in the collector-specific checks; this projection alone does not establish savings."] };
}

/** Validate minimal exported projections without accepting prompts, notes or credentials. */
export function validateWorkEvidenceRecord(value: unknown): value is WorkEvidenceRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as WorkEvidenceRecord;
  const keys = ["version", "id", "subjectKind", "subjectId", "outcomeId", "admission", "status", "taskFamily", "decisionEventIds",
    "executionAttemptIds", "linkedRunIds", "artifactIds", "feedback", "assessment", "gaps"];
  if (Object.keys(record).sort().join(",") !== keys.sort().join(",") || record.version !== 1 ||
      !["run", "outcome"].includes(record.subjectKind) || typeof record.subjectId !== "string" ||
      !/^[A-Za-z0-9_.:-]{1,160}$/.test(record.subjectId) ||
      record.id !== `evidence:${record.subjectKind}:${record.subjectId}` ||
      typeof record.status !== "string" || record.status.length > 100 ||
      !(record.outcomeId === null || typeof record.outcomeId === "string") ||
      (record.subjectKind === "outcome" && record.outcomeId !== record.subjectId) ||
      !(record.taskFamily === null || typeof record.taskFamily === "string")) return false;
  if (record.admission !== null) {
    const receipt = validAdmission(record.admission, record.subjectKind, record.subjectId);
    if (!receipt || Object.keys(receipt).sort().join(",") !== ["version", "id", "subjectId", "subjectKind", "adapter", "policyVersion",
      "originalInputSha256", "scopeSha256", "admittedAt", "policyModelCalls", "receiptConstructionMs"].sort().join(",") ||
      receipt.policyModelCalls !== 0 || typeof receipt.admittedAt !== "string" || !Number.isFinite(Date.parse(receipt.admittedAt)) ||
      !Number.isFinite(receipt.receiptConstructionMs) || receipt.receiptConstructionMs < 0 ||
      !["runtime.submitTask.v1", "router.tasks.http.v1", "phone.tasks.http.v1", "outcome.create.v1", "outcome.legacy.v1", "outcome.workspace.v1"].includes(receipt.adapter)) return false;
  }
  for (const key of ["decisionEventIds", "executionAttemptIds", "linkedRunIds", "artifactIds", "gaps"] as const) {
    if (!Array.isArray(record[key]) || record[key].length > 10000 ||
        !record[key].every(item => typeof item === "string" && item.length <= 1000)) return false;
  }
  if (!Array.isArray(record.feedback) || record.feedback.length > 10000) return false;
  if (record.feedback.some(signal => !signal || Object.keys(signal).sort().join(",") !== "eventId,graphRevision,idempotencyKey,reason" ||
      typeof signal.eventId !== "string" || !Number.isSafeInteger(signal.graphRevision) || signal.graphRevision < 1 ||
      typeof signal.reason !== "string" || !["wrong_result", "ignoring_instructions", "too_slow", "too_expensive", "too_many_interruptions"].includes(signal.reason) ||
      typeof signal.idempotencyKey !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(signal.idempotencyKey))) return false;
  if (record.assessment !== null) {
    const assessment = record.assessment;
    if (!assessment || Object.keys(assessment).sort().join(",") !== "activeReviewMinutes,id,reworkMinutes,status" ||
        typeof assessment.id !== "string" || !["accepted", "rejected", "abandoned"].includes(assessment.status) ||
        !Number.isFinite(assessment.activeReviewMinutes) || assessment.activeReviewMinutes < 0 ||
        !Number.isFinite(assessment.reworkMinutes) || assessment.reworkMinutes < 0) return false;
  }
  return true;
}
