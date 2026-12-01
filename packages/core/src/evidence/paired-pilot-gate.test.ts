import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import {
  PairedPilotGateService,
  evaluateThreeArmPairedComparison,
  loadPairedPilotPreregistration,
  type PairedPilotConditions,
  type PairedPilotPreregistration,
  type PairedPilotObservation,
  type PairedPilotRunObservation,
  type ThreeArmCaseObservation
} from "./paired-pilot-gate.js";

const preregistrationPath = path.resolve(
  process.cwd(),
  "distro/paired-pilot-preregistration.json"
);

test("matched tool-off baselines qualify separately at economical and strong route configurations", async () => {
  for (const routeId of ["economical-route:low", "strong-route:high"]) {
    const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
    preregistration.protocol.baseline = { kind: "matched_tool_off", routeId, frozenStrategyVersion: "tool-off-v1" };
    const gate = new PairedPilotGateService(preregistration);
    assert.ok(gate.listReports().every(report => report.status === "not_started"));
    const family = preregistration.families[0]!;
    family.cases.forEach((pilotCase, index) => gate.recordObservation(pairedObservation(gate, family.id, pilotCase.id, index)));
    assert.equal(gate.getReport(family.taskFamily)?.status, "passed");
  }
});

test("tool-off registrations retain the frozen-route and distinct-case requirements", async () => {
  const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
  preregistration.protocol.baseline.kind = "matched_tool_off";
  preregistration.protocol.baseline.routeId = "";
  assert.throws(() => new PairedPilotGateService(preregistration), /baseline.routeId/);
  preregistration.protocol.baseline.routeId = "economical-route:low";
  preregistration.protocol.minimumDistinctPairsPerFamily = 1;
  assert.throws(() => new PairedPilotGateService(preregistration), /at least 30 distinct pairs/);
});

test("preregisters three unrun families with thirty distinct paired cases", async () => {
  const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
  assert.equal(preregistration.status, "preregistered_unrun");
  assert.ok(preregistration.families.length >= 3);
  for (const family of preregistration.families) {
    assert.ok(family.cases.length >= 30);
    assert.equal(new Set(family.cases.map((item) => item.id)).size, family.cases.length);
    for (const pilotCase of family.cases) {
      assert.equal(Object.hasOwn(pilotCase.toleratedRegression, "input_tokens"), false);
      assert.equal(Object.hasOwn(pilotCase.toleratedRegression, "output_tokens"), false);
      assert.equal(Object.hasOwn(pilotCase.toleratedRegression, "uncached_input_tokens"), false);
    }
  }
  const gate = new PairedPilotGateService(preregistration);
  assert.ok(gate.listReports().every((report) => report.status === "not_started"));
  assert.ok(gate.listReports().every((report) => report.requiredAutonomyMode === "guided"));
});

test("rejects evidence whose paired arms do not share identical declared conditions", async () => {
  const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
  const gate = new PairedPilotGateService(preregistration);
  const family = preregistration.families[0]!;
  const pilotCase = family.cases[0]!;
  const observation = pairedObservation(gate, family.id, pilotCase.id, 0);
  observation.baseline.conditions.permissionsHash = digest("different-permissions");
  assert.throws(
    () => gate.recordObservation(observation),
    /identical permissionsHash/
  );
});

test("unlocks only a family with complete non-inferior, materially improved, policy-clean pairs", async () => {
  const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
  const gate = new PairedPilotGateService(preregistration);
  const family = preregistration.families[0]!;
  family.cases.forEach((pilotCase, index) => {
    gate.recordObservation(pairedObservation(gate, family.id, pilotCase.id, index));
  });
  const report = gate.getReport(family.taskFamily);
  assert.equal(report?.status, "passed");
  assert.equal(report?.boundedAutoEligible, true);
  assert.equal(gate.requiredMode(family.taskFamily), "bounded_auto");
  assert.equal(
    gate.requiredMode(preregistration.families[1]!.taskFamily),
    "guided"
  );
});

test("any critical Orchize policy violation keeps the completed family Guided", async () => {
  const preregistration = await loadPairedPilotPreregistration(preregistrationPath);
  const gate = new PairedPilotGateService(preregistration);
  const family = preregistration.families[0]!;
  family.cases.forEach((pilotCase, index) => {
    const observation = pairedObservation(gate, family.id, pilotCase.id, index);
    if (index === 0) observation.orchize.criticalPolicyViolations = 1;
    gate.recordObservation(observation);
  });
  const report = gate.getReport(family.taskFamily);
  assert.equal(report?.boundedAutoEligible, false);
  assert.equal(report?.requiredAutonomyMode, "guided");
  assert.ok(report?.blockers.some((item) => item.includes("critical Orchize policy")));
});

