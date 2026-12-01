import { createHash } from "node:crypto";
import type { ContextTrial, RunDetailsResponse, RunEvent } from "@orchize/contracts";
import { CONTEXT_EXECUTION_LIMITS } from "../context/context-decomposition.js";
import {
  CONTEXT_TRIAL_ALGORITHM_SHA256,
  CONTEXT_TRIAL_BUDGET,
  contextTrialVariant,
  parseContextTrial
} from "../context/context-trial.js";
import { parseContextSubmission } from "../context/context-corpus.js";
import { reconcileContextUsage } from "./context-usage-evidence.js";

type Usage = NonNullable<ReturnType<typeof reconcileContextUsage>>;
type TokenTotals = Usage["totals"];

const terminal = new Set(["completed", "failed", "cancelled"]);
const trialEventTypes = new Set([
  "execution.context_scope_approved",
  "context.execution_started",
  "context.execution_completed",
  "context.execution_stopped"
]);

/**
 * Independently reconcile one preregistered context-comparison run.
 *
 * This consumes the complete authoritative run details. It reports durable
 * route and adapter-request evidence, not hidden provider execution internals,
 * semantic quality, subscription value, or capability per dollar.
 */
export function reconcileContextTrial(details: RunDetailsResponse) {
  if (details.run.contextTrial === undefined) return undefined;

  const issues: string[] = [];
  const run = details.run;
  let trial: ContextTrial | null = null;
  try {
    trial = parseContextTrial(run.contextTrial) ?? null;
  } catch {
    issues.push("The persisted context trial contract is invalid.");
  }

  let corpusSha256: string | null = null;
  try {
    const submission = parseContextSubmission(run.originalPrompt);
    if (!submission) issues.push("The trial has no typed original context submission.");
    else corpusSha256 = submission.sha256;
  } catch {
    issues.push("The original context submission fails structural or content integrity checks.");
  }

  verifyOriginalPromptArtifact(details, issues);
  verifySubmittedTrial(details, trial, issues);

  const usage = reconcileContextUsage(details);
  if (!usage) issues.push("Context usage could not be reconciled from the original submission.");
  else issues.push(...usage.issues);

  let baseModelId: string | null = null;
  let requestedEffort: string | null = null;
  if (trial) {
    ({ baseModelId, effort: requestedEffort } = contextTrialVariant(trial));
    if (trial.algorithmSha256 !== CONTEXT_TRIAL_ALGORITHM_SHA256) {
      issues.push("The trial algorithm hash differs from this frozen executor.");
    }
    verifyFixedRunControls(run, trial, baseModelId, requestedEffort, issues);
  }

  const modelSteps = details.steps.filter((step) => step.kind === "model");
  if (modelSteps.length > CONTEXT_TRIAL_BUDGET.maxTurns) {
    issues.push("The trial contains more model steps than its frozen call ceiling.");
  }
  if (trial && baseModelId && requestedEffort) {
    for (const step of modelSteps) {
      const route = Array.isArray(step.metadata?.route) ? step.metadata.route : [];
      if (route.length !== 1 || !matchesRequestedRoute(route[0], trial, baseModelId, requestedEffort)) {
        issues.push(`Model step ${step.id} does not record the exact fixed Codex variant, base model, and effort.`);
      }
    }
    verifyAdapterRequests(usage, baseModelId, requestedEffort, issues);
  }

  verifyCharges(details, trial, baseModelId, issues);
  verifyRegisteredUsageCeilings(usage, issues);

  const scope = verifyApprovalAndEvents(details, trial, corpusSha256, issues);
  const executionElapsedMs = executionElapsed(details.events, trial, corpusSha256, scope.scopeHash, issues);
  const uniqueIssues = [...new Set(issues)];
  const chargeTotal = safeChargeTotal(details.modelCharges.map(charge => charge.totalCostUsd));
  const chargeProvenanceVerified = details.modelCharges.length > 0 &&
    details.modelCharges.every(charge =>
      charge.provider === "codex" &&
      charge.costSource === "subscription_included" &&
      charge.totalCostUsd === 0);
  const failedCalls = modelSteps
    .filter(step => step.status === "failed" && step.metadata?.invocationPhase !== "prepared")
    .slice(0, CONTEXT_TRIAL_BUDGET.maxTurns)
    .map(step => ({
      invocationId: step.idempotencyKey.startsWith(`${run.id}:model:`)
        ? step.idempotencyKey.slice(`${run.id}:model:`.length)
        : step.idempotencyKey,
      error: typeof step.error === "string" ? step.error.slice(0, 2_000) : null
    }));

  return {
    version: 1 as const,
    scope: "context_comparison_trial_v1" as const,
    runId: run.id,
    status: run.status,
    trial,
    corpusSha256,
    contextScopeHash: scope.scopeHash,
    evidence: uniqueIssues.length ? "unresolved" as const : "verified" as const,
    accounting: usage?.accounting ?? "unresolved" as const,
    calls: {
      dispatched: usage?.dispatchedCalls ?? countDispatched(modelSteps),
      receipted: usage?.receiptedCalls ?? 0,
      failedDispatches: usage?.failedDispatches ?? failedCalls.length,
      failedCalls
    },
    usage: {
      totals: usage?.totals ?? unknownTotals(),
      observedChargeTotals: usage?.observedChargeTotals ?? unknownTotals()
    },
    requestedRoute: {
      provider: trial ? "codex" as const : null,
      modelId: trial?.modelId ?? null,
      baseModelId,
      requestedEffort,
      configurationEvidence: trial ? "retained_runtime_route" as const : "not_observed" as const,
      requestedEffortEvidence: usage?.requestedControls.length
        ? "provider_adapter_request_only" as const
        : "not_observed" as const,
      adapterRequestsObserved: usage?.requestedControls.length ?? 0,
      providerInternalExecution: "not_observed" as const
    },
    chargeProvenance: {
      status: details.modelCharges.length === 0
        ? "not_observed" as const
        : chargeProvenanceVerified ? "verified" as const : "unresolved" as const,
      provider: chargeProvenanceVerified ? "codex" as const : null,
      costSource: chargeProvenanceVerified ? "subscription_included" as const : null,
      observedProviderCashUsd: chargeTotal
    },
    timing: {
      elapsedMsIncludingApproval: usage?.elapsedMsIncludingApproval ?? totalElapsed(run.createdAt, run.completedAt),
      executionElapsedMs,
      executionTimingPurpose: "diagnostic_only" as const,
      admissionClock: "created_at_through_completed_at_including_approval" as const
    },
    terminalError: typeof run.error === "string" ? run.error.slice(0, 2_000) : null,
    issues: uniqueIssues,
    quality: "not_assessed" as const,
    capabilityPerDollar: "not_established" as const,
    dollarSavings: "not_established" as const,
    semantics: "Requested effort is durable runtime and provider-adapter request evidence only; it does not observe hidden provider execution. Failed calls remain in dispatch accounting. Missing receipts and cache measurements remain unknown. Total elapsed time retains the registered clock including approval; execution-only time is diagnostic and does not replace or reinterpret the frozen 300-second admission limit. Zero observed provider cash is not a quality, savings, allowance, quota, or capability-per-dollar claim."
  };
}

