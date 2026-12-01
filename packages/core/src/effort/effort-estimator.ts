import { randomUUID } from "node:crypto";
import type {
  EffortClass,
  EffortEstimate,
  MeaningfulnessClass,
  RiskLevel,
  TaskDifficultyTier,
  TaskSpec,
  TaskType,
  WorkspaceEnvironmentSignals,
  WorkspaceRecord
} from "@orchize/contracts";

interface TaskWeights {
  outputMultiplier: number;
  turns: number;
  toolCalls: number;
  wallTimeMs: number;
  verification: EffortEstimate["verificationBurden"];
}

const TASK_WEIGHTS: Record<TaskType, TaskWeights> = {
  code_editing: {
    outputMultiplier: 1.2,
    turns: 4,
    toolCalls: 6,
    wallTimeMs: 8 * 60_000,
    verification: "testable"
  },
  bug_fixing: {
    outputMultiplier: 1.3,
    turns: 5,
    toolCalls: 8,
    wallTimeMs: 10 * 60_000,
    verification: "testable"
  },
  test_repair: {
    outputMultiplier: 1.2,
    turns: 5,
    toolCalls: 8,
    wallTimeMs: 10 * 60_000,
    verification: "testable"
  },
  repo_qa: {
    outputMultiplier: 0.8,
    turns: 3,
    toolCalls: 4,
    wallTimeMs: 5 * 60_000,
    verification: "light"
  },
  long_context_synthesis: {
    outputMultiplier: 1.6,
    turns: 5,
    toolCalls: 4,
    wallTimeMs: 9 * 60_000,
    verification: "manual_review"
  },
  refactoring: {
    outputMultiplier: 1.5,
    turns: 6,
    toolCalls: 10,
    wallTimeMs: 14 * 60_000,
    verification: "testable"
  },
  extraction_classification: {
    outputMultiplier: 0.25,
    turns: 1,
    toolCalls: 0,
    wallTimeMs: 45_000,
    verification: "none"
  },
  planning: {
    outputMultiplier: 0.9,
    turns: 2,
    toolCalls: 1,
    wallTimeMs: 2 * 60_000,
    verification: "light"
  },
  review_judging: {
    outputMultiplier: 0.9,
    turns: 3,
    toolCalls: 2,
    wallTimeMs: 4 * 60_000,
    verification: "manual_review"
  },
  business_analysis: {
    outputMultiplier: 1,
    turns: 3,
    toolCalls: 2,
    wallTimeMs: 4 * 60_000,
    verification: "light"
  },
  financial_analysis: {
    outputMultiplier: 1.1,
    turns: 4,
    toolCalls: 3,
    wallTimeMs: 6 * 60_000,
    verification: "manual_review"
  },
  research_synthesis: {
    outputMultiplier: 1.4,
    turns: 4,
    toolCalls: 3,
    wallTimeMs: 7 * 60_000,
    verification: "manual_review"
  },
  document_work: {
    outputMultiplier: 1.1,
    turns: 3,
    toolCalls: 2,
    wallTimeMs: 5 * 60_000,
    verification: "light"
  },
  spreadsheet_analysis: {
    outputMultiplier: 1,
    turns: 4,
    toolCalls: 4,
    wallTimeMs: 7 * 60_000,
    verification: "manual_review"
  },
  completion: {
    outputMultiplier: 0.2,
    turns: 1,
    toolCalls: 0,
    wallTimeMs: 5_000,
    verification: "none"
  }
};

export function workspaceEnvironmentSignals(
  workspace?: Pick<
    WorkspaceRecord,
    "fileCount" | "languages" | "manifests" | "git" | "scanLimitReached"
  >
): WorkspaceEnvironmentSignals | undefined {
  if (!workspace) return undefined;
  return {
    fileCount: Math.max(0, Math.trunc(workspace.fileCount)),
    languageCount: workspace.languages.length,
    manifestCount: workspace.manifests.length,
    gitDirty: workspace.git?.dirty,
    scanLimitReached: workspace.scanLimitReached
  };
}

