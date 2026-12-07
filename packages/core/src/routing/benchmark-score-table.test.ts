import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import type {
  CapabilityBenchmarkObservation,
  CapabilityEvidenceSource,
  ContextPlan,
  ModelDescriptor,
  TaskSpec
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import {
  CapabilityEvidenceService,
  type CapabilityEvidenceStore
} from "../capabilities/capability-evidence-service.js";
import { BenchmarkScoreTable } from "./benchmark-score-table.js";
import { RouterOptimizer } from "./router-optimizer.js";

const execFileAsync = promisify(execFile);

const benchmarkSource: CapabilityEvidenceSource = {
  id: "independent-realms",
  name: "Independent realms",
  publisher: "test",
  description: "test",
  homepageUrl: "https://example.test",
  dataUrl: "https://example.test/data",
  adapter: "static_json",
  evidenceTier: "independent_reproducible",
  independentlyEvaluated: true,
  reproducible: true,
  routeEligible: true,
  license: {
    id: "test",
    attribution: "test",
    redistribution: "facts_with_attribution"
  },
  domains: [],
  snapshotId: "independent-realms:snapshot",
  benchmarkVersion: "1",
  retrievedAt: "2026-07-29T00:00:00.000Z",
  contentSha256: "a".repeat(64)
};

const baseConfig: RouterConfig = {
  host: "127.0.0.1",
  port: 43110,
  mobileToken: "test",
  defaultProvider: "openrouter",
  dataDir: ".test",
  mobileRoot: ".",
  runtimeDir: ".",
  maxTaskBudgetUsd: 2,
  spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
  models: {
    cheap: "vendor/code-lean",
    mid: "vendor/code-mid",
    frontier: "vendor/frontier-max",
    judge: "vendor/frontier-max"
  }
};

describe("BenchmarkScoreTable & anti-overkill right-sized routing", () => {
  it("indexes categories in O(1) by costToScoreRatio and memoizes identical catalog snapshots", () => {
    const lean = makeModel("vendor/code-lean", 0.25);
    const frontier = makeModel("vendor/frontier-max", 8.0);
    const evidence = makeEvidence([
      makeRow(lean.id, "software_engineering", 0.78),
      makeRow(frontier.id, "software_engineering", 0.94)
    ]);

    const first = BenchmarkScoreTable.forCatalog([lean, frontier], evidence);
    const second = BenchmarkScoreTable.forCatalog([frontier, lean], evidence);
    assert.equal(first, second, "expected memoized instance for identical catalog + snapshot");

    const ranked = first.lookupCategory("software_engineering");
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0]?.modelId, lean.id);
    assert.equal(ranked[1]?.modelId, frontier.id);
    assert.ok(ranked[0]!.costToScoreRatio < ranked[1]!.costToScoreRatio);
    assert.ok(ranked[0]!.scorePerDollar > ranked[1]!.scorePerDollar);

    const direct = first.lookupModelCategory(`openrouter:${lean.id}`, "software_engineering");
    assert.equal(direct?.benchmarkScore, ranked[0]?.benchmarkScore);
    const snap = first.snapshot("software_engineering");
    assert.equal(snap.categoryCount, 1);
    assert.equal(snap.categories.software_engineering?.length, 2);
  });

  it("avoids frontier and high-effort overkill on trivial/routine work while escalating on frontier tasks", () => {
    const codexBase: ModelDescriptor = {
      ...makeModel("gpt-5-codex", 0, "codex"),
      supportedReasoningEfforts: ["low", "xhigh"]
    };
    const evidence = makeEvidence([
      makeVariantRow("gpt-5-codex:reasoning-low", "software_engineering", 0.77),
      makeVariantRow("gpt-5-codex:reasoning-xhigh", "software_engineering", 0.94)
    ]);
    const table = BenchmarkScoreTable.forCatalog([codexBase], evidence);

    const routineChoice = table.selectFirstModel({
      requirements: [
        { domain: "software_engineering", weight: 1, rationale: "test", source: "task_type" }
      ],
      requiredPowerFloor: 0.62,
      difficultyTier: "routine",
      executableProviderIds: ["codex"]
    });
    assert.equal(routineChoice.selected?.reasoningEffort, "low");
    const xhighOnRoutine = routineChoice.allCandidates.find(
      (item) => item.reasoningEffort === "xhigh"
    );
    assert.ok((xhighOnRoutine?.overkillPenalty ?? 0) > 0);

    const frontierChoice = table.selectFirstModel({
      requirements: [
        { domain: "software_engineering", weight: 1, rationale: "test", source: "task_type" }
      ],
      requiredPowerFloor: 0.78,
      difficultyTier: "frontier",
      executableProviderIds: ["codex"]
    });
    assert.equal(frontierChoice.selected?.reasoningEffort, "xhigh");
    assert.equal(frontierChoice.selected?.overkillPenalty, 0);
  });

  it("applies a zero cash budget separately from subscription opportunity cost and unknown API prices", () => {
    const subscription = {
      ...makeModel("subscription-route", 3, "antigravity"),
      metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" }
    };
    const unknown = makeModel("api-route", 0);
    const evidence = makeEvidence([subscription, unknown].map(model =>
      makeRow(model.id, "software_engineering", 0.92)
    ));
    const input = {
      requirements: [{ domain: "software_engineering", weight: 1, rationale: "repair", source: "task_type" as const }],
      requiredPowerFloor: 0.5,
      maxBudgetUsd: 0
    };
    const select = (models: ModelDescriptor[]) => BenchmarkScoreTable.forCatalog(models, evidence).selectFirstModel(input);
    const chosen = select([subscription, unknown]);
    assert.deepEqual(chosen.allCandidates.map(candidate => candidate.modelId), [subscription.id]);
    assert.ok(chosen.selected!.effectiveCostUsd > 0, "retain opportunity cost for ranking");
    assert.equal(select([{ ...unknown, metadata: { freeVariant: true } }]).selected?.modelId, unknown.id);
    assert.equal(select([unknown]).selected, undefined, "a catalog refresh can withdraw the free designation");
    assert.equal(select([{ ...subscription, metadata: {} }]).selected, undefined);
  });

  it("automatically synthesizes a complementary Business + Code fusion panel when domain specialists beat single models", () => {
    const codeSpecialist = makeModel("vendor/code-lean", 0.3);
    const bizSpecialist = makeModel("vendor/biz-lean", 0.3);
    const overpricedFrontier = makeModel("vendor/frontier-max", 12.0);
    const evidence = makeEvidence([
      makeRow(codeSpecialist.id, "software_engineering", 0.92),
      makeRow(codeSpecialist.id, "code_editing", 0.92),
      makeRow(codeSpecialist.id, "programming_language:typescript", 0.93),
      makeRow(codeSpecialist.id, "finance", 0.34),
      makeRow(codeSpecialist.id, "spreadsheet_work", 0.35),
      makeRow(bizSpecialist.id, "software_engineering", 0.35),
      makeRow(bizSpecialist.id, "code_editing", 0.34),
      makeRow(bizSpecialist.id, "programming_language:typescript", 0.33),
      makeRow(bizSpecialist.id, "finance", 0.93),
      makeRow(bizSpecialist.id, "spreadsheet_work", 0.92),
      makeRow(overpricedFrontier.id, "software_engineering", 0.89),
      makeRow(overpricedFrontier.id, "code_editing", 0.88),
      makeRow(overpricedFrontier.id, "programming_language:typescript", 0.89),
      makeRow(overpricedFrontier.id, "finance", 0.89),
      makeRow(overpricedFrontier.id, "spreadsheet_work", 0.88)
    ]);

    const optimizer = new RouterOptimizer(
      baseConfig,
      [],
      [codeSpecialist, bizSpecialist, overpricedFrontier],
      evidence
    );

    const multiDomainSpec: TaskSpec = {
      id: "task:combo",
      originalPrompt:
        "Implement the TypeScript margin variance calculator and reconcile the Q3 GAAP revenue schedule spreadsheet.",
      normalizedGoal: "Build code and reconcile finance spreadsheet",
      deliverables: ["code + reconciliation"],
      acceptanceCriteria: [],
      constraints: [],
      excludedScope: [],
      domain: "finance",
      taskType: "code_editing",
      riskLevel: "medium",
      ambiguity: 0.1,
      confidence: 0.9,
      expectedRepositoryScope: "module",
      requiredCapabilities: ["tools", "structured_output"],
      preferredContext: ["minimal"],
      verification: {
        commands: [],
        requireTests: true,
        requireBuild: false,
        requireLint: false,
        expectedExitCode: 0,
        successCriteria: []
      },
      clarifications: [],
      requiresConfirmation: false,
      createdAt: "2026-07-29T00:00:00.000Z"
    };
    const contextPlan: ContextPlan = {
      id: "ctx:combo",
      taskSpecId: multiDomainSpec.id,
      strategies: ["minimal"],
      sources: [],
      tokenBudget: 8_000,
      rationale: "test",
      createdAt: "2026-07-29T00:00:00.000Z"
    };

    const strictPlan = optimizer.createRoutePlan(multiDomainSpec, contextPlan, [], {
      executableProviderIds: ["openrouter"],
      effortClass: "medium",
      difficultyTier: "routine",
      meaningfulness: "high"
    });
    const autoFusionCandidate = strictPlan.candidates?.find(
      (candidate) =>
        candidate.strategy === "fusion_panel" && candidate.id.startsWith("auto-")
    );
    assert.ok(autoFusionCandidate, "expected automatic complementary fusion candidate in route plan");
    assert.ok((autoFusionCandidate.costToScoreRatio ?? 0) > 0);

    const fusionEnabledPlan = optimizer.createRoutePlan(multiDomainSpec, contextPlan, [], {
      executableProviderIds: ["openrouter"],
      effortClass: "medium",
      difficultyTier: "routine",
      meaningfulness: "high",
      allowUnqualifiedFusion: true
    });
    assert.equal(fusionEnabledPlan.strategy, "tool_agent");
    assert.equal(fusionEnabledPlan.modelStrategy, "fusion_panel");
    const memberIds = new Set(fusionEnabledPlan.models.map((item) => item.id));
    assert.ok(memberIds.has(codeSpecialist.id));
    assert.ok(memberIds.has(bizSpecialist.id));
    assert.ok(!memberIds.has(overpricedFrontier.id));
  });

  it("emits valid Antigravity SessionStart JSON from .agents/scripts/session-start.mjs", async (t) => {
    const scriptPath = path.resolve(
      process.cwd(),
      ".agents/scripts/session-start.mjs"
    );
    if (!existsSync(scriptPath)) {
      t.skip("Workspace-local Antigravity SessionStart hook is outside the Open-Core distribution.");
      return;
    }
    const { stdout } = await execFileAsync(process.execPath, [scriptPath], {
      timeout: 5_000
    });
    const parsed = JSON.parse(stdout) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    const text = parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(text, /Orchize active in this workspace/);
    assert.match(text, /deterministic workspace paths/);
    assert.match(text, /score-table/);
  });
});