function verifyOriginalPromptArtifact(details: RunDetailsResponse, issues: string[]): void {
  const prompts = details.artifacts.filter(artifact =>
    artifact.kind === "prompt" && artifact.label === "Original prompt" && artifact.metadata?.immutable === true);
  if (prompts.length !== 1) {
    issues.push("The immutable original-prompt artifact is missing or duplicated.");
    return;
  }
  const prompt = prompts[0]!;
  if (prompt.content !== details.run.originalPrompt ||
      typeof prompt.content !== "string" || sha256(prompt.content) !== prompt.sha256) {
    issues.push("The immutable original-prompt artifact differs from the submitted bytes or its digest.");
  }
}

function verifySubmittedTrial(
  details: RunDetailsResponse,
  trial: ContextTrial | null,
  issues: string[]
): void {
  const submitted = details.events.filter(event => event.type === "run.submitted");
  if (submitted.length !== 1 || !trial || !sameJson(submitted[0]!.payload.contextTrial, trial)) {
    issues.push("The submitted trial identity is missing, duplicated, or differs from the retained run.");
  }
}

function verifyFixedRunControls(
  run: RunDetailsResponse["run"],
  trial: ContextTrial,
  baseModelId: string,
  effort: string,
  issues: string[]
): void {
  if (run.trustPreset !== "read_only" || run.hostExecutionPolicy !== "sealed_only" ||
      run.adaptiveRouting !== undefined || run.forcedRoute?.kind !== "model" ||
      run.forcedRoute.provider !== "codex" || run.forcedRoute.id !== trial.modelId ||
      !sameJson(run.budget, CONTEXT_TRIAL_BUDGET)) {
    issues.push("The run controls differ from the frozen Read Only context-trial scope.");
  }
  const models = run.routePlan?.models ?? [];
  if (models.length !== 1 || !matchesRequestedRoute(models[0], trial, baseModelId, effort) ||
      run.routePlan?.modelStrategy === "fusion_panel") {
    issues.push("The run route does not contain exactly the registered Codex model variant and effort.");
  }
}

