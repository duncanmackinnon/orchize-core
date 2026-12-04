import test from "node:test";
import assert from "node:assert/strict";
import type { AgentRun } from "@orchize/contracts";
import { cacheSourceProblem, responseCacheKey, responseCacheOptionsFromEnv, volatilePromptReason } from "./response-cache.js";

const now = Date.parse("2026-12-04T12:00:00Z");
const options = { enabled: true, maxAgeMs: 86_400_000 };
function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run-a", originalPrompt: "Summarize the rules of chess in three sentences.", workspaceAccess: "none", status: "completed",
    trustPreset: "read_only", environmentKind: "local_checkout", budget: { maxCostUsd: 0 } as AgentRun["budget"], costUsd: 0,
    inputTokens: 1200, outputTokens: 90, turns: 1, toolCalls: 0, retryCount: 0, controllerRole: "lead" as AgentRun["controllerRole"],
    activeRoles: [], createdAt: "2026-12-04T11:00:00Z", updatedAt: "2026-12-04T11:01:00Z", completedAt: "2026-12-04T11:01:00Z",
    result: "Chess is played on an 8x8 board.", ...overrides
  } as AgentRun;
}

test("the key ignores whitespace but separates every routing setting", () => {
  const base = responseCacheKey(run());
  assert.ok(base);
  assert.equal(responseCacheKey(run({ originalPrompt: "  Summarize the rules of chess\nin three sentences. " })), base);
  for (const changed of [
    run({ originalPrompt: "summarize the rules of chess in three sentences." }),
    run({ routingPreferences: { allowedProviders: ["codex"] } }),
    run({ forcedRoute: { kind: "model", id: "cheap" } }),
    run({ remoteNetworkApproved: true })
  ]) assert.notEqual(responseCacheKey(changed), base);
  assert.equal(responseCacheKey(run({ routingPreferences: { allowedProviders: ["a", "b"] } })),
    responseCacheKey(run({ routingPreferences: { allowedProviders: ["b", "a"] } })));
});

test("workspace, write, follow-up, workflow and benchmark requests never use the cache", () => {
  for (const excluded of [
    run({ workspaceAccess: "selected", workspacePath: "/tmp/x" }), run({ workspaceAccess: undefined }),
    run({ trustPreset: "edit_with_approval" as AgentRun["trustPreset"] }), run({ runPurpose: "retry" }), run({ runPurpose: "benchmark" }),
    run({ sourceRunId: "other" }), run({ outcomeId: "o" }),
    run({ continuation: { version: 1, rootRunId: "r", parentRunId: "r", message: "and?", includedParentResult: true } })
  ]) assert.equal(responseCacheKey(excluded), undefined);
});

test("time-sensitive and variety-seeking prompts are never reused", () => {
  for (const prompt of ["What's the latest Node release?", "What is the weather today?", "Tell me a joke", "Give me another name for my cat",
    "What happened in the news this week?"]) assert.ok(volatilePromptReason(prompt), prompt);
  assert.equal(volatilePromptReason("Explain how a binary search works."), undefined);
});

test("only recent, checked, tool-free model answers can be reused", () => {
  const facts = { events: [], toolInvocationCount: 0 };
  assert.equal(cacheSourceProblem(run(), facts, now, options), undefined);
  assert.equal(cacheSourceProblem(run({ status: "failed" }), facts, now, options), "not_completed");
  assert.equal(cacheSourceProblem(run({ completedAt: "2026-12-02T11:00:00Z" }), facts, now, options), "expired");
  assert.equal(cacheSourceProblem(run({ turns: 0 }), facts, now, options), "not_a_model_answer");
  assert.equal(cacheSourceProblem(run(), { events: [], toolInvocationCount: 1 }, now, options), "used_tools");
  assert.equal(cacheSourceProblem(run({ lastVerification: { passed: false, availableChecks: 1, unavailableChecks: [], failedChecks: ["Arithmetic reconciliation"], summary: "", completedAt: "" } }),
    facts, now, options), "failed_checks");
});

test("the environment can turn reuse off or shorten its window", () => {
  assert.equal(responseCacheOptionsFromEnv({ ORCHIZE_RESPONSE_CACHE: "off" }).enabled, false);
  assert.equal(responseCacheOptionsFromEnv({}).enabled, true);
  assert.equal(responseCacheOptionsFromEnv({ ORCHIZE_RESPONSE_CACHE_MAX_AGE_HOURS: "2" }).maxAgeMs, 7_200_000);
});
