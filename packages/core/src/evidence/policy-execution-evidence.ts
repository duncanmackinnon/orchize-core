import { createHash } from "node:crypto";
import type { ModelSelection, RoutingPolicyProposal } from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { FrozenEvaluation, PolicyEvaluationArmBinding } from "./routing-policy-evaluations.js";
import { routingPolicyScope } from "./routing-policy-proposals.js";
import { projectLearningConsent } from "./outcome-learning-consent.js";

type ArmState = "unbound" | "waiting" | "running" | "awaiting_review" | "not_dispatched" | "completed" | "failed" | "cancelled" | "unresolved_usage" | "invalid_receipt" | "stale";
export interface PolicyArmExecutionEvidence {
  arm: "candidate" | "baseline";
  targetOutcomeId: string | null;
  state: ArmState;
  bindingCurrent: boolean;
  terminalReceiptsComplete: boolean;
  usageReceiptsComplete: boolean;
  dispatches: Array<{ runId: string; status: string | null; identityValid: boolean; chargeIds: string[]; usageKnown: boolean }>;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  providerCashUsd: number | null;
  outcomeWallTimeMs: number | null;
  assessment: { id: string; revision: number; status: string; activeReviewMinutes: number; reworkMinutes: number } | null;
  verificationCounts: { passed: number; failed: number; unavailable: number; requires_human: number };
  artifacts: Array<{ id: string; sha256: string; verificationState: string }>;
  limitViolations: string[];
  gaps: string[];
}
export interface PolicyExecutionEvidence {
  version: 1;
  evaluationId: string;
  manifestSha256: string;
  sourceCurrent: boolean;
  snapshotSha256: string;
  registeredCases: number;
  boundArms: number;
  receiptedArms: number;
  executionPairs: number;
  missingExecutionPairs: number;
  independentlyReviewedPairs: 0;
  promotionEligible: false;
  fullEconomicAccounting: "not_established";
  cases: Array<{ caseId: string; order: "orchize_first" | "baseline_first"; candidate: PolicyArmExecutionEvidence; baseline: PolicyArmExecutionEvidence }>;
}
const terminal = new Set(["completed", "failed", "cancelled"]);
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const tokens = (value: unknown): value is number => nonnegative(value) && Number.isSafeInteger(value);

