import { createHash } from "node:crypto";
import type {
  CapabilityDomainId,
  CapabilityRequirement,
  FusionPanelMemberEvidence,
  FusionPanelProposal,
  ModelCapabilityAssessment,
  ModelDescriptor,
  TaskDifficultyTier,
  TaskType
} from "@orchize/contracts";
import {
  computeOverkillPenalty,
  reasoningEffortComputeWeight,
  rightSizedEffectivePower
} from "../routing/benchmark-score-table.js";

interface CapabilityAssessmentProvider {
  assessModel(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment | undefined;
}

interface MemberAssessment {
  model: ModelDescriptor;
  domainScores: Map<CapabilityDomainId, number>;
  aggregateLowerBound: number;
  coverage: number;
  sourceIds: string[];
  benchmarkIds: string[];
}

interface PairCandidate {
  left: MemberAssessment;
  right: MemberAssessment;
  judge: MemberAssessment;
  synthesis: MemberAssessment;
  expectedLowerBound: number;
  expectedCoverage: number;
  complementarityGain: number;
  estimatedCostUsd: number;
  utility: number;
  leftLeadingDomains: CapabilityDomainId[];
  rightLeadingDomains: CapabilityDomainId[];
}

export function proposeComplementaryFusionPanel(input: {
  taskType: TaskType;
  requirements: CapabilityRequirement[];
  models: ModelDescriptor[];
  evidence?: CapabilityAssessmentProvider;
  maxPanelBudgetUsd: number;
  maxTaskBudgetUsd: number;
  requiredPowerFloor?: number;
  difficultyTier?: TaskDifficultyTier;
  now?: string;
}): FusionPanelProposal | undefined {
  if (
    !input.evidence ||
    input.requirements.length < 2 ||
    input.models.length < 2 ||
    input.maxPanelBudgetUsd <= 0
  ) {
    return undefined;
  }
  const requirements = mergeRequirements(input.requirements);
  const totalWeight = requirements.reduce(
    (sum, requirement) => sum + positiveWeight(requirement.weight),
    0
  );
  if (totalWeight <= 0) return undefined;

  const allAssessed = input.models
    .map((model) =>
      assessMember(model, requirements, totalWeight, input.evidence!)
    )
    .filter(
      (member): member is MemberAssessment =>
        Boolean(member && member.coverage > 0)
    );
  const members = shortlistFusionMembers(allAssessed, requirements);
  if (members.length < 2) return undefined;

  const pairs: PairCandidate[] = [];
  for (let leftIndex = 0; leftIndex < members.length; leftIndex += 1) {
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < members.length;
      rightIndex += 1
    ) {
      const candidate = assessPair(
        members[leftIndex]!,
        members[rightIndex]!,
        requirements,
        totalWeight,
        input.maxPanelBudgetUsd,
        input.requiredPowerFloor,
        input.difficultyTier
      );
      if (candidate) pairs.push(candidate);
    }
  }
  const winner = pairs.sort(
    (left, right) =>
      right.utility - left.utility ||
      right.expectedLowerBound - left.expectedLowerBound ||
      left.estimatedCostUsd - right.estimatedCostUsd
  )[0];
  if (!winner) return undefined;