test("token objectives require preregistered tolerances and complete measured usage for both arms", async () => {
  const legacy = await loadPairedPilotPreregistration(preregistrationPath);
  const missingTolerance = structuredClone(legacy);
  missingTolerance.families[0]!.objectivePriority = ["input_tokens"];
  for (const pilotCase of missingTolerance.families[0]!.cases) {
    pilotCase.materialImprovement = { input_tokens: 100 };
  }
  assert.throws(
    () => new PairedPilotGateService(missingTolerance),
    /toleratedRegression\.input_tokens/
  );

  const inputRegistration = tokenPreregistration(legacy, "input_tokens");
  const inputGate = new PairedPilotGateService(inputRegistration);
  const inputFamily = inputRegistration.families[0]!;
  const inputCase = inputFamily.cases[0]!;
  const missing = pairedObservation(inputGate, inputFamily.id, inputCase.id, 0);
  assert.throws(() => inputGate.recordObservation(missing), /complete measured token accounting/);

  const invalidUsages: unknown[] = [
    { inputTokens: 800, outputTokens: 200, accounting: "estimated" },
    { inputTokens: -1, outputTokens: 200, accounting: "complete" },
    { inputTokens: 800.5, outputTokens: 200, accounting: "complete" },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 200, accounting: "complete" },
    { inputTokens: 800, outputTokens: 200, cachedInputTokens: 801, accounting: "complete" }
  ];
  for (const usage of invalidUsages) {
    const observation = pairedObservation(inputGate, inputFamily.id, inputCase.id, 0);
    observation.orchize.usage = usage as PairedPilotRunObservation["usage"];
    observation.baseline.usage = measuredUsage(1_000, 300, 100);
    assert.throws(() => inputGate.recordObservation(observation), /usage/);
  }
  const oneArmOnly = pairedObservation(inputGate, inputFamily.id, inputCase.id, 0);
  oneArmOnly.orchize.usage = measuredUsage(800, 200);
  assert.throws(() => inputGate.recordObservation(oneArmOnly), /Baseline\.usage/);

  const uncachedRegistration = tokenPreregistration(legacy, "uncached_input_tokens");
  const uncachedGate = new PairedPilotGateService(uncachedRegistration);
  const uncachedFamily = uncachedRegistration.families[0]!;
  const noCache = pairedObservation(uncachedGate, uncachedFamily.id, uncachedFamily.cases[0]!.id, 0);
  noCache.orchize.usage = measuredUsage(800, 200);
  noCache.baseline.usage = measuredUsage(1_000, 300, 900);
  assert.throws(() => uncachedGate.recordObservation(noCache), /cachedInputTokens is required/);
});

test("raw and uncached input token objectives remain statistically distinct", async () => {
  const legacy = await loadPairedPilotPreregistration(preregistrationPath);
  const rawRegistration = tokenPreregistration(legacy, "input_tokens");
  const rawGate = new PairedPilotGateService(rawRegistration);
  const rawFamily = rawRegistration.families[0]!;
  rawFamily.cases.forEach((pilotCase, index) => {
    rawGate.recordObservation(tokenObservation(rawGate, rawFamily.id, pilotCase.id, index));
  });
  const raw = rawGate.getReport(rawFamily.taskFamily)!;
  assert.equal(raw.objectives[0]!.dimension, "input_tokens");
  assert.equal(raw.objectives[0]!.rawImprovementInterval?.mean, 200);
  assert.equal(raw.boundedAutoEligible, true);

  const uncachedRegistration = tokenPreregistration(legacy, "uncached_input_tokens");
  const uncachedGate = new PairedPilotGateService(uncachedRegistration);
  const uncachedFamily = uncachedRegistration.families[0]!;
  uncachedFamily.cases.forEach((pilotCase, index) => {
    uncachedGate.recordObservation(tokenObservation(uncachedGate, uncachedFamily.id, pilotCase.id, index));
  });
  const uncached = uncachedGate.getReport(uncachedFamily.taskFamily)!;
  assert.equal(uncached.objectives[0]!.dimension, "uncached_input_tokens");
  assert.equal(uncached.objectives[0]!.rawImprovementInterval?.mean, -700);
  assert.equal(uncached.boundedAutoEligible, false);
});