function makeEvidence(
  observations: CapabilityBenchmarkObservation[]
): CapabilityEvidenceService {
  const store: CapabilityEvidenceStore = {
    async saveCapabilityEvidenceSnapshot() {},
    listCapabilityEvidenceSources: () => [benchmarkSource],
    listCapabilityBenchmarkObservations: () => observations
  };
  return new CapabilityEvidenceService(store);
}

function makeRow(
  modelId: string,
  domain: string,
  normalizedScore: number
): CapabilityBenchmarkObservation {
  return {
    id: `${modelId}:${domain}`,
    sourceId: benchmarkSource.id,
    snapshotId: benchmarkSource.snapshotId,
    benchmarkId: `realm-${domain}`,
    benchmarkName: `Realm ${domain}`,
    benchmarkVersion: "1",
    subjectId: modelId,
    subjectDisplayName: modelId,
    subjectKind: "model",
    modelId,
    modelAliases: [modelId],
    domains: [domain],
    metric: "accuracy",
    score: normalizedScore,
    normalizedScore,
    higherIsBetter: true,
    sampleSize: 500,
    evaluationDate: "2026-07-01",
    retrievedAt: benchmarkSource.retrievedAt,
    resultUrl: benchmarkSource.homepageUrl,
    evidenceTier: "independent_reproducible",
    independentlyVerified: true,
    routingEligible: true,
    methodology: {
      maturity: "state_of_art",
      realmSpecificity: "direct",
      evaluationMethod: "executable_tests",
      contaminationControl: "held_out"
    }
  };
}

