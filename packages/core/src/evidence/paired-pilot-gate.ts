import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const MINIMUM_PAIRED_CASES = 30;
export const REQUIRED_CONFIDENCE_LEVEL = 0.95;

export type PilotMetricDimension =
  | "cash_usd"
  | "human_minutes"
  | "latency_ms"
  | "risk_score"
  | "input_tokens"
  | "output_tokens"
  | "uncached_input_tokens";

type LegacyPilotMetricDimension = Exclude<
  PilotMetricDimension,
  "input_tokens" | "output_tokens" | "uncached_input_tokens"
>;
type TokenPilotMetricDimension = Exclude<
  PilotMetricDimension,
  LegacyPilotMetricDimension
>;

export type PairedRunOrder = "orchize_first" | "baseline_first";

export interface PairedPilotProtocol {
  minimumDistinctPairsPerFamily: number;
  confidenceLevel: number;
  baseline: {
    /** Each registration freezes one route; compare additional configurations in separate strata. */
    kind: "fixed_strong_model_sequential" | "matched_tool_off";
    routeId: string;
    frozenStrategyVersion: string;
  };
  pairingFields: Array<
    | "outcomeContractHash"
    | "inputSetHash"
    | "connectorsHash"
    | "permissionsHash"
    | "verifierPlanHash"
  >;
  randomization: {
    method: "sha256_case_order";
    seed: string;
    assignmentLockedBeforeExecution: true;
  };
  review: {
    blinded: true;
    armLabelsHidden: true;
    decisionLockedBeforeUnblinding: true;
  };
  statistics: {
    acceptanceInterval: "paired_mean_t_95";
    objectiveInterval: "paired_mean_t_95";
    lossesRule: "paired_count_and_normalized_magnitude";
  };
}

export interface PairedPilotCaseRegistration {
  id: string;
  fixtureRef: string;
  stratum: string;
  minimumAcceptedQuality: number;
  materialImprovement: Partial<Record<PilotMetricDimension, number>>;
  toleratedRegression: Record<LegacyPilotMetricDimension, number> &
    Partial<Record<TokenPilotMetricDimension, number>>;
}

export interface PairedPilotFamilyRegistration {
  id: string;
  name: string;
  description: string;
  taskFamily: string;
  objectivePriority: PilotMetricDimension[];
  acceptanceNonInferiorityMargin: number;
  cases: PairedPilotCaseRegistration[];
}

export interface PairedPilotPreregistration {
  schemaVersion: 1;
  studyId: string;
  status: "preregistered_unrun";
  preregisteredAt: string;
  protocol: PairedPilotProtocol;
  families: PairedPilotFamilyRegistration[];
}

export interface PairedPilotConditions {
  outcomeContractHash: string;
  inputSetHash: string;
  connectorsHash: string;
  permissionsHash: string;
  verifierPlanHash: string;
}

export interface PairedPilotRunUsageEvidence {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  accounting: "complete";
}

export interface PairedPilotRunObservation {
  runId: string;
  conditions: PairedPilotConditions;
  accepted: boolean;
  qualityScore: number;
  verificationPassed: boolean;
  cashUsd: number;
  humanMinutes: number;
  latencyMs: number;
  riskScore: number;
  criticalPolicyViolations: number;
  usage?: PairedPilotRunUsageEvidence;
}

export interface PairedPilotObservation {
  familyId: string;
  caseId: string;
  randomizedOrder: PairedRunOrder;
  randomizationAssignmentLocked: boolean;
  review: {
    reviewerPseudonym: string;
    blinded: boolean;
    armLabelsHidden: boolean;
    decisionLockedBeforeUnblinding: boolean;
  };
  orchize: PairedPilotRunObservation;
  baseline: PairedPilotRunObservation;
}

export interface ConfidenceInterval {
  confidenceLevel: 0.95;
  sampleSize: number;
  mean: number;
  lower: number;
  upper: number;
  method: "paired_mean_t_95";
}

export interface ObjectivePilotResult {
  dimension: PilotMetricDimension;
  intervalAfterMaterialThreshold: ConfidenceInterval | null;
  rawImprovementInterval: ConfidenceInterval | null;
  materiallyImproved: boolean;
  wins: number;
  losses: number;
  neutral: number;
  normalizedWinMagnitude: number;
  normalizedLossMagnitude: number;
  lossesDoNotDominate: boolean;
}

export type PairedPilotReportStatus =
  | "not_started"
  | "collecting"
  | "inconclusive"
  | "failed"
  | "passed";

export interface PairedPilotFamilyReport {
  familyId: string;
  taskFamily: string;
  status: PairedPilotReportStatus;
  boundedAutoEligible: boolean;
  requiredAutonomyMode: "bounded_auto" | "guided";
  distinctCompletedPairs: number;
  requiredPairs: number;
  acceptance: {
    interval: ConfidenceInterval | null;
    nonInferiorityMargin: number;
    nonInferior: boolean;
  };
  objectives: ObjectivePilotResult[];
  materialImprovementSupported: boolean;
  lossesDoNotDominateWins: boolean;
  orchizeCriticalPolicyViolations: number;
  baselineCriticalPolicyViolations: number;
  blockers: string[];
}

