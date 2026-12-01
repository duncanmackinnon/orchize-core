import { createHash } from "node:crypto";
import type {
  AgentTask,
  RunArtifact,
  RunComparison,
  RunComparisonMetrics,
  RunEvent
} from "@orchize/contracts";

export interface RunComparisonInput {
  run: AgentTask;
  events: RunEvent[];
  artifacts: RunArtifact[];
}

export function compareRuns(
  baselineInput: RunComparisonInput,
  candidateInput: RunComparisonInput
): RunComparison {
  const baseline = metrics(baselineInput);
  const candidate = metrics(candidateInput);
  const lineageRelated =
    baselineInput.run.id === candidateInput.run.sourceRunId ||
    candidateInput.run.id === baselineInput.run.sourceRunId ||
    Boolean(
      baselineInput.run.sourceRunId &&
        baselineInput.run.sourceRunId === candidateInput.run.sourceRunId
    );
  const rationale: string[] = [];
  let winner: RunComparison["winner"] = "inconclusive";

  if (baseline.verified !== candidate.verified) {
    winner = candidate.verified ? "candidate" : "baseline";
    rationale.push(
      `${winner === "candidate" ? "Candidate" : "Baseline"} is the only run with persisted passing verification.`
    );
  } else if (baseline.verified && candidate.verified) {
    const costDelta = candidate.costUsd - baseline.costUsd;
    if (Math.abs(costDelta) > 0.000001) {
      winner = costDelta < 0 ? "candidate" : "baseline";
      rationale.push(
        `${winner === "candidate" ? "Candidate" : "Baseline"} reached verified completion at lower measured cost.`
      );
    } else if (
      candidate.budgetedInputTokens !== baseline.budgetedInputTokens
    ) {
      winner =
        candidate.budgetedInputTokens < baseline.budgetedInputTokens
          ? "candidate"
          : "baseline";
      rationale.push(
        `${winner === "candidate" ? "Candidate" : "Baseline"} used fewer fresh-equivalent input tokens at equal measured cost.`
      );
    } else if (
      candidate.durationMs !== undefined &&
      baseline.durationMs !== undefined &&
      candidate.durationMs !== baseline.durationMs
    ) {
      winner =
        candidate.durationMs < baseline.durationMs
          ? "candidate"
          : "baseline";
      rationale.push(
        `${winner === "candidate" ? "Candidate" : "Baseline"} completed verified work faster with equal measured cost and token use.`
      );
    } else {
      rationale.push(
        "Both runs have equivalent verified cost, fresh-token use, and measured duration."
      );
    }
  } else {
    rationale.push(
      "Neither run has persisted passing verification, so Orchize will not declare an optimizer winner."
    );
  }

  if (candidate.contextEstimatedTokensSaved > 0) {
    rationale.push(
      `Candidate context optimization avoided an estimated ${candidate.contextEstimatedTokensSaved.toLocaleString("en-US")} request tokens before provider billing.`
    );
  }
  if (candidate.toolSchemaCharactersSaved > 0) {
    rationale.push(
      `Candidate omitted ${candidate.toolSchemaCharactersSaved.toLocaleString("en-US")} irrelevant tool-schema characters on its latest measured turn.`
    );
  }

  return {
    baseline,
    candidate,
    lineageRelated,
    winner,
    rationale,
    deltas: {
      costUsd: candidate.costUsd - baseline.costUsd,
      inputTokens: candidate.inputTokens - baseline.inputTokens,
      budgetedInputTokens:
        candidate.budgetedInputTokens - baseline.budgetedInputTokens,
      outputTokens: candidate.outputTokens - baseline.outputTokens,
      turns: candidate.turns - baseline.turns,
      toolCalls: candidate.toolCalls - baseline.toolCalls,
      retries: candidate.retries - baseline.retries,
      durationMs:
        candidate.durationMs !== undefined && baseline.durationMs !== undefined
          ? candidate.durationMs - baseline.durationMs
          : undefined,
      contextEstimatedTokensSaved:
        candidate.contextEstimatedTokensSaved -
        baseline.contextEstimatedTokensSaved,
      toolSchemaCharactersSaved:
        candidate.toolSchemaCharactersSaved -
        baseline.toolSchemaCharactersSaved
    },
    resultChanged: baseline.resultSha256 !== candidate.resultSha256,
    createdAt: new Date().toISOString()
  };
}

function metrics(input: RunComparisonInput): RunComparisonMetrics {
  const run = input.run;
  const artifactCounts: RunComparisonMetrics["artifactCounts"] = {};
  for (const artifact of input.artifacts) {
    artifactCounts[artifact.kind] = (artifactCounts[artifact.kind] ?? 0) + 1;
  }
  const verified = input.events.some(
    (event) =>
      event.type === "verification.completed" &&
      event.payload.passed === true
  );
  const route = (run.routePlan?.models ?? [])
    .map((model) => `${model.provider}:${model.id}`)
    .join(", ");
  return {
    runId: run.id,
    status: run.status,
    verified,
    route: route || "no executable model",
    strategy: run.routePlan?.strategy,
    costUsd: run.costUsd,
    inputTokens: run.inputTokens,
    budgetedInputTokens: run.budgetedInputTokens ?? run.inputTokens,
    outputTokens: run.outputTokens,
    turns: run.turns,
    toolCalls: run.toolCalls,
    retries: run.retryCount,
    durationMs: duration(run),
    contextEstimatedTokensSaved:
      run.contextOptimization?.estimatedTokensSaved ?? 0,
    toolSchemaCharactersSaved:
      run.toolSelection?.schemaCharactersSaved ?? 0,
    artifactCounts,
    resultSha256: run.result ? sha256(run.result) : undefined
  };
}

function duration(run: AgentTask): number | undefined {
  if (!run.startedAt || !run.completedAt) return undefined;
  const started = Date.parse(run.startedAt);
  const completed = Date.parse(run.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed)) {
    return undefined;
  }
  return Math.max(0, completed - started);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