/** Read-only projection: usage comes from claimed run receipts, never caller-supplied result figures. */
export function collectPolicyExecutionEvidence(telemetry: TelemetryStore, evaluation: FrozenEvaluation, sourceCurrent: boolean,
  matches: (selection: ModelSelection, configuration: RoutingPolicyProposal["configuration"]) => boolean): PolicyExecutionEvidence {
  const source = telemetry.listRoutingPolicyProposalEvents().find(row => (row.payload.proposal as { id?: string })?.id === evaluation.proposalId);
  const proposal = source?.payload.proposal as RoutingPolicyProposal | undefined;
  const bindings = telemetry.listEvaluationArmBindings(source?.outcomeId ?? "", evaluation.id);
  function arm(caseId: string, side: "candidate" | "baseline"): PolicyArmExecutionEvidence {
    const row = bindings.find(item => item.payload.caseId === caseId && item.payload.arm === side);
    const base: PolicyArmExecutionEvidence = { arm: side, targetOutcomeId: row?.targetOutcomeId ?? null,
      state: "unbound", bindingCurrent: false, terminalReceiptsComplete: false, usageReceiptsComplete: false, dispatches: [], inputTokens: null,
      outputTokens: null, cachedInputTokens: null, providerCashUsd: null, outcomeWallTimeMs: null, assessment: null,
      verificationCounts: { passed: 0, failed: 0, unavailable: 0, requires_human: 0 }, artifacts: [], limitViolations: [], gaps: [] };
    if (!row) { base.gaps.push("No outcome was bound to this arm."); return base; }
    const binding = row.payload as unknown as PolicyEvaluationArmBinding;
    const outcome = telemetry.getOutcome(row.targetOutcomeId);
    if (!outcome) { base.state = "invalid_receipt"; base.gaps.push("The bound outcome is unavailable."); return base; }
    const expected = side === "candidate" ? proposal?.configuration : evaluation.registration.baselineConfiguration;
    const declaredCase = evaluation.registration.cases.find(item => item.caseId === caseId);
    const consent = projectLearningConsent(outcome.id, telemetry.listOutcomeEvents(outcome.id));
    base.bindingCurrent = Boolean(consent.enabled && consent.revision === binding.targetConsentRevision && proposal && expected && binding.manifestSha256 === evaluation.manifestSha256 &&
      declaredCase?.originalInputSha256 === binding.requestSha256 && routingPolicyScope(outcome) === proposal.scopeSha256 &&
      (Object.keys(expected) as Array<keyof typeof expected>).every(field => expected[field] === binding.configuration[field]) &&
      outcome.graph.revision === binding.targetGraphRevision && outcome.admission?.originalInputSha256 === binding.requestSha256);
    const claims = telemetry.listOutcomeEvents(outcome.id).filter(event => event.type === "learning.evaluation_dispatch_claimed" && event.payload.bindingId === binding.id);
    const input: number[] = [], output: number[] = [], cached: number[] = [], cash: number[] = [];
    let allIdentityValid = true, allUsageKnown = true, allRunsTerminal = true, allCacheKnown = true, allCashKnown = true;
    for (const claim of claims) {
      const runId = String(claim.payload.runId), run = telemetry.getRun(runId), charges = telemetry.listRunModelCharges(runId);
      const identityValid = Boolean(run && run.outcomeId === outcome.id && run.workNodeId === claim.payload.nodeId &&
        claim.graphRevision === binding.targetGraphRevision && claim.payload.manifestSha256 === evaluation.manifestSha256 &&
        run.routePlan?.models.length === 1 && matches(run.routePlan.models[0]!, binding.configuration) &&
        Number.isFinite(Date.parse(run.createdAt)) && Date.parse(run.createdAt) >= Date.parse(binding.boundAt) &&
        charges.every(charge => charge.outcomeId === outcome.id && charge.workNodeId === run.workNodeId && charge.provider === binding.configuration.provider));
      const usageKnown = identityValid && charges.length > 0 && charges.every(charge => tokens(charge.inputTokens) && tokens(charge.outputTokens));
      base.dispatches.push({ runId, status: run?.status ?? null, identityValid, chargeIds: charges.map(charge => charge.id), usageKnown });
      allIdentityValid &&= identityValid; allUsageKnown &&= usageKnown; allRunsTerminal &&= Boolean(run && terminal.has(run.status));
      if (usageKnown) {
        input.push(...charges.map(charge => charge.inputTokens)); output.push(...charges.map(charge => charge.outputTokens));
        // The charge table historically defaulted absent cached counts to zero.
        // A raw run count must confirm provenance before that zero is called measured.
        const cacheKnown = tokens(run?.cachedInputTokens) && charges.every(charge => tokens(charge.cachedInputTokens) && charge.cachedInputTokens <= charge.inputTokens);
        allCacheKnown &&= cacheKnown;
        if (cacheKnown) cached.push(...charges.map(charge => charge.cachedInputTokens!));
        const cashKnown = charges.every(charge => nonnegative(charge.totalCostUsd) &&
          (charge.costSource === "provider_reported" || charge.costSource === "subscription_included"));
        allCashKnown &&= cashKnown;
        if (cashKnown) cash.push(...charges.map(charge => charge.totalCostUsd));
      }
    }
    if (claims.length && allUsageKnown) {
      base.inputTokens = input.reduce((sum, value) => sum + value, 0);
      base.outputTokens = output.reduce((sum, value) => sum + value, 0);
      if (allCacheKnown) base.cachedInputTokens = cached.reduce((sum, value) => sum + value, 0);
      if (allCashKnown) base.providerCashUsd = cash.reduce((sum, value) => sum + value, 0);
    }
    const currentAssessment = outcome.assessment?.graphRevision === binding.targetGraphRevision && base.bindingCurrent ? outcome.assessment : undefined;
    if (currentAssessment) base.assessment = { id: currentAssessment.id, revision: currentAssessment.revision ?? 1, status: currentAssessment.status,
      activeReviewMinutes: currentAssessment.activeReviewMinutes, reworkMinutes: currentAssessment.reworkMinutes };
    const claimedRunIds = new Set(base.dispatches.map(dispatch => dispatch.runId));
    const attemptIds = new Set(telemetry.listExecutionAttempts(outcome.id).filter(attempt => attempt.agentRunId && claimedRunIds.has(attempt.agentRunId)).map(attempt => attempt.id));
    for (const verification of telemetry.listVerifications(outcome.id).filter(item => item.attemptId && attemptIds.has(item.attemptId))) {
      base.verificationCounts[verification.status]++;
    }
    base.artifacts = telemetry.listOutcomeArtifacts(outcome.id).filter(item => item.producingAttemptId && attemptIds.has(item.producingAttemptId))
      .map(item => ({ id: item.id, sha256: item.contentHash, verificationState: item.verificationState }));
    if (outcome.startedAt && outcome.completedAt && Number.isFinite(Date.parse(outcome.startedAt)) &&
        Number.isFinite(Date.parse(outcome.completedAt)) && Date.parse(outcome.completedAt) >= Date.parse(outcome.startedAt)) {
      base.outcomeWallTimeMs = Date.parse(outcome.completedAt) - Date.parse(outcome.startedAt);
    }
    base.usageReceiptsComplete = base.bindingCurrent && claims.length > 0 && allIdentityValid && allUsageKnown && allRunsTerminal;
    base.terminalReceiptsComplete = base.usageReceiptsComplete && terminal.has(outcome.status);
    base.state = !base.bindingCurrent ? "stale" : !allIdentityValid ? "invalid_receipt" : !claims.length
      ? terminal.has(outcome.status) ? "not_dispatched" : "waiting"
      : allRunsTerminal && !allUsageKnown ? "unresolved_usage"
      : base.terminalReceiptsComplete ? outcome.status as "completed" | "failed" | "cancelled"
      : base.usageReceiptsComplete && outcome.status === "awaiting_approval" ? "awaiting_review" : "running";
    if (claims.length > binding.limits.maxModelCalls) base.limitViolations.push("model_call_limit");
    if (base.inputTokens !== null && base.inputTokens > binding.limits.maxInputTokens) base.limitViolations.push("input_allowance");
    if (base.outputTokens !== null && base.outputTokens > binding.limits.maxOutputTokens) base.limitViolations.push("output_allowance");
    if (base.providerCashUsd !== null && base.providerCashUsd > binding.limits.maxAdditionalApiUsd) base.limitViolations.push("additional_api_spend");
    if (base.outcomeWallTimeMs !== null && base.outcomeWallTimeMs > binding.limits.maxWallTimeMs) base.limitViolations.push("wall_time_limit");
    if (!allIdentityValid) base.gaps.push("A claimed execution does not match its bound target, configuration or manifest.");
    if (claims.length && !allUsageKnown) base.gaps.push("At least one dispatch lacks a valid usage receipt; zero consumption is not inferred.");
    if (base.cachedInputTokens === null) base.gaps.push("Complete cached-input accounting is unavailable.");
    if (base.providerCashUsd === null) base.gaps.push("Provider cash charges are unknown or estimated, not measured here.");
    if (!base.assessment) base.gaps.push("No current-plan user assessment is recorded for this arm.");
    base.gaps.push("Independent blinded review and complete subscription/compute/overhead accounting are not established by execution receipts.");
    return base;
  }
  const cases = evaluation.assignments.map(assignment => ({ caseId: assignment.caseId, order: assignment.order,
    candidate: arm(assignment.caseId, "candidate"), baseline: arm(assignment.caseId, "baseline") }));
  const arms = cases.flatMap(item => [item.candidate, item.baseline]);
  const executionPairs = cases.filter(item => item.candidate.terminalReceiptsComplete && item.baseline.terminalReceiptsComplete).length;
  const body = { version: 1 as const, evaluationId: evaluation.id, manifestSha256: evaluation.manifestSha256, sourceCurrent,
    registeredCases: cases.length, boundArms: arms.filter(item => item.targetOutcomeId !== null).length,
    receiptedArms: arms.filter(item => item.usageReceiptsComplete).length, executionPairs,
    missingExecutionPairs: cases.length - executionPairs, independentlyReviewedPairs: 0 as const,
    promotionEligible: false as const, fullEconomicAccounting: "not_established" as const, cases };
  return { ...body, snapshotSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
}