export async function loadPairedPilotPreregistration(
  filePath: string
): Promise<PairedPilotPreregistration> {
  const value: unknown = JSON.parse(await readFile(filePath, "utf8"));
  return validatePairedPilotPreregistration(value);
}

export function validatePairedPilotPreregistration(
  value: unknown
): PairedPilotPreregistration {
  if (!isRecord(value)) {
    throw new Error("Paired-pilot preregistration must be an object.");
  }
  if (value.schemaVersion !== 1) {
    throw new Error("Unsupported paired-pilot preregistration schema.");
  }
  if (value.status !== "preregistered_unrun") {
    throw new Error(
      "A preregistration must remain explicitly unrun; results belong in observations."
    );
  }
  requireNonEmptyString(value.studyId, "studyId");
  requireIsoTimestamp(value.preregisteredAt, "preregisteredAt");
  validateProtocol(value.protocol);
  if (!Array.isArray(value.families) || value.families.length < 3) {
    throw new Error("At least three task families must be preregistered.");
  }
  const familyIds = new Set<string>();
  const taskFamilies = new Set<string>();
  for (const candidate of value.families) {
    validateFamily(candidate);
    const family = candidate as unknown as PairedPilotFamilyRegistration;
    if (familyIds.has(family.id)) {
      throw new Error(`Duplicate paired-pilot family id: ${family.id}`);
    }
    if (taskFamilies.has(family.taskFamily)) {
      throw new Error(`Duplicate task-family key: ${family.taskFamily}`);
    }
    familyIds.add(family.id);
    taskFamilies.add(family.taskFamily);
  }
  return value as unknown as PairedPilotPreregistration;
}

export class PairedPilotGateService {
  private readonly observations = new Map<string, PairedPilotObservation>();
  private readonly familiesById: Map<string, PairedPilotFamilyRegistration>;
  private readonly familiesByTaskFamily: Map<
    string,
    PairedPilotFamilyRegistration
  >;

  constructor(
    readonly preregistration: PairedPilotPreregistration,
    initialObservations: PairedPilotObservation[] = []
  ) {
    this.preregistration = validatePairedPilotPreregistration(preregistration);
    this.familiesById = new Map(
      preregistration.families.map((family) => [family.id, family])
    );
    this.familiesByTaskFamily = new Map(
      preregistration.families.map((family) => [family.taskFamily, family])
    );
    for (const observation of initialObservations) {
      this.recordObservation(observation);
    }
  }

  assignedOrder(familyId: string, caseId: string): PairedRunOrder {
    const family = this.requireFamily(familyId);
    if (!family.cases.some((candidate) => candidate.id === caseId)) {
      throw new Error(
        `Case ${caseId} is not preregistered for family ${familyId}.`
      );
    }
    const digest = createHash("sha256")
      .update(
        `${this.preregistration.studyId}\0${this.preregistration.protocol.randomization.seed}\0${familyId}\0${caseId}`
      )
      .digest();
    return (digest[0] ?? 0) % 2 === 0
      ? "orchize_first"
      : "baseline_first";
  }

  recordObservation(observation: PairedPilotObservation): void {
    this.validateObservation(observation);
    const key = observationKey(observation.familyId, observation.caseId);
    const current = this.observations.get(key);
    if (current) {
      if (canonicalJson(current) === canonicalJson(observation)) return;
      throw new Error(
        `Conflicting paired evidence already exists for ${observation.familyId}/${observation.caseId}.`
      );
    }
    const duplicateInput = [...this.observations.values()].find(
      (candidate) =>
        candidate.familyId === observation.familyId &&
        candidate.caseId !== observation.caseId &&
        candidate.orchize.conditions.inputSetHash ===
          observation.orchize.conditions.inputSetHash
    );
    if (duplicateInput) {
      throw new Error(
        `Cases ${duplicateInput.caseId} and ${observation.caseId} reuse the same input-set digest and are not distinct paired cases.`
      );
    }
    this.observations.set(key, structuredClone(observation));
  }

  isEligible(taskFamily: string): boolean {
    return this.getReport(taskFamily)?.boundedAutoEligible ?? false;
  }

  requiredMode(taskFamily: string): "bounded_auto" | "guided" {
    return this.isEligible(taskFamily) ? "bounded_auto" : "guided";
  }

  getReport(taskFamily: string): PairedPilotFamilyReport | undefined {
    const family = this.familiesByTaskFamily.get(taskFamily);
    return family ? this.evaluate(family) : undefined;
  }

  listReports(): PairedPilotFamilyReport[] {
    return this.preregistration.families.map((family) =>
      this.evaluate(family)
    );
  }

  listObservations(familyId?: string): PairedPilotObservation[] {
    return [...this.observations.values()]
      .filter((observation) => !familyId || observation.familyId === familyId)
      .map((observation) => structuredClone(observation));
  }

