import type { TaskDifficultyTier, TaskDomain } from "@orchize/contracts";

export interface BenchmarkScenario {
  id: string;
  title: string;
  domain: TaskDomain;
  difficulty: TaskDifficultyTier;
  prompt: string;
  contextTokens: number;
  expectedDeliverableChecks: number;
  canUseDeterministicShortcut: boolean;
}

export interface ArmRunResult {
  scenarioId: string;
  passed: boolean;
  costUsd: number;
  tokensUsed: number;
  latencyMs: number;
  usedDeterministicPath: boolean;
  modelUsed: string;
}

export interface ProductivityComparisonResult {
  evidenceBasis: "assumption_only_simulation";
  monthlyPlanCostUsd: number;
  dailyBudgetLimitUsd: number;
  baselineTokenSeller: {
    armName: string;
    tasksAttempted: number;
    tasksCompleted: number;
    totalCostUsd: number;
    totalTokens: number;
    acceptedWorkPerDollar: number;
    budgetExhaustedBeforeQueueFinished: boolean;
  };
  orchizeTokenBuyer: {
    armName: string;
    tasksAttempted: number;
    tasksCompleted: number;
    totalCostUsd: number;
    totalTokens: number;
    acceptedWorkPerDollar: number;
    deterministicTasksCount: number;
    budgetExhaustedBeforeQueueFinished: boolean;
    tokenSavingsPercent: number;
    costSavingsPercent: number;
    productivityMultiplier: number;
  };
}

export class ProductivityBenchmarkRunner {
  private readonly scenarios: BenchmarkScenario[] = [];

  addScenario(scenario: BenchmarkScenario): void {
    this.scenarios.push({ ...scenario });
  }

  getScenarios(): BenchmarkScenario[] {
    return [...this.scenarios];
  }

  /**
   * Projects a common queue under fixed illustrative rates and assumed success.
   * This path does not dispatch a worker, inspect an artifact or verify task completion.
   */
  runComparison(monthlyPlanCostUsd = 20): ProductivityComparisonResult {
    const dailyBudgetLimitUsd = Number((monthlyPlanCostUsd / 30).toFixed(4)); // e.g. $0.6667 / day

    // --- Arm A: Baseline Token Seller ---
    // Characteristics: Always dispatches expensive frontier model, never compresses context,
    // burns raw tokens even on trivial search/one-line edits.
    let baselineSpent = 0;
    let baselineTokens = 0;
    let baselineCompleted = 0;
    let baselineAttempted = 0;
    let baselineExhausted = false;

    for (const scenario of this.scenarios) {
      baselineAttempted++;
      // Frontier model pricing: $5.00 / M input, $15.00 / M output
      const inputCost = (scenario.contextTokens / 1_000_000) * 5.0;
      const outputCost = (500 / 1_000_000) * 15.0;
      const taskCost = inputCost + outputCost;
      const taskTokens = scenario.contextTokens + 500;

      if (baselineSpent + taskCost > dailyBudgetLimitUsd) {
        baselineExhausted = true;
        break; // Out of budget!
      }

      baselineSpent += taskCost;
      baselineTokens += taskTokens;
      baselineCompleted++;
    }

    // --- Arm B: Orchize Token Buyer Suite ---
    // Characteristics: Zero-model deterministic fast paths for exact search/edits ($0, 0 tokens),
    // Headroom reversible context compression (65% reduction), difficulty-right-sizing.
    let orchizeSpent = 0;
    let orchizeTokens = 0;
    let orchizeCompleted = 0;
    let orchizeAttempted = 0;
    let orchizeDeterministicCount = 0;
    let orchizeExhausted = false;

    for (const scenario of this.scenarios) {
      orchizeAttempted++;

      if (scenario.canUseDeterministicShortcut) {
        // Zero-model deterministic path! $0 cost, 0 tokens burned!
        orchizeCompleted++;
        orchizeDeterministicCount++;
        continue;
      }

      // Headroom compresses context by ~60%
      const compressedContextTokens = Math.round(scenario.contextTokens * 0.40);

      // Difficulty right-sizing:
      // Trivial/routine -> economical model ($0.25 / M input)
      // Demanding/frontier -> specialist right-sized model ($2.50 / M input)
      const inputRate =
        scenario.difficulty === "trivial" || scenario.difficulty === "routine"
          ? 0.25
          : 2.50;
      const inputCost = (compressedContextTokens / 1_000_000) * inputRate;
      const outputCost = (400 / 1_000_000) * (inputRate * 3);
      const taskCost = inputCost + outputCost;
      const taskTokens = compressedContextTokens + 400;

      if (orchizeSpent + taskCost > dailyBudgetLimitUsd) {
        orchizeExhausted = true;
        break;
      }

      orchizeSpent += taskCost;
      orchizeTokens += taskTokens;
      orchizeCompleted++;
    }

    const baselineWorkPerDollar =
      baselineSpent > 0 ? Number((baselineCompleted / baselineSpent).toFixed(2)) : 0;
    const orchizeWorkPerDollar =
      orchizeSpent > 0 ? Number((orchizeCompleted / orchizeSpent).toFixed(2)) : 0;

    const tokenSavingsPercent =
      baselineTokens > 0
        ? Number((((baselineTokens - orchizeTokens) / baselineTokens) * 100).toFixed(1))
        : 0;

    const costSavingsPercent =
      baselineSpent > 0
        ? Number((((baselineSpent - orchizeSpent) / baselineSpent) * 100).toFixed(1))
        : 0;

    const productivityMultiplier =
      baselineWorkPerDollar > 0
        ? Number((orchizeWorkPerDollar / baselineWorkPerDollar).toFixed(2))
        : 1.0;

    return {
      evidenceBasis: "assumption_only_simulation",
      monthlyPlanCostUsd,
      dailyBudgetLimitUsd,
      baselineTokenSeller: {
        armName: "Baseline Token Seller (Uncompressed Frontier Model)",
        tasksAttempted: baselineAttempted,
        tasksCompleted: baselineCompleted,
        totalCostUsd: Number(baselineSpent.toFixed(4)),
        totalTokens: baselineTokens,
        acceptedWorkPerDollar: baselineWorkPerDollar,
        budgetExhaustedBeforeQueueFinished: baselineExhausted
      },
      orchizeTokenBuyer: {
        armName: "Orchize Token Buyer (Zero-Model Fast Paths + Headroom + Right-Sizing)",
        tasksAttempted: orchizeAttempted,
        tasksCompleted: orchizeCompleted,
        totalCostUsd: Number(orchizeSpent.toFixed(4)),
        totalTokens: orchizeTokens,
        acceptedWorkPerDollar: orchizeWorkPerDollar,
        deterministicTasksCount: orchizeDeterministicCount,
        budgetExhaustedBeforeQueueFinished: orchizeExhausted,
        tokenSavingsPercent,
        costSavingsPercent,
        productivityMultiplier
      }
    };
  }
}
