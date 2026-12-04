// Exact-response reuse. When a person sends the same prompt-only request again,
// with the same routing settings, Orchize returns the earlier verified answer
// instead of paying for inference a second time. Reuse is deliberately narrow:
//
// - the request must be prompt-only (no workspace), Read Only, and a fresh
//   top-level request (not a follow-up, retry, workflow node, trial or benchmark);
// - the prompt must not depend on the current time or ask for variety;
// - the earlier run must be a completed model answer with no tool calls, no
//   failed deterministic checks, no negative feedback, and recent enough.
//
// The cache is the run history itself: a hit records the source run and the
// tokens it avoided, so every reuse can be traced back to the answer it copied.
import type { AgentRun, RunEvent } from "@orchize/contracts";
import { createHash } from "node:crypto";

export const RESPONSE_CACHE_EXECUTOR = "exact_response_cache_v1";

export interface ResponseCacheOptions {
  enabled: boolean;
  /** Oldest source answer that may be reused. */
  maxAgeMs: number;
}

export const DEFAULT_RESPONSE_CACHE: ResponseCacheOptions = { enabled: true, maxAgeMs: 7 * 24 * 3_600_000 };

export function responseCacheOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ResponseCacheOptions {
  const flag = env.ORCHIZE_RESPONSE_CACHE?.trim().toLowerCase();
  const hours = Number(env.ORCHIZE_RESPONSE_CACHE_MAX_AGE_HOURS);
  return {
    enabled: !(flag && ["0", "off", "false", "no", "disabled"].includes(flag)),
    maxAgeMs: Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 90) * 3_600_000 : DEFAULT_RESPONSE_CACHE.maxAgeMs
  };
}

export function normalizePromptForCache(prompt: string): string {
  return prompt.normalize("NFC").trim().replace(/\s+/g, " ");
}

const TIME_SENSITIVE = /\b(?:today|tonight|tomorrow|yesterday|now|currently|current|latest|newest|recent|recently|up[- ]to[- ]date|live|breaking|news|headlines?|weather|forecast|stock price|share price|exchange rate|this (?:morning|afternoon|evening|week|weekend|month|year)|(?:next|last) (?:week|weekend|month|year)|right now|at the moment|so far)\b/i;
const WANTS_VARIETY = /\b(?:random|randomly|surprise|another|different|again|regenerate|retry|new (?:idea|ideas|name|names|version|one)|brainstorm|alternatives?|variations?|joke|jokes|story|poem|haiku|riddle|shuffle)\b/i;

/** Why a prompt's answer may change between identical requests, if it can. */
export function volatilePromptReason(prompt: string): string | undefined {
  if (TIME_SENSITIVE.test(prompt)) return "time_sensitive";
  if (WANTS_VARIETY.test(prompt)) return "asks_for_variety";
  return;
}

/**
 * The reuse key for a run, or undefined when the request must never reuse or
 * supply a cached answer.
 */
export function responseCacheKey(run: AgentRun): string | undefined {
  if (run.workspaceAccess !== "none" || run.workspacePath) return;
  if (run.trustPreset !== "read_only") return;
  if (run.continuation || run.runPurpose || run.sourceRunId || run.benchmarkCampaignId || run.outcomeId || run.workNodeId) return;
  if (run.adaptiveRouting || run.contextTrial) return;
  const prompt = normalizePromptForCache(run.originalPrompt ?? "");
  if (!prompt || volatilePromptReason(prompt)) return;
  const preferences = run.routingPreferences;
  const identity = {
    v: 1,
    prompt,
    trustPreset: run.trustPreset,
    remoteNetworkApproved: Boolean(run.remoteNetworkApproved),
    forcedRoute: run.forcedRoute ? { kind: run.forcedRoute.kind, id: run.forcedRoute.id, provider: run.forcedRoute.provider ?? null } : null,
    routing: preferences ? {
      domain: preferences.domain ?? null,
      objective: preferences.objective ?? null,
      boundedChat: Boolean(preferences.boundedChat),
      allowedProviders: preferences.allowedProviders ? [...preferences.allowedProviders].sort() : null
    } : null
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export interface CacheSourceFacts {
  events: RunEvent[];
  toolInvocationCount: number;
}

/** Why an earlier run cannot supply an answer now, or undefined when it can. */
export function cacheSourceProblem(run: AgentRun, facts: CacheSourceFacts, now: number, options: ResponseCacheOptions): string | undefined {
  if (run.status !== "completed" || !run.result?.trim()) return "not_completed";
  const completed = Date.parse(run.completedAt ?? "");
  if (!Number.isFinite(completed) || now - completed > options.maxAgeMs || completed > now) return "expired";
  // Only original model answers are reused, so a hit always points at the inference it replaces.
  if (!run.turns || run.turns < 1) return "not_a_model_answer";
  if (facts.toolInvocationCount > 0) return "used_tools";
  if (run.lastVerification?.failedChecks.length) return "failed_checks";
  const resultSha256 = createHash("sha256").update(run.result).digest("hex");
  const disputed = facts.events.some(event => event.type === "run.user_feedback" &&
    (event.payload.verdict === "needs_work" || event.payload.verdict === "rejected") && event.payload.resultSha256 === resultSha256);
  if (disputed) return "negative_feedback";
  return;
}

/** Tokens and cash the reused answer did not spend again. */
export function avoidedUsage(source: AgentRun) {
  return {
    inputTokens: source.inputTokens ?? 0,
    cachedInputTokens: source.cachedInputTokens ?? 0,
    outputTokens: source.outputTokens ?? 0,
    turns: source.turns ?? 0,
    costUsd: source.costUsd ?? 0
  };
}
