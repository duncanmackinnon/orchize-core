import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeEmpiricalBucketPriors,
  extractRoutingContextSignals,
  mapTaskTypeToCapabilityBucket
} from "./contextual-router-signals.js";

describe("contextual-router-signals", () => {
  it("keeps short read-only prose prompts in simple_text with read_only authority and zero reasoning need", () => {
    const signals = extractRoutingContextSignals({
      prompt: "Write a single customer-facing sentence explaining a 24-hour shipping delay.",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(signals.capabilityBucket, "simple_text");
    assert.equal(signals.reasoningNeed, "none");
    assert.equal(signals.authorityRisk, "read_only");
    assert.equal(signals.strictOutputContract, "none");
    assert.equal(signals.verifiable, false);
    assert.equal(signals.priorTurnFailed, false);
    assert.equal(signals.turnCount, 1);
    assert.equal(signals.cacheSwitchPenaltyUsd, 0);
  });

  it("classifies execution authority and workspace blast radius from tools, workspaceAccess, and probe signals", () => {
    const reversible = extractRoutingContextSignals({
      prompt: "Fix the off-by-one bug in parser.ts",
      taskType: "bug_fixing",
      workspaceAccess: "workspace_write",
      toolsCount: 4,
      environmentSignals: {
        fileCount: 25,
        languageCount: 1,
        manifestCount: 1,
        targetProbe: {
          queryTerms: ["parser"],
          resolvedFiles: ["src/parser.ts"],
          definitionFiles: ["src/parser.ts"],
          referenceFiles: [],
          affectedTestFiles: ["src/parser.test.ts"],
          crossModuleCount: 1,
          totalMatches: 2,
          hasStateOrApiCoupling: false,
          targetAmbiguity: "exact",
          candidateSummary: [],
          estimatedBlastRadius: "single_file",
          probeDurationMs: 5,
          scanTruncated: false
        }
      }
    });
    assert.equal(reversible.capabilityBucket, "code_tool_use");
    assert.equal(reversible.authorityRisk, "reversible_write");
    assert.equal(reversible.workspaceBlastRadius, "single_file");
    assert.equal(reversible.reasoningNeed, "low");
    assert.equal(reversible.hasToolSchemas, true);
    assert.equal(reversible.toolCount, 4);
    assert.equal(reversible.strictOutputContract, "code");
    assert.equal(reversible.verifiable, true);

    const crossModule = extractRoutingContextSignals({
      prompt: "Refactor session middleware across modules",
      taskType: "refactoring",
      workspaceAccess: "workspace_write",
      toolsCount: 6,
      environmentSignals: {
        fileCount: 120,
        languageCount: 2,
        manifestCount: 2,
        targetProbe: {
          queryTerms: ["session"],
          resolvedFiles: ["a.ts", "b.ts"],
          definitionFiles: ["a.ts"],
          referenceFiles: ["b.ts"],
          affectedTestFiles: ["a.test.ts"],
          crossModuleCount: 4,
          totalMatches: 12,
          hasStateOrApiCoupling: true,
          targetAmbiguity: "exact",
          candidateSummary: [],
          estimatedBlastRadius: "cross_module_refactor",
          probeDurationMs: 10,
          scanTruncated: false
        }
      }
    });
    assert.equal(crossModule.workspaceBlastRadius, "cross_module_refactor");
    assert.equal(crossModule.reasoningNeed, "high");

    const irreversible = extractRoutingContextSignals({
      prompt: "Deploy the database migration to production and rotate credentials",
      workspaceAccess: "workspace_write",
      toolsCount: 3
    });
    assert.equal(irreversible.authorityRisk, "irreversible_external");
  });

  it("detects structural SQL, constrained optimization, strict contracts, and long-context synthesis", () => {
    const sql = extractRoutingContextSignals({
      prompt:
        "Write a SQL query using SELECT u.team, COUNT(*) FROM users u JOIN events e ON u.id = e.user_id GROUP BY u.team HAVING COUNT(*) >= 5",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(sql.capabilityBucket, "reasoning_math_sql");
    assert.equal(sql.reasoningNeed, "high");
    assert.equal(sql.strictOutputContract, "sql");
    assert.equal(sql.verifiable, true);

    const knapsackJson = extractRoutingContextSignals({
      prompt:
        "Maximize total value subject to budget <= 12 using items A(w=3,v=9), B(w=5,v=14), C(w=4,v=11), D(w=6,v=16). Return JSON object.",
      responseFormat: "json",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(knapsackJson.capabilityBucket, "reasoning_math_sql");
    assert.equal(knapsackJson.reasoningNeed, "high");
    assert.equal(knapsackJson.strictOutputContract, "json_object");
    assert.equal(knapsackJson.verifiable, true);

    const extraction = extractRoutingContextSignals({
      prompt: "Extract the action items and owners as a JSON array.",
      responseFormat: "json",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(extraction.capabilityBucket, "structured_extraction");
    assert.equal(extraction.strictOutputContract, "json_array");
    assert.equal(extraction.verifiable, true);
    assert.equal(extraction.reasoningNeed, "low");

    const longCtx = extractRoutingContextSignals({
      prompt: `Synthesize key themes across this transcript:\n${"word ".repeat(11_000)}`,
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(longCtx.capabilityBucket, "long_context_synthesis");
    assert.ok(longCtx.estimatedContextTokens >= 12_000);
    assert.equal(longCtx.reasoningNeed, "medium");
  });

  it("tracks multi-turn failure/correction signals and escalates reasoningNeed by +1 step", () => {
    const turn1 = extractRoutingContextSignals({
      prompt: "Fix the broken test in parser.ts",
      taskType: "test_repair",
      workspaceAccess: "workspace_write",
      toolsCount: 2
    });
    assert.equal(turn1.priorTurnFailed, false);
    assert.equal(turn1.reasoningNeed, "low");

    const userCorrection = extractRoutingContextSignals({
      prompt: "Actually that's wrong, try again with the shipping delay apology.",
      messages: [
        { role: "user", content: "Write a customer sentence about a shipping delay." },
        { role: "assistant", content: "Your box is late." },
        { role: "user", content: "Actually that's wrong, try again with the shipping delay apology." }
      ],
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(userCorrection.turnCount, 2);
    assert.equal(userCorrection.priorTurnFailed, true);
    assert.equal(userCorrection.reasoningNeed, "low");

    const toolFailure = extractRoutingContextSignals({
      prompt: "Continue fixing the SQL query",
      messages: [
        { role: "user", content: "Write a SQL query with SELECT and GROUP BY." },
        { role: "assistant", content: "SELECT * FROM t" },
        { role: "tool", content: "SyntaxError: GROUP BY clause failed with exit code 1" }
      ],
      retryCount: 1,
      lastVerificationPassed: false,
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(toolFailure.priorTurnFailed, true);
    assert.equal(toolFailure.reasoningNeed, "high");
  });

  it("computes cacheSwitchPenaltyUsd only for warm sessions above 1500 context tokens", () => {
    const cold = extractRoutingContextSignals({
      prompt: "x".repeat(12_000),
      warmModelKeys: []
    });
    assert.equal(cold.cacheSwitchPenaltyUsd, 0);

    const shortWarm = extractRoutingContextSignals({
      prompt: "Short question",
      warmModelKeys: ["openai:gpt-5.4"]
    });
    assert.equal(shortWarm.cacheSwitchPenaltyUsd, 0);

    const longWarm = extractRoutingContextSignals({
      prompt: "x".repeat(48_000),
      sessionKey: "sess-1",
      warmModelKeys: ["openai:gpt-5.4"]
    });
    assert.equal(longWarm.sessionKey, "sess-1");
    assert.ok(longWarm.estimatedContextTokens >= 12_000);
    assert.ok(longWarm.cacheSwitchPenaltyUsd > 0 && longWarm.cacheSwitchPenaltyUsd <= 0.05);
  });

  it("computes time-decayed Beta-Binomial empirical priors and generalizes variant suffixes", () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const fourteenDaysAgo = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(now).toISOString();

    const priors = computeEmpiricalBucketPriors(
      [
        {
          bucket: "reasoning_math_sql",
          modelKey: "codex:gpt-5.6-sol:reasoning-high",
          passed: true,
          latencyMs: 1_200,
          timestamp: recent
        },
        {
          bucket: "reasoning_math_sql",
          modelKey: "codex:gpt-5.6-sol:reasoning-high",
          passed: true,
          latencyMs: 1_600,
          timestamp: recent
        },
        {
          bucket: "reasoning_math_sql",
          modelKey: "codex:gpt-5.6-sol:reasoning-high",
          passed: false,
          latencyMs: 2_000,
          timestamp: fourteenDaysAgo
        },
        {
          taskType: "document_work",
          modelKey: "openai:gpt-5.4-mini",
          passed: false,
          timestamp: recent
        }
      ],
      now
    );

    const exact = priors.get("reasoning_math_sql|codex:gpt-5.6-sol:reasoning-high");
    const base = priors.get("reasoning_math_sql|codex:gpt-5.6-sol");
    assert.ok(exact);
    assert.ok(base);
    assert.equal(exact.sampleSize, 2.5);
    assert.equal(base.sampleSize, 2.5);
    assert.equal(exact.medianLatencyMs, 1_600);
    // (2 + 2) / (2 + 1 + 2.5) = 4 / 5.5 = 0.7273
    assert.equal(exact.smoothedPassRate, 0.7273);

    const coldStart = priors.get("simple_text|openai:gpt-5.4-mini");
    assert.ok(coldStart);
    assert.equal(coldStart.sampleSize, 1);
    assert.equal(coldStart.smoothedPassRate, 0.5);

    assert.equal(mapTaskTypeToCapabilityBucket("test_repair"), "code_tool_use");
    assert.equal(mapTaskTypeToCapabilityBucket("spreadsheet_analysis"), "reasoning_math_sql");
    assert.equal(mapTaskTypeToCapabilityBucket("extraction_classification"), "structured_extraction");
    assert.equal(mapTaskTypeToCapabilityBucket("research_synthesis"), "long_context_synthesis");
    assert.equal(mapTaskTypeToCapabilityBucket("document_work"), "simple_text");
  });

  it("classifies natural-language constrained optimization and inline-tuple SQL aggregation without false-triggering prose or extraction", () => {
    const allocation = extractRoutingContextSignals({
      prompt:
        "Choose the highest total benefit under a budget of 9. Options (cost, benefit): P (5,8), Q (4,5), R (6,10), S (3,6). Each can be chosen once. Return only a JSON object with keys items (alphabetically sorted letters) and benefit (integer).",
      taskType: "planning",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(allocation.capabilityBucket, "reasoning_math_sql");
    assert.equal(allocation.reasoningNeed, "high");
    assert.equal(allocation.strictOutputContract, "json_object");
    assert.equal(allocation.verifiable, true);

    const inlineSql = extractRoutingContextSignals({
      prompt:
        "Table orders has rows (team,amount): (A,5),(B,7),(A,4),(C,20),(B,3). Which teams satisfy HAVING SUM(amount) >= 10, sorted by total descending? Return only a JSON array of team names.",
      taskType: "planning",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(inlineSql.capabilityBucket, "reasoning_math_sql");
    assert.equal(inlineSql.reasoningNeed, "medium");
    assert.equal(inlineSql.strictOutputContract, "json_array");
    assert.equal(inlineSql.verifiable, true);

    const prose = extractRoutingContextSignals({
      prompt: "Write a single customer-facing sentence announcing the demo moved from Tuesday to Friday at noon.",
      taskType: "document_work",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(prose.capabilityBucket, "simple_text");
    assert.equal(prose.reasoningNeed, "none");

    const policyExtract = extractRoutingContextSignals({
      prompt:
        "Read this fictional returns policy: Unopened items are returnable within 14 days. Opened items are exchange-only within 7 days. After those windows, decline. Classify an unopened day-12 item, an opened day-6 item, and an opened day-9 item. Return only a JSON array using refund, exchange or decline.",
      taskType: "extraction_classification",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(policyExtract.capabilityBucket, "structured_extraction");
    assert.equal(policyExtract.reasoningNeed, "low");
    assert.equal(policyExtract.strictOutputContract, "json_array");

    const ticketTags = extractRoutingContextSignals({
      prompt:
        "Use the labels billing, access, delivery. Tag these tickets in order: 'I was charged twice', 'my sign-in code expired', 'the parcel is late'. Return only a JSON array of three labels.",
      taskType: "extraction_classification",
      workspaceAccess: "none",
      toolsCount: 0
    });
    assert.equal(ticketTags.capabilityBucket, "structured_extraction");
    assert.equal(ticketTags.reasoningNeed, "low");
    assert.equal(ticketTags.strictOutputContract, "json_array");
  });
});
