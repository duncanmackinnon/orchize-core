import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor,
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import { parseModelReference } from "../config.js";
import {
  finishRetentionCanary,
  prepareRetentionCanary,
  type RetentionCanaryOptions
} from "../context/retention-canary.js";
import { isSubscriptionCliProvider } from "./subscription-providers.js";

export interface ProviderExecutionOptions {
  /** Experimental prose diagnostic; absent by default. Never affects routing. */
  retentionCanary?: RetentionCanaryOptions;
}

interface CircuitState {
  failures: number;
  openUntil?: number;
  successes: number;
  latencies: number[];
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderAdapter>();
  private readonly models = new Map<string, ModelDescriptor>();
  private readonly circuits = new Map<string, CircuitState>();

  constructor(providers: ProviderAdapter[] = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: ProviderAdapter): void {
    this.providers.set(provider.id, provider);
    this.circuits.set(provider.id, {
      failures: 0,
      successes: 0,
      latencies: []
    });
  }

  get(providerId: string): ProviderAdapter {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);
    return provider;
  }

  listProviders(): ProviderAdapter[] {
    return [...this.providers.values()];
  }

  listModels(): ModelDescriptor[] {
    return [...this.models.values()];
  }

  descriptor(modelId: string, providerId?: string): ModelDescriptor | undefined {
    const parsed = parseModelReference(modelId);
    const provider = providerId ?? parsed.provider;
    const id = parsed.provider ? parsed.id : modelId;
    if (provider) return this.models.get(`${provider}:${id}`);
    return [...this.models.values()].find((model) => model.id === id);
  }

  async refreshModels(): Promise<ModelDescriptor[]> {
    for (const provider of this.providers.values()) {
      try {
        await this.refreshProviderModels(provider.id);
      } catch {
        // Provider health is captured during actual requests; one metadata
        // endpoint must not take down the registry.
      }
    }
    return this.listModels();
  }

  async refreshProviderModels(providerId: string): Promise<ModelDescriptor[]> {
    const provider = this.get(providerId);
    const models = await provider.listModels();
    if (providerId === "local" || isSubscriptionCliProvider(providerId)) {
      const liveModelKeys = new Set(
        models.map((model) => `${provider.id}:${model.id}`)
      );
      for (const [key, model] of this.models) {
        if (model.provider === providerId && !liveModelKeys.has(key)) {
          this.models.delete(key);
        }
      }
    }
    for (const model of models) {
      const key = `${provider.id}:${model.id}`;
      const merged = mergeModelDescriptor(this.models.get(key), model);
      // Live provider limits are authoritative. A larger stale catalog
      // estimate can otherwise produce requests the loaded endpoint rejects.
      this.models.set(key, {
        ...merged,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens
      });
    }
    return models;
  }

  seedModels(models: ModelDescriptor[]): void {
    for (const model of models) {
      const key = `${model.provider}:${model.id}`;
      this.models.set(key, mergeModelDescriptor(this.models.get(key), model));
    }
  }

  async complete(
    providerId: string,
    request: ProviderRequest,
    options?: ProviderExecutionOptions
  ): Promise<ProviderResponse> {
    const provider = this.get(providerId);
    this.assertCircuit(providerId);
    const descriptor = this.descriptor(request.model, providerId);
    const boundedRequest = boundRequestToModel(
      resolveModelExecution(request, descriptor),
      descriptor
    );
    const canary = prepareRetentionCanary(boundedRequest, options?.retentionCanary);
    const started = performance.now();
    try {
      const response = finishRetentionCanary(await provider.complete(canary.request), canary);
      this.recordSuccess(providerId, performance.now() - started);
      return {
        ...response,
        usage: meterProviderUsage(
          response.usage,
          descriptor
        )
      };
    } catch (error) {
      this.recordFailure(providerId);
      throw error;
    }
  }

  async completeFim(
    providerId: string,
    request: CompletionRequest,
    model: string
  ): Promise<CompletionCandidate[]> {
    const provider = this.get(providerId);
    if (!provider.completeFim) {
      throw new Error(`${providerId} does not support completion requests.`);
    }
    this.assertCircuit(providerId);
    try {
      const descriptor = this.descriptor(model, providerId);
      const candidates = (await provider.completeFim(request, model)).map(
        (candidate) => {
          if (!candidate.usage) return candidate;
          const usage = meterProviderUsage(candidate.usage, descriptor);
          return {
            ...candidate,
            usage,
            totalCostUsd: usage.totalCostUsd
          };
        }
      );
      this.recordSuccess(
        providerId,
        candidates[0]?.latencyMs ?? 0
      );
      return candidates;
    } catch (error) {
      this.recordFailure(providerId);
      throw error;
    }
  }

  private assertCircuit(providerId: string): void {
    const state = this.circuits.get(providerId);
    if (state?.openUntil && state.openUntil > Date.now()) {
      throw new Error(
        `${providerId} circuit is open until ${new Date(
          state.openUntil
        ).toISOString()}.`
      );
    }
  }

  private recordSuccess(providerId: string, latency: number): void {
    const state = this.circuits.get(providerId);
    if (!state) return;
    state.failures = 0;
    state.openUntil = undefined;
    state.successes += 1;
    state.latencies.push(latency);
    if (state.latencies.length > 100) state.latencies.shift();
  }

  private recordFailure(providerId: string): void {
    const state = this.circuits.get(providerId);
    if (!state) return;
    state.failures += 1;
    if (state.failures >= 3) {
      state.openUntil = Date.now() + 30_000;
    }
  }
}