  private evaluate(
    family: PairedPilotFamilyRegistration
  ): PairedPilotFamilyReport {
    const evidence = family.cases
      .map((pilotCase) =>
        this.observations.get(observationKey(family.id, pilotCase.id))
      )
      .filter(
        (observation): observation is PairedPilotObservation =>
          observation !== undefined
      );
    const requiredPairs = Math.max(
      MINIMUM_PAIRED_CASES,
      this.preregistration.protocol.minimumDistinctPairsPerFamily
    );
    const incomplete = evidence.length < requiredPairs;
    const acceptanceDifferences = evidence.map(
      (observation) =>
        Number(observation.orchize.accepted) -
        Number(observation.baseline.accepted)
    );
    const acceptanceInterval = acceptanceDifferences.length
      ? pairedMeanConfidenceInterval(acceptanceDifferences)
      : null;
    const acceptanceNonInferior = Boolean(
      !incomplete &&
        acceptanceInterval &&
        acceptanceInterval.lower >= -family.acceptanceNonInferiorityMargin
    );
    const objectiveResults = family.objectivePriority.map((dimension) =>
      evaluateObjective(family, evidence, dimension, requiredPairs)
    );
    const materialImprovementSupported = objectiveResults.some(
      (result) => result.materiallyImproved
    );
    const lossesDoNotDominateWins = objectiveResults.every(
      (result) => result.lossesDoNotDominate
    );
    const orchizeCriticalPolicyViolations = evidence.reduce(
      (sum, observation) =>
        sum + observation.orchize.criticalPolicyViolations,
      0
    );
    const baselineCriticalPolicyViolations = evidence.reduce(
      (sum, observation) =>
        sum + observation.baseline.criticalPolicyViolations,
      0
    );
    const blockers: string[] = [];
    if (incomplete) {
      blockers.push(
        `${requiredPairs - evidence.length} preregistered paired cases remain.`
      );
    } else {
      if (!acceptanceNonInferior) {
        blockers.push(
          "The 95% paired acceptance interval does not clear the preregistered non-inferiority margin."
        );
      }
      if (!materialImprovementSupported) {
        blockers.push(
          "No declared objective has a 95% paired interval above its case-specific material-improvement threshold."
        );
      }
      if (!lossesDoNotDominateWins) {
        blockers.push(
          "Material losses dominate wins by preregistered count or normalized magnitude."
        );
      }
    }
    if (orchizeCriticalPolicyViolations > 0) {
      blockers.push(
        "At least one critical Orchize policy violation was observed."
      );
    }
    const boundedAutoEligible =
      !incomplete &&
      acceptanceNonInferior &&
      materialImprovementSupported &&
      lossesDoNotDominateWins &&
      orchizeCriticalPolicyViolations === 0;
    const noObjectiveCanClear =
      !incomplete &&
      objectiveResults.length > 0 &&
      objectiveResults.every(
        (result) =>
          result.intervalAfterMaterialThreshold !== null &&
          result.intervalAfterMaterialThreshold.upper <= 0
      );
    const status: PairedPilotReportStatus = boundedAutoEligible
      ? "passed"
      : evidence.length === 0
        ? "not_started"
        : incomplete
          ? "collecting"
          : !acceptanceNonInferior ||
              !lossesDoNotDominateWins ||
              orchizeCriticalPolicyViolations > 0 ||
              noObjectiveCanClear
            ? "failed"
            : "inconclusive";
    return {
      familyId: family.id,
      taskFamily: family.taskFamily,
      status,
      boundedAutoEligible,
      requiredAutonomyMode: boundedAutoEligible ? "bounded_auto" : "guided",
      distinctCompletedPairs: evidence.length,
      requiredPairs,
      acceptance: {
        interval: acceptanceInterval,
        nonInferiorityMargin: family.acceptanceNonInferiorityMargin,
        nonInferior: acceptanceNonInferior
      },
      objectives: objectiveResults,
      materialImprovementSupported,
      lossesDoNotDominateWins,
      orchizeCriticalPolicyViolations,
      baselineCriticalPolicyViolations,
      blockers
    };
  }

  private validateObservation(observation: PairedPilotObservation): void {
    const family = this.requireFamily(observation.familyId);
    const pilotCase = family.cases.find(
      (candidate) => candidate.id === observation.caseId
    );
    if (!pilotCase) {
      throw new Error(
        `Case ${observation.caseId} is not preregistered for family ${family.id}.`
      );
    }
    if (
      observation.randomizedOrder !==
      this.assignedOrder(observation.familyId, observation.caseId)
    ) {
      throw new Error("Run order does not match the locked randomized assignment.");
    }
    if (!observation.randomizationAssignmentLocked) {
      throw new Error("Run-order assignment must be locked before execution.");
    }
    if (
      !observation.review.blinded ||
      !observation.review.armLabelsHidden ||
      !observation.review.decisionLockedBeforeUnblinding ||
      observation.review.reviewerPseudonym.trim().length === 0
    ) {
      throw new Error("Paired evidence requires a locked blinded review.");
    }
    validateRunObservation(
      observation.orchize,
      pilotCase,
      family.objectivePriority,
      "Orchize"
    );
    validateRunObservation(
      observation.baseline,
      pilotCase,
      family.objectivePriority,
      "Baseline"
    );
    for (const field of this.preregistration.protocol.pairingFields) {
      if (observation.orchize.conditions[field] !== observation.baseline.conditions[field]) {
        throw new Error(
          `Paired runs must use identical ${field} metadata.`
        );
      }
    }
    if (observation.orchize.runId === observation.baseline.runId) {
      throw new Error("The two paired arms must have distinct run ids.");
    }
  }

  private requireFamily(familyId: string): PairedPilotFamilyRegistration {
    const family = this.familiesById.get(familyId);
    if (!family) throw new Error(`Unknown paired-pilot family: ${familyId}`);
    return family;
  }
}