function makeVariantRow(
  modelId: string,
  domain: string,
  normalizedScore: number
): CapabilityBenchmarkObservation {
  const base = makeRow(modelId, domain, normalizedScore);
  return {
    ...base,
    subjectKind: "model_variant",
    methodology: {
      maturity: "state_of_art",
      realmSpecificity: "direct",
      evaluationMethod: "executable_tests",
      contaminationControl: "held_out",
      attributionScope: "controlled_harness_transfer"
    }
  };
}

function makeModel(
  id: string,
  inputPrice: number,
  provider = "openrouter"
): ModelDescriptor {
  return {
    id,
    provider,
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: false,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    privacyClass: "confidential",
    pricing: {
      inputPerMillionUsd: inputPrice,
      outputPerMillionUsd: inputPrice * 2
    },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 900,
      p95LatencyMs: 1_800,
      consecutiveFailures: 0,
      checkedAt: "2026-07-29T00:00:00.000Z"
    },
    enabled: true
  };
}

describe("BenchmarkScoreTable Gate C pricing and no-regex discipline", () => {
  it("enforces pricingStatus unknown rejection, partial pricing rejection, freeVariant opt-in, and zero overallPower regex guesses", async () => {
    const [
      { BenchmarkScoreTable },
      { hasKnownPrice },
      { CapabilityEvidenceService }
    ] = await Promise.all([
      import("./benchmark-score-table.js"),
      import("../providers/model-billing.js"),
      import("../capabilities/capability-evidence-service.js")
    ]);
    const now = new Date().toISOString();
    const base = {
      displayName: "Model",
      capabilities: {
        chat: true,
        tools: true,
        reasoning: false,
        vision: false,
        embeddings: false,
        fim: false,
        structuredOutput: true
      },
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      privacyClass: "workspace" as const,
      health: { available: true, successRate: 0.99, p50LatencyMs: 200, p95LatencyMs: 500, consecutiveFailures: 0, checkedAt: now },
      enabled: true
    };
    const unknownFlagged = {
      ...base,
      id: "paid-unknown",
      provider: "openai",
      pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
      metadata: { pricingStatus: "unknown" }
    };
    const partialZero = {
      ...base,
      id: "paid-partial",
      provider: "openai",
      pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 0 }
    };
    const freeVariant = {
      ...base,
      id: "free-variant",
      provider: "openrouter",
      pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
      metadata: { freeVariant: true }
    };
    const hypeUnmeasured = {
      ...base,
      id: "gpt-5.5-opus-frontier",
      provider: "openai",
      pricing: { inputPerMillionUsd: 5, outputPerMillionUsd: 15 }
    };
    const subCodex = {
      ...base,
      id: "gpt-5.3-codex",
      provider: "codex",
      pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 }
    };

    assert.equal(hasKnownPrice(unknownFlagged), false);
    assert.equal(hasKnownPrice(partialZero), false);
    assert.equal(hasKnownPrice(freeVariant), true);
    assert.equal(hasKnownPrice(hypeUnmeasured), true);
    assert.equal(hasKnownPrice(subCodex), true);

    const tableNoEvidence = new BenchmarkScoreTable([unknownFlagged, partialZero, freeVariant, hypeUnmeasured]);
    assert.equal(tableNoEvidence.modelOverallPower("openai:paid-unknown"), undefined);
    assert.equal(tableNoEvidence.modelOverallPower("openai:paid-partial"), undefined);
    assert.equal(tableNoEvidence.modelOverallPower("openrouter:free-variant"), 0);
    assert.equal(tableNoEvidence.modelOverallPower("openai:gpt-5.5-opus-frontier"), 0);

    const source = {
      id: "bst-gatec", name: "BST Gate C", publisher: "Test", description: "Test",
      homepageUrl: "https://example.test", dataUrl: "https://example.test/d", adapter: "static_json" as const,
      evidenceTier: "independent_reproducible" as const, independentlyEvaluated: true, reproducible: true, routeEligible: true,
      license: { id: "MIT", attribution: "Test", redistribution: "facts_with_attribution" as const },
      domains: ["finance" as const], snapshotId: "snap-bst", benchmarkVersion: "2026.11",
      retrievedAt: now, contentSha256: "abc"
    };
    const makeObs = (modelId: string, score: number) => ({
      id: `obs-bst-${modelId}`, sourceId: source.id, snapshotId: source.snapshotId,
      benchmarkId: "bench-bst", benchmarkName: "Bench BST", benchmarkVersion: "2026.11",
      subjectId: modelId, subjectDisplayName: modelId, subjectKind: "model" as const,
      modelId, modelAliases: [modelId], domains: ["finance" as const],
      metric: "accuracy", score: score * 100, normalizedScore: score, higherIsBetter: true,
      evaluationDate: now, retrievedAt: now, resultUrl: "https://example.test/r",
      evidenceTier: "independent_reproducible" as const, independentlyVerified: true, routingEligible: true,
      methodology: {
        maturity: "state_of_art" as const, realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const, taskShape: "static_response" as const,
        contaminationControl: "live" as const, attributionScope: "model_direct" as const
      }
    });
    const evidence = new CapabilityEvidenceService({
      saveCapabilityEvidenceSnapshot: async () => {},
      listCapabilityEvidenceSources: () => [source],
      listCapabilityBenchmarkObservations: () => [makeObs("paid-unknown", 0.99), makeObs("free-variant", 0.85)]
    });
    const tableWithEvidence = new BenchmarkScoreTable([unknownFlagged, partialZero, freeVariant, hypeUnmeasured], evidence);
    const result = tableWithEvidence.selectFirstModel({
      requirements: [{ domain: "finance", weight: 1, rationale: "test", source: "task_type" }],
      requiredPowerFloor: 0.5,
      executableProviderIds: ["openai", "openrouter"]
    });
    assert.equal(result.allCandidates.some(c => c.modelId === "paid-unknown"), false);
    assert.equal(result.allCandidates.some(c => c.modelId === "paid-partial"), false);
    assert.equal(result.allCandidates.some(c => c.modelId === "gpt-5.5-opus-frontier"), false);
    assert.equal(result.selected?.modelId, "free-variant");
  });

  it("recomputes scorePerDollar and invalidates cache as live subscription usage left changes", () => {
    const now = new Date().toISOString();
    const subMeta = (remaining: number, pace: string) => ({
      billingMode: "subscription",
      pricingSemantics: "capacity_opportunity_cost",
      capacityRemainingPercent: remaining,
      fiveHourRemainingPercent: remaining,
      capacityPaceStatus: pace
    });
    const makeSub = (id: string, provider: string, remaining: number, pace: string): ModelDescriptor => ({
      ...makeModel(id, 0.1, provider),
      metadata: subMeta(remaining, pace)
    });
    const evidence = makeEvidence([
      makeRow("codex-main", "software_engineering", 0.90),
      makeRow("agy-main", "software_engineering", 0.88)
    ]);

    const codexPlentiful = makeSub("codex-main", "codex", 0.95, "underusing");
    const agyHealthy = makeSub("agy-main", "antigravity", 0.90, "on_pace");
    const first = BenchmarkScoreTable.forCatalog([codexPlentiful, agyHealthy], evidence);
    const firstEntries = first.lookupCategory("software_engineering");
    const firstCodex = firstEntries.find((e) => e.modelId === "codex-main")!;

    const codexScarce = makeSub("codex-main", "codex", 0.08, "overusing");
    const second = BenchmarkScoreTable.forCatalog([codexScarce, agyHealthy], evidence);
    assert.notEqual(first, second, "live quota drop must invalidate score table cache");
    const secondEntries = second.lookupCategory("software_engineering");
    const secondCodex = secondEntries.find((e) => e.modelId === "codex-main")!;
    const secondAgy = secondEntries.find((e) => e.modelId === "agy-main")!;

    assert.ok(secondCodex.scorePerDollar < firstCodex.scorePerDollar, "scorePerDollar drops as remaining quota decreases");
    assert.ok(secondCodex.costToScoreRatio > firstCodex.costToScoreRatio, "costToScoreRatio increases under scarcity");
    assert.equal(secondEntries[0]?.modelId, "agy-main", "model with more capacity left takes #1 rank on capability-per-dollar");
    assert.ok(secondAgy.scorePerDollar > secondCodex.scorePerDollar);
    void now;
  });
});
