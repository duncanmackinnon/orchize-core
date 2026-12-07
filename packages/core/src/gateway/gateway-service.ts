import { applyCapacityRoutePreference } from "../capacity/pace-route-choice.js";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type {
  CapacityHandoffPackage,
  CapacityHandoffPackageRequest,
  CapacityRouteAdvice,
  GatewayMode,
  GatewayUsageObservation,
  EffortEstimate,
  ModelDescriptor,
  ModelSelection,
  PrePromptEstimateRequest,
  PrePromptEstimateResponse,
  ProviderMessage,
  ProviderProgress,
  ProviderRequest,
  ProviderResponse,
  RouteCandidate,
  RoutePreviewRequest,
  RoutePreviewResponse,
  RoutePlan,
  SavingsOpportunity,
  SavingsReport,
  TaskSpec,
  TaskType,
  UsageImportRecord
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { parseModelReference } from "../config.js";
import { TaskCompiler } from "../agent/task-compiler.js";
import { ContextPlanner } from "../context/context-planner.js";
import { parseContextSubmission } from "../context/context-corpus.js";
import { assertContextTrialModel } from "../context/context-trial.js";
import { CONTEXT_EXPERIMENT_BUDGET } from "../context/context-experiment.js";
import { HeadroomContextCompressor } from "../context/headroom-compressor.js";
import { DeterministicCanaryVerifier } from "../verifiers/deterministic-canary-verifier.js";
import { CommunitySkillRegistry } from "../skills/community-skill-registry.js";
import {
  EffortEstimator,
  workspaceEnvironmentSignals
} from "../effort/effort-estimator.js";
import {
  applyBoundedChatPolicy,
  RouterOptimizer
} from "../routing/router-optimizer.js";
import { reasoningEffortComputeWeight } from "../routing/benchmark-score-table.js";
import {
  computeEmpiricalBucketPriors,
  extractRoutingContextSignals,
  type EmpiricalModelPrior,
  type RoutingCapabilityBucket,
  type RoutingContextSignals
} from "../routing/contextual-router-signals.js";
import {
  buildCascadeEscalationPrompt,
  detectStrictOutputContract,
  repairAndVerifyOutputContract,
  type StrictOutputContract
} from "../verifiers/output-contract-cascade.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import {
  buildRouteAdvice,
  type CapacityService
} from "../capacity/capacity-service.js";
import type { FusionPanel } from "@orchize/contracts";
import type { CapabilityEvidenceService } from "../capabilities/capability-evidence-service.js";

import {
  anthropicDialect,
  chatDialect,
  gatewayRequest,
  headerValue,
  resolveVirtualGatewayMode,
  responsesDialect,
  type AnthropicMessagesBody,
  type ChatCompletionBody,
  type GatewayBody,
  type GatewayDialect,
  type GatewayRequest,
  type GatewayResult,
  type GatewayStream,
  type ResponsesBody
} from "./gateway-dialects.js";

export type { AnthropicMessagesBody, ChatCompletionBody, ResponsesBody };

const SESSION_AFFINITY_MAX_ENTRIES = 500;
const SESSION_AFFINITY_TTL_MS = 30 * 60 * 1000;

interface GatewayPreviewInternalOptions {
  toolsCount?: number;
  responseFormat?: "text" | "json";
  sessionKey?: string;
  warmModelKeys?: string[];
  signalPrompt?: string;
  mode?: GatewayMode;
  isAutoVirtual?: boolean;
  shadowBaselineModelRef?: string;
}

export class GatewayService {
  private readonly compiler = new TaskCompiler();
  private readonly contextPlanner = new ContextPlanner();
  private readonly effortEstimator = new EffortEstimator();
  private readonly sessionAffinity = new Map<
    string,
    { modelKey: string; updatedAt: number }
  >();

  constructor(
    private readonly config: RouterConfig,
    private readonly providers: ProviderRegistry,
    private readonly panels: FusionPanel[],
    private readonly telemetry: TelemetryStore,
    private readonly capacity?: CapacityService,
    private readonly executableProviderIds: () => string[] | undefined = () =>
      undefined,
    private readonly capabilityEvidence?: CapabilityEvidenceService,
    private readonly liveCapacitySync?: (options?: {
      providers?: string[];
      maxAgeMs?: number;
    }) => Promise<void>
  ) {}