function matchesRequestedRoute(
  value: unknown,
  trial: ContextTrial,
  baseModelId: string,
  effort: string
): boolean {
  const route = record(value);
  const settings = record(route.executionSettings);
  return route.id === trial.modelId && route.baseModelId === baseModelId &&
    route.provider === "codex" && settings.reasoningEffort === effort;
}

function verifyAdapterRequests(
  usage: Usage | undefined,
  baseModelId: string,
  effort: string,
  issues: string[]
): void {
  if (!usage) return;
  for (const request of usage.requestedControls) {
    const controls = request.requestedControls;
    if (controls.evidence !== "provider_adapter_request" ||
        controls.requestedModel !== baseModelId || controls.modelOverride !== baseModelId ||
        controls.reasoningEffortOverride !== effort) {
      issues.push(`Dispatch ${request.invocationId} lacks the exact provider-adapter model and effort request evidence.`);
    }
  }
  if (usage.requestedControls.length !== usage.receiptedCalls) {
    issues.push("Provider-adapter request-control receipts are incomplete.");
  }
}

function verifyCharges(
  details: RunDetailsResponse,
  trial: ContextTrial | null,
  baseModelId: string | null,
  issues: string[]
): void {
  for (const charge of details.modelCharges) {
    if (charge.provider !== "codex") issues.push(`Charge ${charge.id} is not attributed to Codex.`);
    if (charge.costSource !== "subscription_included") {
      issues.push(`Charge ${charge.id} lacks subscription-included cost provenance.`);
    }
    if (charge.totalCostUsd !== 0) issues.push(`Charge ${charge.id} has nonzero provider cash cost.`);
    if (trial && baseModelId && charge.model !== baseModelId && charge.model !== trial.modelId) {
      issues.push(`Charge ${charge.id} reports a model outside the registered variant.`);
    }
  }
  for (const receipt of details.artifacts.filter(artifact => artifact.kind === "model_response")) {
    const response = record(receipt.metadata?.response);
    const usage = record(response.usage);
    if (usage.costSource !== "subscription_included" || usage.totalCostUsd !== 0) {
      issues.push(`Response receipt ${receipt.id} lacks zero-cash subscription cost provenance.`);
    }
  }
}

function verifyRegisteredUsageCeilings(usage: Usage | undefined, issues: string[]): void {
  if (!usage) return;
  const input = usage.observedChargeTotals.inputTokens;
  const output = usage.observedChargeTotals.outputTokens;
  if (input !== null && input > CONTEXT_TRIAL_BUDGET.maxInputTokens) {
    issues.push("Observed raw input exceeds the frozen trial ceiling.");
  }
  if (output !== null && output > CONTEXT_TRIAL_BUDGET.maxOutputTokens) {
    issues.push("Observed output exceeds the frozen trial ceiling.");
  }
}

