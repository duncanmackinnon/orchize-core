import { randomUUID } from "node:crypto";
import type {
  BenchmarkResult,
  BenchmarkSuite,
  FusionPanel,
  ProviderResponse
} from "@orchize/contracts";
import type { ModelProvider } from "../providers/model-provider.js";
import { parseModelReference } from "../config.js";
import { FusionExecutionError, FusionStrategy } from "../providers/fusion-strategy.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";

export type BenchmarkTarget =
  | { kind: "model"; id: string }
  | { kind: "panel"; id: string };

export class BenchmarkRunner {
  private readonly fusion: FusionStrategy;

  constructor(
    private readonly provider: ModelProvider,
    private readonly panels: FusionPanel[],
    private readonly telemetry: TelemetryStore
  ) {
    this.fusion = new FusionStrategy(provider);
  }

  async run(
    suite: BenchmarkSuite,
    targets: BenchmarkTarget[]
  ): Promise<BenchmarkResult[]> {
    const results: BenchmarkResult[] = [];
    for (const target of targets) {
      for (const task of suite.tasks) {
        let response: ProviderResponse;
        try {
          response = await this.execute(target, task.prompt);
        } catch (error) {
          if (error instanceof FusionExecutionError) {
            await this.recordFusionFailure(suite, task, target, error);
          }
          // An uncertain charge must never trigger another automatic benchmark call.
          throw error;
        }
        const score = scoreResponse(response.content, task);
        const panel =
          target.kind === "panel"
            ? this.panels.find((candidate) => candidate.id === target.id)
            : undefined;
        const result: BenchmarkResult = {
          id: randomUUID(),
          benchmarkName: suite.name,
          taskId: task.id,
          taskType: task.taskType,
          modelOrPanel: panel?.id ?? target.id,
          strategy:
            target.kind === "panel" ? "fusion_panel" : "single_model",
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          totalCostUsd: response.usage.totalCostUsd,
          latencyMs: response.latencyMs,
          passFail: score >= 1,
          score,
          judgeModel: panel?.judgeModel,
          notes: score >= 1 ? "Passed deterministic task checks." : "Failed task checks.",
          timestamp: new Date().toISOString()
        };
        await this.telemetry.saveBenchmarkResult(result);
        results.push(result);
      }
    }
    return results;
  }

  private async recordFusionFailure(
    suite: BenchmarkSuite,
    task: BenchmarkSuite["tasks"][number],
    target: BenchmarkTarget,
    error: FusionExecutionError
  ): Promise<void> {
    const runId = `benchmark-failure-${randomUUID()}`;
    const now = new Date().toISOString();
    const response = error.partialResponse;
    const panel = this.panels.find((candidate) => candidate.id === target.id);
    const usageKnown = error.unmeteredModels.length === 0;
    const message = usageKnown ? error.message
      : `${error.message} Some started calls have unknown usage; recorded cost is only a lower bound. No automatic retry was attempted.`;
    await this.telemetry.saveRun({
      id: runId, runPurpose: "benchmark", originalPrompt: task.prompt,
      status: "failed", trustPreset: "read_only", environmentKind: "remote_sandbox", integrationMode: "none",
      budget: {
        maxCostUsd: panel?.maxBudgetUsd ?? 0, maxInputTokens: Math.max(1, response.usage.inputTokens),
        maxOutputTokens: Math.max(1, response.usage.outputTokens), maxTurns: 1,
        maxToolCalls: 0, maxWallTimeMs: Math.max(1, response.latencyMs)
      },
      costUsd: response.usage.totalCostUsd, inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens, turns: 1, toolCalls: 0, retryCount: 0,
      controllerRole: "controller", activeRoles: ["controller"],
      createdAt: now, updatedAt: now, completedAt: now, error: message
    });
    const models = await this.provider.listModels().catch(() => []);
    for (const [index, component] of (response.components ?? []).entries()) {
      const parsed = parseModelReference(component.routeModel);
      const provider = parsed.provider ?? models.find((item) => item.id === parsed.id)?.provider ?? this.provider.id;
      await this.telemetry.recordModelCharge({
        id: randomUUID(), runId, idempotencyKey: `${runId}:component:${index}:${component.role}`,
        provider, model: component.model, role: component.role,
        ...component.usage, createdAt: now
      });
    }
    await this.telemetry.appendRunEvent({
      id: randomUUID(), runId, sequence: this.telemetry.nextEventSequence(runId),
      type: "benchmark.fusion_failed", timestamp: now,
      payload: { benchmarkName: suite.name, taskId: task.id, panelId: target.id,
        usageKnown, costIsLowerBound: !usageKnown, unmeteredModels: error.unmeteredModels,
        recordedCostUsd: response.usage.totalCostUsd }
    });
    // Legacy profiles have no unknown-cost field. Keep incomplete economics out
    // of their averages while retaining all known spend in the run charge ledger.
    if (usageKnown) await this.telemetry.saveBenchmarkResult({
      id: randomUUID(), benchmarkName: suite.name, taskId: task.id, taskType: task.taskType,
      modelOrPanel: target.id, strategy: "fusion_panel", inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens, totalCostUsd: response.usage.totalCostUsd,
      latencyMs: response.latencyMs, passFail: false, score: 0, judgeModel: panel?.judgeModel,
      notes: `Panel execution failed after metered calls: ${error.message}`, timestamp: now
    });
  }

  private async execute(
    target: BenchmarkTarget,
    prompt: string
  ): Promise<ProviderResponse> {
    const request = {
      messages: [
        {
          role: "system" as const,
          content:
            "Complete the benchmark task directly. Follow exact-output instructions when present."
        },
        { role: "user" as const, content: prompt }
      ],
      temperature: 0
    };

    if (target.kind === "model") {
      return this.provider.complete({ ...request, model: target.id });
    }

    const panel = this.panels.find((candidate) => candidate.id === target.id);
    if (!panel) {
      throw new Error(`Unknown fusion panel: ${target.id}`);
    }
    return this.fusion.complete(panel, request);
  }
}

function scoreResponse(
  content: string,
  task: BenchmarkSuite["tasks"][number]
): number {
  const normalized = content.trim();
  if (task.expectedExact !== undefined) {
    return normalized === task.expectedExact.trim() ? 1 : 0;
  }
  if (task.expectedIncludes?.length) {
    const matches = task.expectedIncludes.filter((expected) =>
      normalized.includes(expected)
    ).length;
    return matches / task.expectedIncludes.length;
  }
  return normalized.length > 0 ? 1 : 0;
}
