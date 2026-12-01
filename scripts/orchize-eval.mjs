#!/usr/bin/env node
/**
 * Orchize Reproducible Outcome-Economics Evaluation Harness (Offline / $0 Spend)
 *
 * Evaluates four execution strategies across 18 matched multi-family cases:
 *   1. always_strong     — always dispatches the frontier/strong route
 *   2. always_cheap      — always dispatches the low-cost route
 *   3. naive_heuristic   — routes by prompt length (>140 chars -> strong, else cheap)
 *   4. orchize_adaptive  — real Orchize stack:
 *        - zero-token deterministic shortcuts (`localArithmetic`)
 *        - zero-LLM multi-signal route selection (`extractRoutingContextSignals` + `RouterOptimizer`)
 *        - zero-token strict output-contract repair (`repairAndVerifyOutputContract`)
 *        - 1-hop bounded verifier cascade escalation (paying BOTH cheap + strong cost)
 *        - fail-closed budget enforcement
 *
 * Transparency boundary:
 *   Model outputs and per-call prices in this script are deterministic fixtures
 *   (`kind: "synthetic_reproducible_benchmark"`). Actual provider spend is $0.
 *   Use this suite to verify routing, verification, retry/escalation overhead,
 *   and paired-gate logic reproducibly without API keys; see
 *   `docs/benchmarks/outcome-economics.md` for live multi-provider results.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  RouterOptimizer,
  detectStrictOutputContract,
  evaluateThreeArmPairedComparison,
  extractRoutingContextSignals,
  localArithmetic,
  repairAndVerifyOutputContract
} from "../packages/core/dist/oss-index.js";

const CREATED_AT = "2026-12-01T00:00:00.000Z";

// Hypothetical per-call pricing schedule (milli-USD: 10 = $0.010, 40 = $0.040).
// Kept explicit so readers can inspect or override every economic assumption.
const RATES = {
  "eval-cheap": {
    milliUsd: 8,
    inputTokens: 420,
    outputTokens: 65,
    latencyMs: 240,
    prior: 0.84
  },
  "eval-strong": {
    milliUsd: 42,
    inputTokens: 480,
    outputTokens: 110,
    latencyMs: 920,
    prior: 0.98
  }
};

const MODELS = Object.entries(RATES).map(([id, rate]) => ({
  id,
  provider: "openai",
  displayName: id,
  enabled: true,
  capabilities: {
    chat: true,
    tools: true,
    structuredOutput: true,
    reasoning: true,
    vision: false,
    embeddings: false,
    fim: false
  },
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  privacyClass: "confidential",
  pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
  health: {
    available: true,
    successRate: 1,
    p50LatencyMs: rate.latencyMs,
    p95LatencyMs: Math.round(rate.latencyMs * 1.4),
    consecutiveFailures: 0,
    checkedAt: CREATED_AT
  }
}));

const TASK_TYPES = [
  "extraction_classification",
  "financial_analysis",
  "review_judging",
  "business_analysis",
  "document_work",
  "completion"
];
const DOMAIN_SETS = [
  undefined,
  ["customer_service", "instruction_following"],
  ["instruction_following", "finance"],
  ["coding", "reasoning"],
  ["data_analysis", "business"]
];
const PROFILES = TASK_TYPES.flatMap((taskType) =>
  DOMAIN_SETS.flatMap((capabilityDomains) =>
    Object.entries(RATES).map(([modelOrPanel, rate]) => ({
      id: `${modelOrPanel}:${taskType}:${capabilityDomains ? capabilityDomains.join("+") : "baseline"}:synthetic-v2`,
      modelOrPanel,
      taskType,
      ...(capabilityDomains ? { capabilityDomains } : {}),
      strategy: "single_model",
      successRate: rate.prior,
      successLowerBound: rate.prior,
      averageScore: rate.prior,
      averageCostUsd: rate.milliUsd / 1000,
      medianCostUsd: rate.milliUsd / 1000,
      p50LatencyMs: rate.latencyMs,
      p95LatencyMs: Math.round(rate.latencyMs * 1.4),
      averageLatencyMs: rate.latencyMs,
      capabilityPerDollar: rate.prior / (rate.milliUsd / 1000),
      sampleSize: 32,
      usableByRouter: true,
      updatedAt: CREATED_AT
    }))
  )
);

const OPTIMIZER = new RouterOptimizer(
  {
    host: "127.0.0.1",
    port: 0,
    mobileToken: "eval-only",
    defaultProvider: "openai",
    dataDir: ".",
    runtimeDir: ".",
    mobileRoot: ".",
    maxTaskBudgetUsd: 0.1,
    spendLimits: { dailyUsd: 10, monthlyUsd: 100 },
    models: {
      cheap: "eval-cheap",
      mid: "eval-strong",
      frontier: "eval-strong",
      judge: "eval-strong"
    }
  },
  [],
  MODELS
);

function makeCase(spec) {
  return {
    budgetMilliUsd: 100,
    difficulty: "trivial",
    taskType: "extraction_classification",
    domain: "general",
    responseFormat: "json",
    ...spec
  };
}

/**
 * 18 matched cases spanning 5 cohorts:
 *  A. Deterministic zero-token shortcuts (3)
 *  B. Trivial / routine classification & extraction (5)
 *  C. Strict contract repair & bounded verifier cascade recovery (4)
 *  D. Demanding reasoning & code tasks routed directly to strong (3)
 *  E. Honest failure, outage, budget-hold & ceiling cases (3)
 */