  const now = input.now ?? new Date().toISOString();
  const memberRefs = [winner.left, winner.right]
    .map((member) => modelReference(member.model))
    .sort();
  const capabilityDomains = requirements.map(
    (requirement) => requirement.domain
  );
  const signature = [
    input.taskType,
    ...capabilityDomains,
    ...memberRefs,
    modelReference(winner.judge.model),
    modelReference(winner.synthesis.model)
  ].join("|");
  const id = `auto-${input.taskType}-${createHash("sha256")
    .update(signature)
    .digest("hex")
    .slice(0, 12)}`;
  const panelBudget = Math.min(
    input.maxTaskBudgetUsd,
    Math.max(0.01, winner.estimatedCostUsd * 1.3)
  );
  const rationale =
    `${winner.left.model.displayName} and ${winner.right.model.displayName} ` +
    `lead different measured realms (${winner.leftLeadingDomains.join(", ")} versus ` +
    `${winner.rightLeadingDomains.join(", ")}). Their conservative union is ` +
    `${percent(winner.expectedLowerBound)} across ${percent(
      winner.expectedCoverage
    )} of required capability weight, with an estimated full panel cost of ` +
    `$${winner.estimatedCostUsd.toFixed(4)}. This is an experiment, not a trusted route, until paired functional cases qualify it.`;
  const panel = {
    id,
    name: `Auto complementary · ${winner.left.model.displayName} + ${winner.right.model.displayName}`,
    models: memberRefs,
    judgeModel: modelReference(winner.judge.model),
    synthesisModel: modelReference(winner.synthesis.model),
    maxBudgetUsd: round(panelBudget, 4),
    confidenceTarget: 0.88,
    allowedTaskTypes: [input.taskType],
    enabled: false,
    origin: "generated_benchmark" as const,
    capabilityDomains,
    rationale,
    generatedAt: now
  };
  return {
    panel,
    taskType: input.taskType,
    capabilityRequirements: requirements,
    complementarityScore: round(winner.complementarityGain, 4),
    expectedCapabilityLowerBound: round(winner.expectedLowerBound, 4),
    expectedCoverage: round(winner.expectedCoverage, 4),
    estimatedPanelCostUsd: round(winner.estimatedCostUsd, 6),
    memberEvidence: [
      memberEvidence(winner.left, winner.leftLeadingDomains),
      memberEvidence(winner.right, winner.rightLeadingDomains)
    ],
    sourceIds: unique([
      ...winner.left.sourceIds,
      ...winner.right.sourceIds
    ]),
    benchmarkIds: unique([
      ...winner.left.benchmarkIds,
      ...winner.right.benchmarkIds
    ]),
    rationale,
    createdAt: now
  };
}

function assessMember(
  model: ModelDescriptor,
  requirements: CapabilityRequirement[],
  totalWeight: number,
  evidence: CapabilityAssessmentProvider
): MemberAssessment | undefined {
  const domainScores = new Map<CapabilityDomainId, number>();
  const sourceIds: string[] = [];
  const benchmarkIds: string[] = [];
  let weightedScore = 0;
  let coveredWeight = 0;
  for (const requirement of requirements) {
    const assessment = evidence.assessModel(model, [requirement]);
    if (
      !assessment ||
      assessment.evidenceCount <= 0 ||
      assessment.coverage <= 0
    ) {
      continue;
    }
    const score = clamp01(assessment.lowerBound);
    domainScores.set(requirement.domain, score);
    const weight = positiveWeight(requirement.weight);
    weightedScore += score * weight;
    coveredWeight += weight;
    sourceIds.push(...assessment.sourceIds);
    benchmarkIds.push(...assessment.benchmarkIds);
  }
  if (!domainScores.size) return undefined;
  return {
    model,
    domainScores,
    aggregateLowerBound: weightedScore / totalWeight,
    coverage: coveredWeight / totalWeight,
    sourceIds: unique(sourceIds),
    benchmarkIds: unique(benchmarkIds)
  };
}

