import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ProductivityBenchmarkRunner,
  type BenchmarkScenario
} from "./productivity-benchmark.js";

describe("ProductivityBenchmarkRunner: Token Buyer vs. Token Seller", () => {
  it("projects the example queue under fixed prices, compression and success assumptions", () => {
    const runner = new ProductivityBenchmarkRunner();

    // Add multivariate difficulty real-world scenarios across coding, finance, operations
    const scenarios: BenchmarkScenario[] = [
      // 1. Trivial one-line edit / search (qualifies for zero-model deterministic path)
      {
        id: "task-exact-fix",
        title: "Fix Typo in API URL Constant",
        domain: "software",
        difficulty: "trivial",
        prompt: "Replace 'htps://' with 'https://' in config.ts",
        contextTokens: 12_000,
        expectedDeliverableChecks: 1,
        canUseDeterministicShortcut: true
      },
      // 2. Routine spreadsheet balance check
      {
        id: "task-balance-reconcile",
        title: "Reconcile Q3 Balance Sheet Assets vs Liabilities",
        domain: "finance",
        difficulty: "routine",
        prompt: "Calculate total assets and verify against total liabilities and equity in Q3.xlsx",
        contextTokens: 18_000,
        expectedDeliverableChecks: 2,
        canUseDeterministicShortcut: false
      },
      // 3. Routine exact file locate
      {
        id: "task-file-locate",
        title: "Locate Stripe Webhook Handler",
        domain: "operations",
        difficulty: "trivial",
        prompt: "Locate webhook handler in repository",
        contextTokens: 10_000,
        expectedDeliverableChecks: 1,
        canUseDeterministicShortcut: true
      },
      // 4. Demanding multi-step code refactor & test repair
      {
        id: "task-polyglot-refactor",
        title: "Refactor Database Transaction Adapter and Fix Vitest Mocks",
        domain: "software",
        difficulty: "demanding",
        prompt: "Refactor database adapter to use transaction pool and update vitest mocks",
        contextTokens: 35_000,
        expectedDeliverableChecks: 4,
        canUseDeterministicShortcut: false
      },
      // 5. Frontier financial variance decomposition
      {
        id: "task-ebitda-variance",
        title: "Decompose FY26 EBITDA Variance Bridge across 8 Business Units",
        domain: "finance",
        difficulty: "frontier",
        prompt: "Perform complete variance bridge analysis between budgeted and actual EBITDA",
        contextTokens: 45_000,
        expectedDeliverableChecks: 5,
        canUseDeterministicShortcut: false
      }
    ];

    for (const s of scenarios) {
      runner.addScenario(s);
    }

    const result = runner.runComparison(20);

    assert.equal(result.evidenceBasis, "assumption_only_simulation");
    assert.equal(result.monthlyPlanCostUsd, 20);
    assert.ok(result.dailyBudgetLimitUsd > 0.60);

    // The fixture marks two scenarios as eligible for a shortcut.
    assert.equal(result.orchizeTokenBuyer.deterministicTasksCount, 2);

    // Both percentages below are arithmetic consequences of the input assumptions.
    assert.ok(
      result.orchizeTokenBuyer.tokenSavingsPercent > 40,
      `Expected token savings > 40%, got ${result.orchizeTokenBuyer.tokenSavingsPercent}%`
    );

    assert.ok(
      result.orchizeTokenBuyer.productivityMultiplier >= 2.0,
      `Expected productivity multiplier >= 2.0x, got ${result.orchizeTokenBuyer.productivityMultiplier}x`
    );

    assert.ok(
      result.orchizeTokenBuyer.tasksCompleted >= result.baselineTokenSeller.tasksCompleted
    );
  });
});