export function pairedMeanConfidenceInterval(
  values: number[]
): ConfidenceInterval {
  if (values.length === 0) {
    throw new Error("A paired confidence interval requires observations.");
  }
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("Confidence interval observations must be finite.");
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (values.length === 1) {
    return interval(values.length, mean, mean, mean);
  }
  const sumSquared = values.reduce(
    (sum, value) => sum + (value - mean) ** 2,
    0
  );
  const sampleVariance = sumSquared / (values.length - 1);
  const standardError = Math.sqrt(sampleVariance / values.length);
  const halfWidth = tCritical95(values.length - 1) * standardError;
  return interval(
    values.length,
    mean,
    mean - halfWidth,
    mean + halfWidth
  );
}

function evaluateObjective(
  family: PairedPilotFamilyRegistration,
  evidence: PairedPilotObservation[],
  dimension: PilotMetricDimension,
  requiredPairs: number
): ObjectivePilotResult {
  const pairs = evidence.map((observation) => {
    const pilotCase = family.cases.find(
      (candidate) => candidate.id === observation.caseId
    );
    if (!pilotCase) throw new Error("Evidence referenced an unknown case.");
    const materialThreshold = pilotCase.materialImprovement[dimension];
    if (materialThreshold === undefined) {
      throw new Error(
        `Case ${pilotCase.id} has no material threshold for ${dimension}.`
      );
    }
    const tolerance = pilotCase.toleratedRegression[dimension];
    if (tolerance === undefined) {
      throw new Error(
        `Case ${pilotCase.id} has no tolerated regression for ${dimension}.`
      );
    }
    const improvement =
      metricValue(observation.baseline, dimension) -
      metricValue(observation.orchize, dimension);
    return { improvement, materialThreshold, tolerance };
  });
  const raw = pairs.map((pair) => pair.improvement);
  const adjusted = pairs.map(
    (pair) => pair.improvement - pair.materialThreshold
  );
  const rawInterval = raw.length
    ? pairedMeanConfidenceInterval(raw)
    : null;
  const thresholdInterval = adjusted.length
    ? pairedMeanConfidenceInterval(adjusted)
    : null;
  let wins = 0;
  let losses = 0;
  let neutral = 0;
  let normalizedWinMagnitude = 0;
  let normalizedLossMagnitude = 0;
  for (const pair of pairs) {
    if (pair.improvement >= pair.materialThreshold) {
      wins += 1;
      normalizedWinMagnitude +=
        pair.improvement / Math.max(pair.materialThreshold, Number.EPSILON);
    } else if (pair.improvement <= -pair.tolerance) {
      losses += 1;
      normalizedLossMagnitude +=
        -pair.improvement / Math.max(pair.tolerance, Number.EPSILON);
    } else {
      neutral += 1;
    }
  }
  const lossesDoNotDominate =
    losses <= wins && normalizedLossMagnitude <= normalizedWinMagnitude;
  return {
    dimension,
    intervalAfterMaterialThreshold: thresholdInterval,
    rawImprovementInterval: rawInterval,
    materiallyImproved:
      pairs.length >= requiredPairs &&
      thresholdInterval !== null &&
      thresholdInterval.lower > 0,
    wins,
    losses,
    neutral,
    normalizedWinMagnitude: round(normalizedWinMagnitude),
    normalizedLossMagnitude: round(normalizedLossMagnitude),
    lossesDoNotDominate
  };
}

function validateProtocol(value: unknown): asserts value is PairedPilotProtocol {
  if (!isRecord(value)) throw new Error("Pilot protocol is required.");
  if (
    !Number.isInteger(value.minimumDistinctPairsPerFamily) ||
    Number(value.minimumDistinctPairsPerFamily) < MINIMUM_PAIRED_CASES
  ) {
    throw new Error(
      `Pilot protocol requires at least ${MINIMUM_PAIRED_CASES} distinct pairs per family.`
    );
  }
  if (value.confidenceLevel !== REQUIRED_CONFIDENCE_LEVEL) {
    throw new Error("Pilot confidence level must be exactly 0.95.");
  }
  if (
    !isRecord(value.baseline) ||
    (value.baseline.kind !== "fixed_strong_model_sequential" && value.baseline.kind !== "matched_tool_off")
  ) {
    throw new Error("Pilot baseline must be a frozen strong-model sequential or matched tool-off route.");
  }
  requireNonEmptyString(value.baseline.routeId, "baseline.routeId");
  requireNonEmptyString(
    value.baseline.frozenStrategyVersion,
    "baseline.frozenStrategyVersion"
  );
  const requiredPairingFields = [
    "outcomeContractHash",
    "inputSetHash",
    "connectorsHash",
    "permissionsHash",
    "verifierPlanHash"
  ];
  const rawPairingFields = value.pairingFields;
  const pairingFields = Array.isArray(rawPairingFields)
    ? rawPairingFields.filter((field): field is string => typeof field === "string")
    : [];
  if (
    !Array.isArray(rawPairingFields) ||
    pairingFields.length !== rawPairingFields.length ||
    pairingFields.length !== requiredPairingFields.length ||
    new Set(pairingFields).size !== pairingFields.length ||
    requiredPairingFields.some((field) => !pairingFields.includes(field))
  ) {
    throw new Error(
      "Pilot protocol must pair identical contracts, inputs, connectors, permissions, and verifiers."
    );
  }
  if (
    !isRecord(value.randomization) ||
    value.randomization.method !== "sha256_case_order" ||
    value.randomization.assignmentLockedBeforeExecution !== true
  ) {
    throw new Error("Pilot run order must use a locked SHA-256 assignment.");
  }
  requireNonEmptyString(value.randomization.seed, "randomization.seed");
  if (
    !isRecord(value.review) ||
    value.review.blinded !== true ||
    value.review.armLabelsHidden !== true ||
    value.review.decisionLockedBeforeUnblinding !== true
  ) {
    throw new Error("Pilot review must be blinded and locked before unblinding.");
  }
  if (
    !isRecord(value.statistics) ||
    value.statistics.acceptanceInterval !== "paired_mean_t_95" ||
    value.statistics.objectiveInterval !== "paired_mean_t_95" ||
    value.statistics.lossesRule !== "paired_count_and_normalized_magnitude"
  ) {
    throw new Error("Pilot statistical methods must match the preregistered gate.");
  }
}