function shortlistFusionMembers(
  assessed: MemberAssessment[],
  requirements: CapabilityRequirement[]
): MemberAssessment[] {
  if (assessed.length <= 20) {
    return [...assessed].sort(
      (left, right) =>
        right.aggregateLowerBound - left.aggregateLowerBound ||
        right.coverage - left.coverage ||
        weightedPriceIndex(left.model) - weightedPriceIndex(right.model)
    );
  }
  const selected = new Map<string, MemberAssessment>();
  const add = (items: MemberAssessment[]) => {
    for (const item of items) selected.set(modelReference(item.model), item);
  };
  add(
    [...assessed]
      .sort(
        (left, right) =>
          right.aggregateLowerBound - left.aggregateLowerBound ||
          weightedPriceIndex(left.model) - weightedPriceIndex(right.model)
      )
      .slice(0, 8)
  );
  add(
    [...assessed]
      .sort(
        (left, right) =>
          right.aggregateLowerBound /
            Math.max(estimateRepresentativeCallCost(right.model), 0.0005) -
            left.aggregateLowerBound /
              Math.max(estimateRepresentativeCallCost(left.model), 0.0005) ||
          right.aggregateLowerBound - left.aggregateLowerBound
      )
      .slice(0, 8)
  );
  for (const requirement of requirements) {
    add(
      assessed
        .filter((member) => member.domainScores.has(requirement.domain))
        .sort((left, right) => {
          const leftScore = left.domainScores.get(requirement.domain) ?? 0;
          const rightScore = right.domainScores.get(requirement.domain) ?? 0;
          const leftRatio =
            Math.max(estimateRepresentativeCallCost(left.model), 0.0005) /
            Math.max(leftScore, 0.01);
          const rightRatio =
            Math.max(estimateRepresentativeCallCost(right.model), 0.0005) /
            Math.max(rightScore, 0.01);
          return leftRatio - rightRatio || rightScore - leftScore;
        })
        .slice(0, 4)
    );
  }
  return [...selected.values()];
}

function assessPair(
  left: MemberAssessment,
  right: MemberAssessment,
  requirements: CapabilityRequirement[],
  totalWeight: number,
  maxPanelBudgetUsd: number,
  requiredPowerFloor?: number,
  difficultyTier?: TaskDifficultyTier
): PairCandidate | undefined {
  let unionScore = 0;
  let unionCoveredWeight = 0;
  let leftLeadingWeight = 0;
  let rightLeadingWeight = 0;
  const leftLeadingDomains: CapabilityDomainId[] = [];
  const rightLeadingDomains: CapabilityDomainId[] = [];
  for (const requirement of requirements) {
    const weight = positiveWeight(requirement.weight);
    const leftScore = left.domainScores.get(requirement.domain);
    const rightScore = right.domainScores.get(requirement.domain);
    if (leftScore === undefined && rightScore === undefined) continue;
    unionCoveredWeight += weight;
    unionScore += Math.max(leftScore ?? 0, rightScore ?? 0) * weight;
    if ((leftScore ?? 0) - (rightScore ?? 0) >= 0.015) {
      leftLeadingWeight += weight;
      leftLeadingDomains.push(requirement.domain);
    } else if ((rightScore ?? 0) - (leftScore ?? 0) >= 0.015) {
      rightLeadingWeight += weight;
      rightLeadingDomains.push(requirement.domain);
    }
  }
  const expectedLowerBound = unionScore / totalWeight;
  const expectedCoverage = unionCoveredWeight / totalWeight;
  const bestSingle = Math.max(
    left.aggregateLowerBound,
    right.aggregateLowerBound
  );
  const complementarityGain = expectedLowerBound - bestSingle;
  if (
    expectedCoverage < 0.5 ||
    complementarityGain < 0.005 ||
    leftLeadingWeight < totalWeight * 0.1 ||
    rightLeadingWeight < totalWeight * 0.1
  ) {
    return undefined;
  }

  const members = [left, right];
  const bestMemberScore = Math.max(
    left.aggregateLowerBound,
    right.aggregateLowerBound
  );
  const synthesisFloor =
    requiredPowerFloor !== undefined
      ? Math.min(bestMemberScore, requiredPowerFloor * 0.9)
      : bestMemberScore;
  const synthesis =
    requiredPowerFloor !== undefined &&
    (difficultyTier === "trivial" || difficultyTier === "routine")
      ? [...members]
          .filter((member) => member.aggregateLowerBound >= synthesisFloor)
          .sort(
            (first, second) =>
              weightedPriceIndex(first.model) -
                weightedPriceIndex(second.model) ||
              second.aggregateLowerBound - first.aggregateLowerBound
          )[0] ??
        [...members].sort(
          (first, second) =>
            second.aggregateLowerBound - first.aggregateLowerBound
        )[0]!
      : [...members].sort(
          (first, second) =>
            second.aggregateLowerBound - first.aggregateLowerBound ||
            weightedPriceIndex(first.model) - weightedPriceIndex(second.model)
        )[0]!;
  const judge =
    [...members]
      .filter(
        (member) =>
          member.model.capabilities.structuredOutput &&
          member.aggregateLowerBound >= bestMemberScore * 0.82
      )
      .sort(
        (first, second) =>
          weightedPriceIndex(first.model) -
            weightedPriceIndex(second.model) ||
          second.aggregateLowerBound - first.aggregateLowerBound
      )[0] ?? synthesis;
  const estimatedCostUsd =
    estimateRepresentativeCallCost(left.model) +
    estimateRepresentativeCallCost(right.model) +
    estimateRepresentativeCallCost(judge.model) +
    estimateRepresentativeCallCost(synthesis.model);
  if (
    estimatedCostUsd <= 0 ||
    estimatedCostUsd * 1.25 > maxPanelBudgetUsd
  ) {
    return undefined;
  }
  const providerDiversity =
    left.model.provider === right.model.provider ? 0 : 0.02;
  const effectiveBound =
    requiredPowerFloor !== undefined && difficultyTier
      ? rightSizedEffectivePower(
          expectedLowerBound,
          requiredPowerFloor,
          difficultyTier
        )
      : expectedLowerBound;
  const overkillPenalty =
    requiredPowerFloor !== undefined && difficultyTier
      ? (computeOverkillPenalty({
          qualityLowerBound: left.aggregateLowerBound,
          requiredPowerFloor,
          difficultyTier,
          reasoningEffort: left.model.executionSettings?.reasoningEffort
        }) +
          computeOverkillPenalty({
            qualityLowerBound: right.aggregateLowerBound,
            requiredPowerFloor,
            difficultyTier,
            reasoningEffort: right.model.executionSettings?.reasoningEffort
          })) /
        2
      : 0;
  const effortMultiplier =
    requiredPowerFloor !== undefined
      ? (reasoningEffortComputeWeight(
          left.model.executionSettings?.reasoningEffort
        ) +
          reasoningEffortComputeWeight(
            right.model.executionSettings?.reasoningEffort
          )) /
        2
      : 1;
  const utility =
    ((effectiveBound +
      complementarityGain * 2 +
      providerDiversity) *
      expectedCoverage) /
    (Math.max(estimatedCostUsd, 0.002) *
      (1 + overkillPenalty) *
      effortMultiplier);
  return {
    left,
    right,
    judge,
    synthesis,
    expectedLowerBound,
    expectedCoverage,
    complementarityGain,
    estimatedCostUsd,
    utility,
    leftLeadingDomains,
    rightLeadingDomains
  };
}