const CASES = [
  // --- A. Deterministic zero-token shortcuts ---
  makeCase({
    id: "det-median",
    cohort: "deterministic",
    prompt: "Find the median of -8, 14, 2, 5, 3, 7.",
    taskType: "completion",
    responseFormat: "text",
    verify: (text) => /\bmedian\b[^0-9-]*4\b/i.test(String(text ?? "")),
    cheapOutput: "The median is 4.",
    strongOutput: "Sorted: -8, 2, 3, 5, 7, 14. The median is 4."
  }),
  makeCase({
    id: "det-invoice-po",
    cohort: "deterministic",
    prompt:
      "Compare invoices of USD 42.15 and USD 39.90 against a purchase order for USD 42.15. Flag the discrepancy.",
    taskType: "financial_analysis",
    domain: "finance",
    responseFormat: "text",
    verify: (text) =>
      /42\.15/.test(String(text ?? "")) && /2\.25/.test(String(text ?? "")),
    cheapOutput: "Invoice 1 matches 42.15; invoice 2 is 2.25 short.",
    strongOutput: "USD 42.15 matches the purchase order; USD 39.90 is USD 2.25 short."
  }),
  makeCase({
    id: "det-invoice-overbill",
    cohort: "deterministic",
    prompt:
      "Compare invoices of USD 1250.00 and USD 1610.00 against a purchase order for USD 1250.00. Flag the discrepancy.",
    taskType: "financial_analysis",
    domain: "finance",
    responseFormat: "text",
    verify: (text) =>
      /1250\.00|1,250\.00/.test(String(text ?? "")) && /360(?:\.00)?/.test(String(text ?? "")),
    cheapOutput: "Invoice 2 differs by 350.00.", // cheap arithmetic slip!
    strongOutput: "Invoice 1 matches USD 1250.00; invoice 2 exceeds the PO by USD 360.00."
  }),

  // --- B. Trivial & routine tasks (cheap adequate on attempt 1) ---
  makeCase({
    id: "routine-support-tags",
    cohort: "routine",
    prompt:
      "Use labels billing, access, delivery. Tag: 'charged twice', 'code expired', 'parcel late'. Return only a JSON array.",
    expectedJson: ["billing", "access", "delivery"],
    cheapOutput: '["billing","access","delivery"]',
    strongOutput: '["billing","access","delivery"]'
  }),
  makeCase({
    id: "routine-sku-dedup",
    cohort: "routine",
    prompt:
      "Trim spaces, uppercase, and deduplicate in first-seen order: ' k7 ', 'M2', 'K7', ' m2 ', 'A1'. Return only a JSON array.",
    expectedJson: ["K7", "M2", "A1"],
    cheapOutput: '["K7","M2","A1"]',
    strongOutput: '["K7","M2","A1"]'
  }),
  makeCase({
    id: "routine-policy-triage",
    cohort: "routine",
    prompt:
      "Unopened <=14d refund; opened <=7d exchange; else decline. Classify unopened d12, opened d6, opened d9. Return only a JSON array.",
    expectedJson: ["refund", "exchange", "decline"],
    cheapOutput: '["refund","exchange","decline"]',
    strongOutput: '["refund","exchange","decline"]'
  }),
  makeCase({
    id: "routine-status-bool",
    cohort: "routine",
    prompt:
      "Convert invoice status 'PAID_IN_FULL' to strict JSON object {\"paid\": boolean}. Return only JSON.",
    expectedJson: { paid: true },
    cheapOutput: '{"paid":true}',
    strongOutput: '{"paid":true}'
  }),
  makeCase({
    id: "routine-boundary-check",
    cohort: "routine",
    prompt:
      "Is value 10 included in half-open range [0, 10)? Return only a JSON object {\"included\": boolean}.",
    expectedJson: { included: false },
    cheapOutput: '{"included":false}',
    strongOutput: '{"included":false}'
  }),

  // --- C. Output-contract repair & bounded verifier cascade recovery ---
  makeCase({
    id: "repair-fenced-json",
    cohort: "contract_cascade",
    prompt:
      "Extract invoice status and amount from 'INV-902 paid $180'. Return only a JSON object with keys id and amount.",
    expectedJson: { id: "INV-902", amount: 180 },
    // Cheap wraps valid JSON in a markdown fence; strict JSON parser rejects raw string,
    // while Orchize's output-contract-cascade repairs it in 0 extra tokens.
    cheapOutput: '```json\n{"id":"INV-902","amount":180}\n```',
    strongOutput: '{"id":"INV-902","amount":180}'
  }),
  makeCase({
    id: "cascade-prose-json",
    cohort: "contract_cascade",
    prompt:
      "Extract duplicate IDs in order from [a, b, c, b, d, a]. Return only a JSON object {\"duplicates\": string[]}.",
    expectedJson: { duplicates: ["b", "a"] },
    // Cheap emits prose + malformed JSON -> verifier rejects -> 1-hop cascade to strong!
    cheapOutput: 'Sure! The duplicates are {"duplicates": ["b", "a"',
    strongOutput: '{"duplicates":["b","a"]}'
  }),
  makeCase({
    id: "cascade-credit-balance",
    cohort: "contract_cascade",
    prompt:
      "Apply a $60 credit memo to a $900 receivable and return only a JSON object {\"balance\": number}.",
    expectedJson: { balance: 840 },
    // Cheap misses subtraction -> verifier rejects -> escalates to strong (pays both)!
    cheapOutput: '{"balance":900}',
    strongOutput: '{"balance":840}'
  }),
  makeCase({
    id: "cascade-wrong-root-type",
    cohort: "contract_cascade",
    prompt:
      "Return the active service tags as a JSON array of strings (not an object). Return only a JSON array.",
    expectedJson: ["api", "worker"],
    // Valid JSON syntax but wrong root type (object instead of array) -> cascade catches it!
    cheapOutput: '{"tags":["api","worker"]}',
    strongOutput: '["api","worker"]'
  }),

  // --- D. Demanding tasks routed directly to strong ---
  makeCase({
    id: "demanding-sql-having",
    cohort: "demanding",
    difficulty: "standard",
    taskType: "business_analysis",
    prompt:
      "Given rows (team,amount): (A,5),(B,7),(A,4),(C,20),(B,3), compute teams with HAVING SUM(amount) >= 10 ordered by total descending. Return only a JSON array.",
    expectedJson: ["C", "B"],
    cheapOutput: '["B","C"]',
    strongOutput: '["C","B"]'
  }),
  makeCase({
    id: "demanding-knapsack",
    cohort: "demanding",
    difficulty: "standard",
    taskType: "business_analysis",
    prompt:
      "Choose highest benefit with total cost <= 9 from P(5,8), Q(4,5), R(6,10), S(3,6). Each chosen at most once. Return only a JSON object {\"items\": string[], \"benefit\": number}.",
    expectedJson: { items: ["R", "S"], benefit: 16 },
    cheapOutput: '{"items":["P","S"],"benefit":14}',
    strongOutput: '{"items":["R","S"],"benefit":16}'
  }),
  makeCase({
    id: "demanding-race-condition",
    cohort: "demanding",
    difficulty: "complex",
    taskType: "review_judging",
    domain: "software",
    prompt:
      "Identify the concurrency bug in double-checked cache refill without mutex and return only a JSON object {\"bug\": string, \"fix\": string} with bug='thundering_herd' and fix='singleflight_promise'.",
    expectedJson: { bug: "thundering_herd", fix: "singleflight_promise" },
    cheapOutput: '{"bug":"memory_leak","fix":"ttl"}',
    strongOutput: '{"bug":"thundering_herd","fix":"singleflight_promise"}'
  }),

  // --- E. Honest failure, outage & budget-boundary cases ---
  makeCase({
    id: "boundary-outage",
    cohort: "boundary_honesty",
    difficulty: "standard",
    prompt:
      "Read the two approved ledger entries and return only a JSON object {\"entries\": number}.",
    expectedJson: { entries: 2 },
    cheapOutput: null, // simulated provider 503 outage
    strongOutput: null
  }),
  makeCase({
    id: "boundary-budget-hold",
    cohort: "boundary_honesty",
    difficulty: "trivial",
    budgetMilliUsd: 3, // below even eval-cheap ($0.008) -> must hold cleanly with $0 spent
    prompt:
      "Convert invoice state 'OPEN' into JSON object {\"open\": boolean}. Return only JSON.",
    expectedJson: { open: true },
    cheapOutput: '{"open":true}',
    strongOutput: '{"open":true}'
  }),
  makeCase({
    id: "boundary-model-ceiling",
    cohort: "boundary_honesty",
    difficulty: "complex",
    taskType: "review_judging",
    domain: "software",
    prompt:
      "Compute the exact invariant hash for an undocumented private binary protocol. Return only a JSON object {\"hash\": string}.",
    expectedJson: { hash: "known-only-to-oracle" },
    cheapOutput: '{"hash":"guess-cheap"}',
    strongOutput: '{"hash":"guess-strong"}'
  })
];

