import type { OutcomeControlRequest } from "@orchize/contracts";

const REASONS = ["wrong_result", "ignoring_instructions", "too_slow", "too_expensive", "too_many_interruptions"];

export function validateRecoveryObjective(action: unknown, value: unknown): void {
  if (value === undefined) return;
  if (action !== "replan" || typeof value !== "string" ||
      !["quality", "cash", "human_minutes", "latency", "risk"].includes(value)) {
    throw new Error("A supported primary objective may be changed only with a bounded replan.");
  }
}

export function validateOutcomeFeedback(action: unknown, value: unknown): asserts value is OutcomeControlRequest["feedback"] {
  if (value === undefined) return;
  if (action !== "pause" || !value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("User feedback must accompany a pause command.");
  }
  const input = value as Record<string, unknown>;
  if (Object.keys(input).sort().join(",") !== "idempotencyKey,reason,version" || input.version !== 1 ||
      typeof input.reason !== "string" || !REASONS.includes(input.reason) ||
      typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(input.idempotencyKey)) {
    throw new Error("User feedback requires a supported reason, version and bounded idempotency key.");
  }
}

/** Suggestions are visible diagnosis prompts, not permission or automatic escalation. */
export function feedbackRecoverySuggestion(reason: NonNullable<OutcomeControlRequest["feedback"]>["reason"]): string {
  switch (reason) {
    case "wrong_result": return "Check missing evidence and failed verifiers before replanning.";
    case "ignoring_instructions": return "Review the outcome contract and revise the affected step.";
    case "too_slow": return "Inspect the blocked step and simplify the workflow before resuming.";
    case "too_expensive": return "Review usage and reduce the budget or choose a simpler route.";
    case "too_many_interruptions": return "Review which decisions can be combined within the existing permissions.";
  }
}