export class EffortEstimator {
  estimate(
    prompt: string,
    taskSpec: TaskSpec,
    environment?: WorkspaceEnvironmentSignals
  ): EffortEstimate {
    const inputTokens = estimateTokens(prompt);
    const weights = TASK_WEIGHTS[taskSpec.taskType];
    const complexityBoost = keywordBoost(prompt);
    const riskBoost = riskWeight(taskSpec.riskLevel);
    const ambiguityBoost = taskSpec.ambiguity > 0.55 ? 0.6 : 0;
    const scopeBoost =
      taskSpec.expectedRepositoryScope === "repository"
        ? 1.2
        : taskSpec.expectedRepositoryScope === "module"
          ? 0.8
          : taskSpec.expectedRepositoryScope === "file"
            ? 0.35
            : 0;
    const probe = environment?.targetProbe;
    const boundedFileDiscount =
      taskSpec.expectedRepositoryScope === "file" &&
      taskSpec.riskLevel !== "high" &&
      taskSpec.riskLevel !== "critical" &&
      (taskSpec.ambiguity <= 0.2 ||
        probe?.estimatedBlastRadius === "one_liner" ||
        probe?.estimatedBlastRadius === "single_file") &&
      !/\b(entire|whole|repo(?:sitory)?-wide|production|migration)\b/i.test(
        prompt
      )
        ? 2.25
        : 0;
    const envDelta = environmentAdjustment(taskSpec, prompt, environment);
    const score = Math.max(
      0,
      inputTokens / 700 +
        weights.turns / 2 +
        weights.toolCalls / 6 +
        complexityBoost +
        riskBoost +
        ambiguityBoost +
        scopeBoost -
        boundedFileDiscount +
        envDelta
    );
    const effortClass = classifyEffort(score);
    const meaningfulness = classifyMeaningfulness(
      effortClass,
      taskSpec.riskLevel,
      taskSpec.taskType,
      prompt
    );
    const difficultyScore = round4(clamp(score / 9.5, 0.05, 0.99));
    const difficultyTier = classifyDifficultyTier(
      effortClass,
      taskSpec.riskLevel,
      difficultyScore
    );
    const requiredPowerFloor = round4(
      computeRequiredPowerFloor(
        taskSpec.riskLevel,
        effortClass,
        meaningfulness,
        difficultyScore
      )
    );
    const expectedOutputTokens = Math.max(
      32,
      Math.round(inputTokens * weights.outputMultiplier + 180 * score)
    );
    const probeFileTouchFloor = probe
      ? probe.estimatedBlastRadius === "one_liner"
        ? 1
        : probe.estimatedBlastRadius === "cross_module_refactor"
          ? probe.resolvedFiles.length + probe.affectedTestFiles.length + 2
          : probe.resolvedFiles.length
      : 0;
    const expectedTurns =
      probe?.estimatedBlastRadius === "one_liner"
        ? Math.max(1, Math.round(weights.turns / 2))
        : Math.max(1, Math.round(weights.turns + score / 3));
    const expectedToolCalls =
      probe?.estimatedBlastRadius === "one_liner"
        ? 2
        : Math.max(
            probeFileTouchFloor,
            Math.round(
              weights.toolCalls + complexityBoost + Math.max(0, envDelta * 0.5)
            )
          );
    const subscriptionCapacityRecommended =
      meaningfulness !== "low" && effortClass !== "trivial";
    const promptOptimizationRecommended =
      effortClass === "medium" ||
      effortClass === "large" ||
      effortClass === "saga" ||
      meaningfulness === "critical";
    return {
      id: randomUUID(),
      taskSpecId: taskSpec.id,
      originalPrompt: prompt,
      taskType: taskSpec.taskType,
      domain: taskSpec.domain,
      riskLevel: taskSpec.riskLevel,
      effortClass,
      meaningfulness,
      difficultyTier,
      difficultyScore,
      requiredPowerFloor,
      ...(environment ? { environmentSignals: { ...environment } } : {}),
      expectedInputTokens: inputTokens,
      expectedOutputTokens,
      expectedTurns,
      expectedToolCalls,
      expectedHumanApprovals: expectedApprovals(taskSpec.riskLevel, weights),
      expectedWallTimeMs: Math.round(weights.wallTimeMs * (1 + score / 10)),
      verificationBurden: verificationBurden(taskSpec.riskLevel, weights),
      promptOptimizationRecommended,
      subscriptionCapacityRecommended,
      apiOnlyRecommended:
        !subscriptionCapacityRecommended && taskSpec.taskType !== "completion",
      confidence: clamp(0.88 - taskSpec.ambiguity * 0.35, 0.45, 0.92),
      rationale: rationale(
        effortClass,
        meaningfulness,
        taskSpec.taskType,
        subscriptionCapacityRecommended,
        promptOptimizationRecommended,
        difficultyTier,
        requiredPowerFloor,
        environment
      ),
      createdAt: new Date().toISOString()
    };
  }
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function keywordBoost(prompt: string): number {
  const text = prompt.toLowerCase();
  let boost = 0;
  for (const pattern of [
    /\bbuild\b/,
    /\bcreate\b/,
    /\bapp\b/,
    /\bproject\b/,
    /\brefactor\b/,
    /\bdebug\b/,
    /\bfailing\b/,
    /\btests?\b/,
    /\bspreadsheet\b/,
    /\bfinancial\b/,
    /\bresearch\b/,
    /\bcompare\b/,
    /\blong\b/
  ]) {
    if (pattern.test(text)) boost += 0.3;
  }
  if (/\b(entire|whole|complete|production|end-to-end)\b/.test(text)) {
    boost += 0.8;
  }
  return boost;
}

function riskWeight(risk: RiskLevel): number {
  if (risk === "critical") return 2.5;
  if (risk === "high") return 1.3;
  if (risk === "medium") return 0.45;
  return 0;
}

function classifyEffort(score: number): EffortClass {
  if (score < 1.8) return "trivial";
  if (score < 3.3) return "small";
  if (score < 5.3) return "medium";
  if (score < 8) return "large";
  return "saga";
}

function classifyMeaningfulness(
  effort: EffortClass,
  risk: RiskLevel,
  taskType: TaskType,
  prompt: string
): MeaningfulnessClass {
  if (risk === "critical") return "critical";
  if (risk === "high") return "high";
  if (
    taskType === "completion" ||
    (effort === "trivial" && prompt.trim().length < 120)
  ) {
    return "low";
  }
  if (effort === "large" || effort === "saga") return "high";
  return "normal";
}

function expectedApprovals(
  risk: RiskLevel,
  weights: TaskWeights
): number {
  const writeApproval = weights.toolCalls >= 4 ? 1 : 0;
  if (risk === "critical") return Math.max(2, writeApproval + 1);
  if (risk === "high") return Math.max(1, writeApproval);
  return writeApproval;
}

function verificationBurden(
  risk: RiskLevel,
  weights: TaskWeights
): EffortEstimate["verificationBurden"] {
  if (risk === "critical" || risk === "high") return "manual_review";
  return weights.verification;
}

function rationale(
  effort: EffortClass,
  meaningfulness: MeaningfulnessClass,
  taskType: TaskType,
  subscription: boolean,
  promptOptimization: boolean,
  difficultyTier: TaskDifficultyTier,
  requiredPowerFloor: number,
  environment?: WorkspaceEnvironmentSignals
): string {
  const capacity = subscription
    ? "prefer already-paid subscription capacity when compliant and usage remains"
    : "avoid burning subscription capacity unless the user explicitly asks";
  const prompt = promptOptimization
    ? "prompt/context optimization is worth doing before model spend"
    : "skip heavy prompt optimization";
  const envClause = environment
    ? ` (${environment.fileCount} workspace files, ${environment.languageCount} language(s), ${environment.manifestCount} manifest(s)${
        environment.targetProbe
          ? `, target probe=${environment.targetProbe.estimatedBlastRadius} across ${environment.targetProbe.resolvedFiles.length} file(s)`
          : ""
      })`
    : "";
  return `${taskType} estimated as ${effort}/${meaningfulness} [difficulty=${difficultyTier}, floor=${Math.round(requiredPowerFloor * 100)}%]${envClause}; ${capacity}; ${prompt}.`;
}

function environmentAdjustment(
  taskSpec: TaskSpec,
  prompt: string,
  environment?: WorkspaceEnvironmentSignals
): number {
  if (!environment || taskSpec.expectedRepositoryScope === "none") return 0;
  const probe = environment.targetProbe;
  if (probe) {
    if (probe.estimatedBlastRadius === "one_liner") {
      return -1.0 + (environment.gitDirty ? 0.05 : 0);
    }
    if (probe.estimatedBlastRadius === "single_file") {
      return -0.5 + (environment.gitDirty ? 0.1 : 0);
    }
    if (probe.estimatedBlastRadius === "multi_file") {
      return (
        1.4 +
        (probe.hasStateOrApiCoupling ? 0.45 : 0) +
        (environment.gitDirty ? 0.15 : 0)
      );
    }
    if (probe.estimatedBlastRadius === "cross_module_refactor") {
      return (
        3.5 +
        (probe.crossModuleCount >= 2 ? 0.5 : 0) +
        (probe.hasStateOrApiCoupling ? 0.5 : 0) +
        (environment.gitDirty ? 0.15 : 0)
      );
    }
  }
  // Explicit single-file targets stay bounded even inside large monorepos.
  if (taskSpec.expectedRepositoryScope === "file") {
    return environment.gitDirty ? 0.1 : 0;
  }
  const tinyWorkspace =
    !environment.scanLimitReached &&
    environment.fileCount > 0 &&
    environment.fileCount <= 3 &&
    environment.languageCount <= 1 &&
    environment.manifestCount <= 1;
  if (
    tinyWorkspace &&
    !/\b(?:build|create|implement|design)\b/i.test(prompt) &&
    taskSpec.riskLevel !== "high" &&
    taskSpec.riskLevel !== "critical" &&
    !/\b(architecture|distributed|production|migration|multi-service)\b/i.test(
      prompt
    )
  ) {
    return environment.fileCount <= 1 ? -3.8 : -2.8;
  }
  let delta = 0;
  if (environment.scanLimitReached || environment.fileCount >= 1_000) {
    delta += 1.65;
  } else if (environment.fileCount >= 250) {
    delta += 0.95;
  } else if (environment.fileCount >= 60) {
    delta += 0.35;
  }
  if (environment.manifestCount >= 4) {
    delta += 0.65;
  } else if (environment.manifestCount >= 2) {
    delta += 0.3;
  }
  if (environment.languageCount >= 3) {
    delta += 0.35;
  }
  if (environment.gitDirty) {
    delta += 0.15;
  }
  return delta;
}

function classifyDifficultyTier(
  effort: EffortClass,
  risk: RiskLevel,
  difficultyScore: number
): TaskDifficultyTier {
  if (effort === "saga" || risk === "critical" || difficultyScore >= 0.78) {
    return "frontier";
  }
  if (effort === "large" || risk === "high" || difficultyScore >= 0.53) {
    return "demanding";
  }
  if (effort === "trivial") {
    return "trivial";
  }
  return "routine";
}

function computeRequiredPowerFloor(
  risk: RiskLevel,
  effort: EffortClass,
  meaningfulness: MeaningfulnessClass,
  difficultyScore: number
): number {
  let floor =
    risk === "critical"
      ? 0.90
      : risk === "high"
        ? 0.78
        : risk === "medium"
          ? 0.64
          : 0.55;
  if (effort === "trivial" && risk === "low") floor -= 0.05;
  else if (effort === "small" && risk === "low") floor += 0.02;
  else if (effort === "medium") floor += 0.03;
  else if (effort === "large") floor += 0.06;
  else if (effort === "saga") floor += 0.10;
  if (meaningfulness === "high") floor += 0.03;
  if (meaningfulness === "critical") floor += 0.05;
  floor += Math.max(0, (difficultyScore - 0.5) * 0.06);
  return clamp(floor, 0.50, 0.96);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}
