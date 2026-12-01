import type { ContextTrial, ModelDescriptor, ModelSelection, RunBudget } from "@orchize/contracts";
import { CONTEXT_COMPARISON_MANIFEST } from "./context-comparison.js";
import { CONTEXT_EXECUTION_LIMITS } from "./context-decomposition.js";
import { contextHash } from "./context-execution-journal.js";

export const CONTEXT_TRIAL_BUDGET: Readonly<RunBudget> = Object.freeze({
  maxCostUsd: 0, maxInputTokens: 250_000, maxOutputTokens: 12_000,
  maxTurns: 6, maxToolCalls: 0, maxWallTimeMs: 300_000
});
export const CONTEXT_TRIAL_MANIFEST = Object.freeze({
  version: "context-trial-v1", budget: CONTEXT_TRIAL_BUDGET,
  comparison: CONTEXT_COMPARISON_MANIFEST, recursive: CONTEXT_EXECUTION_LIMITS,
  controls: Object.freeze({ provider: "codex", temperature: 0, trust: "read_only",
    inputAccounting: "raw_input_including_cached", adaptiveRouting: false, retries: false,
    contextOptimization: "off", wallTimeOrigin: "createdAt", maxSealedStages: 8 })
});
export const CONTEXT_TRIAL_ALGORITHM_SHA256 = contextHash(JSON.stringify(CONTEXT_TRIAL_MANIFEST));

const keys = ["version", "registrationId", "registrationSha256", "algorithmSha256", "arm", "trialId", "modelId"];
const safeId = /^[A-Za-z0-9_.-]{1,100}$/;
const hash = /^[a-f0-9]{64}$/;
const variant = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,99}):reasoning-(none|minimal|low|medium|high|xhigh|max|ultra)$/;
const arms = new Set(["direct-full-context", "deterministic-retrieval", "fixed-partitions", "bounded-recursive"]);

/** Structural validation; a caller-supplied preregistration hash is identity, not proof. */
export function parseContextTrial(value: unknown): ContextTrial | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid contextTrial contract.");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key)) ||
      record.version !== 1 || !safeString(record.registrationId, safeId) || !safeString(record.trialId, safeId) ||
      !safeString(record.registrationSha256, hash) || !safeString(record.algorithmSha256, hash) ||
      typeof record.arm !== "string" || !arms.has(record.arm) || !safeString(record.modelId, variant)) {
    throw new Error("Invalid contextTrial fields; an exact arm, registration, algorithm and model/effort are required.");
  }
  return { version: 1, registrationId: record.registrationId as string,
    registrationSha256: record.registrationSha256 as string, algorithmSha256: record.algorithmSha256 as string,
    arm: record.arm as ContextTrial["arm"], trialId: record.trialId as string, modelId: record.modelId as string };
}

export function contextTrialVariant(trial: Pick<ContextTrial, "modelId">): { baseModelId: string; effort: string } {
  const match = variant.exec(trial.modelId);
  if (!match) throw new Error("Context trial requires an explicit reasoning variant.");
  return { baseModelId: match[1]!, effort: match[2]! };
}

export function assertContextTrialModel(trial: Pick<ContextTrial, "modelId">, descriptor: ModelDescriptor | undefined,
  selection?: ModelSelection): void {
  const { baseModelId, effort } = contextTrialVariant(trial);
  if (!descriptor || descriptor.id !== trial.modelId || descriptor.provider !== "codex" || !descriptor.enabled ||
      descriptor.baseModelId !== baseModelId || descriptor.executionSettings?.reasoningEffort !== effort ||
      descriptor.metadata?.billingMode !== "subscription" || descriptor.metadata?.modelSelection !== "explicit" ||
      !descriptor.supportedReasoningEfforts?.some(value => value === effort) ||
      (selection && (selection.id !== trial.modelId || selection.provider !== "codex" ||
        selection.baseModelId !== baseModelId || selection.executionSettings?.reasoningEffort !== effort))) {
    throw new Error("Context trial requires its exact visible Codex subscription model and effort; substitution is disabled.");
  }
}

function safeString(value: unknown, pattern: RegExp): boolean {
  return typeof value === "string" && pattern.test(value);
}
