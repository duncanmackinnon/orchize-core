import type { RunBudget } from "@orchize/contracts";
import type { ContextSubmission } from "./context-corpus.js";

export const CONTEXT_EXPERIMENT_BUDGET: Readonly<RunBudget> = Object.freeze({
  maxCostUsd: 0, maxInputTokens: 250_000, maxOutputTokens: 24_000,
  maxTurns: 2, maxToolCalls: 0, maxWallTimeMs: 600_000
});
export const CONTEXT_EXPERIMENT_ARMS = ["direct-full-context", "deterministic-retrieval"] as const;

export function contextExperimentArms(experiment: NonNullable<ContextSubmission["experiment"]>) {
  return experiment.version === 2 ? experiment.order : CONTEXT_EXPERIMENT_ARMS;
}

export function contextExperimentKey(experiment: NonNullable<ContextSubmission["experiment"]>, arm: string) {
  return `context-v${experiment.version}:comparison:${arm}:final`;
}
