import { createHash } from "node:crypto";
import type { OutcomeDetailsResponse, OutcomeLearningEvidence } from "@orchize/contracts";
import { projectOutcomeEvidence } from "./work-evidence.js";
import { projectRequestLineage } from "./outcome-request-lineage.js";
import { projectLearningConsent } from "./outcome-learning-consent.js";
const FEEDBACK_REASONS = new Set(["wrong_result", "ignoring_instructions", "too_slow", "too_expensive", "too_many_interruptions"]);

/** Corrected assessments replace the effective signal; prior observations are never extra cases. */
export function projectOutcomeLearningEvidence(details: OutcomeDetailsResponse): OutcomeLearningEvidence {
  const consent = projectLearningConsent(details.outcome.id, details.events);
  const evidence = projectOutcomeEvidence(details);
  const recorded = details.outcome.assessment;
  const current = recorded?.graphRevision === details.outcome.graph.revision ? recorded : undefined;
  const assessment = current ? { id: current.id, revision: current.revision ?? 1, status: current.status, activeReviewMinutes: current.activeReviewMinutes, reworkMinutes: current.reworkMinutes } : null;
  const configurations = details.attempts.map(attempt => ({
    attemptId: attempt.id, nodeId: attempt.workNodeId, executor: attempt.executor, status: attempt.status,
    provider: attempt.modelRoute?.provider ?? null,
    requestedModelId: attempt.modelRoute?.requestedModelId ?? null,
    selectionId: attempt.modelRoute?.selectionId ?? null,
    requestedReasoningEffort: attempt.modelRoute?.requestedReasoningEffort ?? null,
    routePlanId: attempt.modelRoute?.routePlanId ?? null
  })).sort((a, b) => a.attemptId.localeCompare(b.attemptId));
  const body: Omit<OutcomeLearningEvidence, "snapshotSha256"> = {
    version: 1, outcomeId: details.outcome.id, graphRevision: details.outcome.graph.revision, scope: "local_user", consent,
    originalInputSha256: evidence.admission?.originalInputSha256 ?? null,
    requestLineage: details.requestLineage ?? projectRequestLineage(details.outcome),
    taskFamily: details.outcome.contract.taskFamily, assessment, attribution: "whole_outcome", configurations,
    feedback: evidence.feedback.filter(item => FEEDBACK_REASONS.has(item.reason)).map(item => ({ eventId: item.eventId, reason: item.reason })).sort((a, b) => a.eventId.localeCompare(b.eventId)),
    policyStatus: !consent.enabled ? "learning_disabled" : assessment ? "requires_separate_case_evaluation" : "awaiting_outcome_assessment",
    gaps: [
      ...(!consent.enabled ? ["Local routing learning is off for this task. Operational records remain retained; revocation is not deletion."] : []),
      ...(!evidence.admission ? ["Original admission is unbound; do not infer a distinct evaluation case."] : []),
      ...(!assessment ? ["Model or tool completion is not user acceptance."] : []),
      ...(recorded && !current ? ["The recorded assessment concerns an earlier graph revision; revised work has not been assessed."] : []),
      ...(configurations.some(item => item.executor === "routed_model" && (!item.requestedModelId || !item.selectionId)) ? ["Some exact requested model configurations are unavailable; historical base models are not effort evidence."] : []),
      "Whole-outcome feedback does not identify which individual route, tool or team member caused the result.",
      "Provider internal execution, exact reusable harness identity and separate-case policy evaluation are not established by this record."
    ]
  };
  return { ...body, snapshotSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
}
