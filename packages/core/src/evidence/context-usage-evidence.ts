import { createHash } from "node:crypto";
import type { RunDetailsResponse } from "@orchize/contracts";
import { parseContextSubmission } from "../context/context-corpus.js";

type Details = Pick<
  RunDetailsResponse,
  "runId" | "run" | "steps" | "artifacts" | "modelCharges" | "events"
>;
type TokenTotals = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
};
type OptionalUsageField =
  | "cachedInputTokens"
  | "cacheWriteInputTokens"
  | "uncachedInputTokens"
  | "reasoningTokens";

const terminal = new Set(["completed", "failed", "cancelled"]);
const unsupportedEvents = new Set([
  "model.response_repair_retry",
  "route.provider_fallback",
  "model.failed_usage_unresolved"
]);
const tokens = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Reconcile the single-route, no-hidden-retry context executor only.
 * Inputs must be the complete authoritative run inventory, not a paginated UI snapshot.
 * This is accounting evidence, never a quality verdict or a dollar/allowance conversion.
 */
export function reconcileContextUsage(details: Details) {
  let corpusSha256: string;
  let executorVersion = 1;
  try {
    const submission = parseContextSubmission(details.run.originalPrompt);
    if (!submission) return undefined;
    corpusSha256 = submission.sha256;
    executorVersion = submission.experiment?.version ?? 1;
  } catch {
    return undefined;
  }

  const issues: string[] = [];
  const run = details.run;
  const modelSteps = details.steps.filter((step) => step.kind === "model");
  const receipts = details.artifacts.filter(
    (artifact) => artifact.kind === "model_response"
  );
  const charges = details.modelCharges;
  const prefix = `${run.id}:model:context-v${executorVersion}:`;
  const seenStepKeys = new Set<string>();
  const usedReceiptIds = new Set<string>();
  const usedChargeIds = new Set<string>();
  const dispatchedKeys = new Set<string>();
  const cacheCounts = new Map<string, number>();
  const controls: Array<{
    invocationId: string;
    reportedModel: string;
    requestedControls: Record<string, unknown>;
  }> = [];
  let dispatchedCalls = 0;
  let receiptedCalls = 0;
  let failedDispatches = 0;

  if (details.runId !== run.id) {
    issues.push("Run identity differs from its inventory.");
  }
  for (const item of [
    ...details.steps,
    ...details.artifacts,
    ...charges,
    ...details.events
  ]) {
    if (item.runId !== run.id) {
      issues.push("An inventory record belongs to another run.");
    }
  }
  flagDuplicateIds(details.steps, "step", issues);
  flagDuplicateIds(details.artifacts, "artifact", issues);
  flagDuplicateIds(charges, "charge", issues);
  flagDuplicateIds(details.events, "event", issues);

  for (const step of modelSteps) {
    if (
      !step.idempotencyKey.startsWith(prefix) ||
      seenStepKeys.has(step.idempotencyKey)
    ) {
      issues.push("Unexpected or duplicate context model step.");
      continue;
    }
    seenStepKeys.add(step.idempotencyKey);
    const key = step.idempotencyKey.slice(`${run.id}:model:`.length);
    if (unsupportedInvocationKey(key)) {
      issues.push(`Dispatch ${key} uses an unsupported retry or fallback key.`);
    }

    const phase = step.metadata?.invocationPhase;
    if (phase === "prepared" && !step.metadata?.dispatchedAt) continue;
    if (phase !== "dispatched" && phase !== "response_received") {
      issues.push("A model step has unknown dispatch provenance.");
      continue;
    }

    dispatchedCalls += 1;
    dispatchedKeys.add(key);
    if (step.status === "failed") failedDispatches += 1;
    const matches = receipts.filter(
      (artifact) => artifact.metadata?.idempotencyKey === key
    );
    const matchingCharges = charges.filter(
      (charge) => charge.idempotencyKey === `${run.id}:${key}`
    );
    if (matches.length !== 1 || matchingCharges.length !== 1) {
      issues.push(`Dispatch ${key} lacks one matching response and charge.`);
      continue;
    }

    const receipt = matches[0]!;
    const charge = matchingCharges[0]!;
    usedReceiptIds.add(receipt.id);
    usedChargeIds.add(charge.id);
    receiptedCalls += 1;
    if (
      typeof receipt.content !== "string" ||
      createHash("sha256").update(receipt.content).digest("hex") !==
        receipt.sha256
    ) {
      issues.push(`Response ${key} fails content integrity.`);
      continue;
    }

    const response = record(receipt.metadata?.response);
    const usage = record(response.usage);
    if (Array.isArray(response.components) && response.components.length) {
      issues.push(
        "Composite responses are outside the context accounting contract."
      );
    }
    if (typeof response.model !== "string" || charge.model !== response.model) {
      issues.push(`Reported model and charge differ for ${key}.`);
    }
    for (const field of ["inputTokens", "outputTokens"] as const) {
      if (
        !tokens(usage[field]) ||
        !tokens(charge[field]) ||
        charge[field] !== usage[field]
      ) {
        issues.push(`Invalid or mismatched ${field} for ${key}.`);
      }
    }

    const optionalUsage = new Map<OptionalUsageField, number | undefined>();
    for (const field of [
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "uncachedInputTokens",
      "reasoningTokens"
    ] as const) {
      const present = Object.hasOwn(usage, field);
      const value = usage[field];
      if (present && !tokens(value)) {
        issues.push(`Invalid ${field} in response ${key}.`);
        optionalUsage.set(field, undefined);
        continue;
      }
      const measured = present ? (value as number) : undefined;
      optionalUsage.set(field, measured);
      const persisted =
        field === "uncachedInputTokens"
          ? measured ??
            (tokens(usage.inputTokens) ? usage.inputTokens : undefined)
          : measured ?? 0;
      if (!tokens(charge[field]) || charge[field] !== persisted) {
        issues.push(`Invalid or mismatched ${field} for ${key}.`);
      }
    }

    const inputTokens = tokens(usage.inputTokens)
      ? usage.inputTokens
      : undefined;
    const cachedInputTokens = optionalUsage.get("cachedInputTokens");
    const uncachedInputTokens = optionalUsage.get("uncachedInputTokens");
    if (
      inputTokens !== undefined &&
      cachedInputTokens !== undefined &&
      cachedInputTokens > inputTokens
    ) {
      issues.push(`Cache count exceeds input for ${key}.`);
    } else if (cachedInputTokens !== undefined) {
      cacheCounts.set(key, cachedInputTokens);
    }
    if (
      inputTokens !== undefined &&
      cachedInputTokens !== undefined &&
      uncachedInputTokens !== undefined &&
      uncachedInputTokens !== inputTokens - cachedInputTokens
    ) {
      issues.push(`Input cache accounting differs for ${key}.`);
    }

    // These are adapter-request controls, not independently observed provider internals.
    controls.push({
      invocationId: key,
      reportedModel: charge.model,
      requestedControls: record(receipt.metadata?.executionControls)
    });
  }

  if (
    usedReceiptIds.size !== receipts.length ||
    usedChargeIds.size !== charges.length
  ) {
    issues.push("Unmatched or duplicate model receipts/charges remain.");
  }
  reconcileCompletionEvents(
    details,
    run.status,
    dispatchedKeys,
    dispatchedCalls,
    issues
  );
  if (details.events.some((event) => unsupportedEvents.has(event.type))) {
    issues.push(
      "A retry, fallback or unresolved failed call is outside this accounting contract."
    );
  }

  const inputTokens = sumCharges(charges, "inputTokens");
  const outputTokens = sumCharges(charges, "outputTokens");
  const completeCallInventory =
    receiptedCalls === dispatchedCalls &&
    usedReceiptIds.size === receipts.length &&
    usedChargeIds.size === charges.length;
  const cacheKnown =
    (dispatchedCalls === 0 && charges.length === 0) ||
    (completeCallInventory && cacheCounts.size === dispatchedCalls);
  const cachedInputTokens = cacheKnown
    ? safeSum([...cacheCounts.values()])
    : null;
  const uncachedInputTokens =
    inputTokens !== null &&
    cachedInputTokens !== null &&
    cachedInputTokens <= inputTokens
      ? inputTokens - cachedInputTokens
      : null;
  const observed: TokenTotals = {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    uncachedInputTokens
  };
  if (
    inputTokens === null ||
    outputTokens === null ||
    run.inputTokens !== inputTokens ||
    run.outputTokens !== outputTokens
  ) {
    issues.push("Persisted run totals do not reconcile with all charges.");
  }

  const accounting = !terminal.has(run.status)
    ? "in_progress"
    : issues.length
      ? "unresolved"
      : "complete";
  const elapsed = run.completedAt
    ? Date.parse(run.completedAt) - Date.parse(run.createdAt)
    : Number.NaN;
  return {
    version: 1 as const,
    scope: "bounded_context_v1" as const,
    runId: run.id,
    corpusSha256,
    accounting,
    dispatchedCalls,
    receiptedCalls,
    failedDispatches,
    totals:
      accounting === "complete"
        ? observed
        : ({
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            uncachedInputTokens: null
          } satisfies TokenTotals),
    observedChargeTotals: observed,
    elapsedMsIncludingApproval: tokens(elapsed) ? elapsed : null,
    requestedControls: controls,
    issues: [...new Set(issues)],
    quality: "not_assessed" as const,
    tokenSavings: "requires_matched_quality_checked_baseline" as const,
    dollarSavings: "not_established" as const,
    semantics:
      "Complete covers authoritative model dispatches inside this bounded runtime run only; it excludes calling-host chat, setup, tool, and human review tokens. Input includes cached input; output retains provider accounting. Missing cache counts stay unknown. Approval time is included in elapsed time. Complete accounting does not mean the task succeeded or prove total-product token efficacy, and tokens are not subscription dollars or quota units."
  };
}