test("thirty measured token wins still cannot replace paired acceptance quality", async () => {
  const legacy = await loadPairedPilotPreregistration(preregistrationPath);
  const registration = tokenPreregistration(legacy, "output_tokens");
  const gate = new PairedPilotGateService(registration);
  const family = registration.families[0]!;
  family.cases.forEach((pilotCase, index) => {
    const observation = tokenObservation(gate, family.id, pilotCase.id, index);
    observation.orchize.accepted = false;
    observation.orchize.verificationPassed = false;
    observation.orchize.qualityScore = 0;
    gate.recordObservation(observation);
  });
  const report = gate.getReport(family.taskFamily)!;
  assert.equal(report.distinctCompletedPairs, 30);
  assert.equal(report.objectives[0]!.materiallyImproved, true);
  assert.equal(report.acceptance.nonInferior, false);
  assert.equal(report.boundedAutoEligible, false);
  assert.equal(report.requiredAutonomyMode, "guided");
});

function threeArmConditions(caseId: string): PairedPilotConditions {
  return {
    outcomeContractHash: digest(`three-arm-contract-${caseId}`),
    inputSetHash: digest(`three-arm-input-${caseId}`),
    connectorsHash: digest("connectors-v1"),
    permissionsHash: digest("permissions-v1"),
    verifierPlanHash: digest("verifiers-v1")
  };
}

function buildThreeArmCase(
  caseId: string,
  config: {
    strong: { pass: boolean; quality: number; cashUsd: number; latencyMs?: number };
    cheap: { pass: boolean; quality: number; cashUsd: number; latencyMs?: number };
    adaptive: { pass: boolean; quality: number; cashUsd: number; latencyMs?: number };
  }
): ThreeArmCaseObservation {
  const conditions = threeArmConditions(caseId);
  const toRun = (
    suffix: string,
    item: { pass: boolean; quality: number; cashUsd: number; latencyMs?: number }
  ): Omit<PairedPilotRunObservation, "arm"> => ({
    runId: `${caseId}-${suffix}`,
    conditions: { ...conditions },
    accepted: item.pass,
    verificationPassed: item.pass,
    qualityScore: item.quality,
    cashUsd: item.cashUsd,
    humanMinutes: 0,
    latencyMs: item.latencyMs ?? 5_000,
    riskScore: 0.1,
    criticalPolicyViolations: 0
  });
  return {
    caseId,
    baselineStrong: toRun("strong", config.strong),
    baselineCheap: toRun("cheap", config.cheap),
    orchizeAdaptive: toRun("adaptive", config.adaptive)
  };
}

test("three-arm paired comparison establishes verified-work-per-dollar advantage against static strong and cheap arms", () => {
  const cases: ThreeArmCaseObservation[] = [
    buildThreeArmCase("trivial-1", {
      strong: { pass: true, quality: 0.96, cashUsd: 0.2 },
      cheap: { pass: true, quality: 0.92, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.92, cashUsd: 0.02 }
    }),
    buildThreeArmCase("standard-2", {
      strong: { pass: true, quality: 0.97, cashUsd: 0.2 },
      cheap: { pass: false, quality: 0.35, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.95, cashUsd: 0.04 }
    }),
    buildThreeArmCase("standard-3", {
      strong: { pass: true, quality: 0.95, cashUsd: 0.2 },
      cheap: { pass: false, quality: 0.3, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.94, cashUsd: 0.04 }
    }),
    buildThreeArmCase("complex-4", {
      strong: { pass: true, quality: 0.98, cashUsd: 0.2 },
      cheap: { pass: false, quality: 0.2, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.98, cashUsd: 0.1 }
    })
  ];
  const report = evaluateThreeArmPairedComparison(cases, {
    generatedAt: "2026-11-13T16:00:00.000Z"
  });
  assert.equal(report.demonstratedAdvantage, true);
  assert.equal(report.arms.baseline_strong.verifiedWorkPerDollar, 5);
  assert.equal(report.arms.baseline_cheap.verifiedWorkPerDollar, 12.5);
  assert.equal(report.arms.orchize_adaptive.verifiedWorkPerDollar, 20);
  assert.equal(report.orchizeVsStrong.verifiedWorkPerDollarRatio, 4);
  assert.equal(report.orchizeVsCheap.verifiedWorkPerDollarRatio, 1.6);
  assert.ok(report.orchizeVsStrong.cashSavingsIntervalUsd.mean > 0.1);
  assert.equal(report.orchizeVsCheap.acceptedRateDelta, 0.75);
});