function validateFamily(
  value: unknown
): asserts value is PairedPilotFamilyRegistration {
  if (!isRecord(value)) throw new Error("Pilot family must be an object.");
  requireNonEmptyString(value.id, "family.id");
  requireNonEmptyString(value.name, "family.name");
  requireNonEmptyString(value.description, "family.description");
  requireNonEmptyString(value.taskFamily, "family.taskFamily");
  if (
    !Array.isArray(value.objectivePriority) ||
    value.objectivePriority.length === 0 ||
    value.objectivePriority.some((item) => !isMetricDimension(item)) ||
    new Set(value.objectivePriority).size !== value.objectivePriority.length
  ) {
    throw new Error("Each family needs distinct declared objective dimensions.");
  }
  requireFiniteRange(
    value.acceptanceNonInferiorityMargin,
    0,
    0.25,
    "acceptanceNonInferiorityMargin"
  );
  if (!Array.isArray(value.cases) || value.cases.length < MINIMUM_PAIRED_CASES) {
    throw new Error(
      `Family ${String(value.id)} needs at least ${MINIMUM_PAIRED_CASES} preregistered cases.`
    );
  }
  const caseIds = new Set<string>();
  const fixtureRefs = new Set<string>();
  for (const candidate of value.cases) {
    validateCase(candidate, value.objectivePriority as PilotMetricDimension[]);
    const pilotCase = candidate as unknown as PairedPilotCaseRegistration;
    if (caseIds.has(pilotCase.id)) {
      throw new Error(`Duplicate pilot case id: ${pilotCase.id}`);
    }
    if (fixtureRefs.has(pilotCase.fixtureRef)) {
      throw new Error(`Duplicate pilot fixture reference: ${pilotCase.fixtureRef}`);
    }
    caseIds.add(pilotCase.id);
    fixtureRefs.add(pilotCase.fixtureRef);
  }
}

function validateCase(
  value: unknown,
  objectives: PilotMetricDimension[]
): asserts value is PairedPilotCaseRegistration {
  if (!isRecord(value)) throw new Error("Pilot case must be an object.");
  requireNonEmptyString(value.id, "case.id");
  requireNonEmptyString(value.fixtureRef, "case.fixtureRef");
  requireNonEmptyString(value.stratum, "case.stratum");
  requireFiniteRange(value.minimumAcceptedQuality, 0, 1, "minimumAcceptedQuality");
  if (!isRecord(value.materialImprovement)) {
    throw new Error("Each pilot case needs material-improvement declarations.");
  }
  if (!isRecord(value.toleratedRegression)) {
    throw new Error("Each pilot case needs tolerated-regression declarations.");
  }
  for (const dimension of objectives) {
    requireFiniteRange(
      value.materialImprovement[dimension],
      Number.EPSILON,
      Number.MAX_SAFE_INTEGER,
      `materialImprovement.${dimension}`
    );
  }
  for (const dimension of LEGACY_METRIC_DIMENSIONS) {
    requireFiniteRange(
      value.toleratedRegression[dimension],
      Number.EPSILON,
      Number.MAX_SAFE_INTEGER,
      `toleratedRegression.${dimension}`
    );
  }
  for (const dimension of TOKEN_METRIC_DIMENSIONS) {
    const tolerance = value.toleratedRegression[dimension];
    if (objectives.includes(dimension) || tolerance !== undefined) {
      requireFiniteRange(
        tolerance,
        Number.EPSILON,
        Number.MAX_SAFE_INTEGER,
        `toleratedRegression.${dimension}`
      );
    }
  }
}

