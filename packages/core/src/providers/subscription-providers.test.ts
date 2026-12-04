import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ModelDescriptor } from "@orchize/contracts";
import { isSubscriptionCliProvider, SUBSCRIPTION_CLI_PROVIDER_IDS } from "./subscription-providers.js";
import { hasKnownMarginalPrice, usesSubscriptionAllowance } from "../routing/benchmark-score-table.js";
import { parseModelReference, PROVIDER_IDS } from "../config.js";

function model(provider: string, metadata: Record<string, unknown>): ModelDescriptor {
  return {
    id: "m", provider, displayName: "m",
    capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    contextWindow: 1, maxOutputTokens: 1, privacyClass: "confidential",
    pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
    health: { available: true, successRate: 1, p50LatencyMs: 0, p95LatencyMs: 0, consecutiveFailures: 0, checkedAt: new Date(0).toISOString() },
    enabled: true, metadata
  } as ModelDescriptor;
}

describe("subscription CLI providers", () => {
  it("treats codex, antigravity and claude as subscription CLIs and nothing metered", () => {
    for (const id of ["codex", "antigravity", "claude"]) assert.equal(isSubscriptionCliProvider(id), true, id);
    for (const id of ["anthropic", "openai", "openrouter", "google", "local", "mock", undefined]) {
      assert.equal(isSubscriptionCliProvider(id), false, String(id));
    }
    for (const id of SUBSCRIPTION_CLI_PROVIDER_IDS) assert.ok((PROVIDER_IDS as readonly string[]).includes(id));
  });

  it("counts a claude subscription model against its allowance only when it declares capacity pricing", () => {
    const subscription = { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" };
    assert.equal(usesSubscriptionAllowance(model("claude", subscription)), true);
    assert.equal(usesSubscriptionAllowance(model("claude", {})), false);
    // The metered Anthropic API is never a subscription allowance, whatever it claims.
    assert.equal(usesSubscriptionAllowance(model("anthropic", subscription)), false);
    assert.equal(hasKnownMarginalPrice(model("claude", subscription)), true);
  });

  it("parses claude: model references", () => {
    assert.deepEqual(parseModelReference("claude:sonnet"), { id: "sonnet", provider: "claude" });
  });
});