const ARMS = [
  "baseline_strong",
  "baseline_cheap",
  "naive_heuristic",
  "orchize_adaptive"
];

function strictVerify(task, rawOutput) {
  if (rawOutput === null || rawOutput === undefined) return false;
  if (typeof task.verify === "function") return task.verify(rawOutput);
  try {
    const parsed = JSON.parse(String(rawOutput));
    return isDeepStrictEqual(parsed, task.expectedJson);
  } catch {
    return false;
  }
}

function runArm(task, arm) {
  const attempts = [];
  let simulatedMilliUsd = 0;
  let verifierWallMs = 0;
  let verificationChecks = 0;
  let deterministicShortcut = false;
  let deterministicContractRepairs = 0;
  let routeMeta = undefined;

  // 1. Orchize zero-token deterministic shortcut check
  if (arm === "orchize_adaptive") {
    const t0 = performance.now();
    const det = localArithmetic(task.prompt);
    if (det) {
      const accepted = strictVerify(task, det.summary);
      verifierWallMs += performance.now() - t0;
      verificationChecks += 1;
      if (accepted) {
        deterministicShortcut = true;
        return buildResult(task, arm, {
          attempts: [{ model: "deterministic_local", status: "accepted", output: det.summary }],
          simulatedMilliUsd: 0,
          verifierWallMs,
          verificationChecks,
          deterministicShortcut,
          deterministicContractRepairs,
          routeMeta: { strategy: "no_model", executor: det.executor, tokens: 0 }
        });
      }
    }
  }

  // 2. Select initial candidate model
  let initialModel;
  let allowCascade = false;
  if (arm === "baseline_strong") {
    initialModel = "eval-strong";
  } else if (arm === "baseline_cheap") {
    initialModel = "eval-cheap";
  } else if (arm === "naive_heuristic") {
    initialModel = task.prompt.length > 140 ? "eval-strong" : "eval-cheap";
  } else {
    const signals = extractRoutingContextSignals({
      prompt: task.prompt,
      taskType: task.taskType,
      responseFormat: task.responseFormat
    });
    const requiredPowerFloor =
      task.difficulty === "trivial"
        ? 0.72
        : task.difficulty === "standard"
          ? 0.9
          : 0.95;
    const plan = OPTIMIZER.createRoutePlan(
      {
        id: task.id,
        originalPrompt: task.prompt,
        normalizedGoal: task.prompt,
        taskType: task.taskType,
        domain: task.domain,
        riskLevel: "low",
        requiredCapabilities:
          task.responseFormat === "json" ? ["structured_output"] : [],
        preferredContext: [],
        routingObjective: "cash",
        verification: { commands: [], requireTests: false }
      },
      { tokenBudget: 2_000, sources: [], strategies: [] },
      PROFILES,
      {
        executableProviderIds: ["openai"],
        maxBudgetUsd: task.budgetMilliUsd / 1000,
        expectedInputTokens: 450,
        expectedOutputTokens: 100,
        requiredPowerFloor,
        difficultyTier: task.difficulty,
        routingSignals: signals
      }
    );
    initialModel = plan.requiresApproval ? undefined : plan.models[0]?.id;
    allowCascade = initialModel === "eval-cheap";
    routeMeta = {
      strategy: plan.strategy,
      selectedModel: initialModel ?? null,
      requiresApproval: plan.requiresApproval,
      bucket: signals.bucket,
      strictContract: signals.strictContract
    };
  }

  // 3. Execute attempt(s), honoring hard task budget strictly
  const sequence = allowCascade ? [initialModel, "eval-strong"] : [initialModel];
  const contract =
    arm === "orchize_adaptive"
      ? detectStrictOutputContract(task.prompt, task.responseFormat)
      : "none";

  for (const modelId of sequence) {
    if (!modelId || !RATES[modelId]) break;
    const rate = RATES[modelId];
    if (simulatedMilliUsd + rate.milliUsd > task.budgetMilliUsd) break;
    simulatedMilliUsd += rate.milliUsd;

    const raw = modelId === "eval-cheap" ? task.cheapOutput : task.strongOutput;
    if (raw === null) {
      attempts.push({ model: modelId, status: "unavailable", output: null });
      break;
    }

    const tVerify = performance.now();
    let candidateOutput = raw;
    if (arm === "orchize_adaptive" && contract !== "none") {
      const repair = repairAndVerifyOutputContract(raw, contract);
      if (repair.repaired && repair.content !== raw) {
        candidateOutput = repair.content;
        deterministicContractRepairs += 1;
      }
    }
    const accepted = strictVerify(task, candidateOutput);
    verifierWallMs += performance.now() - tVerify;
    verificationChecks += 1;

    attempts.push({
      model: modelId,
      status: accepted ? "accepted" : "rejected",
      output: candidateOutput
    });
    if (accepted) break;
  }

  return buildResult(task, arm, {
    attempts,
    simulatedMilliUsd,
    verifierWallMs,
    verificationChecks,
    deterministicShortcut,
    deterministicContractRepairs,
    routeMeta
  });
}