function memberEvidence(
  member: MemberAssessment,
  strongestDomains: CapabilityDomainId[]
): FusionPanelMemberEvidence {
  return {
    model: member.model.id,
    provider: member.model.provider,
    aggregateLowerBound: round(member.aggregateLowerBound, 4),
    coverage: round(member.coverage, 4),
    strongestDomains,
    weightedPriceIndex: round(weightedPriceIndex(member.model), 4)
  };
}

function mergeRequirements(
  requirements: CapabilityRequirement[]
): CapabilityRequirement[] {
  const merged = new Map<CapabilityDomainId, CapabilityRequirement>();
  for (const requirement of requirements) {
    const current = merged.get(requirement.domain);
    if (!current || requirement.weight > current.weight) {
      merged.set(requirement.domain, requirement);
    }
  }
  return [...merged.values()].sort(
    (left, right) =>
      right.weight - left.weight ||
      left.domain.localeCompare(right.domain)
  );
}

function estimateRepresentativeCallCost(model: ModelDescriptor): number {
  return (
    (12_000 / 1_000_000) * model.pricing.inputPerMillionUsd +
    (2_000 / 1_000_000) * model.pricing.outputPerMillionUsd
  );
}

function weightedPriceIndex(model: ModelDescriptor): number {
  return (
    model.pricing.inputPerMillionUsd +
    model.pricing.outputPerMillionUsd * 4
  );
}

function modelReference(model: ModelDescriptor): string {
  return `${model.provider}:${model.id}`;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort((left, right) =>
    left.localeCompare(right)
  );
}

function positiveWeight(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percent(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}