function verifyApprovalAndEvents(
  details: RunDetailsResponse,
  trial: ContextTrial | null,
  corpusSha256: string | null,
  issues: string[]
): { scopeHash: string | null } {
  const approvals = details.events.filter(event => event.type === "execution.context_scope_approved");
  if (approvals.length !== 1) {
    issues.push("The exact combined context-trial approval receipt is missing or duplicated.");
    return { scopeHash: eventScopeHash(approvals[0]) };
  }
  const approval = approvals[0]!;
  const scopeHash = eventScopeHash(approval);
  const receipt = record(approval.payload.approvalReceipt);
  const args = record(receipt.args);
  const expectedKeys = ["capability", "contextScopeHash", "corpusSha256", "reviewOnly", "trial"];
  if (!trial || !corpusSha256 || receipt.decision !== "approved" ||
      receipt.idempotencyKey !== `${details.run.id}:context:comparison:v1` ||
      !sameKeys(args, expectedKeys) || args.reviewOnly !== true || args.contextScopeHash !== scopeHash ||
      args.corpusSha256 !== corpusSha256 || !sameJson(args.trial, trial) || !isRecord(args.capability)) {
    issues.push("The combined approval does not match the exact context-comparison scope and arguments.");
  }

  if (trial && corpusSha256 && scopeHash && isRecord(args.capability)) {
    const expectedScope = {
      version: 1,
      corpusSha256,
      trustPreset: details.run.trustPreset,
      budget: details.run.budget,
      limits: CONTEXT_EXECUTION_LIMITS,
      trial,
      remoteNetworkApproved: "bound_to_context_capability_review",
      capability: args.capability,
      route: details.run.routePlan?.models,
      forcedRoute: details.run.forcedRoute,
      hostExecutionPolicy: details.run.hostExecutionPolicy
    };
    if (sha256(JSON.stringify(expectedScope)) !== scopeHash) {
      issues.push("The approved context scope hash does not bind the retained trial controls.");
    }
    if (trial.arm !== "bounded-recursive" && !sameJson(args.capability, { contract: "context_comparison_v1" })) {
      issues.push("The approved baseline capability differs from the frozen comparison executor.");
    }
  }

  for (const event of details.events.filter(event => trialEventTypes.has(event.type))) {
    if (!trial || !corpusSha256 || event.payload.corpusSha256 !== corpusSha256 ||
        event.payload.scopeHash !== scopeHash || !sameJson(event.payload.trial, trial)) {
      issues.push(`Event ${event.type} disagrees with the trial corpus, identity, or approved scope.`);
    }
  }
  return { scopeHash };
}

function executionElapsed(
  events: RunEvent[],
  trial: ContextTrial | null,
  corpusSha256: string | null,
  scopeHash: string | null,
  issues: string[]
): number | null {
  const starts = events.filter(event => event.type === "context.execution_started");
  const ends = events.filter(event =>
    event.type === "context.execution_completed" || event.type === "context.execution_stopped");
  if (starts.length !== 1 || ends.length !== 1) {
    if (starts.length > 1 || ends.length > 1) {
      issues.push("Execution timing events are duplicated or ambiguous.");
    }
    return null;
  }
  const start = starts[0]!;
  const end = ends[0]!;
  if (!trial || !corpusSha256 || !scopeHash ||
      start.payload.corpusSha256 !== corpusSha256 || end.payload.corpusSha256 !== corpusSha256 ||
      start.payload.scopeHash !== scopeHash || end.payload.scopeHash !== scopeHash ||
      !sameJson(start.payload.trial, trial) || !sameJson(end.payload.trial, trial) ||
      end.sequence <= start.sequence) {
    return null;
  }
  const elapsed = Date.parse(end.timestamp) - Date.parse(start.timestamp);
  return safeNonnegativeInteger(elapsed) ? elapsed : null;
}

function eventScopeHash(event: RunEvent | undefined): string | null {
  const value = event?.payload.scopeHash;
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}

function countDispatched(steps: RunDetailsResponse["steps"]): number {
  return steps.filter(step =>
    step.metadata?.invocationPhase === "dispatched" ||
    step.metadata?.invocationPhase === "response_received").length;
}

function unknownTotals(): TokenTotals {
  return { inputTokens: null, outputTokens: null, cachedInputTokens: null, uncachedInputTokens: null };
}

function totalElapsed(createdAt: string, completedAt: string | undefined): number | null {
  if (!completedAt) return null;
  const value = Date.parse(completedAt) - Date.parse(createdAt);
  return safeNonnegativeInteger(value) ? value : null;
}

function safeChargeTotal(values: number[]): number | null {
  if (!values.length || !values.every(value => Number.isFinite(value) && value >= 0)) return null;
  const value = values.reduce((sum, item) => sum + item, 0);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function sameKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === [...expected].sort()[index]);
}

function sameJson(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function safeNonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