  async estimate(
    input: PrePromptEstimateRequest
  ): Promise<PrePromptEstimateResponse> {
    const started = performance.now();
    await this.syncLiveCapacityBounded();
    const prompt = promptFromPreview(input);
    const instructionPrompt = instructionPromptFromPreview(prompt);
    const taskSpec = this.compiler.compile(instructionPrompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const selectedWorkspace = input.workspaceId
      ? this.telemetry
          .listWorkspaces()
          .find((workspace) => workspace.id === input.workspaceId)
      : undefined;
    const effortEstimate = sourceAwareEstimate(
      prompt,
      this.effortEstimator.estimate(
        instructionPrompt,
        taskSpec,
        workspaceEnvironmentSignals(selectedWorkspace)
      )
    );
    const contextPlan = this.contextPlanner.plan(taskSpec, undefined, {
      maxTokens: comparisonSourceBudget(prompt),
      vectorAvailable: false,
      graphAvailable: false
    });
    const routePlan = new RouterOptimizer(
      this.config,
      this.panels,
      this.providers.listModels(),
      this.capabilityEvidence
    ).createRoutePlan(
      taskSpec,
      contextPlan,
      this.telemetry.listBenchmarkProfiles(),
      {
        maxBudgetUsd: input.maxBudgetUsd ?? this.config.maxTaskBudgetUsd,
        executableProviderIds: this.executableProviderIds(),
        effortClass: effortEstimate.effortClass,
        meaningfulness: effortEstimate.meaningfulness,
        difficultyTier: effortEstimate.difficultyTier,
        expectedInputTokens: effortEstimate.expectedInputTokens,
        expectedOutputTokens: effortEstimate.expectedOutputTokens
      }
    );
    this.bindComparisonPreview(prompt, routePlan);
    const capacitySnapshot =
      this.capacity && typeof this.capacity.snapshot === "function"
        ? this.capacity.snapshot()
        : undefined;
    let capacityAdvice = capacitySnapshot
      ? buildRouteAdvice(capacitySnapshot, taskSpec, effortEstimate, routePlan)
      : this.capacity?.routeAdvice(taskSpec, effortEstimate, routePlan);
    if (capacityAdvice && !input.requestedModel && !parseContextSubmission(prompt) &&
        applyCapacityRoutePreference(routePlan, capacityAdvice, this.executableProviderIds())) {
      capacityAdvice = capacitySnapshot
        ? buildRouteAdvice(capacitySnapshot, taskSpec, effortEstimate, routePlan)
        : this.capacity?.routeAdvice(taskSpec, effortEstimate, routePlan);
    }
    const response: PrePromptEstimateResponse = {
      taskSpec,
      effortEstimate,
      contextPlan,
      routePlan,
      capacityAdvice,
      requestedModel: input.requestedModel,
      optimizationStage: "pre_prompt",
      promptOptimizationRecommended:
        effortEstimate.promptOptimizationRecommended,
      subscriptionCapacityRecommended:
        effortEstimate.subscriptionCapacityRecommended,
      generatedAt: new Date().toISOString()
    };
    await this.telemetry.saveGatewayObservation(
      prePromptEstimateObservation({
        input,
        response,
        prompt,
        latencyMs: Math.round(performance.now() - started)
      })
    );
    return response;
  }

  async createCapacityHandoff(
    input: CapacityHandoffPackageRequest
  ): Promise<CapacityHandoffPackage> {
    if (!this.capacity) {
      throw new Error("Capacity optimizer is not configured.");
    }
    const prompt = promptFromPreview(input);
    if (!prompt.trim()) {
      throw new Error("Prompt is required to create a capacity handoff.");
    }
    const estimate = await this.estimate(input);
    const advice = estimate.capacityAdvice;
    if (!advice) {
      throw new Error("Capacity advice is unavailable for this task.");
    }
    const sourceId =
      input.sourceId ??
      advice.subscriptionAwareness.sourceId ??
      advice.sourceIds[0];
    if (!sourceId) {
      throw new Error("No existing capacity source matches this task.");
    }
    const source = this.capacity
      .listSources()
      .find((item) => item.id === sourceId && item.enabled);
    if (!source) {
      throw new Error(`Capacity source not found or disabled: ${sourceId}`);
    }
    const detail =
      advice.sourceDetails.find((item) => item.sourceId === source.id) ??
      advice.sourceDetails[0];
    const handoffMode = source.supportsAutomation && source.canExecuteProgrammatically
      ? "programmatic"
      : source.integrationMode === "official_mcp" ||
          source.integrationMode === "extension_bridge"
        ? "official_integration"
        : "human_in_loop";
    const checklist = handoffChecklist(handoffMode, source.name);
    // A human-review route can still be executable after explicit approval.
    // Availability is represented by a concrete selected model; routes blocked
    // by provider, policy, or budget constraints have no executable selection.
    const apiFallbackAvailable = estimate.routePlan.models.length > 0;
    return {
      id: randomUUID(),
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      provider: source.provider,
      integrationMode: source.integrationMode,
      handoffMode,
      taskType: estimate.taskSpec.taskType,
      domain: estimate.taskSpec.domain,
      riskLevel: estimate.taskSpec.riskLevel,
      originalPrompt: prompt,
      optimizedPrompt: buildHandoffPrompt({
        sourceName: source.name,
        prompt,
        taskSpec: estimate.taskSpec,
        capacityAdvice: advice,
        apiFallbackCostUsd: estimate.routePlan.expectedCostUsd,
        apiFallbackAvailable
      }),
      usageLeftSummary:
        advice.subscriptionAwareness.usageLeftSummary ??
        "usage left unknown",
      apiFallbackAvailable,
      expectedApiFallbackCostUsd: estimate.routePlan.expectedCostUsd,
      capabilityPerDollarRationale:
        advice.subscriptionAwareness.rationale || advice.rationale,
      checklist,
      outcomeOptions: ["accepted", "completed", "rejected", "abandoned"],
      capacityAdvice: {
        ...advice,
        sourceIds: [source.id],
        sourceNames: [source.name],
        sourceDetails: detail ? [detail] : []
      },
      createdAt: new Date().toISOString()
    };
  }

  async preview(
    input: RoutePreviewRequest,
    internal?: GatewayPreviewInternalOptions
  ): Promise<RoutePreviewResponse> {
    const { response } = await this.previewInternal(input, internal);
    return response;
  }

  private async previewInternal(
    input: RoutePreviewRequest,
    internal?: GatewayPreviewInternalOptions
  ): Promise<{
    response: RoutePreviewResponse;
    routingSignals: RoutingContextSignals;
    filteredReadyProviders: string[] | undefined;
  }> {
    const started = performance.now();
    await this.syncLiveCapacityBounded(input.allowedProviders);
    const prompt = promptFromPreview(input);
    const instructionPrompt = instructionPromptFromPreview(prompt);
    const taskSpec = this.compiler.compile(instructionPrompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    if (input.domainHint) taskSpec.domain = input.domainHint;
    taskSpec.routingObjective = input.objective;
    if ((internal?.toolsCount ?? 0) > 0 && !taskSpec.requiredCapabilities.includes("tools")) {
      taskSpec.requiredCapabilities = [...taskSpec.requiredCapabilities, "tools"];
    }
    const selectedWorkspace = input.workspaceId
      ? this.telemetry
          .listWorkspaces()
          .find((workspace) => workspace.id === input.workspaceId)
      : undefined;
    const environmentSignals = workspaceEnvironmentSignals(selectedWorkspace);
    const effortEstimate = sourceAwareEstimate(
      prompt,
      this.effortEstimator.estimate(
        instructionPrompt,
        taskSpec,
        environmentSignals
      )
    );
    const contextPlan = this.contextPlanner.plan(taskSpec, undefined, {
      maxTokens: comparisonSourceBudget(prompt),
      vectorAvailable: false,
      graphAvailable: false
    });
    const lastUserPrompt = input.messages
      ? [...input.messages].reverse().find((message) => message.role === "user")?.content
      : undefined;
    const routingSignals = extractRoutingContextSignals({
      prompt: internal?.signalPrompt ?? lastUserPrompt ?? instructionPrompt,
      messages: input.messages,
      taskType: taskSpec.taskType,
      domain: taskSpec.domain,
      toolsCount: internal?.toolsCount ?? 0,
      responseFormat: internal?.responseFormat,
      workspaceAccess: "none",
      environmentSignals,
      sessionKey: internal?.sessionKey,
      warmModelKeys: internal?.warmModelKeys
    });
    const empiricalPriors = buildEmpiricalPriorsFromObservations(
      this.telemetry.listGatewayObservations(500)
    );
    const filteredReadyProviders = input.allowedProviders
      ? input.allowedProviders.filter((provider) => this.executableProviderIds()?.includes(provider) ?? true)
      : this.executableProviderIds();
    const isAutoVirtual =
      internal?.isAutoVirtual ?? isAutoVirtualModel(input.requestedModel);
    const effectiveRequestedModel =
      isAutoVirtualModel(input.requestedModel) || isShadowVirtualModel(input.requestedModel)
        ? undefined
        : input.requestedModel;
    const routePlan = new RouterOptimizer(
      this.config,
      this.panels,
      this.providers.listModels(),
      this.capabilityEvidence
    ).createRoutePlan(
      taskSpec,
      contextPlan,
      this.telemetry.listBenchmarkProfiles(),
      {
        maxBudgetUsd: input.maxBudgetUsd ?? this.config.maxTaskBudgetUsd,
        executableProviderIds: filteredReadyProviders,
        effortClass: effortEstimate.effortClass,
        meaningfulness: effortEstimate.meaningfulness,
        difficultyTier: effortEstimate.difficultyTier,
        expectedInputTokens: effortEstimate.expectedInputTokens,
        expectedOutputTokens: effortEstimate.expectedOutputTokens,
        expectedTurns: input.expectedTurns,
        verificationRequired: taskSpec.verification.requireTests || taskSpec.verification.requireBuild,
        penalizeModelIds: input.penalizeModelIds,
        routingSignals,
        empiricalPriors,
        currentModelKeys: internal?.warmModelKeys
      }
    );
    this.bindComparisonPreview(prompt, routePlan);
    const baselineModelRef =
      effectiveRequestedModel ??
      internal?.shadowBaselineModelRef ??
      (isShadowVirtualModel(input.requestedModel)
        ? this.resolveShadowBaselineModel(filteredReadyProviders)
        : undefined);
    const requestedCost = baselineModelRef && !parseContextSubmission(prompt)?.experiment
      ? this.estimateModelCost(baselineModelRef, estimateTokens(instructionPrompt), 1_000)
      : undefined;
    let capacityAdvice = this.capacity?.routeAdvice(
      taskSpec,
      effortEstimate,
      routePlan
    );
    if (
      capacityAdvice &&
      (!effectiveRequestedModel || input.applyCapacityRouting) &&
      !parseContextSubmission(prompt) &&
      applyCapacityRoutePreference(routePlan, capacityAdvice, filteredReadyProviders, {
        penalizeModelIds: input.penalizeModelIds
      })
    ) {
      capacityAdvice = this.capacity?.routeAdvice(taskSpec, effortEstimate, routePlan);
    }
    if (internal?.mode === "route" && routePlan.riskLevel !== "critical") {
      applyBoundedChatPolicy(routePlan, filteredReadyProviders);
      if (isAutoVirtual && routePlan.models.length > 0) {
        if (routePlan.strategy === "human_review") {
          routePlan.strategy =
            routePlan.modelStrategy !== "human_review"
              ? routePlan.modelStrategy
              : "single_model";
        }
        routePlan.requiresApproval = false;
      }
    }
    const response: RoutePreviewResponse = {
      taskSpec,
      effortEstimate,
      contextPlan,
      routePlan,
      capacityAdvice,
      requestedModel: input.requestedModel,
      estimatedSavingsUsd:
        requestedCost === undefined
          ? undefined
          : Math.max(0, requestedCost - routePlan.expectedCostUsd)
    };
    await this.telemetry.saveGatewayObservation(
      routePreviewObservation({
        input,
        response,
        prompt,
        latencyMs: Math.round(performance.now() - started)
      })
    );
    return { response, routingSignals, filteredReadyProviders };
  }

  private bindComparisonPreview(prompt: string, route: RoutePlan): void {
    const experiment = parseContextSubmission(prompt)?.experiment;
    if (!experiment) return;
    const descriptor = this.providers.descriptor(experiment.modelId, "codex");
    route.strategy = "human_review";
    route.modelStrategy = "single_model";
    route.requiresApproval = true;
    route.maxBudgetUsd = 0;
    route.routingCostBasisUsd = undefined;
    route.cashCostBasis = undefined;
    route.routingCostBasis = undefined;
    route.benchmarkProfileUsed = undefined;
    route.selectionEvidence = "catalog_estimate";
    try {
      assertContextTrialModel(experiment, descriptor);
      if (!this.providers.listProviders().some(provider => provider.id === "codex" && provider.isAvailable())) throw new Error("Subscription unavailable");
      const candidate = route.candidates.find(candidate => candidate.models.length === 1 &&
        candidate.models[0]!.provider === "codex" && candidate.models[0]!.id === experiment.modelId);
      route.models = [{ id: experiment.modelId, baseModelId: descriptor!.baseModelId, provider: "codex", role: "primary",
        executionSettings: structuredClone(descriptor!.executionSettings) }];
      route.expectedQuality = candidate?.expectedSuccess ?? 0;
      route.expectedCostUsd = 0;
      route.rationale = `This explicit two-method comparison fixes ${experiment.modelId} and the shared $0 additional API budget. It requires one job-specific review. Quality is unqualified; missing benchmark evidence is not evidence of model weakness. No substitute route is selected by this preview.`;
    } catch {
      route.models = [];
      route.expectedQuality = 0;
      route.expectedCostUsd = 0;
      route.rationale = `The exact comparison variant ${experiment.modelId} is unavailable or lacks the required subscription configuration. No substitute model is selected; this preview does not start inference.`;
    }
  }

  chatCompletions(body: ChatCompletionBody, headers: IncomingHttpHeaders): Promise<Record<string, unknown>> {
    return this.completeDialect(chatDialect, body, headers);
  }

  streamChatCompletions(body: ChatCompletionBody, headers: IncomingHttpHeaders, writeChunk: (ssePayload: string) => void): Promise<void> {
    return this.streamDialect(chatDialect, body, headers, writeChunk);
  }

  responses(body: ResponsesBody, headers: IncomingHttpHeaders): Promise<Record<string, unknown>> {
    return this.completeDialect(responsesDialect, body, headers);
  }

  streamResponses(body: ResponsesBody, headers: IncomingHttpHeaders, writeChunk: (ssePayload: string) => void): Promise<void> {
    return this.streamDialect(responsesDialect, body, headers, writeChunk);
  }

  anthropicMessages(body: AnthropicMessagesBody, headers: IncomingHttpHeaders): Promise<Record<string, unknown>> {
    return this.completeDialect(anthropicDialect, body, headers);
  }

  streamAnthropicMessages(body: AnthropicMessagesBody, headers: IncomingHttpHeaders, writeChunk: (ssePayload: string) => void): Promise<void> {
    return this.streamDialect(anthropicDialect, body, headers, writeChunk);
  }

  private async completeDialect<Body extends GatewayBody>(
    dialect: GatewayDialect<Body>, body: Body, headers: IncomingHttpHeaders
  ): Promise<Record<string, unknown>> {
    if (body.stream) throw new Error(`Use the streaming method for stream=true ${dialect.endpoint} gateway requests.`);
    return dialect.formatResponse(await this.completeGatewayRequest(gatewayRequest(dialect, body, headers)));
  }

  private async streamDialect<Body extends GatewayBody>(
    dialect: GatewayDialect<Body>, body: Body, headers: IncomingHttpHeaders, writeChunk: (ssePayload: string) => void
  ): Promise<void> {
    let stream: GatewayStream | undefined;
    let emittedText = "";
    const open = (id: string, model: string): GatewayStream => {
      stream ??= dialect.openStream(writeChunk, id, model);
      return stream;
    };
    const result = await this.completeGatewayRequest({
      ...gatewayRequest(dialect, body, headers),
      onProgress: (update) => {
        if (update.phase === "commentary" || !update.text) return;
        const delta = update.text.startsWith(emittedText) ? update.text.slice(emittedText.length) : update.text;
        emittedText = update.text.startsWith(emittedText) ? update.text : emittedText + delta;
        const active = open(randomUUID(), update.model);
        if (delta) active.text(delta);
      }
    });
    const active = open(result.id, result.response.model);
    const { content } = result.response;
    const remaining = content.startsWith(emittedText) ? content.slice(emittedText.length) : emittedText ? "" : content;
    if (remaining) active.text(remaining);
    active.finish(result);
  }

  async importUsage(
    source: string,
    records: UsageImportRecord[]
  ): Promise<{ imported: number }> {
    for (const record of records) {
      const compiled = record.prompt
        ? this.compiler.compile(record.prompt, {
            requireConfirmationAboveAmbiguity: 1.1
          })
        : undefined;
      await this.telemetry.saveGatewayObservation({
        id: record.id ?? randomUUID(),
        source: "import",
        mode: "passthrough",
        endpoint: source || "import",
        requestedModel: record.model,
        executedModel: record.model,
        provider: record.provider,
        taskType: record.taskType ?? compiled?.taskType ?? "planning",
        domain: record.domain ?? compiled?.domain ?? "general",
        riskLevel: record.riskLevel ?? compiled?.riskLevel ?? "medium",
        inputTokens: Math.max(0, Math.round(record.inputTokens ?? 0)),
        outputTokens: Math.max(0, Math.round(record.outputTokens ?? 0)),
        totalCostUsd: Math.max(0, Number(record.totalCostUsd)),
        latencyMs: Math.max(0, Math.round(record.latencyMs ?? 0)),
        status: "completed",
        timestamp: record.timestamp ?? new Date().toISOString(),
        metadata: record.metadata
      });
    }
    return { imported: records.length };
  }

  observations(limit?: number): GatewayUsageObservation[] {
    return this.telemetry.listGatewayObservations(limit);
  }

  savingsReport(): SavingsReport {
    const observations = this.telemetry.listGatewayObservations(10_000);
    const completed = observations.filter(
      (item) =>
        !isPreSpendObservation(item) &&
        item.status !== "failed" &&
        item.totalCostUsd >= 0
    );
    const totalSpendUsd = sum(completed.map((item) => item.totalCostUsd));
    const groups = groupBy(
      completed,
      (item) => `${item.taskType}\t${item.executedModel ?? item.requestedModel ?? "unknown"}`
    );
    const opportunities: SavingsOpportunity[] = [];
    for (const [key, items] of groups) {
      const [taskType, model] = key.split("\t") as [TaskType, string];
      const observedCostUsd = sum(items.map((item) => item.totalCostUsd));
      const alternative = sum(
        items.map((item) => estimateAlternativeCostForObservation(item))
      );
      const estimatedSavingsUsd = Math.max(0, observedCostUsd - alternative);
      if (estimatedSavingsUsd <= 0.000001) continue;
      const routePredictions = items.some(
        (item) => routePlanAlternativeCost(item) !== undefined
      );
      opportunities.push({
        id: `${taskType}:${model}`,
        kind: opportunityKind(taskType, model),
        taskType,
        model,
        observedCostUsd,
        estimatedAlternativeCostUsd: alternative,
        estimatedSavingsUsd,
        confidence: items.length >= 20 ? 0.75 : items.length >= 5 ? 0.55 : 0.35,
        recommendation: recommendation(taskType, model, routePredictions),
        sampleSize: items.length
      });
    }
    const byTaskGroups = groupBy(completed, (item) => item.taskType);
    const byTaskType = [...byTaskGroups.entries()].map(([taskType, items]) => {
      const spendUsd = sum(items.map((item) => item.totalCostUsd));
      return {
        taskType: taskType as TaskType,
        requests: items.length,
        spendUsd,
        estimatedAvoidableWasteUsd: sum(
          opportunities
            .filter((item) => item.taskType === taskType)
            .map((item) => item.estimatedSavingsUsd)
        )
      };
    });
    return {
      currency: "USD",
      totalRequests: completed.length,
      totalSpendUsd,
      estimatedAvoidableWasteUsd: sum(
        opportunities.map((item) => item.estimatedSavingsUsd)
      ),
      byTaskType,
      opportunities: opportunities.sort(
        (left, right) => right.estimatedSavingsUsd - left.estimatedSavingsUsd
      ),
      generatedAt: new Date().toISOString()
    };
  }

  private async completeGatewayRequest(
    input: GatewayRequest & { onProgress?: (update: ProviderProgress) => void }
  ): Promise<GatewayResult> {
    const id = randomUUID();
    const headers = input.headers ?? {};
    const resolved = resolveVirtualGatewayMode(
      input.requestedModel,
      input.mode,
      headers
    );
    const mode = resolved.mode;
    const { sessionKey, affinityWriteKey } = deriveSessionKeys(
      headers,
      input.messages
    );
    const warmModelKey = this.getWarmSessionModelKey(sessionKey);
    const warmModelKeys = warmModelKey ? [warmModelKey] : undefined;

    // Compress verbose messages with Headroom to avoid wasting tokens on external proxy requests
    const compressedMessages = input.messages.map((message) => {
      const { compressedMessage } = HeadroomContextCompressor.compressMessage(message);
      return compressedMessage;
    });
    const prompt = compressedMessages.map((message) => message.content).join("\n");
    const lastUserText = [...compressedMessages]
      .reverse()
      .find((message) => message.role === "user")?.content;
    const systemPromptText = compressedMessages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    const shadowBaselineModelRef = resolved.isShadowVirtual
      ? this.resolveShadowBaselineModel(this.executableProviderIds())
      : undefined;

    const {
      response: preview,
      routingSignals,
      filteredReadyProviders
    } = await this.previewInternal(
      {
        prompt,
        messages: compressedMessages,
        requestedModel: resolved.requestedModel,
        maxBudgetUsd: input.maxBudgetUsd,
        applyCapacityRouting: mode === "route"
      },
      {
        toolsCount: input.tools?.length ?? 0,
        responseFormat: input.responseFormat,
        sessionKey,
        warmModelKeys,
        signalPrompt: lastUserText,
        mode,
        isAutoVirtual: resolved.isAutoVirtual,
        shadowBaselineModelRef
      }
    );
    const routeModel = preview.routePlan.models[0];
    if (mode === "route") {
      if (
        !input.approved &&
        (preview.routePlan.strategy === "human_review" ||
          preview.routePlan.requiresApproval ||
          preview.routePlan.models.length === 0)
      ) {
        throw new Error(
          `Gateway route requires explicit approval before execution (${preview.routePlan.rationale}).`
        );
      }
      if (!routeModel) {
        throw new Error(
          `Gateway route did not identify an executable model (${preview.routePlan.rationale}).`
        );
      }
    }
    const requested =
      resolved.requestedModel ??
      shadowBaselineModelRef ??
      this.config.models.cheap;
    const executeRef =
      mode === "route" && routeModel
        ? `${routeModel.provider}:${routeModel.baseModelId ?? routeModel.id}`
        : requested;
    const parsed = parseModelReference(executeRef, this.config.defaultProvider);
    const providerId = parsed.provider ?? this.config.defaultProvider;
    const matchingSkills =
      mode === "route" && !parseContextSubmission(prompt)?.experiment
        ? CommunitySkillRegistry.getInstance().matchingSkillsForPrompt(
            prompt,
            preview.taskSpec.domain
          )
        : [];
    let dispatchMessages = compressedMessages;
    if (matchingSkills.length > 0) {
      const skillBlock = matchingSkills
        .map((s) => `[ACTIVE ORCHIZE SKILL: ${s.name}]\n${s.promptInstructions}`)
        .join("\n\n");
      const sysIdx = dispatchMessages.findIndex((m) => m.role === "system");
      if (sysIdx >= 0) {
        dispatchMessages = dispatchMessages.map((m, idx) =>
          idx === sysIdx ? { ...m, content: `${m.content}\n\n${skillBlock}` } : m
        );
      } else {
        dispatchMessages = [{ role: "system", content: skillBlock }, ...dispatchMessages];
      }
    }
    const contractDirective = detectStrictOutputContract(
      [systemPromptText, lastUserText ?? prompt].filter(Boolean).join("\n"),
      input.responseFormat
    );
    const effectiveContract: StrictOutputContract =
      contractDirective !== "none"
        ? contractDirective
        : routingSignals.strictOutputContract === "code" ||
            routingSignals.strictOutputContract === "sql"
          ? routingSignals.strictOutputContract
          : "none";

    const request: ProviderRequest = {
      model: parsed.id,
      executionSettings:
        mode === "route" ? routeModel?.executionSettings : undefined,
      messages: dispatchMessages,
      tools: input.tools,
      toolChoice: input.toolChoice,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      responseFormat: input.responseFormat,
      idempotencyKey: `gateway:${id}`,
      cacheKey: sessionKey,
      onProgress: effectiveContract === "none" ? input.onProgress : undefined
    };
    if (this.capacity) {
      await this.capacity.assertSubscriptionReserve(providerId);
    }
    const started = performance.now();
    try {
      const initialResponse = await this.providers.complete(providerId, request);
      const initialDescriptor =
        this.providers.descriptor(initialResponse.model, providerId) ??
        (routeModel
          ? this.providers.descriptor(routeModel.id, providerId)
          : undefined);
      const initialUsage = normalizeUsage(
        initialResponse,
        compressedMessages,
        initialResponse.content,
        initialDescriptor
      );
      initialResponse.usage = initialUsage;

      const sourceContexts = compressedMessages.map((m) => m.content);
      const initialHasToolOnly = Boolean(
        initialResponse.toolCalls?.length && !initialResponse.content.trim()
      );
      const initialCheck = initialHasToolOnly
        ? {
            content: initialResponse.content,
            repaired: false,
            valid: true,
            contract: effectiveContract
          }
        : repairAndVerifyOutputContract(
            initialResponse.content,
            effectiveContract,
            sourceContexts
          );
      if (
        initialCheck.repaired ||
        (effectiveContract !== "none" && initialCheck.valid)
      ) {
        initialResponse.content = initialCheck.content;
      }

      let finalResponse = initialResponse;
      let finalProviderId: string = providerId;
      let finalRouteModel: ModelSelection | undefined =
        mode === "route" ? routeModel : undefined;
      let finalCheck = initialCheck;
      let cascadeInfo:
        | {
            cascaded: true;
            initialModel: string;
            initialModelKey: string;
            escalatedModel: string;
            cascadeReason: string;
          }
        | undefined;

      if (
        !initialCheck.valid &&
        mode === "route" &&
        preview.routePlan.candidates.length > 0
      ) {
        const escalationCandidate = this.selectCascadeCandidate({
          routePlan: preview.routePlan,
          executedProviderId: providerId,
          executedSelection: routeModel,
          executedModelId: parsed.id,
          filteredReadyProviders,
          maxBudgetUsd: input.maxBudgetUsd ?? this.config.maxTaskBudgetUsd,
          approved: Boolean(input.approved),
          isAutoVirtual: resolved.isAutoVirtual,
          requiresTools: Boolean(input.tools?.length)
        });
        const escalationSelection = escalationCandidate?.models[0];
        if (escalationSelection) {
          const escalationProviderId = escalationSelection.provider;
          if (this.capacity) {
            await this.capacity.assertSubscriptionReserve(escalationProviderId);
          }
          const escalationMessages: ProviderMessage[] = [
            ...dispatchMessages,
            {
              role: "user",
              content: buildCascadeEscalationPrompt(
                initialCheck.failureReason ?? "Output verification failed",
                initialCheck.contract
              )
            }
          ];
          const escalationRequest: ProviderRequest = {
            model: escalationSelection.baseModelId ?? escalationSelection.id,
            executionSettings: escalationSelection.executionSettings,
            messages: escalationMessages,
            tools: input.tools,
            toolChoice: input.toolChoice,
            maxTokens: input.maxTokens,
            temperature: input.temperature,
            responseFormat: input.responseFormat,
            idempotencyKey: `gateway:${id}:cascade`,
            cacheKey: sessionKey
          };
          const escalatedResponse = await this.providers.complete(
            escalationProviderId,
            escalationRequest
          );
          const escalatedDescriptor =
            this.providers.descriptor(
              escalatedResponse.model,
              escalationProviderId
            ) ??
            this.providers.descriptor(
              escalationSelection.id,
              escalationProviderId
            );
          const escalatedUsage = normalizeUsage(
            escalatedResponse,
            escalationMessages,
            escalatedResponse.content,
            escalatedDescriptor
          );
          const escalatedHasToolOnly = Boolean(
            escalatedResponse.toolCalls?.length &&
              !escalatedResponse.content.trim()
          );
          const escalatedCheck = escalatedHasToolOnly
            ? {
                content: escalatedResponse.content,
                repaired: false,
                valid: true,
                contract: effectiveContract
              }
            : repairAndVerifyOutputContract(
                escalatedResponse.content,
                effectiveContract,
                sourceContexts
              );
          if (
            escalatedCheck.repaired ||
            (effectiveContract !== "none" && escalatedCheck.valid)
          ) {
            escalatedResponse.content = escalatedCheck.content;
          }
          const combinedUsage: ProviderResponse["usage"] = {
            inputTokens: initialUsage.inputTokens + escalatedUsage.inputTokens,
            outputTokens:
              initialUsage.outputTokens + escalatedUsage.outputTokens,
            cachedInputTokens:
              (initialUsage.cachedInputTokens ?? 0) +
              (escalatedUsage.cachedInputTokens ?? 0),
            cacheWriteInputTokens:
              (initialUsage.cacheWriteInputTokens ?? 0) +
              (escalatedUsage.cacheWriteInputTokens ?? 0),
            uncachedInputTokens:
              (initialUsage.uncachedInputTokens ?? 0) +
              (escalatedUsage.uncachedInputTokens ?? 0),
            reasoningTokens:
              (initialUsage.reasoningTokens ?? 0) +
              (escalatedUsage.reasoningTokens ?? 0),
            totalCostUsd:
              initialUsage.totalCostUsd + escalatedUsage.totalCostUsd,
            costSource:
              escalatedUsage.costSource ?? initialUsage.costSource
          };
          finalResponse = {
            ...escalatedResponse,
            usage: combinedUsage,
            latencyMs:
              (initialResponse.latencyMs || 0) +
              (escalatedResponse.latencyMs || 0)
          };
          finalProviderId = escalationProviderId;
          finalRouteModel = escalationSelection;
          finalCheck = escalatedCheck;
          cascadeInfo = {
            cascaded: true,
            initialModel: initialResponse.model,
            initialModelKey: `${providerId}:${routeModel?.id ?? initialResponse.model}`,
            escalatedModel: escalatedResponse.model,
            cascadeReason:
              initialCheck.failureReason ?? "Output verification failed"
          };
        }
      }

      const canaryReport = DeterministicCanaryVerifier.getInstance().verifyAll(
        finalResponse.content,
        sourceContexts
      );
      const executedRouteModelId = finalRouteModel?.id ?? finalResponse.model;
      const executedKey = `${finalProviderId}:${executedRouteModelId}`;
      if (affinityWriteKey) {
        this.recordSessionAffinity(affinityWriteKey, executedKey);
      }
      const estimatedSavingsUsd =
        mode === "shadow"
          ? Math.max(
              preview.estimatedSavingsUsd ?? 0,
              Math.max(
                0,
                finalResponse.usage.totalCostUsd -
                  preview.routePlan.expectedCostUsd
              )
            )
          : preview.estimatedSavingsUsd;

      await this.telemetry.saveGatewayObservation({
        id,
        source: "gateway",
        mode,
        endpoint: input.endpoint,
        requestedModel: input.requestedModel,
        executedModel: finalResponse.model,
        provider: finalProviderId,
        routePlanId: preview.routePlan.id,
        taskType: preview.taskSpec.taskType,
        domain: preview.taskSpec.domain,
        riskLevel: preview.taskSpec.riskLevel,
        inputTokens: finalResponse.usage.inputTokens,
        outputTokens: finalResponse.usage.outputTokens,
        totalCostUsd: finalResponse.usage.totalCostUsd,
        latencyMs:
          finalResponse.latencyMs || Math.round(performance.now() - started),
        status: mode === "shadow" ? "shadow" : "completed",
        timestamp: new Date().toISOString(),
        metadata: {
          routePlan: preview.routePlan,
          capacityAdvice: preview.capacityAdvice,
          effortEstimate: preview.effortEstimate,
          requestedExecutionModel: requested,
          canaryPassed: canaryReport.passed,
          canaryApplicableChecks: canaryReport.applicableChecks,
          appliedSkills: matchingSkills.map((s) => s.id),
          capabilityBucket: routingSignals.capabilityBucket,
          routeModelId: executedRouteModelId,
          sessionKey,
          contractValid: finalCheck.valid,
          contractRepaired: finalCheck.repaired,
          estimatedSavingsUsd,
          ...(cascadeInfo ?? { cascaded: false })
        }
      });
      return {
        id,
        response: finalResponse,
        altcanvas: {
          mode,
          taskType: preview.taskSpec.taskType,
          routePlan: preview.routePlan,
          capacityAdvice: preview.capacityAdvice,
          executedProvider: finalProviderId,
          executedModel: finalResponse.model,
          estimatedSavingsUsd,
          appliedSkills: matchingSkills.map((s) => s.id),
          ...(resolved.virtualModel ? { virtualModel: resolved.virtualModel } : {}),
          ...(sessionKey ? { sessionKey } : {}),
          routingSignals,
          contract: finalCheck.contract,
          contractRepaired: finalCheck.repaired,
          contractValid: finalCheck.valid,
          ...(cascadeInfo
            ? {
                cascaded: true,
                initialModel: cascadeInfo.initialModel,
                escalatedModel: cascadeInfo.escalatedModel,
                cascadeReason: cascadeInfo.cascadeReason
              }
            : { cascaded: false }),
          canary: {
            passed: canaryReport.passed,
            applicableChecks: canaryReport.applicableChecks,
            confidenceScore: canaryReport.confidenceScore,
            anomaliesCount: canaryReport.anomaliesCount,
            summary: canaryReport.failureSummary
          }
        }
      };
    } catch (error) {
      await this.telemetry.saveGatewayObservation({
        id,
        source: "gateway",
        mode,
        endpoint: input.endpoint,
        requestedModel: input.requestedModel,
        executedModel: parsed.id,
        provider: providerId,
        routePlanId: preview.routePlan.id,
        taskType: preview.taskSpec.taskType,
        domain: preview.taskSpec.domain,
        riskLevel: preview.taskSpec.riskLevel,
        inputTokens: estimateTokens(prompt),
        outputTokens: 0,
        totalCostUsd: 0,
        latencyMs: Math.round(performance.now() - started),
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
        metadata: {
          routePlan: preview.routePlan,
          capacityAdvice: preview.capacityAdvice,
          effortEstimate: preview.effortEstimate,
          capabilityBucket: routingSignals.capabilityBucket,
          routeModelId: routeModel?.id ?? parsed.id
        }
      });
      throw error;
    }
  }

  private getWarmSessionModelKey(sessionKey: string | undefined): string | undefined {
    if (!sessionKey) return undefined;
    const entry = this.sessionAffinity.get(sessionKey);
    if (!entry) return undefined;
    if (Date.now() - entry.updatedAt > SESSION_AFFINITY_TTL_MS) {
      this.sessionAffinity.delete(sessionKey);
      return undefined;
    }
    this.sessionAffinity.delete(sessionKey);
    this.sessionAffinity.set(sessionKey, entry);
    return entry.modelKey;
  }

  private recordSessionAffinity(sessionKey: string, modelKey: string): void {
    const now = Date.now();
    for (const [key, entry] of this.sessionAffinity) {
      if (now - entry.updatedAt > SESSION_AFFINITY_TTL_MS) {
        this.sessionAffinity.delete(key);
      }
    }
    if (this.sessionAffinity.has(sessionKey)) {
      this.sessionAffinity.delete(sessionKey);
    }
    while (this.sessionAffinity.size >= SESSION_AFFINITY_MAX_ENTRIES) {
      const oldest = this.sessionAffinity.keys().next().value;
      if (!oldest) break;
      this.sessionAffinity.delete(oldest);
    }
    this.sessionAffinity.set(sessionKey, { modelKey, updatedAt: now });
  }

  private resolveShadowBaselineModel(
    executableProviders: string[] | undefined
  ): string {
    const allModels = this.providers.listModels();
    const isProviderUsable = (provider: string): boolean => {
      if (executableProviders && !executableProviders.includes(provider)) {
        return false;
      }
      return this.providers
        .listProviders()
        .some((item) => item.id === provider && item.isAvailable());
    };
    const configuredRefs = [
      {
        ref: this.config.models.frontier,
        defaultProvider:
          this.config.modelProviders?.frontier ?? this.config.defaultProvider
      },
      {
        ref: this.config.models.mid,
        defaultProvider:
          this.config.modelProviders?.mid ?? this.config.defaultProvider
      },
      {
        ref: this.config.models.cheap,
        defaultProvider:
          this.config.modelProviders?.cheap ?? this.config.defaultProvider
      }
    ];
    for (const item of configuredRefs) {
      if (!item.ref) continue;
      const parsed = parseModelReference(item.ref, item.defaultProvider);
      const provider = parsed.provider ?? item.defaultProvider;
      if (!isProviderUsable(provider)) continue;
      const descriptor = this.providers.descriptor(parsed.id, provider);
      if (descriptor && descriptor.enabled && descriptor.health.available) {
        return `${provider}:${descriptor.id}`;
      }
    }
    const pricedBest = allModels
      .filter(
        (model) =>
          model.enabled &&
          model.health.available &&
          isProviderUsable(model.provider)
      )
      .sort((left, right) => {
        const leftPrice =
          left.pricing.inputPerMillionUsd + left.pricing.outputPerMillionUsd * 3;
        const rightPrice =
          right.pricing.inputPerMillionUsd +
          right.pricing.outputPerMillionUsd * 3;
        return (
          rightPrice - leftPrice ||
          Number(left.provider === "mock") - Number(right.provider === "mock") ||
          right.contextWindow - left.contextWindow
        );
      })[0];
    if (pricedBest) {
      return `${pricedBest.provider}:${pricedBest.id}`;
    }
    return this.config.models.frontier || this.config.models.cheap;
  }

  private selectCascadeCandidate(input: {
    routePlan: RoutePlan;
    executedProviderId: string;
    executedSelection?: ModelSelection;
    executedModelId: string;
    filteredReadyProviders: string[] | undefined;
    maxBudgetUsd: number;
    approved: boolean;
    isAutoVirtual: boolean;
    requiresTools: boolean;
  }): RouteCandidate | undefined {
    const initialRouteId =
      input.executedSelection?.id ?? input.executedModelId;
    const initialBaseId =
      input.executedSelection?.baseModelId ?? input.executedModelId;
    const initialEffort =
      input.executedSelection?.executionSettings?.reasoningEffort;
    const initialCandidate = input.routePlan.candidates.find(
      (candidate) =>
        candidate.strategy === "single_model" &&
        candidate.models.length === 1 &&
        candidate.models[0]!.provider === input.executedProviderId &&
        (candidate.models[0]!.id === initialRouteId ||
          candidate.models[0]!.baseModelId === initialBaseId)
    );
    const initialQuality = initialCandidate
      ? initialCandidate.qualityLowerBound ?? initialCandidate.expectedSuccess
      : input.routePlan.expectedQualityLowerBound ??
        input.routePlan.expectedQuality;
    const initialEffortWeight = reasoningEffortComputeWeight(initialEffort);

    const eligibleAlternates = input.routePlan.candidates.filter((candidate) => {
      if (candidate.strategy !== "single_model" || candidate.models.length !== 1) {
        return false;
      }
      const selection = candidate.models[0]!;
      const sameModel =
        selection.provider === input.executedProviderId &&
        (selection.id === initialRouteId ||
          (selection.baseModelId !== undefined &&
            selection.baseModelId === initialBaseId &&
            selection.executionSettings?.reasoningEffort === initialEffort) ||
          (selection.id === initialBaseId &&
            selection.executionSettings?.reasoningEffort === initialEffort));
      if (sameModel) return false;
      if (
        input.filteredReadyProviders &&
        !input.filteredReadyProviders.includes(selection.provider)
      ) {
        return false;
      }
      const providerAvailable = this.providers
        .listProviders()
        .some((p) => p.id === selection.provider && p.isAvailable());
      if (!providerAvailable) return false;
      if (candidate.expectedCostUsd > input.maxBudgetUsd) return false;

      const onlyQualityRejections = candidate.rejectionReasons.every(
        (reason) =>
          reason === "quality" ||
          reason === "quality_unproven" ||
          reason === "measurement_unproven" ||
          reason.startsWith("price_unknown:")
      );
      if (!onlyQualityRejections) return false;

      if (!candidate.eligible) {
        const subscriptionBoundedAllowed =
          input.maxBudgetUsd === 0 &&
          candidate.expectedCostUsd === 0 &&
          candidate.cashCostBasis === "subscription_included" &&
          (selection.provider === "codex" ||
            selection.provider === "antigravity") &&
          input.routePlan.riskLevel !== "critical";
        const autoBoundedAllowed =
          input.isAutoVirtual && input.routePlan.riskLevel !== "critical";
        if (!input.approved && !subscriptionBoundedAllowed && !autoBoundedAllowed) {
          return false;
        }
      }

      if (input.requiresTools) {
        const descriptor = this.providers.descriptor(
          selection.id,
          selection.provider
        );
        if (descriptor && !descriptor.capabilities.tools) return false;
      }

      const candQuality =
        candidate.qualityLowerBound ?? candidate.expectedSuccess;
      const candEffortWeight = reasoningEffortComputeWeight(
        selection.executionSettings?.reasoningEffort
      );
      return (
        candQuality > initialQuality + 1e-6 ||
        (candQuality >= initialQuality - 1e-6 &&
          candEffortWeight > initialEffortWeight + 1e-6)
      );
    });

    return eligibleAlternates.sort((left, right) => {
      const leftQuality = left.qualityLowerBound ?? left.expectedSuccess;
      const rightQuality = right.qualityLowerBound ?? right.expectedSuccess;
      const leftEffort = reasoningEffortComputeWeight(
        left.models[0]?.executionSettings?.reasoningEffort
      );
      const rightEffort = reasoningEffortComputeWeight(
        right.models[0]?.executionSettings?.reasoningEffort
      );
      return (
        Number(right.eligible) - Number(left.eligible) ||
        leftQuality - rightQuality ||
        leftEffort - rightEffort ||
        (left.routingCostBasisUsd ?? left.expectedCostUsd) -
          (right.routingCostBasisUsd ?? right.expectedCostUsd)
      );
    })[0];
  }

  private async syncLiveCapacityBounded(
    providers?: string[],
    timeoutMs = 1_500
  ): Promise<void> {
    if (!this.liveCapacitySync) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const syncPromise = this.liveCapacitySync({
        providers,
        maxAgeMs: 45_000
      }).catch(() => undefined);
      await Promise.race([
        syncPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private estimateModelCost(
    modelRef: string,
    inputTokens: number,
    outputTokens: number
  ): number {
    const parsed = parseModelReference(modelRef, this.config.defaultProvider);
    const descriptor = this.providers.descriptor(parsed.id, parsed.provider);
    if (!descriptor) return 0;
    return estimateDescriptorCost(descriptor, inputTokens, outputTokens);
  }
}

function routePreviewObservation(input: {
  input: RoutePreviewRequest;
  response: RoutePreviewResponse;
  prompt: string;
  latencyMs: number;
}): GatewayUsageObservation {
  const selected = input.response.routePlan.models[0];
  return {
    id: `route-preview:${randomUUID()}`,
    source: "route_preview",
    mode: "shadow",
    endpoint: "/orchize/v1/route/preview",
    requestedModel: input.input.requestedModel,
    executedModel: selected?.id,
    provider: selected?.provider,
    routePlanId: input.response.routePlan.id,
    taskType: input.response.taskSpec.taskType,
    domain: input.response.taskSpec.domain,
    riskLevel: input.response.taskSpec.riskLevel,
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    latencyMs: Math.max(0, input.latencyMs),
    status: "shadow",
    timestamp: new Date().toISOString(),
    metadata: {
      kind: "pre_spend_route_preview",
      promptChars: input.prompt.length,
      predictedInputTokens: input.response.effortEstimate?.expectedInputTokens,
      predictedOutputTokens: input.response.effortEstimate?.expectedOutputTokens,
      expectedCostUsd: input.response.routePlan.expectedCostUsd,
      expectedQuality: input.response.routePlan.expectedQuality,
      estimatedSavingsUsd: input.response.estimatedSavingsUsd,
      routePlan: input.response.routePlan,
      capacityAdvice: input.response.capacityAdvice,
      effortEstimate: input.response.effortEstimate
    }
  };
}

function prePromptEstimateObservation(input: {
  input: PrePromptEstimateRequest;
  response: PrePromptEstimateResponse;
  prompt: string;
  latencyMs: number;
}): GatewayUsageObservation {
  const selected = input.response.routePlan.models[0];
  return {
    id: `pre-prompt:${randomUUID()}`,
    source: "pre_prompt_estimate",
    mode: "shadow",
      endpoint: "/orchize/v1/effort/estimate",
    requestedModel: input.input.requestedModel,
    executedModel: selected?.id,
    provider: selected?.provider,
    routePlanId: input.response.routePlan.id,
    taskType: input.response.taskSpec.taskType,
    domain: input.response.taskSpec.domain,
    riskLevel: input.response.taskSpec.riskLevel,
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    latencyMs: Math.max(0, input.latencyMs),
    status: "shadow",
    timestamp: input.response.generatedAt,
    metadata: {
      kind: "automatic_pre_prompt_effort_estimate",
      promptChars: input.prompt.length,
      predictedInputTokens:
        input.response.effortEstimate.expectedInputTokens,
      predictedOutputTokens:
        input.response.effortEstimate.expectedOutputTokens,
      promptOptimizationRecommended:
        input.response.promptOptimizationRecommended,
      subscriptionCapacityRecommended:
        input.response.subscriptionCapacityRecommended,
      expectedCostUsd: input.response.routePlan.expectedCostUsd,
      expectedQuality: input.response.routePlan.expectedQuality,
      routePlan: input.response.routePlan,
      capacityAdvice: input.response.capacityAdvice,
      effortEstimate: input.response.effortEstimate
    }
  };
}

function isPreSpendObservation(observation: GatewayUsageObservation): boolean {
  return (
    observation.source === "route_preview" ||
    observation.source === "pre_prompt_estimate"
  );
}

function isAutoVirtualModel(requestedModel: string | undefined): boolean {
  const normalized = requestedModel?.trim().toLowerCase();
  return normalized === "orchize/auto" || normalized === "auto";
}

function isShadowVirtualModel(requestedModel: string | undefined): boolean {
  return requestedModel?.trim().toLowerCase() === "orchize/shadow";
}

function promptFromPreview(input: RoutePreviewRequest): string {
  return (
    input.prompt ??
    input.messages?.map((message) => message.content).join("\n") ??
    "Unspecified AI request"
  );
}

/**
 * Typed context envelopes retain their complete source corpus for execution and
 * provenance, while task interpretation follows the same instruction-only path
 * used by RouterRuntime.compileAndPlan. Parsing the whole envelope also keeps
 * malformed typed submissions fail-closed instead of treating them as prose.
 */
function instructionPromptFromPreview(prompt: string): string {
  return parseContextSubmission(prompt)?.instructions ?? prompt;
}

function sourceAwareEstimate(prompt: string, estimate: EffortEstimate): EffortEstimate {
  const submission = parseContextSubmission(prompt);
  if (!submission) return estimate;
  const calls = submission.experiment ? 2 : 1;
  const originalCharacters = submission.instructions.length + submission.sources.reduce((sum, source) => sum + source.characters, 0);
  return { ...estimate, expectedInputTokens: Math.max(estimate.expectedInputTokens, Math.ceil(originalCharacters * calls / 4)),
    confidence: Math.min(estimate.confidence, 0.5),
    ...(submission.experiment ? { expectedTurns: 2, expectedToolCalls: 0, expectedHumanApprovals: 1,
      expectedWallTimeMs: CONTEXT_EXPERIMENT_BUDGET.maxWallTimeMs } : {}),
    rationale: `${estimate.rationale} Input estimate includes ${submission.sources.length} retained source(s), using original characters for ${calls} method(s); representation, tokenizer, cache and bridge overhead are unmeasured. For comparisons, wall time is the shared job ceiling, not a measured completion prediction. Classification uses instructions only, so evidence text cannot become an instruction.` };
}

function comparisonSourceBudget(prompt: string): number | undefined {
  const submission = parseContextSubmission(prompt);
  return submission?.experiment ? Math.max(1000, Math.ceil((submission.instructions.length +
    submission.sources.reduce((sum, source) => sum + source.characters, 0)) / 4)) : undefined;
}

function buildHandoffPrompt(input: {
  sourceName: string;
  prompt: string;
  taskSpec: TaskSpec;
  capacityAdvice: CapacityRouteAdvice;
  apiFallbackCostUsd: number;
  apiFallbackAvailable: boolean;
}): string {
  const task = input.taskSpec;
  const acceptance = task.acceptanceCriteria.length
    ? task.acceptanceCriteria.map((item) => `- ${item}`).join("\n")
    : "- Produce a directly usable answer for the original request.";
  const constraints = [
    ...task.constraints,
    ...task.excludedScope.map((item) => `Do not do: ${item}`)
  ];
  const verification = task.verification.commands.length
    ? task.verification.commands.map((item) => `- ${item}`).join("\n")
    : task.verification.successCriteria.length
      ? task.verification.successCriteria.map((item) => `- ${item}`).join("\n")
      : "- Explain how the result should be checked.";
  return [
    `You are working inside ${input.sourceName}.`,
    "",
    "Use the request below. Keep the original intent intact, but make the answer concrete, verifiable, and directly useful.",
    "",
    "Original request:",
    input.prompt,
    "",
    "Normalized task:",
    `- Goal: ${task.normalizedGoal}`,
    `- Domain/task: ${task.domain} / ${task.taskType}`,
    `- Risk: ${task.riskLevel}`,
    `- Deliverables: ${task.deliverables.join(", ") || "answer the request"}`,
    "",
    "Acceptance criteria:",
    acceptance,
    "",
    "Constraints:",
    constraints.length ? constraints.map((item) => `- ${item}`).join("\n") : "- Stay within the original scope.",
    "",
    "Verification plan:",
    verification,
    "",
    "Cost/route context:",
    `- Orchize selected this paid capacity first because: ${input.capacityAdvice.rationale}`,
    input.apiFallbackAvailable
      ? `- API fallback estimated marginal cost: $${input.apiFallbackCostUsd.toFixed(4)}.`
      : "- API/local fallback is not currently available because no real provider or local endpoint has passed a smoke test.",
    "",
    "Return:",
    "1. The final answer or artifact.",
    "2. Any assumptions.",
    "3. Verification steps or checks.",
    "4. If you cannot complete it, the smallest missing input."
  ].join("\n");
}

function handoffChecklist(
  mode: CapacityHandoffPackage["handoffMode"],
  sourceName: string
): string[] {
  if (mode === "programmatic") {
    return [
      `Run the approved ${sourceName} integration.`,
      "Review the result before applying sensitive changes.",
      "Mark the outcome in Orchize so future routing learns."
    ];
  }
  if (mode === "official_integration") {
    return [
      `Open the approved ${sourceName} integration.`,
      "Paste or send the package through the official connector.",
      "Return to Orchize and mark whether the result was useful."
    ];
  }
  return [
    `Open ${sourceName}.`,
    "Paste the package below.",
    "Use the result normally.",
    "Return to Orchize and mark accepted, completed, rejected, or abandoned."
  ];
}


function deriveSessionKeys(
  headers: IncomingHttpHeaders,
  messages: ProviderMessage[]
): { sessionKey?: string; affinityWriteKey?: string } {
  const headerSession = (
    headerValue(headers, "x-orchize-session-id") ??
    headerValue(headers, "x-session-id")
  )?.trim();
  if (headerSession) {
    return { sessionKey: headerSession, affinityWriteKey: headerSession };
  }
  const initialSystem = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const firstUser = messages.find((m) => m.role === "user")?.content;
  if (!firstUser && !initialSystem) {
    return {};
  }
  const derivedHash = `sess_${createHash("sha256")
    .update(JSON.stringify([initialSystem, firstUser ?? ""]), "utf8")
    .digest("hex")
    .slice(0, 24)}`;
  return {
    ...(messages.length >= 2 ? { sessionKey: derivedHash } : {}),
    affinityWriteKey: derivedHash
  };
}

function buildEmpiricalPriorsFromObservations(
  observations: GatewayUsageObservation[]
): Map<string, EmpiricalModelPrior> {
  const records: {
    bucket?: RoutingCapabilityBucket;
    taskType?: TaskType;
    modelKey: string;
    passed: boolean;
    latencyMs?: number;
    timestamp?: string;
  }[] = [];
  for (const obs of observations) {
    if (isPreSpendObservation(obs)) continue;
    if (!obs.provider || !obs.executedModel) continue;
    const rawBucket = obs.metadata?.capabilityBucket;
    const bucket =
      rawBucket === "simple_text" ||
      rawBucket === "structured_extraction" ||
      rawBucket === "reasoning_math_sql" ||
      rawBucket === "code_tool_use" ||
      rawBucket === "long_context_synthesis"
        ? rawBucket
        : undefined;
    const routeModelId =
      typeof obs.metadata?.routeModelId === "string"
        ? obs.metadata.routeModelId
        : obs.executedModel;
    const canaryApplicable =
      typeof obs.metadata?.canaryApplicableChecks === "number"
        ? obs.metadata.canaryApplicableChecks
        : undefined;
    const canaryFailed =
      obs.metadata?.canaryPassed === false &&
      (canaryApplicable === undefined || canaryApplicable > 0);
    const passed =
      obs.status !== "failed" &&
      !canaryFailed &&
      obs.metadata?.contractValid !== false;
    records.push({
      ...(bucket ? { bucket } : { taskType: obs.taskType }),
      modelKey: `${obs.provider}:${routeModelId}`,
      passed,
      latencyMs: obs.latencyMs,
      timestamp: obs.timestamp
    });
    if (
      obs.metadata?.cascaded === true &&
      typeof obs.metadata?.initialModelKey === "string"
    ) {
      records.push({
        ...(bucket ? { bucket } : { taskType: obs.taskType }),
        modelKey: obs.metadata.initialModelKey,
        passed: false,
        timestamp: obs.timestamp
      });
    }
  }
  return computeEmpiricalBucketPriors(records);
}

function normalizeUsage(
  response: ProviderResponse,
  messages: ProviderMessage[],
  content: string,
  descriptor: ModelDescriptor | undefined
): ProviderResponse["usage"] {
  const inputTokens =
    response.usage.inputTokens ||
    estimateTokens(messages.map((message) => message.content).join("\n"));
  const outputTokens = response.usage.outputTokens || estimateTokens(content);
  const totalCostUsd =
    response.usage.totalCostUsd ||
    (descriptor ? estimateDescriptorCost(descriptor, inputTokens, outputTokens) : 0);
  return {
    ...response.usage,
    inputTokens,
    outputTokens,
    uncachedInputTokens:
      response.usage.uncachedInputTokens ??
      Math.max(0, inputTokens - (response.usage.cachedInputTokens ?? 0)),
    totalCostUsd,
    costSource:
      response.usage.costSource ??
      (totalCostUsd > 0 ? "catalog_estimate" : "unknown")
  };
}

function estimateDescriptorCost(
  descriptor: ModelDescriptor,
  inputTokens: number,
  outputTokens: number
): number {
  return (
    (inputTokens / 1_000_000) * descriptor.pricing.inputPerMillionUsd +
    (outputTokens / 1_000_000) * descriptor.pricing.outputPerMillionUsd
  );
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function groupBy<T>(
  values: T[],
  key: (value: T) => string
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const group = key(value);
    groups.set(group, [...(groups.get(group) ?? []), value]);
  }
  return groups;
}

function estimateAlternativeCost(
  taskType: TaskType,
  observedCostUsd: number
): number {
  const ratio =
    taskType === "extraction_classification" ||
    taskType === "document_work" ||
    taskType === "completion"
      ? 0.25
      : taskType === "planning" ||
          taskType === "business_analysis" ||
          taskType === "research_synthesis"
        ? 0.4
        : taskType === "financial_analysis" ||
            taskType === "spreadsheet_analysis"
          ? 0.55
          : 0.7;
  return observedCostUsd * ratio;
}

function estimateAlternativeCostForObservation(
  observation: GatewayUsageObservation
): number {
  return (
    routePlanAlternativeCost(observation) ??
    estimateAlternativeCost(observation.taskType, observation.totalCostUsd)
  );
}

function routePlanAlternativeCost(
  observation: GatewayUsageObservation
): number | undefined {
  const routePlan = observation.metadata?.routePlan;
  if (!routePlan || typeof routePlan !== "object") return undefined;
  const value = (routePlan as { expectedCostUsd?: unknown }).expectedCostUsd;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function opportunityKind(
  taskType: TaskType,
  model: string
): SavingsOpportunity["kind"] {
  if (!taskType) return "unclassified_usage";
  if (/(gpt-5\.5|opus|sonnet|frontier|pro)/i.test(model)) {
    return "frontier_overuse";
  }
  if (
    taskType === "extraction_classification" ||
    taskType === "document_work" ||
    taskType === "completion"
  ) {
    return "cache_opportunity";
  }
  return "expensive_route";
}

function recommendation(
  taskType: TaskType,
  model: string,
  routePredictions: boolean
): string {
  if (routePredictions) {
    return `Shadow routing found a lower-cost route for ${taskType}; benchmark it against ${model} and promote it once it reaches the configured confidence bound.`;
  }
  return `Benchmark cheaper routes for ${taskType} before defaulting to ${model}; enforce only after the route reaches the configured confidence bound.`;
}