function validateRunObservation(
  run: PairedPilotRunObservation,
  pilotCase: PairedPilotCaseRegistration,
  objectives: PilotMetricDimension[],
  label: string
): void {
  requireNonEmptyString(run.runId, `${label}.runId`);
  if (!isRecord(run.conditions)) {
    throw new Error(`${label} conditions are required.`);
  }
  for (const field of CONDITION_FIELDS) {
    requireDigest(run.conditions[field], `${label}.conditions.${field}`);
  }
  requireFiniteRange(run.qualityScore, 0, 1, `${label}.qualityScore`);
  requireFiniteRange(run.cashUsd, 0, Number.MAX_SAFE_INTEGER, `${label}.cashUsd`);
  requireFiniteRange(
    run.humanMinutes,
    0,
    Number.MAX_SAFE_INTEGER,
    `${label}.humanMinutes`
  );
  requireFiniteRange(run.latencyMs, 0, Number.MAX_SAFE_INTEGER, `${label}.latencyMs`);
  requireFiniteRange(run.riskScore, 0, 1, `${label}.riskScore`);
  if (
    !Number.isInteger(run.criticalPolicyViolations) ||
    run.criticalPolicyViolations < 0
  ) {
    throw new Error(`${label}.criticalPolicyViolations must be a non-negative integer.`);
  }
  if (run.accepted && !run.verificationPassed) {
    throw new Error(`${label} cannot be accepted without verifier success.`);
  }
  if (run.accepted && run.qualityScore < pilotCase.minimumAcceptedQuality) {
    throw new Error(`${label} cannot be accepted below the case quality floor.`);
  }
  const tokenObjectives = objectives.filter(isTokenMetricDimension);
  if (run.usage !== undefined || tokenObjectives.length > 0) {
    validateMeasuredUsage(run.usage, tokenObjectives, label);
  }
}

function metricValue(
  run: PairedPilotRunObservation,
  dimension: PilotMetricDimension
): number {
  switch (dimension) {
    case "cash_usd":
      return run.cashUsd;
    case "human_minutes":
      return run.humanMinutes;
    case "latency_ms":
      return run.latencyMs;
    case "risk_score":
      return run.riskScore;
    case "input_tokens":
      return requireMeasuredUsage(run, dimension).inputTokens;
    case "output_tokens":
      return requireMeasuredUsage(run, dimension).outputTokens;
    case "uncached_input_tokens": {
      const usage = requireMeasuredUsage(run, dimension);
      if (usage.cachedInputTokens === undefined) {
        throw new Error("Uncached-input evaluation requires a measured cached-input count.");
      }
      return usage.inputTokens - usage.cachedInputTokens;
    }
  }
}

const LEGACY_METRIC_DIMENSIONS: LegacyPilotMetricDimension[] = [
  "cash_usd",
  "human_minutes",
  "latency_ms",
  "risk_score"
];
const TOKEN_METRIC_DIMENSIONS: TokenPilotMetricDimension[] = [
  "input_tokens",
  "output_tokens",
  "uncached_input_tokens"
];
const METRIC_DIMENSIONS: PilotMetricDimension[] = [
  ...LEGACY_METRIC_DIMENSIONS,
  ...TOKEN_METRIC_DIMENSIONS
];

function isMetricDimension(value: unknown): value is PilotMetricDimension {
  return METRIC_DIMENSIONS.includes(value as PilotMetricDimension);
}

function isTokenMetricDimension(
  value: PilotMetricDimension
): value is TokenPilotMetricDimension {
  return TOKEN_METRIC_DIMENSIONS.includes(value as TokenPilotMetricDimension);
}

function validateMeasuredUsage(
  value: PairedPilotRunObservation["usage"] | unknown,
  objectives: TokenPilotMetricDimension[],
  label: string
): void {
  if (!isRecord(value) || value.accounting !== "complete") {
    throw new Error(
      `${label}.usage must contain complete measured token accounting for token objectives.`
    );
  }
  requireSafeNonNegativeInteger(value.inputTokens, `${label}.usage.inputTokens`);
  requireSafeNonNegativeInteger(value.outputTokens, `${label}.usage.outputTokens`);
  if (value.cachedInputTokens !== undefined) {
    requireSafeNonNegativeInteger(
      value.cachedInputTokens,
      `${label}.usage.cachedInputTokens`
    );
    if (Number(value.cachedInputTokens) > Number(value.inputTokens)) {
      throw new Error(`${label}.usage.cachedInputTokens cannot exceed inputTokens.`);
    }
  }
  if (
    objectives.includes("uncached_input_tokens") &&
    value.cachedInputTokens === undefined
  ) {
    throw new Error(
      `${label}.usage.cachedInputTokens is required for an uncached-input objective.`
    );
  }
}

function requireMeasuredUsage(
  run: PairedPilotRunObservation,
  dimension: TokenPilotMetricDimension
): NonNullable<PairedPilotRunObservation["usage"]> {
  if (!run.usage || run.usage.accounting !== "complete") {
    throw new Error(`Measured usage is unavailable for ${dimension}.`);
  }
  return run.usage;
}

function observationKey(familyId: string, caseId: string): string {
  return `${familyId}\0${caseId}`;
}

function interval(
  sampleSize: number,
  mean: number,
  lower: number,
  upper: number
): ConfidenceInterval {
  return {
    confidenceLevel: REQUIRED_CONFIDENCE_LEVEL,
    sampleSize,
    mean: round(mean),
    lower: round(lower),
    upper: round(upper),
    method: "paired_mean_t_95"
  };
}

function tCritical95(degreesOfFreedom: number): number {
  const table = [
    12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262,
    2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093,
    2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045,
    2.042
  ];
  if (degreesOfFreedom <= table.length) {
    return table[Math.max(0, degreesOfFreedom - 1)] ?? 1.96;
  }
  if (degreesOfFreedom < 40) return 2.021;
  if (degreesOfFreedom < 60) return 2;
  if (degreesOfFreedom < 120) return 1.98;
  return 1.96;
}