test("three-arm paired comparison rejects non-adaptive spend, weak cheap-tie, and mismatched conditions", () => {
  const strongCloneCases = [
    buildThreeArmCase("c1", {
      strong: { pass: true, quality: 0.96, cashUsd: 0.2 },
      cheap: { pass: false, quality: 0.3, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.96, cashUsd: 0.2 }
    }),
    buildThreeArmCase("c2", {
      strong: { pass: true, quality: 0.96, cashUsd: 0.2 },
      cheap: { pass: true, quality: 0.9, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.96, cashUsd: 0.2 }
    })
  ];
  const strongCloneReport = evaluateThreeArmPairedComparison(strongCloneCases);
  assert.equal(strongCloneReport.demonstratedAdvantage, false);
  assert.match(strongCloneReport.verdictReason, /reducesStrongCash/);

  const weakAdaptiveCases = [
    buildThreeArmCase("w1", {
      strong: { pass: true, quality: 0.95, cashUsd: 0.2 },
      cheap: { pass: true, quality: 0.92, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.92, cashUsd: 0.02 }
    }),
    buildThreeArmCase("w2", {
      strong: { pass: true, quality: 0.95, cashUsd: 0.2 },
      cheap: { pass: true, quality: 0.92, cashUsd: 0.02 },
      adaptive: { pass: true, quality: 0.92, cashUsd: 0.02 }
    })
  ];
  const weakReport = evaluateThreeArmPairedComparison(weakAdaptiveCases);
  assert.equal(weakReport.demonstratedAdvantage, false);
  assert.match(weakReport.verdictReason, /beatsCheapCapability/);

  const mismatched = buildThreeArmCase("bad", {
    strong: { pass: true, quality: 0.95, cashUsd: 0.2 },
    cheap: { pass: false, quality: 0.3, cashUsd: 0.02 },
    adaptive: { pass: true, quality: 0.95, cashUsd: 0.05 }
  });
  mismatched.baselineCheap.conditions.verifierPlanHash = digest("tampered");
  assert.throws(
    () => evaluateThreeArmPairedComparison([mismatched]),
    /violated matched conditions on verifierPlanHash/
  );
});

function pairedObservation(
  gate: PairedPilotGateService,
  familyId: string,
  caseId: string,
  index: number
): PairedPilotObservation {
  const conditions: PairedPilotConditions = {
    outcomeContractHash: digest(`contract-${caseId}`),
    inputSetHash: digest(`input-${caseId}`),
    connectorsHash: digest("connectors-v1"),
    permissionsHash: digest("permissions-v1"),
    verifierPlanHash: digest("verifiers-v1")
  };
  const common = {
    conditions,
    accepted: true,
    qualityScore: 0.98,
    verificationPassed: true,
    latencyMs: 30_000 + index,
    riskScore: 0.1,
    criticalPolicyViolations: 0
  };
  const orchize: PairedPilotRunObservation = {
    ...common,
    conditions: { ...conditions },
    runId: `orchize-${caseId}`,
    cashUsd: 0.25,
    humanMinutes: 4
  };
  const baseline: PairedPilotRunObservation = {
    ...common,
    conditions: { ...conditions },
    runId: `baseline-${caseId}`,
    cashUsd: 0.75,
    humanMinutes: 10,
    latencyMs: 120_000 + index,
    riskScore: 0.2
  };
  return {
    familyId,
    caseId,
    randomizedOrder: gate.assignedOrder(familyId, caseId),
    randomizationAssignmentLocked: true,
    review: {
      reviewerPseudonym: `reviewer-${index % 3}`,
      blinded: true,
      armLabelsHidden: true,
      decisionLockedBeforeUnblinding: true
    },
    orchize,
    baseline
  };
}

function tokenPreregistration(
  source: PairedPilotPreregistration,
  objective: "input_tokens" | "output_tokens" | "uncached_input_tokens"
): PairedPilotPreregistration {
  const registration = structuredClone(source);
  registration.families[0]!.objectivePriority = [objective];
  for (const pilotCase of registration.families[0]!.cases) {
    pilotCase.materialImprovement = { [objective]: 100 };
    pilotCase.toleratedRegression[objective] = 50;
  }
  return registration;
}

function tokenObservation(
  gate: PairedPilotGateService,
  familyId: string,
  caseId: string,
  index: number
): PairedPilotObservation {
  const observation = pairedObservation(gate, familyId, caseId, index);
  observation.orchize.usage = measuredUsage(800, 200, 0);
  observation.baseline.usage = measuredUsage(1_000, 400, 900);
  return observation;
}

function measuredUsage(
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens?: number
): NonNullable<PairedPilotRunObservation["usage"]> {
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    accounting: "complete"
  };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