/** Resolve a measured route variant to the provider's actual model and effort. */
function resolveModelExecution(
  request: ProviderRequest,
  descriptor: ModelDescriptor | undefined
): ProviderRequest {
  if (!descriptor) return request;
  const routeEffort = descriptor.executionSettings?.reasoningEffort;
  const requestedEffort = request.executionSettings?.reasoningEffort;
  if (descriptor.baseModelId && routeEffort && requestedEffort && routeEffort !== requestedEffort) {
    throw new Error("The requested reasoning effort conflicts with the selected model route.");
  }
  const effort = requestedEffort ?? routeEffort;
  if (effort && descriptor.supportedReasoningEfforts &&
      !descriptor.supportedReasoningEfforts.includes(effort)) {
    throw new Error("The selected model does not support the requested reasoning effort.");
  }
  return {
    ...request,
    model: descriptor.baseModelId ?? descriptor.id,
    executionSettings: {
      ...descriptor.executionSettings,
      ...request.executionSettings
    }
  };
}

function boundRequestToModel(
  request: ProviderRequest,
  descriptor: ModelDescriptor | undefined
): ProviderRequest {
  const requested = request.maxTokens;
  const supported = descriptor?.maxOutputTokens;
  if (
    requested === undefined ||
    !Number.isFinite(requested) ||
    requested <= 0 ||
    supported === undefined ||
    !Number.isFinite(supported) ||
    supported <= 0 ||
    requested <= supported
  ) {
    return request;
  }
  return {
    ...request,
    maxTokens: supported
  };
}