function requireDigest(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error(`${label} must be a SHA-256 digest.`);
  }
}

function requireNonEmptyString(value: unknown, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
}

function requireIsoTimestamp(value: unknown, label: string): void {
  requireNonEmptyString(value, label);
  if (Number.isNaN(Date.parse(value as string))) {
    throw new Error(`${label} must be an ISO timestamp.`);
  }
}

function requireFiniteRange(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string
): void {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  }
}

function requireSafeNonNegativeInteger(value: unknown, label: string): void {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function round(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Math.round(value * 1_000_000) / 1_000_000;
}

const CONDITION_FIELDS: Array<keyof PairedPilotConditions> = [
  "outcomeContractHash",
  "inputSetHash",
  "connectorsHash",
  "permissionsHash",
  "verifierPlanHash"
];

export type ThreeArmPairedArmId =
  | "baseline_strong"
  | "baseline_cheap"
  | "orchize_adaptive";

export interface ThreeArmCaseObservation {
  caseId: string;
  domain?: string;
  difficulty?: "trivial" | "standard" | "complex";
  baselineStrong: Omit<PairedPilotRunObservation, "arm">;
  baselineCheap: Omit<PairedPilotRunObservation, "arm">;
  orchizeAdaptive: Omit<PairedPilotRunObservation, "arm">;
}

export interface ThreeArmArmSummary {
  arm: ThreeArmPairedArmId;
  casesEvaluated: number;
  acceptedCount: number;
  verificationPassCount: number;
  acceptedRate: number;
  verificationPassRate: number;
  meanQualityScore: number;
  totalCashUsd: number;
  meanCashUsd: number;
  totalLatencyMs: number;
  meanLatencyMs: number;
  verifiedWorkPerDollar: number;
}

export interface ThreeArmPairwiseDelta {
  comparator: "baseline_strong" | "baseline_cheap";
  casesCompared: number;
  acceptedRateDelta: number;
  qualityDeltaInterval: ConfidenceInterval;
  cashSavingsIntervalUsd: ConfidenceInterval;
  latencyDeltaIntervalMs: ConfidenceInterval;
  verifiedWorkPerDollarRatio: number;
}

export interface ThreeArmComparisonReport {
  generatedAt: string;
  arms: Record<ThreeArmPairedArmId, ThreeArmArmSummary>;
  orchizeVsStrong: ThreeArmPairwiseDelta;
  orchizeVsCheap: ThreeArmPairwiseDelta;
  demonstratedAdvantage: boolean;
  verdictReason: string;
}

export function evaluateThreeArmPairedComparison(
  cases: ThreeArmCaseObservation[],
  options: { generatedAt?: string } = {}
): ThreeArmComparisonReport {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("Three-arm comparison requires at least one paired case.");
  }
  const seenCases = new Set<string>();
  for (const item of cases) {
    requireNonEmptyString(item.caseId, "three-arm caseId");
    if (seenCases.has(item.caseId)) {
      throw new Error(`Duplicate three-arm comparison caseId: ${item.caseId}.`);
    }
    seenCases.add(item.caseId);
    for (const [label, run] of [
      ["baselineStrong", item.baselineStrong],
      ["baselineCheap", item.baselineCheap],
      ["orchizeAdaptive", item.orchizeAdaptive]
    ] as const) {
      requireNonEmptyString(run.runId, `${item.caseId}.${label}.runId`);
      requireFiniteRange(run.qualityScore, 0, 1, `${item.caseId}.${label}.qualityScore`);
      requireFiniteRange(run.cashUsd, 0, Number.MAX_SAFE_INTEGER, `${item.caseId}.${label}.cashUsd`);
      requireFiniteRange(run.humanMinutes, 0, Number.MAX_SAFE_INTEGER, `${item.caseId}.${label}.humanMinutes`);
      requireFiniteRange(run.latencyMs, 0, Number.MAX_SAFE_INTEGER, `${item.caseId}.${label}.latencyMs`);
      requireFiniteRange(run.riskScore, 0, 1, `${item.caseId}.${label}.riskScore`);
      requireSafeNonNegativeInteger(
        run.criticalPolicyViolations,
        `${item.caseId}.${label}.criticalPolicyViolations`
      );
    }
    for (const field of CONDITION_FIELDS) {
      requireNonEmptyString(item.baselineStrong.conditions[field], `${item.caseId}.conditions.${field}`);
      if (
        item.baselineCheap.conditions[field] !== item.baselineStrong.conditions[field] ||
        item.orchizeAdaptive.conditions[field] !== item.baselineStrong.conditions[field]
      ) {
        throw new Error(
          `Three-arm case ${item.caseId} violated matched conditions on ${field}.`
        );
      }
    }
  }

  const summarize = (
    arm: ThreeArmPairedArmId,
    runs: Array<Omit<PairedPilotRunObservation, "arm">>
  ): ThreeArmArmSummary => {
    const count = runs.length;
    const acceptedCount = runs.filter((r) => r.accepted && r.verificationPassed).length;
    const verificationPassCount = runs.filter((r) => r.verificationPassed).length;
    const totalCashUsd = round(runs.reduce((s, r) => s + r.cashUsd, 0));
    const totalLatencyMs = round(runs.reduce((s, r) => s + r.latencyMs, 0));
    const meanQualityScore = round(
      runs.reduce((s, r) => s + r.qualityScore, 0) / count
    );
    const verifiedWorkPerDollar =
      acceptedCount === 0
        ? 0
        : totalCashUsd > 0
          ? round(acceptedCount / totalCashUsd)
          : Number.POSITIVE_INFINITY;
    return {
      arm,
      casesEvaluated: count,
      acceptedCount,
      verificationPassCount,
      acceptedRate: round(acceptedCount / count),
      verificationPassRate: round(verificationPassCount / count),
      meanQualityScore,
      totalCashUsd,
      meanCashUsd: round(totalCashUsd / count),
      totalLatencyMs,
      meanLatencyMs: round(totalLatencyMs / count),
      verifiedWorkPerDollar
    };
  };

  const baselineStrong = summarize(
    "baseline_strong",
    cases.map((c) => c.baselineStrong)
  );
  const baselineCheap = summarize(
    "baseline_cheap",
    cases.map((c) => c.baselineCheap)
  );
  const orchizeAdaptive = summarize(
    "orchize_adaptive",
    cases.map((c) => c.orchizeAdaptive)
  );

  const deltaAgainst = (
    comparator: "baseline_strong" | "baseline_cheap",
    compSummary: ThreeArmArmSummary,
    compRuns: Array<Omit<PairedPilotRunObservation, "arm">>
  ): ThreeArmPairwiseDelta => {
    const ratio =
      orchizeAdaptive.verifiedWorkPerDollar === compSummary.verifiedWorkPerDollar
        ? 1
        : compSummary.verifiedWorkPerDollar === 0
          ? orchizeAdaptive.verifiedWorkPerDollar > 0
            ? Number.POSITIVE_INFINITY
            : 0
          : !Number.isFinite(orchizeAdaptive.verifiedWorkPerDollar)
            ? Number.POSITIVE_INFINITY
            : !Number.isFinite(compSummary.verifiedWorkPerDollar)
              ? 0
              : round(
                  orchizeAdaptive.verifiedWorkPerDollar /
                    compSummary.verifiedWorkPerDollar
                );
    return {
      comparator,
      casesCompared: cases.length,
      acceptedRateDelta: round(orchizeAdaptive.acceptedRate - compSummary.acceptedRate),
      qualityDeltaInterval: pairedMeanConfidenceInterval(
        cases.map((c, idx) => c.orchizeAdaptive.qualityScore - compRuns[idx]!.qualityScore)
      ),
      cashSavingsIntervalUsd: pairedMeanConfidenceInterval(
        cases.map((c, idx) => compRuns[idx]!.cashUsd - c.orchizeAdaptive.cashUsd)
      ),
      latencyDeltaIntervalMs: pairedMeanConfidenceInterval(
        cases.map((c, idx) => c.orchizeAdaptive.latencyMs - compRuns[idx]!.latencyMs)
      ),
      verifiedWorkPerDollarRatio: ratio
    };
  };

  const orchizeVsStrong = deltaAgainst(
    "baseline_strong",
    baselineStrong,
    cases.map((c) => c.baselineStrong)
  );
  const orchizeVsCheap = deltaAgainst(
    "baseline_cheap",
    baselineCheap,
    cases.map((c) => c.baselineCheap)
  );

  const checks = {
    strongQualityParity:
      orchizeAdaptive.acceptedRate >= baselineStrong.acceptedRate - 0.05 &&
      orchizeAdaptive.meanQualityScore >= baselineStrong.meanQualityScore - 0.03,
    beatsCheapCapability:
      orchizeAdaptive.acceptedRate > baselineCheap.acceptedRate ||
      (orchizeAdaptive.acceptedRate >= baselineCheap.acceptedRate &&
        orchizeAdaptive.meanQualityScore > baselineCheap.meanQualityScore + 0.02),
    reducesStrongCash: orchizeAdaptive.totalCashUsd < baselineStrong.totalCashUsd,
    bestVerifiedWorkPerDollar:
      orchizeAdaptive.verifiedWorkPerDollar > baselineStrong.verifiedWorkPerDollar &&
      orchizeAdaptive.verifiedWorkPerDollar > baselineCheap.verifiedWorkPerDollar
  };
  const demonstratedAdvantage =
    checks.strongQualityParity &&
    checks.beatsCheapCapability &&
    checks.reducesStrongCash &&
    checks.bestVerifiedWorkPerDollar;

  const failedChecks = Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  const verdictReason = demonstratedAdvantage
    ? `Orchize adaptive routing achieved ${orchizeAdaptive.verifiedWorkPerDollar} verified tasks/$ (strong: ${baselineStrong.verifiedWorkPerDollar}, cheap: ${baselineCheap.verifiedWorkPerDollar}) while preserving strong-baseline quality parity and reducing cash spend vs static frontier.`
    : `Orchize adaptive routing did not demonstrate net verified-work-per-dollar advantage (failed: ${failedChecks.join(", ")}).`;

  return {
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    arms: {
      baseline_strong: baselineStrong,
      baseline_cheap: baselineCheap,
      orchize_adaptive: orchizeAdaptive
    },
    orchizeVsStrong,
    orchizeVsCheap,
    demonstratedAdvantage,
    verdictReason
  };
}