function flagDuplicateIds(
  items: Array<{ id: string }>,
  kind: string,
  issues: string[]
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) issues.push(`Duplicate ${kind} inventory record.`);
    seen.add(item.id);
  }
}

function unsupportedInvocationKey(key: string): boolean {
  return /(^|:)(fallback|response-repair)(:|$)/u.test(key);
}

function reconcileCompletionEvents(
  details: Details,
  status: Details["run"]["status"],
  dispatchedKeys: Set<string>,
  dispatchedCalls: number,
  issues: string[]
): void {
  const completed = details.events.filter(
    (event) => event.type === "context.execution_completed"
  );
  if (
    completed.length > 1 ||
    (status === "completed" && completed.length !== 1)
  ) {
    issues.push("Context completion inventory is missing or duplicated.");
  }
  if (completed.length === 1) {
    const modelCalls = completed[0]!.payload.modelCalls;
    if (!tokens(modelCalls) || modelCalls !== dispatchedCalls) {
      issues.push("Context completion call count differs from model inventory.");
    }
  }

  const modelCompleted = details.events.filter(
    (event) => event.type === "context.model_completed"
  );
  const seen = new Set<string>();
  for (const event of modelCompleted) {
    const key = event.payload.key;
    if (
      typeof key !== "string" ||
      !dispatchedKeys.has(key) ||
      seen.has(key)
    ) {
      issues.push("Context model completion has unexpected provenance.");
      continue;
    }
    seen.add(key);
  }
  if (completed.length === 1 && seen.size !== dispatchedCalls) {
    issues.push("Context model completion inventory is incomplete.");
  }
}

function sumCharges(
  charges: Details["modelCharges"],
  field: "inputTokens" | "outputTokens"
): number | null {
  if (!charges.every((charge) => tokens(charge[field]))) return null;
  return safeSum(charges.map((charge) => charge[field]));
}

function safeSum(values: number[]): number | null {
  const value = values.reduce((total, item) => total + item, 0);
  return tokens(value) ? value : null;
}