export function meterProviderUsage(
  usage: ProviderResponse["usage"],
  descriptor: ModelDescriptor | undefined
): ProviderResponse["usage"] {
  if (usage.totalCostUsd > 0) {
    return {
      ...usage,
      costSource: usage.costSource ?? "provider_reported"
    };
  }
  if (usage.totalCostUsd === 0 && usage.costSource === "subscription_included" &&
      isSubscriptionCliProvider(descriptor?.provider) && descriptor !== undefined &&
      descriptor.metadata?.billingMode === "subscription") {
    return {
      ...usage,
      uncachedInputTokens:
        usage.uncachedInputTokens ??
        Math.max(0, usage.inputTokens -
          (usage.cachedInputTokens ?? 0) - (usage.cacheWriteInputTokens ?? 0)),
      totalCostUsd: 0,
      costSource: "subscription_included"
    };
  }
  if (!descriptor || !hasPrice(descriptor)) {
    return {
      ...usage,
      uncachedInputTokens:
        usage.uncachedInputTokens ??
        Math.max(
          0,
          usage.inputTokens -
            (usage.cachedInputTokens ?? 0) -
            (usage.cacheWriteInputTokens ?? 0)
        ),
      costSource: usage.costSource ?? "unknown"
    };
  }

  const cached = clampTokens(usage.cachedInputTokens, usage.inputTokens);
  const cacheWrite = clampTokens(
    usage.cacheWriteInputTokens,
    Math.max(0, usage.inputTokens - cached)
  );
  const uncached = Math.max(0, usage.inputTokens - cached - cacheWrite);
  const pricing = descriptor.pricing;
  const inputCost =
    (uncached / 1_000_000) * pricing.inputPerMillionUsd;
  const cacheReadCost =
    (cached / 1_000_000) *
    (pricing.cacheReadPerMillionUsd ?? pricing.inputPerMillionUsd);
  const cacheWriteCost =
    (cacheWrite / 1_000_000) *
    (pricing.cacheWritePerMillionUsd ?? pricing.inputPerMillionUsd);
  const outputCost =
    (usage.outputTokens / 1_000_000) * pricing.outputPerMillionUsd;

  return {
    ...usage,
    cachedInputTokens: cached || usage.cachedInputTokens,
    cacheWriteInputTokens: cacheWrite || usage.cacheWriteInputTokens,
    uncachedInputTokens: uncached,
    totalCostUsd: inputCost + cacheReadCost + cacheWriteCost + outputCost,
    costSource: "catalog_estimate"
  };
}

function mergeModelDescriptor(
  existing: ModelDescriptor | undefined,
  incoming: ModelDescriptor
): ModelDescriptor {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
    capabilities: {
      chat: existing.capabilities.chat || incoming.capabilities.chat,
      tools: existing.capabilities.tools || incoming.capabilities.tools,
      reasoning:
        existing.capabilities.reasoning || incoming.capabilities.reasoning,
      vision: existing.capabilities.vision || incoming.capabilities.vision,
      embeddings:
        existing.capabilities.embeddings || incoming.capabilities.embeddings,
      fim: incoming.capabilities.fim,
      structuredOutput:
        existing.capabilities.structuredOutput ||
        incoming.capabilities.structuredOutput
    },
    contextWindow: Math.max(existing.contextWindow, incoming.contextWindow),
    maxOutputTokens: Math.max(
      existing.maxOutputTokens,
      incoming.maxOutputTokens
    ),
    pricing: {
      inputPerMillionUsd: preferPositive(
        incoming.pricing.inputPerMillionUsd,
        existing.pricing.inputPerMillionUsd
      ),
      outputPerMillionUsd: preferPositive(
        incoming.pricing.outputPerMillionUsd,
        existing.pricing.outputPerMillionUsd
      ),
      cacheReadPerMillionUsd: preferDefinedPositive(
        incoming.pricing.cacheReadPerMillionUsd,
        existing.pricing.cacheReadPerMillionUsd
      ),
      cacheWritePerMillionUsd: preferDefinedPositive(
        incoming.pricing.cacheWritePerMillionUsd,
        existing.pricing.cacheWritePerMillionUsd
      )
    },
    metadata: {
      ...(existing.metadata ?? {}),
      ...(incoming.metadata ?? {})
    }
  };
}

function hasPrice(model: ModelDescriptor): boolean {
  return (
    model.pricing.inputPerMillionUsd > 0 ||
    model.pricing.outputPerMillionUsd > 0
  );
}

function clampTokens(value: number | undefined, maximum: number): number {
  return Math.min(maximum, Math.max(0, Number(value ?? 0)));
}

function preferPositive(incoming: number, existing: number): number {
  return incoming > 0 ? incoming : existing;
}

function preferDefinedPositive(
  incoming: number | undefined,
  existing: number | undefined
): number | undefined {
  return incoming !== undefined && incoming > 0 ? incoming : existing;
}