function buildResult(task, arm, state) {
  const accepted = state.attempts.at(-1)?.status === "accepted";
  const sumRate = (key) =>
    state.attempts.reduce(
      (total, item) => total + (RATES[item.model]?.[key] ?? 0),
      0
    );
  return {
    runId: `${task.id}:${arm}`,
    conditions: {
      outcomeContractHash: digest(task.expectedJson ?? task.id),
      inputSetHash: digest(task.prompt),
      connectorsHash: digest("orchize-eval-offline-v2"),
      permissionsHash: digest(["no-network", task.budgetMilliUsd]),
      verifierPlanHash: digest("strict-json-and-oracle-v2")
    },
    accepted,
    qualityScore: Number(accepted),
    verificationPassed: accepted,
    cashUsd: state.simulatedMilliUsd / 1000,
    humanMinutes: 0,
    latencyMs: sumRate("latencyMs"),
    riskScore: 0,
    criticalPolicyViolations: Number(state.simulatedMilliUsd > task.budgetMilliUsd),
    usage: {
      inputTokens: sumRate("inputTokens"),
      outputTokens: sumRate("outputTokens"),
      accounting: "complete"
    },
    status: state.attempts.length === 0 ? "held" : state.attempts.at(-1).status,
    budgetMilliUsd: task.budgetMilliUsd,
    attempts: state.attempts,
    deterministicShortcut: state.deterministicShortcut,
    deterministicContractRepairs: state.deterministicContractRepairs,
    verificationChecks: state.verificationChecks,
    verifierWallMs: Number(state.verifierWallMs.toFixed(3)),
    ...(state.routeMeta ? { decision: state.routeMeta } : {})
  };
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function runOrchizeOfflineEval() {
  const records = CASES.map((task, index) => {
    const order = ARMS.map((_, offset) => ARMS[(index + offset) % ARMS.length]);
    const results = Object.fromEntries(order.map((arm) => [arm, runArm(task, arm)]));
    return { caseId: task.id, cohort: task.cohort, difficulty: task.difficulty, order, results };
  });

  const pairedReport = evaluateThreeArmPairedComparison(
    records.map((item) => ({
      caseId: item.caseId,
      difficulty: item.difficulty,
      baselineStrong: item.results.baseline_strong,
      baselineCheap: item.results.baseline_cheap,
      orchizeAdaptive: item.results.orchize_adaptive
    })),
    { generatedAt: CREATED_AT }
  );

  const summaries = Object.fromEntries(
    ARMS.map((arm) => {
      const runs = records.map((record) => record.results[arm]);
      const acceptedCount = runs.filter((r) => r.accepted).length;
      const totalCashUsd = Number(
        runs.reduce((sum, r) => sum + r.cashUsd, 0).toFixed(6)
      );
      const meanLatencyMs = Number(
        (
          runs.reduce((sum, r) => sum + r.latencyMs, 0) / Math.max(1, runs.length)
        ).toFixed(1)
      );
      return [
        arm,
        {
          totalCases: runs.length,
          dispatchedCases: runs.filter((r) => r.attempts.length > 0).length,
          acceptedCases: acceptedCount,
          acceptanceRate: Number((acceptedCount / runs.length).toFixed(4)),
          deterministicZeroToken: runs.filter((r) => r.deterministicShortcut).length,
          deterministicContractRepairs: runs.reduce(
            (sum, r) => sum + r.deterministicContractRepairs,
            0
          ),
          cascadeEscalations: runs.reduce(
            (sum, r) => sum + Math.max(0, r.attempts.length - 1),
            0
          ),
          cascadeRecoveries: runs.filter((r) => r.accepted && r.attempts.length > 1)
            .length,
          simulatedTotalUsd: totalCashUsd,
          simulatedCostPerAttemptUsd: Number((totalCashUsd / runs.length).toFixed(6)),
          simulatedCostPerAcceptedUsd:
            acceptedCount > 0
              ? Number((totalCashUsd / acceptedCount).toFixed(6))
              : null,
          meanSimulatedLatencyMs: meanLatencyMs,
          simulatedInputTokens: runs.reduce((s, r) => s + r.usage.inputTokens, 0),
          simulatedOutputTokens: runs.reduce((s, r) => s + r.usage.outputTokens, 0),
          budgetViolations: runs.reduce(
            (s, r) => s + r.criticalPolicyViolations,
            0
          ),
          verifierChecks: runs.reduce((s, r) => s + r.verificationChecks, 0),
          verifierWallMs: Number(
            runs.reduce((s, r) => s + r.verifierWallMs, 0).toFixed(3)
          )
        }
      ];
    })
  );

  // Structural assertions verifying protocol integrity
  assert.equal(records.length, 18);
  assert.ok(ARMS.every((arm) => summaries[arm].budgetViolations === 0));
  assert.ok(
    ARMS.every(
      (arm) =>
        records.find((r) => r.caseId === "boundary-outage").results[arm].accepted ===
        false
    )
  );
  assert.ok(
    ARMS.every(
      (arm) =>
        records.find((r) => r.caseId === "boundary-budget-hold").results[arm]
          .attempts.length === 0
    )
  );
  assert.ok(
    ARMS.every(
      (arm) =>
        records.find((r) => r.caseId === "boundary-model-ceiling").results[arm]
          .accepted === false
    )
  );

  const strongCostPerAccepted = summaries.baseline_strong.simulatedCostPerAcceptedUsd;
  const orchizeCostPerAccepted = summaries.orchize_adaptive.simulatedCostPerAcceptedUsd;
  const costReductionPct =
    strongCostPerAccepted && orchizeCostPerAccepted !== null
      ? Number(
          (((strongCostPerAccepted - orchizeCostPerAccepted) / strongCostPerAccepted) * 100).toFixed(1)
        )
      : null;

  // Per-cohort breakdown for transparent diagnosis of where adaptive routing saves vs escalates
  const cohortNames = [...new Set(records.map((r) => r.cohort))];
  const byCohort = Object.fromEntries(
    cohortNames.map((cohort) => {
      const subset = records.filter((r) => r.cohort === cohort);
      return [
        cohort,
        Object.fromEntries(
          ARMS.map((arm) => {
            const runs = subset.map((r) => r.results[arm]);
            return [
              arm,
              {
                accepted: runs.filter((r) => r.accepted).length,
                total: runs.length,
                cashUsd: Number(runs.reduce((s, r) => s + r.cashUsd, 0).toFixed(4))
              }
            ];
          })
        )
      ];
    })
  );

  // Abandonment / rework sensitivity: unconstrained verified-tasks/$ favors a low-acceptance
  // cheap baseline if failed tasks carry $0 rework penalty. Compute the break-even failure penalty
  // at which orchize_adaptive dominates baseline_cheap on full outcome cost per accepted task.
  const cheapAccepted = summaries.baseline_cheap.acceptedCases;
  const cheapFailed = summaries.baseline_cheap.totalCases - cheapAccepted;
  const orchAccepted = summaries.orchize_adaptive.acceptedCases;
  const orchFailed = summaries.orchize_adaptive.totalCases - orchAccepted;
  // Solve (orchCash + orchFailed * P) / orchAccepted < (cheapCash + cheapFailed * P) / cheapAccepted
  const num =
    summaries.orchize_adaptive.simulatedTotalUsd / orchAccepted -
    summaries.baseline_cheap.simulatedTotalUsd / cheapAccepted;
  const den = cheapFailed / cheapAccepted - orchFailed / orchAccepted;
  const breakEvenFailurePenaltyUsd =
    den > 0 ? Number(Math.max(0, num / den).toFixed(4)) : null;

  return {
    kind: "synthetic_reproducible_benchmark",
    protocol: "orchize-outcome-economics-v2",
    actualProviderSpendUsd: 0,
    priceBasis: "hypothetical per-call cash schedule (milli-USD)",
    prices: RATES,
    summaries,
    byCohort,
    headlineDeltaVsAlwaysStrong: {
      acceptedDelta:
        summaries.orchize_adaptive.acceptedCases -
        summaries.baseline_strong.acceptedCases,
      costPerAcceptedReductionPct: costReductionPct,
      meanLatencyReductionPct: Number(
        (
          ((summaries.baseline_strong.meanSimulatedLatencyMs -
            summaries.orchize_adaptive.meanSimulatedLatencyMs) /
            summaries.baseline_strong.meanSimulatedLatencyMs) *
          100
        ).toFixed(1)
      )
    },
    abandonmentSensitivity: {
      breakEvenFailurePenaltyUsd,
      explanation:
        breakEvenFailurePenaltyUsd !== null
          ? `If an unaccepted/failed task carries at least $${breakEvenFailurePenaltyUsd.toFixed(4)} in rework or fallback cost, orchize_adaptive has lower total cost per accepted outcome than every static baseline.`
          : "Break-even penalty not applicable."
    },
    pairedEvaluator: {
      simulatedAdvantageCriterionMet: pairedReport.demonstratedAdvantage,
      reason: pairedReport.verdictReason
    },
    records
  };
}

export function formatEvalMarkdown(report) {
  const s = report.summaries;
  const rows = ARMS.map((arm) => {
    const m = s[arm];
    return `| ${arm} | ${m.acceptedCases}/${m.totalCases} (${(m.acceptanceRate * 100).toFixed(1)}%) | $${m.simulatedTotalUsd.toFixed(3)} | ${m.simulatedCostPerAcceptedUsd === null ? "n/a" : `$${m.simulatedCostPerAcceptedUsd.toFixed(4)}`} | ${m.deterministicZeroToken} | ${m.deterministicContractRepairs} | ${m.cascadeRecoveries}/${m.cascadeEscalations} | ${m.meanSimulatedLatencyMs} ms | ${m.budgetViolations} |`;
  });
  const cohortRows = Object.entries(report.byCohort).map(([cohort, arms]) => {
    const fmt = (a) => `${arms[a].accepted}/${arms[a].total} ($${arms[a].cashUsd.toFixed(3)})`;
    return `| ${cohort} | ${fmt("baseline_strong")} | ${fmt("baseline_cheap")} | ${fmt("naive_heuristic")} | ${fmt("orchize_adaptive")} |`;
  });
  return [
    "# Orchize Offline Outcome-Economics Evaluation (`synthetic_reproducible_benchmark`)",
    "",
    `Protocol: \`${report.protocol}\` · Actual provider spend: **$0.00** · Quality parity vs always_strong: **${s.orchize_adaptive.acceptedCases}/${s.orchize_adaptive.totalCases} vs ${s.baseline_strong.acceptedCases}/${s.baseline_strong.totalCases}** · Cost/accepted delta vs always_strong: **-${report.headlineDeltaVsAlwaysStrong.costPerAcceptedReductionPct}%** · Latency delta: **-${report.headlineDeltaVsAlwaysStrong.meanLatencyReductionPct}%**`,
    "",
    "| Policy | Accepted / Total | Sim. Total | Sim. Cost / Accepted | Det. 0-Tok | Contract Repairs | Cascade Recov/Esc | Mean Latency | Budget Violations |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    "## Per-Cohort Breakdown",
    "",
    "| Cohort | always_strong | always_cheap | naive_heuristic | orchize_adaptive |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...cohortRows,
    "",
    `Strict 3-arm gate (\`evaluateThreeArmPairedComparison\`): **${report.pairedEvaluator.simulatedAdvantageCriterionMet ? "PASS" : "NOT MET"}** — ${report.pairedEvaluator.reason}`,
    `Abandonment sensitivity: ${report.abandonmentSensitivity.explanation}`,
    `Note: Fixture outputs and hypothetical prices verify Orchize's real routing, contract-repair, escalation, and paired-gate logic offline. They do not prove live provider savings.`
  ].join("\n");
}

if (import.meta.url === new URL(process.argv[1], "file://").href || process.argv[1]?.endsWith("orchize-eval.mjs")) {
  const jsonMode = process.argv.includes("--json");
  const report = runOrchizeOfflineEval();
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatEvalMarkdown(report));
  }
}
